//! 后台云端 OCR 补全队列、生命周期控制器与每日配额管理。

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use tauri::AppHandle;

use crate::error::{AppError, AppResult};
use crate::state::state;
use crate::storage::screen_record as repo;

use super::*;

// ───────────────────────── 后台单并发限速大模型 OCR 补全队列 ─────────────────────────

pub(super) struct UpgradeJob {
    pub(super) frame_id: i64,
    pub(super) priority: u8, // 2 = 收藏/极低可信，1 = 低可信/关键帧，0 = 常规后台补全
}

pub(super) struct UpgradeQueueState {
    pub(super) jobs: VecDeque<UpgradeJob>,
    pub(super) running: bool,
    pub(super) active_frame_id: Option<i64>,
    pub(super) day_key: String,
    pub(super) upgraded_today: u32,
    pub(super) daily_cap: u32,
    pub(super) last_engine: Option<String>,
    pub(super) last_cloud_at: Option<Instant>,
}

impl Default for UpgradeQueueState {
    fn default() -> Self {
        Self {
            jobs: VecDeque::new(),
            running: false,
            active_frame_id: None,
            day_key: repo::today_day_key(),
            upgraded_today: 0,
            daily_cap: 600,
            last_engine: None,
            last_cloud_at: None,
        }
    }
}

/// 后台异步 OCR 工作器严格生命周期状态机（R6 / P3-04）：
/// `Stopped -> Running -> Stopping -> Stopped`；只有确认旧任务 `is_finished() == true` 后才允许回到 `Stopped`。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum WorkerLifecycle {
    Stopped,
    Running,
    Stopping,
}

struct WorkerLifecycleInner<H> {
    phase: WorkerLifecycle,
    generation: u64,
    cancel: Option<Arc<AtomicBool>>,
    handle: Option<H>,
}

pub(crate) struct WorkerLifecycleController<H> {
    inner: Mutex<WorkerLifecycleInner<H>>,
}

impl<H> Default for WorkerLifecycleController<H> {
    fn default() -> Self {
        Self {
            inner: Mutex::new(WorkerLifecycleInner {
                phase: WorkerLifecycle::Stopped,
                generation: 0,
                cancel: None,
                handle: None,
            }),
        }
    }
}

impl<H> WorkerLifecycleController<H> {
    pub(crate) fn phase(&self) -> WorkerLifecycle {
        self.inner.lock().phase
    }

    #[cfg(test)]
    pub(crate) fn has_tracked_handle(&self) -> bool {
        self.inner.lock().handle.is_some()
    }

    /// 尝试回收已结束的 `Stopping` 句柄；仅当句柄确实完成时才迁回 `Stopped`（R6）。
    #[cfg(test)]
    pub(crate) fn try_reap(&self, is_finished: impl Fn(&H) -> bool) -> WorkerLifecycle {
        let mut g = self.inner.lock();
        if g.phase == WorkerLifecycle::Stopping
            && g.handle.as_ref().is_none_or(&is_finished)
        {
            g.handle = None;
            g.cancel = None;
            g.phase = WorkerLifecycle::Stopped;
        }
        g.phase
    }

    /// 仅当状态为 `Stopped`（或旧 `Stopping` 句柄已确认完成并回收）时才允许启动新一代工作器（R6）。
    pub(crate) fn try_start<F>(
        &self,
        is_finished: impl Fn(&H) -> bool,
        spawn: F,
    ) -> Option<(u64, Arc<AtomicBool>)>
    where
        F: FnOnce(u64, Arc<AtomicBool>) -> H,
    {
        let mut g = self.inner.lock();
        if g.phase == WorkerLifecycle::Stopping
            && g.handle.as_ref().is_none_or(&is_finished)
        {
            g.handle = None;
            g.cancel = None;
            g.phase = WorkerLifecycle::Stopped;
        }
        if g.phase != WorkerLifecycle::Stopped {
            return None;
        }
        g.generation = g.generation.wrapping_add(1);
        let gen = g.generation;
        let cancel = Arc::new(AtomicBool::new(false));
        let handle = spawn(gen, Arc::clone(&cancel));
        g.handle = Some(handle);
        g.cancel = Some(Arc::clone(&cancel));
        g.phase = WorkerLifecycle::Running;
        Some((gen, cancel))
    }

