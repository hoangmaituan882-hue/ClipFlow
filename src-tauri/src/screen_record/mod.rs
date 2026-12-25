//! ClipFlow「屏幕时间」后台采集、视觉回溯、灵动岛 8 场景联动与服务调度核心。
//!
//! 工程约束：
//! - 2 秒轻量轮询：仅使用单调时钟 `Instant::now()` 累加时长差，绝不受手动改系统时间/夏令时回拨影响；
//! - 内存应用缓存：稳态下零图标提取、零多余磁盘写入，空载 CPU < 0.5%；
//! - 睡眠/锁屏边界：检测到采样步长跳变 > 15s 或 `on_system_resume()` 标志时，
//!   立即将中间断档写入 `source = 'away'`，绝不把睡眠 8 小时算进写代码时长；
//! - 伴随音轨（WASAPI）：每 10 秒低频采样活跃音频应用，写入 `sr_companion_spans`（不重复计入前台）；
//! - 视觉回溯抓帧（Phase 2）：256-bit dHash 帧差去重 + 截前/截后双检隐私守卫 + 敏感区域局部涂黑 + 500 MB 磁盘熔断；
//! - 灵动岛 8 场景桥接（Phase 3）：3 秒防抖窗口 + 状态跃迁定向推送。

pub mod ai_health;
pub mod assistant;
pub mod capture_worker;
pub mod convert;
pub mod dedupe;
pub mod dynamics;
pub mod island_bridge;
pub mod island_dashboard;
pub mod life;
pub mod manual_backfill;
pub mod memory_store;
pub mod ocr_pipeline;
pub mod privacy_guard;
pub mod pulse;
pub mod pulse_categories;
pub mod pulse_sensors;
pub mod recall_stream;
pub mod reminders;
pub mod report;
pub mod rules;
pub mod simple_mode;
pub mod storage_stats;
pub mod thumbs;
pub mod window;
mod facade;
mod tracker_loop;
#[cfg(test)]
mod tests_assistant_ocr;
#[cfg(test)]
mod tests_stage1;
#[cfg(test)]
mod tests_stage3_core;
#[cfg(test)]
mod tests_stage3_pacing;

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use parking_lot::{Condvar, Mutex};
use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::error::AppResult;
use crate::events;
use crate::screen_record::capture_worker::VisualCaptureDispatcher;
use crate::state::state;
use crate::storage::now_ms;
use crate::storage::screen_record as repo;
use crate::platform;

pub use window::{
    open_settings_window, open_simple_window, open_window, toggle_resume_window, WINDOW,
};
pub use facade::{
    ask_memory, copy_frame_image, create_rule, delete_app_frames, delete_calendar_event,
    delete_frame, delete_project, delete_rule, delete_sessions_and_frames, export_replay_gif,
    export_standup_md, frame_to_note, insert_manual_session, island_mark_not_drift, island_state,
    list_events, list_projects, list_replay_frames, list_rules, query_app_detail,
    query_apps_summary, query_day_frames, query_day_overview, query_month_overview,
    query_sidebar_summary, query_week_overview, read_memory_md, reclassify_recent_sessions,
    reclassify_session, search_frames, toggle_rule, update_app_config, upsert_calendar_event,
    upsert_project, write_memory_md,
};
use tracker_loop::tracker_loop;

const POLL_INTERVAL: Duration = Duration::from_secs(1);
const COMPANION_EVERY_TICKS: u64 = 10; // 每 10 秒采样一次 WASAPI 伴随音频
const SLEEP_GAP_SECS: u64 = 15;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenRecordLiveTick {
    pub day_key: String,
    pub tracking_enabled: bool,
    pub capture_paused: bool,
    pub privacy_blur: bool,
    pub current_app: Option<String>,
    pub current_exe: Option<String>,
    pub current_title: Option<String>,
    pub current_stage: String,
    pub current_scene: String,
    pub is_video_learn: bool,
    pub continuous_stage_ms: i64,
    pub today_active_ms: i64,
    pub today_focus_pct: f64,
    /// 单调递增心跳序号（B2：防乱序覆盖）
    pub seq: u64,
    /// 会话边界版本号（仅在切应用/切分期/离开/手动编辑时递增，驱动前端按需刷新 `sr-day`）
    pub session_rev: u64,
    /// 本次快照生成时刻（Unix 毫秒）
    pub as_of_ms: i64,
}

