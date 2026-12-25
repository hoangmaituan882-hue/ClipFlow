//! 本地延迟 OCR 补识队列控制、空闲自动补识与持久化恢复。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter};

use crate::error::{AppError, AppResult};
use crate::events;
use crate::ocr;
use crate::state::state;
use crate::storage::screen_record::{self as repo, SrFrameItem};

use super::*;

pub(super) fn run_manual_local_ocr_redaction(
    app: &AppHandle,
    frame_id: i64,
    engine_override: Option<&str>,
) -> AppResult<SrFrameItem> {
    // RAII LIFO 守卫：先释放串行锁与 manual_waiters，最后在延迟模式下释放空闲 OCR 引擎（覆盖 Ok 与 ? Err 退出路径）
    let _release = DeferredEngineReleaseGuard::new(app.clone());
    let _waiter = ManualOcrWaiterGuard::enter();
    let _serial = local_ocr_rt().serial_worker.lock();
    let cancel = AtomicBool::new(false);
    let outcome = process_frame_local_atomic(
        app,
        frame_id,
        &cancel,
        engine_override,
        LocalOcrPrecondition {
            expected_file_rev: None,
            allow_done_or_legacy: true,
            include_failed: true,
        },
    )?;
    match outcome {
        LocalFrameProcessOutcome::Done { frame, .. } => Ok(frame),
        LocalFrameProcessOutcome::Failed { msg, .. } => Err(AppError::msg(msg)),
        LocalFrameProcessOutcome::Skipped => Err(AppError::msg("该截帧已变更、被删除或所属应用已隐私排除")),
    }
}

fn build_local_ocr_status_from_counts(
    pending_count: i64,
    failed_count: i64,
) -> LocalOcrBackfillStatus {
    let j = local_ocr_rt().job.lock();
    status_from_job(&j, pending_count, failed_count)
}

fn snapshot_local_ocr_status(app: &AppHandle, day_key: Option<&str>) -> AppResult<LocalOcrBackfillStatus> {
    let ((pending_count, failed_count), persisted_with_rem) = state(app).db.with(|c| {
        let counts = repo::pending_ocr_counts(c, day_key)?;
        let st = load_persisted_backfill_state(c);
        // 用断点自身作用域（p.day_key）核对真实剩余量，避免单日只读查询（day_key = Some(today)）误清全历史暂停断点
        let p_info = match st {
            Some(p) => {
                let (p_pend, p_fail) = if p.day_key.as_deref() == day_key {
                    counts
                } else {
                    repo::pending_ocr_counts(c, p.day_key.as_deref())?
                };
                let p_rem = if p.include_failed {
                    (p_pend + p_fail).max(0) as usize
                } else {
                    p_pend.max(0) as usize
                };
                Some((p, p_rem))
            }
            None => None,
        };
        Ok((counts, p_info))
    })?;
    let mut snap = build_local_ocr_status_from_counts(pending_count, failed_count);
    if !snap.running {
        if let Some((p, p_rem)) = persisted_with_rem {
            if p_rem == 0 {
                let _ = state(app).db.with(|c| {
                    clear_persisted_backfill_state(c);
                    Ok(())
                });
                snap.paused = false;
                snap.batch_total = 0;
                snap.batch_done = 0;
            } else if p.day_key.as_deref() == day_key {
                let bt = p.batch_total.max(p_rem);
                snap.paused = p.state == "paused";
                snap.batch_total = bt;
                snap.batch_done = bt.saturating_sub(p_rem);
                snap.scope = Some(p.scope);
                if snap.day_key.is_none() {
                    snap.day_key = p.day_key;
                }
            }
        }
    }
    Ok(snap)
}

pub fn local_ocr_status(app: &AppHandle, day_key: Option<&str>) -> AppResult<LocalOcrBackfillStatus> {
    snapshot_local_ocr_status(app, day_key)
}

