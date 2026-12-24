//! 批处理运行态、每日失败预算、暂存表原子重建与旧备份恢复。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};

use parking_lot::Mutex;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::storage::screen_record as repo;

use super::*;

// ───────────────────────── 运行态（全局唯一批处理槽） ─────────────────────────

pub(super) struct BatchRuntime {
    pub(super) running: AtomicBool,
    pub(super) cancel: AtomicBool,
    pub(super) status: Mutex<DynamicsBatchStatus>,
}

pub(super) static BATCH_RT: OnceLock<BatchRuntime> = OnceLock::new();
/// 串行化全部动态写路径（批处理 / 重建 / 合并 / 删除 / 规划 / 重置），避免并发修改同一组 `sr_segments` 行（B4 / P1-12）。
static DYNAMICS_MUTATION_LOCK: OnceLock<Arc<tokio::sync::Mutex<()>>> = OnceLock::new();

pub(crate) fn dynamics_mutation_lock() -> &'static Arc<tokio::sync::Mutex<()>> {
    DYNAMICS_MUTATION_LOCK.get_or_init(|| Arc::new(tokio::sync::Mutex::new(())))
}

/// RAII 批处理运行标志守卫：无论准备期提前报错、取消还是异步任务 panic，均保证释放 `running` 标志（P1-10）。
pub(crate) struct BatchRunningGuard {
    active: bool,
}

impl BatchRunningGuard {
    pub(crate) fn try_acquire() -> Option<Self> {
        let rt = batch_rt();
        rt.running
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .ok()
            .map(|_| Self { active: true })
    }

    pub(crate) fn release(mut self) {
        if self.active {
            batch_rt().running.store(false, Ordering::SeqCst);
            self.active = false;
        }
    }
}

impl Drop for BatchRunningGuard {
    fn drop(&mut self) {
        if self.active {
            batch_rt().running.store(false, Ordering::SeqCst);
            self.active = false;
        }
    }
}

/// 指数退避时长（毫秒）：第 1 次失败等 2 分钟，第 2 次 6 分钟，第 3 次及以上 18 分钟（P1-10 / D5）。
pub(crate) fn compute_retry_backoff_ms(retry_count: i64) -> i64 {
    match retry_count {
        ..=1 => 2 * 60_000,
        2 => 6 * 60_000,
        _ => 18 * 60_000,
    }
}

fn auto_fail_kv_key(day_key: &str) -> String {
    format!("{AUTO_FAIL_BUDGET_KV_PREFIX}{day_key}")
}

pub(crate) fn get_auto_daily_failures(conn: &Connection, day_key: &str) -> i64 {
    crate::storage::kv_get(conn, &auto_fail_kv_key(day_key))
        .ok()
        .flatten()
        .and_then(|s| s.trim().parse::<i64>().ok())
        .unwrap_or(0)
        .max(0)
}

pub(crate) fn increment_auto_daily_failures(conn: &Connection, day_key: &str) -> AppResult<i64> {
    let next = get_auto_daily_failures(conn, day_key).saturating_add(1);
    crate::storage::kv_set(conn, &auto_fail_kv_key(day_key), &next.to_string())?;
    Ok(next)
}

#[cfg(test)]
pub(crate) fn record_segment_failure_in_db(
    conn: &Connection,
    segment_id: i64,
    err_msg: &str,
    provider: Option<&str>,
    model: Option<&str>,
    now: i64,
) -> AppResult<(i64, i64)> {
    record_segment_failure_in_table(conn, SegmentTable::Main, segment_id, err_msg, provider, model, now)
}