    /// 第一阶段停止：永久置位本代独立 `cancel` 令牌并进入 `Stopping`（R6）。
    pub(crate) fn signal_stop(&self) {
        let mut g = self.inner.lock();
        if let Some(ref c) = g.cancel {
            c.store(true, Ordering::SeqCst);
        }
        if g.phase == WorkerLifecycle::Running {
            g.phase = WorkerLifecycle::Stopping;
        }
    }

    /// 第二阶段等待/取消：先宽限等待，超时则 `abort()` 并继续确认结束。
    /// 若仍未结束则**保留句柄并维持 `Stopping`**，绝不错误复位为 `Stopped`（R6）。
    pub(crate) fn wait_or_abort(
        &self,
        is_finished: impl Fn(&H) -> bool,
        abort: impl Fn(&H),
        grace: Duration,
        abort_wait: Duration,
    ) -> bool {
        self.signal_stop();
        let check_done = || {
            let mut g = self.inner.lock();
            if g.phase == WorkerLifecycle::Stopped {
                return true;
            }
            if g.handle.as_ref().is_none_or(&is_finished) {
                g.handle = None;
                g.cancel = None;
                g.phase = WorkerLifecycle::Stopped;
                return true;
            }
            false
        };
        if check_done() {
            return true;
        }
        let start = Instant::now();
        while start.elapsed() < grace {
            std::thread::sleep(Duration::from_millis(10));
            if check_done() {
                return true;
            }
        }
        {
            let g = self.inner.lock();
            if let Some(ref h) = g.handle {
                abort(h);
            }
        }
        let abort_start = Instant::now();
        while abort_start.elapsed() < abort_wait {
            if check_done() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        check_done()
    }
}

pub(super) struct UpgradeWorkerRuntime {
    pub(super) lifecycle: WorkerLifecycleController<tauri::async_runtime::JoinHandle<()>>,
    pub(super) wake: tokio::sync::Notify,
    pub(super) state: Mutex<UpgradeQueueState>,
}

static UPGRADE_RT: OnceLock<UpgradeWorkerRuntime> = OnceLock::new();

pub(super) fn upgrade_rt() -> &'static UpgradeWorkerRuntime {
    UPGRADE_RT.get_or_init(|| UpgradeWorkerRuntime {
        lifecycle: WorkerLifecycleController::default(),
        wake: tokio::sync::Notify::new(),
        state: Mutex::new(UpgradeQueueState::default()),
    })
}

pub(super) const CLOUD_OCR_REQUESTS_KV_PREFIX: &str = "sr:cloud_ocr_requests:";

pub(super) fn cloud_ocr_requests_kv_key(day_key: &str) -> String {
    format!("{CLOUD_OCR_REQUESTS_KV_PREFIX}{day_key}")
}

/// 读取持久化在 SQLite `kv` 中的当日云端 OCR 请求次数（按请求尝试计数，重启不重置，P2-04 / D5）。
pub(crate) fn get_daily_cloud_ocr_requests(conn: &rusqlite::Connection, day_key: &str) -> u32 {
    crate::storage::kv_get(conn, &cloud_ocr_requests_kv_key(day_key))
        .ok()
        .flatten()
        .and_then(|s| s.trim().parse::<u32>().ok())
        .unwrap_or(0)
}

/// 在发起远程云端 OCR 请求前原子校验并预扣当日请求预算（无论成功或失败均计入，重启持久化，P2-04 / D5）。
pub(crate) fn try_consume_daily_cloud_ocr_budget(
    conn: &rusqlite::Connection,
    day_key: &str,
    daily_cap: u32,
) -> AppResult<(bool, u32)> {
    let cur = get_daily_cloud_ocr_requests(conn, day_key);
    if daily_cap > 0 && cur >= daily_cap {
        return Ok((false, cur));
    }
    let next = cur.saturating_add(1);
    crate::storage::kv_set(conn, &cloud_ocr_requests_kv_key(day_key), &next.to_string())?;
    Ok((true, next))
}

