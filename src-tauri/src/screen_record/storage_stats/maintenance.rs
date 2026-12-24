use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use chrono::{Local, TimeZone};
use rusqlite::{params, Connection, OptionalExtension};
use tauri::{AppHandle, Emitter};

use crate::error::AppResult;
use crate::events;
use crate::paths::AppPaths;
use crate::screen_record::dedupe;
use crate::settings::{ScreenRecordMaintenanceRun, ScreenRecordSettings};
use crate::state::state;
use crate::storage::{fts_delete, now_ms};

use super::*;

// ── 维护策略持久化、预览与执行 ──

pub fn update_maintenance_settings(
    app: &AppHandle,
    policy: MaintenancePolicyInput,
) -> AppResult<MaintenanceSettingsView> {
    let saved = crate::commands::system::update_settings_with(app, |next| {
        next.screen_record.compress_after_days = policy.compress_after_days.min(3650);
        next.screen_record.compress_target_kb = policy.compress_target_kb.clamp(40, 1000);
        next.screen_record.expire_after_days = policy.expire_after_days.min(3650);
        next.screen_record.keep_starred = policy.keep_starred;
        next.screen_record.auto_maintenance = policy.auto_maintenance;
    })?;
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("storage"));
    Ok(MaintenanceSettingsView {
        compress_after_days: saved.screen_record.compress_after_days,
        compress_target_kb: saved.screen_record.compress_target_kb,
        expire_after_days: saved.screen_record.expire_after_days,
        keep_starred: saved.screen_record.keep_starred,
        auto_maintenance: saved.screen_record.auto_maintenance,
        last_run: saved.screen_record.last_maintenance,
    })
}

pub fn preview_maintenance(
    app: &AppHandle,
    policy: MaintenancePolicyInput,
) -> AppResult<MaintenancePreview> {
    let now = now_ms();
    state(app)
        .db
        .with(|c| preview_maintenance_from_db(c, &policy, now))
}

pub(super) fn preview_maintenance_from_db(
    conn: &Connection,
    policy: &MaintenancePolicyInput,
    now: i64,
) -> AppResult<MaintenancePreview> {
    let expire_cutoff = if policy.expire_after_days > 0 {
        Some(now - i64::from(policy.expire_after_days) * 86_400_000)
    } else {
        None
    };
    let compress_cutoff = if policy.compress_after_days > 0 {
        Some(now - i64::from(policy.compress_after_days) * 86_400_000)
    } else {
        None
    };

    let mut expire_count = 0i64;
    let mut expire_bytes = 0i64;
    let mut expire_starred_kept = 0i64;
    let mut compress_count = 0i64;
    let mut compress_bytes = 0i64;

    let Some(max_cutoff) = (match (expire_cutoff, compress_cutoff) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    }) else {
        return Ok(MaintenancePreview {
            compress_count: 0,
            compress_bytes: 0,
            expire_count: 0,
            expire_bytes: 0,
            expire_starred_kept: 0,
        });
    };

    // 走覆盖索引 idx_sr_frames_maint 且仅扫 ts_ms < max_cutoff 的历史区间，避免全表扫 OCR 大字段（P2-01）
    let mut stmt = conn.prepare(
        "SELECT ts_ms, bytes, compressed, starred FROM sr_frames WHERE ts_ms < ?1",
    )?;
    let rows = stmt.query_map([max_cutoff], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, i64>(1)?.max(0),
            r.get::<_, i64>(2)? != 0,
            r.get::<_, i64>(3)? != 0,
        ))
    })?;

    for r in rows {
        let (ts_ms, bytes, compressed, starred) = r?;
        if let Some(ec) = expire_cutoff {
            if ts_ms < ec {
                if policy.keep_starred && starred {
                    expire_starred_kept += 1;
                } else {
                    expire_count += 1;
                    expire_bytes += bytes;
                }
                continue;
            }
        }
        if let Some(cc) = compress_cutoff {
            if ts_ms < cc && !compressed && !(policy.keep_starred && starred) {
                compress_count += 1;
                compress_bytes += bytes;
            }
        }
    }

    Ok(MaintenancePreview {
        compress_count,
        compress_bytes,
        expire_count,
        expire_bytes,
        expire_starred_kept,
    })
}