pub(super) fn record_segment_failure_in_table(
    conn: &Connection,
    table: SegmentTable<'_>,
    segment_id: i64,
    err_msg: &str,
    provider: Option<&str>,
    model: Option<&str>,
    now: i64,
) -> AppResult<(i64, i64)> {
    let tbl = table.table_name();
    let cur_retry: i64 = conn
        .query_row(
            &format!("SELECT COALESCE(retry_count, 0) FROM {tbl} WHERE id = ?1"),
            [segment_id],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or(0);
    let next_retry = cur_retry.saturating_add(1);
    let next_at = now.saturating_add(compute_retry_backoff_ms(next_retry));
    if let (Some(p), Some(m)) = (provider, model) {
        conn.execute(
            &format!(
                "UPDATE {tbl}
                 SET status = 'failed',
                     error = ?1,
                     ai_provider = ?2,
                     ai_model = ?3,
                     retry_count = ?4,
                     next_retry_at = ?5,
                     updated_at = ?6
                 WHERE id = ?7"
            ),
            params![err_msg, p, m, next_retry, next_at, now, segment_id],
        )?;
    } else {
        conn.execute(
            &format!(
                "UPDATE {tbl}
                 SET status = 'failed',
                     error = ?1,
                     retry_count = ?2,
                     next_retry_at = ?3,
                     updated_at = ?4
                 WHERE id = ?5"
            ),
            params![err_msg, next_retry, next_at, now, segment_id],
        )?;
    }
    Ok((next_retry, next_at))
}

/// 将因隐私排除或无可归纳活动而被跳过的分段标记为 `status = 'skipped'`，不计入失败重试与每日自动预算（B5 / P1-10）。
#[cfg(test)]
pub(crate) fn mark_segment_skipped_in_db(
    conn: &Connection,
    segment_id: i64,
    reason: &str,
    now: i64,
) -> AppResult<bool> {
    mark_segment_skipped_in_table(conn, SegmentTable::Main, segment_id, reason, now)
}

pub(super) fn mark_segment_skipped_in_table(
    conn: &Connection,
    table: SegmentTable<'_>,
    segment_id: i64,
    reason: &str,
    now: i64,
) -> AppResult<bool> {
    let tbl = table.table_name();
    let changed = conn.execute(
        &format!(
            "UPDATE {tbl}
             SET status = 'skipped',
                 error = ?1,
                 retry_count = 0,
                 next_retry_at = 0,
                 updated_at = ?2
             WHERE id = ?3"
        ),
        params![reason, now, segment_id],
    )?;
    Ok(changed > 0)
}

/// 清理新版崩溃/中断残留的暂存重建行；严禁触碰旧版 v19 `sr:dynamics_rebuild_backup:*` 恢复快照（B3 / P1-10）。
pub(crate) fn cleanup_orphaned_staging(conn: &Connection) -> AppResult<usize> {
    let n = conn.execute("DELETE FROM sr_segments_staging", [])?;
    Ok(n)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct LegacySegmentBackupRow {
    pub(super) id: i64,
    pub(super) day_key: String,
    pub(super) start_ms: i64,
    pub(super) end_ms: i64,
    pub(super) status: String,
    pub(super) error: Option<String>,
    pub(super) frame_count: i64,
    pub(super) samples_json: String,
    pub(super) apps_json: String,
    pub(super) titles_json: String,
    pub(super) ai_provider: Option<String>,
    pub(super) ai_model: Option<String>,
    pub(super) output_text: Option<String>,
    pub(super) structured_json: Option<String>,
    pub(super) categories_json: String,
    pub(super) merged_flag: i64,
    pub(super) merge_attempted: i64,
    pub(super) merge_forced: i64,
    pub(super) merge_prev_id: Option<i64>,
    pub(super) merge_decision_reason: Option<String>,
    pub(super) merged_into_id: Option<i64>,
    pub(super) usage_json: Option<String>,
    pub(super) created_at: i64,
    pub(super) updated_at: i64,
    #[serde(default)]
    pub(super) retry_count: i64,
    #[serde(default)]
    pub(super) next_retry_at: i64,
}

pub(crate) fn legacy_rebuild_backup_kv_key(day_key: &str) -> String {
    format!("{LEGACY_REBUILD_BACKUP_KV_PREFIX}{day_key}")
}

/// 检查指定日期是否存在尚未成功恢复的旧版 v19 重建快照（若存在则禁止自动规划/消费半成品，B3）。
pub(crate) fn has_unrecovered_legacy_backup_for_day(conn: &Connection, day_key: &str) -> bool {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM kv WHERE key = ?1)",
        [legacy_rebuild_backup_kv_key(day_key)],
        |r| r.get::<_, i64>(0),
    )
    .unwrap_or(1)
        != 0
}

