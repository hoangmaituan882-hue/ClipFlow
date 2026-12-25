//! 截图库后台本地 OCR 补识与 0Hz 空闲自动识字引擎。
//!
//! 复用「屏幕时间」的空闲触发/键鼠中断判定与本地 OCR 引擎生命周期（完工立即释放引擎内存）：
//! - 屏幕时间开启时由 `screen_record::tracker_loop` 统一驱动（待识帧优先，之后顺接截图库）；
//! - 屏幕时间关闭时由本模块独立监听器驱动（开关关闭、阈值为 0 或无可执行待识字时 0Hz 挂起于 Condvar）。

use std::collections::HashSet;
use std::io::ErrorKind;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use parking_lot::{Condvar, Mutex};
use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::error::{AppError, AppResult};
use crate::screen_record::ocr_pipeline::{
    cancel_auto_idle_backfill_and_release, is_local_ocr_backfill_running, should_abort_idle_ocr,
    should_trigger_idle_ocr,
};
use crate::state::state;
use crate::storage::screenshots;
use crate::{events, imaging, library, ocr, platform};

const MAX_BATCH_IDS: usize = 5000;
const RESYNC_PENDING_EVERY: usize = 15;
const IDLE_POLL_INTERVAL: Duration = Duration::from_secs(15);
const WATCHDOG_INTERVAL: Duration = Duration::from_millis(150);
const MANUAL_HANDOFF_WAIT_MAX: Duration = Duration::from_secs(8);
const SR_HANDOFF_WAIT_MAX: Duration = Duration::from_secs(5);

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryOcrStatus {
    pub running: bool,
    pub auto_idle: bool,
    pub active_group: Option<String>,
    pub processed: usize,
    pub total: usize,
    pub pending_count: i64,
}

#[derive(Default)]
struct JobState {
    running: bool,
    stopping: bool,
    auto_idle: bool,
    active_group: Option<String>,
    processed: usize,
    total: usize,
    job_seq: u64,
    cancel: Arc<AtomicBool>,
    worker_handle: Option<JoinHandle<()>>,
}

#[derive(Default)]
struct LibraryOcrRuntime {
    job: Mutex<JobState>,
    job_done_cv: Condvar,
    auto_idle_failed: Mutex<HashSet<i64>>,
    wake_lock: Mutex<bool>,
    wake_cv: Condvar,
    watcher_handle: Mutex<Option<JoinHandle<()>>>,
}

static RUNTIME: OnceLock<LibraryOcrRuntime> = OnceLock::new();
fn rt() -> &'static LibraryOcrRuntime { RUNTIME.get_or_init(LibraryOcrRuntime::default) }
fn is_stopping() -> bool { rt().job.lock().stopping }
pub fn is_running() -> bool { rt().job.lock().running }

fn snapshot_from_job(j: &JobState, pending_count: i64) -> LibraryOcrStatus {
    LibraryOcrStatus {
        running: j.running,
        auto_idle: j.auto_idle,
        active_group: j.active_group.clone(),
        processed: j.processed,
        total: j.total,
        pending_count: pending_count.max(0),
    }
}

fn read_pending_count(app: &AppHandle) -> i64 {
    state(app).db.with_read(|c| screenshots::pending_ocr_count(c)).unwrap_or(0).max(0)
}

/// 构造有序去重的本地 OCR 引擎降级链（`[preferred, paddle, rapid, system]`），要求 AVX 后才启用 Paddle/Rapid。
fn resolve_local_engines(preferred: &str, paddle: bool, rapid: bool, system: bool, avx: bool) -> Vec<String> {
    let available = |id: &str| match id {
        "paddle" => paddle && avx,
        "rapid" => rapid && avx,
        "system" => system,
        _ => false,
    };
    let mut out = Vec::with_capacity(3);
    let pref = preferred.trim().to_ascii_lowercase();
    if matches!(pref.as_str(), "paddle" | "rapid" | "system") && available(&pref) {
        out.push(pref);
    }
    for id in ["paddle", "rapid", "system"] {
        if available(id) && !out.iter().any(|x| x == id) {
            out.push(id.to_string());
        }
    }
    out
}

