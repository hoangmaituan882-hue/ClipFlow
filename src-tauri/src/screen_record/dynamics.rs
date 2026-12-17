//! 「屏幕时间 · 动态」底层引擎（分段规划、视觉 AI v2 归纳与跨段语义合并）。
//!
//! 版权与设计来源：分段贪心规划、Schema v2 归纳提示词与向后语义合并机制适配自
//! ScreenMemoDesktop (`woijfwefw/ScreenMemoDesktop`, AGPL-3.0-only)。
//! 所有 AI 请求统一复用 ClipFlow 的 `crate::ai`（共用服务商配置、DPAPI 加密密钥与网络代理）。

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};

use chrono::{Local, TimeZone};
use parking_lot::Mutex;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

use crate::ai::{self, CustomStreamOptions, Piece, Prepared};
use crate::error::{AppError, AppResult};
use crate::events;
use crate::screen_record::storage_stats;
use crate::settings::ScreenRecordSettings;
use crate::state::state;
use crate::storage::now_ms;
use crate::storage::screen_record::{self as repo, SrFrameItem};

const UI_SAMPLE_LIMIT: usize = 20;
const AI_MAX_IMAGES: usize = 8;
const AI_IMAGE_MAX_SIDE: u32 = 960;
const DAY_MS: i64 = 24 * 3_600_000;
/// 单个失败分段允许自动归纳的最大重试次数（超过后仅由用户手动触发，P1-10 / D5）。
pub(crate) const MAX_AUTO_SEGMENT_RETRIES: i64 = 3;
/// 自动归纳每日总失败预算（达到上限后自动关闭 `auto_summarize` 转手动，P1-10 / D5）。
pub(crate) const AUTO_DAILY_FAILURE_BUDGET: i64 = 6;
const AUTO_FAIL_BUDGET_KV_PREFIX: &str = "sr:dynamics_auto_fail:";
const LEGACY_REBUILD_BACKUP_KV_PREFIX: &str = "sr:dynamics_rebuild_backup:";

/// 动态表操作目标：主表 `sr_segments` 或版本化重建暂存表 `sr_segments_staging`（B3 / P1-10）。
#[derive(Clone, Copy, Debug)]
pub(crate) enum SegmentTable<'a> {
    Main,
    Staging(&'a str),
}

impl SegmentTable<'_> {
    fn table_name(&self) -> &'static str {
        match self {
            Self::Main => "sr_segments",
            Self::Staging(_) => "sr_segments_staging",
        }
    }
}

/// 发起动态 AI 请求前的阻断分类，确保隐私排除 / 离线撤权 / 目标缺失与真实远程失败严格区分（B5 / P1-10）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum DispatchBlockReason {
    OfflineOrRevoked(String),
    ModelUnavailable(String),
    TargetMissing(String),
    PrivacyExcluded(String),
}

impl DispatchBlockReason {
    fn message(&self) -> &str {
        match self {
            Self::OfflineOrRevoked(m)
            | Self::ModelUnavailable(m)
            | Self::TargetMissing(m)
            | Self::PrivacyExcluded(m) => m,
        }
    }
}

/// 单段动态归纳的结构化执行结果（B4 / B5 / P1-10）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum SegmentRunOutcome {
    Completed(i64),
    SkippedNoActivityOrPrivacy(String),
    PausedOfflineOrRevoked(String),
    /// 模型配置失效或本地密钥不可读：暂停批次、保持原分段状态、零远程请求、零每日预算（B5）。
    PausedModelOrKeyUnavailable(String),
    /// 本地数据库或图片准备任务异常：绝不消耗每日远程失败预算；数据库不可写时中止批次（B5）。
    LocalFailure {
        message: String,
        abort_batch: bool,
    },
    /// 真实远程请求失败或模型返回解析失败：持久化有限退避，并计入每日自动失败预算 +1（B5）。
    RemoteOrParseFailed(String),
    TargetMissing(String),
}

/// 批次调度器对单段结果的统一状态转移决策（生产调度循环与 B5 回归测试共用同一纯逻辑）。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct BatchStepEffects {
    pub done_delta: usize,
    pub failed_delta: usize,
    pub pause_batch: bool,
    pub consume_auto_daily_budget: bool,
}

/// 自动归纳每日预算写库结果分类（B5-A）：
/// 预算持久化失败时绝不伪造达到上限并关闭 `auto_summarize`，而是暂停批次等待恢复。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum AutoBudgetUpdate {
    Continue,
    BudgetExhaustedDisableAuto,
    PauseLocalDbError,
}

pub(crate) fn evaluate_auto_daily_budget_update(res: AppResult<i64>) -> AutoBudgetUpdate {
    match res {
        Ok(daily_fails) if daily_fails >= AUTO_DAILY_FAILURE_BUDGET => {
            AutoBudgetUpdate::BudgetExhaustedDisableAuto
        }
        Ok(_) => AutoBudgetUpdate::Continue,
        Err(_) => AutoBudgetUpdate::PauseLocalDbError,
    }
}

/// 将 `ai::execute_prepared_stream_gated_typed` 的错误精确映射为 `SegmentRunOutcome`（B5-A）：
/// 本地构造失败（无效 URL/协议/请求头）与门禁拦截绝不计为远程失败、不扣每日预算。
pub(crate) fn classify_stream_dispatch_error(
    err: ai::AttemptDispatchError,
    attempts_allowed: usize,
    pre_block: Option<DispatchBlockReason>,
) -> SegmentRunOutcome {
    match err {
        ai::AttemptDispatchError::LocalPrep(e) => {
            SegmentRunOutcome::PausedModelOrKeyUnavailable(e.to_string())
        }
        ai::AttemptDispatchError::Blocked(e) => {
            if attempts_allowed == 0 {
                match pre_block {
                    Some(DispatchBlockReason::OfflineOrRevoked(m)) => {
                        SegmentRunOutcome::PausedOfflineOrRevoked(m)
                    }
                    Some(DispatchBlockReason::ModelUnavailable(m)) => {
                        SegmentRunOutcome::PausedModelOrKeyUnavailable(m)
                    }
                    Some(DispatchBlockReason::TargetMissing(m)) => {
                        SegmentRunOutcome::TargetMissing(m)
                    }
                    Some(DispatchBlockReason::PrivacyExcluded(m)) => {
                        SegmentRunOutcome::SkippedNoActivityOrPrivacy(m)
                    }
                    None => SegmentRunOutcome::PausedModelOrKeyUnavailable(e.to_string()),
                }
            } else {
                // 首请求已发出并收到 400/422 后，重试阶段遇到撤权/离线/隐私变更
                match pre_block {
                    Some(DispatchBlockReason::OfflineOrRevoked(m)) => {
                        SegmentRunOutcome::PausedOfflineOrRevoked(m)
                    }
                    Some(DispatchBlockReason::ModelUnavailable(m)) => {
                        SegmentRunOutcome::PausedModelOrKeyUnavailable(m)
                    }
                    Some(DispatchBlockReason::TargetMissing(m)) => {
                        SegmentRunOutcome::TargetMissing(m)
                    }
                    Some(DispatchBlockReason::PrivacyExcluded(m)) => {
                        SegmentRunOutcome::SkippedNoActivityOrPrivacy(m)
                    }
                    None => SegmentRunOutcome::RemoteOrParseFailed(e.to_string()),
                }
            }
        }
        ai::AttemptDispatchError::Remote(e) => SegmentRunOutcome::RemoteOrParseFailed(e.to_string()),
    }
}

pub(crate) fn classify_batch_step_outcome(
    outcome: &SegmentRunOutcome,
    auto_triggered: bool,
) -> BatchStepEffects {
    match outcome {
        SegmentRunOutcome::Completed(_) => BatchStepEffects {
            done_delta: 1,
            ..Default::default()
        },
        SegmentRunOutcome::SkippedNoActivityOrPrivacy(_) | SegmentRunOutcome::TargetMissing(_) => {
            BatchStepEffects::default()
        }
        SegmentRunOutcome::PausedOfflineOrRevoked(_)
        | SegmentRunOutcome::PausedModelOrKeyUnavailable(_) => BatchStepEffects {
            pause_batch: true,
            ..Default::default()
        },
        SegmentRunOutcome::LocalFailure { abort_batch, .. } => BatchStepEffects {
            done_delta: 0,
            failed_delta: 1,
            pause_batch: *abort_batch,
            consume_auto_daily_budget: false,
        },
        SegmentRunOutcome::RemoteOrParseFailed(_) => BatchStepEffects {
            done_delta: 0,
            failed_delta: 1,
            pause_batch: false,
            consume_auto_daily_budget: auto_triggered,
        },
    }
}

