use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};

use parking_lot::Mutex;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use crate::error::{AppError, AppResult};
use crate::events;
use crate::paths::AppPaths;
use crate::screen_record::dedupe;
use crate::settings::ScreenRecordSettings;
use crate::state::state;

use super::*;

/// 历史原图一键转省空间（有损 WebP）门槛：单张超过 220 KB 且未标记为已压缩的帧纳入瘦身范围。
pub const LEGACY_RECOMPRESS_MIN_BYTES: i64 = 220_000;
const LEGACY_RECOMPRESS_EST_TARGET_BYTES: i64 = 110_000;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyRecompressPreview {
    pub eligible_count: i64,
    pub eligible_bytes: i64,
    pub estimated_saved_bytes: i64,
    pub starred_skipped: i64,
    pub pending_ocr_skipped: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyRecompressStatus {
    pub running: bool,
    pub total: usize,
    pub processed: usize,
    pub converted: usize,
    pub skipped: usize,
    pub failed: usize,
    pub bytes_freed: u64,
    pub finished: bool,
}

struct LegacyRecompressState {
    status: LegacyRecompressStatus,
    stopping: bool,
    cancel: Arc<AtomicBool>,
    worker: Option<std::thread::JoinHandle<()>>,
}

impl Default for LegacyRecompressState {
    fn default() -> Self {
        Self {
            status: LegacyRecompressStatus::default(),
            stopping: false,
            cancel: Arc::new(AtomicBool::new(false)),
            worker: None,
        }
    }
}

static LEGACY_RECOMPRESS_RT: OnceLock<Mutex<LegacyRecompressState>> = OnceLock::new();

fn legacy_recompress_rt() -> &'static Mutex<LegacyRecompressState> {
    LEGACY_RECOMPRESS_RT.get_or_init(|| Mutex::new(LegacyRecompressState::default()))
}

pub(super) fn signal_stop_legacy_recompress() {
    let mut g = legacy_recompress_rt().lock();
    g.stopping = true;
    g.cancel.store(true, Ordering::SeqCst);
}

pub(super) fn join_legacy_recompress_worker() {
    let handle = {
        let mut g = legacy_recompress_rt().lock();
        g.stopping = true;
        g.cancel.store(true, Ordering::SeqCst);
        g.worker.take()
    };
    if let Some(h) = handle {
        let _ = h.join();
    }
    let mut g = legacy_recompress_rt().lock();
    g.status.running = false;
    g.stopping = false;
}

pub fn preview_legacy_recompress(
    app: &AppHandle,
    keep_starred: bool,
) -> AppResult<LegacyRecompressPreview> {
    state(app)
        .db
        .with(|c| preview_legacy_recompress_from_db(c, keep_starred))
}

pub(super) fn preview_legacy_recompress_from_db(
    conn: &Connection,
    keep_starred: bool,
) -> AppResult<LegacyRecompressPreview> {
    let mut stmt = conn.prepare(
        "SELECT bytes, COALESCE(starred, 0), COALESCE(ocr_status, 'legacy')
         FROM sr_frames
         WHERE COALESCE(compressed, 0) = 0
           AND bytes > ?1",
    )?;
    let rows = stmt.query_map([LEGACY_RECOMPRESS_MIN_BYTES], |r| {
        Ok((
            r.get::<_, i64>(0)?.max(0),
            r.get::<_, i64>(1)? != 0,
            r.get::<_, String>(2)?,
        ))
    })?;
    let mut pv = LegacyRecompressPreview::default();
    for r in rows {
        let (bytes, starred, ocr_status) = r?;
        if matches!(ocr_status.as_str(), "pending" | "failed") {
            pv.pending_ocr_skipped += 1;
            continue;
        }
        if keep_starred && starred {
            pv.starred_skipped += 1;
            continue;
        }
        pv.eligible_count += 1;
        pv.eligible_bytes += bytes;
        let est_save = (bytes - LEGACY_RECOMPRESS_EST_TARGET_BYTES).max(0);
        pv.estimated_saved_bytes += est_save;
    }
    Ok(pv)
}

pub fn legacy_recompress_status() -> LegacyRecompressStatus {
    legacy_recompress_rt().lock().status.clone()
}

pub fn cancel_legacy_recompress() -> LegacyRecompressStatus {
    let g = legacy_recompress_rt().lock();
    g.cancel.store(true, Ordering::SeqCst);
    g.status.clone()
}