/// 安全恢复旧版 v19 重建中断遗留在 `kv` 中的完整动态快照（B3 / P1-10 / P1-12）：
/// - 对每个 `sr:dynamics_rebuild_backup:<day_key>` 在单事务内校验快照、还原原始 ID/摘要/样本/合并关系后，再精确删除该键；
/// - 若任意快照损坏或恢复失败，完整保留原始 `kv` 键不删除，并返回可诊断错误以暂停该日期的自动调度与重建。
pub(crate) fn recover_legacy_rebuild_backups(conn: &Connection) -> AppResult<usize> {
    let pattern = format!("{LEGACY_REBUILD_BACKUP_KV_PREFIX}%");
    let entries: Vec<(String, String)> = {
        let mut stmt = conn.prepare("SELECT key, value FROM kv WHERE key LIKE ?1 ORDER BY key ASC")?;
        let rows = stmt.query_map([pattern], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    if entries.is_empty() {
        return Ok(0);
    }

    let mut recovered = 0usize;
    let mut errors: Vec<String> = Vec::new();
    for (key, raw) in entries {
        let Some(day_key) = key.strip_prefix(LEGACY_REBUILD_BACKUP_KV_PREFIX) else {
            continue;
        };
        let restore_one = || -> AppResult<()> {
            let backup: Vec<LegacySegmentBackupRow> = serde_json::from_str(&raw)
                .map_err(|e| AppError::msg(format!("旧版重建快照 {day_key} JSON 损坏：{e}")))?;
            if backup.is_empty() {
                return Err(AppError::msg(format!("旧版重建快照 {day_key} 内容为空，拒绝静默删除")));
            }
            let (day_start, day_end) = repo::local_day_bounds(day_key)?;
            let tx = conn.unchecked_transaction()?;
            tx.execute(
                "DELETE FROM sr_segments WHERE start_ms >= ?1 AND start_ms < ?2",
                params![day_start, day_end],
            )?;
            for row in &backup {
                tx.execute(
                    "INSERT INTO sr_segments (
                       id, day_key, start_ms, end_ms, status, error, frame_count,
                       samples_json, apps_json, titles_json, ai_provider, ai_model,
                       output_text, structured_json, categories_json, merged_flag,
                       merge_attempted, merge_forced, merge_prev_id, merge_decision_reason,
                       merged_into_id, usage_json, created_at, updated_at, retry_count, next_retry_at
                     ) VALUES (
                       ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12,
                       ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26
                     )",
                    params![
                        row.id,
                        row.day_key,
                        row.start_ms,
                        row.end_ms,
                        row.status,
                        row.error,
                        row.frame_count,
                        row.samples_json,
                        row.apps_json,
                        row.titles_json,
                        row.ai_provider,
                        row.ai_model,
                        row.output_text,
                        row.structured_json,
                        row.categories_json,
                        row.merged_flag,
                        row.merge_attempted,
                        row.merge_forced,
                        row.merge_prev_id,
                        row.merge_decision_reason,
                        row.merged_into_id,
                        row.usage_json,
                        row.created_at,
                        row.updated_at,
                        row.retry_count,
                        row.next_retry_at,
                    ],
                )?;
            }
            tx.execute("DELETE FROM kv WHERE key = ?1", [&key])?;
            tx.commit()?;
            Ok(())
        };

        match restore_one() {
            Ok(()) => recovered += 1,
            Err(err) => {
                tracing::error!(day_key = %day_key, "恢复旧版动态重建快照失败（已保留原始备份）：{err}");
                errors.push(err.to_string());
            }
        }
    }

    if !errors.is_empty() {
        return Err(AppError::msg(format!(
            "部分旧版动态重建快照恢复失败（原始备份已保留）：{}",
            errors.join("；")
        )));
    }
    Ok(recovered)
}

/// 放弃指定批次的暂存重建数据，主表 `sr_segments` 毫发无损（B3 / P1-10）。
pub(crate) fn abort_staged_rebuild(conn: &Connection, batch_id: &str) -> AppResult<usize> {
    let n = conn.execute(
        "DELETE FROM sr_segments_staging WHERE batch_id = ?1",
        [batch_id],
    )?;
    Ok(n)
}

/// 在独立暂存表 `sr_segments_staging` 中规划新版本分段；整个重建期间不修改主表 `sr_segments`（B3 / P1-10）。
pub(crate) fn prepare_staged_rebuild(
    conn: &Connection,
    day_key: &str,
    batch_id: &str,
    now: i64,
    dur_ms: i64,
    iv_ms: i64,
) -> AppResult<Vec<i64>> {
    let (day_start, day_end) = repo::local_day_bounds(day_key)?;
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "DELETE FROM sr_segments_staging WHERE batch_id = ?1",
        [batch_id],
    )?;
    plan_day_segments_into(&tx, day_key, now, dur_ms, iv_ms, SegmentTable::Staging(batch_id))?;

    let queue: Vec<i64> = {
        let mut stmt = tx.prepare(
            "SELECT id FROM sr_segments_staging
             WHERE batch_id = ?1
               AND start_ms >= ?2 AND start_ms < ?3
               AND (merged_into_id IS NULL OR merged_into_id <= 0)
               AND status <> 'completed'
             ORDER BY start_ms ASC",
        )?;
        let rows = stmt.query_map(params![batch_id, day_start, day_end], |r| r.get::<_, i64>(0))?;
        rows.collect::<Result<Vec<_>, _>>()?
    };

    if queue.is_empty() {
        drop(tx);
        return Ok(Vec::new());
    }
    tx.commit()?;
    Ok(queue)
}