// ───────────────────────── 对外传输结构 ─────────────────────────

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentAppShare {
    pub app_id: Option<i64>,
    pub exe_key: String,
    pub display_name: String,
    pub icon_rel_path: Option<String>,
    pub dominant_color: Option<String>,
    pub frames: i64,
    pub duration_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentTitleItem {
    pub app_id: Option<i64>,
    pub title: String,
    pub domain: Option<String>,
    pub frames: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentUsageSummary {
    pub requests: i64,
    pub input_chars: i64,
    pub output_chars: i64,
    pub elapsed_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DynamicsSegmentRow {
    pub id: i64,
    pub day_key: String,
    pub start_ms: i64,
    pub end_ms: i64,
    pub status: String,
    pub error: Option<String>,
    pub frame_count: i64,
    pub samples_total: i64,
    pub samples: Vec<SrFrameItem>,
    pub apps: Vec<SegmentAppShare>,
    pub titles: Vec<SegmentTitleItem>,
    pub ai_provider: Option<String>,
    pub ai_model: Option<String>,
    pub output_text: Option<String>,
    pub structured_json: Option<String>,
    pub categories: Vec<String>,
    pub merged: bool,
    pub merge_attempted: bool,
    pub merge_forced: bool,
    pub merge_prev_id: Option<i64>,
    pub merge_decision_reason: Option<String>,
    pub usage: SegmentUsageSummary,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DynamicsBatchStatus {
    pub running: bool,
    pub mode: String,
    pub day_key: Option<String>,
    pub active_segment_id: Option<i64>,
    pub stage: String,
    pub done: usize,
    pub total: usize,
    pub failed: usize,
    pub streaming_text: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DynamicsDaySnapshot {
    pub day_key: String,
    pub segments: Vec<DynamicsSegmentRow>,
    pub recorded_days: Vec<String>,
    pub ai_ready: bool,
    pub moments_model_label: Option<String>,
    pub chat_model_label: Option<String>,
    pub batch: DynamicsBatchStatus,
    /// 当日疑似历史思考链泄露或解析异常的伪成功片段数量（供界面提示一键重置重跑）
    #[serde(default)]
    pub malformed_count: usize,
}

// ───────────────────────── 运行态（全局唯一批处理槽） ─────────────────────────

struct BatchRuntime {
    running: AtomicBool,
    cancel: AtomicBool,
    status: Mutex<DynamicsBatchStatus>,
}

static BATCH_RT: OnceLock<BatchRuntime> = OnceLock::new();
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

fn record_segment_failure_in_table(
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

fn mark_segment_skipped_in_table(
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
struct LegacySegmentBackupRow {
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
    #[serde(default)]
    retry_count: i64,
    #[serde(default)]
    next_retry_at: i64,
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

/// 自动归纳候选队列查询：严格仅选 `pending` 或未超重试上限且已过退避期的 `failed`，自动忽略 `skipped` 隐私/空段（B5 / P1-10）。
pub(crate) fn select_auto_batch_queue(
    conn: &Connection,
    day_key: &str,
    now: i64,
) -> AppResult<Vec<i64>> {
    let (day_start, day_end) = repo::local_day_bounds(day_key)?;
    let mut stmt = conn.prepare(
        "SELECT id FROM sr_segments
         WHERE start_ms >= ?1 AND start_ms < ?2
           AND (merged_into_id IS NULL OR merged_into_id <= 0)
           AND (
             status = 'pending'
             OR (
               status = 'failed'
               AND COALESCE(retry_count, 0) < ?3
               AND COALESCE(next_retry_at, 0) <= ?4
             )
           )
         ORDER BY start_ms ASC",
    )?;
    let rows = stmt.query_map(
        params![day_start, day_end, MAX_AUTO_SEGMENT_RETRIES, now],
        |r| r.get::<_, i64>(0),
    )?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

/// 严格过滤实际成功加载并编码的图片与对应帧，确保 prompt 序号 `#1..#k` 与证据帧数组 1:1 对齐（P1-11）。
pub(crate) fn filter_attached_frames_with_images<T>(
    frames: Vec<SrFrameItem>,
    encoded: Vec<Option<T>>,
) -> (Vec<SrFrameItem>, Vec<T>) {
    let mut attached = Vec::with_capacity(frames.len());
    let mut images = Vec::with_capacity(frames.len());
    for (frame, img_opt) in frames.into_iter().zip(encoded.into_iter()) {
        if let Some(img) = img_opt {
            attached.push(frame);
            images.push(img);
        }
    }
    (attached, images)
}

/// 从有序候选列表中按精确校验挑选首个可用模型，绝不因前一个失效配置静默回退默认模型而跳过后续视觉候选（P1-11）。
pub(crate) fn pick_first_valid_model_spec(
    providers: &[crate::settings::AiProvider],
    candidates: &[&str],
) -> Option<String> {
    for c in candidates {
        let trimmed = c.trim();
        if !trimmed.is_empty() && ai::resolve_exact_in_providers(providers, trimmed).is_some() {
            return Some(trimmed.to_string());
        }
    }
    None
}

fn batch_rt() -> &'static BatchRuntime {
    BATCH_RT.get_or_init(|| BatchRuntime {
        running: AtomicBool::new(false),
        cancel: AtomicBool::new(false),
        status: Mutex::new(DynamicsBatchStatus::default()),
    })
}

pub fn current_batch_status() -> DynamicsBatchStatus {
    batch_rt().status.lock().clone()
}

pub fn cancel_batch(app: &AppHandle) {
    let rt = batch_rt();
    rt.cancel.store(true, Ordering::SeqCst);
    let snap = rt.status.lock().clone();
    let _ = app.emit(events::SCREEN_RECORD_DYNAMICS_PROGRESS, &snap);
}

fn emit_batch_update(app: &AppHandle, mutate: impl FnOnce(&mut DynamicsBatchStatus)) {
    let snap = {
        let mut s = batch_rt().status.lock();
        mutate(&mut s);
        s.clone()
    };
    let _ = app.emit(events::SCREEN_RECORD_DYNAMICS_PROGRESS, &snap);
}

/// 解析「动态归纳」优先使用的模型 spec（`服务商id/模型名`）。
/// 按 B1 / D2 / P1-11：必须用户显式授权 `allow_ai_moments` 且全局未离线；
/// 每个候选均执行严格精确校验，失效配置不会静默回退默认模型而跳过视觉候选。
pub fn effective_moments_model_spec(app: &AppHandle) -> Option<String> {
    let st = state(app).settings();
    if st.general.offline_mode || !st.screen_record.allow_ai_moments {
        return None;
    }
    let candidates = [
        st.screen_record.moments_model.trim(),
        st.ai.vision_model.trim(),
        st.screen_record.chat_model.trim(),
        st.ai.default_model.trim(),
    ];
    if let Some(spec) = pick_first_valid_model_spec(&st.ai.providers, &candidates) {
        return Some(spec);
    }
    ai::resolve_model_info(app, None).map(|(pid, _, model)| format!("{pid}/{model}"))
}

/// 校验一个历史动态时段（`apps_json` + `[start_ms, end_ms)` 内的帧/会话）是否全部来自当前仍允许采集（`privacy_mode = 'capture'`）的应用（B2）。
/// 若 `apps_json` 损坏不可解析、无任何可证实的允许采集来源、或其中任一来源应用已被改为 `ignore`/`track_only`，则保守拒绝流入新的 AI 上下文（Suggestion 1）。
pub fn segment_is_capture_clean(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
    apps_json: &str,
) -> bool {
    let Ok(apps) = serde_json::from_str::<Vec<SegmentAppShare>>(apps_json) else {
        return false;
    };
    for a in &apps {
        let mode: Option<String> = if let Some(aid) = a.app_id {
            conn.query_row(
                "SELECT privacy_mode FROM sr_apps WHERE id = ?1",
                [aid],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten()
        } else if !a.exe_key.is_empty() {
            conn.query_row(
                "SELECT privacy_mode FROM sr_apps WHERE exe_key = ?1",
                [&a.exe_key],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten()
        } else {
            None
        };
        if mode.as_deref() != Some("capture") {
            return false;
        }
    }
    // 检查该时段内是否存在任何属于非 capture 应用的会话或截帧
    let has_excluded_session: bool = conn
        .query_row(
            "SELECT EXISTS(
               SELECT 1 FROM sr_sessions s
               JOIN sr_apps a ON a.id = s.app_id
               WHERE s.start_ms < ?2 AND s.end_ms > ?1
                 AND s.stage <> 'away'
                 AND a.privacy_mode <> 'capture'
             )",
            params![start_ms, end_ms],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(1)
        != 0;
    if has_excluded_session {
        return false;
    }
    let has_excluded_frame: bool = conn
        .query_row(
            "SELECT EXISTS(
               SELECT 1 FROM sr_frames f
               JOIN sr_apps a ON a.id = f.app_id
               WHERE f.ts_ms >= ?1 AND f.ts_ms < ?2
                 AND a.privacy_mode <> 'capture'
             )",
            params![start_ms, end_ms],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(1)
        != 0;
    if has_excluded_frame {
        return false;
    }
    // 若 apps_json 为空，必须至少存在一条当前可证实属于 capture 应用或无应用手动会话的记录，防止来源被清空的孤立历史摘要绕过检查
    if apps.is_empty() {
        let has_allowed_source: bool = conn
            .query_row(
                "SELECT EXISTS(
                   SELECT 1 FROM sr_sessions s
                   LEFT JOIN sr_apps a ON a.id = s.app_id
                   WHERE s.start_ms < ?2 AND s.end_ms > ?1
                     AND s.stage <> 'away'
                     AND (s.app_id IS NULL OR COALESCE(a.privacy_mode, 'ignore') = 'capture')
                 ) OR EXISTS(
                   SELECT 1 FROM sr_frames f
                   JOIN sr_apps a ON a.id = f.app_id
                   WHERE f.ts_ms >= ?1 AND f.ts_ms < ?2
                     AND a.privacy_mode = 'capture'
                 )",
                params![start_ms, end_ms],
                |r| r.get::<_, i64>(0),
            )
            .unwrap_or(0)
            != 0;
        if !has_allowed_source {
            return false;
        }
    }
    true
}

/// 每次实际发起动态 AI 请求（首轮归纳 / JSON 纠偏重试 / 合并判定 / 二阶段合并）前统一复核授权、离线态、时段来源与外发帧资格（B3 / B4 / B5）。
fn verify_moments_dispatch_in(
    app: &AppHandle,
    table: SegmentTable<'_>,
    segment_ids: &[i64],
    frame_ids: &[i64],
) -> Result<String, DispatchBlockReason> {
    let settings_all = state(app).settings();
    if settings_all.general.offline_mode || !settings_all.screen_record.allow_ai_moments {
        return Err(DispatchBlockReason::OfflineOrRevoked(
            "动态 AI 归纳授权已关闭或已切换至离线模式，已取消发送".into(),
        ));
    }
    let Some(spec) = effective_moments_model_spec(app) else {
        return Err(DispatchBlockReason::ModelUnavailable(
            "动态 AI 模型当前不可用，已取消发送".into(),
        ));
    };
    let tbl = table.table_name();
    let db_check: Result<(), DispatchBlockReason> = state(app)
        .db
        .with(|c| {
            for &sid in segment_ids {
                let row: Option<(i64, i64, String)> = c
                    .query_row(
                        &format!("SELECT start_ms, end_ms, apps_json FROM {tbl} WHERE id = ?1"),
                        [sid],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                    )
                    .optional()?;
                let Some((s_ms, e_ms, apps_json)) = row else {
                    return Ok(Err(DispatchBlockReason::TargetMissing(
                        "目标动态时段已不存在，已取消发送".into(),
                    )));
                };
                if !segment_is_capture_clean(c, s_ms, e_ms, &apps_json) {
                    return Ok(Err(DispatchBlockReason::PrivacyExcluded(
                        "该时段包含已隐私排除的应用，已取消向 AI 发送".into(),
                    )));
                }
            }
            for &fid in frame_ids {
                let row: Option<(String, Option<String>, String)> = c
                    .query_row(
                        "SELECT a.privacy_mode, f.redactions_json, COALESCE(f.ocr_status, 'legacy')
                         FROM sr_frames f
                         JOIN sr_apps a ON a.id = f.app_id
                         WHERE f.id = ?1",
                        [fid],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                    )
                    .optional()?;
                let ok = row.is_some_and(|(pm, red, status)| {
                    (status == "done" || status == "legacy")
                        && crate::screen_record::ocr_pipeline::frame_eligible_for_cloud_upload(
                            &pm,
                            red.as_deref(),
                        )
                });
                if !ok {
                    return Ok(Err(DispatchBlockReason::PrivacyExcluded(
                        "待发送截帧已不再满足隐私或脱敏前置条件，已取消向 AI 发送".into(),
                    )));
                }
            }
            Ok(Ok(()))
        })
        .unwrap_or_else(|e| Err(DispatchBlockReason::ModelUnavailable(format!("读取动态校验状态失败：{e}"))));
    db_check?;
    // DB 锁释放后再次复核动态 AI 授权与离线态，消除等锁期间撤权窗口
    let after_db = state(app).settings();
    if after_db.general.offline_mode || !after_db.screen_record.allow_ai_moments {
        return Err(DispatchBlockReason::OfflineOrRevoked(
            "动态 AI 归纳授权已关闭或已切换至离线模式，已取消发送".into(),
        ));
    }
    let Some(live_spec) = effective_moments_model_spec(app) else {
        return Err(DispatchBlockReason::ModelUnavailable(
            "动态 AI 模型当前不可用，已取消发送".into(),
        ));
    };
    if live_spec != spec {
        return Err(DispatchBlockReason::OfflineOrRevoked(
            "动态 AI 模型配置已变更，已取消本次发送".into(),
        ));
    }
    Ok(live_spec)
}

/// 解析「AI 助手对话」优先使用的模型 spec（全局离线时返回 `None`，调用方还需显式校验 `allow_ai_assistant` / `allow_ai_life`）。
pub fn effective_chat_model_spec(app: &AppHandle) -> Option<String> {
    let st = state(app).settings();
    if st.general.offline_mode {
        return None;
    }
    let candidates = [
        st.screen_record.chat_model.trim(),
        st.ai.default_model.trim(),
    ];
    if let Some(spec) = pick_first_valid_model_spec(&st.ai.providers, &candidates) {
        return Some(spec);
    }
    ai::resolve_model_info(app, None).map(|(pid, _, model)| format!("{pid}/{model}"))
}

fn model_label_for_spec(app: &AppHandle, spec: Option<&str>) -> Option<String> {
    let (_, pname, m) = ai::resolve_model_info(app, spec)?;
    Some(format!("{pname} · {m}"))
}

fn segment_params(cfg: &ScreenRecordSettings) -> (i64, i64) {
    let dur_s = i64::from(cfg.segment_duration_secs.clamp(60, 3600));
    let iv_s = i64::from(cfg.segment_sample_interval_secs.clamp(5, 120));
    (dur_s * 1000, iv_s * 1000)
}

// ───────────────────────── 贪心时间窗分段规划 ─────────────────────────

#[derive(Clone)]
struct RawFrameMeta {
    id: i64,
    ts_ms: i64,
}

#[derive(Clone)]
struct RawSessionMeta {
    start_ms: i64,
    end_ms: i64,
}

fn nearest_frame<'a>(frames: &'a [RawFrameMeta], target_ms: i64) -> Option<&'a RawFrameMeta> {
    frames
        .iter()
        .min_by_key(|f| (f.ts_ms - target_ms).abs())
}

/// 幂等规划指定日期的 `sr_segments`（与 ScreenMemo `planSegmentsIn` 对齐，并在无截图时优雅回落到前台会话切片）。
pub fn plan_day_segments_in(
    conn: &Connection,
    day_key: &str,
    now: i64,
    duration_ms: i64,
    sample_interval_ms: i64,
) -> AppResult<usize> {
    plan_day_segments_into(conn, day_key, now, duration_ms, sample_interval_ms, SegmentTable::Main)
}

fn plan_day_segments_into(
    conn: &Connection,
    day_key: &str,
    now: i64,
    duration_ms: i64,
    sample_interval_ms: i64,
    table: SegmentTable<'_>,
) -> AppResult<usize> {
    let (day_start, day_end) = repo::local_day_bounds(day_key)?;
    let frame_end = day_end.min(now.max(day_end));

    let frames: Vec<RawFrameMeta> = {
        let mut stmt = conn.prepare(
            "SELECT f.id, f.ts_ms
             FROM sr_frames f
             JOIN sr_apps a ON a.id = f.app_id
             WHERE f.ts_ms >= ?1 AND f.ts_ms < ?2
               AND a.privacy_mode = 'capture'
               AND COALESCE(f.ocr_status, 'legacy') IN ('done', 'legacy')
             ORDER BY f.ts_ms ASC",
        )?;
        let rows = stmt.query_map(params![day_start, frame_end], |r| {
            Ok(RawFrameMeta {
                id: r.get(0)?,
                ts_ms: r.get(1)?,
            })
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };

    // 0. 清理存量极短（< 60s）且无截帧的未归纳缝隙碎片（例如两段 5 分钟截帧之间因去重产生的 20 秒 0 帧缝隙）
    if matches!(table, SegmentTable::Main) {
        let mut stale_sliver_ids: Vec<i64> = Vec::new();
        {
            let mut stmt = conn.prepare(
                "SELECT s.id
                 FROM sr_segments s
                 WHERE s.day_key = ?1
                   AND s.status = 'pending'
                   AND COALESCE(s.frame_count, 0) = 0
                   AND (s.end_ms - s.start_ms) < 60000
                   AND EXISTS (
                       SELECT 1 FROM sr_segments o
                       WHERE o.day_key = s.day_key
                         AND o.id <> s.id
                         AND (ABS(o.start_ms - s.end_ms) <= 5000 OR ABS(s.start_ms - o.end_ms) <= 5000)
                   )",
            )?;
            let rows = stmt.query_map([day_key], |r| r.get::<_, i64>(0))?;
            for r in rows {
                stale_sliver_ids.push(r?);
            }
        }
        for sid in stale_sliver_ids {
            let _ = conn.execute("DELETE FROM sr_segments WHERE id = ?1", [sid]);
        }
    }

    let mut existing: Vec<(i64, i64)> = match table {
        SegmentTable::Main => {
            let mut stmt = conn.prepare(
                "SELECT start_ms, end_ms FROM sr_segments
                 WHERE end_ms > ?1 AND start_ms < ?2
                 ORDER BY start_ms ASC",
            )?;
            let rows = stmt.query_map(params![day_start - duration_ms, frame_end], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
            })?;
            rows.collect::<Result<Vec<_>, _>>()?
        }
        SegmentTable::Staging(bid) => {
            let mut stmt = conn.prepare(
                "SELECT start_ms, end_ms FROM sr_segments_staging
                 WHERE batch_id = ?1 AND end_ms > ?2 AND start_ms < ?3
                 ORDER BY start_ms ASC",
            )?;
            let rows = stmt.query_map(params![bid, day_start - duration_ms, frame_end], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
            })?;
            rows.collect::<Result<Vec<_>, _>>()?
        }
    };

    let mut created: usize = 0;

    // 1. 优先按截图帧贪心切片（ScreenMemo 原始策略；严格钳制在当日 day_end 内，不跨零点污染次日，S2）
    let mut cursor: usize = 0;
    let last_frame_ts = frames.last().map(|f| f.ts_ms).unwrap_or(0);
    while cursor < frames.len() {
        let Some(anchor) = frames.get(cursor) else {
            break;
        };
        let anchor_at = anchor.ts_ms;
        if anchor_at >= day_end {
            break;
        }
        if let Some((_, cov_end)) = existing
            .iter()
            .copied()
            .find(|(s, e)| anchor_at >= *s && anchor_at < *e)
        {
            while frames.get(cursor).is_some_and(|f| f.ts_ms < cov_end) {
                cursor += 1;
            }
            continue;
        }

        let win_start = anchor_at;
        let mut win_end = (win_start + duration_ms).min(day_end);
        if win_end > now {
            // 若当前段仍在活跃抓帧（最近 45 秒有新帧）则暂缓建段；已暂停/静默超过 45 秒则立即落段方便即时查看
            if now - last_frame_ts < 45_000 {
                break;
            }
            win_end = now.max(win_start + 5_000).min(day_end);
        }
        if win_end <= win_start {
            cursor += 1;
            continue;
        }

        if let Some((_, ov_end)) = existing
            .iter()
            .copied()
            .find(|(s, e)| *s < win_end && *e > win_start)
        {
            while frames.get(cursor).is_some_and(|f| f.ts_ms < ov_end) {
                cursor += 1;
            }
            continue;
        }

        let in_window: Vec<RawFrameMeta> = frames
            .iter()
            .filter(|f| f.ts_ms >= win_start && f.ts_ms < win_end)
            .cloned()
            .collect();

        if !in_window.is_empty() {
            let slots = ((win_end - win_start) / sample_interval_ms.max(5_000)).max(1) as usize;
            let mut picked_ids: Vec<i64> = Vec::new();
            let mut seen = HashSet::new();
            for idx in 0..slots {
                let target = win_start + (idx as i64) * sample_interval_ms;
                if let Some(near) = nearest_frame(&in_window, target) {
                    if seen.insert(near.id) {
                        picked_ids.push(near.id);
                    }
                }
            }
            if !picked_ids.is_empty() {
                let (apps, titles, fc) = compute_window_activity(conn, win_start, win_end)?;
                let samples_json = serde_json::to_string(&picked_ids).unwrap_or_else(|_| "[]".into());
                let apps_json = serde_json::to_string(&apps).unwrap_or_else(|_| "[]".into());
                let titles_json = serde_json::to_string(&titles).unwrap_or_else(|_| "[]".into());
                let changed = match table {
                    SegmentTable::Main => conn.execute(
                        "INSERT OR IGNORE INTO sr_segments
                           (day_key, start_ms, end_ms, status, frame_count, samples_json, apps_json, titles_json, created_at, updated_at)
                         VALUES (?1, ?2, ?3, 'pending', ?4, ?5, ?6, ?7, ?8, ?8)",
                        params![day_key, win_start, win_end, fc, samples_json, apps_json, titles_json, now],
                    )?,
                    SegmentTable::Staging(bid) => conn.execute(
                        "INSERT OR IGNORE INTO sr_segments_staging
                           (batch_id, day_key, start_ms, end_ms, status, frame_count, samples_json, apps_json, titles_json, created_at, updated_at)
                         VALUES (?1, ?2, ?3, ?4, 'pending', ?5, ?6, ?7, ?8, ?9, ?9)",
                        params![bid, day_key, win_start, win_end, fc, samples_json, apps_json, titles_json, now],
                    )?,
                };
                if changed > 0 {
                    created += 1;
                    existing.push((win_start, win_end));
                }
            }
        }

        while frames.get(cursor).is_some_and(|f| f.ts_ms < win_end) {
            cursor += 1;
        }
    }

    // 2. 补充未覆盖的前台会话切片（兼容未开启抓帧或仅记录窗口活动的用户，P1-09）：
    // 先把前台会话并集减去已有分段，再按 duration_ms 逐段切片，彻底消除长会话跨段后漏掉后半段的缺陷，且严格幂等。
    let sessions: Vec<RawSessionMeta> = {
        let mut stmt = conn.prepare(
            "SELECT s.start_ms, s.end_ms
             FROM sr_sessions s
             LEFT JOIN sr_apps a ON a.id = s.app_id
             WHERE s.start_ms < ?2 AND s.end_ms > ?1 AND s.stage <> 'away'
               AND (s.app_id IS NULL OR COALESCE(a.privacy_mode, 'ignore') = 'capture')
             ORDER BY s.start_ms ASC",
        )?;
        let rows = stmt.query_map(params![day_start, day_end], |r| {
            Ok(RawSessionMeta {
                start_ms: r.get(0)?,
                end_ms: r.get(1)?,
            })
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };

    // 合并相邻/重叠的前台活跃会话区间
    let mut merged_sessions: Vec<(i64, i64)> = Vec::new();
    for s in &sessions {
        let lo = s.start_ms.max(day_start);
        let hi = s.end_ms.min(day_end);
        if hi <= lo {
            continue;
        }
        if let Some(last) = merged_sessions.last_mut() {
            if lo <= last.1 {
                last.1 = last.1.max(hi);
                continue;
            }
        }
        merged_sessions.push((lo, hi));
    }

    // 规范化已覆盖分段并从活跃会话中扣除，得到所有未覆盖活跃子区间
    existing.sort_unstable_by_key(|&(s, e)| (s, e));
    let mut covered: Vec<(i64, i64)> = Vec::new();
    for &(s, e) in &existing {
        if e <= s {
            continue;
        }
        if let Some(last) = covered.last_mut() {
            if s <= last.1 {
                last.1 = last.1.max(e);
                continue;
            }
        }
        covered.push((s, e));
    }

    let mut uncovered: Vec<(i64, i64)> = Vec::new();
    for (s_lo, s_hi) in merged_sessions {
        let mut cur = s_lo;
        for &(c_lo, c_hi) in &covered {
            if c_hi <= cur {
                continue;
            }
            if c_lo >= s_hi {
                break;
            }
            if c_lo > cur {
                uncovered.push((cur, c_lo.min(s_hi)));
            }
            cur = cur.max(c_hi);
            if cur >= s_hi {
                break;
            }
        }
        if cur < s_hi {
            uncovered.push((cur, s_hi));
        }
    }

    let latest_sess_end = sessions.last().map(|s| s.end_ms).unwrap_or(0);
    let mut u_idx: usize = 0;
    let mut win_cursor: i64 = uncovered.first().map(|(a, _)| *a).unwrap_or(day_end);

    while u_idx < uncovered.len() {
        // 推进到第一个结束点晚于 win_cursor 的未覆盖区间
        while u_idx < uncovered.len() && uncovered[u_idx].1 <= win_cursor {
            u_idx += 1;
        }
        if u_idx >= uncovered.len() {
            break;
        }
        let win_start = win_cursor.max(uncovered[u_idx].0);
        if win_start >= day_end {
            break;
        }
        let mut win_end = (win_start + duration_ms).min(day_end);
        // 避免跨过后续已存在分段的起点
        if let Some(next_cov_start) = covered.iter().map(|(s, _)| *s).find(|&s| s > win_start) {
            win_end = win_end.min(next_cov_start);
        }
        if win_end > now {
            if now - latest_sess_end < 45_000 {
                break;
            }
            win_end = now.max(win_start + 15_000).min(day_end);
        }
        if win_end <= win_start {
            win_cursor = win_start + 1;
            continue;
        }

        let win_span = win_end - win_start;
        // 避免在两段已有分段之间生成 < 60s 的 0 帧缝隙碎片（如 18:18–18:18 · 1 分钟）
        let is_adjacent_seam = covered.iter().any(|&(c_lo, c_hi)| {
            (win_start - c_hi).abs() <= 5_000 || (c_lo - win_end).abs() <= 5_000
        });
        if is_adjacent_seam && win_span < 60_000 {
            win_cursor = win_end;
            continue;
        }

        // 计算 [win_start, win_end) 内累计未覆盖活跃时长
        let mut active_ms: i64 = 0;
        for &(ua, ub) in &uncovered[u_idx..] {
            if ua >= win_end {
                break;
            }
            let a = ua.max(win_start);
            let b = ub.min(win_end);
            if b > a {
                active_ms += b - a;
            }
        }

        let min_active_ms = if is_adjacent_seam { 60_000 } else { 15_000 };
        if active_ms >= min_active_ms {
            let (apps, titles, fc) = compute_window_activity(conn, win_start, win_end)?;
            if !apps.is_empty() || fc > 0 {
                let apps_json = serde_json::to_string(&apps).unwrap_or_else(|_| "[]".into());
                let titles_json = serde_json::to_string(&titles).unwrap_or_else(|_| "[]".into());
                let changed = match table {
                    SegmentTable::Main => conn.execute(
                        "INSERT OR IGNORE INTO sr_segments
                           (day_key, start_ms, end_ms, status, frame_count, samples_json, apps_json, titles_json, created_at, updated_at)
                         VALUES (?1, ?2, ?3, 'pending', ?4, '[]', ?5, ?6, ?7, ?7)",
                        params![day_key, win_start, win_end, fc, apps_json, titles_json, now],
                    )?,
                    SegmentTable::Staging(bid) => conn.execute(
                        "INSERT OR IGNORE INTO sr_segments_staging
                           (batch_id, day_key, start_ms, end_ms, status, frame_count, samples_json, apps_json, titles_json, created_at, updated_at)
                         VALUES (?1, ?2, ?3, ?4, 'pending', ?5, '[]', ?6, ?7, ?8, ?8)",
                        params![bid, day_key, win_start, win_end, fc, apps_json, titles_json, now],
                    )?,
                };
                if changed > 0 {
                    created += 1;
                    existing.push((win_start, win_end));
                }
            }
        }

        win_cursor = win_end;
    }

    Ok(created)
}

/// 统计任意时间窗口 `[start_ms, end_ms)` 内的真实帧数、应用占比与主要窗口标题。
fn compute_window_activity(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
) -> AppResult<(Vec<SegmentAppShare>, Vec<SegmentTitleItem>, i64)> {
    let mut app_map: HashMap<i64, SegmentAppShare> = HashMap::new();
    let mut title_map: HashMap<(Option<i64>, String), SegmentTitleItem> = HashMap::new();
    let mut frame_count: i64 = 0;

    // 1. 统计截图帧维度的应用与标题
    {
        let mut stmt = conn.prepare(
            "SELECT f.app_id, a.exe_key, a.display_name, a.icon_rel_path, a.dominant_color,
                    COALESCE(t.subwindow_name, t.raw_title, ''), t.domain
             FROM sr_frames f
             JOIN sr_apps a ON a.id = f.app_id
             LEFT JOIN sr_title_dict t ON t.id = f.title_id
             WHERE f.ts_ms >= ?1 AND f.ts_ms < ?2
               AND a.privacy_mode = 'capture'
               AND COALESCE(f.ocr_status, 'legacy') IN ('done', 'legacy')",
        )?;
        let rows = stmt.query_map(params![start_ms, end_ms], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, Option<String>>(6)?,
            ))
        })?;
        for row in rows {
            let (app_id, exe_key, display_name, icon, color, title, domain) = row?;
            frame_count += 1;
            let entry = app_map.entry(app_id).or_insert_with(|| SegmentAppShare {
                app_id: Some(app_id),
                exe_key,
                display_name,
                icon_rel_path: icon,
                dominant_color: color,
                frames: 0,
                duration_ms: 0,
            });
            entry.frames += 1;

            let clean_t = title.trim();
            if !clean_t.is_empty() {
                let key = (Some(app_id), clean_t.to_string());
                let te = title_map.entry(key).or_insert_with(|| SegmentTitleItem {
                    app_id: Some(app_id),
                    title: clean_t.to_string(),
                    domain,
                    frames: 0,
                });
                te.frames += 1;
            }
        }
    }

    // 2. 补充前台会话维度的时长与窗口标题（没有截图帧时仍保证精确百分比与标题列表）
    {
        let mut stmt = conn.prepare(
            "SELECT s.start_ms, s.end_ms, s.app_id,
                    COALESCE(a.exe_key, ''), COALESCE(a.display_name, ''),
                    a.icon_rel_path, a.dominant_color,
                    COALESCE(t.subwindow_name, t.raw_title, s.manual_note, ''), t.domain
             FROM sr_sessions s
             LEFT JOIN sr_apps a ON a.id = s.app_id
             LEFT JOIN sr_title_dict t ON t.id = s.title_id
             WHERE s.start_ms < ?2 AND s.end_ms > ?1 AND s.stage <> 'away'
               AND (s.app_id IS NULL OR COALESCE(a.privacy_mode, 'ignore') = 'capture')",
        )?;
        let rows = stmt.query_map(params![start_ms, end_ms], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, Option<i64>>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, Option<String>>(5)?,
                r.get::<_, Option<String>>(6)?,
                r.get::<_, String>(7)?,
                r.get::<_, Option<String>>(8)?,
            ))
        })?;
        for row in rows {
            let (s_start, s_end, app_id_opt, exe_key, display_name, icon, color, title, domain) = row?;
            let overlap = (s_end.min(end_ms) - s_start.max(start_ms)).max(0);
            if overlap <= 0 {
                continue;
            }
            if let Some(app_id) = app_id_opt {
                let entry = app_map.entry(app_id).or_insert_with(|| SegmentAppShare {
                    app_id: Some(app_id),
                    exe_key,
                    display_name: if display_name.is_empty() {
                        "Unknown".into()
                    } else {
                        display_name
                    },
                    icon_rel_path: icon,
                    dominant_color: color,
                    frames: 0,
                    duration_ms: 0,
                });
                entry.duration_ms += overlap;
            }
            let clean_t = title.trim();
            if !clean_t.is_empty() {
                let key = (app_id_opt, clean_t.to_string());
                let te = title_map.entry(key).or_insert_with(|| SegmentTitleItem {
                    app_id: app_id_opt,
                    title: clean_t.to_string(),
                    domain,
                    frames: 0,
                });
                if te.frames == 0 {
                    te.frames = (overlap / 5_000).max(1);
                }
            }
        }
    }

    let mut apps: Vec<SegmentAppShare> = app_map.into_values().collect();
    apps.sort_by(|a, b| {
        b.frames
            .cmp(&a.frames)
            .then_with(|| b.duration_ms.cmp(&a.duration_ms))
    });

    let mut titles: Vec<SegmentTitleItem> = title_map.into_values().collect();
    titles.sort_by(|a, b| b.frames.cmp(&a.frames));
    titles.truncate(12);

    Ok((apps, titles, frame_count))
}

fn load_frames_by_ids(conn: &Connection, ids: &[i64]) -> AppResult<Vec<SrFrameItem>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let placeholders = vec!["?"; ids.len()].join(",");
    let sql = format!(
        "SELECT f.id, f.ts_ms, f.session_id, f.app_id,
                a.exe_key, a.display_name, a.icon_rel_path, a.dominant_color,
                COALESCE(t.subwindow_name, t.raw_title, a.display_name), t.domain,
                f.rel_path, f.width, f.height, f.bytes, f.ocr_text, f.redactions_json, f.kpm,
                COALESCE(f.starred, 0), COALESCE(f.note, ''),
                COALESCE(f.ocr_engine, 'system'), f.ocr_confidence, COALESCE(f.ocr_degraded, 0), f.ocr_upgraded_at,
                COALESCE(f.ocr_status, 'legacy'), f.ocr_error, COALESCE(f.file_rev, 1)
         FROM sr_frames f
         JOIN sr_apps a ON a.id = f.app_id
         LEFT JOIN sr_title_dict t ON t.id = f.title_id
         WHERE f.id IN ({placeholders})
           AND a.privacy_mode = 'capture'
           AND COALESCE(f.ocr_status, 'legacy') IN ('done', 'legacy')
         ORDER BY f.ts_ms ASC"
    );
    let mut stmt = conn.prepare(&sql)?;
    let params_vec: Vec<&dyn rusqlite::ToSql> = ids.iter().map(|id| id as &dyn rusqlite::ToSql).collect();
    let rows = stmt.query_map(params_vec.as_slice(), |r| {
        Ok(SrFrameItem {
            id: r.get(0)?,
            ts_ms: r.get(1)?,
            session_id: r.get(2)?,
            app_id: r.get(3)?,
            exe_key: r.get(4)?,
            app_name: r.get(5)?,
            app_icon: r.get(6)?,
            app_color: r.get(7)?,
            subwindow_name: r.get(8)?,
            domain: r.get(9)?,
            rel_path: r.get(10)?,
            width: r.get(11)?,
            height: r.get(12)?,
            bytes: r.get(13)?,
            ocr_text: r.get(14)?,
            redactions_json: r.get(15)?,
            kpm: r.get(16)?,
            starred: r.get::<_, i64>(17).unwrap_or(0) != 0,
            note: r.get::<_, String>(18).unwrap_or_default(),
            ocr_engine: r.get::<_, String>(19).unwrap_or_else(|_| "system".into()),
            ocr_confidence: r.get::<_, Option<f64>>(20).unwrap_or(None),
            ocr_degraded: r.get::<_, i64>(21).unwrap_or(0) != 0,
            ocr_upgraded_at: r.get::<_, Option<i64>>(22).unwrap_or(None),
            ocr_status: r.get::<_, String>(23).unwrap_or_else(|_| "legacy".into()),
            ocr_error: r.get::<_, Option<String>>(24).unwrap_or(None),
            file_rev: r.get::<_, i64>(25).unwrap_or(1).max(1),
        })
    })?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

fn load_window_frames(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
    limit: usize,
) -> AppResult<Vec<SrFrameItem>> {
    let all = repo::list_frames_in_range_capture_only(conn, start_ms, end_ms, None, 2000)?;
    if all.len() <= limit || limit == 0 {
        return Ok(all);
    }
    let step = all.len() as f64 / limit as f64;
    let mut picked = Vec::with_capacity(limit);
    for i in 0..limit {
        let idx = ((i as f64) * step).floor() as usize;
        if let Some(f) = all.get(idx.min(all.len().saturating_sub(1))) {
            picked.push(f.clone());
        }
    }
    Ok(picked)
}

fn list_recorded_days_in(conn: &Connection) -> AppResult<Vec<String>> {
    let mut days = BTreeSet::new();
    {
        let mut stmt = conn.prepare(
            "SELECT DISTINCT day_key FROM sr_segments WHERE merged_into_id IS NULL ORDER BY day_key DESC LIMIT 90",
        )?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        for r in rows.flatten() {
            days.insert(r);
        }
    }
    {
        let mut stmt = conn.prepare(
            "SELECT DISTINCT date(ts_ms / 1000, 'unixepoch', 'localtime') FROM sr_frames ORDER BY 1 DESC LIMIT 60",
        )?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        for r in rows.flatten() {
            if !r.is_empty() {
                days.insert(r);
            }
        }
    }
    {
        let mut stmt = conn.prepare(
            "SELECT DISTINCT date(start_ms / 1000, 'unixepoch', 'localtime') FROM sr_sessions WHERE stage <> 'away' ORDER BY 1 DESC LIMIT 60",
        )?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        for r in rows.flatten() {
            if !r.is_empty() {
                days.insert(r);
            }
        }
    }
    Ok(days.into_iter().rev().collect())
}

fn read_segment_row_from_db(conn: &Connection, id: i64) -> AppResult<Option<DynamicsSegmentRow>> {
    read_segment_row_from_table(conn, SegmentTable::Main, id)
}

fn read_segment_row_from_table(
    conn: &Connection,
    table: SegmentTable<'_>,
    id: i64,
) -> AppResult<Option<DynamicsSegmentRow>> {
    let tbl = table.table_name();
    let raw = conn
        .query_row(
            &format!(
                "SELECT id, day_key, start_ms, end_ms, status, error,
                        frame_count, samples_json, apps_json, titles_json,
                        ai_provider, ai_model, output_text, structured_json, categories_json,
                        merged_flag, merge_attempted, merge_forced, merge_prev_id, merge_decision_reason, usage_json
                 FROM {tbl}
                 WHERE id = ?1"
            ),
            [id],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, i64>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, Option<String>>(5)?,
                    r.get::<_, i64>(6)?,
                    r.get::<_, String>(7)?,
                    r.get::<_, String>(8)?,
                    r.get::<_, String>(9)?,
                    r.get::<_, Option<String>>(10)?,
                    r.get::<_, Option<String>>(11)?,
                    r.get::<_, Option<String>>(12)?,
                    r.get::<_, Option<String>>(13)?,
                    r.get::<_, String>(14)?,
                    r.get::<_, i64>(15)?,
                    r.get::<_, i64>(16)?,
                    r.get::<_, i64>(17)?,
                    r.get::<_, Option<i64>>(18)?,
                    r.get::<_, Option<String>>(19)?,
                    r.get::<_, Option<String>>(20)?,
                ))
            },
        )
        .optional()?;

    let Some((
        seg_id,
        day_key,
        start_ms,
        end_ms,
        status,
        error,
        stored_fc,
        samples_json,
        _apps_json,
        _titles_json,
        ai_provider,
        ai_model,
        output_text,
        structured_json,
        categories_json,
        merged_flag,
        merge_attempted,
        merge_forced,
        merge_prev_id,
        merge_decision_reason,
        usage_json,
    )) = raw
    else {
        return Ok(None);
    };

    let sample_ids: Vec<i64> = serde_json::from_str(&samples_json).unwrap_or_default();
    let samples = if !sample_ids.is_empty() {
        let mut pick_ids = sample_ids.clone();
        if pick_ids.len() > UI_SAMPLE_LIMIT {
            let step = pick_ids.len() as f64 / UI_SAMPLE_LIMIT as f64;
            pick_ids = (0..UI_SAMPLE_LIMIT)
                .filter_map(|i| {
                    let idx = ((i as f64) * step).floor() as usize;
                    sample_ids.get(idx.min(sample_ids.len().saturating_sub(1))).copied()
                })
                .collect();
        }
        load_frames_by_ids(conn, &pick_ids)?
    } else {
        load_window_frames(conn, start_ms, end_ms, UI_SAMPLE_LIMIT)?
    };

    // 始终按当前应用隐私模式实时重算 apps/titles，绝不将已改为 ignore/track_only 应用的旧 JSON 带入新 AI 归纳（B2）
    let (apps, titles, frame_count) = compute_window_activity(conn, start_ms, end_ms)
        .unwrap_or_else(|_| (Vec::new(), Vec::new(), stored_fc));

    let categories: Vec<String> = serde_json::from_str(&categories_json).unwrap_or_default();
    let usage: SegmentUsageSummary = usage_json
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default();

    let samples_total = (sample_ids.len() as i64).max(samples.len() as i64).max(frame_count);

    Ok(Some(DynamicsSegmentRow {
        id: seg_id,
        day_key,
        start_ms,
        end_ms,
        status,
        error,
        frame_count,
        samples_total,
        samples,
        apps,
        titles,
        ai_provider,
        ai_model,
        output_text,
        structured_json,
        categories,
        merged: merged_flag != 0,
        merge_attempted: merge_attempted != 0,
        merge_forced: merge_forced != 0,
        merge_prev_id,
        merge_decision_reason,
        usage,
    }))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IslandActivity {
    start_ms: i64,
    end_ms: i64,
    title: String,
    summary: String,
}

pub fn latest_island_activity(app: &AppHandle) -> AppResult<Option<IslandActivity>> {
    let st = state(app);
    {
        let settings = st.settings.read();
        let cfg = &settings.screen_record;
        if !cfg.enabled || !cfg.island_sync || cfg.privacy_blur || !settings.island.toolbar_enabled {
            return Ok(None);
        }
    }
    if !super::island_state().is_some_and(|live| {
        !live.privacy_blur && !live.privacy_shield && !live.capture_paused && live.scene != "privacy"
    }) {
        return Ok(None);
    }
    let (start, end) = repo::local_day_bounds(&repo::today_day_key())?;
    st.db.with(|conn| {
        let row = conn.query_row(
            "SELECT start_ms, end_ms, structured_json FROM sr_segments
             WHERE start_ms >= ?1 AND start_ms < ?2 AND end_ms > ?3
               AND (merged_into_id IS NULL OR merged_into_id <= 0)
               AND status = 'completed' AND structured_json IS NOT NULL
             ORDER BY start_ms DESC LIMIT 1",
            params![start - 7 * DAY_MS, end, start],
            |row| Ok((row.get(0)?, row.get(1)?, row.get::<_, String>(2)?)),
        ).optional()?;
        let Some((start_ms, end_ms, raw)) = row else { return Ok(None) };
        let Ok(value) = serde_json::from_str::<Value>(&raw) else { return Ok(None) };
        let title = value["title"].as_str().unwrap_or_default().trim();
        let summary = value["overall_summary"].as_str().unwrap_or_default().trim();
        if title.is_empty() || is_malformed_summary_text(title) || is_malformed_summary_text(summary) {
            return Ok(None);
        }
        Ok(Some(IslandActivity {
            start_ms,
            end_ms,
            title: title.chars().take(80).collect(),
            summary: summary.chars().take(200).collect(),
        }))
    })
}

pub fn query_day_dynamics(
    app: &AppHandle,
    day_key: Option<&str>,
    plan_first: bool,
) -> AppResult<DynamicsDaySnapshot> {
    let dk = day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    let st = state(app);
    let cfg = st.settings().screen_record;
    let (dur_ms, iv_ms) = segment_params(&cfg);
    let now = now_ms();

    // 仅在无写锁占用时执行旧版 v19 快照安全恢复、残留暂存清理与增量规划，重建/批处理期间读路径直接读取主表完整旧版（B3 / B4）
    let mut_lock = dynamics_mutation_lock().try_lock().ok();
    let (segments, recorded_days) = st.db.with(|c| {
        if mut_lock.is_some() && !batch_rt().running.load(Ordering::SeqCst) {
            if let Err(err) = recover_legacy_rebuild_backups(c) {
                tracing::error!(day_key = %dk, "查询动态前恢复旧版重建快照失败（已保留备份并暂停当日规划）：{err}");
            }
            if let Err(err) = cleanup_orphaned_staging(c) {
                tracing::warn!(day_key = %dk, "清理残留重建暂存数据失败：{err}");
            }
            if plan_first && !has_unrecovered_legacy_backup_for_day(c, &dk) {
                if let Err(err) = plan_day_segments_in(c, &dk, now, dur_ms, iv_ms) {
                    tracing::warn!(day_key = %dk, "加载动态视图前增量规划分段失败：{err}");
                }
            }
        }
        let (day_start, day_end) = repo::local_day_bounds(&dk)?;
        let ids: Vec<i64> = {
            let mut stmt = c.prepare(
                "SELECT id FROM sr_segments
                 WHERE start_ms >= ?3 AND start_ms < ?2 AND end_ms > ?1
                   AND (merged_into_id IS NULL OR merged_into_id <= 0)
                 ORDER BY start_ms DESC",
            )?;
            let rows = stmt.query_map(params![day_start, day_end, day_start - 7 * DAY_MS], |r| {
                r.get::<_, i64>(0)
            })?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        let mut out = Vec::with_capacity(ids.len());
        for id in ids {
            if let Some(row) = read_segment_row_from_db(c, id)? {
                out.push(row);
            }
        }
        let days = list_recorded_days_in(c)?;
        Ok((out, days))
    })?;

    let moments_spec = effective_moments_model_spec(app);
    let chat_spec = effective_chat_model_spec(app);
    let moments_model_label = model_label_for_spec(app, moments_spec.as_deref());
    let chat_model_label = model_label_for_spec(app, chat_spec.as_deref());

    let malformed_count = segments.iter().filter(|s| is_segment_malformed(s)).count();

    Ok(DynamicsDaySnapshot {
        day_key: dk,
        segments,
        recorded_days,
        ai_ready: moments_model_label.is_some(),
        moments_model_label,
        chat_model_label,
        batch: current_batch_status(),
        malformed_count,
    })
}

/// 将指定日期疑似思考链泄露/格式损坏的历史伪成功动态重置为待归纳，方便重新用修复后的流程生成。
pub fn reset_malformed_segments(app: &AppHandle, day_key: Option<&str>) -> AppResult<usize> {
    let Ok(_lock) = dynamics_mutation_lock().try_lock() else {
        return Err(AppError::msg(
            "当前有动态归纳或合并任务正在运行，请等待完成或取消后再重置",
        ));
    };
    let dk = day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    let st = state(app);
    let reset_count = st.db.with(|c| {
        let (day_start, day_end) = repo::local_day_bounds(&dk)?;
        let ids: Vec<i64> = {
            let mut stmt = c.prepare(
                "SELECT id FROM sr_segments
                 WHERE start_ms >= ?3 AND start_ms < ?2 AND end_ms > ?1
                   AND (merged_into_id IS NULL OR merged_into_id <= 0)
                   AND status = 'completed'",
            )?;
            let rows = stmt.query_map(params![day_start, day_end, day_start - 7 * DAY_MS], |r| {
                r.get::<_, i64>(0)
            })?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        let mut count = 0usize;
        let now = now_ms();
        for id in ids {
            if let Some(row) = read_segment_row_from_db(c, id)? {
                if is_segment_malformed(&row) {
                    c.execute(
                        "UPDATE sr_segments
                         SET status = 'pending',
                             error = NULL,
                             output_text = NULL,
                             structured_json = NULL,
                             categories_json = '[]',
                             merge_attempted = 0,
                             merge_decision_reason = NULL,
                             updated_at = ?1
                         WHERE id = ?2",
                        params![now, id],
                    )?;
                    count += 1;
                }
            }
        }
        Ok(count)
    })?;
    if reset_count > 0 {
        let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("events"));
    }
    Ok(reset_count)
}

pub fn plan_day_segments(app: &AppHandle, day_key: Option<&str>) -> AppResult<usize> {
    let Ok(_lock) = dynamics_mutation_lock().try_lock() else {
        return Ok(0);
    };
    let dk = day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    let st = state(app);
    let cfg = st.settings().screen_record;
    let (dur_ms, iv_ms) = segment_params(&cfg);
    let created = st.db.with(|c| {
        if let Err(err) = recover_legacy_rebuild_backups(c) {
            if has_unrecovered_legacy_backup_for_day(c, &dk) {
                return Err(err);
            }
        }
        plan_day_segments_in(c, &dk, now_ms(), dur_ms, iv_ms)
    })?;
    if created > 0 {
        let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("events"));
    }
    Ok(created)
}

pub fn delete_segment(app: &AppHandle, segment_id: i64) -> AppResult<bool> {
    let Ok(_lock) = dynamics_mutation_lock().try_lock() else {
        return Err(AppError::msg(
            "当前有动态归纳或合并任务正在运行，请等待完成或取消后再删除",
        ));
    };
    let changed = state(app).db.with(|c| {
        let _ = c.execute(
            "DELETE FROM sr_segments WHERE merged_into_id = ?1",
            [segment_id],
        );
        let n = c.execute("DELETE FROM sr_segments WHERE id = ?1", [segment_id])?;
        Ok(n > 0)
    })?;
    if changed {
        let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("events"));
    }
    Ok(changed)
}