pub fn cancel_local_ocr_backfill(app: &AppHandle) -> AppResult<LocalOcrBackfillStatus> {
    // 先在 job 锁内置取消位再持久化暂停断点，且仅对 persist_resume=true 的全量/单日任务写暂停态，
    // 并在 DB 闭包内复核剩余量 > 0，杜绝 worker 刚好 100% 收尾后又把僵尸 "paused" 写回 kv。
    let (day_key, pause_meta) = {
        let mut j = local_ocr_rt().job.lock();
        j.cancel.store(true, Ordering::SeqCst);
        let dk = j.day_key.clone();
        let meta = if j.running && j.persist_resume {
            j.paused = true;
            Some(PersistedBackfillState {
                state: "paused".into(),
                scope: j.scope.clone().unwrap_or_else(|| "all".into()),
                day_key: j.day_key.clone(),
                include_failed: j.include_failed,
                batch_total: j.batch_total.max(j.total),
            })
        } else {
            None
        };
        (dk, meta)
    };
    let _ = state(app).db.with(|c| {
        if let Some(meta) = pause_meta {
            let (p, f) = repo::pending_ocr_counts(c, meta.day_key.as_deref()).unwrap_or((0, 0));
            let rem = if meta.include_failed { p + f } else { p };
            if rem > 0 {
                let _ = save_persisted_backfill_state(c, &meta);
            } else {
                clear_persisted_backfill_state(c);
            }
        } else if let Some(mut cur) = load_persisted_backfill_state(c) {
            if cur.state == "running" {
                let (p, f) = repo::pending_ocr_counts(c, cur.day_key.as_deref()).unwrap_or((0, 0));
                let rem = if cur.include_failed { p + f } else { p };
                if rem > 0 {
                    cur.state = "paused".into();
                    let _ = save_persisted_backfill_state(c, &cur);
                } else {
                    clear_persisted_backfill_state(c);
                }
            }
        }
        Ok(())
    });
    // 进度事件严格由 worker 线程独占发布，取消命令仅置取消位并返回快照（P1-B）。
    snapshot_local_ocr_status(app, day_key.as_deref())
}

/// 应用重启后自动续跑上次未完成的手动本地 OCR 补识（仅当上次处于 `"running"` 而非用户主动 `"paused"`）。
pub(super) fn maybe_resume_persisted_backfill(app: &AppHandle) {
    if local_ocr_rt().job.lock().stopping || is_local_ocr_backfill_running() {
        return;
    }
    if !state(app).screen_record_settings().enabled {
        return;
    }
    let persisted = state(app)
        .db
        .with(|c| Ok(load_persisted_backfill_state(c)))
        .ok()
        .flatten();
    let Some(st) = persisted else {
        return;
    };
    if st.state != "running" {
        return;
    }
    let (pending, failed) = state(app)
        .db
        .with(|c| repo::pending_ocr_counts(c, st.day_key.as_deref()))
        .unwrap_or((0, 0));
    let rem = if st.include_failed { pending + failed } else { pending };
    if rem <= 0 {
        let _ = state(app).db.with(|c| {
            clear_persisted_backfill_state(c);
            Ok(())
        });
        return;
    }
    tracing::info!(
        pending = rem,
        batch_total = st.batch_total,
        "检测到上次退出前未完成的本地 OCR 补识，正在自动继续"
    );
    let _ = start_local_ocr_backfill(app, &st.scope, st.day_key.as_deref(), st.include_failed, None);
}

/// 键鼠活动判定阈值（毫秒）：空闲自动补识期间一旦系统空闲时长低于此值（说明用户动了鼠标或按了键），立即暂停并释放内存。
const ACTIVE_INPUT_IDLE_THRESHOLD_MS: u64 = 1_500;

#[inline]
pub(crate) fn should_trigger_idle_ocr(idle_ms: u64, threshold_secs: u32) -> bool {
    threshold_secs > 0 && idle_ms >= u64::from(threshold_secs).saturating_mul(1000)
}

#[inline]
pub(crate) fn should_abort_idle_ocr(idle_ms: u64) -> bool {
    idle_ms < ACTIVE_INPUT_IDLE_THRESHOLD_MS
}