pub(super) enum FrameOpOutcome {
    Done { bytes_freed: u64 },
    Skipped,
    Partial { failed_unlink: bool },
    Failed,
}

/// 崩溃安全删除单帧：单事务复核 `keep_starred` → 删 FTS → 删 `sr_frames` → 登记 `sr:pending_unlink:` → 提交 → 删文件并清理队列（B6 / P1-05）。
pub(super) fn expire_frame_in_db(
    db: &crate::storage::Db,
    paths: &AppPaths,
    cfg: &ScreenRecordSettings,
    id: i64,
    keep_starred: bool,
) -> FrameOpOutcome {
    let keep_starred_flag: i64 = if keep_starred { 1 } else { 0 };
    let tx_res: AppResult<Option<(Option<String>, PathBuf, u64)>> = db.with(|c| {
        let tx = c.unchecked_transaction()?;
        let row: Option<(String, i64)> = tx
            .query_row(
                "SELECT rel_path, COALESCE(starred, 0) FROM sr_frames WHERE id = ?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((cur_rel, starred)) = row else {
            return Ok(None);
        };
        if keep_starred && starred != 0 {
            return Ok(None);
        }
        fts_delete(&tx, "sr_frames_fts", id)?;
        let changed = tx.execute(
            "DELETE FROM sr_frames WHERE id = ?1 AND (?2 = 0 OR COALESCE(starred, 0) = 0)",
            params![id, keep_starred_flag],
        )?;
        if changed == 0 {
            return Ok(None);
        }
        let abs = resolve_frame_abs_path(paths, cfg, &cur_rel);
        // 无论当前盘符/目录是否暂时离线，一律在事务内登记待删路径；可立即删且不存在时当场清理队列，暂时不可访问时保留至恢复后回收（Important 3）
        let actual_sz = file_size(&abs);
        let pending_key = enqueue_pending_unlink_tx(&tx, &abs)?;
        tx.commit()?;
        crate::screen_record::invalidate_frame_bytes_cache();
        Ok(Some((Some(pending_key), abs, actual_sz)))
    });

    match tx_res {
        Ok(Some((Some(key), abs, actual_sz))) => {
            crate::screen_record::thumbs::remove_thumbs_for_frame(paths, id);
            match try_unlink_and_clear_key(db, &key, &abs) {
                Ok(true) => FrameOpOutcome::Done {
                    bytes_freed: actual_sz,
                },
                Ok(false) => FrameOpOutcome::Done { bytes_freed: 0 },
                Err(_) => FrameOpOutcome::Partial {
                    failed_unlink: true,
                },
            }
        }
        Ok(Some((None, _, _))) => {
            crate::screen_record::thumbs::remove_thumbs_for_frame(paths, id);
            FrameOpOutcome::Done { bytes_freed: 0 }
        }
        Ok(None) => FrameOpOutcome::Skipped,
        Err(_) => FrameOpOutcome::Failed,
    }
}