struct TrackerRuntime {
    enabled: AtomicBool,
    capture_enabled: AtomicBool,
    user_paused: AtomicBool,
    last_cfg_capture_enabled: AtomicBool,
    last_cfg_privacy_blur: AtomicBool,
    privacy_blur: AtomicBool,
    app_cache_gen: AtomicU64,
    rules_projects_gen: AtomicU64,
    frames_bytes_gen: AtomicU64,
    session_rev: AtomicU64,
    tick_seq: AtomicU64,
    frames_bytes_cache: Mutex<Option<(u64, i64)>>,
    resume_pending: AtomicBool,
    stop: AtomicBool,
    wake_seq: Mutex<u64>,
    wake_cv: Condvar,
    tracker_thread: Mutex<Option<std::thread::JoinHandle<()>>>,
    visual: Mutex<Option<Arc<VisualCaptureDispatcher>>>,
    live: Mutex<LiveState>,
}

impl TrackerRuntime {
    /// 统一计算当前抓帧是否处于暂停态（主开关关闭 / 持久抓帧关闭 / 用户临时暂停）。
    fn is_capture_paused(&self) -> bool {
        !self.enabled.load(Ordering::Relaxed)
            || !self.capture_enabled.load(Ordering::Relaxed)
            || self.user_paused.load(Ordering::Relaxed)
    }

    fn snapshot_wake_seq(&self) -> u64 {
        *self.wake_seq.lock()
    }

    fn wake_tracker(&self) {
        let mut seq = self.wake_seq.lock();
        *seq = seq.wrapping_add(1);
        self.wake_cv.notify_all();
    }

    fn wait_until(&self, deadline: Instant, observed: u64) -> bool {
        let mut seq = self.wake_seq.lock();
        loop {
            if self.stop.load(Ordering::Relaxed) {
                return true;
            }
            if *seq != observed {
                return true;
            }
            let now = Instant::now();
            if now >= deadline {
                return false;
            }
            let wait = deadline.saturating_duration_since(now);
            let res = self.wake_cv.wait_for(&mut seq, wait);
            if *seq != observed {
                return true;
            }
            if res.timed_out() {
                return false;
            }
        }
    }
}

#[derive(Default)]
struct LiveState {
    current_app: Option<String>,
    current_exe: Option<String>,
    current_title: Option<String>,
    current_stage: String,
    current_scene: String,
    is_video_learn: bool,
    stage_started_ms: i64,
    last_flow_hwnd: u64,
    last_flow_exe: Option<String>,
    last_flow_app_name: Option<String>,
    /// 轻量当日汇总内存缓存（避免 `live_tick()` 每次推送重复扫描 SQLite，B2）
    cached_totals_day: String,
    cached_active_ms: i64,
    cached_focus_pct: f64,
    cached_totals_at_ms: i64,
    cached_totals_rev: u64,
}

pub(crate) fn bump_session_rev() {
    rt().session_rev.fetch_add(1, Ordering::SeqCst);
}

static RUNTIME: OnceLock<TrackerRuntime> = OnceLock::new();

fn rt() -> &'static TrackerRuntime {
    RUNTIME.get_or_init(|| TrackerRuntime {
        enabled: AtomicBool::new(true),
        capture_enabled: AtomicBool::new(false),
        user_paused: AtomicBool::new(false),
        last_cfg_capture_enabled: AtomicBool::new(false),
        last_cfg_privacy_blur: AtomicBool::new(false),
        privacy_blur: AtomicBool::new(false),
        app_cache_gen: AtomicU64::new(0),
        rules_projects_gen: AtomicU64::new(1),
        frames_bytes_gen: AtomicU64::new(1),
        session_rev: AtomicU64::new(1),
        tick_seq: AtomicU64::new(0),
        frames_bytes_cache: Mutex::new(None),
        resume_pending: AtomicBool::new(false),
        stop: AtomicBool::new(false),
        wake_seq: Mutex::new(0),
        wake_cv: Condvar::new(),
        tracker_thread: Mutex::new(None),
        visual: Mutex::new(None),
        live: Mutex::new(LiveState {
            current_stage: "browse".into(),
            current_scene: "browse".into(),
            ..Default::default()
        }),
    })
}

pub(crate) fn is_capture_paused_now() -> bool {
    rt().is_capture_paused()
}

/// 当 `sr_frames` 新增、删除或压缩更新字节数提交后调用，递增版本号以作废侧栏总字节数缓存。
pub(crate) fn invalidate_frame_bytes_cache() {
    rt().frames_bytes_gen.fetch_add(1, Ordering::SeqCst);
}