fn pick_local_engines(app: &AppHandle) -> Vec<String> {
    let preferred = state(app).with_settings(|s| s.ocr.engine.clone());
    let eng = ocr::status(app);
    resolve_local_engines(&preferred, eng.paddle, eng.rapid, eng.system, eng.avx)
}

fn filter_auto_idle_ids(ids: Vec<i64>, failed: &HashSet<i64>) -> Vec<i64> {
    if failed.is_empty() { ids } else { ids.into_iter().filter(|id| !failed.contains(id)).collect() }
}

fn actionable_idle_pending_ids(app: &AppHandle, limit: usize) -> AppResult<Vec<i64>> {
    let failed = rt().auto_idle_failed.lock().clone();
    let fetch_limit = limit.saturating_add(failed.len()).min(MAX_BATCH_IDS + 2048);
    let raw = state(app).db.with_read(|c| screenshots::list_pending_ocr_ids(c, None, fetch_limit))?;
    let mut ids = filter_auto_idle_ids(raw, &failed);
    ids.truncate(limit);
    Ok(ids)
}

/// 是否存在未被本轮空闲失败名单屏蔽的待识字截图（供独立监听器与 `tracker_loop` 共用）。
pub fn has_actionable_idle_pending(app: &AppHandle) -> bool {
    actionable_idle_pending_ids(app, 1).is_ok_and(|ids| !ids.is_empty())
}

/// 若当前正在跑「空闲自动识字」，立刻置取消标志（绝不打断用户手动触发的识字任务）。
pub fn cancel_auto_idle() -> bool {
    let j = rt().job.lock();
    if j.running && j.auto_idle {
        j.cancel.store(true, Ordering::SeqCst);
        return true;
    }
    false
}

/// 等待当前截图库识字任务退出（最多等待 `timeout`），返回退出后是否已空闲。
pub fn wait_until_idle(timeout: Duration) -> bool {
    let r = rt();
    let deadline = Instant::now() + timeout;
    let mut j = r.job.lock();
    while j.running && !j.stopping {
        let Some(rem) = deadline.checked_duration_since(Instant::now()) else { break };
        if rem.is_zero() || r.job_done_cv.wait_for(&mut j, rem).timed_out() { break; }
    }
    !j.running
}

pub fn status(app: &AppHandle) -> LibraryOcrStatus {
    snapshot_from_job(&rt().job.lock(), read_pending_count(app))
}

pub fn cancel(app: &AppHandle) -> LibraryOcrStatus {
    let flag = { let j = rt().job.lock(); j.running.then(|| Arc::clone(&j.cancel)) };
    if let Some(c) = flag { c.store(true, Ordering::SeqCst); }
    status(app)
}

pub fn start_idle_auto(app: &AppHandle) -> AppResult<LibraryOcrStatus> {
    let (auto_ocr, idle_secs) = state(app)
        .with_settings(|s| (s.capture.library_auto_ocr, s.screen_record.idle_ocr_after_secs));
    if !auto_ocr || idle_secs == 0 || is_stopping() || is_running()
        || is_local_ocr_backfill_running() || !has_actionable_idle_pending(app)
    {
        return Ok(status(app));
    }
    start_inner(app, None, None, true)
}