/// 崩溃安全压缩单帧：无论 `.webp` 还是 `.jpg` 均写入全新唯一文件名 → 单事务复核 `rel_path` / `keep_starred` 并更新 DB + 登记旧图待删 → 提交 → 删旧图（B6 / I6）。
pub(super) fn compress_frame_in_db(
    db: &crate::storage::Db,
    paths: &AppPaths,
    cfg: &ScreenRecordSettings,
    id: i64,
    expected_rel: &str,
    target_kb: u32,
    keep_starred: bool,
) -> FrameOpOutcome {
    let keep_starred_flag: i64 = if keep_starred { 1 } else { 0 };
    let abs = resolve_frame_abs_path(paths, cfg, expected_rel);
    if !abs.exists() {
        return FrameOpOutcome::Failed;
    }
    // 严格以磁盘真实文件大小为准，绝不与 DB 旧字节数取 max 虚报释放体积（I6）
    let actual_old_bytes = file_size(&abs) as i64;
    let Ok(dyn_img) = image::open(&abs) else {
        return FrameOpOutcome::Failed;
    };
    let rgba = dyn_img.to_rgba8();
    let Ok(encoded) = dedupe::encode_webp_target_kb(&rgba, target_kb, Some(dedupe::COMPACT_MAX_WIDTH)) else {
        return FrameOpOutcome::Failed;
    };
    let new_bytes = encoded.len() as i64;

    if new_bytes < actual_old_bytes {
        let new_file_name = format!("c-{}.webp", uuid::Uuid::new_v4().simple());
        let new_abs = abs.with_file_name(&new_file_name);
        let new_rel = Path::new(expected_rel)
            .with_file_name(&new_file_name)
            .to_string_lossy()
            .replace('\\', "/");

        let write_ok = std::fs::File::create(&new_abs)
            .and_then(|mut f| {
                use std::io::Write;
                f.write_all(&encoded)?;
                f.sync_all()
            })
            .is_ok();
        if !write_ok {
            let _ = std::fs::remove_file(&new_abs);
            return FrameOpOutcome::Failed;
        }

        let tx_res: AppResult<Option<(String, i64)>> = db.with(|c| {
            let tx = c.unchecked_transaction()?;
            let changed = tx.execute(
                "UPDATE sr_frames
                 SET rel_path = ?1, bytes = ?2, compressed = 1, file_rev = COALESCE(file_rev, 1) + 1
                 WHERE id = ?3
                   AND rel_path = ?4
                   AND COALESCE(compressed, 0) = 0
                   AND COALESCE(ocr_status, 'legacy') NOT IN ('pending', 'failed')
                   AND (?5 = 0 OR COALESCE(starred, 0) = 0)",
                params![new_rel, new_bytes, id, expected_rel, keep_starred_flag],
            )?;
            if changed == 0 {
                return Ok(None);
            }
            let new_rev: i64 = tx
                .query_row(
                    "SELECT COALESCE(file_rev, 1) FROM sr_frames WHERE id = ?1",
                    [id],
                    |r| r.get(0),
                )
                .unwrap_or(2);
            let key = enqueue_pending_unlink_tx(&tx, &abs)?;
            tx.commit()?;
            crate::screen_record::invalidate_frame_bytes_cache();
            Ok(Some((key, new_rev)))
        });

        match tx_res {
            Ok(Some((key, new_rev))) => {
                crate::screen_record::thumbs::write_thumb_from_rgba(paths, id, new_rev, &rgba);
                match try_unlink_and_clear_key(db, &key, &abs) {
                    Ok(true) => FrameOpOutcome::Done {
                        bytes_freed: (actual_old_bytes - new_bytes).max(0) as u64,
                    },
                    Ok(false) => FrameOpOutcome::Done { bytes_freed: 0 },
                    Err(_) => FrameOpOutcome::Partial {
                        failed_unlink: true,
                    },
                }
            }
            Ok(None) => {
                // 并发收藏/迁移/已被删：删除未被引用的新文件，旧文件完好无损
                let _ = std::fs::remove_file(&new_abs);
                FrameOpOutcome::Skipped
            }
            Err(_) => {
                let _ = std::fs::remove_file(&new_abs);
                FrameOpOutcome::Failed
            }
        }
    } else {
        // 原图已小于目标体积：仅标记为已压缩（复核收藏状态），并修正真实磁盘字节数
        let db_res = db.with(|c| {
            let changed = c.execute(
                "UPDATE sr_frames SET compressed = 1, bytes = ?1
                 WHERE id = ?2
                   AND rel_path = ?3
                   AND COALESCE(ocr_status, 'legacy') NOT IN ('pending', 'failed')
                   AND (?4 = 0 OR COALESCE(starred, 0) = 0)",
                params![actual_old_bytes.max(0), id, expected_rel, keep_starred_flag],
            )?;
            if changed > 0 {
                crate::screen_record::invalidate_frame_bytes_cache();
            }
            Ok(changed > 0)
        });
        match db_res {
            Ok(true) => FrameOpOutcome::Done { bytes_freed: 0 },
            Ok(false) => FrameOpOutcome::Skipped,
            Err(_) => FrameOpOutcome::Failed,
        }
    }
}