fn invalidate_rules_projects_cache() {
    rt().rules_projects_gen.fetch_add(1, Ordering::SeqCst);
}

/// 启动后台屏幕时间采集线程（在 `RunEvent::Ready` 调用一次）。
pub fn start(app: &AppHandle) {
    let cfg = state(app).screen_record_settings();
    let r = rt();
    r.enabled.store(cfg.enabled, Ordering::Relaxed);
    r.capture_enabled.store(cfg.capture_enabled, Ordering::Relaxed);
    r.last_cfg_capture_enabled
        .store(cfg.capture_enabled, Ordering::Relaxed);
    r.user_paused.store(false, Ordering::Relaxed);
    r.privacy_blur.store(cfg.privacy_blur, Ordering::Relaxed);
    r.last_cfg_privacy_blur
        .store(cfg.privacy_blur, Ordering::Relaxed);
    r.stop.store(false, Ordering::SeqCst);

    let app = app.clone();
    pulse::set_master_enabled(cfg.enabled);
    pulse::start(&app);
    ocr_pipeline::start_upgrade_worker(&app);
    storage_stats::start_auto_maintenance_worker(&app);
    let visual = VisualCaptureDispatcher::start(app.clone());
    *r.visual.lock() = Some(Arc::clone(&visual));
    match std::thread::Builder::new()
        .name("screen-record-tracker".into())
        .spawn(move || tracker_loop(app, visual))
    {
        Ok(handle) => {
            *r.tracker_thread.lock() = Some(handle);
        }
        Err(err) => {
            tracing::error!("启动屏幕时间采集线程失败：{err}");
        }
    }
}

pub fn reconfigure(app: &AppHandle) {
    let cfg = state(app).screen_record_settings();
    let r = rt();
    let prev_enabled = r.enabled.swap(cfg.enabled, Ordering::SeqCst);
    // 总开关由关变开时同步复位临时暂停，避免用户重开屏幕时间后抓帧仍卡在暂停态
    if !prev_enabled && cfg.enabled {
        r.user_paused.store(false, Ordering::Relaxed);
    }
    // D4 / P2-03：总开关关闭时同步暂停 Pulse 硬件与媒体遥测
    pulse::set_master_enabled(cfg.enabled);
    if cfg.enabled {
        pulse::ensure_media_bridge(app);
    }

    // 仅当持久 capture_enabled 字段本身发生变化时才同步，绝不因修改无关设置而意外取消用户临时暂停（P0-04）
    let prev_cap = r
        .last_cfg_capture_enabled
        .swap(cfg.capture_enabled, Ordering::SeqCst);
    r.capture_enabled.store(cfg.capture_enabled, Ordering::Relaxed);
    if prev_cap != cfg.capture_enabled {
        r.user_paused.store(false, Ordering::Relaxed);
    }

    // 仅当持久 privacy_blur 字段本身发生变化时才同步，避免修改其他设置覆盖运行时防窥状态
    let prev_blur = r
        .last_cfg_privacy_blur
        .swap(cfg.privacy_blur, Ordering::SeqCst);
    if prev_blur != cfg.privacy_blur {
        r.privacy_blur.store(cfg.privacy_blur, Ordering::Relaxed);
    }
    // 任意影响抓帧/脱敏/隐私窗口的配置变更均经由 CAPTURE_COMMIT_GATE 串行化并作废排队/在途任务（R2 / B3）
    {
        let _commit_gate = capture_worker::lock_capture_commit_gate();
        if let Some(v) = r.visual.lock().as_ref() {
            v.invalidate_pending();
        }
    }

    island_bridge::sync_runtime_flags(
        app,
        r.privacy_blur.load(Ordering::Relaxed),
        r.is_capture_paused(),
        cfg.island_sync,
    );
    reminders::refresh_dnd_status(app);
    ocr_pipeline::notify_upgrade_worker();
    crate::library_ocr::notify_idle_watcher();
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("settings"));
    let tick = live_tick(app);
    let _ = app.emit(events::SCREEN_RECORD_TICK, &tick);
}

pub(crate) fn app_cache_gen() -> u64 {
    rt().app_cache_gen.load(Ordering::Acquire)
}

pub fn on_system_resume() {
    let r = rt();
    r.resume_pending.store(true, Ordering::SeqCst);
    r.wake_tracker();
    pulse::on_system_resume();
}