pub fn start_manual(
    app: &AppHandle,
    shot_ids: Option<Vec<i64>>,
    group_key: Option<String>,
) -> AppResult<LibraryOcrStatus> {
    if is_stopping() { return Ok(status(app)); }
    rt().auto_idle_failed.lock().clear();
    if cancel_auto_idle() { let _ = wait_until_idle(MANUAL_HANDOFF_WAIT_MAX); }
    if cancel_auto_idle_backfill_and_release() {
        let started = Instant::now();
        while is_local_ocr_backfill_running() && started.elapsed() < SR_HANDOFF_WAIT_MAX {
            std::thread::sleep(Duration::from_millis(40));
        }
    }
    if is_local_ocr_backfill_running() {
        return Err(AppError::msg("屏幕时间正在执行本地识字，请稍后再试"));
    }
    start_inner(app, shot_ids, group_key, false)
}

struct FinishGuard {
    app: AppHandle,
    seq: u64,
    est_pending: Arc<AtomicI64>,
    succeeded: Arc<AtomicUsize>,
    cancel: Arc<AtomicBool>,
    hit_batch_limit: bool,
}

impl Drop for FinishGuard {
    fn drop(&mut self) {
        if !is_local_ocr_backfill_running() { let _ = ocr::release_idle_engines(&self.app); }
        let final_pending = state(&self.app)
            .db
            .with_read(|c| screenshots::pending_ocr_count(c))
            .unwrap_or_else(|_| self.est_pending.load(Ordering::Acquire))
            .max(0);
        // 先广播 running=false 终态事件，再释放 running 槽位并唤醒等待者，防止下一任务抢先发出 running=true 乱序覆盖（R3）
        let final_snap = {
            let mut snap = snapshot_from_job(&rt().job.lock(), final_pending);
            (snap.running, snap.auto_idle, snap.active_group) = (false, false, None);
            snap
        };
        let _ = self.app.emit(events::LIBRARY_OCR_PROGRESS, &final_snap);
        let _ = self.app.emit(events::LIBRARY_CHANGED, ());

        let stopping = {
            let r = rt();
            let mut j = r.job.lock();
            if j.job_seq == self.seq {
                (j.running, j.auto_idle, j.active_group) = (false, false, None);
            }
            r.job_done_cv.notify_all();
            j.stopping
        };
        if self.succeeded.load(Ordering::Acquire) > 0
            && !self.cancel.load(Ordering::SeqCst)
            && !stopping
            && self.hit_batch_limit
        {
            notify_idle_watcher();
        }
    }
}

struct WatchdogStopGuard(Arc<AtomicBool>, Option<JoinHandle<()>>);
impl Drop for WatchdogStopGuard {
    fn drop(&mut self) {
        self.0.store(true, Ordering::SeqCst);
        if let Some(h) = self.1.take() { let _ = h.join(); }
    }
}

fn spawn_idle_watchdog(cancel_flag: &Arc<AtomicBool>) -> WatchdogStopGuard {
    let stop = Arc::new(AtomicBool::new(false));
    let (stop_c, cancel_c) = (Arc::clone(&stop), Arc::clone(cancel_flag));
    let handle = std::thread::Builder::new()
        .name("library-idle-ocr-watchdog".into())
        .spawn(move || {
            while !stop_c.load(Ordering::SeqCst) && !cancel_c.load(Ordering::SeqCst) && !is_stopping() {
                if should_abort_idle_ocr(platform::system_idle_ms()) {
                    cancel_c.store(true, Ordering::SeqCst);
                    break;
                }
                std::thread::sleep(WATCHDOG_INTERVAL);
            }
        })
        .ok();
    WatchdogStopGuard(stop, handle)
}

#[derive(Copy, Clone, Debug, Eq, PartialEq)]
enum ShotOutcome { Succeeded, Skipped, TransientFailed }

fn is_permanent_image_error(err: &AppError) -> bool {
    match err {
        AppError::Io(e) | AppError::Image(image::ImageError::IoError(e)) => e.kind() == ErrorKind::NotFound,
        AppError::Image(image::ImageError::Decoding(_) | image::ImageError::Unsupported(_)) => true,
        _ => false,
    }
}