/// 崩溃安全迁移单帧到新目录：物理等价路径跳过、目标碰撞自动生成唯一文件名、单事务 `UPDATE (changed > 0)` + 登记旧图待删 → 提交 → 删旧图（B6 / I5）。
pub(super) fn migrate_frame_in_db(
    db: &crate::storage::Db,
    paths: &AppPaths,
    old_cfg: &ScreenRecordSettings,
    next_cfg: &ScreenRecordSettings,
    id: i64,
    old_rel: &str,
    ts_ms: i64,
) -> FrameOpOutcome {
    let src_abs = resolve_frame_abs_path(paths, old_cfg, old_rel);
    if !src_abs.exists() {
        return FrameOpOutcome::Skipped;
    }
    let dt = Local
        .timestamp_millis_opt(ts_ms)
        .single()
        .unwrap_or_else(Local::now);
    let day_dir = dt.format("%Y-%m-%d").to_string();
    let base_file_name = src_abs
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| format!("{id}.jpg"));
    let (mut new_stored, mut dst_abs) =
        make_new_frame_path(paths, next_cfg, &day_dir, &base_file_name);

    if same_physical_path(&src_abs, &dst_abs) {
        return FrameOpOutcome::Skipped;
    }
    if let Some(parent) = dst_abs.parent() {
        if std::fs::create_dir_all(parent).is_err() {
            return FrameOpOutcome::Failed;
        }
    }
    // 若目标目录已存在同名不同文件，绝不覆盖或失败时误删既有目标文件，改为生成唯一文件名（I5）
    if dst_abs.exists() {
        let unique_name = format!("m-{}-{base_file_name}", uuid::Uuid::new_v4().simple());
        let pair = make_new_frame_path(paths, next_cfg, &day_dir, &unique_name);
        new_stored = pair.0;
        dst_abs = pair.1;
    }

    let src_len = file_size(&src_abs);
    let copied = std::fs::copy(&src_abs, &dst_abs)
        .and_then(|n| {
            if n != src_len {
                return Ok(false);
            }
            let f = std::fs::OpenOptions::new().write(true).open(&dst_abs)?;
            f.sync_all()?;
            Ok(true)
        })
        .unwrap_or(false);
    if !copied {
        let _ = std::fs::remove_file(&dst_abs);
        return FrameOpOutcome::Failed;
    }

    let tx_res: AppResult<Option<(String, i64)>> = db.with(|c| {
        let tx = c.unchecked_transaction()?;
        let changed = tx.execute(
            "UPDATE sr_frames SET rel_path = ?1, file_rev = COALESCE(file_rev, 1) + 1 WHERE id = ?2 AND rel_path = ?3",
            params![new_stored, id, old_rel],
        )?;
        if changed == 0 {
            return Ok(None);
        }
        let new_rev: i64 = tx
            .query_row(
                "SELECT COALESCE(file_rev, 1) FROM sr_frames WHERE id = ?1",
                [id],
                |r| r.get(0),
            )
            .unwrap_or(2);
        let key = enqueue_pending_unlink_tx(&tx, &src_abs)?;
        tx.commit()?;
        Ok(Some((key, new_rev)))
    });

    match tx_res {
        Ok(Some((key, new_rev))) => {
            if new_rev > 1 {
                crate::screen_record::thumbs::rename_thumb_rev(paths, id, new_rev - 1, new_rev);
            }
            match try_unlink_and_clear_key(db, &key, &src_abs) {
                Ok(_) => FrameOpOutcome::Done { bytes_freed: 0 },
                Err(_) => FrameOpOutcome::Partial {
                    failed_unlink: true,
                },
            }
        }
        Ok(None) => {
            // 迁移期间原记录已被删除或路径已变更：清理刚复制的未引用副本，不触碰源文件
            let _ = std::fs::remove_file(&dst_abs);
            FrameOpOutcome::Skipped
        }
        Err(_) => {
            let _ = std::fs::remove_file(&dst_abs);
            FrameOpOutcome::Failed
        }
    }
}