#[derive(Clone, Debug)]
struct StagedSegmentRow {
    id: i64,
    day_key: String,
    start_ms: i64,
    end_ms: i64,
    status: String,
    error: Option<String>,
    frame_count: i64,
    samples_json: String,
    apps_json: String,
    titles_json: String,
    ai_provider: Option<String>,
    ai_model: Option<String>,
    output_text: Option<String>,
    structured_json: Option<String>,
    categories_json: String,
    merged_flag: i64,
    merge_attempted: i64,
    merge_forced: i64,
    merge_prev_id: Option<i64>,
    merge_decision_reason: Option<String>,
    merged_into_id: Option<i64>,
    usage_json: Option<String>,
    created_at: i64,
    updated_at: i64,
    retry_count: i64,
    next_retry_at: i64,
}

/// 版本化重建原子提交：事务内复核取消标志与暂存根段完整性，通过后在单事务内替换主表 `sr_segments` 并清理暂存表（B3 / P1-10）。
pub(crate) fn commit_staged_rebuild(
    conn: &Connection,
    day_key: &str,
    batch_id: &str,
    is_cancelled: impl Fn() -> bool,
) -> AppResult<bool> {
    let (day_start, day_end) = repo::local_day_bounds(day_key)?;
    let tx = conn.unchecked_transaction()?;
    if is_cancelled() {
        tx.execute("DELETE FROM sr_segments_staging WHERE batch_id = ?1", [batch_id])?;
        tx.commit()?;
        return Ok(false);
    }

    let staged: Vec<StagedSegmentRow> = {
        let mut stmt = tx.prepare(
            "SELECT id, day_key, start_ms, end_ms, status, error, frame_count,
                    samples_json, apps_json, titles_json, ai_provider, ai_model,
                    output_text, structured_json, categories_json, merged_flag,
                    merge_attempted, merge_forced, merge_prev_id, merge_decision_reason,
                    merged_into_id, usage_json, created_at, updated_at,
                    COALESCE(retry_count, 0), COALESCE(next_retry_at, 0)
             FROM sr_segments_staging
             WHERE batch_id = ?1
             ORDER BY id ASC",
        )?;
        let rows = stmt.query_map([batch_id], |r| {
            Ok(StagedSegmentRow {
                id: r.get(0)?,
                day_key: r.get(1)?,
                start_ms: r.get(2)?,
                end_ms: r.get(3)?,
                status: r.get(4)?,
                error: r.get(5)?,
                frame_count: r.get(6)?,
                samples_json: r.get(7)?,
                apps_json: r.get(8)?,
                titles_json: r.get(9)?,
                ai_provider: r.get(10)?,
                ai_model: r.get(11)?,
                output_text: r.get(12)?,
                structured_json: r.get(13)?,
                categories_json: r.get(14)?,
                merged_flag: r.get(15)?,
                merge_attempted: r.get(16)?,
                merge_forced: r.get(17)?,
                merge_prev_id: r.get(18)?,
                merge_decision_reason: r.get(19)?,
                merged_into_id: r.get(20)?,
                usage_json: r.get(21)?,
                created_at: r.get(22)?,
                updated_at: r.get(23)?,
                retry_count: r.get(24)?,
                next_retry_at: r.get(25)?,
            })
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };

    let root_rows: Vec<&StagedSegmentRow> = staged
        .iter()
        .filter(|r| r.merged_into_id.unwrap_or(0) <= 0)
        .collect();
    let has_completed = root_rows.iter().any(|r| r.status == "completed");
    let all_settled = !root_rows.is_empty()
        && root_rows
            .iter()
            .all(|r| r.status == "completed" || r.status == "skipped");

    if !has_completed || !all_settled {
        tx.execute("DELETE FROM sr_segments_staging WHERE batch_id = ?1", [batch_id])?;
        tx.commit()?;
        return Ok(false);
    }

    tx.execute(
        "DELETE FROM sr_segments WHERE start_ms >= ?1 AND start_ms < ?2",
        params![day_start, day_end],
    )?;

    let mut id_map: HashMap<i64, i64> = HashMap::with_capacity(staged.len());
    for row in &staged {
        tx.execute(
            "INSERT INTO sr_segments (
               day_key, start_ms, end_ms, status, error, frame_count,
               samples_json, apps_json, titles_json, ai_provider, ai_model,
               output_text, structured_json, categories_json, merged_flag,
               merge_attempted, merge_forced, merge_prev_id, merge_decision_reason,
               merged_into_id, usage_json, created_at, updated_at, retry_count, next_retry_at
             ) VALUES (
               ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12,
               ?13, ?14, ?15, ?16, ?17, NULL, ?18, NULL, ?19, ?20, ?21, ?22, ?23
             )",
            params![
                row.day_key,
                row.start_ms,
                row.end_ms,
                row.status,
                row.error,
                row.frame_count,
                row.samples_json,
                row.apps_json,
                row.titles_json,
                row.ai_provider,
                row.ai_model,
                row.output_text,
                row.structured_json,
                row.categories_json,
                row.merged_flag,
                row.merge_attempted,
                row.merge_forced,
                row.merge_decision_reason,
                row.usage_json,
                row.created_at,
                row.updated_at,
                row.retry_count,
                row.next_retry_at,
            ],
        )?;
        id_map.insert(row.id, tx.last_insert_rowid());
    }

    // 重映射合并指向 ID（staging ID -> 主表新 ID）
    for row in &staged {
        if row.merged_into_id.is_none() && row.merge_prev_id.is_none() {
            continue;
        }
        let Some(&new_id) = id_map.get(&row.id) else {
            continue;
        };
        let mapped_into = row.merged_into_id.and_then(|old| id_map.get(&old).copied());
        let mapped_prev = row.merge_prev_id.and_then(|old| id_map.get(&old).copied());
        tx.execute(
            "UPDATE sr_segments SET merged_into_id = ?1, merge_prev_id = ?2 WHERE id = ?3",
            params![mapped_into, mapped_prev, new_id],
        )?;
    }

    tx.execute("DELETE FROM sr_segments_staging WHERE batch_id = ?1", [batch_id])?;
    tx.commit()?;
    Ok(true)
}