fn commit_pending_text(app: &AppHandle, id: i64, text: &str, est_pending: &AtomicI64) -> ShotOutcome {
    match state(app).db.with(|c| screenshots::set_ocr_text_if_pending(c, id, text)) {
        Ok(true) => {
            est_pending.store((est_pending.load(Ordering::Acquire) - 1).max(0), Ordering::Release);
            ShotOutcome::Succeeded
        }
        Ok(false) => ShotOutcome::Skipped,
        Err(err) => {
            tracing::warn!(shot_id = id, "写入截图库识字结果失败：{err}");
            ShotOutcome::TransientFailed
        }
    }
}

fn run_single_shot(
    app: &AppHandle,
    id: i64,
    engines: &[String],
    cancel_flag: &AtomicBool,
    est_pending: &AtomicI64,
) -> ShotOutcome {
    let shot = match state(app).db.with_read(|c| screenshots::get(c, id)) {
        Ok(s) => s,
        Err(AppError::NotFound(_)) => return ShotOutcome::Skipped,
        Err(err) => { tracing::warn!(shot_id = id, "读取截图库记录失败：{err}"); return ShotOutcome::TransientFailed; }
    };
    if shot.ocr_text.is_some() || shot.kind == library::KIND_GIF { return ShotOutcome::Skipped; }

    let image = match imaging::load(&state(app).paths.abs(&shot.file_path)) {
        Ok(img) => img,
        Err(err) if is_permanent_image_error(&err) => {
            tracing::warn!(shot_id = id, "截图文件缺失或损坏，标记为空并移出待识队列：{err}");
            return commit_pending_text(app, id, "", est_pending);
        }
        Err(err) => { tracing::warn!(shot_id = id, "读取截图库图片失败，跳过本次识字：{err}"); return ShotOutcome::TransientFailed; }
    };

    for engine_id in engines {
        if cancel_flag.load(Ordering::SeqCst) || is_stopping() { return ShotOutcome::Skipped; }
        match ocr::recognize_single_local(app, &image, engine_id) {
            Ok(res) => return commit_pending_text(app, id, res.plain_text.trim(), est_pending),
            Err(err) => tracing::warn!(shot_id = id, engine = %engine_id, "截图库本地识字失败：{err}"),
        }
    }
    ShotOutcome::TransientFailed
}