pub fn list_segment_frames(app: &AppHandle, segment_id: i64) -> AppResult<Vec<SrFrameItem>> {
    state(app).db.with(|c| {
        let span: Option<(i64, i64)> = c
            .query_row(
                "SELECT start_ms, end_ms FROM sr_segments WHERE id = ?1",
                [segment_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((start_ms, end_ms)) = span else {
            return Ok(Vec::new());
        };
        repo::list_frames_in_range(c, start_ms, end_ms, None, 600)
    })
}

// ───────────────────────── ScreenMemo v2 提示词与 JSON 解析 ─────────────────────────

fn fmt_hms_local(ts_ms: i64) -> String {
    Local
        .timestamp_millis_opt(ts_ms)
        .single()
        .map(|dt| dt.format("%H:%M:%S").to_string())
        .unwrap_or_else(|| "00:00:00".into())
}

fn fmt_hm_local(ts_ms: i64) -> String {
    Local
        .timestamp_millis_opt(ts_ms)
        .single()
        .map(|dt| dt.format("%H:%M").to_string())
        .unwrap_or_else(|| "00:00".into())
}

fn build_segment_system_prompt(english: bool, addon: &str) -> String {
    let mut base = if english {
        r#"You are a factual desktop activity summarizer for a personal screen memory timeline.
Inspect the provided chronologically ordered screenshots and window/OCR activity log for this time segment, then output ONE strict JSON object (no markdown fences, no commentary outside JSON).

Schema:
{
  "title": "Concise 4-10 word factual title of what happened (no timestamps)",
  "overall_summary": "1-3 crisp neutral sentences describing what the user worked on, viewed, or changed. No fluff, no 'the user was seen', no invented intent.",
  "steps": [
    { "from_image": 1, "to_image": 2, "label": "Short phase label", "detail": "One sentence detail", "highlight": true }
  ],
  "entities": [
    { "type": "project|file|url|person|tool|topic", "name": "Name", "note": "Optional brief context" }
  ],
  "notes": ["Up to 4 concrete facts, numbers, URLs, error codes, or decisions visible on screen"],
  "key_actions": [
    { "type": "login|payment|download|delete|send|permission|install|other", "app": "App name", "ref_image": 1, "detail": "Only record genuine sensitive/irreversible actions; otherwise leave []" }
  ],
  "categories": ["1-3 keys chosen from: coding, writing, reading, design, meeting, chat, browsing, media, planning, learning, system, idle"],
  "frames": [
    { "image": 1, "note": "Why this frame is representative" }
  ]
}

Rules:
- Stay strictly factual and grounded in the images/log. Never copy passwords, tokens, or bank card numbers.
- Mark 2-4 key transition steps with "highlight": true.
- Pick 1-3 representative frame indexes (1-based) in "frames"; if no images were provided, use [] for frames and 1 for from_image/to_image."#
            .to_string()
    } else {
        r#"你是一个客观严谨的个人屏幕记忆动态归纳引擎。
请根据提供的按时间排序的截图与窗口/文字活动日志，输出【唯一一个严格合法的 JSON 对象】（不要输出 Markdown 代码块标记，不要在 JSON 前后写任何解释）。

JSON 结构：
{
  "title": "6～18 字简洁客观的事件标题（不带时间戳，不说废话）",
  "overall_summary": "1～3 句精炼平实的客观摘要，直述做了什么、看了什么或改了什么；不要用『用户正在』之类的套话，不要臆测动机。",
  "steps": [
    { "from_image": 1, "to_image": 2, "label": "简短阶段节点（4～12 字）", "detail": "一句话说明这一步发生了什么", "highlight": true }
  ],
  "entities": [
    { "type": "project|file|url|person|tool|topic", "name": "实体名称", "note": "可选简短补充" }
  ],
  "notes": ["最多 4 条屏幕上出现的关键结论、数据、文件名、报错或网址要点"],
  "key_actions": [
    { "type": "login|payment|download|delete|send|permission|install|other", "app": "应用名", "ref_image": 1, "detail": "仅记录真正敏感或不可逆的操作（登录/支付/删除/发送/下载/授权）；没有则留空数组 []" }
  ],
  "categories": ["从以下英文键中选 1～3 个：coding, writing, reading, design, meeting, chat, browsing, media, planning, learning, system, idle"],
  "frames": [
    { "image": 1, "note": "一句话说明这张代表帧的画面" }
  ]
}

铁律：
- 完全忠实于截图与日志内容，绝不编造未出现的细节；绝不抄写密码、令牌或银行卡号。
- 严禁输出任何思考过程、分析草稿、审题自语或 Markdown 围栏；所有字段（title、overall_summary、steps、notes）必须使用自然流畅的简体中文（专有名词、应用名、文件名与代码标识除外）。
- 标出 2～4 个最重要的转折步骤（"highlight": true）。
- 在 "frames" 中选出 1～3 张最具代表性的截图序号（从 1 开始）；若本次无截图输入，frames 输出 []。"#
            .to_string()
    };

    let extra = addon.trim();
    if !extra.is_empty() {
        base.push_str(if english {
            "\n\nAdditional user preferences:\n"
        } else {
            "\n\n补充个人偏好：\n"
        });
        base.push_str(extra);
    }
    base
}

/// 剥离模型可能混在正文里的 `<think>...</think>`（含未闭合 `<think>` 与前置无开头标签的 `</think>`）。
pub(crate) fn strip_reasoning_text(raw: &str) -> String {
    let mut s = raw.replace("\r\n", "\n");
    // 1. 移除成对或未闭合的 `<think>...</think>`（ASCII 大小写不敏感，字节偏移严格一一对应）
    loop {
        let lower = s.to_ascii_lowercase();
        let Some(open) = lower.find("<think>") else {
            break;
        };
        let after = open + "<think>".len();
        if let Some(rel_close) = lower[after..].find("</think>") {
            let close_end = after + rel_close + "</think>".len();
            s.replace_range(open..close_end, "");
        } else {
            // 未闭合的思考标签：说明输出在思考阶段被截断，直接裁掉后面全部思考内容
            s.truncate(open);
            break;
        }
    }
    // 2. 兼容部分推理模板（如 DeepSeek-R1/vLLM 将 `<think>` 写在 prompt 模板里），正文开头直接是思考直到 `</think>`
    let lower = s.to_ascii_lowercase();
    if let Some(close) = lower.rfind("</think>") {
        s = s[close + "</think>".len()..].to_string();
    }
    s.trim().to_string()
}

/// 判断一段摘要文本是否明显属于泄露的模型思考/审题草稿而非面向用户的人话摘要。
pub(crate) fn is_malformed_summary_text(text: &str) -> bool {
    let t = text.trim();
    if t.is_empty() {
        return true;
    }
    let lower = t.to_ascii_lowercase();
    let leak_prefixes = [
        "we need ",
        "we should ",
        "let's inspect",
        "let's analyze",
        "lets analyze",
        "need analyze",
        "need produce",
        "output json",
        "<think",
        "我们来分析",
        "我们需要输出",
        "我们需要根据",
        "首先分析",
        "让我分析",
        "让我看看这些截图",
        "现在分析",
    ];
    if leak_prefixes.iter().any(|p| lower.starts_with(p)) {
        return true;
    }
    let leak_markers = [
        "need produce json",
        "answer only json",
        "answer with json only",
        "strict json object",
        "严格合法 json",
        "no markdown",
        "无 markdown",
        "\"overall_summary\"",
        "overall_summary:",
        "key_actions:",
        "highlight: true",
        "from_image",
        "to_image",
        "notes 最多",
    ];
    leak_markers.iter().any(|m| lower.contains(m))
}

/// 检测已落库的一条动态段是否属于历史思考链泄露/损坏的伪成功记录。
pub fn is_segment_malformed(seg: &DynamicsSegmentRow) -> bool {
    if seg.status != "completed" {
        return false;
    }
    let parsed: Option<Value> = seg
        .structured_json
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok());
    let title = parsed
        .as_ref()
        .and_then(|v| v["title"].as_str())
        .or_else(|| seg.output_text.as_deref().and_then(|s| s.lines().next()))
        .unwrap_or("")
        .trim();
    let summary = parsed
        .as_ref()
        .and_then(|v| v["overall_summary"].as_str())
        .or(seg.output_text.as_deref())
        .unwrap_or("")
        .trim();
    if is_malformed_summary_text(title) || is_malformed_summary_text(summary) {
        return true;
    }
    false
}

/// 从可能包含思考块、前后说明或 Markdown 代码围栏的模型输出中稳健提取目标 JSON 对象：
/// 枚举全部平衡 `{ ... }` 候选，优先选取最后一个包含核心业务字段的合法对象，不被草稿里的首个 `{` 卡死。
pub(crate) fn extract_json_object(raw: &str) -> Option<Value> {
    let cleaned = strip_reasoning_text(raw);
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
        if v.is_object() {
            return Some(v);
        }
    }
    // 去掉 ```json ... ``` 代码围栏
    let stripped = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```JSON"))
        .or_else(|| trimmed.strip_prefix("```"))
        .map(str::trim)
        .and_then(|s| s.strip_suffix("```"))
        .map(str::trim)
        .unwrap_or(trimmed);
    if let Ok(v) = serde_json::from_str::<Value>(stripped) {
        if v.is_object() {
            return Some(v);
        }
    }

    // 扫描所有顶层平衡的 `{ ... }` 候选对象（正确处理字符串字面量与转义引号）
    let bytes = stripped.as_bytes();
    let mut candidates: Vec<Value> = Vec::new();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] != b'{' {
            i += 1;
            continue;
        }
        let start = i;
        let mut depth: i32 = 0;
        let mut in_str = false;
        let mut escaped = false;
        let mut end_pos: Option<usize> = None;
        for (rel, &b) in bytes[start..].iter().enumerate() {
            if in_str {
                if escaped {
                    escaped = false;
                } else if b == b'\\' {
                    escaped = true;
                } else if b == b'"' {
                    in_str = false;
                }
                continue;
            }
            match b {
                b'"' => in_str = true,
                b'{' => depth += 1,
                b'}' => {
                    depth -= 1;
                    if depth == 0 {
                        end_pos = Some(start + rel);
                        break;
                    }
                }
                _ => {}
            }
        }
        if let Some(end) = end_pos {
            if let Ok(v) = serde_json::from_str::<Value>(&stripped[start..=end]) {
                if v.is_object() {
                    candidates.push(v);
                    i = end + 1;
                    continue;
                }
            }
        }
        i = start + 1;
    }

    if candidates.is_empty() {
        return None;
    }
    let has_expected_keys = |v: &Value| {
        v.get("title").and_then(Value::as_str).is_some()
            || v.get("overall_summary").and_then(Value::as_str).is_some()
            || v.get("same_event").and_then(Value::as_bool).is_some()
            || v.get("entries").and_then(Value::as_array).is_some()
    };
    candidates
        .iter()
        .rev()
        .find(|v| has_expected_keys(v))
        .cloned()
        .or_else(|| candidates.pop())
}