/// 枚举所有仍被屏幕时间、剪贴板、键鼠统计引用的图标文件名（小写）。任何 SQL 异常向上传播，绝不静默误删引用图标（I4）。
pub(super) fn collect_referenced_icon_names(conn: &Connection) -> AppResult<HashSet<String>> {
    let mut set = HashSet::new();
    for sql in [
        "SELECT icon_rel_path FROM sr_apps WHERE icon_rel_path IS NOT NULL",
        "SELECT source_icon FROM clipboard_items WHERE source_icon IS NOT NULL",
        "SELECT app_icon FROM input_hourly_stats WHERE app_icon IS NOT NULL",
    ] {
        let mut stmt = conn.prepare(sql)?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        for rel in rows {
            let rel = rel?;
            if let Some(name) = Path::new(&rel).file_name().and_then(|n| n.to_str()) {
                set.insert(name.to_ascii_lowercase());
            }
        }
    }
    Ok(set)
}

pub fn run_maintenance(
    app: &AppHandle,
    policy: MaintenancePolicyInput,
) -> AppResult<ScreenRecordMaintenanceRun> {
    let _maint_guard = MAINT_LOCK.lock();
    run_maintenance_locked(app, policy, None, false)
}

/// 生产维护分批扫描 SQL（覆盖索引 `idx_sr_frames_ts_maint_cover`，严格在 `LIMIT` 前做 `(ts_ms, id)` 联合键集分页，
/// 同毫秒超过单批上限也不会漏行或重复，同时与 `EXPLAIN QUERY PLAN` 测试共用同一常量，Item 4）。
pub(crate) const MAINT_SCAN_BATCH_SQL: &str =
    "SELECT id, ts_ms, compressed, starred
     FROM sr_frames
     WHERE ts_ms < ?1 AND (ts_ms, id) > (?2, ?3)
     ORDER BY ts_ms ASC, id ASC
     LIMIT ?4";

/// 分批走覆盖索引 `idx_sr_frames_ts_maint_cover` 筛选待过期/待压缩帧，每次持 DB 锁最多扫 500 行，
/// 避免长维护在单次互斥锁内扫描整表阻塞 1 秒计时主线程（P1-01 / P2-01 / Item 4 / Item 8）。
pub(crate) fn select_maintenance_candidates_batched_cancellable(
    db: &crate::storage::Db,
    expire_cutoff: Option<i64>,
    compress_cutoff: Option<i64>,
    keep_starred: bool,
    cancel: Option<&AtomicBool>,
) -> AppResult<(Vec<i64>, Vec<(i64, String)>, bool)> {
    let Some(cutoff) = (match (expire_cutoff, compress_cutoff) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    }) else {
        return Ok((Vec::new(), Vec::new(), false));
    };

    const BATCH_LIMIT: i64 = 500;
    let mut to_expire: Vec<i64> = Vec::new();
    let mut compress_ids: Vec<i64> = Vec::new();
    let mut cursor_ts: i64 = i64::MIN;
    let mut cursor_id: i64 = i64::MIN;

    loop {
        if cancel.is_some_and(|c| c.load(Ordering::SeqCst)) {
            return Ok((to_expire, Vec::new(), true));
        }
        let batch: Vec<(i64, i64, bool, bool)> = db.with(|c| {
            let mut stmt = c.prepare(MAINT_SCAN_BATCH_SQL)?;
            let rows = stmt.query_map(params![cutoff, cursor_ts, cursor_id, BATCH_LIMIT], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)? != 0,
                    r.get::<_, i64>(3)? != 0,
                ))
            })?;
            let mut out = Vec::new();
            for r in rows {
                out.push(r?);
            }
            Ok(out)
        })?;

        let fetched_total = batch.len();
        if fetched_total == 0 {
            break;
        }
        if let Some(&(last_id, last_ts, _, _)) = batch.last() {
            cursor_ts = last_ts;
            cursor_id = last_id;
        }
        for (id, ts_ms, compressed, starred) in batch {
            if let Some(ec) = expire_cutoff {
                if ts_ms < ec {
                    if !(keep_starred && starred) {
                        to_expire.push(id);
                    }
                    continue;
                }
            }
            if let Some(cc) = compress_cutoff {
                if ts_ms < cc && !compressed && !(keep_starred && starred) {
                    compress_ids.push(id);
                }
            }
        }
        if (fetched_total as i64) < BATCH_LIMIT {
            break;
        }
    }

    // 仅对真正需要压缩的 ID 分批按主键查 rel_path（每批 100 条，毫秒级持锁，支持退出中断）
    let mut to_compress: Vec<(i64, String)> = Vec::with_capacity(compress_ids.len());
    for chunk in compress_ids.chunks(100) {
        if cancel.is_some_and(|c| c.load(Ordering::SeqCst)) {
            return Ok((to_expire, to_compress, true));
        }
        let fetched: Vec<(i64, String)> = db.with(|c| {
            let mut stmt = c.prepare(
                "SELECT rel_path
                 FROM sr_frames
                 WHERE id = ?1
                   AND COALESCE(ocr_status, 'legacy') NOT IN ('pending', 'failed')",
            )?;
            let mut out = Vec::with_capacity(chunk.len());
            for &id in chunk {
                if let Some(rel) = stmt
                    .query_row([id], |r| r.get::<_, String>(0))
                    .optional()?
                {
                    out.push((id, rel));
                }
            }
            Ok(out)
        })?;
        to_compress.extend(fetched);
    }

    Ok((to_expire, to_compress, false))
}