fn start_inner(
    app: &AppHandle,
    shot_ids: Option<Vec<i64>>,
    group_key: Option<String>,
    auto_idle: bool,
) -> AppResult<LibraryOcrStatus> {
    let ids = if auto_idle {
        actionable_idle_pending_ids(app, MAX_BATCH_IDS)?
    } else {
        state(app).db.with_read(|c| screenshots::list_pending_ocr_ids(c, shot_ids.as_deref(), MAX_BATCH_IDS))?
    };
    if ids.is_empty() { return Ok(status(app)); }
    let engines = pick_local_engines(app);
    if engines.is_empty() { return Err(AppError::msg("未找到可用的本地识字引擎")); }
    let initial_pending = read_pending_count(app).max(ids.len() as i64);
    let total = ids.len();
    let hit_batch_limit = total >= MAX_BATCH_IDS;

    // 锁外回收已完成旧线程，避免持锁 join 或因线程退场竞态误报「正在收尾」
    let prev = {
        let mut j = rt().job.lock();
        if !j.running && !j.stopping { j.worker_handle.take() } else { None }
    };
    if let Some(h) = prev { let _ = h.join(); }

    let mut j = rt().job.lock();
    let busy_msg = if j.stopping {
        Some("应用正在停止，无法启动截图库识字")
    } else if j.running {
        Some("已有截图库识字任务正在进行")
    } else if j.worker_handle.as_ref().is_some_and(|h| !h.is_finished()) {
        Some("上一轮截图库识字正在收尾，请稍后再试")
    } else {
        None
    };
    if let Some(msg) = busy_msg {
        return if auto_idle { Ok(snapshot_from_job(&j, initial_pending)) } else { Err(AppError::msg(msg)) };
    }
    if let Some(done) = j.worker_handle.take() { let _ = done.join(); }

    (j.running, j.auto_idle, j.active_group, j.processed, j.total) = (true, auto_idle, group_key, 0, total);
    j.job_seq = j.job_seq.wrapping_add(1);
    let seq = j.job_seq;
    let cancel_flag = Arc::new(AtomicBool::new(false));
    j.cancel = Arc::clone(&cancel_flag);
    let initial_status = snapshot_from_job(&j, initial_pending);

    let (app_bg, initial_bg) = (app.clone(), initial_status.clone());
    let spawn_res = std::thread::Builder::new().name("library-ocr-backfill".into()).spawn(move || {
        let est_pending = Arc::new(AtomicI64::new(initial_pending));
        let succeeded = Arc::new(AtomicUsize::new(0));
        // LIFO 析构顺序：先停看门狗并 join，再释放引擎、广播终态事件并复位状态
        let _finish_guard = FinishGuard {
            app: app_bg.clone(), seq, est_pending: Arc::clone(&est_pending),
            succeeded: Arc::clone(&succeeded), cancel: Arc::clone(&cancel_flag), hit_batch_limit,
        };
        let _watchdog = auto_idle.then(|| spawn_idle_watchdog(&cancel_flag));
        if !cancel_flag.load(Ordering::SeqCst) { let _ = app_bg.emit(events::LIBRARY_OCR_PROGRESS, &initial_bg); }
        let mut processed = 0usize;
        for id in ids {
            if auto_idle && should_abort_idle_ocr(platform::system_idle_ms()) {
                cancel_flag.store(true, Ordering::SeqCst);
            }
            if cancel_flag.load(Ordering::SeqCst) || is_stopping() { break; }
            match run_single_shot(&app_bg, id, &engines, &cancel_flag, &est_pending) {
                ShotOutcome::Succeeded => { succeeded.fetch_add(1, Ordering::Relaxed); }
                ShotOutcome::TransientFailed if auto_idle => { rt().auto_idle_failed.lock().insert(id); }
                ShotOutcome::Skipped | ShotOutcome::TransientFailed => {}
            }
            processed += 1;
            if processed % RESYNC_PENDING_EVERY == 0 {
                est_pending.store(read_pending_count(&app_bg), Ordering::Release);
            }
            let snap = {
                let mut j = rt().job.lock();
                if j.job_seq == seq { j.processed = processed; }
                snapshot_from_job(&j, est_pending.load(Ordering::Acquire))
            };
            let _ = app_bg.emit(events::LIBRARY_OCR_PROGRESS, &snap);
            if total <= 8 || processed % 3 == 0 { let _ = app_bg.emit(events::LIBRARY_CHANGED, ()); }
        }
        if auto_idle && cancel_flag.load(Ordering::SeqCst) {
            tracing::info!(processed, "检测到键鼠活动或停机信号，已暂停截图库空闲自动识字");
        }
    });

    match spawn_res {
        Ok(handle) => { j.worker_handle = Some(handle); Ok(initial_status) }
        Err(err) => {
            if j.job_seq == seq { (j.running, j.auto_idle, j.active_group) = (false, false, None); }
            rt().job_done_cv.notify_all();
            Err(AppError::msg(format!("启动截图库识字线程失败：{err}")))
        }
    }
}

pub fn notify_idle_watcher() {
    let r = rt();
    *r.wake_lock.lock() = true;
    r.wake_cv.notify_all();
}

fn join_opt(handle: Option<JoinHandle<()>>, label: &str) {
    if let Some(Err(err)) = handle.map(JoinHandle::join) {
        tracing::warn!("等待{label}退出时捕获异常：{err:?}");
    }
}