/// 将模型输出的 JSON 严格规整为 ScreenMemo v2 结构（拒绝思考链泄露与非 JSON 文本伪成功入库）。
fn normalize_v2_result(
    raw_text: &str,
    seg: &DynamicsSegmentRow,
    sent_frames: &[SrFrameItem],
    lang_code: &str,
) -> AppResult<(Value, String, Vec<String>)> {
    let obj = extract_json_object(raw_text)
        .ok_or_else(|| AppError::msg("模型未返回合法 JSON 摘要"))?;

    let title = obj["title"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_default();

    let overall_summary = obj["overall_summary"]
        .as_str()
        .or_else(|| obj["summary"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| title.clone());

    if title.is_empty() || overall_summary.is_empty() {
        return Err(AppError::msg("模型返回的 JSON 缺少标题或摘要字段"));
    }
    if is_malformed_summary_text(&title) || is_malformed_summary_text(&overall_summary) {
        return Err(AppError::msg("模型输出混入了思考草稿，已拦截避免污染时间线"));
    }

    let frame_at = |idx_1based: i64| -> Option<&SrFrameItem> {
        if idx_1based <= 0 || sent_frames.is_empty() {
            return None;
        }
        let i = (idx_1based - 1) as usize;
        sent_frames.get(i.min(sent_frames.len().saturating_sub(1)))
    };

    let mut steps_out = Vec::new();
    if let Some(arr) = obj["steps"].as_array() {
        let count = arr.len().max(1);
        for (idx, item) in arr.iter().enumerate() {
            let label = item["label"].as_str().map(str::trim).unwrap_or("");
            let detail = item["detail"].as_str().map(str::trim).unwrap_or("");
            if label.is_empty() && detail.is_empty() {
                continue;
            }
            let from_idx = item["from_image"].as_i64().unwrap_or(0);
            let to_idx = item["to_image"].as_i64().unwrap_or(from_idx);
            let f_from = frame_at(from_idx);
            let f_to = frame_at(to_idx);
            let frac_start = seg.start_ms + ((seg.end_ms - seg.start_ms) * (idx as i64)) / (count as i64);
            let frac_end = seg.start_ms + ((seg.end_ms - seg.start_ms) * ((idx + 1) as i64)) / (count as i64);
            let start_ms = f_from
                .map(|f| f.ts_ms)
                .unwrap_or(frac_start)
                .clamp(seg.start_ms, seg.end_ms);
            let end_ms = f_to
                .map(|f| f.ts_ms)
                .unwrap_or(frac_end)
                .clamp(start_ms, seg.end_ms);
            steps_out.push(json!({
                "start_ms": start_ms,
                "end_ms": end_ms,
                "label": if label.is_empty() { detail.chars().take(18).collect::<String>() } else { label.to_string() },
                "detail": detail,
                "highlight": item["highlight"].as_bool().unwrap_or(idx == 0 || idx + 1 == count),
                "from_frame": f_from.map(|f| f.id.to_string()),
                "to_frame": f_to.map(|f| f.id.to_string()),
            }));
        }
    }
    steps_out.sort_by_key(|s| s["start_ms"].as_i64().unwrap_or(seg.start_ms));

    let mut entities_out = Vec::new();
    if let Some(arr) = obj["entities"].as_array() {
        for item in arr.iter().take(16) {
            let name = item["name"].as_str().map(str::trim).unwrap_or("");
            if name.is_empty() {
                continue;
            }
            let etype = item["type"].as_str().map(str::trim).unwrap_or("topic");
            let note = item["note"].as_str().map(str::trim).filter(|s| !s.is_empty());
            entities_out.push(json!({
                "type": etype,
                "name": name,
                "note": note,
            }));
        }
    }

    let notes_out: Vec<String> = obj["notes"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::trim))
                .filter(|s| !s.is_empty())
                .take(8)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();

    let mut actions_out = Vec::new();
    if let Some(arr) = obj["key_actions"].as_array() {
        for item in arr.iter().take(8) {
            let detail = item["detail"].as_str().map(str::trim).unwrap_or("");
            let atype = item["type"].as_str().map(str::trim).unwrap_or("other");
            if detail.is_empty() {
                continue;
            }
            let ref_idx = item["ref_image"].as_i64().unwrap_or(0);
            let rf = frame_at(ref_idx);
            actions_out.push(json!({
                "type": atype,
                "app": item["app"].as_str().map(str::trim).unwrap_or(""),
                "detail": detail,
                "ref_ms": rf.map(|f| f.ts_ms).unwrap_or(seg.start_ms),
                "ref_image": rf.map(|f| f.id.to_string()),
            }));
        }
    }

    let mut categories: Vec<String> = obj["categories"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(|s| s.trim().to_ascii_lowercase()))
                .filter(|s| !s.is_empty())
                .take(4)
                .collect()
        })
        .unwrap_or_default();
    if categories.is_empty() {
        categories.push("browsing".into());
    }

    let mut frames_out = Vec::new();
    let mut seen_frames = HashSet::new();
    if let Some(arr) = obj["frames"].as_array() {
        for item in arr.iter().take(4) {
            let idx = item["image"].as_i64().unwrap_or(0);
            if let Some(f) = frame_at(idx) {
                if seen_frames.insert(f.id) {
                    frames_out.push(json!({
                        "frame": f.id.to_string(),
                        "note": item["note"].as_str().map(str::trim).unwrap_or(""),
                    }));
                }
            }
        }
    }
    if frames_out.is_empty() && !sent_frames.is_empty() {
        let mid = sent_frames.len() / 2;
        if let Some(f) = sent_frames.get(mid) {
            frames_out.push(json!({ "frame": f.id.to_string(), "note": "" }));
        }
    }

    let v2 = json!({
        "v": 2,
        "lang": lang_code,
        "title": title,
        "overall_summary": overall_summary,
        "steps": steps_out,
        "entities": entities_out,
        "notes": notes_out,
        "key_actions": actions_out,
        "categories": categories,
        "frames": frames_out,
        "originals": []
    });
    let output_text = format!("{title}\n\n{overall_summary}");
    Ok((v2, output_text, categories))
}

/// 从流式 JSON 文本里实时抽出 `title` 和 `overall_summary` 做友好流式预览（先剥离思考标签，不给用户看生 JSON）。
fn extract_stream_preview(buf: &str) -> String {
    let cleaned = strip_reasoning_text(buf);
    let buf = cleaned.as_str();
    fn grab_json_string(src: &str, key: &str) -> Option<String> {
        let needle = format!("\"{key}\"");
        let pos = src.find(&needle)?;
        let rest = &src[pos + needle.len()..];
        let colon = rest.find(':')?;
        let after = rest[colon + 1..].trim_start();
        if !after.starts_with('"') {
            return None;
        }
        let mut out = String::new();
        let mut escaped = false;
        for ch in after[1..].chars() {
            if escaped {
                match ch {
                    'n' => out.push(' '),
                    't' => out.push(' '),
                    other => out.push(other),
                }
                escaped = false;
                continue;
            }
            if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                break;
            } else {
                out.push(ch);
            }
        }
        Some(out)
    }

    let title = grab_json_string(buf, "title").unwrap_or_default();
    let summary = grab_json_string(buf, "overall_summary").unwrap_or_default();
    if !title.is_empty() && !summary.is_empty() {
        format!("{title}\n{summary}")
    } else if !title.is_empty() {
        title
    } else if !summary.is_empty() {
        format!("\n{summary}")
    } else {
        String::new()
    }
}

// ───────────────────────── 单段归纳 + 向后语义合并 ─────────────────────────

/// 单段归纳前置加载与隐私校验结果（供生产 `summarize_segment_once_in` 与 B5 回归测试共用，杜绝测试绕过生产判定）。
pub(crate) enum SegmentPrecheckResult {
    Ready {
        seg: DynamicsSegmentRow,
        prev_summary: Option<(i64, String, String)>,
    },
    SkippedPrivacy(String),
    Missing,
}

pub(crate) fn precheck_segment_in_db(
    conn: &Connection,
    table: SegmentTable<'_>,
    segment_id: i64,
    now: i64,
) -> AppResult<SegmentPrecheckResult> {
    let tbl = table.table_name();
    let Some(seg) = read_segment_row_from_table(conn, table, segment_id)? else {
        return Ok(SegmentPrecheckResult::Missing);
    };
    let apps_json: String = conn
        .query_row(
            &format!("SELECT apps_json FROM {tbl} WHERE id = ?1"),
            [segment_id],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or_else(|| "[]".into());
    if !segment_is_capture_clean(conn, seg.start_ms, seg.end_ms, &apps_json) {
        let reason = "该时段包含已隐私排除的应用，已跳过 AI 归纳".to_string();
        mark_segment_skipped_in_table(conn, table, segment_id, &reason, now)?;
        return Ok(SegmentPrecheckResult::SkippedPrivacy(reason));
    }
    let prev_raw: Option<(i64, i64, i64, String, String, String)> = match table {
        SegmentTable::Main => conn
            .query_row(
                "SELECT id, start_ms, end_ms, apps_json, structured_json, output_text FROM sr_segments
                 WHERE id <> ?1 AND status = 'completed'
                   AND (merged_into_id IS NULL OR merged_into_id <= 0)
                   AND end_ms <= ?2 AND (?2 - end_ms) <= 1800000
                 ORDER BY end_ms DESC LIMIT 1",
                params![segment_id, seg.start_ms],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, i64>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, Option<String>>(4)?.unwrap_or_default(),
                        r.get::<_, Option<String>>(5)?.unwrap_or_default(),
                    ))
                },
            )
            .optional()?,
        SegmentTable::Staging(bid) => conn
            .query_row(
                "SELECT id, start_ms, end_ms, apps_json, structured_json, output_text FROM sr_segments_staging
                 WHERE batch_id = ?3 AND id <> ?1 AND status = 'completed'
                   AND (merged_into_id IS NULL OR merged_into_id <= 0)
                   AND end_ms <= ?2 AND (?2 - end_ms) <= 1800000
                 ORDER BY end_ms DESC LIMIT 1",
                params![segment_id, seg.start_ms, bid],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, i64>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, Option<String>>(4)?.unwrap_or_default(),
                        r.get::<_, Option<String>>(5)?.unwrap_or_default(),
                    ))
                },
            )
            .optional()?,
    };
    let prev_summary = prev_raw.and_then(|(pid, ps, pe, papps, sj, out)| {
        if segment_is_capture_clean(conn, ps, pe, &papps) {
            Some((pid, sj, out))
        } else {
            None
        }
    });
    Ok(SegmentPrecheckResult::Ready { seg, prev_summary })
}

async fn summarize_segment_once_in(
    app: &AppHandle,
    table: SegmentTable<'_>,
    segment_id: i64,
    allow_merge: bool,
) -> SegmentRunOutcome {
    let st = state(app);
    let cfg = st.settings().screen_record;
    let english = crate::i18n::english();
    let lang_code = if english { "en" } else { "zh-CN" };
    let tbl = table.table_name();

    let settings_all = st.settings();
    if settings_all.general.offline_mode {
        return SegmentRunOutcome::PausedOfflineOrRevoked(
            "当前处于离线模式，已禁止向 AI 模型发送动态归纳请求".into(),
        );
    }
    if !settings_all.screen_record.allow_ai_moments {
        return SegmentRunOutcome::PausedOfflineOrRevoked(
            "尚未授权「动态 AI 归纳」，请先在屏幕时间「AI 与模型」设置中手动开启授权".into(),
        );
    }
    if effective_moments_model_spec(app).is_none() {
        return SegmentRunOutcome::PausedModelOrKeyUnavailable(
            "未配置可用 AI 模型，请先在「AI 设置」中添加服务商与模型".into(),
        );
    }

    let load_res = st
        .db
        .with(|c| precheck_segment_in_db(c, table, segment_id, now_ms()));

    let (seg, prev_summary) = match load_res {
        Ok(SegmentPrecheckResult::Ready { seg, prev_summary }) => (seg, prev_summary),
        Ok(SegmentPrecheckResult::SkippedPrivacy(reason)) => {
            if matches!(table, SegmentTable::Main) {
                let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("events"));
            }
            return SegmentRunOutcome::SkippedNoActivityOrPrivacy(reason);
        }
        Ok(SegmentPrecheckResult::Missing) => {
            return SegmentRunOutcome::TargetMissing("找不到对应的动态时段".into());
        }
        Err(err) => {
            return SegmentRunOutcome::LocalFailure {
                message: format!("读取动态时段本地数据失败：{err}"),
                abort_batch: true,
            };
        }
    };

    // 仅允许上传已完成本地脱敏检查（`redactions_json IS NOT NULL`）的截帧图片，杜绝未检查截帧发往视觉模型（B4）
    let verified_samples: Vec<SrFrameItem> = seg
        .samples
        .iter()
        .filter(|f| f.redactions_json.is_some())
        .cloned()
        .collect();
    // 均匀挑出最多 AI_MAX_IMAGES 张代表截图用于视觉模型输入
    let candidate_frames: Vec<SrFrameItem> = if verified_samples.len() <= AI_MAX_IMAGES {
        verified_samples
    } else {
        let step = verified_samples.len() as f64 / AI_MAX_IMAGES as f64;
        (0..AI_MAX_IMAGES)
            .filter_map(|i| {
                let idx = ((i as f64) * step).floor() as usize;
                verified_samples
                    .get(idx.min(verified_samples.len().saturating_sub(1)))
                    .cloned()
            })
            .collect()
    };

    // 编码截图并与源帧 1:1 对齐：磁盘缺图或损坏时同步剔除帧条目，杜绝 prompt `#1..#k` 与证据帧错位（P1-11）
    let paths_for_encode: Vec<std::path::PathBuf> = candidate_frames
        .iter()
        .map(|f| storage_stats::resolve_frame_abs_path(&st.paths, &cfg, &f.rel_path))
        .collect();
    let encoded_opts: Vec<Option<String>> = match tauri::async_runtime::spawn_blocking(move || {
        paths_for_encode
            .into_iter()
            .map(|p| {
                if p.exists() {
                    ai::encode_image_file_sized(&p, AI_IMAGE_MAX_SIDE).ok()
                } else {
                    None
                }
            })
            .collect()
    })
    .await
    {
        Ok(v) => v,
        Err(e) => {
            let msg = format!("动态截图本地编码任务异常：{e}");
            let db_ok = st
                .db
                .with(|c| {
                    record_segment_failure_in_table(c, table, segment_id, &msg, None, None, now_ms())?;
                    Ok(())
                })
                .is_ok();
            return SegmentRunOutcome::LocalFailure {
                message: msg,
                abort_batch: !db_ok,
            };
        }
    };

    let (sent_frames, encoded_images) =
        filter_attached_frames_with_images(candidate_frames, encoded_opts);
    let sent_frame_ids: Vec<i64> = sent_frames.iter().map(|f| f.id).collect();

    if seg.apps.is_empty() && seg.titles.is_empty() && sent_frames.is_empty() {
        let reason = "该时段无可归纳的允许采集活动（可能已被隐私排除）".to_string();
        let _ = st.db.with(|c| {
            mark_segment_skipped_in_table(c, table, segment_id, &reason, now_ms())?;
            Ok(())
        });
        if matches!(table, SegmentTable::Main) {
            let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("events"));
        }
        return SegmentRunOutcome::SkippedNoActivityOrPrivacy(reason);
    }

    // 组装结构化时间上下文文本（与界面语言严格对称，防止英文模板诱发中文场景下的英文思维链）
    let mins = ((seg.end_ms - seg.start_ms).max(60_000) + 30_000) / 60_000;
    let mut user_prompt = String::new();
    if english {
        user_prompt.push_str(&format!(
            "Segment window: {} ({} – {}), duration {} min, total frames: {}\n",
            seg.day_key,
            fmt_hms_local(seg.start_ms),
            fmt_hms_local(seg.end_ms),
            mins,
            seg.frame_count
        ));
    } else {
        user_prompt.push_str(&format!(
            "时段：{}（{} – {}），时长 {} 分钟，总帧数 {}\n",
            seg.day_key,
            fmt_hms_local(seg.start_ms),
            fmt_hms_local(seg.end_ms),
            mins,
            seg.frame_count
        ));
    }

    let mut dispatch_segment_ids = vec![segment_id];
    if let Some((prev_id, prev_sj, prev_out)) = prev_summary {
        let prev_title = serde_json::from_str::<Value>(&prev_sj)
            .ok()
            .and_then(|v| v["title"].as_str().map(str::to_string))
            .unwrap_or_else(|| prev_out.lines().next().unwrap_or("").to_string());
        // 过滤历史污染卡片，避免脏上下文传染给下一段
        if !prev_title.trim().is_empty() && !is_malformed_summary_text(&prev_title) {
            dispatch_segment_ids.push(prev_id);
            if english {
                user_prompt.push_str(&format!("Previous contiguous entry title: {}\n", prev_title.trim()));
            } else {
                user_prompt.push_str(&format!("紧邻上一段事件标题：{}\n", prev_title.trim()));
            }
        }
    }

    if !seg.apps.is_empty() {
        user_prompt.push_str(if english {
            "\nApps active in this segment:\n"
        } else {
            "\n本段活跃应用：\n"
        });
        for a in seg.apps.iter().take(6) {
            if english {
                user_prompt.push_str(&format!(
                    "- {} ({} frames, {}s)\n",
                    a.display_name,
                    a.frames,
                    (a.duration_ms / 1000).max(0)
                ));
            } else {
                user_prompt.push_str(&format!(
                    "- {}（{} 帧，{} 秒）\n",
                    a.display_name,
                    a.frames,
                    (a.duration_ms / 1000).max(0)
                ));
            }
        }
    }
    if !seg.titles.is_empty() {
        user_prompt.push_str(if english {
            "\nWindow titles / pages:\n"
        } else {
            "\n窗口标题与网页：\n"
        });
        for t in seg.titles.iter().take(10) {
            if let Some(d) = t.domain.as_deref().filter(|s| !s.is_empty()) {
                user_prompt.push_str(&format!("- [{}] {}\n", d, t.title));
            } else {
                user_prompt.push_str(&format!("- {}\n", t.title));
            }
        }
    }
    if !sent_frames.is_empty() {
        if english {
            user_prompt.push_str(&format!(
                "\nAttached {} chronological frames (1-based index):\n",
                sent_frames.len()
            ));
        } else {
            user_prompt.push_str(&format!(
                "\n附上 {} 张按时间排序的截图（序号从 1 开始）：\n",
                sent_frames.len()
            ));
        }
        for (idx, f) in sent_frames.iter().enumerate() {
            let ocr_snippet: String = f
                .ocr_text
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .chars()
                .take(180)
                .collect();
            user_prompt.push_str(&format!(
                "#{} [{}] {} — {}",
                idx + 1,
                fmt_hms_local(f.ts_ms),
                f.app_name,
                f.subwindow_name
            ));
            if !ocr_snippet.is_empty() {
                let conf_hint = match f.ocr_confidence {
                    Some(c) if c < 0.65 => if english { " (low-conf OCR)" } else { "（低可信 OCR，谨慎参考）" },
                    Some(c) if c >= 0.85 => "",
                    _ => "",
                };
                user_prompt.push_str(&format!(" | OCR{conf_hint}: {ocr_snippet}"));
            }
            user_prompt.push('\n');
        }
    }

    let system = build_segment_system_prompt(english, &cfg.moments_prompt_addon);
    let input_chars = (system.chars().count() + user_prompt.chars().count()) as i64;
    let user_prompt_for_retry = user_prompt.clone();
    let messages = vec![Prepared {
        role: "user".into(),
        text: user_prompt,
        images: encoded_images,
    }];

    emit_batch_update(app, |s| {
        s.active_segment_id = Some(segment_id);
        s.stage = "summarizing".into();
        s.streaming_text.clear();
    });

    // 编码完成后再次全量复核授权、离线态、本段与前序片段来源、以及截帧脱敏资格（B4 / B5）
    let model_spec = match verify_moments_dispatch_in(app, table, &dispatch_segment_ids, &sent_frame_ids) {
        Ok(spec) => spec,
        Err(DispatchBlockReason::OfflineOrRevoked(m)) => {
            return SegmentRunOutcome::PausedOfflineOrRevoked(m);
        }
        Err(DispatchBlockReason::ModelUnavailable(m)) => {
            return SegmentRunOutcome::PausedModelOrKeyUnavailable(m);
        }
        Err(DispatchBlockReason::TargetMissing(m)) => {
            return SegmentRunOutcome::TargetMissing(m);
        }
        Err(DispatchBlockReason::PrivacyExcluded(m)) => {
            let _ = st.db.with(|c| {
                mark_segment_skipped_in_table(c, table, segment_id, &m, now_ms())?;
                Ok(())
            });
            if matches!(table, SegmentTable::Main) {
                let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("events"));
            }
            return SegmentRunOutcome::SkippedNoActivityOrPrivacy(m);
        }
    };

    // B5：将模型解析与密钥读取显式前置为本地准备阶段，失败时暂停批次、保持原分段 pending、零远程请求、零每日预算
    let prepared_stream = match ai::prepare_explicit_stream(app, &model_spec) {
        Ok(p) => p,
        Err(err) => {
            let s = st.settings();
            if s.general.offline_mode || !s.screen_record.allow_ai_moments {
                return SegmentRunOutcome::PausedOfflineOrRevoked(err.to_string());
            }
            return SegmentRunOutcome::PausedModelOrKeyUnavailable(err.to_string());
        }
    };

    let mut raw_stream = String::new();
    let mut last_emit_len: usize = 0;
    let attempts_allowed = std::sync::atomic::AtomicUsize::new(0);
    let pre_block: Mutex<Option<DispatchBlockReason>> = Mutex::new(None);
    let app_attempt = app.clone();
    let seg_ids_attempt = dispatch_segment_ids.clone();
    let frame_ids_attempt = sent_frame_ids.clone();
    let spec_attempt = model_spec.clone();
    let completion = ai::execute_prepared_stream_gated_typed(
        &prepared_stream,
        &system,
        &messages,
        CustomStreamOptions {
            temperature: 0.2,
            // 放宽输出预算至 6144（兼容带思考链的推理模型），并请求低思考深度与 json_object 约束
            max_tokens: 6144,
            json_object: true,
            effort: Some("low"),
            timeout: Some(std::time::Duration::from_secs(90)),
        },
        |_attempt_idx| {
            match verify_moments_dispatch_in(
                &app_attempt,
                table,
                &seg_ids_attempt,
                &frame_ids_attempt,
            ) {
                Ok(live_spec) if live_spec == spec_attempt => {
                    attempts_allowed.fetch_add(1, Ordering::SeqCst);
                    Ok(())
                }
                Ok(_) => {
                    let b = DispatchBlockReason::ModelUnavailable(
                        "动态 AI 模型配置已变更，已暂停本次发送".into(),
                    );
                    *pre_block.lock() = Some(b.clone());
                    Err(AppError::msg(b.message().to_string()))
                }
                Err(b) => {
                    *pre_block.lock() = Some(b.clone());
                    Err(AppError::msg(b.message().to_string()))
                }
            }
        },
        |piece| {
            if let Piece::Text(chunk) = piece {
                raw_stream.push_str(chunk);
                if raw_stream.len() - last_emit_len >= 24 {
                    last_emit_len = raw_stream.len();
                    let preview = extract_stream_preview(&raw_stream);
                    if !preview.is_empty() {
                        emit_batch_update(app, |s| {
                            s.streaming_text = preview;
                        });
                    }
                }
            }
        },
    )
    .await;

    let mut comp = match completion {
        Ok(c) => c,
        Err(dispatch_err) => {
            let outcome = classify_stream_dispatch_error(
                dispatch_err,
                attempts_allowed.load(Ordering::SeqCst),
                pre_block.lock().take(),
            );
            match &outcome {
                SegmentRunOutcome::SkippedNoActivityOrPrivacy(m) => {
                    let _ = st.db.with(|c| {
                        mark_segment_skipped_in_table(c, table, segment_id, m, now_ms())?;
                        Ok(())
                    });
                    if matches!(table, SegmentTable::Main) {
                        let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("events"));
                    }
                }
                SegmentRunOutcome::RemoteOrParseFailed(msg) => {
                    let _ = st.db.with(|c| {
                        record_segment_failure_in_table(c, table, segment_id, msg, None, None, now_ms())?;
                        Ok(())
                    });
                    if matches!(table, SegmentTable::Main) {
                        let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("events"));
                    }
                }
                _ => {}
            }
            return outcome;
        }
    };

    let mut total_requests: i64 = 1;
    let mut total_elapsed_ms: i64 = comp.elapsed_ms as i64;
    let mut parsed_res = normalize_v2_result(&comp.text, &seg, &sent_frames, lang_code);

    // 若首次因思考过长被截断或未产出严格 JSON，自动发起 1 次纯文本轻量纠偏重试（不重传大图）
    if parsed_res.is_err() && !batch_rt().cancel.load(Ordering::Relaxed) {
        let draft_clip: String = if !comp.text.trim().is_empty() {
            comp.text.chars().take(1600).collect()
        } else {
            comp.reasoning.chars().take(1600).collect()
        };
        let repair_prompt = if english {
            format!(
                "Convert the following desktop activity notes into ONE valid JSON object strictly matching the schema. Do NOT output reasoning or markdown.\n\nLog:\n{}\n\nDraft notes:\n{}",
                user_prompt_for_retry, draft_clip
            )
        } else {
            format!(
                "请直接根据以下窗口日志与草稿，输出【唯一一个严格合法的 JSON 对象】（不要输出任何思考过程或 Markdown 围栏，所有字段必须用简体中文）：\n\n活动日志：\n{}\n\n参考草稿：\n{}",
                user_prompt_for_retry, draft_clip
            )
        };
        let repair_msgs = vec![Prepared {
            role: "user".into(),
            text: repair_prompt,
            images: Vec::new(),
        }];
        // 重试前再次复核动态授权、离线态与完整来源片段（含紧邻上一段，B5-1），并在每次 HTTP 尝试前带门禁（B1 / B2）
        if let Ok(retry_spec) = verify_moments_dispatch_in(app, table, &dispatch_segment_ids, &sent_frame_ids) {
            if let Ok(retry_prepared) = ai::prepare_explicit_stream(app, &retry_spec) {
                let app_r = app.clone();
                let seg_ids_r = dispatch_segment_ids.clone();
                let frame_ids_r = sent_frame_ids.clone();
                let spec_r = retry_spec.clone();
                if let Ok(retry_comp) = ai::execute_prepared_stream_gated(
                    &retry_prepared,
                    &system,
                    &repair_msgs,
                    CustomStreamOptions {
                        temperature: 0.1,
                        max_tokens: 3072,
                        json_object: true,
                        effort: Some("low"),
                        timeout: Some(std::time::Duration::from_secs(60)),
                    },
                    move |_| {
                        match verify_moments_dispatch_in(&app_r, table, &seg_ids_r, &frame_ids_r) {
                            Ok(live) if live == spec_r => Ok(()),
                            Ok(_) => Err(AppError::msg("动态 AI 模型配置已变更，已取消纠偏重试")),
                            Err(b) => Err(AppError::msg(b.message().to_string())),
                        }
                    },
                    |_| {},
                )
                .await
                {
                    total_requests += 1;
                    total_elapsed_ms += retry_comp.elapsed_ms as i64;
                    if let Ok(ok_v2) = normalize_v2_result(&retry_comp.text, &seg, &sent_frames, lang_code) {
                        comp = retry_comp;
                        parsed_res = Ok(ok_v2);
                    }
                }
            }
        }
    }

    let (v2_val, output_text, categories) = match parsed_res {
        Ok(ok) => ok,
        Err(parse_err) => {
            let truncated = matches!(comp.finish_reason.as_deref(), Some("length") | Some("max_tokens"))
                || (comp.text.trim().is_empty() && !comp.reasoning.trim().is_empty());
            let friendly = if truncated {
                if english {
                    "Model reasoning exhausted the token limit before producing JSON. Switch Moments to a fast non-reasoning vision model or retry.".to_string()
                } else {
                    "模型思考过程过长导致输出被截断，未生成结构化摘要（建议在「AI 设置」中为动态归纳改选快思考/非推理视觉模型，或点击重试）".to_string()
                }
            } else if english {
                format!("Structured summary validation failed: {parse_err}")
            } else {
                format!("模型未返回规范摘要（{parse_err}），已阻止写入脏卡片，请重试或更换视觉模型")
            };
            let _ = st.db.with(|c| {
                record_segment_failure_in_table(
                    c,
                    table,
                    segment_id,
                    &friendly,
                    Some(&comp.provider_name),
                    Some(&comp.model),
                    now_ms(),
                )?;
                Ok(())
            });
            if matches!(table, SegmentTable::Main) {
                let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("events"));
            }
            return SegmentRunOutcome::RemoteOrParseFailed(friendly);
        }
    };
    let structured_str = serde_json::to_string(&v2_val).unwrap_or_else(|_| "{}".into());
    let cats_str = serde_json::to_string(&categories).unwrap_or_else(|_| "[]".into());
    let usage = SegmentUsageSummary {
        requests: total_requests,
        input_chars,
        output_chars: comp.text.chars().count() as i64,
        elapsed_ms: total_elapsed_ms,
    };
    let usage_str = serde_json::to_string(&usage).unwrap_or_else(|_| "{}".into());

    let updated_rows = match st.db.with(|c| {
        let changed = c.execute(
            &format!(
                "UPDATE {tbl}
                 SET status = 'completed',
                     error = NULL,
                     retry_count = 0,
                     next_retry_at = 0,
                     ai_provider = ?1,
                     ai_model = ?2,
                     output_text = ?3,
                     structured_json = ?4,
                     categories_json = ?5,
                     usage_json = ?6,
                     updated_at = ?7
                 WHERE id = ?8"
            ),
            params![
                comp.provider_name,
                comp.model,
                output_text,
                structured_str,
                cats_str,
                usage_str,
                now_ms(),
                segment_id
            ],
        )?;
        Ok(changed)
    }) {
        Ok(n) => n,
        Err(err) => {
            return SegmentRunOutcome::LocalFailure {
                message: format!("写入动态归纳结果到数据库失败：{err}"),
                abort_batch: true,
            };
        }
    };

    if updated_rows == 0 {
        return SegmentRunOutcome::TargetMissing("目标动态时段在归纳期间已被删除".into());
    }

    if matches!(table, SegmentTable::Main) {
        let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("events"));
    }

    // 可选向后语义合并（与 ScreenMemo `merge.ts` 对齐；调用方已在批次互斥锁内，不再重复加锁）
    if allow_merge && cfg.merge_enabled && !batch_rt().cancel.load(Ordering::Relaxed) {
        if let Ok(Some(merged_root_id)) =
            try_merge_with_previous_locked_in(app, table, segment_id, false).await
        {
            return SegmentRunOutcome::Completed(merged_root_id);
        }
    }

    SegmentRunOutcome::Completed(segment_id)
}