pub fn shutdown() {
    let r = rt();
    // 两阶段优雅退出（P3-04）：
    // 第一阶段：并发向全部后台工作线程/异步任务广播停止信号，避免逐个串行等待阻塞其余线程收到停止通知
    r.stop.store(true, Ordering::SeqCst);
    r.wake_tracker();
    let visual = r.visual.lock().take();
    if let Some(ref v) = visual {
        v.signal_stop();
    }
    pulse::signal_stop();
    ocr_pipeline::signal_stop();
    storage_stats::signal_stop();

    // 第二阶段：依次等待在途落盘与异步任务完成，并显式记录任何线程异常
    if let Some(h) = r.tracker_thread.lock().take() {
        if let Err(err) = h.join() {
            tracing::warn!("等待屏幕时间采集主线程退出时捕获异常：{err:?}");
        }
    }
    if let Some(v) = visual {
        v.join();
    }
    pulse::join_worker();
    ocr_pipeline::wait_upgrade_worker();
    storage_stats::join_maintenance_worker();
}

pub fn set_capture_paused(app: &AppHandle, paused: bool) -> AppResult<bool> {
    let r = rt();
    let cfg = state(app).screen_record_settings();
    if paused {
        // 临时暂停经由 CAPTURE_COMMIT_GATE 串行化，确保不会与在途写盘提交并发交错（R2 / B3）
        let _commit_gate = capture_worker::lock_capture_commit_gate();
        r.user_paused.store(true, Ordering::SeqCst);
        if let Some(v) = r.visual.lock().as_ref() {
            v.invalidate_pending();
        }
    } else {
        // 若用户明确点「恢复录制」而持久开关处于关闭，则先持久化同步打开并同步唤醒 Pulse（P2-03）
        if !cfg.enabled || !cfg.capture_enabled {
            let saved = crate::settings::update_settings_with(app, |s| {
                s.screen_record.enabled = true;
                s.screen_record.capture_enabled = true;
            })?;
            r.enabled.store(saved.screen_record.enabled, Ordering::Release);
            r.capture_enabled
                .store(saved.screen_record.capture_enabled, Ordering::Relaxed);
            r.last_cfg_capture_enabled
                .store(saved.screen_record.capture_enabled, Ordering::SeqCst);
            pulse::set_master_enabled(saved.screen_record.enabled);
            if saved.screen_record.enabled {
                pulse::ensure_media_bridge(app);
            }
        }
        r.user_paused.store(false, Ordering::SeqCst);
    }
    let effective_paused = r.is_capture_paused();
    let island_sync = state(app).with_settings(|s| s.screen_record.island_sync);
    island_bridge::sync_runtime_flags(
        app,
        r.privacy_blur.load(Ordering::Relaxed),
        effective_paused,
        island_sync,
    );
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("settings"));
    let tick = live_tick(app);
    let _ = app.emit(events::SCREEN_RECORD_TICK, &tick);
    Ok(effective_paused)
}

pub fn set_privacy_blur(app: &AppHandle, blur: bool) -> AppResult<bool> {
    let saved = crate::settings::update_settings_with(app, |s| {
        s.screen_record.privacy_blur = blur;
    })?;
    let r = rt();
    r.privacy_blur.store(blur, Ordering::SeqCst);
    r.last_cfg_privacy_blur.store(blur, Ordering::SeqCst);
    island_bridge::sync_runtime_flags(
        app,
        blur,
        r.is_capture_paused(),
        saved.screen_record.island_sync,
    );
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("settings"));
    let tick = live_tick(app);
    let _ = app.emit(events::SCREEN_RECORD_TICK, &tick);
    Ok(blur)
}

/// 唤回上一个深度心流窗口（供灵动岛分心轻提「切回原窗口 ↩」使用）。
pub fn focus_last_flow_window() -> bool {
    let (hwnd, exe) = {
        let l = rt().live.lock();
        (l.last_flow_hwnd, l.last_flow_exe.clone())
    };
    if hwnd != 0 && platform::focus_window_handle(hwnd) {
        return true;
    }
    if let Some(exe) = exe {
        return platform::focus_window_by_exe(&exe);
    }
    false
}