/// 单帧顺序转为省空间有损 WebP（1920px / q78），并借同一次解码顺手刷新 420px 缩略图；
/// 每处理完一帧立刻释放像素缓冲，峰值内存恒定 < 40 MB。
pub(super) fn recompress_legacy_frame_in_db(
    db: &crate::storage::Db,
    paths: &AppPaths,
    cfg: &ScreenRecordSettings,
    id: i64,
    expected_rel: &str,
    keep_starred: bool,
) -> FrameOpOutcome {
    let keep_starred_flag: i64 = if keep_starred { 1 } else { 0 };
    let abs = resolve_frame_abs_path(paths, cfg, expected_rel);
    if !abs.is_file() {
        return FrameOpOutcome::Failed;
    }
    let actual_old_bytes = file_size(&abs) as i64;
    let Ok(dyn_img) = image::open(&abs) else {
        return FrameOpOutcome::Failed;
    };
    let rgba = dyn_img.to_rgba8();
    let Ok(encoded) = dedupe::encode_webp_lossy(
        &rgba,
        dedupe::COMPACT_WEBP_QUALITY,
        Some(dedupe::COMPACT_MAX_WIDTH),
    ) else {
        return FrameOpOutcome::Failed;
    };
    let new_bytes = encoded.len() as i64;

    if new_bytes < actual_old_bytes {
        let new_file_name = format!("w-{}.webp", uuid::Uuid::new_v4().simple());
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
                let _ = std::fs::remove_file(&new_abs);
                FrameOpOutcome::Skipped
            }
            Err(_) => {
                let _ = std::fs::remove_file(&new_abs);
                FrameOpOutcome::Failed
            }
        }
    } else {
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

pub fn start_legacy_recompress(
    app: &AppHandle,
    keep_starred: bool,
) -> AppResult<LegacyRecompressStatus> {
    let keep_starred_flag: i64 = if keep_starred { 1 } else { 0 };
    let candidates: Vec<(i64, String)> = state(app).db.with(|c| {
        let mut stmt = c.prepare(
            "SELECT id, rel_path
             FROM sr_frames
             WHERE COALESCE(compressed, 0) = 0
               AND bytes > ?1
               AND COALESCE(ocr_status, 'legacy') NOT IN ('pending', 'failed')
               AND (?2 = 0 OR COALESCE(starred, 0) = 0)
             ORDER BY ts_ms DESC",
        )?;
        let rows = stmt.query_map(params![LEGACY_RECOMPRESS_MIN_BYTES, keep_starred_flag], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    })?;

    let total = candidates.len();
    if total == 0 {
        return Ok(LegacyRecompressStatus {
            running: false,
            total: 0,
            processed: 0,
            converted: 0,
            skipped: 0,
            failed: 0,
            bytes_freed: 0,
            finished: true,
        });
    }

    let mut g = legacy_recompress_rt().lock();
    if g.stopping {
        return Err(AppError::msg("应用正在退出，无法启动历史原图瘦身"));
    }
    if g.status.running {
        return Ok(g.status.clone());
    }
    if let Some(prev) = g.worker.take() {
        let _ = prev.join();
    }

    let cancel_flag = Arc::new(AtomicBool::new(false));
    g.cancel = Arc::clone(&cancel_flag);
    g.status = LegacyRecompressStatus {
        running: true,
        total,
        processed: 0,
        converted: 0,
        skipped: 0,
        failed: 0,
        bytes_freed: 0,
        finished: false,
    };
    let initial = g.status.clone();
    let initial_bg = initial.clone();
    let app_bg = app.clone();

    let handle = std::thread::Builder::new()
        .name("sr-legacy-recompress".into())
        .spawn(move || {
            let _ = app_bg.emit(events::SCREEN_RECORD_RECOMPRESS_PROGRESS, &initial_bg);
            let st = state(&app_bg);
            let cfg = st.screen_record_settings();

            for (idx, (fid, rel)) in candidates.into_iter().enumerate() {
                if cancel_flag.load(Ordering::SeqCst) {
                    break;
                }
                let Some(_maint) = lock_maintenance_cancellable(&cancel_flag) else {
                    break;
                };
                let outcome =
                    recompress_legacy_frame_in_db(&st.db, &st.paths, &cfg, fid, &rel, keep_starred);
                drop(_maint);

                let snap = {
                    let mut rt = legacy_recompress_rt().lock();
                    rt.status.processed = idx + 1;
                    match outcome {
                        FrameOpOutcome::Done { bytes_freed } => {
                            rt.status.converted += 1;
                            rt.status.bytes_freed = rt.status.bytes_freed.saturating_add(bytes_freed);
                        }
                        FrameOpOutcome::Partial { .. } => {
                            rt.status.converted += 1;
                        }
                        FrameOpOutcome::Skipped => {
                            rt.status.skipped += 1;
                        }
                        FrameOpOutcome::Failed => {
                            rt.status.failed += 1;
                        }
                    }
                    rt.status.clone()
                };
                if snap.processed % 2 == 0 || snap.processed == snap.total {
                    let _ = app_bg.emit(events::SCREEN_RECORD_RECOMPRESS_PROGRESS, &snap);
                }
            }

            let final_snap = {
                let mut rt = legacy_recompress_rt().lock();
                rt.status.running = false;
                rt.status.finished = true;
                rt.status.clone()
            };
            let _ = app_bg.emit(events::SCREEN_RECORD_RECOMPRESS_PROGRESS, &final_snap);
            let _ = app_bg.emit(events::SCREEN_RECORD_CHANGED, Some("storage"));
        })
        .map_err(|e| {
            g.status.running = false;
            AppError::msg(format!("启动历史原图瘦身线程失败：{e}"))
        })?;

    g.worker = Some(handle);
    Ok(initial)
}