#[cfg(test)]
pub(crate) fn select_maintenance_candidates_batched(
    db: &crate::storage::Db,
    expire_cutoff: Option<i64>,
    compress_cutoff: Option<i64>,
    keep_starred: bool,
) -> AppResult<(Vec<i64>, Vec<(i64, String)>)> {
    let (e, c, _) = select_maintenance_candidates_batched_cancellable(
        db,
        expire_cutoff,
        compress_cutoff,
        keep_starred,
        None,
    )?;
    Ok((e, c))
}

fn run_maintenance_locked(
    app: &AppHandle,
    policy: MaintenancePolicyInput,
    cancel: Option<&AtomicBool>,
    skip_initial_flush: bool,
) -> AppResult<ScreenRecordMaintenanceRun> {
    let st = state(app);
    // 先冲刷历史崩溃/占用残留的待删文件队列（可中断，R7 / B6）
    let mut interrupted = if skip_initial_flush {
        cancel.is_some_and(|c| c.load(Ordering::SeqCst))
    } else {
        let (_, _, was_interrupted) = flush_pending_unlinks_cancellable(&st.db, cancel);
        was_interrupted
    };

    let cfg_now = st.settings().screen_record;
    let target_kb = policy.compress_target_kb.clamp(40, 1000);
    let now = now_ms();

    let expire_cutoff = if policy.expire_after_days > 0 {
        Some(now - i64::from(policy.expire_after_days) * 86_400_000)
    } else {
        None
    };
    let compress_cutoff = if policy.compress_after_days > 0 {
        Some(now - i64::from(policy.compress_after_days) * 86_400_000)
    } else {
        None
    };

    let (to_expire, to_compress) = if interrupted {
        (Vec::new(), Vec::new())
    } else {
        let (e, c, scan_interrupted) = select_maintenance_candidates_batched_cancellable(
            &st.db,
            expire_cutoff,
            compress_cutoff,
            policy.keep_starred,
            cancel,
        )?;
        interrupted = scan_interrupted;
        (e, c)
    };

    let mut deleted_count = 0usize;
    let mut compressed_count = 0usize;
    let mut bytes_freed = 0u64;
    let mut failed_count = 0usize;

    // 1. 删除过期帧（崩溃安全：单事务删库 + 登记待删 → 提交后删文件；单帧边界响应退出信号，Item 8）
    if !interrupted {
        for id in to_expire {
            if cancel.is_some_and(|c| c.load(Ordering::SeqCst)) {
                interrupted = true;
                break;
            }
            match expire_frame_in_db(&st.db, &st.paths, &cfg_now, id, policy.keep_starred) {
                FrameOpOutcome::Done { bytes_freed: freed } => {
                    deleted_count += 1;
                    bytes_freed = bytes_freed.saturating_add(freed);
                }
                FrameOpOutcome::Partial { failed_unlink } => {
                    deleted_count += 1;
                    if failed_unlink {
                        failed_count += 1;
                    }
                }
                FrameOpOutcome::Skipped => {}
                FrameOpOutcome::Failed => failed_count += 1,
            }
        }
    }

    // 2. 压缩历史原图（崩溃安全：写入新唯一文件名 → 单事务更新 DB + 登记旧图待删 → 提交后删旧图；单帧边界响应退出信号，Item 8）
    if !interrupted {
        for (id, rel) in to_compress {
            if cancel.is_some_and(|c| c.load(Ordering::SeqCst)) {
                interrupted = true;
                break;
            }
            match compress_frame_in_db(
                &st.db,
                &st.paths,
                &cfg_now,
                id,
                &rel,
                target_kb,
                policy.keep_starred,
            ) {
                FrameOpOutcome::Done { bytes_freed: freed } => {
                    compressed_count += 1;
                    bytes_freed = bytes_freed.saturating_add(freed);
                }
                FrameOpOutcome::Partial { failed_unlink } => {
                    compressed_count += 1;
                    if failed_unlink {
                        failed_count += 1;
                    }
                }
                FrameOpOutcome::Skipped => {}
                FrameOpOutcome::Failed => failed_count += 1,
            }
        }
    }

    let summary = ScreenRecordMaintenanceRun {
        finished_at_ms: now_ms(),
        compressed_count,
        deleted_count,
        bytes_freed,
        failed_count,
        compress_target_kb: target_kb,
    };

    // 若因应用退出在半途中断（或写记录前最后复核已取消），则不写入 last_maintenance 完工时间戳，确保下次启动继续完成剩余维护（R7 / Item 8）
    if !interrupted && !cancel.is_some_and(|c| c.load(Ordering::SeqCst)) {
        // 通过共享 SETTINGS_LOCK 仅更新 last_maintenance，绝不回填过期的策略字段覆盖并发修改（P2-02）
        if let Err(err) = crate::commands::system::update_settings_with(app, |next| {
            next.screen_record.last_maintenance = Some(summary.clone());
        }) {
            tracing::warn!("保存维护执行记录失败：{err}");
        }
    }
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("storage"));

    Ok(summary)
}