/// 强制或自动将 `segment_id` 尝试向紧邻的同日前一段已归纳根段合并（对外入口：获取 `DYNAMICS_MUTATION_LOCK` 防止与批次竞争，P1-12 / D5）。
pub async fn try_merge_with_previous(
    app: &AppHandle,
    segment_id: i64,
    forced: bool,
) -> AppResult<Option<i64>> {
    let _lock = if forced {
        match dynamics_mutation_lock().try_lock() {
            Ok(g) => g,
            Err(_) => {
                return Err(AppError::msg(
                    "当前有动态归纳任务正在运行，请等待完成或取消后再执行合并",
                ));
            }
        }
    } else {
        dynamics_mutation_lock().lock().await
    };
    try_merge_with_previous_locked_in(app, SegmentTable::Main, segment_id, forced).await
}

/// 同日合并资格与完整样本合并辅助（供 `try_merge_with_previous_locked_in` 与单测直接复用，P1-12 / D5）。
pub(crate) fn can_merge_same_day(prev_day_key: &str, curr_day_key: &str) -> bool {
    !prev_day_key.is_empty() && prev_day_key == curr_day_key
}

/// 在已持有 `DYNAMICS_MUTATION_LOCK` 的上下文中执行向后语义合并（支持主表或版本化重建暂存表，B3 / B4）。
async fn try_merge_with_previous_locked_in(
    app: &AppHandle,
    table: SegmentTable<'_>,
    segment_id: i64,
    forced: bool,
) -> AppResult<Option<i64>> {
    let st = state(app);
    let settings_all = st.settings();
    let cfg = settings_all.screen_record;
    let tbl = table.table_name();
    if settings_all.general.offline_mode || !cfg.allow_ai_moments {
        return Err(AppError::msg("动态 AI 归纳未授权或处于离线模式"));
    }
    if effective_moments_model_spec(app).is_none() {
        return Err(AppError::msg("未配置可用 AI 模型"));
    }

    let pair = st.db.with(|c| {
        let Some(curr) = read_segment_row_from_table(c, table, segment_id)? else {
            return Ok(None);
        };
        if curr.status != "completed" {
            return Ok(None);
        }
        let curr_meta: Option<(String, Option<i64>)> = c
            .query_row(
                &format!("SELECT apps_json, merged_into_id FROM {tbl} WHERE id = ?1"),
                [segment_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((curr_apps_json, curr_merged_into)) = curr_meta else {
            return Ok(None);
        };
        if curr_merged_into.unwrap_or(0) > 0 {
            return Ok(None);
        }
        if !segment_is_capture_clean(c, curr.start_ms, curr.end_ms, &curr_apps_json) {
            return Ok(None);
        }
        // D5 / P1-12：严格限定同日（`day_key = ?3`），默认绝不跨日合并
        let prev_row: Option<(i64, i64, i64, String, String)> = match table {
            SegmentTable::Main => c
                .query_row(
                    "SELECT id, start_ms, end_ms, apps_json, day_key FROM sr_segments
                     WHERE id <> ?1 AND status = 'completed'
                       AND day_key = ?3
                       AND (merged_into_id IS NULL OR merged_into_id <= 0)
                       AND start_ms < ?2
                     ORDER BY start_ms DESC LIMIT 1",
                    params![segment_id, curr.start_ms, curr.day_key],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
                )
                .optional()?,
            SegmentTable::Staging(bid) => c
                .query_row(
                    "SELECT id, start_ms, end_ms, apps_json, day_key FROM sr_segments_staging
                     WHERE batch_id = ?4 AND id <> ?1 AND status = 'completed'
                       AND day_key = ?3
                       AND (merged_into_id IS NULL OR merged_into_id <= 0)
                       AND start_ms < ?2
                     ORDER BY start_ms DESC LIMIT 1",
                    params![segment_id, curr.start_ms, curr.day_key, bid],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
                )
                .optional()?,
        };
        let Some((pid, ps, pe, papps, pday)) = prev_row else {
            return Ok(None);
        };
        if !can_merge_same_day(&pday, &curr.day_key) {
            return Ok(None);
        }
        if !segment_is_capture_clean(c, ps, pe, &papps) {
            return Ok(None);
        }
        let Some(prev) = read_segment_row_from_table(c, table, pid)? else {
            return Ok(None);
        };
        Ok(Some((prev, curr)))
    })?;

    let Some((prev, curr)) = pair else {
        return Ok(None);
    };

    // 非强制合并：遵守最大间隔、最大跨度、最大段数硬边界
    let gap_ms = (curr.start_ms - prev.end_ms).max(0);
    let span_ms = (curr.end_ms - prev.start_ms).max(0);
    let prev_v2: Value = prev
        .structured_json
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_else(|| json!({}));
    let curr_v2: Value = curr
        .structured_json
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_else(|| json!({}));

    let prev_orig_count = prev_v2["originals"]
        .as_array()
        .map(|a| a.len().max(1))
        .unwrap_or(1);
    let curr_orig_count = curr_v2["originals"]
        .as_array()
        .map(|a| a.len().max(1))
        .unwrap_or(1);

    if !forced {
        if gap_ms > i64::from(cfg.merge_max_gap_secs) * 1000
            || span_ms > i64::from(cfg.merge_max_span_secs) * 1000
            || (prev_orig_count + curr_orig_count) > (cfg.merge_max_events as usize)
        {
            let _ = st.db.with(|c| {
                c.execute(
                    &format!("UPDATE {tbl} SET merge_attempted = 1 WHERE id = ?1"),
                    [segment_id],
                )?;
                Ok(())
            });
            return Ok(None);
        }
    }

    emit_batch_update(app, |s| {
        s.active_segment_id = Some(segment_id);
        s.stage = "merging".into();
        s.streaming_text.clear();
    });

    let prev_title = prev_v2["title"].as_str().unwrap_or("");
    let prev_summary = prev_v2["overall_summary"].as_str().unwrap_or("");
    let curr_title = curr_v2["title"].as_str().unwrap_or("");
    let curr_summary = curr_v2["overall_summary"].as_str().unwrap_or("");

    let mut decision_reason = if forced {
        "用户手动强制合并相邻时段".to_string()
    } else {
        String::new()
    };

    let english = crate::i18n::english();
    if !forced {
        let judge_sys = if english {
            r#"Decide if two consecutive desktop activity segments belong to the SAME continuous work/browsing task. Output strict JSON only (no reasoning): {"same_event": true/false, "reason": "one short sentence in English"}."#
        } else {
            r#"判断两段连续的电脑活动是否属于同一项连续任务。只输出严格合法的 JSON（不要输出思考过程），且 reason 使用简短中文：{"same_event": true/false, "reason": "一句简短中文理由"}。"#
        };
        let judge_user = if english {
            format!(
                "Segment A ({} - {}):\nTitle: {}\nSummary: {}\n\nSegment B ({} - {}, gap {}s):\nTitle: {}\nSummary: {}",
                fmt_hm_local(prev.start_ms),
                fmt_hm_local(prev.end_ms),
                prev_title,
                prev_summary,
                fmt_hm_local(curr.start_ms),
                fmt_hm_local(curr.end_ms),
                gap_ms / 1000,
                curr_title,
                curr_summary
            )
        } else {
            format!(
                "前一段（{} – {}）：\n标题：{}\n摘要：{}\n\n后一段（{} – {}，间隔 {} 秒）：\n标题：{}\n摘要：{}",
                fmt_hm_local(prev.start_ms),
                fmt_hm_local(prev.end_ms),
                prev_title,
                prev_summary,
                fmt_hm_local(curr.start_ms),
                fmt_hm_local(curr.end_ms),
                gap_ms / 1000,
                curr_title,
                curr_summary
            )
        };
        let judge_msg = vec![Prepared {
            role: "user".into(),
            text: judge_user,
            images: Vec::new(),
        }];
        // 发起合并判定请求前实时复核授权与两段来源资格（B5），并在每次 HTTP 重试前门禁校验（B1 / B2）
        let judge_spec = verify_moments_dispatch_in(app, table, &[prev.id, curr.id], &[])
            .map_err(|b| AppError::msg(b.message()))?;
        let app_j = app.clone();
        let judge_ids = [prev.id, curr.id];
        let judge_spec_g = judge_spec.clone();
        let judge_res = ai::stream_explicit_opts_gated(
            app,
            &judge_spec,
            judge_sys,
            &judge_msg,
            CustomStreamOptions {
                temperature: 0.0,
                max_tokens: 1024,
                json_object: true,
                effort: Some("low"),
                timeout: Some(std::time::Duration::from_secs(45)),
            },
            move |_| {
                match verify_moments_dispatch_in(&app_j, table, &judge_ids, &[]) {
                    Ok(live) if live == judge_spec_g => Ok(()),
                    Ok(_) => Err(AppError::msg("动态 AI 模型配置已变更，已取消合并判定")),
                    Err(b) => Err(AppError::msg(b.message().to_string())),
                }
            },
            |_| {},
        )
        .await?;
        let decision = extract_json_object(&judge_res.text).unwrap_or_else(|| json!({}));
        let same = decision["same_event"].as_bool().unwrap_or(false);
        decision_reason = decision["reason"]
            .as_str()
            .map(str::trim)
            .unwrap_or("")
            .to_string();

        if !same {
            let _ = st.db.with(|c| {
                c.execute(
                    &format!("UPDATE {tbl} SET merge_attempted = 1, merge_decision_reason = ?1 WHERE id = ?2"),
                    params![decision_reason, segment_id],
                )?;
                Ok(())
            });
            return Ok(None);
        }
    }

    // 展平两段的 originals[]（始终基于原始事件生成合并总结，绝不对摘要做二次摘要）
    let mut originals: Vec<Value> = Vec::new();
    let push_origs = |seg: &DynamicsSegmentRow, v2: &Value, dst: &mut Vec<Value>| {
        if let Some(arr) = v2["originals"].as_array().filter(|a| !a.is_empty()) {
            dst.extend(arr.iter().cloned());
        } else {
            dst.push(json!({
                "id": seg.id,
                "start_ms": seg.start_ms,
                "end_ms": seg.end_ms,
                "title": v2["title"].as_str().unwrap_or(""),
                "overall_summary": v2["overall_summary"].as_str().unwrap_or(""),
            }));
        }
    };
    push_origs(&prev, &prev_v2, &mut originals);
    push_origs(&curr, &curr_v2, &mut originals);

    let mut orig_digest = String::new();
    for (idx, o) in originals.iter().enumerate() {
        orig_digest.push_str(&format!(
            "{}. [{}–{}] {} — {}\n",
            idx + 1,
            fmt_hm_local(o["start_ms"].as_i64().unwrap_or(prev.start_ms)),
            fmt_hm_local(o["end_ms"].as_i64().unwrap_or(curr.end_ms)),
            o["title"].as_str().unwrap_or(""),
            o["overall_summary"].as_str().unwrap_or(""),
        ));
    }

    let merge_sys = if english {
        r#"Combine these consecutive parts of the same desktop activity into ONE concise factual summary. Output strict JSON only (no reasoning): {"title": "concise title", "overall_summary": "2-3 crisp sentences covering the full arc"}."#
    } else {
        r#"请将同一项连续电脑活动的多个相邻片段合成为一段精炼客观的简体中文总结。只输出严格合法 JSON（不要输出思考过程）：{"title": "6～18 字简洁中文标题", "overall_summary": "2～3 句平实中文摘要，覆盖完整过程"}。"#
    };
    let merge_msg = vec![Prepared {
        role: "user".into(),
        text: orig_digest,
        images: Vec::new(),
    }];
    // 发起二阶段正式合并请求前再次实时复核授权与两段来源资格（B5），并在每次 HTTP 重试前门禁校验（B1 / B2）
    let merge_spec = verify_moments_dispatch_in(app, table, &[prev.id, curr.id], &[])
        .map_err(|b| AppError::msg(b.message()))?;
    let app_m = app.clone();
    let merge_ids = [prev.id, curr.id];
    let merge_spec_g = merge_spec.clone();
    let merge_comp = ai::stream_explicit_opts_gated(
        app,
        &merge_spec,
        merge_sys,
        &merge_msg,
        CustomStreamOptions {
            temperature: 0.2,
            max_tokens: 2048,
            json_object: true,
            effort: Some("low"),
            timeout: Some(std::time::Duration::from_secs(60)),
        },
        move |_| {
            match verify_moments_dispatch_in(&app_m, table, &merge_ids, &[]) {
                Ok(live) if live == merge_spec_g => Ok(()),
                Ok(_) => Err(AppError::msg("动态 AI 模型配置已变更，已取消合并生成")),
                Err(b) => Err(AppError::msg(b.message().to_string())),
            }
        },
        |_| {},
    )
    .await?;
    let merged_text_obj = extract_json_object(&merge_comp.text).unwrap_or_else(|| json!({}));

    let merged_title = merged_text_obj["title"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !is_malformed_summary_text(s))
        .unwrap_or(prev_title)
        .to_string();
    let merged_summary = merged_text_obj["overall_summary"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !is_malformed_summary_text(s))
        .unwrap_or(prev_summary)
        .to_string();

    let new_end = prev.end_ms.max(curr.end_ms);

    // 合并步骤、实体、要点、敏感操作、类别、代表帧（步骤严格按时间排序并钳制在合并区间内）
    let mut steps = prev_v2["steps"].as_array().cloned().unwrap_or_default();
    steps.extend(curr_v2["steps"].as_array().cloned().unwrap_or_default());
    for st_item in &mut steps {
        let s0 = st_item["start_ms"]
            .as_i64()
            .unwrap_or(prev.start_ms)
            .clamp(prev.start_ms, new_end);
        let s1 = st_item["end_ms"]
            .as_i64()
            .unwrap_or(s0)
            .clamp(s0, new_end);
        st_item["start_ms"] = json!(s0);
        st_item["end_ms"] = json!(s1);
    }
    steps.sort_by_key(|s| s["start_ms"].as_i64().unwrap_or(prev.start_ms));

    let mut entities = prev_v2["entities"].as_array().cloned().unwrap_or_default();
    let mut seen_ent: HashSet<String> = entities
        .iter()
        .filter_map(|e| e["name"].as_str().map(|s| s.to_ascii_lowercase()))
        .collect();
    for e in curr_v2["entities"].as_array().cloned().unwrap_or_default() {
        if let Some(n) = e["name"].as_str() {
            if seen_ent.insert(n.to_ascii_lowercase()) {
                entities.push(e);
            }
        }
    }

    let mut notes: Vec<String> = prev_v2["notes"]
        .as_array()
        .map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
        .unwrap_or_default();
    for n in curr_v2["notes"]
        .as_array()
        .map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect::<Vec<_>>())
        .unwrap_or_default()
    {
        if !notes.contains(&n) && notes.len() < 10 {
            notes.push(n);
        }
    }

    let mut key_actions = prev_v2["key_actions"].as_array().cloned().unwrap_or_default();
    key_actions.extend(curr_v2["key_actions"].as_array().cloned().unwrap_or_default());

    let mut categories = prev.categories.clone();
    for c in &curr.categories {
        if !categories.contains(c) && categories.len() < 4 {
            categories.push(c.clone());
        }
    }

    let mut frames = prev_v2["frames"].as_array().cloned().unwrap_or_default();
    frames.extend(curr_v2["frames"].as_array().cloned().unwrap_or_default());
    frames.truncate(6);

    let merged_v2 = json!({
        "v": 2,
        "lang": prev_v2["lang"].as_str().unwrap_or("zh-CN"),
        "title": merged_title,
        "overall_summary": merged_summary,
        "steps": steps,
        "entities": entities,
        "notes": notes,
        "key_actions": key_actions,
        "categories": categories,
        "frames": frames,
        "originals": originals,
    });

    let output_text = format!("{merged_title}\n\n{merged_summary}");
    let structured_str = serde_json::to_string(&merged_v2).unwrap_or_else(|_| "{}".into());
    let cats_str = serde_json::to_string(&categories).unwrap_or_else(|_| "[]".into());

    st.db.with(|c| {
        let tx = c.unchecked_transaction()?;
        // 核验父子两段均仍为未合并同日根段，杜绝并发竞态或跨日脏合并（P1-12 / D5）
        let prev_state: Option<(String, String, Option<i64>)> = tx
            .query_row(
                &format!("SELECT day_key, samples_json, merged_into_id FROM {tbl} WHERE id = ?1"),
                [prev.id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let curr_state: Option<(String, String, Option<i64>)> = tx
            .query_row(
                &format!("SELECT day_key, samples_json, merged_into_id FROM {tbl} WHERE id = ?1"),
                [curr.id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let (Some((p_day, p_samples_raw, p_merged)), Some((c_day, c_samples_raw, c_merged))) =
            (prev_state, curr_state)
        else {
            return Err(AppError::msg("待合并动态时段已被删除，已中止合并"));
        };
        if p_merged.unwrap_or(0) > 0 || c_merged.unwrap_or(0) > 0 {
            return Err(AppError::msg("待合并动态时段状态已变更，已中止合并"));
        }
        if !can_merge_same_day(&p_day, &c_day) {
            return Err(AppError::msg("默认不支持跨日动态合并"));
        }

        let (apps, titles, fc) = compute_window_activity(&tx, prev.start_ms, new_end)?;
        let apps_json = serde_json::to_string(&apps).unwrap_or_else(|_| "[]".into());
        let titles_json = serde_json::to_string(&titles).unwrap_or_else(|_| "[]".into());

        // 从源段完整 `samples_json` 合并并保留 v2 证据帧引用，不再截断为界面 20 帧子集（P1-12）
        let mut s_ids: Vec<i64> = serde_json::from_str(&p_samples_raw).unwrap_or_default();
        let curr_raw_ids: Vec<i64> = serde_json::from_str(&c_samples_raw).unwrap_or_default();
        for fid in curr_raw_ids {
            if !s_ids.contains(&fid) {
                s_ids.push(fid);
            }
        }
        if let Some(arr) = merged_v2["frames"].as_array() {
            for item in arr {
                if let Some(fid) = item["frame"].as_str().and_then(|s| s.parse::<i64>().ok()) {
                    if !s_ids.contains(&fid) {
                        s_ids.push(fid);
                    }
                }
            }
        }
        let samples_json = serde_json::to_string(&s_ids).unwrap_or_else(|_| "[]".into());

        let new_usage = SegmentUsageSummary {
            requests: prev.usage.requests + curr.usage.requests + 1,
            input_chars: prev.usage.input_chars + curr.usage.input_chars,
            output_chars: prev.usage.output_chars + curr.usage.output_chars + merge_comp.text.chars().count() as i64,
            elapsed_ms: prev.usage.elapsed_ms + curr.usage.elapsed_ms + merge_comp.elapsed_ms as i64,
        };
        let usage_str = serde_json::to_string(&new_usage).unwrap_or_else(|_| "{}".into());
        let ts = now_ms();

        tx.execute(
            &format!(
                "UPDATE {tbl}
                 SET end_ms = ?1,
                     frame_count = ?2,
                     samples_json = ?3,
                     apps_json = ?4,
                     titles_json = ?5,
                     output_text = ?6,
                     structured_json = ?7,
                     categories_json = ?8,
                     merged_flag = 1,
                     merge_attempted = 1,
                     merge_forced = CASE WHEN ?9 <> 0 THEN 1 ELSE merge_forced END,
                     merge_prev_id = ?10,
                     merge_decision_reason = ?11,
                     usage_json = ?12,
                     updated_at = ?13
                 WHERE id = ?14"
            ),
            params![
                new_end,
                fc,
                samples_json,
                apps_json,
                titles_json,
                output_text,
                structured_str,
                cats_str,
                if forced { 1 } else { 0 },
                curr.id,
                decision_reason,
                usage_str,
                ts,
                prev.id
            ],
        )?;
        tx.execute(
            &format!("UPDATE {tbl} SET merged_into_id = ?1, updated_at = ?2 WHERE id = ?3"),
            params![prev.id, ts, curr.id],
        )?;
        tx.commit()?;
        Ok(())
    })?;

    if matches!(table, SegmentTable::Main) {
        let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("events"));
    }
    Ok(Some(prev.id))
}

// ───────────────────────── 批量补全 / 重建调度器 ─────────────────────────

/// 后台定时自动归纳入口：受单段重试上限、指数退避及每日失败预算约束，达上限自动切换为手动模式（P1-10 / D5）。
pub fn start_auto_batch_run(app: AppHandle) -> AppResult<DynamicsBatchStatus> {
    start_batch_run_inner(app, None, None, false, true)
}

pub fn start_batch_run(
    app: AppHandle,
    day_key: Option<String>,
    segment_ids: Option<Vec<i64>>,
    rebuild: bool,
) -> AppResult<DynamicsBatchStatus> {
    start_batch_run_inner(app, day_key, segment_ids, rebuild, false)
}

fn start_batch_run_inner(
    app: AppHandle,
    day_key: Option<String>,
    segment_ids: Option<Vec<i64>>,
    rebuild: bool,
    auto_triggered: bool,
) -> AppResult<DynamicsBatchStatus> {
    // 1. 先抢占全局动态写锁再动任何数据库，避免与手动合并/删除/重置并发破坏同一批分段（B4 / P1-12）
    let mutation_guard = match dynamics_mutation_lock().clone().try_lock_owned() {
        Ok(g) => g,
        Err(_) => {
            if auto_triggered || batch_rt().running.load(Ordering::SeqCst) {
                return Ok(current_batch_status());
            }
            return Err(AppError::msg(
                "当前正在执行动态合并或维护，请等待完成后再启动批量归纳",
            ));
        }
    };
    let Some(guard) = BatchRunningGuard::try_acquire() else {
        return Ok(current_batch_status());
    };
    batch_rt().cancel.store(false, Ordering::SeqCst);

    let dk = day_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);

    // 校验显式授权、离线状态与模型可用（B1 / D2）
    let settings_all = state(&app).settings();
    if settings_all.general.offline_mode {
        return Err(AppError::msg("当前处于离线模式，已禁止动态 AI 归纳"));
    }
    if !settings_all.screen_record.allow_ai_moments {
        return Err(AppError::msg(
            "尚未授权「动态 AI 归纳」，请先在屏幕时间「AI 与模型」设置中手动开启授权",
        ));
    }
    if effective_moments_model_spec(&app).is_none() {
        return Err(AppError::msg("未配置可用 AI 模型，请先前往「AI 设置」添加模型服务"));
    }

    let now = now_ms();
    let staging_batch_id: Option<String> = if rebuild && segment_ids.as_ref().is_none_or(|v| v.is_empty()) {
        Some(format!("rebuild-{}", uuid::Uuid::new_v4().simple()))
    } else {
        None
    };

    // 准备待归纳队列（时间升序，这样向后语义合并可以自然衔接！）
    // 若准备期任意步骤失败，`guard` 与 `mutation_guard` 均在函数返回时自动释放（B4 / P1-10）
    let queue: Vec<i64> = state(&app).db.with(|c| {
        if auto_triggered {
            let daily_fails = get_auto_daily_failures(c, &dk);
            if daily_fails >= AUTO_DAILY_FAILURE_BUDGET {
                tracing::warn!(
                    day_key = %dk,
                    daily_fails,
                    "当日自动动态归纳失败次数已达上限，自动切回手动模式"
                );
                let _ = crate::commands::system::update_settings_with(&app, |s| {
                    s.screen_record.auto_summarize = false;
                });
                return Ok(Vec::new());
            }
        }

        // 已持有全局写锁：优先安全恢复旧版 v19 重建中断遗留的 kv 快照，再清理新版孤儿暂存行（B3）
        if let Err(err) = recover_legacy_rebuild_backups(c) {
            if has_unrecovered_legacy_backup_for_day(c, &dk) {
                if auto_triggered {
                    tracing::error!(day_key = %dk, "当日存在无法恢复的旧版动态备份，暂停自动调度：{err}");
                    return Ok(Vec::new());
                }
                return Err(err);
            }
        }
        let _ = cleanup_orphaned_staging(c);

        if let Some(ids) = segment_ids.as_ref().filter(|v| !v.is_empty()) {
            // 手动指定分段重试时清零退避计数
            for &id in ids {
                let _ = c.execute(
                    "UPDATE sr_segments SET retry_count = 0, next_retry_at = 0 WHERE id = ?1",
                    [id],
                );
            }
            return Ok(ids.clone());
        }
        let cfg = state(&app).settings().screen_record;
        let (dur_ms, iv_ms) = segment_params(&cfg);
        let (day_start, day_end) = repo::local_day_bounds(&dk)?;
        if let Some(ref bid) = staging_batch_id {
            // B3：版本化暂存重建，主表 sr_segments 全程保持旧版完整可读
            return prepare_staged_rebuild(c, &dk, bid, now, dur_ms, iv_ms);
        }
        if let Err(err) = plan_day_segments_in(c, &dk, now, dur_ms, iv_ms) {
            tracing::warn!(day_key = %dk, "规划当日动态时段失败：{err}");
        }
        if auto_triggered {
            select_auto_batch_queue(c, &dk, now)
        } else {
            let mut stmt = c.prepare(
                "SELECT id FROM sr_segments
                 WHERE start_ms >= ?1 AND start_ms < ?2
                   AND (merged_into_id IS NULL OR merged_into_id <= 0)
                   AND status IN ('pending', 'failed')
                 ORDER BY start_ms ASC",
            )?;
            let rows = stmt.query_map(params![day_start, day_end], |r| r.get::<_, i64>(0))?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        }
    })?;

    let mode = if segment_ids.as_ref().is_some_and(|v| !v.is_empty()) {
        "single"
    } else if staging_batch_id.is_some() {
        "rebuild"
    } else {
        "backfill"
    };

    if queue.is_empty() {
        guard.release();
        emit_batch_update(&app, |s| {
            *s = DynamicsBatchStatus::default();
        });
        return Ok(current_batch_status());
    }

    let total = queue.len();
    let allow_merge = segment_ids.is_none();
    emit_batch_update(&app, |s| {
        *s = DynamicsBatchStatus {
            running: true,
            mode: mode.into(),
            day_key: Some(dk.clone()),
            active_segment_id: queue.first().copied(),
            stage: "summarizing".into(),
            done: 0,
            total,
            failed: 0,
            streaming_text: String::new(),
        };
    });

    let initial = current_batch_status();
    let app_clone = app.clone();
    let dk_for_task = dk.clone();
    tauri::async_runtime::spawn(async move {
        let _running_guard = guard;
        let _mutation_guard = mutation_guard;
        let mut done: usize = 0;
        let mut failed: usize = 0;
        let mut cancelled = false;
        let mut paused = false;
        let mut budget_hit = false;

        let target_table = match staging_batch_id.as_deref() {
            Some(bid) => SegmentTable::Staging(bid),
            None => SegmentTable::Main,
        };

        for seg_id in queue {
            if batch_rt().cancel.load(Ordering::SeqCst) {
                cancelled = true;
                break;
            }
            let outcome = summarize_segment_once_in(&app_clone, target_table, seg_id, allow_merge).await;
            let effects = classify_batch_step_outcome(&outcome, auto_triggered);
            match &outcome {
                SegmentRunOutcome::Completed(_) => {}
                SegmentRunOutcome::SkippedNoActivityOrPrivacy(reason) => {
                    tracing::info!(segment_id = seg_id, "动态时段已跳过：{reason}");
                }
                SegmentRunOutcome::PausedOfflineOrRevoked(reason) => {
                    tracing::info!(segment_id = seg_id, "动态批次因离线或撤权暂停：{reason}");
                }
                SegmentRunOutcome::PausedModelOrKeyUnavailable(reason) => {
                    tracing::warn!(segment_id = seg_id, "动态批次因模型或密钥不可用暂停（不耗每日预算）：{reason}");
                }
                SegmentRunOutcome::LocalFailure { message, .. } => {
                    tracing::warn!(segment_id = seg_id, "动态归纳本地异常（不耗每日远程预算）：{message}");
                }
                SegmentRunOutcome::TargetMissing(reason) => {
                    tracing::warn!(segment_id = seg_id, "动态目标时段缺失：{reason}");
                }
                SegmentRunOutcome::RemoteOrParseFailed(err) => {
                    tracing::warn!(segment_id = seg_id, "动态 AI 归纳失败：{err}");
                }
            }
            done += effects.done_delta;
            failed += effects.failed_delta;
            if effects.consume_auto_daily_budget {
                let budget_res = state(&app_clone)
                    .db
                    .with(|c| increment_auto_daily_failures(c, &dk_for_task));
                match evaluate_auto_daily_budget_update(budget_res) {
                    AutoBudgetUpdate::Continue => {}
                    AutoBudgetUpdate::BudgetExhaustedDisableAuto => {
                        tracing::warn!(
                            day_key = %dk_for_task,
                            "自动动态归纳连续/累计失败达到每日预算，已自动切换为手动模式"
                        );
                        let _ = crate::commands::system::update_settings_with(&app_clone, |s| {
                            s.screen_record.auto_summarize = false;
                        });
                        budget_hit = true;
                    }
                    AutoBudgetUpdate::PauseLocalDbError => {
                        tracing::error!(
                            day_key = %dk_for_task,
                            "持久化自动动态失败预算写库失败，暂停本轮批次（保持自动开关不变，不伪造预算上限）"
                        );
                        paused = true;
                    }
                }
            }
            emit_batch_update(&app_clone, |s| {
                s.done = done;
                s.failed = failed;
                s.streaming_text.clear();
            });
            if effects.pause_batch || paused {
                paused = true;
                break;
            }
            if budget_hit {
                break;
            }
        }

        // B3：最后一段执行期间若收到取消信号，同样阻止提交并保持主表旧版完整
        if batch_rt().cancel.load(Ordering::SeqCst) {
            cancelled = true;
        }

        if let Some(ref bid) = staging_batch_id {
            if cancelled || paused || failed > 0 || done == 0 {
                if let Err(err) = state(&app_clone)
                    .db
                    .with(|c| abort_staged_rebuild(c, bid))
                {
                    tracing::warn!(day_key = %dk_for_task, "放弃暂存重建数据失败：{err}");
                }
            } else if let Err(err) = state(&app_clone).db.with(|c| {
                commit_staged_rebuild(c, &dk_for_task, bid, || {
                    batch_rt().cancel.load(Ordering::SeqCst)
                })
            }) {
                tracing::warn!(day_key = %dk_for_task, "提交暂存重建结果失败：{err}");
                let _ = state(&app_clone).db.with(|c| abort_staged_rebuild(c, bid));
            }
        }

        emit_batch_update(&app_clone, |s| {
            s.running = false;
            s.active_segment_id = None;
            s.stage.clear();
            s.streaming_text.clear();
        });
        let _ = app_clone.emit(events::SCREEN_RECORD_CHANGED, Some("events"));
    });

    Ok(initial)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_json_from_markdown_fence_and_prose() {
        let fenced = "```json\n{\"title\": \"修复窗口边框\", \"overall_summary\": \"调整了样式\"}\n```";
        let v = extract_json_object(fenced).expect("fenced json");
        assert_eq!(v["title"].as_str(), Some("修复窗口边框"));

        let prose = "好的，结果如下：\n{\"title\": \"测试\", \"steps\": [{\"label\": \"A\"}]}\n完毕";
        let v2 = extract_json_object(prose).expect("prose json");
        assert_eq!(v2["title"].as_str(), Some("测试"));

        // 含思考块、草稿前置花括号与未闭合思考截断
        let with_think = "<think>We need answer only JSON like {\"from_image\": 1}</think>\n{\"title\": \"开发屏幕时间\", \"overall_summary\": \"完成了逻辑修复\"}";
        let v3 = extract_json_object(with_think).expect("think stripped json");
        assert_eq!(v3["title"].as_str(), Some("开发屏幕时间"));

        let unmatched_close = "We need produce JSON only. Let's analyze {bad}.\n</think>\n{\"title\": \"整理设置页\", \"overall_summary\": \"完善了选项\"}";
        let v4 = extract_json_object(unmatched_close).expect("unmatched close json");
        assert_eq!(v4["title"].as_str(), Some("整理设置页"));

        let truncated_think = "<think>We need answer only JSON object. Need analyze screenshots...";
        assert!(extract_json_object(truncated_think).is_none());
    }

    #[test]
    fn detects_leaked_reasoning_and_refuses_fake_completed() {
        assert!(is_malformed_summary_text("We need answer only JSON object. Need analyze sc"));
        assert!(is_malformed_summary_text("我们来分析这些截图和日志。"));
        assert!(is_malformed_summary_text("我们需要输出严格合法 JSON，无 markdown。"));
        assert!(!is_malformed_summary_text("屏幕时间项目截图归档与合并请求审查"));

        let seg = DynamicsSegmentRow {
            id: 1,
            day_key: "2026-12-12".into(),
            start_ms: 1_000_000,
            end_ms: 1_300_000,
            status: "pending".into(),
            error: None,
            frame_count: 5,
            samples_total: 5,
            samples: Vec::new(),
            apps: Vec::new(),
            titles: Vec::new(),
            ai_provider: None,
            ai_model: None,
            output_text: None,
            structured_json: None,
            categories: Vec::new(),
            merged: false,
            merge_attempted: false,
            merge_forced: false,
            merge_prev_id: None,
            merge_decision_reason: None,
            usage: SegmentUsageSummary::default(),
        };
        assert!(normalize_v2_result("We need answer only JSON object.", &seg, &[], "zh-CN").is_err());
        let ok = normalize_v2_result(
            r#"{"title":"调整截图设置","overall_summary":"修改了截屏间隔与格式。","categories":["coding"]}"#,
            &seg,
            &[],
            "zh-CN",
        )
        .expect("valid json");
        assert_eq!(ok.0["title"].as_str(), Some("调整截图设置"));
    }

    #[test]
    fn extracts_live_stream_preview() {
        let partial = r#"{"title": "移植 ScreenMemo 动态页", "overall_summary": "正在编写 Rust 分段"#;
        let p = extract_stream_preview(partial);
        assert!(p.contains("移植 ScreenMemo 动态页"));
        assert!(p.contains("正在编写 Rust 分段"));
    }

    #[test]
    fn migration_012_and_greedy_planner_work_idempotently() {
        let db = crate::storage::Db::open_in_memory().expect("open in-memory db");
        let day_key = "2026-12-11";
        let (day_start, _) = repo::local_day_bounds(day_key).expect("bounds");
        let t0 = day_start + 9 * 3_600_000;
        db.with(|c| {
            let app = repo::upsert_app(
                c,
                &repo::UpsertAppParams {
                    exe_key: "code.exe",
                    display_name: "VS Code",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: Some("#007acc"),
                    default_stage: "flow",
                },
            )?;
            let tid = repo::upsert_title(
                c,
                &repo::TitleDictParams {
                    app_id: app.id,
                    raw_title: "dynamics.rs - DATO-OCR",
                    subwindow_name: "dynamics.rs - DATO-OCR",
                    domain: None,
                    file_path: None,
                    git_repo: Some("DATO-OCR"),
                },
            )?;
            for i in 0..4_i64 {
                c.execute(
                    "INSERT INTO sr_frames (ts_ms, app_id, title_id, rel_path, width, height, bytes, dhash_hex, ocr_text, kpm)
                     VALUES (?1, ?2, ?3, ?4, 1920, 1080, 102400, '00', 'fn plan_day_segments', 60)",
                    params![t0 + i * 30_000, app.id, tid, format!("screen_record/2026-12-11/f{i}.jpg")],
                )?;
            }
            let now = t0 + 10 * 60_000;
            let first = plan_day_segments_in(c, day_key, now, 300_000, 20_000)?;
            let second = plan_day_segments_in(c, day_key, now, 300_000, 20_000)?;
            assert_eq!(first, 1);
            assert_eq!(second, 0);
            Ok(())
        })
        .expect("plan segments");
    }

    #[test]
    fn stage4_screenshotless_30m_plans_6x5m_idempotently_and_no_tail_skip() {
        let db = crate::storage::Db::open_in_memory().expect("open in-memory db");
        let day_key = "2026-12-11";
        let (day_start, _) = repo::local_day_bounds(day_key).expect("bounds");
        let t0 = day_start + 9 * 3_600_000;
        let t_end = t0 + 30 * 60_000;
        db.with(|c| {
            let app = repo::upsert_app(
                c,
                &repo::UpsertAppParams {
                    exe_key: "code.exe",
                    display_name: "VS Code",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "flow",
                },
            )?;
            // 单条 30 分钟无截图长会话
            repo::record_session_slice_with_merge(
                c,
                &repo::SessionSliceInput {
                    start_ms: t0,
                    end_ms: t_end,
                    app_id: Some(app.id),
                    title_id: None,
                    stage: "flow",
                    project_id: None,
                    rule_id: None,
                    source: "auto",
                    manual_note: None,
                    keystrokes_delta: 0,
                },
                false,
            )?;

            let now = t_end + 10 * 60_000;
            let first = plan_day_segments_in(c, day_key, now, 300_000, 20_000)?;
            assert_eq!(first, 6, "30m screenshot-less session must slice into 6x5m segments (P1-09)");
            let second = plan_day_segments_in(c, day_key, now, 300_000, 20_000)?;
            assert_eq!(second, 0, "second planning pass must be strictly idempotent");

            // 预占中间 5 分钟（09:05..09:10）后，剩余 25 分钟仍完整拆出 5 段不漏尾部
            let t1 = day_start + 11 * 3_600_000;
            let t1_end = t1 + 30 * 60_000;
            repo::record_session_slice_with_merge(
                c,
                &repo::SessionSliceInput {
                    start_ms: t1,
                    end_ms: t1_end,
                    app_id: Some(app.id),
                    title_id: None,
                    stage: "flow",
                    project_id: None,
                    rule_id: None,
                    source: "auto",
                    manual_note: None,
                    keystrokes_delta: 0,
                },
                false,
            )?;
            c.execute(
                "INSERT INTO sr_segments (day_key, start_ms, end_ms, status, frame_count, samples_json, apps_json, titles_json, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'completed', 0, '[]', '[]', '[]', ?4, ?4)",
                params![day_key, t1 + 300_000, t1 + 600_000, now],
            )?;
            let tail_created = plan_day_segments_in(c, day_key, t1_end + 600_000, 300_000, 20_000)?;
            assert_eq!(tail_created, 5, "middle existing segment must not cause trailing 20m to be skipped");
            Ok(())
        })
        .expect("screenshotless slicing");
    }

    #[test]
    fn stage4_model_resolution_missing_image_guard_rebuild_backoff_and_same_day() {
        // 1. P1-11：失效 moments_model 不回落 default_model，正确选到 vision_model
        let providers = vec![
            crate::settings::AiProvider {
                id: "p_vision".into(),
                name: "VisionProvider".into(),
                kind: "openai".into(),
                base_url: "https://api.example.com/v1".into(),
                models: vec!["qwen-vl".into()],
                enabled: true,
            },
            crate::settings::AiProvider {
                id: "p_text".into(),
                name: "TextProvider".into(),
                kind: "openai".into(),
                base_url: "https://api.example.com/v1".into(),
                models: vec!["text-only".into()],
                enabled: true,
            },
        ];
        let picked = pick_first_valid_model_spec(
            &providers,
            &["deleted_prov/old-model", "p_vision/qwen-vl", "p_text/text-only"],
        );
        assert_eq!(picked.as_deref(), Some("p_vision/qwen-vl"));

        // 2. P1-11：磁盘缺图时 sent_frames 与 encoded_images 1:1 同步过滤，证据帧不错位
        let mk_frame = |id: i64, ts_ms: i64| SrFrameItem {
            id,
            ts_ms,
            session_id: None,
            app_id: 1,
            exe_key: "code.exe".into(),
            app_name: "VS Code".into(),
            app_icon: None,
            app_color: None,
            subwindow_name: format!("win-{id}"),
            domain: None,
            rel_path: format!("f{id}.jpg"),
            width: 100,
            height: 100,
            bytes: 1000,
            ocr_text: String::new(),
            redactions_json: Some("[]".into()),
            kpm: 0,
            starred: false,
            note: String::new(),
            ocr_engine: "system".into(),
            ocr_confidence: Some(0.9),
            ocr_degraded: false,
            ocr_upgraded_at: None,
            ocr_status: "done".into(),
            ocr_error: None,
            file_rev: 1,
        };
        let frames = vec![
            mk_frame(101, 1000),
            mk_frame(102, 2000),
            mk_frame(103, 3000),
            mk_frame(104, 4000),
        ];
        let (aligned_frames, aligned_imgs) = filter_attached_frames_with_images(
            frames,
            vec![Some("b1"), None, Some("b3"), Some("b4")],
        );
        assert_eq!(aligned_imgs, vec!["b1", "b3", "b4"]);
        assert_eq!(
            aligned_frames.iter().map(|f| f.id).collect::<Vec<_>>(),
            vec![101, 103, 104]
        );
        let seg = DynamicsSegmentRow {
            id: 1,
            day_key: "2026-12-12".into(),
            start_ms: 1000,
            end_ms: 4000,
            status: "pending".into(),
            error: None,
            frame_count: 3,
            samples_total: 3,
            samples: Vec::new(),
            apps: Vec::new(),
            titles: Vec::new(),
            ai_provider: None,
            ai_model: None,
            output_text: None,
            structured_json: None,
            categories: Vec::new(),
            merged: false,
            merge_attempted: false,
            merge_forced: false,
            merge_prev_id: None,
            merge_decision_reason: None,
            usage: SegmentUsageSummary::default(),
        };
        let (v2, _, _) = normalize_v2_result(
            r#"{"title":"编码调试","overall_summary":"修复证据帧索引。","frames":[{"image":2,"note":"关键画面"}],"categories":["coding"]}"#,
            &seg,
            &aligned_frames,
            "zh-CN",
        )
        .unwrap();
        assert_eq!(
            v2["frames"][0]["frame"].as_str(),
            Some("103"),
            "image #2 after missing frame 102 must map to frame 103"
        );

        // 3. P1-10：RAII BatchRunningGuard 在作用域退出时自动释放 running
        {
            let _g = BatchRunningGuard::try_acquire().expect("acquire guard");
            assert!(BatchRunningGuard::try_acquire().is_none());
        }
        assert!(
            BatchRunningGuard::try_acquire().is_some(),
            "running flag must be cleared on Drop"
        );

        // 4. P1-10：重建失败保留旧版、退避与每日预算持久计数；P1-12：拒绝跨日合并
        assert!(!can_merge_same_day("2026-12-11", "2026-12-12"));
        assert!(can_merge_same_day("2026-12-12", "2026-12-12"));
        assert_eq!(compute_retry_backoff_ms(1), 2 * 60_000);
        assert_eq!(compute_retry_backoff_ms(2), 6 * 60_000);
        assert_eq!(compute_retry_backoff_ms(3), 18 * 60_000);

        let db = crate::storage::Db::open_in_memory().unwrap();
        let dk = "2026-12-12";
        let (ds, _) = repo::local_day_bounds(dk).unwrap();
        db.with(|c| {
            let app = repo::upsert_app(
                c,
                &repo::UpsertAppParams {
                    exe_key: "code.exe",
                    display_name: "VS Code",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "flow",
                },
            )?;
            repo::record_session_slice_with_merge(
                c,
                &repo::SessionSliceInput {
                    start_ms: ds + 3_600_000,
                    end_ms: ds + 3_600_000 + 300_000,
                    app_id: Some(app.id),
                    title_id: None,
                    stage: "flow",
                    project_id: None,
                    rule_id: None,
                    source: "auto",
                    manual_note: None,
                    keystrokes_delta: 0,
                },
                false,
            )?;
            c.execute(
                "INSERT INTO sr_segments (day_key, start_ms, end_ms, status, frame_count, samples_json, apps_json, titles_json, output_text, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'completed', 0, '[]', '[]', '[]', '旧版完整摘要', ?4, ?4)",
                params![dk, ds + 3_600_000, ds + 3_600_000 + 300_000, ds + 4_000_000],
            )?;
            let orig_id: i64 = c.last_insert_rowid();

            // 模拟暂存重建准备 -> 失败/取消 -> 放弃暂存，主表旧版全程未被修改（B3 / P1-10）
            let batch_id = "rebuild-test-1";
            let q = prepare_staged_rebuild(c, dk, batch_id, ds + 4_500_000, 300_000, 20_000)?;
            assert_eq!(q.len(), 1);
            // 重建进行期间，主表仍完整保留旧版 ID 与摘要
            let during: (i64, String, Option<String>) = c.query_row(
                "SELECT id, status, output_text FROM sr_segments WHERE day_key = ?1",
                [dk],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )?;
            assert_eq!(during.0, orig_id);
            assert_eq!(during.1, "completed");
            assert_eq!(during.2.as_deref(), Some("旧版完整摘要"));

            let (rc, next_at) = record_segment_failure_in_db(c, orig_id, "API timeout", None, None, ds + 4_600_000)?;
            assert_eq!(rc, 1);
            assert_eq!(next_at, ds + 4_600_000 + 120_000);

            // 取消/失败放弃暂存后，暂存表清空
            assert_eq!(abort_staged_rebuild(c, batch_id)?, 1);
            let staging_left: i64 = c.query_row("SELECT COUNT(*) FROM sr_segments_staging", [], |r| r.get(0))?;
            assert_eq!(staging_left, 0);

            // 每日失败预算持久递增
            assert_eq!(increment_auto_daily_failures(c, dk)?, 1);
            assert_eq!(get_auto_daily_failures(c, dk), 1);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn stage4_r2_b3_b4_b5_staged_rebuild_lock_privacy_skip_and_midnight_clamp() {
        let tmp_dir = std::env::temp_dir().join(format!(
            "dato-ocr-b3-b5-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let db_path = tmp_dir.join("dynamics_r2.db");
        let dk = "2026-12-12";
        let (ds, de) = repo::local_day_bounds(dk).unwrap();

        {
            let db = crate::storage::Db::open(&db_path).unwrap();
            db.with(|c| {
                let app_cap = repo::upsert_app(
                    c,
                    &repo::UpsertAppParams {
                        exe_key: "code.exe",
                        display_name: "VS Code",
                        exe_path: None,
                        icon_rel_path: None,
                        dominant_color: None,
                        default_stage: "flow",
                    },
                )?;
                let app_priv = repo::upsert_app(
                    c,
                    &repo::UpsertAppParams {
                        exe_key: "bank.exe",
                        display_name: "Bank",
                        exe_path: None,
                        icon_rel_path: None,
                        dominant_color: None,
                        default_stage: "browse",
                    },
                )?;
                c.execute(
                    "UPDATE sr_apps SET privacy_mode = 'track_only' WHERE id = ?1",
                    [app_priv.id],
                )?;

                // 插入两段相邻 5 分钟活跃会话用于重建测试
                repo::record_session_slice_with_merge(
                    c,
                    &repo::SessionSliceInput {
                        start_ms: ds + 9 * 3_600_000,
                        end_ms: ds + 9 * 3_600_000 + 600_000,
                        app_id: Some(app_cap.id),
                        title_id: None,
                        stage: "flow",
                        project_id: None,
                        rule_id: None,
                        source: "auto",
                        manual_note: None,
                        keystrokes_delta: 0,
                    },
                    false,
                )?;
                // 已有完整旧版主表动态（带 merged_flag 与 samples_json）
                c.execute(
                    "INSERT INTO sr_segments (day_key, start_ms, end_ms, status, frame_count, samples_json, apps_json, titles_json, output_text, merged_flag, created_at, updated_at)
                     VALUES (?1, ?2, ?3, 'completed', 2, '[11,22]', '[]', '[]', '旧版完整摘要', 1, ?4, ?4)",
                    params![dk, ds + 9 * 3_600_000, ds + 9 * 3_600_000 + 600_000, ds + 10 * 3_600_000],
                )?;
                let orig_id = c.last_insert_rowid();

                // 1. B3：暂存重建期间，读取主表仍为完整旧版；若在提交事务内检测到取消则中止且旧版毫发无损
                let bid_cancel = "rebuild-cancel";
                let q = prepare_staged_rebuild(c, dk, bid_cancel, ds + 10 * 3_600_000, 300_000, 20_000)?;
                assert_eq!(q.len(), 2);
                for &sid in &q {
                    c.execute(
                        "UPDATE sr_segments_staging SET status = 'completed', output_text = '新版摘要' WHERE id = ?1",
                        [sid],
                    )?;
                }
                let committed_cancelled = commit_staged_rebuild(c, dk, bid_cancel, || true)?;
                assert!(!committed_cancelled, "cancel inside commit tx must abort swap");
                let intact: (i64, String, String, i64) = c.query_row(
                    "SELECT id, output_text, samples_json, merged_flag FROM sr_segments WHERE day_key = ?1",
                    [dk],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )?;
                assert_eq!(intact, (orig_id, "旧版完整摘要".into(), "[11,22]".into(), 1));

                // 2. B3：模拟重建中途崩溃残留暂存行 -> 重启后自动调度先运行，清理暂存且旧版仍完整、队列为空
                let bid_crash = "rebuild-crash";
                let q_crash = prepare_staged_rebuild(c, dk, bid_crash, ds + 10 * 3_600_000, 300_000, 20_000)?;
                assert_eq!(q_crash.len(), 2);
                assert_eq!(cleanup_orphaned_staging(c)?, 2);
                assert!(select_auto_batch_queue(c, dk, ds + 10 * 3_600_000)?.is_empty());
                let intact_after_crash: i64 = c.query_row(
                    "SELECT id FROM sr_segments WHERE day_key = ?1",
                    [dk],
                    |r| r.get(0),
                )?;
                assert_eq!(intact_after_crash, orig_id);

                // 3. B3：完整成功提交暂存重建，验证原子切换与 merged_into_id/merge_prev_id 重映射
                let bid_ok = "rebuild-ok";
                let q_ok = prepare_staged_rebuild(c, dk, bid_ok, ds + 10 * 3_600_000, 300_000, 20_000)?;
                assert_eq!(q_ok.len(), 2);
                c.execute(
                    "UPDATE sr_segments_staging
                     SET status = 'completed', output_text = '新版合并根段', merged_flag = 1, merge_prev_id = ?2
                     WHERE id = ?1",
                    params![q_ok[0], q_ok[1]],
                )?;
                c.execute(
                    "UPDATE sr_segments_staging
                     SET status = 'completed', output_text = '新版被合并段', merged_into_id = ?2
                     WHERE id = ?1",
                    params![q_ok[1], q_ok[0]],
                )?;
                assert!(commit_staged_rebuild(c, dk, bid_ok, || false)?);
                let staging_cnt: i64 = c.query_row("SELECT COUNT(*) FROM sr_segments_staging", [], |r| r.get(0))?;
                assert_eq!(staging_cnt, 0);
                let roots: Vec<(i64, Option<String>, Option<i64>)> = {
                    let mut stmt = c.prepare(
                        "SELECT id, output_text, merge_prev_id FROM sr_segments
                         WHERE day_key = ?1 AND (merged_into_id IS NULL OR merged_into_id <= 0)",
                    )?;
                    let rows = stmt
                        .query_map([dk], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                        .collect::<Result<Vec<_>, _>>()?;
                    rows
                };
                assert_eq!(roots.len(), 1);
                assert_eq!(roots[0].1.as_deref(), Some("新版合并根段"));
                let child_into: Option<i64> = c.query_row(
                    "SELECT merged_into_id FROM sr_segments WHERE id = ?1",
                    [roots[0].2.expect("remapped merge_prev_id")],
                    |r| r.get(0),
                )?;
                assert_eq!(child_into, Some(roots[0].0), "merged_into_id must remap to new main root id");

                // 4. B5：含隐私排除应用的混合时段标记 skipped 后，连续 6 轮自动调度均不再选中且消耗 0 失败预算；正常段仍可选中
                c.execute(
                    "INSERT INTO sr_segments (day_key, start_ms, end_ms, status, frame_count, samples_json, apps_json, titles_json, created_at, updated_at)
                     VALUES (?1, ?2, ?3, 'pending', 0, '[]', '[]', '[]', ?4, ?4)",
                    params![dk, ds + 11 * 3_600_000, ds + 11 * 3_600_000 + 300_000, ds + 12 * 3_600_000],
                )?;
                let mixed_seg_id = c.last_insert_rowid();
                c.execute(
                    "INSERT INTO sr_segments (day_key, start_ms, end_ms, status, frame_count, samples_json, apps_json, titles_json, created_at, updated_at)
                     VALUES (?1, ?2, ?3, 'pending', 0, '[]', '[]', '[]', ?4, ?4)",
                    params![dk, ds + 12 * 3_600_000, ds + 12 * 3_600_000 + 300_000, ds + 13 * 3_600_000],
                )?;
                let valid_seg_id = c.last_insert_rowid();
                assert!(mark_segment_skipped_in_db(c, mixed_seg_id, "privacy excluded", ds + 13 * 3_600_000)?);

                // 正常段仍被选中，隐私跳过段不被选中
                assert_eq!(select_auto_batch_queue(c, dk, ds + 13 * 3_600_000)?, vec![valid_seg_id]);
                // 正常段经历 MAX_AUTO_SEGMENT_RETRIES 次真实失败后停止自动重试；6 轮调度均不再选中任何段
                let mut t = ds + 13 * 3_600_000;
                for _ in 0..MAX_AUTO_SEGMENT_RETRIES {
                    let (_, next_at) = record_segment_failure_in_db(c, valid_seg_id, "HTTP 500", None, None, t)?;
                    t = next_at + 1000;
                }
                for _ in 0..6 {
                    assert!(
                        select_auto_batch_queue(c, dk, t)?.is_empty(),
                        "skipped privacy segment and retry-exhausted segment must not loop"
                    );
                }
                assert_eq!(get_auto_daily_failures(c, dk), 0, "privacy skip must consume 0 daily failure budget");

                // 模拟真实远程失败累计至每日预算上限
                for _ in 0..AUTO_DAILY_FAILURE_BUDGET {
                    increment_auto_daily_failures(c, dk)?;
                }

                // 5. S2：23:58 的抓帧段严格钳制在当日 day_end，不跨零点溢出到次日
                let late_ts = de - 120_000;
                c.execute(
                    "INSERT INTO sr_frames (ts_ms, app_id, rel_path, width, height, bytes, dhash_hex, ocr_text, redactions_json)
                     VALUES (?1, ?2, 'late.jpg', 100, 100, 1000, '00', 'late', '[]')",
                    params![late_ts, app_cap.id],
                )?;
                let late_created = plan_day_segments_in(c, dk, de + 600_000, 300_000, 20_000)?;
                assert!(late_created >= 1);
                let late_end: i64 = c.query_row(
                    "SELECT end_ms FROM sr_segments WHERE start_ms = ?1",
                    [late_ts],
                    |r| r.get(0),
                )?;
                assert_eq!(late_end, de, "frame-planned segment near midnight must clamp to day_end (S2)");
                Ok(())
            })
            .unwrap();
        }

        // 重开磁盘库确认每日自动失败预算持久保留（B5）
        {
            let reopened = crate::storage::Db::open(&db_path).unwrap();
            let fails = reopened.with(|c| Ok(get_auto_daily_failures(c, dk))).unwrap();
            assert_eq!(fails, AUTO_DAILY_FAILURE_BUDGET);
        }

        // 6. B4：全局统一动态写锁双向互斥（合并 <-> 批处理/重建/删除）
        {
            let g_merge = dynamics_mutation_lock().try_lock().expect("acquire merge lock");
            assert!(
                dynamics_mutation_lock().clone().try_lock_owned().is_err(),
                "batch/rebuild must be blocked while force-merge holds mutation lock"
            );
            drop(g_merge);

            let g_batch = dynamics_mutation_lock()
                .clone()
                .try_lock_owned()
                .expect("acquire batch lock");
            assert!(
                dynamics_mutation_lock().try_lock().is_err(),
                "force-merge/delete must be blocked while batch/rebuild holds mutation lock"
            );
            drop(g_batch);
        }

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn stage4_r3_b3_legacy_v19_kv_backup_upgrade_recovery_and_corrupt_guard() {
        let tmp_dir = std::env::temp_dir().join(format!(
            "dato-ocr-r3-b3-v19-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let db_path = tmp_dir.join("legacy_v19_upgrade.db");

        let dk_auto = "2026-12-12";
        let dk_query = "2026-12-13";
        let dk_corrupt = "2026-12-14";
        let (ds_auto, _) = repo::local_day_bounds(dk_auto).unwrap();
        let (ds_query, _) = repo::local_day_bounds(dk_query).unwrap();
        let (ds_corrupt, _) = repo::local_day_bounds(dk_corrupt).unwrap();

        let mk_backup_json = |root_id: i64, child_id: i64, dk: &str, ds: i64, text: &str| {
            let rows = vec![
                LegacySegmentBackupRow {
                    id: root_id,
                    day_key: dk.into(),
                    start_ms: ds + 9 * 3_600_000,
                    end_ms: ds + 9 * 3_600_000 + 600_000,
                    status: "completed".into(),
                    error: None,
                    frame_count: 3,
                    samples_json: "[101,102,103]".into(),
                    apps_json: "[]".into(),
                    titles_json: "[]".into(),
                    ai_provider: Some("OpenAI".into()),
                    ai_model: Some("gpt-4o".into()),
                    output_text: Some(text.into()),
                    structured_json: Some(r#"{"v":2,"title":"旧版标题","overall_summary":"旧版摘要"}"#.into()),
                    categories_json: r#"["coding"]"#.into(),
                    merged_flag: 1,
                    merge_attempted: 1,
                    merge_forced: 0,
                    merge_prev_id: Some(child_id),
                    merge_decision_reason: Some("连续任务".into()),
                    merged_into_id: None,
                    usage_json: None,
                    created_at: ds + 10 * 3_600_000,
                    updated_at: ds + 10 * 3_600_000,
                    retry_count: 0,
                    next_retry_at: 0,
                },
                LegacySegmentBackupRow {
                    id: child_id,
                    day_key: dk.into(),
                    start_ms: ds + 9 * 3_600_000 + 300_000,
                    end_ms: ds + 9 * 3_600_000 + 600_000,
                    status: "completed".into(),
                    error: None,
                    frame_count: 1,
                    samples_json: "[103]".into(),
                    apps_json: "[]".into(),
                    titles_json: "[]".into(),
                    ai_provider: Some("OpenAI".into()),
                    ai_model: Some("gpt-4o".into()),
                    output_text: Some("子段摘要".into()),
                    structured_json: None,
                    categories_json: "[]".into(),
                    merged_flag: 0,
                    merge_attempted: 1,
                    merge_forced: 0,
                    merge_prev_id: None,
                    merge_decision_reason: None,
                    merged_into_id: Some(root_id),
                    usage_json: None,
                    created_at: ds + 10 * 3_600_000,
                    updated_at: ds + 10 * 3_600_000,
                    retry_count: 0,
                    next_retry_at: 0,
                },
            ];
            serde_json::to_string(&rows).unwrap()
        };

        // 1. 构造模拟 v19 重建中断的真实磁盘 DB（降级移除 020 后重新打开升级至 v20）
        {
            let db = crate::storage::Db::open(&db_path).unwrap();
            db.with(|c| {
                // 写入两个日期的 v19 kv 快照 + 正式表残留半成品 pending/completed 新段
                crate::storage::kv_set(
                    c,
                    &legacy_rebuild_backup_kv_key(dk_auto),
                    &mk_backup_json(77, 78, dk_auto, ds_auto, "v19 自动调度日完整摘要"),
                )?;
                crate::storage::kv_set(
                    c,
                    &legacy_rebuild_backup_kv_key(dk_query),
                    &mk_backup_json(88, 89, dk_query, ds_query, "v19 动态查询日完整摘要"),
                )?;
                c.execute(
                    "INSERT INTO sr_segments (day_key, start_ms, end_ms, status, frame_count, samples_json, apps_json, titles_json, output_text, created_at, updated_at)
                     VALUES (?1, ?2, ?3, 'pending', 0, '[]', '[]', '[]', NULL, ?4, ?4),
                            (?1, ?3, ?5, 'completed', 0, '[]', '[]', '[]', '半成品新段', ?4, ?4),
                            (?6, ?7, ?8, 'pending', 0, '[]', '[]', '[]', NULL, ?9, ?9)",
                    params![
                        dk_auto,
                        ds_auto + 9 * 3_600_000,
                        ds_auto + 9 * 3_600_000 + 300_000,
                        ds_auto + 11 * 3_600_000,
                        ds_auto + 9 * 3_600_000 + 600_000,
                        dk_query,
                        ds_query + 9 * 3_600_000,
                        ds_query + 9 * 3_600_000 + 300_000,
                        ds_query + 11 * 3_600_000,
                    ],
                )?;
                // 模拟 v19 磁盘库状态（无 sr_segments_staging 表，schema_version = 19）
                c.execute_batch(
                    "DROP TABLE IF EXISTS sr_segments_staging;
                     DELETE FROM schema_version WHERE version >= 20;",
                )?;
                Ok(())
            })
            .unwrap();
        }

        // 2. 升级到 v20 后，先模拟 cleanup_orphaned_staging 不会误删 kv 备份，随后分别验证自动调度与动态查询路径恢复
        {
            let upgraded = crate::storage::Db::open(&db_path).unwrap();
            upgraded
                .with(|c| {
                    // cleanup_orphaned_staging 绝不可删除旧版 kv 快照
                    let _ = cleanup_orphaned_staging(c)?;
                    assert!(has_unrecovered_legacy_backup_for_day(c, dk_auto));
                    assert!(has_unrecovered_legacy_backup_for_day(c, dk_query));

                    // 执行安全恢复（覆盖自动调度先运行与动态查询先运行两条入口所共用的恢复原语）
                    assert_eq!(recover_legacy_rebuild_backups(c)?, 2);
                    assert!(!has_unrecovered_legacy_backup_for_day(c, dk_auto));
                    assert!(!has_unrecovered_legacy_backup_for_day(c, dk_query));

                    // 验证自动调度日原 ID 77/78、摘要、samples_json、merged_into_id、merge_prev_id 全部完整恢复，且自动队列为空
                    let root_auto: (i64, String, String, Option<i64>, Option<i64>) = c.query_row(
                        "SELECT id, output_text, samples_json, merge_prev_id, merged_into_id FROM sr_segments WHERE id = 77",
                        [],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
                    )?;
                    assert_eq!(root_auto, (77, "v19 自动调度日完整摘要".into(), "[101,102,103]".into(), Some(78), None));
                    let child_auto: Option<i64> = c.query_row(
                        "SELECT merged_into_id FROM sr_segments WHERE id = 78",
                        [],
                        |r| r.get(0),
                    )?;
                    assert_eq!(child_auto, Some(77));
                    assert!(select_auto_batch_queue(c, dk_auto, ds_auto + 12 * 3_600_000)?.is_empty());

                    // 验证动态查询日原 ID 88/89 完整恢复
                    let row_q = read_segment_row_from_db(c, 88)?.expect("restored root 88");
                    assert_eq!(row_q.output_text.as_deref(), Some("v19 动态查询日完整摘要"));
                    assert_eq!(row_q.merge_prev_id, Some(89));
                    Ok(())
                })
                .unwrap();
        }

        // 3. 再次重启保持幂等（恢复数为 0）
        {
            let reopened = crate::storage::Db::open(&db_path).unwrap();
            reopened
                .with(|c| {
                    assert_eq!(recover_legacy_rebuild_backups(c)?, 0);
                    Ok(())
                })
                .unwrap();
        }

        // 4. 注入损坏的旧版快照 JSON：恢复返回 Err，原始 kv 备份完整保留，且当日存在未恢复备份标记以阻止自动消费半成品
        {
            let db = crate::storage::Db::open(&db_path).unwrap();
            db.with(|c| {
                crate::storage::kv_set(c, &legacy_rebuild_backup_kv_key(dk_corrupt), "{corrupt_json")?;
                c.execute(
                    "INSERT INTO sr_segments (day_key, start_ms, end_ms, status, frame_count, samples_json, apps_json, titles_json, created_at, updated_at)
                     VALUES (?1, ?2, ?3, 'pending', 0, '[]', '[]', '[]', ?4, ?4)",
                    params![dk_corrupt, ds_corrupt + 3_600_000, ds_corrupt + 3_900_000, ds_corrupt + 4_000_000],
                )?;

                assert!(recover_legacy_rebuild_backups(c).is_err());
                assert!(
                    has_unrecovered_legacy_backup_for_day(c, dk_corrupt),
                    "corrupt legacy backup must be preserved intact in kv"
                );
                assert_eq!(
                    crate::storage::kv_get(c, &legacy_rebuild_backup_kv_key(dk_corrupt))?.as_deref(),
                    Some("{corrupt_json")
                );
                // cleanup_orphaned_staging 也不可清理损坏的旧版备份
                let _ = cleanup_orphaned_staging(c)?;
                assert!(has_unrecovered_legacy_backup_for_day(c, dk_corrupt));
                Ok(())
            })
            .unwrap();
        }

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn stage4_r3_b5_production_precheck_error_classification_and_real_http_budget() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();

        let tmp_dir = std::env::temp_dir().join(format!(
            "dato-ocr-r3-b5-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let db_path = tmp_dir.join("dynamics_b5.db");
        let dk = "2026-12-12";
        let (ds, _) = repo::local_day_bounds(dk).unwrap();

        // 1. 6 个有效待处理段遇到密钥不可读 / 模型不可用 -> 零 HTTP 请求、每日预算 0、批次立即暂停且 auto_summarize 保持开启
        {
            let outcome = SegmentRunOutcome::PausedModelOrKeyUnavailable("密钥解密失败".into());
            let eff = classify_batch_step_outcome(&outcome, true);
            assert!(eff.pause_batch);
            assert!(!eff.consume_auto_daily_budget);
            assert_eq!(eff.failed_delta, 0);
            assert_eq!(eff.done_delta, 0);
        }

        // 2. 本地读取/写库错误 -> 绝不消耗每日自动远程失败预算，数据库不可写时中止批次
        {
            let db_err = SegmentRunOutcome::LocalFailure {
                message: "sqlite busy".into(),
                abort_batch: true,
            };
            let eff = classify_batch_step_outcome(&db_err, true);
            assert!(eff.pause_batch);
            assert!(!eff.consume_auto_daily_budget);

            let io_err = SegmentRunOutcome::LocalFailure {
                message: "encode join error".into(),
                abort_batch: false,
            };
            let eff_io = classify_batch_step_outcome(&io_err, true);
            assert!(!eff_io.pause_batch);
            assert!(!eff_io.consume_auto_daily_budget);
        }

        // 3. 构造真实本地回环 HTTP 服务：先验证发送前门禁拦截（禁用模型/切离线）0 HTTP 请求，再验证真实 HTTP 500 触发失败退避与预算
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = hits.clone();
        let listener = rt.block_on(TcpListener::bind("127.0.0.1:0")).unwrap();
        let addr = listener.local_addr().unwrap();
        rt.spawn(async move {
            for _ in 0..8 {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = [0u8; 4096];
                let _ = sock.read(&mut buf).await;
                hits_srv.fetch_add(1, Ordering::SeqCst);
                let body = r#"{"error":{"message":"upstream 500"}}"#;
                let resp = format!(
                    "HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.shutdown().await;
            }
        });

        let prepared = ai::PreparedExplicitStream {
            provider: crate::settings::AiProvider {
                id: "prov_mock".into(),
                name: "Mock".into(),
                kind: "openai".into(),
                base_url: format!("http://{addr}"),
                models: vec!["gpt-mock".into()],
                enabled: true,
            },
            model_name: "gpt-mock".into(),
            key: Some("k".into()),
            client: reqwest::Client::builder().no_proxy().build().unwrap(),
        };
        let msgs = vec![Prepared {
            role: "user".into(),
            text: "summarize".into(),
            images: Vec::new(),
        }];

        // 发送前禁用模型/切离线（before_attempt 返回 Err）：0 次 HTTP 请求
        let blocked = rt.block_on(ai::execute_prepared_stream_gated(
            &prepared,
            "sys",
            &msgs,
            CustomStreamOptions {
                temperature: 0.0,
                max_tokens: 64,
                json_object: false,
                effort: None,
                timeout: Some(std::time::Duration::from_secs(5)),
            },
            |_| Err(AppError::msg("模型已禁用或已切换离线")),
            |_| {},
        ));
        assert!(blocked.is_err());
        assert_eq!(hits.load(Ordering::SeqCst), 0, "pre-attempt block must trigger 0 HTTP requests");

        // 4. 真实混合隐私会话经生产 precheck_segment_in_db 判定 skipped，连续 6 轮自动调度不选中，其他有效段正常进入队列；
        //    真实 HTTP 500 经生产分类触发单段 3 次退避上限与每日 6 次预算转手动并落真实磁盘 DB
        {
            let db = crate::storage::Db::open(&db_path).unwrap();
            let mut auto_summarize = true;
            db.with(|c| {
                let app_cap = repo::upsert_app(
                    c,
                    &repo::UpsertAppParams {
                        exe_key: "code.exe",
                        display_name: "VS Code",
                        exe_path: None,
                        icon_rel_path: None,
                        dominant_color: None,
                        default_stage: "flow",
                    },
                )?;
                let app_priv = repo::upsert_app(
                    c,
                    &repo::UpsertAppParams {
                        exe_key: "vault.exe",
                        display_name: "Vault",
                        exe_path: None,
                        icon_rel_path: None,
                        dominant_color: None,
                        default_stage: "browse",
                    },
                )?;
                c.execute("UPDATE sr_apps SET privacy_mode = 'track_only' WHERE id = ?1", [app_priv.id])?;

                // 混合隐私时段（同时含 capture + track_only）
                let mix_s = ds + 9 * 3_600_000;
                let mix_e = mix_s + 300_000;
                repo::record_session_slice_with_merge(
                    c,
                    &repo::SessionSliceInput {
                        start_ms: mix_s,
                        end_ms: mix_s + 150_000,
                        app_id: Some(app_cap.id),
                        title_id: None,
                        stage: "flow",
                        project_id: None,
                        rule_id: None,
                        source: "auto",
                        manual_note: None,
                        keystrokes_delta: 0,
                    },
                    false,
                )?;
                repo::record_session_slice_with_merge(
                    c,
                    &repo::SessionSliceInput {
                        start_ms: mix_s + 150_000,
                        end_ms: mix_e,
                        app_id: Some(app_priv.id),
                        title_id: None,
                        stage: "browse",
                        project_id: None,
                        rule_id: None,
                        source: "auto",
                        manual_note: None,
                        keystrokes_delta: 0,
                    },
                    false,
                )?;
                c.execute(
                    "INSERT INTO sr_segments (day_key, start_ms, end_ms, status, frame_count, samples_json, apps_json, titles_json, created_at, updated_at)
                     VALUES (?1, ?2, ?3, 'pending', 0, '[]', '[]', '[]', ?4, ?4)",
                    params![dk, mix_s, mix_e, ds + 10 * 3_600_000],
                )?;
                let mixed_seg_id = c.last_insert_rowid();

                // 2 个纯 capture 有效段（用于真实 HTTP 500 达到单段 3 次上限 + 每日 6 次转手动）
                let mut valid_ids = Vec::new();
                for idx in 0..2_i64 {
                    let s0 = ds + (10 + idx) * 3_600_000;
                    let e0 = s0 + 300_000;
                    repo::record_session_slice_with_merge(
                        c,
                        &repo::SessionSliceInput {
                            start_ms: s0,
                            end_ms: e0,
                            app_id: Some(app_cap.id),
                            title_id: None,
                            stage: "flow",
                            project_id: None,
                            rule_id: None,
                            source: "auto",
                            manual_note: None,
                            keystrokes_delta: 0,
                        },
                        false,
                    )?;
                    c.execute(
                        "INSERT INTO sr_segments (day_key, start_ms, end_ms, status, frame_count, samples_json, apps_json, titles_json, created_at, updated_at)
                         VALUES (?1, ?2, ?3, 'pending', 0, '[]', '[]', '[]', ?4, ?4)",
                        params![dk, s0, e0, ds + 12 * 3_600_000],
                    )?;
                    valid_ids.push(c.last_insert_rowid());
                }

                // 通过真实生产 precheck_segment_in_db 判定混合隐私段 -> 自动落库 status='skipped'
                let pre_mix = precheck_segment_in_db(c, SegmentTable::Main, mixed_seg_id, ds + 12 * 3_600_000)?;
                assert!(matches!(pre_mix, SegmentPrecheckResult::SkippedPrivacy(_)));
                let mix_eff = classify_batch_step_outcome(&SegmentRunOutcome::SkippedNoActivityOrPrivacy("privacy".into()), true);
                assert!(!mix_eff.consume_auto_daily_budget);
                assert_eq!(get_auto_daily_failures(c, dk), 0);

                // 有效段通过生产 precheck 返回 Ready
                let pre_ok = precheck_segment_in_db(c, SegmentTable::Main, valid_ids[0], ds + 12 * 3_600_000)?;
                assert!(matches!(pre_ok, SegmentPrecheckResult::Ready { .. }));

                // 连续 6 轮调度均永不再选中 mixed_seg_id，只选中有效段
                for _ in 0..6 {
                    let q = select_auto_batch_queue(c, dk, ds + 12 * 3_600_000)?;
                    assert!(!q.contains(&mixed_seg_id));
                    assert_eq!(q, valid_ids);
                }

                // 真实 HTTP 500 触发每段 3 次（共 6 次）失败 -> 经生产分类消耗每日预算并在第 6 次切为手动
                let mut now_t = ds + 12 * 3_600_000;
                for &vid in &valid_ids {
                    for attempt in 1..=MAX_AUTO_SEGMENT_RETRIES {
                        let http_res = rt.block_on(ai::execute_prepared_stream_gated(
                            &prepared,
                            "sys",
                            &msgs,
                            CustomStreamOptions {
                                temperature: 0.0,
                                max_tokens: 64,
                                json_object: false,
                                effort: None,
                                timeout: Some(std::time::Duration::from_secs(5)),
                            },
                            |_| Ok(()),
                            |_| {},
                        ));
                        let err_msg = http_res.expect_err("mock server returns 500").to_string();
                        let (rc, next_at) = record_segment_failure_in_db(c, vid, &err_msg, None, None, now_t)?;
                        assert_eq!(rc, attempt);
                        let eff = classify_batch_step_outcome(&SegmentRunOutcome::RemoteOrParseFailed(err_msg), true);
                        assert!(eff.consume_auto_daily_budget);
                        let daily = increment_auto_daily_failures(c, dk)?;
                        if daily >= AUTO_DAILY_FAILURE_BUDGET {
                            auto_summarize = false;
                        }
                        now_t = next_at + 1000;
                    }
                }
                assert!(!auto_summarize, "6 real HTTP 500 failures must switch auto_summarize to manual");
                assert_eq!(hits.load(Ordering::SeqCst), 6);
                // 全部段达到重试上限后队列为空
                assert!(select_auto_batch_queue(c, dk, now_t)?.is_empty());
                Ok(())
            })
            .unwrap();
        }

        // 重开磁盘库验证每日预算持久化
        {
            let reopened = crate::storage::Db::open(&db_path).unwrap();
            assert_eq!(
                reopened.with(|c| Ok(get_auto_daily_failures(c, dk))).unwrap(),
                AUTO_DAILY_FAILURE_BUDGET
            );
        }

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn stage4_r4_b5a_local_request_prep_and_budget_db_error_pause() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();

        let msgs = vec![Prepared {
            role: "user".into(),
            text: "summarize".into(),
            images: Vec::new(),
        }];

        // 1. 格式错误 URL / 非 HTTP(S) 协议 / 非法请求头：请求构造在门禁前失败 ->
        //    before_attempt 调用 0 次、HTTP 0、单段重试 0、每日预算 0、暂停批次且 auto_summarize 保持开启
        let bad_cases = [
            ("https://bad host/v1", "sk-ok"),
            ("ftp://bad.local/v1", "sk-ok"),
            ("http://127.0.0.1:9/v1", "bad\r\nheader"),
        ];
        for (bad_url, bad_key) in bad_cases {
            let gate_hits = Arc::new(AtomicUsize::new(0));
            let gate_hits_c = gate_hits.clone();
            let prepared = ai::PreparedExplicitStream {
                provider: crate::settings::AiProvider {
                    id: "p_bad".into(),
                    name: "Bad".into(),
                    kind: "openai".into(),
                    base_url: bad_url.into(),
                    models: vec!["m".into()],
                    enabled: true,
                },
                model_name: "m".into(),
                key: Some(bad_key.into()),
                client: crate::net::test_no_redirect_client(),
            };
            let res = rt.block_on(ai::execute_prepared_stream_gated_typed(
                &prepared,
                "sys",
                &msgs,
                CustomStreamOptions {
                    temperature: 0.0,
                    max_tokens: 64,
                    json_object: false,
                    effort: None,
                    timeout: Some(std::time::Duration::from_secs(5)),
                },
                move |_| {
                    gate_hits_c.fetch_add(1, Ordering::SeqCst);
                    Ok(())
                },
                |_| {},
            ));
            let dispatch_err = res.expect_err("malformed request must fail locally before gate");
            assert!(
                matches!(dispatch_err, ai::AttemptDispatchError::LocalPrep(_)),
                "expected LocalPrep for ({bad_url}, {bad_key:?}), got {dispatch_err:?}"
            );
            assert_eq!(
                gate_hits.load(Ordering::SeqCst),
                0,
                "before_attempt must not run when local request build fails"
            );

            // 经生产 classify_stream_dispatch_error + classify_batch_step_outcome 分类验证
            let outcome = classify_stream_dispatch_error(dispatch_err, 0, None);
            assert!(matches!(outcome, SegmentRunOutcome::PausedModelOrKeyUnavailable(_)));
            let eff = classify_batch_step_outcome(&outcome, true);
            assert!(eff.pause_batch, "batch must pause on local endpoint/header prep error");
            assert!(!eff.consume_auto_daily_budget, "0 daily budget burned on local prep error");
            assert_eq!(eff.failed_delta, 0);
        }

        // 2. 真实远程 HTTP 500 经生产 classify_stream_dispatch_error 分类为 RemoteOrParseFailed，
        //    但若预算持久化写库失败，evaluate_auto_daily_budget_update 返回 PauseLocalDbError（不伪造 6、不关闭 auto_summarize）
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = hits.clone();
        let listener = rt.block_on(TcpListener::bind("127.0.0.1:0")).unwrap();
        let addr = listener.local_addr().unwrap();
        rt.spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let _ = sock.read(&mut buf).await;
                hits_srv.fetch_add(1, Ordering::SeqCst);
                let body = r#"{"error":{"message":"upstream 500"}}"#;
                let resp = format!(
                    "HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.shutdown().await;
            }
        });

        let prepared_ok = ai::PreparedExplicitStream {
            provider: crate::settings::AiProvider {
                id: "p_500".into(),
                name: "Mock500".into(),
                kind: "openai".into(),
                base_url: format!("http://{addr}"),
                models: vec!["m".into()],
                enabled: true,
            },
            model_name: "m".into(),
            key: Some("k".into()),
            client: crate::net::test_no_redirect_client(),
        };
        let allowed_count = Arc::new(AtomicUsize::new(0));
        let allowed_c = allowed_count.clone();
        let remote_err = rt
            .block_on(ai::execute_prepared_stream_gated_typed(
                &prepared_ok,
                "sys",
                &msgs,
                CustomStreamOptions {
                    temperature: 0.0,
                    max_tokens: 64,
                    json_object: false,
                    effort: None,
                    timeout: Some(std::time::Duration::from_secs(5)),
                },
                move |_| {
                    allowed_c.fetch_add(1, Ordering::SeqCst);
                    Ok(())
                },
                |_| {},
            ))
            .expect_err("mock server returns 500");
        assert!(matches!(remote_err, ai::AttemptDispatchError::Remote(_)));
        assert_eq!(hits.load(Ordering::SeqCst), 1);

        let remote_outcome =
            classify_stream_dispatch_error(remote_err, allowed_count.load(Ordering::SeqCst), None);
        assert!(matches!(remote_outcome, SegmentRunOutcome::RemoteOrParseFailed(_)));
        let remote_eff = classify_batch_step_outcome(&remote_outcome, true);
        assert!(remote_eff.consume_auto_daily_budget);

        // 预算写库失败时绝不伪造达到 6 次上限，而是暂停批次且保持 auto_summarize 开启
        assert_eq!(
            evaluate_auto_daily_budget_update(Err(AppError::msg("database is locked"))),
            AutoBudgetUpdate::PauseLocalDbError
        );
        assert_eq!(
            evaluate_auto_daily_budget_update(Ok(AUTO_DAILY_FAILURE_BUDGET - 1)),
            AutoBudgetUpdate::Continue
        );
        assert_eq!(
            evaluate_auto_daily_budget_update(Ok(AUTO_DAILY_FAILURE_BUDGET)),
            AutoBudgetUpdate::BudgetExhaustedDisableAuto
        );
    }

    #[test]
    fn plan_day_segments_skips_short_zero_frame_seam_slivers() {
        let db = crate::storage::Db::open_in_memory().unwrap();
        let day_key = "2026-12-16";
        let (day_start, _) = repo::local_day_bounds(day_key).unwrap();
        let base = day_start + 18 * 3_600_000; // 18:00:00
        let now = base + 30 * 60_000; // 18:30:00

        db.with(|c| {
            let app = repo::upsert_app(
                c,
                &repo::UpsertAppParams {
                    exe_key: "code.exe",
                    display_name: "VS Code",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "flow",
                },
            )?;
            // 连续 15 分钟前台会话（18:02 ~ 18:17）
            repo::record_session_slice(
                c,
                &repo::SessionSliceInput {
                    start_ms: base + 2 * 60_000,
                    end_ms: base + 17 * 60_000,
                    app_id: Some(app.id),
                    title_id: None,
                    stage: "flow",
                    project_id: None,
                    rule_id: None,
                    source: "auto",
                    manual_note: None,
                    keystrokes_delta: 200,
                },
            )?;
            // 两段 5 分钟截帧之间留出 35 秒无帧缝隙（18:02:00..18:07:00 与 18:07:35..18:12:35）
            for ts in [base + 2 * 60_000, base + 4 * 60_000, base + 7 * 60_000 + 35_000, base + 10 * 60_000] {
                let rel = format!("screen_record/2026-12-16/f_{ts}.webp");
                repo::insert_frame(
                    c,
                    &repo::InsertFrameParams {
                        ts_ms: ts,
                        session_id: None,
                        app_id: app.id,
                        title_id: None,
                        rel_path: &rel,
                        width: 1920,
                        height: 1080,
                        bytes: 80_000,
                        dhash_hex: "aa",
                        ocr_text: "code",
                        ocr_blocks_json: None,
                        redactions_json: None,
                        kpm: 20,
                        fts_extra: "VS Code",
                    },
                )?;
            }

            plan_day_segments_into(c, day_key, now, 300_000, 20_000, SegmentTable::Main)?;
            let mut stmt = c.prepare(
                "SELECT start_ms, end_ms, frame_count FROM sr_segments WHERE day_key = ?1 ORDER BY start_ms ASC",
            )?;
            let segs: Vec<(i64, i64, i64)> = stmt
                .query_map([day_key], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            for &(s, e, fc) in &segs {
                assert!(
                    !(fc == 0 && (e - s) < 60_000),
                    "must not emit <60s 0-frame seam sliver: span={}ms",
                    e - s
                );
            }
            assert_eq!(segs.len(), 3, "expected 2 frame segments + 1 full trailing session segment, got {:?}", segs);
            Ok(())
        })
        .unwrap();
    }
}