pub fn is_local_ocr_backfill_running() -> bool {
    local_ocr_rt().job.lock().running
}

/// 若当前正在跑「空闲自动本地 OCR」，立刻置取消标志让其尽快退出并释放 OCR 引擎内存；
/// 绝不打断用户手动触发的补识任务。
pub fn cancel_auto_idle_backfill_and_release() -> bool {
    let j = local_ocr_rt().job.lock();
    if j.running && j.scope.as_deref() == Some("idle") {
        j.cancel.store(true, Ordering::SeqCst);
        return true;
    }
    false
}

/// 启动空闲自动本地 OCR 与敏感脱敏任务：仅处理 `pending` 帧，键鼠一活动立即中断并释放本地 OCR 进程。
pub fn start_idle_auto_ocr_backfill(app: &AppHandle) -> AppResult<LocalOcrBackfillStatus> {
    start_local_ocr_backfill(app, "idle", None, false, None)
}

/// 启动单并发按需/空闲本地 OCR 补识任务（`scope`: `"day"` | `"all"` | `"search"` | `"idle"`）。
/// 完成后立即释放空闲本地 OCR 子进程（`RapidOCR-json.exe` / `PaddleOCR-json.exe`），不留常驻内存。
pub fn start_local_ocr_backfill(
    app: &AppHandle,
    scope: &str,
    day_key: Option<&str>,
    include_failed: bool,
    limit: Option<usize>,
) -> AppResult<LocalOcrBackfillStatus> {
    let scope_norm = match scope.trim().to_ascii_lowercase().as_str() {
        "search" => "search",
        "all" => "all",
        "idle" => "idle",
        _ => "day",
    };
    let is_auto_idle = scope_norm == "idle";
    let day_filter: Option<String> = if matches!(scope_norm, "all" | "search" | "idle") {
        day_key
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    } else {
        Some(
            day_key
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(repo::today_day_key),
        )
    };
    let (pending_count, failed_count) = state(app)
        .db
        .with(|c| repo::pending_ocr_counts(c, day_filter.as_deref()))?;
    let target_total = if include_failed {
        (pending_count + failed_count).max(0) as usize
    } else {
        pending_count.max(0) as usize
    };
    let max_to_process = limit.map(|l| l.min(target_total)).unwrap_or(target_total);

    if max_to_process == 0 {
        if !is_auto_idle {
            let _ = state(app).db.with(|c| {
                clear_persisted_backfill_state(c);
                Ok(())
            });
        }
        return snapshot_local_ocr_status(app, day_filter.as_deref());
    }

    // 若用户点击手动补识时恰好有空闲自动补识在退场，先触发其取消并短暂让路，避免误报「已有任务正在进行」
    if !is_auto_idle {
        if cancel_auto_idle_backfill_and_release() {
            let wait_started = Instant::now();
            while is_local_ocr_backfill_running()
                && wait_started.elapsed() < Duration::from_millis(1500)
            {
                std::thread::sleep(Duration::from_millis(40));
            }
        }
        if crate::library_ocr::cancel_auto_idle() {
            let _ = crate::library_ocr::wait_until_idle(Duration::from_secs(5));
        }
        if crate::library_ocr::is_running() {
            return Err(AppError::msg("截图库正在执行识字任务，请稍后再试"));
        }
    } else if crate::library_ocr::is_running() {
        return snapshot_local_ocr_status(app, day_filter.as_deref());
    }

    let persist_resume = !is_auto_idle && limit.is_none();
    let prev_persisted = if persist_resume {
        state(app)
            .db
            .with(|c| Ok(load_persisted_backfill_state(c)))
            .ok()
            .flatten()
    } else {
        None
    };
    let (batch_total, batch_base_done) = if persist_resume {
        let bt = match prev_persisted.as_ref() {
            Some(p)
                if p.scope == scope_norm
                    && p.day_key == day_filter
                    && p.include_failed == include_failed
                    && p.batch_total > max_to_process =>
            {
                p.batch_total
            }
            _ => max_to_process,
        };
        let done_base = bt.saturating_sub(max_to_process);
        if !is_local_ocr_backfill_running() {
            let _ = state(app).db.with(|c| {
                save_persisted_backfill_state(
                    c,
                    &PersistedBackfillState {
                        state: "running".into(),
                        scope: scope_norm.to_string(),
                        day_key: day_filter.clone(),
                        include_failed,
                        batch_total: bt,
                    },
                )
            });
        }
        (bt, done_base)
    } else {
        (max_to_process, 0)
    };

    let job_id = uuid::Uuid::new_v4().simple().to_string();
    let app_bg = app.clone();
    let job_id_bg = job_id.clone();
    let day_bg = day_filter.clone();

    let launch_res = local_ocr_rt().try_launch_job_with_baseline(
        job_id,
        scope_norm.to_string(),
        day_filter,
        include_failed,
        persist_resume,
        max_to_process,
        batch_total,
        batch_base_done,
        pending_count,
        failed_count,
        move |cancel_flag, initial_status| {
            std::thread::Builder::new()
                .name("sr-local-ocr-backfill".into())
                .spawn(move || {
                    // RAII 兜底：无论正常完成还是异常 unwind，仅在全部收尾（释放引擎、广播终态事件）之后才将 running 复位为 false，
                    // 杜绝旧线程未完全退出时被新任务抢占覆盖 worker_handle（P1-B）。
                    struct WorkerFinishGuard {
                        job_id: String,
                    }
                    impl Drop for WorkerFinishGuard {
                        fn drop(&mut self) {
                            local_ocr_rt().finish_job(&self.job_id);
                        }
                    }
                    let _finish_guard = WorkerFinishGuard {
                        job_id: job_id_bg.clone(),
                    };

                    // 空闲自动模式挂载 150ms 轻量键鼠看门狗：鼠标一动或键盘一按立刻置取消位并退出，
                    // 退出后立刻释放 RapidOCR/PaddleOCR 子进程内存，绝不抢占用户前台体验。
                    let watchdog_stop = Arc::new(AtomicBool::new(false));
                    struct WatchdogStopGuard {
                        stop: Arc<AtomicBool>,
                        handle: Option<std::thread::JoinHandle<()>>,
                    }
                    impl Drop for WatchdogStopGuard {
                        fn drop(&mut self) {
                            self.stop.store(true, Ordering::SeqCst);
                            if let Some(h) = self.handle.take() {
                                let _ = h.join();
                            }
                        }
                    }
                    let _watchdog = if is_auto_idle {
                        let stop_c = Arc::clone(&watchdog_stop);
                        let cancel_c = Arc::clone(&cancel_flag);
                        let h = std::thread::Builder::new()
                            .name("sr-idle-ocr-watchdog".into())
                            .spawn(move || {
                                while !stop_c.load(Ordering::SeqCst) && !cancel_c.load(Ordering::SeqCst) {
                                    if should_abort_idle_ocr(crate::platform::system_idle_ms()) {
                                        cancel_c.store(true, Ordering::SeqCst);
                                        break;
                                    }
                                    std::thread::sleep(Duration::from_millis(150));
                                }
                            })
                            .ok();
                        Some(WatchdogStopGuard {
                            stop: watchdog_stop,
                            handle: h,
                        })
                    } else {
                        None
                    };

                    // 初始 running=true 事件由成功启动的 worker 线程发出，确保 spawn 失败绝不广播假运行态，且事件严格有序（P2-3）
                    if !cancel_flag.load(Ordering::SeqCst) {
                        let _ = app_bg.emit(events::SCREEN_RECORD_LOCAL_OCR_PROGRESS, &initial_status);
                    }

                    let mut cursor: Option<(i64, i64)> = None;
                    let mut processed_total = 0usize;
                    let mut est_pending = pending_count;
                    let mut est_failed = failed_count;
                    let mut since_sync = 0usize;

                    'outer: while processed_total < max_to_process
                        && !cancel_flag.load(Ordering::SeqCst)
                    {
                        let batch_lim = (max_to_process - processed_total).min(32) as i64;
                        let batch = match state(&app_bg).db.with(|c| {
                            repo::list_pending_ocr_frame_ids_cursor(
                                c,
                                day_bg.as_deref(),
                                include_failed,
                                cursor,
                                batch_lim,
                            )
                        }) {
                            Ok(v) if !v.is_empty() => v,
                            _ => break,
                        };

                        for (fid, ts_ms, expected_rev) in batch {
                            cursor = Some((ts_ms, fid));
                            if is_auto_idle && should_abort_idle_ocr(crate::platform::system_idle_ms()) {
                                cancel_flag.store(true, Ordering::SeqCst);
                            }
                            if cancel_flag.load(Ordering::SeqCst)
                                || processed_total >= max_to_process
                            {
                                break 'outer;
                            }
                            // 若有高优先级手动单帧重识别在等待，先短暂让出串行执行锁
                            while local_ocr_rt().manual_waiters.load(Ordering::Acquire) > 0
                                && !cancel_flag.load(Ordering::SeqCst)
                            {
                                std::thread::sleep(Duration::from_millis(25));
                            }
                            if cancel_flag.load(Ordering::SeqCst) {
                                break 'outer;
                            }

                            {
                                let mut j = local_ocr_rt().job.lock();
                                if j.job_id.as_deref() == Some(job_id_bg.as_str()) {
                                    j.active_frame_id = Some(fid);
                                }
                            }

                            let outcome = {
                                let _serial = local_ocr_rt().serial_worker.lock();
                                process_frame_local_atomic(
                                    &app_bg,
                                    fid,
                                    &cancel_flag,
                                    None,
                                    LocalOcrPrecondition {
                                        expected_file_rev: Some(expected_rev),
                                        allow_done_or_legacy: false,
                                        include_failed,
                                    },
                                )
                            };

                            processed_total += 1;
                            since_sync += 1;
                            {
                                let mut j = local_ocr_rt().job.lock();
                                if j.job_id.as_deref() == Some(job_id_bg.as_str()) {
                                    j.processed = processed_total;
                                    j.active_frame_id = None;
                                    match &outcome {
                                        Ok(LocalFrameProcessOutcome::Done {
                                            was_pending,
                                            was_failed,
                                            ..
                                        }) => {
                                            j.succeeded += 1;
                                            if *was_pending {
                                                est_pending = (est_pending - 1).max(0);
                                            } else if *was_failed {
                                                est_failed = (est_failed - 1).max(0);
                                            }
                                        }
                                        Ok(LocalFrameProcessOutcome::Skipped) => j.skipped += 1,
                                        Ok(LocalFrameProcessOutcome::Failed {
                                            was_pending,
                                            ..
                                        }) => {
                                            j.failed += 1;
                                            if *was_pending {
                                                est_pending = (est_pending - 1).max(0);
                                                est_failed += 1;
                                            }
                                        }
                                        Err(_) => j.failed += 1,
                                    }
                                }
                            }
                            // 仅每 20 帧从 SQLite 重同步一次准确计数，避免每帧全量 COUNT 聚合造成 O(N²) 扫描
                            if since_sync >= 20 {
                                since_sync = 0;
                                if let Ok((p, f)) = state(&app_bg)
                                    .db
                                    .with(|c| repo::pending_ocr_counts(c, day_bg.as_deref()))
                                {
                                    est_pending = p;
                                    est_failed = f;
                                }
                            }
                            let snap = build_local_ocr_status_from_counts(est_pending, est_failed);
                            let _ = app_bg.emit(events::SCREEN_RECORD_LOCAL_OCR_PROGRESS, &snap);
                        }
                    }

                    if is_auto_idle && cancel_flag.load(Ordering::SeqCst) {
                        tracing::info!(
                            processed = processed_total,
                            "检测到键鼠活动，已立即暂停空闲本地 OCR 并释放引擎内存"
                        );
                    }
                    // 补识结束或取消后：先释放空闲 OCR 子进程（470MB -> 0MB），再由 worker 独占广播终态事件；
                    // 即使最终 DB 计数查询失败，亦回退使用内存中已跟踪的 `(est_pending, est_failed)` 确保必发 running=false 终态（P1-B）。
                    if local_ocr_rt().manual_waiters.load(Ordering::Acquire) == 0
                        && !crate::library_ocr::is_running()
                    {
                        let _ = ocr::release_idle_engines(&app_bg);
                    }
                    let final_counts = state(&app_bg)
                        .db
                        .with(|c| repo::pending_ocr_counts(c, day_bg.as_deref()))
                        .ok();
                    let (final_p, final_f) = final_counts.unwrap_or((est_pending, est_failed));
                    let remaining_after = if include_failed {
                        (final_p + final_f).max(0)
                    } else {
                        final_p.max(0)
                    };
                    if persist_resume {
                        let is_stopping = local_ocr_rt().job.lock().stopping;
                        let was_cancelled = cancel_flag.load(Ordering::SeqCst);
                        if remaining_after == 0 || (!was_cancelled && !is_stopping) {
                            // 正常跑完本批（即使期间新抓拍了帧，或重试失败帧仍有坏图）必须清除 "running" 断点，防止下次重启无限自启
                            local_ocr_rt().job.lock().paused = false;
                            let _ = state(&app_bg).db.with(|c| {
                                clear_persisted_backfill_state(c);
                                Ok(())
                            });
                        } else if was_cancelled && !is_stopping {
                            local_ocr_rt().job.lock().paused = true;
                            let _ = state(&app_bg).db.with(|c| {
                                if let Some(mut cur) = load_persisted_backfill_state(c) {
                                    if cur.state == "running" {
                                        cur.state = "paused".into();
                                        let _ = save_persisted_backfill_state(c, &cur);
                                    }
                                }
                                Ok(())
                            });
                        }
                        // 仅当 is_stopping == true && remaining_after > 0（软件退出中断）时保留 kv 中 state="running" 供下次启动续跑
                    } else if is_auto_idle && final_p <= 0 {
                        let _ = state(&app_bg).db.with(|c| {
                            if load_persisted_backfill_state(c)
                                .is_some_and(|p| !p.include_failed && p.day_key.is_none())
                            {
                                clear_persisted_backfill_state(c);
                            }
                            Ok(())
                        });
                    }
                    let mut final_snap = local_ocr_rt()
                        .build_terminal_status(final_counts, (est_pending, est_failed));
                    // 空闲自动补识结束时，若 kv 中存在用户之前手动暂停的全局补识断点，保留其暂停进度避免覆盖设置/搜索页 UI
                    if is_auto_idle {
                        if let Ok(Some(p)) = state(&app_bg)
                            .db
                            .with(|c| Ok(load_persisted_backfill_state(c)))
                        {
                            if p.state == "paused" && p.day_key.is_none() {
                                let p_rem = if p.include_failed {
                                    (final_p + final_f).max(0) as usize
                                } else {
                                    final_p.max(0) as usize
                                };
                                if p_rem > 0 {
                                    let bt = p.batch_total.max(p_rem);
                                    final_snap.paused = true;
                                    final_snap.auto_idle = false;
                                    final_snap.scope = Some(p.scope);
                                    final_snap.batch_total = bt;
                                    final_snap.batch_done = bt.saturating_sub(p_rem);
                                }
                            }
                        }
                    }
                    let _ = app_bg.emit(events::SCREEN_RECORD_LOCAL_OCR_PROGRESS, &final_snap);
                    let _ = app_bg.emit(events::SCREEN_RECORD_CHANGED, Some("frames"));
                })
        },
    );
    if launch_res.is_err() && persist_resume && !is_local_ocr_backfill_running() {
        let _ = state(app).db.with(|c| {
            if let Some(prev) = prev_persisted {
                let _ = save_persisted_backfill_state(c, &prev);
            } else {
                clear_persisted_backfill_state(c);
            }
            Ok(())
        });
    }
    launch_res
}