pub fn shutdown(_app: &AppHandle) {
    let r = rt();
    let worker = {
        let mut j = r.job.lock();
        j.stopping = true;
        if j.running { j.cancel.store(true, Ordering::SeqCst); }
        r.job_done_cv.notify_all();
        j.worker_handle.take()
    };
    notify_idle_watcher();
    join_opt(r.watcher_handle.lock().take(), "截图库空闲识字监听线程");
    join_opt(worker, "截图库识字工作线程");
}

pub fn spawn_idle_watcher(app: &AppHandle) {
    let r = rt();
    let mut slot = r.watcher_handle.lock();
    if r.job.lock().stopping || slot.as_ref().is_some_and(|h| !h.is_finished()) { return; }
    if let Some(done) = slot.take() { let _ = done.join(); }
    let app_bg = app.clone();
    match std::thread::Builder::new().name("library-ocr-idle-watcher".into()).spawn(move || idle_watcher_loop(app_bg)) {
        Ok(handle) => *slot = Some(handle),
        Err(err) => tracing::warn!("启动截图库空闲识字监听线程失败：{err}"),
    }
}

fn idle_watcher_loop(app: AppHandle) {
    let r = rt();
    while !is_stopping() {
        *r.wake_lock.lock() = false;
        let (auto_ocr, sr_enabled, idle_secs) = state(&app).with_settings(|s| {
            (s.capture.library_auto_ocr, s.screen_record.enabled, s.screen_record.idle_ocr_after_secs)
        });
        if !auto_ocr || idle_secs == 0 || sr_enabled || !has_actionable_idle_pending(&app) {
            let mut woken = r.wake_lock.lock();
            while !*woken && !is_stopping() { r.wake_cv.wait(&mut woken); }
            continue;
        }
        if !is_running() && !is_local_ocr_backfill_running()
            && should_trigger_idle_ocr(platform::system_idle_ms(), idle_secs)
        {
            if let Err(err) = start_idle_auto(&app) { tracing::debug!("截图库空闲自动识字启动跳过：{err}"); }
        }
        let mut woken = r.wake_lock.lock();
        if !*woken && !is_stopping() { let _ = r.wake_cv.wait_for(&mut woken, IDLE_POLL_INTERVAL); }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_local_engines_checks_avx_and_deduplicates_fallback_chain() {
        assert_eq!(resolve_local_engines("paddle", true, true, true, false), vec!["system"]);
        assert_eq!(resolve_local_engines("rapid", true, true, false, false), Vec::<String>::new());
        assert_eq!(resolve_local_engines("Rapid", true, true, true, true), vec!["rapid", "paddle", "system"]);
        assert_eq!(resolve_local_engines("siliconflow", true, true, true, true), vec!["paddle", "rapid", "system"]);
        assert_eq!(resolve_local_engines("system", false, true, true, true), vec!["system", "rapid"]);
    }

    #[test]
    fn filter_auto_idle_ids_excludes_failed_entries() {
        let failed: HashSet<i64> = [2, 4].into_iter().collect();
        assert_eq!(filter_auto_idle_ids(vec![1, 2, 3, 4, 5], &failed), vec![1, 3, 5]);
        assert!(filter_auto_idle_ids(vec![2, 4], &failed).is_empty());
        assert_eq!(filter_auto_idle_ids(vec![1, 2], &HashSet::new()), vec![1, 2]);
    }

    #[test]
    fn permanent_image_errors_are_distinguished_from_transient() {
        let nf = AppError::Io(std::io::Error::new(ErrorKind::NotFound, "missing"));
        let img_nf = AppError::Image(image::ImageError::IoError(std::io::Error::new(ErrorKind::NotFound, "missing")));
        let perm = AppError::Io(std::io::Error::new(ErrorKind::PermissionDenied, "busy"));
        assert!(is_permanent_image_error(&nf));
        assert!(is_permanent_image_error(&img_nf));
        assert!(!is_permanent_image_error(&perm));
        assert!(!is_permanent_image_error(&AppError::msg("ocr engine crashed")));
    }
}