pub fn live_tick(app: &AppHandle) -> ScreenRecordLiveTick {
    let day_key = repo::today_day_key();
    let r = rt();
    let now = now_ms();
    let session_rev = r.session_rev.load(Ordering::Acquire);

    // 优先复用 `tracker_loop` 刚算好的 5 秒内热缓存，杜绝每次广播重复扫库（B2）
    let cached = {
        let l = r.live.lock();
        if l.cached_totals_day == day_key
            && l.cached_totals_rev == session_rev
            && now.saturating_sub(l.cached_totals_at_ms) < 5_000
        {
            Some((l.cached_active_ms, l.cached_focus_pct))
        } else {
            None
        }
    };

    let (active_ms, focus_pct) = match cached {
        Some(v) => v,
        None => {
            let fresh = state(app)
                .db
                .with(|c| {
                    let (totals, fp) = repo::query_day_stage_totals(c, &day_key)?;
                    Ok((totals.active_ms, fp))
                })
                .unwrap_or((0, 0.0));
            let mut l = r.live.lock();
            l.cached_totals_day = day_key.clone();
            l.cached_active_ms = fresh.0;
            l.cached_focus_pct = fresh.1;
            l.cached_totals_at_ms = now;
            l.cached_totals_rev = session_rev;
            fresh
        }
    };

    let l = r.live.lock();
    let continuous = if l.stage_started_ms > 0 {
        (now - l.stage_started_ms).max(0)
    } else {
        0
    };
    let seq = r.tick_seq.fetch_add(1, Ordering::Relaxed) + 1;

    ScreenRecordLiveTick {
        day_key,
        tracking_enabled: r.enabled.load(Ordering::Relaxed),
        capture_paused: r.is_capture_paused(),
        privacy_blur: r.privacy_blur.load(Ordering::Relaxed),
        current_app: l.current_app.clone(),
        current_exe: l.current_exe.clone(),
        current_title: l.current_title.clone(),
        current_stage: l.current_stage.clone(),
        current_scene: l.current_scene.clone(),
        is_video_learn: l.is_video_learn,
        continuous_stage_ms: continuous,
        today_active_ms: active_ms,
        today_focus_pct: focus_pct,
        seq,
        session_rev,
        as_of_ms: now,
    }
}

/// 计算单次伴随音轨写入的真实起点：以上次采样时刻与隐私/离开断点为下界，且不超过最大窗口，
/// 杜绝刚启动或唤醒恢复后固定回填 10 秒的问题（P1-02）。
pub(crate) fn compute_companion_slice_start(
    comp_end: i64,
    last_companion_ms: i64,
    last_privacy_break_ms: i64,
) -> i64 {
    let max_window_ms = (POLL_INTERVAL.as_millis() as i64 * COMPANION_EVERY_TICKS as i64) + 5_000;
    let floor_ms = comp_end.saturating_sub(max_window_ms);
    last_companion_ms
        .max(last_privacy_break_ms)
        .max(floor_ms)
        .min(comp_end)
}

/// 按音频来源维护确认无声断点（P1-02）：
/// 若某音轨上一采样周期存在、本周期已消失（确认无声），立即为其登记 `now_ms` 断点，
/// 防止后续 10 秒内恢复播放时被 16 秒合并容差桥接填补已确认的无声空窗。
pub(crate) fn update_companion_silence_breaks(
    prev_active: &mut HashSet<String>,
    cur_active: HashSet<String>,
    silence_breaks: &mut HashMap<String, i64>,
    now_ms: i64,
) {
    for gone in prev_active.difference(&cur_active) {
        silence_breaks.insert(gone.clone(), now_ms);
    }
    *prev_active = cur_active;
}

/// 推进单调固定节拍截止时间：正常情况下按 `POLL_INTERVAL` 精确步进消除累积漂移；
/// 若发生系统睡眠或超长调度暂停，则对齐到当前时刻 + `POLL_INTERVAL` 避免连环补跑（P1-01）。
pub(crate) fn advance_monotonic_deadline(prev_deadline: Instant, now: Instant) -> Instant {
    let next = prev_deadline + POLL_INTERVAL;
    if now >= next {
        now + POLL_INTERVAL
    } else {
        next
    }
}

/// 生产睡眠/合盖/长卡顿断档判定（`tracker_loop` 与 60s 真磁盘并发节拍压测共用，Evidence #2）。
#[inline]
pub(crate) fn is_sleep_away_gap(resumed: bool, mono_elapsed: Duration, wall_gap_ms: i64) -> bool {
    resumed
        || mono_elapsed.as_secs() > SLEEP_GAP_SECS
        || wall_gap_ms > (SLEEP_GAP_SECS as i64 * 1000)
}