/// 若预算预留后在最终发送前被撤权/切换离线拦截，释放已预留的名额（B1）。
pub(crate) fn release_daily_cloud_ocr_budget(
    conn: &rusqlite::Connection,
    day_key: &str,
) -> AppResult<u32> {
    let cur = get_daily_cloud_ocr_requests(conn, day_key);
    let next = cur.saturating_sub(1);
    crate::storage::kv_set(conn, &cloud_ocr_requests_kv_key(day_key), &next.to_string())?;
    Ok(next)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct LiveOcrGate {
    pub allowed: bool,
    pub offline: bool,
    pub primary: String,
    /// 当前引擎与服务商/地址/模型的实时指纹（非空时用于拦截同引擎下服务商禁用或模型变更，B1）。
    pub target_fingerprint: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum AttemptGateDecision {
    Allow,
    PausedRequeue,
    Skipped,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum BackgroundOcrDispatch<T> {
    Dispatched(T),
    PausedRequeue,
    Skipped,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum BackgroundOcrOutcome {
    Upgraded(String),
    PausedRequeue,
    Skipped,
    RemoteError(String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum UpgradeWorkerAction {
    ClearAndPause,
    PauseKeepQueue,
    Run,
}

/// 统一判定后台云端 OCR 队列在当前授权/模式/离线/首选引擎下的动作（P2-04）：
/// 离线态暂停全部云端/自定义 VLM 引擎且保留队列不误耗、不触发熔断。
pub(crate) fn decide_upgrade_worker_action(
    allow_cloud_ocr: bool,
    mode: &str,
    offline: bool,
    primary: &str,
) -> UpgradeWorkerAction {
    let m = mode.trim().to_ascii_lowercase();
    if m == "manual" || m == "local_only" || !allow_cloud_ocr {
        return UpgradeWorkerAction::ClearAndPause;
    }
    if offline || !is_cloud_or_vlm_engine(primary) {
        return UpgradeWorkerAction::PauseKeepQueue;
    }
    if !background_cloud_ocr_allowed_for_cfg(allow_cloud_ocr, mode, offline) {
        return UpgradeWorkerAction::PauseKeepQueue;
    }
    UpgradeWorkerAction::Run
}

pub fn queue_stats() -> OcrQueueStats {
    let s = upgrade_rt().state.lock();
    OcrQueueStats {
        pending: s.jobs.len(),
        running: s.running,
        upgraded_today: s.upgraded_today,
        daily_cap: s.daily_cap,
        active_frame_id: s.active_frame_id,
        last_engine: s.last_engine.clone(),
    }
}

/// 两阶段退出第一阶段：立即可见置位本代取消令牌、进入 `Stopping`、清空未开始队列、取消本地延迟 OCR 补识并唤醒休眠中的异步循环（R6 / P3-04）。
pub fn signal_stop() {
    let rt = upgrade_rt();
    rt.lifecycle.signal_stop();
    rt.state.lock().jobs.clear();
    rt.wake.notify_waiters();
    local_ocr_rt().signal_stop();
}

/// 两阶段退出第二阶段：优雅等待/取消异步云端 OCR 与本地补识后台任务；仅在确认任务真正结束后才复位运行态进入 `Stopped`，
/// 超时未结束时保留旧句柄并维持 `Stopping`，禁止并发启动新 worker（R6 / P3-04）。
pub fn wait_upgrade_worker() {
    let rt = upgrade_rt();
    let finished = rt.lifecycle.wait_or_abort(
        |h| h.inner().is_finished(),
        |h| h.abort(),
        Duration::from_millis(1500),
        Duration::from_millis(1000),
    );
    if finished {
        let mut s = rt.state.lock();
        s.running = false;
        s.active_frame_id = None;
        s.jobs.clear();
    } else {
        tracing::warn!(
            "后台云端 OCR 异步任务在取消宽限期后仍未完全结束，保留句柄并保持 Stopping 状态以禁止并发重启"
        );
    }
    wait_local_ocr_backfill();
}

/// 等待本地延迟 OCR 补识后台线程退出，防止停机期间继续写盘或拉起 OCR 子进程（P1-B）。
pub fn wait_local_ocr_backfill() {
    local_ocr_rt().wait_worker();
}

pub fn notify_upgrade_worker() {
    upgrade_rt().wake.notify_one();
}

/// 启动后台低优先级单并发大模型 OCR 补全任务（在 `screen_record::start` 调用一次）。
/// 若上代任务仍处于 `Stopping` 未确认结束则严格拒绝启动（R6）。
pub fn start_upgrade_worker(app: &AppHandle) {
    local_ocr_rt().reset_for_start();
    let rt = upgrade_rt();
    let app_clone = app.clone();
    let started = rt.lifecycle.try_start(
        |h| h.inner().is_finished(),
        move |_gen, cancel| {
            tauri::async_runtime::spawn(async move {
                upgrade_loop(app_clone, cancel).await;
            })
        },
    );
    if started.is_none() && rt.lifecycle.phase() == WorkerLifecycle::Stopping {
        tracing::warn!("上代后台 OCR 任务尚未完全结束，跳过重复启动");
    }
    // 启动后延迟 2.5 秒检查上次退出前未完成的手动本地 OCR 补识断点，若非用户主动暂停则自动续跑（放到阻塞池避免占用 Tokio worker）
    let app_resume = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(2500)).await;
        let _ = tokio::task::spawn_blocking(move || {
            maybe_resume_persisted_backfill(&app_resume);
        })
        .await;
    });
}

/// 新截帧落盘（且已完成本地脱敏）后，按用户策略决定是否投递到后台慢速大模型 OCR 队列。
pub fn maybe_enqueue_after_capture(
    app: &AppHandle,
    frame_id: i64,
    local_confidence: Option<f64>,
    is_key_frame: bool,
) {
    if !is_cloud_ocr_allowed(app) {
        return;
    }
    let cfg = state(app).screen_record_settings();
    let mode = cfg.ocr_upgrade_mode.trim().to_ascii_lowercase();
    if mode == "manual" || mode == "local_only" {
        return;
    }
    let primary = resolved_primary_engine(app);
    if !is_cloud_or_vlm_engine(&primary) {
        return;
    }
    // S1：空置信度（无文字画面）不自动入队云端升级
    let Some(conf_val) = local_confidence else {
        return;
    };
    let threshold = f64::from(cfg.ocr_confidence_threshold.clamp(0.30, 0.95));
    let is_low_conf = conf_val < threshold;

    if mode == "smart_low_conf" && !is_low_conf && !is_key_frame {
        return;
    }

    let priority = if is_low_conf {
        2
    } else if is_key_frame {
        1
    } else {
        0
    };

    let mut q = upgrade_rt().state.lock();
    q.daily_cap = cfg.ocr_cloud_daily_cap;
    if q.jobs.iter().any(|j| j.frame_id == frame_id) {
        return;
    }
    while q.jobs.len() >= MAX_QUEUE_LEN {
        // 队列满时淘汰最早的低优先级任务，始终保留高优（低可信度/最新）帧
        if let Some(pos) = q.jobs.iter().position(|j| j.priority == 0) {
            q.jobs.remove(pos);
        } else {
            q.jobs.pop_front();
        }
    }
    q.jobs.push_back(UpgradeJob { frame_id, priority });
    drop(q);
    upgrade_rt().wake.notify_one();
}

/// 校验单帧是否满足外发云端 OCR / 视觉模型的前置隐私与脱敏证明（B4 / I3）：
/// 必须所属应用仍允许采集（`privacy_mode == "capture"`）且具备本地脱敏检查证明（`redactions_json.is_some()`）。
/// 未检查（`NULL`）的历史帧永远不能通过关闭当前 `auto_redact_sensitive` 开关来绕过上传限制。
pub(crate) fn frame_eligible_for_cloud_upload(
    privacy_mode: &str,
    redactions_json: Option<&str>,
) -> bool {
    privacy_mode == "capture" && redactions_json.is_some()
}

/// 将指定日期所有尚未经大模型升级的低可信/系统 OCR 截帧加入后台单并发限速升级队列，返回实际入队数量。
pub fn enqueue_day_low_conf_frames(app: &AppHandle, day_key: Option<&str>) -> AppResult<usize> {
    if !is_cloud_ocr_allowed(app) {
        return Err(AppError::msg(
            "请先在「AI 与识别」显式开启云端 OCR 授权并关闭「仅本地离线识别」模式",
        ));
    }
    let primary = resolved_primary_engine(app);
    if !is_cloud_or_vlm_engine(&primary) {
        return Err(AppError::msg("请先将首选 OCR 引擎设为「硅基流动大模型」或「自定义视觉模型」"));
    }
    let cfg = state(app).screen_record_settings();
    if cfg.ocr_upgrade_mode.trim().eq_ignore_ascii_case("manual") {
        return Err(AppError::msg(
            "当前云端 OCR 为「仅手动重新识别」模式，不会执行后台批量补扫（如需后台补扫请先切换为限速/低可信补全模式）",
        ));
    }
    let dk = day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    let (day_start, day_end) = repo::local_day_bounds(&dk)?;
    let threshold = f64::from(cfg.ocr_confidence_threshold.clamp(0.30, 0.95));

    let candidates: Vec<(i64, u8)> = state(app).db.with_read(|c| {
        let mut stmt = c.prepare(
            "SELECT f.id, f.ocr_confidence, COALESCE(f.starred, 0), COALESCE(f.ocr_degraded, 0)
             FROM sr_frames f
             JOIN sr_apps a ON a.id = f.app_id
             WHERE f.ts_ms >= ?1 AND f.ts_ms < ?2
               AND a.privacy_mode = 'capture'
               AND COALESCE(f.ocr_status, 'legacy') IN ('done', 'legacy')
               AND f.redactions_json IS NOT NULL
               AND f.ocr_upgraded_at IS NULL
               AND f.ocr_engine NOT LIKE 'siliconflow%'
               AND f.ocr_engine NOT LIKE 'custom_vlm%'
               AND f.ocr_confidence IS NOT NULL
               AND (f.ocr_confidence < ?3 OR COALESCE(f.ocr_degraded, 0) <> 0)
             ORDER BY f.ts_ms DESC
             LIMIT ?4",
        )?;
        let rows = stmt.query_map(
            rusqlite::params![day_start, day_end, threshold, MAX_QUEUE_LEN as i64],
            |r| {
                let id: i64 = r.get(0)?;
                let conf: Option<f64> = r.get(1)?;
                let starred: i64 = r.get(2)?;
                let degraded: i64 = r.get(3)?;
                let prio = if starred != 0 || degraded != 0 || conf.is_some_and(|v| v < 0.65) {
                    2
                } else {
                    1
                };
                Ok((id, prio))
            },
        )?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    })?;

    let mut q = upgrade_rt().state.lock();
    q.daily_cap = cfg.ocr_cloud_daily_cap;
    let mut added = 0usize;
    for (fid, prio) in candidates {
        if q.jobs.len() >= MAX_QUEUE_LEN {
            break;
        }
        if !q.jobs.iter().any(|j| j.frame_id == fid) {
            q.jobs.push_back(UpgradeJob {
                frame_id: fid,
                priority: prio,
            });
            added += 1;
        }
    }
    drop(q);
    if added > 0 {
        upgrade_rt().wake.notify_one();
    }
    Ok(added)
}