/// 后台每日自动维护检查：通过可中断 `acquire_maint_lock_cancellable` 拿锁并先可中断冲刷待删队列，再按最新策略执行每日维护（R7 / Important 4）。
pub fn maybe_run_auto_maintenance(app: &AppHandle) {
    let rt = auto_maint_rt();
    let Some(_maint_guard) = acquire_maint_lock_cancellable(&MAINT_LOCK, &rt.stop) else {
        return;
    };
    let (_, _, flush_interrupted) =
        flush_pending_unlinks_cancellable(&state(app).db, Some(&rt.stop));
    if flush_interrupted || rt.stop.load(Ordering::SeqCst) {
        return;
    }
    let cfg = state(app).settings().screen_record;
    if !cfg.auto_maintenance || (cfg.compress_after_days == 0 && cfg.expire_after_days == 0) {
        return;
    }
    let last_at = cfg
        .last_maintenance
        .as_ref()
        .map(|r| r.finished_at_ms)
        .unwrap_or(0);
    if now_ms() - last_at < 20 * 3_600_000 {
        return;
    }
    let policy = MaintenancePolicyInput {
        compress_after_days: cfg.compress_after_days,
        compress_target_kb: cfg.compress_target_kb,
        expire_after_days: cfg.expire_after_days,
        keep_starred: cfg.keep_starred,
        auto_maintenance: cfg.auto_maintenance,
    };
    if let Err(err) = run_maintenance_locked(app, policy, Some(&rt.stop), true) {
        tracing::warn!("屏幕时间后台自动维护执行失败：{err}");
    }
}
