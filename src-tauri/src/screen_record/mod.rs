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

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use chrono::Duration as ChronoDuration;
use parking_lot::{Condvar, Mutex};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::error::{AppError, AppResult};
use crate::events;
use crate::screen_record::capture_worker::{CaptureJob, VisualCaptureDispatcher};
use crate::screen_record::island_bridge::{IslandScreenTimePayload, SceneObservation};
use crate::state::state;
use crate::storage::notes::NoteItem;
use crate::storage::now_ms;
use crate::storage::screen_record::{
    self as repo, AppCardSummary, AppDetailReport, AskMemoryReply, DayFramesSnapshot, DayOverview,
    ManualSessionInput, MonthOverview, SessionSliceInput, SidebarSummary, SrApp, SrCalendarEvent,
    SrEventItem, SrFrameItem, SrProject, SrRule, TitleDictParams, UpdateAppConfigInput,
    UpsertAppParams, UpsertCalendarEventInput, UpsertProjectInput, UpsertRuleInput, WeekOverview,
};
use crate::{clipboard, imaging, input_stats, platform};

pub use window::{
    open_settings_window, open_simple_window, open_window, toggle_resume_window, WINDOW,
};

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
            let saved = crate::commands::system::update_settings_with(app, |s| {
                s.screen_record.enabled = true;
                s.screen_record.capture_enabled = true;
            })?;
            r.enabled.store(saved.screen_record.enabled, Ordering::Relaxed);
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
    let saved = crate::commands::system::update_settings_with(app, |s| {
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

#[derive(Clone)]
struct PrevActiveSegment {
    hwnd: u64,
    exe_key: String,
    raw_title: String,
    app_id: i64,
    title_id: Option<i64>,
    stage: String,
    project_id: Option<String>,
    rule_id: Option<i64>,
    is_track_only: bool,
    custom_interval_s: Option<u32>,
}

fn tracker_loop(app: AppHandle, visual: Arc<VisualCaptureDispatcher>) {
    let r = rt();
    // 订阅 Windows 多订阅者前台窗口/标题切换事件，切窗时 <5ms 立刻唤醒计时循环；
    // 稳态驻留同窗期间自适应放宽心跳步长至 3–5 秒，显著降低空闲唤醒与 CPU（B1）。
    let _fg_guard = platform::watch_foreground_and_title(Arc::new(|_| {
        rt().wake_tracker();
    }));
    let has_fg_hook = _fg_guard.is_some();

    let mut last_mono = Instant::now();
    let mut next_tick_deadline = last_mono + POLL_INTERVAL;
    let mut last_wall_ms = now_ms();
    let mut last_companion_ms = last_wall_ms;
    let mut last_companion_mono = last_mono;
    let mut last_totals_sync_mono: Option<Instant> = None;
    let mut last_tick_emit_mono = last_mono;
    let mut last_cache_clear_mono = last_mono;
    let mut last_dynamics_mono = last_mono;
    let mut last_reminder_mono = last_mono - Duration::from_secs(25);
    let mut last_reminder_away = false;
    let mut last_idle_ocr_probe_mono: Option<Instant> = None;
    let mut last_keys = input_stats::today_tick(&app).today_keystrokes;
    let mut app_cache: HashMap<String, SrApp> = HashMap::new();
    let mut seen_cache_gen = r.app_cache_gen.load(Ordering::Relaxed);
    let mut last_emit_stage = String::new();
    let mut last_emit_app = String::new();
    let mut has_active_call = false;
    let mut prev_active_audio_keys: HashSet<String> = HashSet::new();
    let mut audio_silence_breaks: HashMap<String, i64> = HashMap::new();
    let mut prev_active: Option<PrevActiveSegment> = None;
    // 隐私窗口 / 忽略应用 / 离线断档后阻断下一次活跃切片与伴随音轨合并，避免把中间空窗桥接进前一段时长（I2 / I1-1）
    let mut privacy_gap_broken = false;
    let mut last_privacy_break_ms: i64 = last_wall_ms;

    // 轻量内存缓存当日分期总计（每 5 秒或跨日查一次 `query_day_stage_totals`，绝不每秒扫描 `sr_frames` 全表体积，P2-01）
    let mut cached_totals_day = String::new();
    let mut cached_active_ms: i64 = 0;
    let mut cached_focus_ms: i64 = 0;
    let mut cached_distract_ms: i64 = 0;
    let mut cached_focus_pct: f64 = 0.0;

    let mut cached_rules: Vec<SrRule> = Vec::new();
    let mut cached_projects: Vec<SrProject> = Vec::new();
    let mut seen_rules_gen: u64 = 0;
    let mut last_auto_session_id: Option<i64> = None;
    let mut observed_wake_seq = r.snapshot_wake_seq();

    while !r.stop.load(Ordering::Relaxed) {
        let _woken_early = r.wait_until(next_tick_deadline, observed_wake_seq);
        if r.stop.load(Ordering::Relaxed) {
            break;
        }
        // 在执行采样与 DB 写入前先拍摄 wake_seq：采样期间若到达切窗事件，下轮 wait_until 立即唤醒绝不丢信号
        observed_wake_seq = r.snapshot_wake_seq();

        let now_mono = Instant::now();
        let steady_step = if has_fg_hook {
            if !r.enabled.load(Ordering::Relaxed) || r.is_capture_paused() {
                Duration::from_secs(5)
            } else {
                let global_secs = state(&app)
                    .with_settings(|s| s.screen_record.capture_interval_secs)
                    .clamp(1, 5);
                let effective_secs = prev_active
                    .as_ref()
                    .and_then(|p| p.custom_interval_s)
                    .unwrap_or(global_secs)
                    .clamp(1, 5);
                Duration::from_secs(u64::from(effective_secs).min(3))
            }
        } else {
            POLL_INTERVAL
        };
        next_tick_deadline = if has_fg_hook {
            now_mono + steady_step
        } else {
            advance_monotonic_deadline(next_tick_deadline, now_mono)
        };
        let now_wall = now_ms();
        let mono_elapsed = now_mono.saturating_duration_since(last_mono);
        let wall_gap = now_wall - last_wall_ms;
        let resumed = r.resume_pending.swap(false, Ordering::SeqCst);

        let cur_cache_gen = r.app_cache_gen.load(Ordering::SeqCst);
        if cur_cache_gen != seen_cache_gen {
            seen_cache_gen = cur_cache_gen;
            app_cache.clear();
        }

        if !r.enabled.load(Ordering::Relaxed) {
            prev_active = None;
            privacy_gap_broken = true;
            last_privacy_break_ms = now_wall;
            last_companion_ms = now_wall;
            last_companion_mono = now_mono;
            has_active_call = false;
            prev_active_audio_keys.clear();
            {
                let mut l = r.live.lock();
                l.current_app = None;
                l.current_exe = None;
                l.current_title = None;
            }
            let cfg_sync = state(&app).with_settings(|s| s.screen_record.island_sync);
            island_bridge::clear_scene(
                &app,
                "browse",
                r.privacy_blur.load(Ordering::Relaxed),
                r.is_capture_paused(),
                cfg_sync,
            );
            last_mono = now_mono;
            last_wall_ms = now_wall;
            last_keys = input_stats::today_tick(&app).today_keystrokes;
            continue;
        }

        let st = state(&app);
        let cfg = st.screen_record_settings();

        // 睡眠 / 合盖休眠 / 唤醒断档保护：中间断档显式记为 away，且重置伴随音轨基线不回填固定 10 秒（P1-02）
        if is_sleep_away_gap(resumed, mono_elapsed, wall_gap) {
            prev_active = None;
            privacy_gap_broken = true;
            last_privacy_break_ms = now_wall;
            last_companion_ms = now_wall;
            last_companion_mono = now_mono;
            has_active_call = false;
            prev_active_audio_keys.clear();
            let away_start = last_wall_ms;
            let away_end = now_wall;
            if away_end > away_start + 5_000 {
                if let Err(err) = st.db.with(|c| {
                    repo::record_session_slice(
                        c,
                        &SessionSliceInput {
                            start_ms: away_start,
                            end_ms: away_end,
                            app_id: None,
                            title_id: None,
                            stage: "away",
                            project_id: None,
                            rule_id: None,
                            source: "away",
                            manual_note: None,
                            keystrokes_delta: 0,
                        },
                    )
                }) {
                    tracing::warn!("写入睡眠/唤醒 away 断档失败：{err}");
                } else {
                    bump_session_rev();
                }
            }
            last_mono = now_mono;
            last_wall_ms = now_wall;
            last_keys = input_stats::today_tick(&app).today_keystrokes;
            continue;
        }

        let step_ms = mono_elapsed.as_millis().min(15_000) as i64;
        if step_ms <= 0 {
            continue;
        }
        let seg_end = now_wall;
        let seg_start = seg_end - step_ms;

        let cur_keys = input_stats::today_tick(&app).today_keystrokes;
        let keys_delta = (cur_keys - last_keys).max(0);
        last_keys = cur_keys;
        let kpm = ((keys_delta as f64 / (step_ms as f64 / 60_000.0)).round() as i64).clamp(0, 1200);

        let cur_rules_gen = r.rules_projects_gen.load(Ordering::SeqCst);
        if cur_rules_gen != seen_rules_gen {
            match st
                .db
                .with(|c| Ok((repo::list_rules(c)?, repo::list_projects(c)?)))
            {
                Ok((rules, projects)) => {
                    cached_rules = rules;
                    cached_projects = projects;
                    seen_rules_gen = cur_rules_gen;
                }
                Err(err) => {
                    tracing::warn!("刷新屏幕时间规则/项目缓存失败：{err}");
                }
            }
        }

        let (collect_activity, collect_idle) = pulse::activity_and_idle_enabled();
        let sample = platform::sample_active_window();
        let real_idle_ms = u64::from(sample.idle_ms);
        // 空闲自动本地 OCR 与脱敏（与「无操作记离开」完全解耦）：
        // 一旦检测到键鼠活动立刻中断空闲补识并释放引擎内存；达到用户设定的空闲秒数后自动后台补识待处理帧。
        if ocr_pipeline::should_abort_idle_ocr(real_idle_ms) {
            ocr_pipeline::cancel_auto_idle_backfill_and_release();
        } else if ocr_pipeline::should_trigger_idle_ocr(real_idle_ms, cfg.idle_ocr_after_secs)
            && !ocr_pipeline::is_local_ocr_backfill_running()
            && last_idle_ocr_probe_mono
                .is_none_or(|t| t.elapsed() >= Duration::from_secs(15))
        {
            last_idle_ocr_probe_mono = Some(now_mono);
            let pending_frames = st
                .db
                .with(|c| repo::pending_ocr_counts(c, None))
                .map(|(p, _)| p)
                .unwrap_or(0);
            if pending_frames > 0 {
                if let Err(err) = ocr_pipeline::start_idle_auto_ocr_backfill(&app) {
                    tracing::debug!("空闲自动本地 OCR 启动跳过：{err}");
                }
            }
        }
        let idle_limit_ms = cfg.idle_away_secs.clamp(30, 3600) * 1000;
        let is_away = sample.is_locked_or_inactive || sample.idle_ms >= idle_limit_ms;

        // Echo 风格健康提醒状态机（久坐 / 护眼 / 深夜 / 应用额度 + 全屏免打扰推迟队列）：
        // 仅在活跃/离开切换或每 20 秒驱动一次，稳态几乎零开销。
        if is_away != last_reminder_away
            || now_mono.saturating_duration_since(last_reminder_mono) >= Duration::from_secs(20)
        {
            last_reminder_away = is_away;
            last_reminder_mono = now_mono;
            let away_since_ms = if is_away {
                Some(seg_end.saturating_sub(i64::from(sample.idle_ms)))
            } else {
                None
            };
            reminders::tick(&app, !is_away, away_since_ms);
        }

        // 事件驱动唤醒时先结算上一已授权活动段（B1）：若本次已切窗/标题变化/离开/进隐私，
        // 将 `seg_start..seg_end` 精确归属给刚刚离开的旧活动段，绝不把旧窗口停留时间误算到新窗口或吞掉。
        let switched_away_from_prev = prev_active.as_ref().is_some_and(|prev| {
            is_away
                || !collect_activity
                || sample.hwnd != prev.hwnd
                || sample.exe_key != prev.exe_key
                || (!prev.is_track_only && sample.title != prev.raw_title)
        });
        let mut keys_for_current = keys_delta;
        let mut current_seg_start = seg_start;
        if switched_away_from_prev {
            if let Some(prev) = prev_active.take() {
                if !is_away {
                    let prev_keys = if prev.is_track_only { 0 } else { keys_delta };
                    let _ = st.db.with(|c| {
                        repo::record_session_slice_with_merge(
                            c,
                            &SessionSliceInput {
                                start_ms: seg_start,
                                end_ms: seg_end,
                                app_id: Some(prev.app_id),
                                title_id: prev.title_id,
                                stage: &prev.stage,
                                project_id: prev.project_id.as_deref(),
                                rule_id: prev.rule_id,
                                source: "auto",
                                manual_note: None,
                                keystrokes_delta: prev_keys,
                            },
                            !privacy_gap_broken,
                        )
                    });
                    bump_session_rev();
                    keys_for_current = 0;
                    // 新窗口立即在 seg_end 启动，后续切片自然续写
                    current_seg_start = seg_end.saturating_sub(1);
                }
            }
        }

        if is_away {
            prev_active = None;
            privacy_gap_broken = true;
            last_privacy_break_ms = seg_end;
            last_companion_ms = seg_end;
            last_companion_mono = now_mono;
            has_active_call = false;
            prev_active_audio_keys.clear();
            if collect_idle {
                if let Err(err) = st.db.with(|c| {
                    repo::record_session_slice(
                        c,
                        &SessionSliceInput {
                            start_ms: seg_start,
                            end_ms: seg_end,
                            app_id: None,
                            title_id: None,
                            stage: "away",
                            project_id: None,
                            rule_id: None,
                            source: "away",
                            manual_note: None,
                            keystrokes_delta: 0,
                        },
                    )
                }) {
                    tracing::warn!("写入空闲 away 切片失败：{err}");
                }
            }
            let mut l = r.live.lock();
            if l.current_stage != "away" {
                l.stage_started_ms = seg_start;
                bump_session_rev();
            }
            l.current_app = None;
            l.current_exe = None;
            l.current_title = None;
            l.current_stage = "away".into();
            l.current_scene = "rest".into();
            l.is_video_learn = false;
            drop(l);
            island_bridge::clear_scene(
                &app,
                "rest",
                r.privacy_blur.load(Ordering::Relaxed),
                r.is_capture_paused(),
                cfg.island_sync,
            );
        } else if !collect_activity {
            prev_active = None;
            privacy_gap_broken = true;
            last_privacy_break_ms = seg_end;
            last_companion_ms = seg_end;
            last_companion_mono = now_mono;
            has_active_call = false;
            prev_active_audio_keys.clear();
            let mut l = r.live.lock();
            l.current_app = None;
            l.current_exe = None;
            l.current_title = None;
            drop(l);
            island_bridge::clear_scene(
                &app,
                "browse",
                r.privacy_blur.load(Ordering::Relaxed),
                r.is_capture_paused(),
                cfg.island_sync,
            );
        } else if privacy_guard::is_private_session_window(
            &sample.exe_key,
            &sample.title,
            cfg.skip_private_windows,
        ) {
            prev_active = None;
            // 按 D1 / I2：隐私窗口（无痕浏览器 / 密码管理器）在 upsert_app 与伴随音轨写入之前即刻拦截，不留应用档案、会话、音轨、标题或截图
            privacy_gap_broken = true;
            last_privacy_break_ms = seg_end;
            last_companion_ms = seg_end;
            last_companion_mono = now_mono;
            has_active_call = false;
            prev_active_audio_keys.clear();
            let mut l = r.live.lock();
            if l.current_stage != "privacy" {
                l.stage_started_ms = seg_start;
                bump_session_rev();
            }
            l.current_app = None;
            l.current_exe = None;
            l.current_title = None;
            l.current_stage = "privacy".into();
            l.current_scene = "privacy".into();
            l.is_video_learn = false;
            drop(l);
            island_bridge::clear_scene(
                &app,
                "privacy",
                r.privacy_blur.load(Ordering::Relaxed),
                r.is_capture_paused(),
                cfg.island_sync,
            );
            if last_emit_stage != "privacy" {
                last_emit_stage = "privacy".into();
                last_emit_app.clear();
                last_tick_emit_mono = now_mono;
                let tick = live_tick(&app);
                let _ = app.emit(events::SCREEN_RECORD_TICK, &tick);
            }
        } else {
            let app_row = if let Some(c) = app_cache.get(&sample.exe_key) {
                Some(c.clone())
            } else {
                let icon_rel = sample
                    .exe_path
                    .as_deref()
                    .and_then(|p| clipboard::app_icon(&app, p));
                let dom_color = icon_rel.as_deref().and_then(|rel| {
                    let img = imaging::load(&st.paths.abs(rel)).ok()?;
                    let [red, green, blue] = imaging::header_color(&img)?;
                    Some(format!("#{red:02x}{green:02x}{blue:02x}"))
                });
                let default_stage = rules::infer_default_stage(&sample.exe_key);
                let exe_path_str = sample
                    .exe_path
                    .as_ref()
                    .map(|p| p.to_string_lossy().into_owned());

                match st.db.with(|c| {
                    repo::upsert_app(
                        c,
                        &UpsertAppParams {
                            exe_key: &sample.exe_key,
                            display_name: &sample.display_name,
                            exe_path: exe_path_str.as_deref(),
                            icon_rel_path: icon_rel.as_deref(),
                            dominant_color: dom_color.as_deref(),
                            default_stage,
                        },
                    )
                }) {
                    Ok(row) => {
                        app_cache.insert(sample.exe_key.clone(), row.clone());
                        Some(row)
                    }
                    Err(err) => {
                        tracing::warn!(exe = %sample.exe_key, "写入屏幕时间应用档案失败：{err}");
                        None
                    }
                }
            };

            let Some(app_row) = app_row else {
                // 应用档案写入失败时建立断点，避免下次恢复后把缺失间隔并入旧会话或沿用旧通话状态（P1-02）
                privacy_gap_broken = true;
                last_privacy_break_ms = seg_end;
                last_companion_ms = seg_end;
                has_active_call = false;
                prev_active_audio_keys.clear();
                last_mono = now_mono;
                last_wall_ms = now_wall;
                continue;
            };

            if app_row.privacy_mode == "ignore" {
                    prev_active = None;
                    // 按 D1 / I2：完全忽略的应用不留活动、不留伴随音轨、不留标题/截图，并阻断前后会话合并
                    privacy_gap_broken = true;
                    last_privacy_break_ms = seg_end;
                    last_companion_ms = seg_end;
                    last_companion_mono = now_mono;
                    has_active_call = false;
                    prev_active_audio_keys.clear();
                    let mut l = r.live.lock();
                    l.current_app = None;
                    l.current_exe = None;
                    l.current_title = None;
                    l.current_stage = "browse".into();
                    l.current_scene = "browse".into();
                    l.is_video_learn = false;
                    drop(l);
                    island_bridge::clear_scene(
                        &app,
                        "browse",
                        r.privacy_blur.load(Ordering::Relaxed),
                        r.is_capture_paused(),
                        cfg.island_sync,
                    );
                } else {
                    // 仅在非 away / 非隐私窗口 / 非 ignore 的活跃态下采集 WASAPI 伴随音频（I1-1）
                    // 直接实时查 DB 获取音频应用 privacy_mode（绝不依赖 app_cache），DB 异常保守跳过；
                    // 合并候选严格要求旧记录 end_ms >= last_privacy_break_ms，杜绝 A→隐私空窗→B→A 跨断点桥接。
                    if now_mono.saturating_duration_since(last_companion_mono)
                        >= Duration::from_secs(COMPANION_EVERY_TICKS)
                    {
                        last_companion_mono = now_mono;
                        let audio_apps = platform::list_active_audio_apps();
                        let mut allowed_audio: Vec<(platform::ActiveAudioApp, Option<i64>)> =
                            Vec::new();
                        for a in audio_apps {
                            if privacy_guard::is_password_manager(&a.exe_key) {
                                continue;
                            }
                            let db_lookup = st.db.with(|c| {
                                use rusqlite::OptionalExtension;
                                let row: Option<(i64, String)> = c
                                    .query_row(
                                        "SELECT id, privacy_mode FROM sr_apps WHERE exe_key = ?1",
                                        [&a.exe_key],
                                        |r| Ok((r.get(0)?, r.get(1)?)),
                                    )
                                    .optional()?;
                                Ok(row)
                            });
                            let app_meta = match db_lookup {
                                Ok(meta) => meta,
                                Err(_) => {
                                    // DB 查询失败时保守跳过，不把查询异常误当成未登记应用放行（I1-1）
                                    continue;
                                }
                            };
                            if app_meta
                                .as_ref()
                                .is_some_and(|(_, pm)| pm == "ignore")
                            {
                                continue;
                            }
                            allowed_audio.push((a, app_meta.map(|(id, _)| id)));
                        }
                        has_active_call = allowed_audio.iter().any(|(a, _)| a.is_call_like);
                        let comp_end = seg_end;
                        let cur_audio_keys: HashSet<String> = allowed_audio
                            .iter()
                            .map(|(a, _)| a.exe_key.clone())
                            .collect();
                        update_companion_silence_breaks(
                            &mut prev_active_audio_keys,
                            cur_audio_keys,
                            &mut audio_silence_breaks,
                            comp_end,
                        );
                        let prev_comp_ms = last_companion_ms;
                        last_companion_ms = comp_end;
                        if !allowed_audio.is_empty() {
                            for (a, app_id) in allowed_audio {
                                let min_end_ms = last_privacy_break_ms.max(
                                    audio_silence_breaks.get(&a.exe_key).copied().unwrap_or(0),
                                );
                                let comp_start = compute_companion_slice_start(
                                    comp_end,
                                    prev_comp_ms,
                                    min_end_ms,
                                );
                                if comp_end <= comp_start {
                                    continue;
                                }
                                let kind = if a.is_call_like { "call" } else { "music" };
                                if let Err(err) = st.db.with(|c| {
                                    repo::record_companion_slice_with_min_end(
                                        c,
                                        comp_start,
                                        comp_end,
                                        kind,
                                        &a.display_name,
                                        app_id,
                                        min_end_ms,
                                    )
                                }) {
                                    tracing::warn!(app = %a.display_name, "写入伴随音轨失败：{err}");
                                    audio_silence_breaks.insert(a.exe_key.clone(), comp_end);
                                }
                            }
                        }
                    }

                    let is_track_only = app_row.privacy_mode == "track_only";
                    let effective_title = if is_track_only { "" } else { sample.title.as_str() };
                    let parsed = rules::parse_window_title(&sample.exe_key, effective_title);
                    // 按 D1 / I1：仅计时应用（track_only）不跑规则分类、不累计规则命中、不归属项目、不记录按键与标题
                    let (
                        effective_stage,
                        effective_project_id,
                        effective_rule_id,
                        effective_rule_ids,
                        is_video_learn,
                    ) = if is_track_only {
                        (app_row.default_stage.clone(), None, None, Vec::new(), false)
                    } else {
                        let outcome = rules::classify(
                            &sample.exe_key,
                            Some(app_row.id),
                            &app_row.default_stage,
                            effective_title,
                            &parsed,
                            &cached_rules,
                            &cached_projects,
                        );
                        (
                            outcome.stage,
                            outcome.project_id,
                            outcome.rule_id,
                            outcome.matched_rule_ids,
                            outcome.is_video_learn,
                        )
                    };
                    let effective_keys_delta = if is_track_only { 0 } else { keys_for_current };
                    let allow_merge = !privacy_gap_broken;

                    let session_write = st.db.with(|c| {
                        let tid = if !is_track_only && !effective_title.is_empty() {
                            Some(repo::upsert_title(
                                c,
                                &TitleDictParams {
                                    app_id: app_row.id,
                                    raw_title: effective_title,
                                    subwindow_name: &parsed.subwindow_name,
                                    domain: parsed.domain.as_deref(),
                                    file_path: parsed.file_path.as_deref(),
                                    git_repo: parsed.git_repo.as_deref(),
                                },
                            )?)
                        } else {
                            None
                        };
                        let sid = repo::record_session_slice_with_merge(
                            c,
                            &SessionSliceInput {
                                start_ms: current_seg_start,
                                end_ms: seg_end,
                                app_id: Some(app_row.id),
                                title_id: tid,
                                stage: &effective_stage,
                                project_id: effective_project_id.as_deref(),
                                rule_id: effective_rule_id,
                                source: "auto",
                                manual_note: None,
                                keystrokes_delta: effective_keys_delta,
                            },
                            allow_merge,
                        )?;
                        // 仅在新会话创建时按会话口径累计规则命中，与重算口径一致（P2-06）
                        if sid.is_some() && sid != last_auto_session_id {
                            bump_session_rev();
                            for rid in &effective_rule_ids {
                                if let Err(err) = repo::increment_rule_hit(c, *rid) {
                                    tracing::warn!(rule_id = *rid, "更新规则命中计数失败：{err}");
                                }
                            }
                        }
                        Ok((tid, sid))
                    });
                    let (title_id, session_id) = match session_write {
                        Ok(pair) => {
                            privacy_gap_broken = false;
                            last_auto_session_id = pair.1;
                            let app_custom_interval = if app_row.custom_enabled {
                                app_row.custom_interval_s.map(|v| v.clamp(1, 300) as u32)
                            } else {
                                None
                            };
                            if has_fg_hook && !r.is_capture_paused() {
                                if let Some(custom_s) = app_custom_interval {
                                    let tight_step = Duration::from_secs(u64::from(custom_s.clamp(1, 3)));
                                    next_tick_deadline = next_tick_deadline.min(now_mono + tight_step);
                                }
                            }
                            prev_active = Some(PrevActiveSegment {
                                hwnd: sample.hwnd,
                                exe_key: sample.exe_key.clone(),
                                raw_title: sample.title.clone(),
                                app_id: app_row.id,
                                title_id: pair.0,
                                stage: effective_stage.clone(),
                                project_id: effective_project_id.clone(),
                                rule_id: effective_rule_id,
                                is_track_only,
                                custom_interval_s: app_custom_interval,
                            });
                            pair
                        }
                        Err(err) => {
                            // 核心会话写入失败时保留断点、可见告警且不推进内存汇总或触发孤立抓帧（P3-04）
                            tracing::warn!(app = %app_row.display_name, "写入前台活动会话失败：{err}");
                            privacy_gap_broken = true;
                            last_privacy_break_ms = seg_end;
                            last_mono = now_mono;
                            last_wall_ms = now_wall;
                            continue;
                        }
                    };

                    let is_private_window = privacy_guard::check_capture_allowed(
                        &app_row.exe_key,
                        &sample.title,
                        &app_row.privacy_mode,
                        cfg.skip_private_windows,
                    )
                    .is_err();

                    // Phase 2: 非阻塞投递视觉回溯抓帧至独立 `screen-record-visual` 线程（P1-01 / B3），
                    // 本地 OCR / 编码耗时绝不再拖慢 1 秒计时主线程或引发假 away
                    if !is_track_only && !r.is_capture_paused() && !sample.is_own_process {
                        visual.try_schedule(
                            &app,
                            CaptureJob {
                                app_row: app_row.clone(),
                                hwnd: sample.hwnd,
                                session_id,
                                title_id,
                                raw_title: sample.title.clone(),
                                subwindow_name: parsed.subwindow_name.clone(),
                                domain: parsed.domain.clone(),
                                kpm,
                                requested_mono: now_mono,
                                policy_gen: visual.current_policy_gen(),
                            },
                        );
                    }

                    // 8 大灵动岛场景映射
                    let scene = if is_private_window && !is_track_only {
                        "privacy"
                    } else if has_active_call {
                        "call"
                    } else if is_video_learn {
                        "video_learn"
                    } else if effective_stage == "distract" {
                        "distract"
                    } else if effective_stage == "flow" {
                        "flow"
                    } else if effective_stage == "create" {
                        "create"
                    } else {
                        "browse"
                    };

                    let return_app_name = {
                        let mut l = r.live.lock();
                        if l.current_stage != effective_stage {
                            l.stage_started_ms = seg_start;
                        }
                        l.current_app = Some(app_row.display_name.clone());
                        l.current_exe = Some(sample.exe_key.clone());
                        l.current_title = if is_track_only {
                            None
                        } else {
                            Some(parsed.subwindow_name.clone())
                        };
                        l.current_stage = effective_stage.clone();
                        l.current_scene = scene.to_string();
                        l.is_video_learn = is_video_learn;
                        if matches!(effective_stage.as_str(), "flow" | "create")
                            && !sample.is_own_process
                        {
                            l.last_flow_hwnd = sample.hwnd;
                            l.last_flow_exe = Some(sample.exe_key.clone());
                            l.last_flow_app_name = Some(app_row.display_name.clone());
                        }
                        l.last_flow_app_name.clone()
                    };

                    // Phase 3: 向灵动岛桥接器上报观察（3 秒防抖 + 状态跃迁定向推送）
                    // 仅跨日或每 5 秒查一次轻量 `query_day_stage_totals`（绝不每秒扫描 `sr_frames` 全表体积，P2-01），中间 tick 按增量更新
                    let day_key = repo::today_day_key();
                    let need_totals_refresh = cached_totals_day != day_key
                        || last_totals_sync_mono
                            .is_none_or(|t| now_mono.saturating_duration_since(t) >= Duration::from_secs(5));
                    if need_totals_refresh {
                        match st.db.with(|c| repo::query_day_stage_totals(c, &day_key)) {
                            Ok((totals, focus_pct)) => {
                                cached_totals_day = day_key.clone();
                                cached_active_ms = totals.active_ms;
                                cached_focus_ms = totals.flow_ms + totals.create_ms;
                                cached_distract_ms = totals.distract_ms;
                                cached_focus_pct = focus_pct;
                                last_totals_sync_mono = Some(now_mono);
                            }
                            Err(err) => {
                                tracing::warn!("刷新当日分期总计失败：{err}");
                            }
                        }
                    } else {
                        cached_active_ms = cached_active_ms.saturating_add(step_ms);
                        if matches!(effective_stage.as_str(), "flow" | "create") {
                            cached_focus_ms = cached_focus_ms.saturating_add(step_ms);
                        } else if effective_stage == "distract" {
                            cached_distract_ms = cached_distract_ms.saturating_add(step_ms);
                        }
                        cached_focus_pct = if cached_active_ms > 0 {
                            ((cached_focus_ms as f64 / cached_active_ms as f64) * 100.0)
                                .clamp(0.0, 100.0)
                        } else {
                            0.0
                        };
                    }
                    let today_active_ms = cached_active_ms;
                    let today_focus_ms = cached_focus_ms;
                    let today_distract_ms = cached_distract_ms;
                    let today_focus_pct = cached_focus_pct;

                    // 同步热缓存到 LiveState，供 `live_tick(&app)` 零查库复用（B2）
                    {
                        let rev = r.session_rev.load(Ordering::Acquire);
                        let mut l = r.live.lock();
                        l.cached_totals_day = day_key;
                        l.cached_active_ms = today_active_ms;
                        l.cached_focus_pct = today_focus_pct;
                        l.cached_totals_at_ms = now_wall;
                        l.cached_totals_rev = rev;
                    }

                    let drift_nudge_ms = if cfg.drift_nudge_mins == 0 {
                        0
                    } else {
                        i64::from(cfg.drift_nudge_mins.clamp(3, 60)) * 60_000
                    };

                    island_bridge::observe_and_maybe_emit(
                        &app,
                        &SceneObservation {
                            raw_scene: scene,
                            app_name: &app_row.display_name,
                            exe_key: &app_row.exe_key,
                            subwindow_name: if is_track_only {
                                ""
                            } else {
                                &parsed.subwindow_name
                            },
                            domain: if is_track_only {
                                None
                            } else {
                                parsed.domain.as_deref()
                            },
                            stage: &effective_stage,
                            return_app_name: return_app_name.as_deref(),
                            today_active_ms,
                            today_focus_ms,
                            today_distract_ms,
                            today_focus_pct,
                            focus_goal_ms: i64::from(cfg.daily_focus_goal_mins.max(30)) * 60_000,
                            distract_budget_ms: i64::from(cfg.daily_distract_budget_mins.max(10))
                                * 60_000,
                            drift_nudge_ms,
                            privacy_shield: is_private_window && !is_track_only,
                            privacy_blur: r.privacy_blur.load(Ordering::Relaxed),
                            capture_paused: r.is_capture_paused(),
                            island_sync_enabled: cfg.island_sync,
                        },
                    );

                    if last_emit_stage != effective_stage
                        || last_emit_app != app_row.display_name
                        || now_mono.saturating_duration_since(last_tick_emit_mono) >= Duration::from_secs(5)
                    {
                        last_emit_stage = effective_stage;
                        last_emit_app = app_row.display_name;
                        last_tick_emit_mono = now_mono;
                        // 仅在主窗口或屏幕时间窗口可见时才广播实时心跳，避免纯后台驻留期间反复序列化 IPC
                        let has_live_subscriber = [
                            crate::wm::MAIN,
                            window::WINDOW,
                            window::SIMPLE_WINDOW,
                        ]
                        .iter()
                        .any(|lbl| {
                            app.get_webview_window(lbl)
                                .and_then(|w| w.is_visible().ok())
                                .unwrap_or(false)
                        });
                        if has_live_subscriber {
                            let tick = live_tick(&app);
                            let _ = app.emit(events::SCREEN_RECORD_TICK, &tick);
                        }
                    }
                }
        }

        // 应用隐私/别名变更已通过 app_cache_gen 显式失效；仅在缓存条目数超限时按上限重置，
        // 避免每 15 秒无条件清空导致前台应用图标反复 PNG 解码与重复 upsert_app 写库
        if app_cache.len() > 256
            && now_mono.saturating_duration_since(last_cache_clear_mono) >= Duration::from_secs(60)
        {
            last_cache_clear_mono = now_mono;
            app_cache.clear();
        }

        // 每 5 分钟异步触发后台自动动态归纳（脱离主计时线程，绝不在计时循环内同步进入 DB 规划，P1-01 / P1-10）
        if now_mono.saturating_duration_since(last_dynamics_mono) >= Duration::from_secs(300)
            && cfg.auto_summarize
            && cfg.allow_ai_moments
            && dynamics::effective_moments_model_spec(&app).is_some()
        {
            last_dynamics_mono = now_mono;
            let app_dyn = app.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(err) = dynamics::start_auto_batch_run(app_dyn) {
                    tracing::warn!("自动后台动态归纳启动失败：{err}");
                }
            });
        }

        last_mono = now_mono;
        last_wall_ms = now_wall;
    }
}

// ───────────────────────── 对外查询 / 写入门面 ─────────────────────────

pub fn query_day_overview(app: &AppHandle, day_key: Option<&str>) -> AppResult<DayOverview> {
    let dk = day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    state(app).db.with_read(|c| repo::query_day_overview(c, &dk))
}

pub fn query_week_overview(app: &AppHandle, end_day_key: Option<&str>) -> AppResult<WeekOverview> {
    let dk = end_day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    state(app).db.with_read(|c| repo::query_week_overview(c, &dk))
}

pub fn query_month_overview(app: &AppHandle, year: i32, month: u32) -> AppResult<MonthOverview> {
    state(app)
        .db
        .with_read(|c| repo::query_month_overview(c, year, month))
}

pub fn query_sidebar_summary(app: &AppHandle, day_key: Option<&str>) -> AppResult<SidebarSummary> {
    let dk = day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    let r = rt();
    let (cur_app, cur_stage) = {
        let l = r.live.lock();
        (l.current_app.clone(), Some(l.current_stage.clone()))
    };
    state(app).db.with(|c| {
        let gen = r.frames_bytes_gen.load(Ordering::SeqCst);
        let cached_bytes = {
            let guard = r.frames_bytes_cache.lock();
            match *guard {
                Some((cached_gen, bytes)) if cached_gen == gen => Some(bytes),
                _ => None,
            }
        };
        let summary = repo::query_sidebar_summary_with_frame_bytes(
            c,
            &dk,
            cur_app,
            cur_stage,
            r.enabled.load(Ordering::Relaxed),
            r.is_capture_paused(),
            r.privacy_blur.load(Ordering::Relaxed),
            cached_bytes,
        )?;
        if cached_bytes.is_none() {
            *r.frames_bytes_cache.lock() = Some((gen, summary.frame_bytes));
        }
        Ok(summary)
    })
}

pub fn query_apps_summary(app: &AppHandle, day_key: Option<&str>) -> AppResult<Vec<AppCardSummary>> {
    let dk = day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    state(app).db.with_read(|c| repo::query_apps_summary(c, &dk))
}

pub fn query_app_detail(
    app: &AppHandle,
    app_id: i64,
    day_key: Option<&str>,
    range_days: i64,
) -> AppResult<AppDetailReport> {
    let dk = day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    state(app)
        .db
        .with_read(|c| repo::query_app_detail(c, app_id, &dk, range_days))
}

pub fn query_day_frames(
    app: &AppHandle,
    day_key: Option<&str>,
    app_id: Option<i64>,
    filter: &str,
    newest_first: bool,
    limit: i64,
    offset: i64,
) -> AppResult<DayFramesSnapshot> {
    let dk = day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    state(app).db.with_read(|c| {
        repo::query_day_frames_page(c, &dk, app_id, filter, newest_first, limit, offset)
    })
}

pub fn search_frames(
    app: &AppHandle,
    query: &str,
    app_id: Option<i64>,
    day_key: Option<&str>,
    starred_only: bool,
    limit: i64,
) -> AppResult<Vec<SrFrameItem>> {
    state(app)
        .db
        .with_read(|c| repo::search_frames_fts(c, query, app_id, day_key, starred_only, limit))
}

pub fn list_replay_frames(
    app: &AppHandle,
    end_day_key: Option<&str>,
    range_days: i64,
    app_id: Option<i64>,
) -> AppResult<Vec<SrFrameItem>> {
    let dk = end_day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    let end_date = repo::parse_day_key(&dk)?;
    let start_date = end_date - ChronoDuration::days(range_days.clamp(1, 30) - 1);
    let (start_ms, _) = repo::local_day_bounds(&start_date.format("%Y-%m-%d").to_string())?;
    let (_, end_ms) = repo::local_day_bounds(&dk)?;
    state(app)
        .db
        .with(|c| repo::list_frames_in_range_sampled(c, start_ms, end_ms, app_id, 800))
}

pub fn export_replay_gif(
    app: &AppHandle,
    rel_paths: &[String],
    fps: u16,
) -> AppResult<String> {
    let st = state(app);
    let out_dir = st.paths.root().join("screen_record").join("exports");
    let file_name = format!("replay-{}.gif", chrono::Local::now().format("%Y%m%d-%H%M%S-%3f"));
    let out_path: PathBuf = out_dir.join(file_name);
    capture_worker::export_replay_gif(app, rel_paths, fps, &out_path)?;
    Ok(out_path.to_string_lossy().into_owned())
}

pub fn delete_app_frames(app: &AppHandle, app_id: i64) -> AppResult<usize> {
    let _maint_guard = storage_stats::lock_maintenance();
    let st = state(app);
    let cfg = st.screen_record_settings();
    // 单事务删 FTS + 删 sr_frames + 登记待删文件，崩溃或文件短暂被占用时由 pending_unlinks 自动回收（B6 / I5）
    let (count, deleted_ids, queued): (usize, Vec<i64>, Vec<(String, PathBuf)>) = st.db.with(|c| {
        let tx = c.unchecked_transaction()?;
        let items: Vec<(i64, String)> = {
            let mut stmt = tx.prepare("SELECT id, rel_path FROM sr_frames WHERE app_id = ?1")?;
            let rows = stmt.query_map([app_id], |r| Ok((r.get(0)?, r.get(1)?)))?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        let mut pending = Vec::new();
        let mut ids = Vec::with_capacity(items.len());
        for (id, rel) in &items {
            ids.push(*id);
            crate::storage::fts_delete(&tx, "sr_frames_fts", *id)?;
            let abs = storage_stats::resolve_frame_abs_path(&st.paths, &cfg, rel);
            // 一律登记待删队列，防止自定义目录暂时离线时删库后永久丢弃文件追踪（Important 3）
            let key = storage_stats::enqueue_pending_unlink_tx(&tx, &abs)?;
            pending.push((key, abs));
        }
        tx.execute("DELETE FROM sr_frames WHERE app_id = ?1", [app_id])?;
        tx.commit()?;
        if !items.is_empty() {
            invalidate_frame_bytes_cache();
        }
        Ok((items.len(), ids, pending))
    })?;

    thumbs::remove_thumbs_for_frames(&st.paths, &deleted_ids);

    let mut deferred = 0usize;
    for (key, abs) in queued {
        if storage_stats::try_unlink_and_clear_key(&st.db, &key, &abs).is_err() {
            deferred += 1;
        }
    }
    if deferred > 0 {
        tracing::warn!(
            app_id,
            deferred,
            "删除应用截图时有部分文件正被占用，已登记待删队列将自动回收"
        );
    }
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("frames"));
    Ok(count)
}

pub fn delete_frame(app: &AppHandle, frame_id: i64) -> AppResult<bool> {
    let _maint_guard = storage_stats::lock_maintenance();
    let st = state(app);
    let cfg = st.screen_record_settings();
    // 单事务删 FTS + 删 sr_frames + 登记待删文件，先提交 DB 再删文件，绝不出现删文件后 DB 失败丢图（B6 / I5）
    let pending_opt: Option<Option<(String, PathBuf)>> = st.db.with(|c| {
        let tx = c.unchecked_transaction()?;
        let rel: Option<String> = tx
            .query_row(
                "SELECT rel_path FROM sr_frames WHERE id = ?1",
                [frame_id],
                |r| r.get(0),
            )
            .ok();
        let Some(rel) = rel else {
            return Ok(None);
        };
        crate::storage::fts_delete(&tx, "sr_frames_fts", frame_id)?;
        let changed = tx.execute("DELETE FROM sr_frames WHERE id = ?1", [frame_id])?;
        if changed == 0 {
            return Ok(None);
        }
        let abs = storage_stats::resolve_frame_abs_path(&st.paths, &cfg, &rel);
        // 一律登记待删队列，防止自定义目录暂时离线时删库后丢失原图清理追踪（Important 3）
        let key = storage_stats::enqueue_pending_unlink_tx(&tx, &abs)?;
        let queued = Some((key, abs));
        tx.commit()?;
        invalidate_frame_bytes_cache();
        Ok(Some(queued))
    })?;

    let Some(queued) = pending_opt else {
        return Ok(false);
    };
    thumbs::remove_thumbs_for_frame(&st.paths, frame_id);
    if let Some((key, abs)) = queued {
        if let Err(err) = storage_stats::try_unlink_and_clear_key(&st.db, &key, &abs) {
            tracing::warn!(
                frame_id,
                "已删除截帧记录，文件正被占用已加入待删队列自动回收：{err}"
            );
        }
    }
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("frames"));
    Ok(true)
}

/// 原子批量删除一组活动会话及其关联截帧：
/// 按 `MAINT_LOCK -> CAPTURE_COMMIT_GATE -> SQLite 单事务` 锁序执行，避免删会话期间新帧写入成为孤儿帧，
/// 并一次性批量清理缩略图与磁盘原图，避免逐帧删表造成的 O(M×T) 目录扫盘与事件风暴。
pub fn delete_sessions_and_frames(app: &AppHandle, session_ids: &[i64]) -> AppResult<usize> {
    if session_ids.is_empty() {
        return Ok(0);
    }
    let mut unique_sids: Vec<i64> = session_ids.to_vec();
    unique_sids.sort_unstable();
    unique_sids.dedup();

    let _maint_guard = storage_stats::lock_maintenance();
    let st = state(app);
    let cfg = st.screen_record_settings();

    let (deleted_sessions, deleted_frame_ids, queued): (usize, Vec<i64>, Vec<(String, PathBuf)>) = {
        let _commit_gate = capture_worker::lock_capture_commit_gate();
        st.db.with(|c| {
            let tx = c.unchecked_transaction()?;
            let mut items: Vec<(i64, String)> = Vec::new();
            let mut seen_fids: std::collections::HashSet<i64> = std::collections::HashSet::new();
            {
                let mut stmt = tx.prepare("SELECT id, rel_path FROM sr_frames WHERE session_id = ?1")?;
                for &sid in &unique_sids {
                    let rows = stmt.query_map([sid], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
                    for pair in rows {
                        let (fid, rel) = pair?;
                        if seen_fids.insert(fid) {
                            items.push((fid, rel));
                        }
                    }
                }
            }
            let mut pending = Vec::with_capacity(items.len());
            let mut frame_ids = Vec::with_capacity(items.len());
            for (fid, rel) in &items {
                frame_ids.push(*fid);
                crate::storage::fts_delete(&tx, "sr_frames_fts", *fid)?;
                let abs = storage_stats::resolve_frame_abs_path(&st.paths, &cfg, rel);
                let key = storage_stats::enqueue_pending_unlink_tx(&tx, &abs)?;
                pending.push((key, abs));
            }
            for &sid in &unique_sids {
                tx.execute("DELETE FROM sr_frames WHERE session_id = ?1", [sid])?;
            }
            let mut count = 0usize;
            for &sid in &unique_sids {
                count += tx.execute("DELETE FROM sr_sessions WHERE id = ?1", [sid])?;
            }
            simple_mode::cleanup_deleted_sessions(&tx, &unique_sids)?;
            tx.commit()?;
            if !frame_ids.is_empty() {
                invalidate_frame_bytes_cache();
            }
            Ok((count, frame_ids, pending))
        })?
    };

    if !deleted_frame_ids.is_empty() {
        thumbs::remove_thumbs_for_frames(&st.paths, &deleted_frame_ids);
    }
    let mut deferred = 0usize;
    for (key, abs) in queued {
        if storage_stats::try_unlink_and_clear_key(&st.db, &key, &abs).is_err() {
            deferred += 1;
        }
    }
    if deferred > 0 {
        tracing::warn!(
            deferred,
            "删除活动时刻时有部分截图文件正被占用，已登记待删队列将自动回收"
        );
    }
    bump_session_rev();
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, None::<&str>);
    Ok(deleted_sessions)
}

pub fn insert_manual_session(app: &AppHandle, input: ManualSessionInput) -> AppResult<i64> {
    let id = state(app)
        .db
        .with(|c| repo::insert_manual_session(c, &input))?;
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("sessions"));
    Ok(id)
}

pub fn list_projects(app: &AppHandle) -> AppResult<Vec<SrProject>> {
    state(app).db.with(|c| repo::list_projects(c))
}

pub fn upsert_project(app: &AppHandle, input: UpsertProjectInput) -> AppResult<SrProject> {
    let proj = state(app).db.with(|c| repo::upsert_project(c, &input))?;
    invalidate_rules_projects_cache();
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("projects"));
    Ok(proj)
}

pub fn delete_project(app: &AppHandle, id: &str) -> AppResult<bool> {
    let ok = state(app).db.with(|c| repo::delete_project(c, id))?;
    if ok {
        invalidate_rules_projects_cache();
    }
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("projects"));
    Ok(ok)
}

pub fn list_rules(app: &AppHandle) -> AppResult<Vec<SrRule>> {
    state(app).db.with(|c| repo::list_rules(c))
}

pub fn create_rule(app: &AppHandle, input: UpsertRuleInput) -> AppResult<SrRule> {
    let rule = state(app).db.with(|c| {
        let r = repo::create_rule(c, &input)?;
        let _ = repo::reclassify_recent_sessions(c, 7);
        Ok(r)
    })?;
    invalidate_rules_projects_cache();
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("rules"));
    Ok(rule)
}

pub fn toggle_rule(app: &AppHandle, id: i64, enabled: bool) -> AppResult<bool> {
    let ok = state(app).db.with(|c| {
        let changed = repo::toggle_rule(c, id, enabled)?;
        if changed {
            let _ = repo::reclassify_recent_sessions(c, 7);
        }
        Ok(changed)
    })?;
    if ok {
        invalidate_rules_projects_cache();
    }
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("rules"));
    Ok(ok)
}

pub fn delete_rule(app: &AppHandle, id: i64) -> AppResult<bool> {
    let ok = state(app).db.with(|c| {
        let changed = repo::delete_rule(c, id)?;
        if changed {
            let _ = repo::reclassify_recent_sessions(c, 7);
        }
        Ok(changed)
    })?;
    if ok {
        invalidate_rules_projects_cache();
    }
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("rules"));
    Ok(ok)
}

pub fn reclassify_recent_sessions(app: &AppHandle, days: i64) -> AppResult<usize> {
    let count = state(app)
        .db
        .with(|c| repo::reclassify_recent_sessions(c, days))?;
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("rules"));
    Ok(count)
}

pub fn upsert_calendar_event(
    app: &AppHandle,
    input: UpsertCalendarEventInput,
) -> AppResult<SrCalendarEvent> {
    let ev = state(app)
        .db
        .with(|c| repo::upsert_calendar_event(c, &input))?;
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("sessions"));
    Ok(ev)
}

pub fn delete_calendar_event(app: &AppHandle, id: &str) -> AppResult<bool> {
    let ok = state(app)
        .db
        .with(|c| repo::delete_calendar_event(c, id))?;
    if ok {
        let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("sessions"));
    }
    Ok(ok)
}

/// 一键复制回溯截帧原图到系统剪贴板（供 Lightbox 生产力动作使用）。
pub fn copy_frame_image(app: &AppHandle, frame_id: i64) -> AppResult<()> {
    let st = state(app);
    let cfg = st.screen_record_settings();
    let frame = st.db.with(|c| repo::assert_frame_export_ready(c, frame_id))?;
    let abs = storage_stats::resolve_frame_abs_path(&st.paths, &cfg, &frame.rel_path);
    if !abs.is_file() {
        return Err(AppError::msg("截帧图片文件不存在"));
    }
    let bytes = std::fs::read(&abs)?;
    let img = image::load_from_memory(&bytes)
        .map_err(|e| AppError::msg(format!("解码截帧图片失败：{e}")))?
        .to_rgba8();
    let payload = platform::ClipboardPayload::Image {
        image: img,
        png: None,
    };
    clipboard::write_own(app, &payload, None)
}

/// 一键将当前视觉回溯截帧（图片 + OCR 文字）生成一张 ClipFlow 桌面便签并立即弹出。
pub fn frame_to_note(app: &AppHandle, frame_id: i64) -> AppResult<NoteItem> {
    let st = state(app);
    let cfg = st.screen_record_settings();
    let frame = st.db.with(|c| repo::assert_frame_export_ready(c, frame_id))?;
    let abs = storage_stats::resolve_frame_abs_path(&st.paths, &cfg, &frame.rel_path);
    if !abs.is_file() {
        return Err(AppError::msg("截帧图片文件不存在"));
    }
    let ext = abs
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .filter(|e| matches!(e.as_str(), "jpg" | "jpeg" | "png" | "webp"))
        .unwrap_or_else(|| "jpg".into());
    let note_rel = st.paths.new_rel_file("notes", &ext)?;
    let note_abs = st.paths.abs(&note_rel);
    std::fs::copy(&abs, &note_abs)?;

    let clock = chrono::TimeZone::timestamp_millis_opt(&chrono::Local, frame.ts_ms)
        .single()
        .map(|dt| dt.format("%m-%d %H:%M").to_string())
        .unwrap_or_default();
    let title = format!("{} · {}", frame.app_name, clock);
    let alt_clean = frame
        .subwindow_name
        .replace(['[', ']', '(', ')', '|', '\r', '\n'], " ");
    let alt: String = alt_clean.trim().chars().take(40).collect();
    let alt_label = if alt.is_empty() { "screen" } else { &alt };

    let mut body = format!("![{alt_label}](clipflow-note://{note_rel})");
    if !frame.subwindow_name.trim().is_empty() {
        body.push_str(&format!("\n\n**{}**", frame.subwindow_name.trim()));
        if let Some(dom) = frame.domain.as_deref().filter(|d| !d.is_empty()) {
            body.push_str(&format!(" (`{dom}`)"));
        }
    }
    let ocr_trim = frame.ocr_text.trim();
    if !ocr_trim.is_empty() {
        let excerpt: String = ocr_trim.chars().take(800).collect();
        body.push_str("\n\n");
        body.push_str(&excerpt);
    }

    let note = crate::notes::quick_create(app, Some(title), Some(body), None, true, None)?;
    // 写入截帧来源回链，使便签角落可直接跳回该录屏时刻
    let mut appearance = note
        .appearance
        .clone()
        .unwrap_or_else(|| serde_json::json!({ "version": 1 }));
    if let Some(obj) = appearance.as_object_mut() {
        obj.insert("version".into(), serde_json::json!(1));
        obj.insert(
            "sourceFrame".into(),
            serde_json::json!({
                "frameId": frame.id,
                "tsMs": frame.ts_ms,
                "appName": frame.app_name,
                "relPath": note_rel,
            }),
        );
    }
    let updated = st.db.with(|c| {
        crate::storage::notes::update_checked(
            c,
            &crate::storage::notes::UpdateNoteInput {
                id: note.id.clone(),
                expected_revision: Some(note.revision),
                appearance: Some(appearance),
                ..Default::default()
            },
        )
    });
    Ok(updated.map(|(n, _)| n).unwrap_or(note))
}

pub fn update_app_config(app: &AppHandle, input: UpdateAppConfigInput) -> AppResult<SrApp> {
    // 经由共享 CAPTURE_COMMIT_GATE（统一锁序 gate -> DB）更新隐私模式并同步作废在途任务，彻底消除“授权读取与写盘之间”的竞态（R2 / B3）
    let row = {
        let _commit_gate = capture_worker::lock_capture_commit_gate();
        let updated = state(app)
            .db
            .with(|c| repo::update_app_config(c, &input))?;
        let r = rt();
        r.app_cache_gen.fetch_add(1, Ordering::SeqCst);
        if let Some(v) = r.visual.lock().as_ref() {
            v.invalidate_pending();
        }
        updated
    };
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("apps"));
    Ok(row)
}

pub fn reclassify_session(
    app: &AppHandle,
    session_id: i64,
    stage: Option<&str>,
    project_id: Option<Option<&str>>,
) -> AppResult<bool> {
    let ok = state(app)
        .db
        .with(|c| repo::reclassify_session(c, session_id, stage, project_id))?;
    bump_session_rev();
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("sessions"));
    Ok(ok)
}

pub fn read_memory_md(app: &AppHandle) -> AppResult<String> {
    memory_store::read_memory(&state(app).paths)
}

pub fn write_memory_md(app: &AppHandle, content: &str) -> AppResult<String> {
    let saved = memory_store::write_memory(&state(app).paths, content)?;
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("life"));
    Ok(saved)
}

/// 灵动岛「不算分心」一键纠偏：立即写入持久化正向规则 + 追加到 `Memory.md`，后续不再打扰。
pub fn island_mark_not_drift(
    app: &AppHandle,
    match_kind: &str,
    pattern: &str,
    label: &str,
) -> AppResult<SrRule> {
    let rule = state(app).db.with(|c| {
        let r = repo::create_rule(
            c,
            &UpsertRuleInput {
                match_kind: match_kind.to_string(),
                pattern: pattern.to_string(),
                app_id: None,
                target_stage: Some("create".into()),
                target_project_id: None,
                priority: Some(20),
                origin: Some("island_not_drift".into()),
            },
        )?;
        let _ = repo::reclassify_recent_sessions(c, 7);
        Ok(r)
    })?;
    let _ = memory_store::append_not_drift_note(&state(app).paths, label);
    invalidate_rules_projects_cache();
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("rules"));
    Ok(rule)
}

pub fn island_state() -> Option<IslandScreenTimePayload> {
    island_bridge::latest_payload()
}

pub fn list_events(
    app: &AppHandle,
    day_key: Option<&str>,
    window_mins: i64,
    force_rebuild: bool,
) -> AppResult<Vec<SrEventItem>> {
    let dk = day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    state(app)
        .db
        .with(|c| repo::list_events_for_day(c, &dk, window_mins, force_rebuild))
}

pub fn export_standup_md(app: &AppHandle, day_key: Option<&str>) -> AppResult<String> {
    let dk = day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    state(app)
        .db
        .with(|c| repo::generate_markdown_standup(c, &dk))
}

pub fn ask_memory(
    app: &AppHandle,
    question: &str,
    day_key: Option<&str>,
) -> AppResult<AskMemoryReply> {
    state(app)
        .db
        .with(|c| repo::answer_memory_question(c, question, day_key))
}

#[cfg(test)]
mod stage1_tests {
    use crate::settings::Settings;
    use crate::storage::screen_record::{self as repo, InsertFrameParams, UpsertAppParams};
    use crate::storage::Db;

    #[test]
    fn stage1_settings_defaults_and_drift_nudge_zero_preserved() {
        let mut s = Settings::default();
        assert_eq!(s.screen_record.ocr_upgrade_mode, "local_only");
        assert!(!s.mcp.allow_screen_memory);

        s.screen_record.drift_nudge_mins = 0;
        let sanitized = s.sanitized();
        assert_eq!(
            sanitized.screen_record.drift_nudge_mins, 0,
            "drift_nudge_mins = 0 must remain disabled instead of clamping to 3"
        );
    }

    #[test]
    fn capture_only_queries_exclude_track_only_and_ignored_apps() {
        let db = Db::open_in_memory().unwrap();
        db.with(|c| {
            let cap_app = repo::upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: "code.exe",
                    display_name: "VS Code",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "flow",
                },
            )?;
            let priv_app = repo::upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: "bank.exe",
                    display_name: "BankApp",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "browse",
                },
            )?;
            c.execute(
                "UPDATE sr_apps SET privacy_mode = 'track_only' WHERE id = ?1",
                [priv_app.id],
            )?;

            repo::insert_frame(
                c,
                &InsertFrameParams {
                    ts_ms: 1_765_500_000_000,
                    session_id: None,
                    app_id: cap_app.id,
                    title_id: None,
                    rel_path: "screen_record/2026-12-12/a.webp",
                    width: 1280,
                    height: 720,
                    bytes: 1000,
                    dhash_hex: "aa",
                    ocr_text: "unique_token_alpha",
                    ocr_blocks_json: None,
                    redactions_json: None,
                    kpm: 0,
                    fts_extra: "VS Code",
                },
            )?;
            repo::insert_frame(
                c,
                &InsertFrameParams {
                    ts_ms: 1_765_500_010_000,
                    session_id: None,
                    app_id: priv_app.id,
                    title_id: None,
                    rel_path: "screen_record/2026-12-12/b.webp",
                    width: 1280,
                    height: 720,
                    bytes: 1000,
                    dhash_hex: "bb",
                    ocr_text: "unique_token_alpha secret_bank_balance",
                    ocr_blocks_json: None,
                    redactions_json: None,
                    kpm: 0,
                    fts_extra: "BankApp",
                },
            )?;

            let hits = repo::search_frames_fts_capture_only(
                c,
                "unique_token_alpha",
                None,
                None,
                false,
                10,
            )?;
            assert_eq!(hits.len(), 1);
            assert_eq!(hits[0].app_id, cap_app.id);

            let range = repo::list_frames_in_range_capture_only(
                c,
                1_765_499_000_000,
                1_765_501_000_000,
                None,
                10,
            )?;
            assert_eq!(range.len(), 1);
            assert_eq!(range[0].app_id, cap_app.id);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn stage1_legacy_settings_require_explicit_ai_and_cloud_consent() {
        // B1 / D2：模拟老版本 settings.json（含旧 background_slow 与 autoSummarize: true，不含新授权字段）
        let legacy_json = r#"{
            "screenRecord": {
                "ocrUpgradeMode": "background_slow",
                "autoSummarize": true,
                "driftNudgeMins": 0
            },
            "mcp": {
                "enabled": true
            }
        }"#;
        let s: Settings = serde_json::from_str(legacy_json).unwrap();
        let sanitized = s.sanitized();
        assert!(!sanitized.screen_record.allow_cloud_ocr);
        assert!(!sanitized.screen_record.allow_ai_moments);
        assert!(!sanitized.screen_record.allow_ai_assistant);
        assert!(!sanitized.screen_record.allow_ai_life);
        assert!(!sanitized.mcp.allow_screen_memory);
        assert_eq!(sanitized.screen_record.drift_nudge_mins, 0);
        // 即使旧配置写着 background_slow，没有显式 allow_cloud_ocr 也绝不允许联网 OCR
        assert!(!super::ocr_pipeline::cloud_ocr_allowed_for_cfg(
            sanitized.screen_record.allow_cloud_ocr,
            &sanitized.screen_record.ocr_upgrade_mode,
            sanitized.general.offline_mode,
        ));

        // 未知或空 ocr_upgrade_mode 规范化为 local_only
        let mut bad = Settings::default();
        bad.screen_record.ocr_upgrade_mode = "unknown_mode".into();
        assert_eq!(bad.sanitized().screen_record.ocr_upgrade_mode, "local_only");
    }

    #[test]
    fn stage1_privacy_gap_prevents_session_bridging_and_filters_ai_and_mcp_outputs() {
        let db = Db::open_in_memory().unwrap();
        let day_key = "2026-12-12";
        let (day_start, _) = repo::local_day_bounds(day_key).unwrap();
        let t0 = day_start + 10 * 3_600_000;

        db.with(|c| {
            let cap_app = repo::upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: "code.exe",
                    display_name: "VS Code",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "flow",
                },
            )?;
            let priv_app = repo::upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: "bank.exe",
                    display_name: "BankApp",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "browse",
                },
            )?;
            c.execute(
                "UPDATE sr_apps SET privacy_mode = 'track_only' WHERE id = ?1",
                [priv_app.id],
            )?;

            // I2：中间隔着 1 秒隐私窗口（allow_merge = false）时绝不桥接合并为连续会话
            let s1 = repo::record_session_slice_with_merge(
                c,
                &repo::SessionSliceInput {
                    start_ms: t0,
                    end_ms: t0 + 5_000,
                    app_id: Some(cap_app.id),
                    title_id: None,
                    stage: "flow",
                    project_id: None,
                    rule_id: None,
                    source: "auto",
                    manual_note: None,
                    keystrokes_delta: 5,
                },
                true,
            )?;
            let s2 = repo::record_session_slice_with_merge(
                c,
                &repo::SessionSliceInput {
                    start_ms: t0 + 6_000,
                    end_ms: t0 + 11_000,
                    app_id: Some(cap_app.id),
                    title_id: None,
                    stage: "flow",
                    project_id: None,
                    rule_id: None,
                    source: "auto",
                    manual_note: None,
                    keystrokes_delta: 5,
                },
                false,
            )?;
            assert_ne!(s1, s2, "intervening privacy gap must split sessions instead of bridging");

            // 写入一条 track_only 应用会话用于验证 B2 / B3 过滤
            repo::record_session_slice_with_merge(
                c,
                &repo::SessionSliceInput {
                    start_ms: t0 + 20_000,
                    end_ms: t0 + 50_000,
                    app_id: Some(priv_app.id),
                    title_id: None,
                    stage: "browse",
                    project_id: None,
                    rule_id: None,
                    source: "auto",
                    manual_note: None,
                    keystrokes_delta: 0,
                },
                true,
            )?;

            // B2/B3：capture_only 日总览与日报只含 VS Code，完全排除 BankApp
            let ov = repo::query_day_overview_capture_only(c, day_key)?;
            assert_eq!(ov.top_apps.len(), 1);
            assert_eq!(ov.top_apps[0].app_id, cap_app.id);
            let standup = repo::generate_markdown_standup_capture_only(c, day_key)?;
            assert!(standup.contains("VS Code"));
            assert!(!standup.contains("BankApp"));

            // B2：segment_is_capture_clean 对纯 capture 时段返回 true，对包含 track_only 应用的时段返回 false
            let clean_apps = serde_json::to_string(&vec![super::dynamics::SegmentAppShare {
                app_id: Some(cap_app.id),
                exe_key: "code.exe".into(),
                display_name: "VS Code".into(),
                icon_rel_path: None,
                dominant_color: None,
                frames: 0,
                duration_ms: 10_000,
            }])
            .unwrap();
            assert!(super::dynamics::segment_is_capture_clean(
                c,
                t0,
                t0 + 12_000,
                &clean_apps
            ));
            assert!(
                !super::dynamics::segment_is_capture_clean(c, t0, t0 + 60_000, &clean_apps),
                "segment overlapping a track_only session must fail capture-clean check"
            );
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn blocker_gates_cover_backfill_redaction_history_standup_companion_and_settings_merge() {
        // Blocker 1：自然语言补录必须遵守 allow_ai_assistant 与 offline_mode
        assert!(!super::manual_backfill::backfill_ai_allowed(false, false));
        assert!(!super::manual_backfill::backfill_ai_allowed(true, true));
        assert!(super::manual_backfill::backfill_ai_allowed(true, false));

        // Blocker 4：无论自动脱敏开关当前状态如何，未检查帧（redactions_json = None）永远不可外发云端
        assert!(!super::ocr_pipeline::frame_eligible_for_cloud_upload(
            "capture", None
        ));
        assert!(super::ocr_pipeline::frame_eligible_for_cloud_upload(
            "capture",
            Some("[]")
        ));
        assert!(!super::ocr_pipeline::frame_eligible_for_cloud_upload(
            "track_only",
            Some("[]")
        ));

        // Important 4：跨窗口三路合并保留服务端已撤销的云授权与更新过的目录
        let mut srv = serde_json::json!({
            "screenRecord": {
                "allowCloudOcr": false,
                "captureDir": "E:/NewDir",
                "captureIntervalSecs": 3
            }
        });
        let client_base = serde_json::json!({
            "screenRecord": {
                "allowCloudOcr": true,
                "captureDir": "",
                "captureIntervalSecs": 3
            }
        });
        let client_next = serde_json::json!({
            "screenRecord": {
                "allowCloudOcr": true,
                "captureDir": "",
                "captureIntervalSecs": 5
            }
        });
        crate::commands::system::merge_json_three_way(&mut srv, &client_base, &client_next);
        assert_eq!(srv["screenRecord"]["allowCloudOcr"], false);
        assert_eq!(srv["screenRecord"]["captureDir"], "E:/NewDir");
        assert_eq!(srv["screenRecord"]["captureIntervalSecs"], 5);

        // Blocker 2 + Blocker 3 + Important 1 + Suggestion 1
        let db = Db::open_in_memory().unwrap();
        let day_key = "2026-12-12";
        let (day_start, _) = repo::local_day_bounds(day_key).unwrap();
        let t0 = day_start + 14 * 3_600_000;

        db.with(|c| {
            // Suggestion 1：损坏的 apps_json 或空来源绝不能通过 capture-clean
            assert!(!super::dynamics::segment_is_capture_clean(
                c,
                t0,
                t0 + 60_000,
                "{bad-json"
            ));
            assert!(!super::dynamics::segment_is_capture_clean(
                c,
                t0,
                t0 + 60_000,
                "[]"
            ));

            let cap_app = repo::upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: "code.exe",
                    display_name: "VS Code",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "flow",
                },
            )?;
            let priv_app = repo::upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: "bank.exe",
                    display_name: "BankApp",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "browse",
                },
            )?;
            c.execute(
                "UPDATE sr_apps SET privacy_mode = 'track_only' WHERE id = ?1",
                [priv_app.id],
            )?;

            // 混合 15 分钟窗口：5 分钟 VS Code + 10 分钟 BankApp
            repo::record_session_slice(
                c,
                &repo::SessionSliceInput {
                    start_ms: t0,
                    end_ms: t0 + 5 * 60_000,
                    app_id: Some(cap_app.id),
                    title_id: None,
                    stage: "flow",
                    project_id: None,
                    rule_id: None,
                    source: "auto",
                    manual_note: None,
                    keystrokes_delta: 20,
                },
            )?;
            repo::record_session_slice(
                c,
                &repo::SessionSliceInput {
                    start_ms: t0 + 5 * 60_000,
                    end_ms: t0 + 15 * 60_000,
                    app_id: Some(priv_app.id),
                    title_id: None,
                    stage: "browse",
                    project_id: None,
                    rule_id: None,
                    source: "auto",
                    manual_note: None,
                    keystrokes_delta: 0,
                },
            )?;

            let standup = repo::generate_markdown_standup_capture_only(c, day_key)?;
            assert!(standup.contains("VS Code"));
            assert!(!standup.contains("BankApp"));
            assert!(standup.contains("5m"), "standup must exclude BankApp's 10m from active time");
            assert!(!standup.contains("15m"));

            // Blocker 2：历史消息包含（a）11 条截断边界的旧版 `[参考画面 ...]` 问答对、（b）第 7 个超出 UI 截断范围的审计片段被排除、
            // 以及（c）损坏的 evidence_json，均必须整组剔除且不被截断拆散
            let seg7_id: i64 = {
                let priv_apps = serde_json::to_string(&vec![super::dynamics::SegmentAppShare {
                    app_id: Some(priv_app.id),
                    exe_key: "bank.exe".into(),
                    display_name: "BankApp".into(),
                    icon_rel_path: None,
                    dominant_color: None,
                    frames: 0,
                    duration_ms: 60_000,
                }])
                .unwrap();
                c.execute(
                    "INSERT INTO sr_segments (day_key, start_ms, end_ms, status, frame_count, samples_json, apps_json, titles_json, created_at, updated_at)
                     VALUES (?1, ?2, ?3, 'completed', 0, '[]', ?4, '[]', ?5, ?5)",
                    rusqlite::params![day_key, t0 + 300_000, t0 + 360_000, priv_apps, t0],
                )?;
                c.last_insert_rowid()
            };
            let clean_audit = Some(super::assistant::SrAiAuditSources {
                app_ids: vec![cap_app.id],
                segment_ids: Vec::new(),
                frame_ids: Vec::new(),
            });
            let mut msgs: Vec<super::assistant::SrAiMessage> = vec![
                // 索引 0-1（11 条中第 1 组）：旧版拼接 [参考画面 ...] 的 user + 看似无帧的 assistant，先配对剔除后绝不能残留索引 1 的 assistant
                super::assistant::SrAiMessage {
                    id: 1,
                    conv_id: "c1".into(),
                    role: "user".into(),
                    content: "[参考画面 14:00 · BankApp]\nsecret".into(),
                    reasoning: None,
                    evidence: Default::default(),
                    attached_segment: None,
                    model_label: None,
                    created_at: t0,
                    evidence_corrupt: false,
                },
                super::assistant::SrAiMessage {
                    id: 2,
                    conv_id: "c1".into(),
                    role: "assistant".into(),
                    content: "leaked reply from legacy frame".into(),
                    reasoning: None,
                    evidence: super::assistant::SrAiEvidence {
                        audit_sources: clean_audit.clone(),
                        ..Default::default()
                    },
                    attached_segment: None,
                    model_label: None,
                    created_at: t0 + 100,
                    evidence_corrupt: false,
                },
                // 索引 2-3：展示证据截断为空，但完整 audit_sources 中包含第 7 个已排除片段 seg7_id → 整组剔除
                super::assistant::SrAiMessage {
                    id: 3,
                    conv_id: "c1".into(),
                    role: "user".into(),
                    content: "ask about 7th segment".into(),
                    reasoning: None,
                    evidence: Default::default(),
                    attached_segment: None,
                    model_label: None,
                    created_at: t0 + 200,
                    evidence_corrupt: false,
                },
                super::assistant::SrAiMessage {
                    id: 4,
                    conv_id: "c1".into(),
                    role: "assistant".into(),
                    content: "reply citing 7th segment".into(),
                    reasoning: None,
                    evidence: super::assistant::SrAiEvidence {
                        audit_sources: Some(super::assistant::SrAiAuditSources {
                            app_ids: vec![cap_app.id],
                            segment_ids: vec![seg7_id],
                            frame_ids: Vec::new(),
                        }),
                        ..Default::default()
                    },
                    attached_segment: None,
                    model_label: None,
                    created_at: t0 + 300,
                    evidence_corrupt: false,
                },
                // 索引 4-5：evidence_corrupt = true 的损坏记录 → 整组剔除
                super::assistant::SrAiMessage {
                    id: 5,
                    conv_id: "c1".into(),
                    role: "user".into(),
                    content: "corrupt turn".into(),
                    reasoning: None,
                    evidence: Default::default(),
                    attached_segment: None,
                    model_label: None,
                    created_at: t0 + 400,
                    evidence_corrupt: false,
                },
                super::assistant::SrAiMessage {
                    id: 6,
                    conv_id: "c1".into(),
                    role: "assistant".into(),
                    content: "corrupt reply".into(),
                    reasoning: None,
                    evidence: Default::default(),
                    attached_segment: None,
                    model_label: None,
                    created_at: t0 + 500,
                    evidence_corrupt: true,
                },
            ];
            // 补 2 组干净问答 + 当前最新提问（共 11 条消息）
            for k in 0..2_i64 {
                msgs.push(super::assistant::SrAiMessage {
                    id: 7 + k * 2,
                    conv_id: "c1".into(),
                    role: "user".into(),
                    content: format!("clean q{k}"),
                    reasoning: None,
                    evidence: Default::default(),
                    attached_segment: None,
                    model_label: None,
                    created_at: t0 + 600 + k * 200,
                    evidence_corrupt: false,
                });
                msgs.push(super::assistant::SrAiMessage {
                    id: 8 + k * 2,
                    conv_id: "c1".into(),
                    role: "assistant".into(),
                    content: format!("clean a{k}"),
                    reasoning: None,
                    evidence: super::assistant::SrAiEvidence {
                        audit_sources: clean_audit.clone(),
                        ..Default::default()
                    },
                    attached_segment: None,
                    model_label: None,
                    created_at: t0 + 700 + k * 200,
                    evidence_corrupt: false,
                });
            }
            msgs.push(super::assistant::SrAiMessage {
                id: 11,
                conv_id: "c1".into(),
                role: "user".into(),
                content: "clean current question".into(),
                reasoning: None,
                evidence: Default::default(),
                attached_segment: None,
                model_label: None,
                created_at: t0 + 2000,
                evidence_corrupt: false,
            });
            let (clean_hist, _hist_audit) = super::assistant::filter_capture_clean_history(c, &msgs, 11);
            assert_eq!(clean_hist.len(), 5, "only 2 clean pairs + current question should remain");
            assert!(clean_hist.iter().all(|p| !p.text.contains("leaked") && !p.text.contains("7th") && !p.text.contains("corrupt")));
            assert_eq!(clean_hist.last().unwrap().text, "clean current question");

            // I7-1：验证跨 15 分钟窗口的长会话（09:10–09:40）在 capture_only 日报中覆盖全部 3 个时间窗
            let t_long = day_start + 9 * 3_600_000 + 10 * 60_000;
            repo::record_session_slice(
                c,
                &repo::SessionSliceInput {
                    start_ms: t_long,
                    end_ms: t_long + 30 * 60_000,
                    app_id: Some(cap_app.id),
                    title_id: None,
                    stage: "flow",
                    project_id: None,
                    rule_id: None,
                    source: "auto",
                    manual_note: None,
                    keystrokes_delta: 0,
                },
            )?;
            let standup_multi = repo::generate_markdown_standup_capture_only(c, day_key)?;
            assert!(standup_multi.contains("09:00–09:15"));
            assert!(standup_multi.contains("09:15–09:30"));
            assert!(standup_multi.contains("09:30–09:45"));

            // I1-1：伴随音轨 A → 隐私断点 → B → A，即使 B 先恢复写入，A 也不得与断点前的旧记录合并
            let break_ms = t0 + 11_000;
            repo::record_companion_slice_with_min_end(c, t0, t0 + 10_000, "music", "Spotify", None, 0)?;
            repo::record_companion_slice_with_min_end(c, t0 + 12_000, t0 + 14_000, "call", "Zoom", None, break_ms)?;
            repo::record_companion_slice_with_min_end(c, t0 + 15_000, t0 + 25_000, "music", "Spotify", None, break_ms)?;
            let comp_cnt: i64 = c.query_row(
                "SELECT COUNT(*) FROM sr_companion_spans WHERE label = 'Spotify'",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(comp_cnt, 2, "A -> privacy break -> B -> A must never bridge A across break");
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn stage0_query_plans_and_latency_baseline() {
        let db = Db::open_in_memory().unwrap();
        let day_key = "2026-12-12";
        let (day_start, day_end) = repo::local_day_bounds(day_key).unwrap();
        db.with(|c| {
            let app = repo::upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: "code.exe",
                    display_name: "VS Code",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "flow",
                },
            )?;
            for i in 0..200_i64 {
                let s = day_start + i * 60_000;
                repo::record_session_slice_with_merge(
                    c,
                    &repo::SessionSliceInput {
                        start_ms: s,
                        end_ms: s + 45_000,
                        app_id: Some(app.id),
                        title_id: None,
                        stage: "flow",
                        project_id: None,
                        rule_id: None,
                        source: "auto",
                        manual_note: None,
                        keystrokes_delta: 10,
                    },
                    false,
                )?;
                repo::insert_frame(
                    c,
                    &InsertFrameParams {
                        ts_ms: s + 5_000,
                        session_id: None,
                        app_id: app.id,
                        title_id: None,
                        rel_path: &format!("screen_record/2026-12-12/f{i}.webp"),
                        width: 1280,
                        height: 720,
                        bytes: 50_000,
                        dhash_hex: "00",
                        ocr_text: "baseline benchmark token",
                        ocr_blocks_json: None,
                        redactions_json: Some("[]"),
                        kpm: 30,
                        fts_extra: "VS Code",
                    },
                )?;
            }

            // 核验核心按时间范围查询命中索引而非全表扫描
            let mut stmt = c.prepare(
                "EXPLAIN QUERY PLAN SELECT id FROM sr_frames WHERE ts_ms >= ?1 AND ts_ms < ?2",
            )?;
            let frame_plan: Vec<String> = stmt
                .query_map(rusqlite::params![day_start, day_end], |r| r.get::<_, String>(3))?
                .flatten()
                .collect();
            assert!(
                frame_plan.iter().any(|p| p.contains("INDEX")),
                "sr_frames range query must use index, got: {frame_plan:?}"
            );

            let mut stmt2 = c.prepare(
                "EXPLAIN QUERY PLAN SELECT id FROM sr_sessions WHERE start_ms < ?2 AND end_ms > ?1",
            )?;
            let sess_plan: Vec<String> = stmt2
                .query_map(rusqlite::params![day_start, day_end], |r| r.get::<_, String>(3))?
                .flatten()
                .collect();
            assert!(
                sess_plan.iter().any(|p| p.contains("INDEX")),
                "sr_sessions range query must use index, got: {sess_plan:?}"
            );

            // 核验 200 会话 + 200 帧下核心日查询与 capture_only 日报查询延迟处于毫秒级
            let t_start = std::time::Instant::now();
            let ov = repo::query_day_overview_capture_only(c, day_key)?;
            let standup = repo::generate_markdown_standup_capture_only(c, day_key)?;
            let elapsed_ms = t_start.elapsed().as_millis();
            assert_eq!(ov.sessions.len(), 200);
            assert!(standup.contains("VS Code"));
            assert!(
                elapsed_ms < 500,
                "day overview + standup exceeded 500ms budget: {elapsed_ms}ms"
            );
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn assistant_real_db_roundtrip_preserves_normal_and_segment_only_user_messages() {
        let db = Db::open_in_memory().unwrap();
        let day_key = "2026-12-12";
        let (day_start, _) = repo::local_day_bounds(day_key).unwrap();
        let t0 = day_start + 10 * 3_600_000;
        db.with(|c| {
            let cap_app = repo::upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: "code.exe",
                    display_name: "VS Code",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "flow",
                },
            )?;
            let seg_apps = serde_json::to_string(&vec![super::dynamics::SegmentAppShare {
                app_id: Some(cap_app.id),
                exe_key: "code.exe".into(),
                display_name: "VS Code".into(),
                icon_rel_path: None,
                dominant_color: None,
                frames: 0,
                duration_ms: 60_000,
            }])
            .unwrap();
            c.execute(
                "INSERT INTO sr_segments (day_key, start_ms, end_ms, status, frame_count, samples_json, apps_json, titles_json, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'completed', 0, '[]', ?4, '[]', ?5, ?5)",
                rusqlite::params![day_key, t0, t0 + 60_000, seg_apps, t0],
            )?;
            let clean_seg_id = c.last_insert_rowid();

            let conv_id = "conv-real-roundtrip";
            c.execute(
                "INSERT INTO sr_ai_conversations (id, title, scope_kind, scope_day_key, created_at, updated_at)
                 VALUES (?1, 'Roundtrip', 'day', ?2, ?3, ?3)",
                rusqlite::params![conv_id, day_key, t0],
            )?;

            let clean_ev_json = serde_json::to_string(&super::assistant::SrAiEvidence {
                audit_sources: Some(super::assistant::SrAiAuditSources {
                    app_ids: vec![cap_app.id],
                    segment_ids: vec![clean_seg_id],
                    frame_ids: Vec::new(),
                }),
                ..Default::default()
            })
            .unwrap();
            let default_user_ev_json =
                serde_json::to_string(&super::assistant::SrAiEvidence::default()).unwrap();
            let seg_ref_json = serde_json::to_string(&super::assistant::SrAiSegmentRef {
                id: clean_seg_id,
                day_key: day_key.into(),
                start_ms: t0,
                end_ms: t0 + 60_000,
                title: "编写核心测试".into(),
            })
            .unwrap();

            // 1) 历史库中旧版普通用户消息写入 "{}"（无 frames/segments 键）→ 必须正常反序列化保留
            c.execute(
                "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, attached_segment_json, created_at)
                 VALUES (?1, 'user', 'legacy plain question', '{}', NULL, ?2)",
                rusqlite::params![conv_id, t0 + 1],
            )?;
            c.execute(
                "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, attached_segment_json, created_at)
                 VALUES (?1, 'assistant', 'legacy plain answer', ?2, NULL, ?3)",
                rusqlite::params![conv_id, clean_ev_json, t0 + 2],
            )?;

            // 2) 新版仅附动态片段的用户消息（完整默认 JSON + attached_segment_json）→ 必须正常保留
            c.execute(
                "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, attached_segment_json, created_at)
                 VALUES (?1, 'user', 'segment-only question', ?2, ?3, ?4)",
                rusqlite::params![conv_id, default_user_ev_json, seg_ref_json, t0 + 3],
            )?;
            c.execute(
                "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, attached_segment_json, created_at)
                 VALUES (?1, 'assistant', 'segment-only answer', ?2, NULL, ?3)",
                rusqlite::params![conv_id, clean_ev_json, t0 + 4],
            )?;

            // 3) 真正损坏的 evidence_json → 必须标记 evidence_corrupt 并整组剔除
            c.execute(
                "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, attached_segment_json, created_at)
                 VALUES (?1, 'user', 'bad json question', '{corrupt', NULL, ?2)",
                rusqlite::params![conv_id, t0 + 5],
            )?;
            c.execute(
                "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, attached_segment_json, created_at)
                 VALUES (?1, 'assistant', 'bad json answer', ?2, NULL, ?3)",
                rusqlite::params![conv_id, clean_ev_json, t0 + 6],
            )?;

            // 4) 缺少 audit_sources 的老版助手回复（"{}"）→ 必须整组剔除
            c.execute(
                "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, attached_segment_json, created_at)
                 VALUES (?1, 'user', 'unaudited turn question', '{}', NULL, ?2)",
                rusqlite::params![conv_id, t0 + 7],
            )?;
            c.execute(
                "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, attached_segment_json, created_at)
                 VALUES (?1, 'assistant', 'unaudited legacy answer', '{}', NULL, ?2)",
                rusqlite::params![conv_id, t0 + 8],
            )?;

            // 5) 当前新提问
            c.execute(
                "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, attached_segment_json, created_at)
                 VALUES (?1, 'user', 'current question', ?2, NULL, ?3)",
                rusqlite::params![conv_id, default_user_ev_json, t0 + 9],
            )?;
            let current_id = c.last_insert_rowid();

            let loaded = super::assistant::load_messages_in(c, conv_id)?;
            assert_eq!(loaded.len(), 9);
            assert!(!loaded[0].evidence_corrupt, "legacy '{{}}' user message must not be corrupt");
            assert!(!loaded[2].evidence_corrupt, "segment-only user message must not be corrupt");
            assert!(loaded[4].evidence_corrupt, "malformed JSON must be flagged corrupt");

            let (clean_hist, hist_audit) =
                super::assistant::filter_capture_clean_history(c, &loaded, current_id);
            let texts: Vec<&str> = clean_hist.iter().map(|p| p.text.as_str()).collect();
            assert_eq!(
                texts,
                vec![
                    "legacy plain question",
                    "legacy plain answer",
                    "segment-only question",
                    "segment-only answer",
                    "current question",
                ]
            );
            assert!(hist_audit.app_ids.contains(&cap_app.id));
            assert!(hist_audit.segment_ids.contains(&clean_seg_id));
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn assistant_equal_length_backfill_and_transitive_audit_inheritance() {
        let db = Db::open_in_memory().unwrap();
        let day_key = "2026-12-12";
        let (day_start, _) = repo::local_day_bounds(day_key).unwrap();
        let t0 = day_start + 11 * 3_600_000;
        db.with(|c| {
            let app_a = repo::upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: "code.exe",
                    display_name: "VS Code",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "flow",
                },
            )?;
            let app_b = repo::upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: "bank.exe",
                    display_name: "BankApp",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "browse",
                },
            )?;
            let frame_b = repo::insert_frame(
                c,
                &InsertFrameParams {
                    ts_ms: t0,
                    session_id: None,
                    app_id: app_b.id,
                    title_id: None,
                    rel_path: "screen_record/2026-12-12/bank_ref.webp",
                    width: 1280,
                    height: 720,
                    bytes: 12_000,
                    dhash_hex: "01",
                    ocr_text: "sensitive balance",
                    ocr_blocks_json: None,
                    redactions_json: Some("[]"),
                    kpm: 0,
                    fts_extra: "BankApp",
                },
            )?;

            // (A) 等长补位场景：5 组历史问答 + 当前提问（预算 10 条保留最近 4 组 + 当前 = 9 条）
            let conv_backfill = "conv-equal-len-backfill";
            c.execute(
                "INSERT INTO sr_ai_conversations (id, title, scope_kind, scope_day_key, created_at, updated_at)
                 VALUES (?1, 'Backfill', 'day', ?2, ?3, ?3)",
                rusqlite::params![conv_backfill, day_key, t0],
            )?;
            let ev_a = serde_json::to_string(&super::assistant::SrAiEvidence {
                audit_sources: Some(super::assistant::SrAiAuditSources {
                    app_ids: vec![app_a.id],
                    segment_ids: Vec::new(),
                    frame_ids: Vec::new(),
                }),
                ..Default::default()
            })
            .unwrap();
            let ev_b = serde_json::to_string(&super::assistant::SrAiEvidence {
                audit_sources: Some(super::assistant::SrAiAuditSources {
                    app_ids: vec![app_b.id],
                    segment_ids: Vec::new(),
                    frame_ids: vec![frame_b],
                }),
                ..Default::default()
            })
            .unwrap();
            let user_ev =
                serde_json::to_string(&super::assistant::SrAiEvidence::default()).unwrap();

            for turn in 1..=5_i64 {
                c.execute(
                    "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, created_at)
                     VALUES (?1, 'user', ?2, ?3, ?4)",
                    rusqlite::params![conv_backfill, format!("q{turn}"), user_ev, t0 + turn * 10],
                )?;
                let ans_ev = if turn == 4 { &ev_b } else { &ev_a };
                c.execute(
                    "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, created_at)
                     VALUES (?1, 'assistant', ?2, ?3, ?4)",
                    rusqlite::params![conv_backfill, format!("a{turn}"), ans_ev, t0 + turn * 10 + 1],
                )?;
            }
            c.execute(
                "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, created_at)
                 VALUES (?1, 'user', 'q_now', ?2, ?3)",
                rusqlite::params![conv_backfill, user_ev, t0 + 100],
            )?;
            let cur_id = c.last_insert_rowid();

            let before_msgs = super::assistant::load_messages_in(c, conv_backfill)?;
            let (hist_before, _) =
                super::assistant::filter_capture_clean_history(c, &before_msgs, cur_id);
            assert_eq!(hist_before.len(), 9);
            assert!(hist_before.iter().any(|p| p.text == "a4"));
            assert!(!hist_before.iter().any(|p| p.text == "a1"));

            // 异步间隙内将 BankApp 改为 ignore：第 4 组被剔除、第 1 组补位，长度依然是 9，但现场重算的 live_history 绝不包含 q4/a4
            c.execute(
                "UPDATE sr_apps SET privacy_mode = 'ignore' WHERE id = ?1",
                [app_b.id],
            )?;
            let after_msgs = super::assistant::load_messages_in(c, conv_backfill)?;
            let (live_history, _) =
                super::assistant::filter_capture_clean_history(c, &after_msgs, cur_id);
            assert_eq!(live_history.len(), 9, "earlier clean pair should backfill to length 9");
            assert!(live_history.iter().any(|p| p.text == "a1"));
            assert!(
                live_history.iter().all(|p| p.text != "q4" && p.text != "a4"),
                "live_history must never contain excluded turn 4"
            );
            Ok(())
        })
        .unwrap();

        // (B) 多轮传递来源继承：第 1 轮引用 frame_b，
        // 第 2 轮走真实生产入口 `verify_and_dispatch_assistant` + `persist_assistant_reply_in` 自动继承合并历史审计来源；
        // 随后撤销 BankApp 权限，第 3 轮重算时第 1 轮与第 2 轮必须同步失效
        let (app_a_id, app_b_id, frame_b_id, turn2_user_id, conv_trans, user_ev) = {
            let db2 = Db::open_in_memory().unwrap();
            let ids = db2
                .with(|c| {
                    let app_a = repo::upsert_app(
                        c,
                        &UpsertAppParams {
                            exe_key: "code.exe",
                            display_name: "VS Code",
                            exe_path: None,
                            icon_rel_path: None,
                            dominant_color: None,
                            default_stage: "flow",
                        },
                    )?;
                    let app_b = repo::upsert_app(
                        c,
                        &UpsertAppParams {
                            exe_key: "bank.exe",
                            display_name: "BankApp",
                            exe_path: None,
                            icon_rel_path: None,
                            dominant_color: None,
                            default_stage: "browse",
                        },
                    )?;
                    let frame_b = repo::insert_frame(
                        c,
                        &InsertFrameParams {
                            ts_ms: t0,
                            session_id: None,
                            app_id: app_b.id,
                            title_id: None,
                            rel_path: "screen_record/2026-12-12/bank_ref2.webp",
                            width: 1280,
                            height: 720,
                            bytes: 12_000,
                            dhash_hex: "02",
                            ocr_text: "sensitive balance",
                            ocr_blocks_json: None,
                            redactions_json: Some("[]"),
                            kpm: 0,
                            fts_extra: "BankApp",
                        },
                    )?;
                    let ev_b = serde_json::to_string(&super::assistant::SrAiEvidence {
                        audit_sources: Some(super::assistant::SrAiAuditSources {
                            app_ids: vec![app_b.id],
                            segment_ids: Vec::new(),
                            frame_ids: vec![frame_b],
                        }),
                        ..Default::default()
                    })
                    .unwrap();
                    let u_ev =
                        serde_json::to_string(&super::assistant::SrAiEvidence::default()).unwrap();
                    let cid = "conv-transitive-audit-real";
                    c.execute(
                        "INSERT INTO sr_ai_conversations (id, title, scope_kind, scope_day_key, created_at, updated_at)
                         VALUES (?1, 'TransitiveReal', 'day', ?2, ?3, ?3)",
                        rusqlite::params![cid, day_key, t0],
                    )?;
                    c.execute(
                        "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, created_at)
                         VALUES (?1, 'user', 'turn1 ask about bank frame', ?2, ?3)",
                        rusqlite::params![cid, u_ev, t0 + 1],
                    )?;
                    c.execute(
                        "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, created_at)
                         VALUES (?1, 'assistant', 'turn1 cites bank frame', ?2, ?3)",
                        rusqlite::params![cid, ev_b, t0 + 2],
                    )?;
                    c.execute(
                        "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, created_at)
                         VALUES (?1, 'user', 'turn2 summarize previous answer', ?2, ?3)",
                        rusqlite::params![cid, u_ev, t0 + 3],
                    )?;
                    let t2_uid = c.last_insert_rowid();
                    Ok((app_a.id, app_b.id, frame_b, t2_uid, cid.to_string(), u_ev))
                })
                .unwrap();

            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            let direct_audit = super::assistant::SrAiAuditSources {
                app_ids: vec![ids.0],
                segment_ids: Vec::new(),
                frame_ids: Vec::new(),
            };
            // 第 2 轮经生产门禁 verify_and_dispatch_assistant 执行，并由 persist_assistant_reply_in 落库自动合并历史来源
            let ((sent_texts, reply_text), live_hist_audit) = rt
                .block_on(super::assistant::verify_and_dispatch_assistant(
                    &db2,
                    &ids.4,
                    ids.3,
                    &direct_audit,
                    None,
                    None,
                    || true,
                    |live_history| async move {
                        let texts: Vec<String> =
                            live_history.into_iter().map(|p| p.text).collect();
                        (texts, "turn2 derived summary from bank frame".to_string())
                    },
                ))
                .expect("clean turn 2 must dispatch");
            assert!(sent_texts.iter().any(|t| t == "turn1 cites bank frame"));
            assert!(live_hist_audit.frame_ids.contains(&ids.2));
            assert!(live_hist_audit.app_ids.contains(&ids.1));

            db2.with(|c| {
                super::assistant::persist_assistant_reply_in(
                    c,
                    &ids.4,
                    reply_text,
                    None,
                    super::assistant::SrAiEvidence {
                        audit_sources: Some(direct_audit.clone()),
                        ..Default::default()
                    },
                    &live_hist_audit,
                    "Mock · model".into(),
                    t0 + 4,
                )?;
                c.execute(
                    "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, created_at)
                     VALUES (?1, 'user', 'turn3 new question', ?2, ?3)",
                    rusqlite::params![&ids.4, &ids.5, t0 + 5],
                )?;
                let turn3_user_id = c.last_insert_rowid();

                // 撤销 BankApp 权限后，第 1 轮与依赖它的第 2 轮必须同时被过滤
                c.execute(
                    "UPDATE sr_apps SET privacy_mode = 'ignore' WHERE id = ?1",
                    [ids.1],
                )?;
                let turn3_msgs = super::assistant::load_messages_in(c, &ids.4)?;
                let (turn3_hist, _) =
                    super::assistant::filter_capture_clean_history(c, &turn3_msgs, turn3_user_id);
                let turn3_texts: Vec<&str> = turn3_hist.iter().map(|p| p.text.as_str()).collect();
                assert_eq!(
                    turn3_texts,
                    vec!["turn3 new question"],
                    "both turn1 and transitively dependent turn2 must be excluded after app_b revocation"
                );
                Ok(())
            })
            .unwrap();
            ids
        };
        let _ = (app_a_id, app_b_id, frame_b_id, turn2_user_id, conv_trans, user_ev);

        // (C) 并发同步点验证：助手通过前置授权检查后等待 SQLite 互斥锁期间撤销 allow_ai_assistant，
        // 持锁释放后 post-DB 复核必须拦截，远程调用次数严格为 0
        let db_conc = std::sync::Arc::new(Db::open_in_memory().unwrap());
        let (conv_c, user_c_id, audit_c) = db_conc
            .with(|c| {
                let app_a = repo::upsert_app(
                    c,
                    &UpsertAppParams {
                        exe_key: "code.exe",
                        display_name: "VS Code",
                        exe_path: None,
                        icon_rel_path: None,
                        dominant_color: None,
                        default_stage: "flow",
                    },
                )?;
                let u_ev =
                    serde_json::to_string(&super::assistant::SrAiEvidence::default()).unwrap();
                let cid = "conv-db-lock-revoke";
                c.execute(
                    "INSERT INTO sr_ai_conversations (id, title, scope_kind, scope_day_key, created_at, updated_at)
                     VALUES (?1, 'LockRevoke', 'day', ?2, ?3, ?3)",
                    rusqlite::params![cid, day_key, t0],
                )?;
                c.execute(
                    "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, created_at)
                     VALUES (?1, 'user', 'concurrent question', ?2, ?3)",
                    rusqlite::params![cid, u_ev, t0 + 1],
                )?;
                let uid = c.last_insert_rowid();
                Ok((
                    cid.to_string(),
                    uid,
                    super::assistant::SrAiAuditSources {
                        app_ids: vec![app_a.id],
                        segment_ids: Vec::new(),
                        frame_ids: Vec::new(),
                    },
                ))
            })
            .unwrap();

        let allow_assistant = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
        let auth_check_count = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let remote_calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (db_locked_tx, db_locked_rx) = std::sync::mpsc::channel::<()>();
        let (pre_auth_done_tx, pre_auth_done_rx) = std::sync::mpsc::channel::<()>();

        let db_holder = std::sync::Arc::clone(&db_conc);
        let allow_holder = std::sync::Arc::clone(&allow_assistant);
        let holder = std::thread::spawn(move || {
            db_holder
                .with(|_| {
                    db_locked_tx.send(()).unwrap();
                    // 等主线程通过前置授权检查并开始等待 DB 互斥锁后，模拟用户撤销助手授权再释放 DB 锁
                    pre_auth_done_rx.recv().unwrap();
                    std::thread::sleep(std::time::Duration::from_millis(15));
                    allow_holder.store(false, std::sync::atomic::Ordering::SeqCst);
                    Ok(())
                })
                .unwrap();
        });

        db_locked_rx.recv().unwrap();
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let allow_gate = std::sync::Arc::clone(&allow_assistant);
        let count_gate = std::sync::Arc::clone(&auth_check_count);
        let calls_dispatch = std::sync::Arc::clone(&remote_calls);
        let res = rt.block_on(super::assistant::verify_and_dispatch_assistant(
            &db_conc,
            &conv_c,
            user_c_id,
            &audit_c,
            None,
            None,
            move || {
                let n = count_gate.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let ok = allow_gate.load(std::sync::atomic::Ordering::SeqCst);
                if n == 0 {
                    let _ = pre_auth_done_tx.send(());
                }
                ok
            },
            move |_live_history| async move {
                calls_dispatch.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            },
        ));
        holder.join().unwrap();

        assert!(res.is_err(), "revoking allow_ai_assistant while waiting on DB lock must block dispatch");
        assert_eq!(
            auth_check_count.load(std::sync::atomic::Ordering::SeqCst),
            2,
            "must run both pre-DB and post-DB auth checks"
        );
        assert_eq!(
            remote_calls.load(std::sync::atomic::Ordering::SeqCst),
            0,
            "remote AI call count must be zero after mid-flight revocation"
        );
    }

    #[test]
    fn background_cloud_ocr_gate_rejects_manual_while_manual_gate_allows_it() {
        assert!(!super::ocr_pipeline::background_cloud_ocr_allowed_for_cfg(
            true, "manual", false
        ));
        assert!(!super::ocr_pipeline::background_cloud_ocr_allowed_for_cfg(
            true, "local_only", false
        ));
        assert!(!super::ocr_pipeline::background_cloud_ocr_allowed_for_cfg(
            true, "", false
        ));
        assert!(!super::ocr_pipeline::background_cloud_ocr_allowed_for_cfg(
            false,
            "background_slow",
            false
        ));
        assert!(!super::ocr_pipeline::background_cloud_ocr_allowed_for_cfg(
            true,
            "smart_low_conf",
            true
        ));
        assert!(super::ocr_pipeline::background_cloud_ocr_allowed_for_cfg(
            true,
            "background_slow",
            false
        ));
        assert!(super::ocr_pipeline::background_cloud_ocr_allowed_for_cfg(
            true,
            "smart_low_conf",
            false
        ));
        // 手动单帧重识别通道仍允许 manual 模式
        assert!(super::ocr_pipeline::cloud_ocr_allowed_for_cfg(
            true, "manual", false
        ));

        // 并发同步点验证 1 & 2：已出队后台任务通过前置校验后等待 DB 锁期间，
        // 分别（1）切换为 manual 模式、（2）将首选引擎由 siliconflow 更换为 custom_vlm，
        // 两种情况下 DB 锁释放后的二次复核都必须拦截，远程调用次数严格为 0
        let run_race_case = |mutate_while_locked: fn(&parking_lot::Mutex<(String, String)>)| {
            let db = std::sync::Arc::new(Db::open_in_memory().unwrap());
            let frame_id = db
                .with(|c| {
                    let app = repo::upsert_app(
                        c,
                        &UpsertAppParams {
                            exe_key: "code.exe",
                            display_name: "VS Code",
                            exe_path: None,
                            icon_rel_path: None,
                            dominant_color: None,
                            default_stage: "flow",
                        },
                    )?;
                    repo::insert_frame(
                        c,
                        &InsertFrameParams {
                            ts_ms: 1_700_000_000_000,
                            session_id: None,
                            app_id: app.id,
                            title_id: None,
                            rel_path: "screen_record/2026-12-12/bg_race.webp",
                            width: 1280,
                            height: 720,
                            bytes: 10_000,
                            dhash_hex: "03",
                            ocr_text: "low conf",
                            ocr_blocks_json: None,
                            redactions_json: Some("[]"),
                            kpm: 0,
                            fts_extra: "VS Code",
                        },
                    )
                })
                .unwrap();

            // (upgrade_mode, primary_engine)
            let cfg_state = std::sync::Arc::new(parking_lot::Mutex::new((
                "background_slow".to_string(),
                "siliconflow".to_string(),
            )));
            let gate_checks = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let remote_calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let (db_locked_tx, db_locked_rx) = std::sync::mpsc::channel::<()>();
            let (pre_gate_tx, pre_gate_rx) = std::sync::mpsc::channel::<()>();

            let db_holder = std::sync::Arc::clone(&db);
            let cfg_holder = std::sync::Arc::clone(&cfg_state);
            let holder = std::thread::spawn(move || {
                db_holder
                    .with(|_| {
                        db_locked_tx.send(()).unwrap();
                        pre_gate_rx.recv().unwrap();
                        std::thread::sleep(std::time::Duration::from_millis(15));
                        mutate_while_locked(&cfg_holder);
                        Ok(())
                    })
                    .unwrap();
            });

            db_locked_rx.recv().unwrap();
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            let cfg_gate = std::sync::Arc::clone(&cfg_state);
            let checks_gate = std::sync::Arc::clone(&gate_checks);
            let calls_dispatch = std::sync::Arc::clone(&remote_calls);
            let out = rt
                .block_on(super::ocr_pipeline::verify_and_dispatch_background_ocr(
                    &db,
                    frame_id,
                    "siliconflow",
                    move || {
                        let n = checks_gate.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        let (mode, prim) = cfg_gate.lock().clone();
                        let allowed = super::ocr_pipeline::background_cloud_ocr_allowed_for_cfg(
                            true, &mode, false,
                        );
                        if n == 0 {
                            let _ = pre_gate_tx.send(());
                        }
                        (allowed, prim)
                    },
                    move |_live_primary| async move {
                        calls_dispatch.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        Ok("siliconflow".to_string())
                    },
                ))
                .unwrap();
            holder.join().unwrap();
            assert!(out.is_none(), "post-DB gate must abort stale background upload");
            assert_eq!(gate_checks.load(std::sync::atomic::Ordering::SeqCst), 2);
            assert_eq!(remote_calls.load(std::sync::atomic::Ordering::SeqCst), 0);
        };

        run_race_case(|cfg| {
            cfg.lock().0 = "manual".into();
        });
        run_race_case(|cfg| {
            cfg.lock().1 = "custom_vlm".into();
        });
    }

    #[test]
    fn life_commit_under_lock_preserves_concurrently_created_user_file_on_ai_failure() {
        let dir = std::env::temp_dir().join(format!(
            "dato_ocr_life_lock_test_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();

        // 场景 1：入口开启 AI 且当日有活动，首次授权检查通过后，在模型解析器内部切换离线并返回 None，
        // 断言解析器真实执行 1 次、授权检查 2 次、零外发，归类 Failed 且保留原手记不生成 .md.bak
        let target_offline = dir.join("2026-12-11.md");
        let bak_offline = target_offline.with_extension("md.bak");
        let existing_content = "# 2026-12-11 · 已有手记\n\n切换离线不得被离线模板覆盖";
        std::fs::write(&target_offline, existing_content).unwrap();
        let db = std::sync::Arc::new(Db::open_in_memory().unwrap());
        let app_id = db
            .with(|c| {
                let a = repo::upsert_app(
                    c,
                    &UpsertAppParams {
                        exe_key: "code.exe",
                        display_name: "VS Code",
                        exe_path: None,
                        icon_rel_path: None,
                        dominant_color: None,
                        default_stage: "flow",
                    },
                )?;
                Ok(a.id)
            })
            .unwrap();
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let offline_flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let auth_checks_1 = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let spec_calls_1 = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let remote_calls_1 = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let off_g = std::sync::Arc::clone(&offline_flag);
        let ac1 = std::sync::Arc::clone(&auth_checks_1);
        let off_s = std::sync::Arc::clone(&offline_flag);
        let sc1 = std::sync::Arc::clone(&spec_calls_1);
        let rc1 = std::sync::Arc::clone(&remote_calls_1);
        let outcome_offline = rt
            .block_on(super::life::run_life_ai_phase(
                &db,
                true,
                true,
                &[app_id],
                &[],
                move || {
                    ac1.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    !off_g.load(std::sync::atomic::Ordering::SeqCst)
                },
                move || {
                    sc1.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    // 模拟首次检查通过后、模型解析期间用户切换全局离线，导致 effective_chat_model_spec 返回 None
                    off_s.store(true, std::sync::atomic::Ordering::SeqCst);
                    None
                },
                move |_spec| async move {
                    rc1.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    Ok(Some("# AI".into()))
                },
            ))
            .unwrap();
        assert_eq!(
            spec_calls_1.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "model spec resolver must be invoked once"
        );
        assert_eq!(
            auth_checks_1.load(std::sync::atomic::Ordering::SeqCst),
            2,
            "auth gate must run before resolver and again on None branch"
        );
        assert_eq!(remote_calls_1.load(std::sync::atomic::Ordering::SeqCst), 0);
        let reason = match outcome_offline {
            super::life::LifeAiOutcome::Failed(r) => r,
            other => panic!("mid-flight offline switch must return Failed, got: {other:?}"),
        };
        let commit_offline = super::life::commit_generated_life_file(
            &target_offline,
            "# 离线模板",
            true,
            Some(&reason),
        );
        assert!(commit_offline.is_err());
        assert_eq!(std::fs::read_to_string(&target_offline).unwrap(), existing_content);
        assert!(!bak_offline.exists(), "mid-flight offline abort must not create .md.bak");

        // 场景 2：等待 DB 来源复核互斥锁期间撤销 Life AI 授权，锁释放后必须拦截（remote_calls == 0）
        let allow_life = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
        let life_checks = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let remote_calls_2 = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (db_locked_tx, db_locked_rx) = std::sync::mpsc::channel::<()>();
        let (pre_done_tx, pre_done_rx) = std::sync::mpsc::channel::<()>();
        let db_holder = std::sync::Arc::clone(&db);
        let allow_holder = std::sync::Arc::clone(&allow_life);
        let holder = std::thread::spawn(move || {
            db_holder
                .with(|_| {
                    db_locked_tx.send(()).unwrap();
                    pre_done_rx.recv().unwrap();
                    std::thread::sleep(std::time::Duration::from_millis(15));
                    allow_holder.store(false, std::sync::atomic::Ordering::SeqCst);
                    Ok(())
                })
                .unwrap();
        });
        db_locked_rx.recv().unwrap();
        let al_g = std::sync::Arc::clone(&allow_life);
        let lc_g = std::sync::Arc::clone(&life_checks);
        let rc2 = std::sync::Arc::clone(&remote_calls_2);
        let outcome_db_race = rt
            .block_on(super::life::run_life_ai_phase(
                &db,
                true,
                true,
                &[app_id],
                &[],
                move || {
                    let n = lc_g.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let ok = al_g.load(std::sync::atomic::Ordering::SeqCst);
                    if n == 0 {
                        let _ = pre_done_tx.send(());
                    }
                    ok
                },
                || Some("openai/gpt-4o-mini".into()),
                move |_spec| async move {
                    rc2.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    Ok(Some("# AI".into()))
                },
            ))
            .unwrap();
        holder.join().unwrap();
        assert_eq!(life_checks.load(std::sync::atomic::Ordering::SeqCst), 2);
        assert_eq!(remote_calls_2.load(std::sync::atomic::Ordering::SeqCst), 0);
        assert!(matches!(outcome_db_race, super::life::LifeAiOutcome::Failed(_)));

        // 场景 3：确定性 LIFE_WRITE_LOCK 多线程竞争同步点（零 sleep 猜测）——
        // 用户保存线程先持有 LIFE_WRITE_LOCK，等待提交方尝试获取同一把锁并确认争锁失败（try_lock == None）触发同步点后，
        // 用户线程才落盘并释放锁；提交方随后获得同一把锁并在锁内复核 target.exists() == true 拒覆，原手记不变且无 .md.bak
        let target = dir.join("2026-12-12.md");
        let bak = target.with_extension("md.bak");
        let user_content = "# 2026-12-12 · 用户并发新建手记\n\n绝对不能被离线模板覆盖";
        let (user_locked_tx, user_locked_rx) = std::sync::mpsc::channel::<()>();
        let (commit_contended_tx, commit_contended_rx) = std::sync::mpsc::channel::<()>();
        let lock_contended = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let target_writer = target.clone();
        let user_writer = std::thread::spawn(move || {
            let _guard = super::life::LIFE_WRITE_LOCK.lock();
            user_locked_tx.send(()).unwrap();
            // 确定性等待：直到提交方实际尝试获取同一把 LIFE_WRITE_LOCK 且失败后，用户线程才写入并释放锁
            commit_contended_rx.recv().unwrap();
            std::fs::write(&target_writer, user_content).unwrap();
        });
        user_locked_rx.recv().unwrap();
        let lc_flag = std::sync::Arc::clone(&lock_contended);
        let res = super::life::commit_generated_life_file_with_lock_probe(
            &target,
            "# 2026-12-12 · 离线模板",
            false,
            Some("AI 生成手记失败（已保留现有手记未覆盖）"),
            move || {
                lc_flag.store(true, std::sync::atomic::Ordering::SeqCst);
                commit_contended_tx.send(()).unwrap();
            },
        );
        user_writer.join().unwrap();
        assert!(
            lock_contended.load(std::sync::atomic::Ordering::SeqCst),
            "commit path must deterministically observe contention on LIFE_WRITE_LOCK"
        );
        assert!(res.is_err(), "AI failure must refuse to overwrite concurrently created user file");
        assert_eq!(std::fs::read_to_string(&target).unwrap(), user_content);
        assert!(!bak.exists(), "must not create backup or touch user file when rejecting overwrite");

        // 场景 4：若入口本来就选择离线生成（started_ai_allowed = false）或 AI 正常生成成功，
        // 则先备份原文件到 .md.bak 再原子替换
        let ok_res = super::life::commit_generated_life_file(
            &target,
            "# 2026-12-12 · AI 生成成功",
            true,
            None,
        );
        assert!(ok_res.is_ok());
        assert_eq!(std::fs::read_to_string(&bak).unwrap(), user_content);
        assert_eq!(
            std::fs::read_to_string(&target).unwrap(),
            "# 2026-12-12 · AI 生成成功"
        );
        // 核验 write_life_file_path_with_lock 共用同一写锁可正常写入
        super::life::write_life_file_path_with_lock(&target, user_content).unwrap();
        assert_eq!(std::fs::read_to_string(&target).unwrap(), user_content);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stage3_timing_deadline_companion_window_and_query_plans() {
        // P1-01：固定节拍截止时间在正常 tick 精准步进，超长休眠后直接对齐到 now + POLL_INTERVAL 绝不连环补跑
        let t0 = std::time::Instant::now();
        let d1 = t0 + super::POLL_INTERVAL;
        let on_time = d1 + std::time::Duration::from_millis(25);
        assert_eq!(
            super::advance_monotonic_deadline(d1, on_time),
            d1 + super::POLL_INTERVAL
        );
        let after_sleep = d1 + std::time::Duration::from_secs(20);
        assert_eq!(
            super::advance_monotonic_deadline(d1, after_sleep),
            after_sleep + super::POLL_INTERVAL
        );

        // P1-02：唤醒恢复 3 秒后采集伴随音轨，不得固定回填 10 秒，且受隐私断点下界保护
        let comp_end = 1_765_000_100_000_i64;
        assert_eq!(
            super::compute_companion_slice_start(comp_end, comp_end - 3_000, comp_end - 20_000),
            comp_end - 3_000
        );
        assert_eq!(
            super::compute_companion_slice_start(comp_end, comp_end - 8_000, comp_end - 1_500),
            comp_end - 1_500
        );

        // P2-01：核验 016 迁移索引被 SQLite 查询计划真实命中，且轻量 query_day_stage_totals 准确返回分期总计
        let db = Db::open_in_memory().unwrap();
        let day_key = "2026-12-13";
        let (day_start, _) = repo::local_day_bounds(day_key).unwrap();
        db.with(|c| {
            let app = repo::upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: "code.exe",
                    display_name: "VS Code",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "flow",
                },
            )?;
            repo::record_session_slice(
                c,
                &repo::SessionSliceInput {
                    start_ms: day_start + 60_000,
                    end_ms: day_start + 360_000,
                    app_id: Some(app.id),
                    title_id: None,
                    stage: "flow",
                    project_id: None,
                    rule_id: None,
                    source: "auto",
                    manual_note: None,
                    keystrokes_delta: 40,
                },
            )?;
            let (totals, focus_pct) = repo::query_day_stage_totals(c, day_key)?;
            assert_eq!(totals.active_ms, 300_000);
            assert_eq!(totals.flow_ms, 300_000);
            assert!((focus_pct - 100.0).abs() < 1e-6);

            let check_plan = |sql: &str, needle: &str| -> crate::error::AppResult<()> {
                let mut stmt = c.prepare(&format!("EXPLAIN QUERY PLAN {sql}"))?;
                let details: Vec<String> = stmt
                    .query_map([], |r| r.get::<_, String>(3))?
                    .flatten()
                    .collect();
                assert!(
                    details.iter().any(|d| d.contains(needle)),
                    "query `{sql}` expected `{needle}` in plan, got: {details:?}"
                );
                Ok(())
            };
            check_plan(
                "SELECT id FROM sr_sessions WHERE end_ms <= 2000 AND end_ms >= 1000 ORDER BY end_ms DESC LIMIT 1",
                "idx_sr_sessions_end_ms",
            )?;
            // 真实生产伴随音轨合并 SQL（直接复用 repo::COMPANION_MERGE_SQL 常量，含 kind/label/end_ms 上下界，Item 4）
            check_plan(
                &repo::COMPANION_MERGE_SQL
                    .replace("?1", "'music'")
                    .replace("?2", "'Spotify'")
                    .replace("?3", "1000")
                    .replace("?4", "2500"),
                "idx_sr_companion_end_ms",
            )?;
            check_plan(
                "SELECT id FROM sr_media_spans ORDER BY end_ms DESC LIMIT 1",
                "idx_sr_media_spans_end_ms",
            )?;
            // 真实生产分批维护候选 SQL（复用 storage_stats::MAINT_SCAN_BATCH_SQL 常量）与预览 SQL 均命中覆盖索引 idx_sr_frames_ts_maint_cover
            check_plan(
                &super::storage_stats::MAINT_SCAN_BATCH_SQL
                    .replace("?1", "2000")
                    .replace("?2", "0")
                    .replace("?3", "0")
                    .replace("?4", "500"),
                "COVERING INDEX idx_sr_frames_ts_maint_cover",
            )?;
            check_plan(
                "SELECT ts_ms, bytes, compressed, starred FROM sr_frames WHERE ts_ms < 2000",
                "COVERING INDEX idx_sr_frames_ts_maint_cover",
            )?;
            check_plan(
                "SELECT COALESCE(SUM(bytes), 0) FROM sr_frames",
                "COVERING INDEX idx_sr_frames_ts_maint_cover",
            )?;

            // P1-02：伴随音轨确认无声断点（t=10s 音乐 A → t=20s 确认无声 → t=30s 音乐 A 恢复）不得跨 16s 容差合并填补无声空窗
            let mut prev_audio = std::collections::HashSet::new();
            let mut silence_breaks = std::collections::HashMap::new();
            let t_base = day_start + 3_600_000;
            // t=10s: Spotify 活跃
            super::update_companion_silence_breaks(
                &mut prev_audio,
                std::collections::HashSet::from(["spotify.exe".to_string()]),
                &mut silence_breaks,
                t_base + 10_000,
            );
            repo::record_companion_slice_with_min_end(
                c,
                t_base,
                t_base + 10_000,
                "music",
                "Spotify",
                None,
                0,
            )?;
            // t=20s: 确认无声（音频列表为空），立即为 spotify.exe 记入 20s 无声断点
            super::update_companion_silence_breaks(
                &mut prev_audio,
                std::collections::HashSet::new(),
                &mut silence_breaks,
                t_base + 20_000,
            );
            // t=30s: Spotify 恢复，距离上次 10s 仅 10s（< 16s 合并容差），但因 min_end_ms = 20s 不得合并
            super::update_companion_silence_breaks(
                &mut prev_audio,
                std::collections::HashSet::from(["spotify.exe".to_string()]),
                &mut silence_breaks,
                t_base + 30_000,
            );
            let min_end = silence_breaks.get("spotify.exe").copied().unwrap_or(0);
            assert_eq!(min_end, t_base + 20_000);
            let s3 = super::compute_companion_slice_start(t_base + 30_000, t_base + 20_000, min_end);
            repo::record_companion_slice_with_min_end(
                c,
                s3,
                t_base + 30_000,
                "music",
                "Spotify",
                None,
                min_end,
            )?;
            let spotify_rows: i64 = c.query_row(
                "SELECT COUNT(*) FROM sr_companion_spans WHERE label = 'Spotify'",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(
                spotify_rows, 2,
                "confirmed silence gap must never be bridged by 16s companion merge tolerance"
            );
            Ok(())
        })
        .unwrap();

        // P1-01 / P2-01：并发压力验证 —— 650 帧分批维护筛选 + OCR 阻塞期间真实计时循环持续推进，
        // 断言：0 假 away、每批筛选完整覆盖 650 帧、1 秒节拍误差 P95 <= 200ms、模拟 30 分钟（1800 拍）累计误差 <= 2s
        let db_bench = std::sync::Arc::new(Db::open_in_memory().unwrap());
        let old_ts = day_start - 40 * 86_400_000;
        let app_bench = db_bench
            .with(|c| {
                let a = repo::upsert_app(
                    c,
                    &UpsertAppParams {
                        exe_key: "code.exe",
                        display_name: "VS Code",
                        exe_path: None,
                        icon_rel_path: None,
                        dominant_color: None,
                        default_stage: "flow",
                    },
                )?;
                let tx = c.unchecked_transaction()?;
                for i in 0..650_i64 {
                    tx.execute(
                        "INSERT INTO sr_frames (ts_ms, app_id, rel_path, width, height, bytes, dhash_hex, ocr_text, compressed, starred)
                         VALUES (?1, ?2, ?3, 1280, 720, 4096, '00', 'bench', 0, 0)",
                        rusqlite::params![old_ts + i * 1000, a.id, format!("screen_record/old/b{i}.webp")],
                    )?;
                }
                tx.commit()?;
                Ok(a.id)
            })
            .unwrap();

        // 后台线程持续执行分批维护候选扫描，同时主线程在 OCR 单槽阻塞下执行 5 拍真实 1s 计时写入
        let visual_slot = std::sync::Arc::new(super::capture_worker::BoundedLatestSlot::<u32>::default());
        let (ocr_blocked_tx, ocr_blocked_rx) = std::sync::mpsc::channel();
        let (ocr_release_tx, ocr_release_rx) = std::sync::mpsc::channel();
        let vs_w = std::sync::Arc::clone(&visual_slot);
        let ocr_worker = std::thread::spawn(move || {
            while let Some(id) = vs_w.take_blocking() {
                if id == 1 {
                    let _ = ocr_blocked_tx.send(());
                    let _ = ocr_release_rx.recv();
                }
            }
        });
        assert!(visual_slot.submit(1));
        ocr_blocked_rx.recv().unwrap();

        let db_m = std::sync::Arc::clone(&db_bench);
        let maint_stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let ms_w = std::sync::Arc::clone(&maint_stop);
        let maint_thread = std::thread::spawn(move || {
            let mut last_counts = (0usize, 0usize);
            while !ms_w.load(std::sync::atomic::Ordering::Relaxed) {
                let (exp, cmp) = super::storage_stats::select_maintenance_candidates_batched(
                    &db_m,
                    Some(day_start - 30 * 86_400_000),
                    Some(day_start - 7 * 86_400_000),
                    true,
                )
                .unwrap();
                last_counts = (exp.len(), cmp.len());
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            last_counts
        });

        let mut last_mono = std::time::Instant::now();
        let mut deadline = last_mono + super::POLL_INTERVAL;
        let mut tick_errors_ms: Vec<u128> = Vec::new();
        let mut fake_away_count = 0usize;
        for step in 1..=3_u32 {
            let wait = deadline.saturating_duration_since(std::time::Instant::now());
            if !wait.is_zero() {
                std::thread::sleep(wait);
            }
            let now = std::time::Instant::now();
            let elapsed = now.saturating_duration_since(last_mono);
            if elapsed.as_secs() > super::SLEEP_GAP_SECS {
                fake_away_count += 1;
            }
            let err_ms = elapsed.as_millis().abs_diff(super::POLL_INTERVAL.as_millis());
            tick_errors_ms.push(err_ms);
            // 即使 OCR 阻塞且分批维护并发查库，主计时写入与非阻塞投递视觉任务仍须按 1s 节拍推进
            let seg_end = day_start + 10_000 + i64::from(step) * 1_000;
            db_bench
                .with(|c| {
                    repo::record_session_slice_with_merge(
                        c,
                        &repo::SessionSliceInput {
                            start_ms: seg_end - 1_000,
                            end_ms: seg_end,
                            app_id: Some(app_bench),
                            title_id: None,
                            stage: "flow",
                            project_id: None,
                            rule_id: None,
                            source: "auto",
                            manual_note: None,
                            keystrokes_delta: 2,
                        },
                        true,
                    )?;
                    Ok(())
                })
                .unwrap();
            visual_slot.submit(step + 1);
            deadline = super::advance_monotonic_deadline(deadline, now);
            last_mono = now;
        }

        maint_stop.store(true, std::sync::atomic::Ordering::SeqCst);
        let (exp_cnt, cmp_cnt) = maint_thread.join().unwrap();
        let _ = ocr_release_tx.send(());
        visual_slot.stop();
        ocr_worker.join().unwrap();

        assert_eq!(exp_cnt, 650, "batched maintenance scan must find all 650 old frames across batches");
        assert_eq!(cmp_cnt, 0);
        assert_eq!(fake_away_count, 0, "OCR block + concurrent maintenance must cause 0 false away");
        tick_errors_ms.sort_unstable();
        let p95_ms = tick_errors_ms[tick_errors_ms.len() - 1];
        assert!(p95_ms <= 200, "1s pacing P95 error exceeded 200ms: {p95_ms}ms");

        // 模拟连续 30 分钟（1800 拍）存在 5~45ms 随机抖动时，固定单调截止时间累计误差 <= 2s（实为 0ms）
        let sim_start = std::time::Instant::now();
        let mut sim_deadline = sim_start + super::POLL_INTERVAL;
        for tick in 0..1800_u64 {
            let jitter = std::time::Duration::from_millis(5 + (tick * 17) % 40);
            let woke_at = sim_deadline + jitter;
            sim_deadline = super::advance_monotonic_deadline(sim_deadline, woke_at);
        }
        let expected_end = sim_start + super::POLL_INTERVAL * 1801;
        assert_eq!(
            sim_deadline, expected_end,
            "30-minute monotonic deadline schedule must have 0ms cumulative drift"
        );
    }

    #[test]
    fn stage3_same_ms_keyset_pagination_single_app_detail_and_async_shutdown_gates() {
        let db = std::sync::Arc::new(Db::open_in_memory().unwrap());
        let day_key = "2026-12-13";
        let (day_start, _) = repo::local_day_bounds(day_key).unwrap();
        let same_ts = day_start - 40 * 86_400_000;

        let (app_a_id, app_b_id, target_frame_id) = db
            .with(|c| {
                let a = repo::upsert_app(
                    c,
                    &UpsertAppParams {
                        exe_key: "code.exe",
                        display_name: "VS Code",
                        exe_path: None,
                        icon_rel_path: None,
                        dominant_color: None,
                        default_stage: "flow",
                    },
                )?;
                let b = repo::upsert_app(
                    c,
                    &UpsertAppParams {
                        exe_key: "chrome.exe",
                        display_name: "Chrome",
                        exe_path: None,
                        icon_rel_path: None,
                        dominant_color: None,
                        default_stage: "browse",
                    },
                )?;
                // 1. Item 4：插入 650 条完全相同 ts_ms 的历史帧，校验 (ts_ms, id) SQL 键集分页跨批 0 漏行、0 重复
                let tx = c.unchecked_transaction()?;
                for i in 0..650_i64 {
                    tx.execute(
                        "INSERT INTO sr_frames (ts_ms, app_id, rel_path, width, height, bytes, dhash_hex, ocr_text, compressed, starred)
                         VALUES (?1, ?2, ?3, 1280, 720, 2048, '00', 'orig-local', 0, 0)",
                        rusqlite::params![same_ts, a.id, format!("screen_record/same/f{i}.webp")],
                    )?;
                }
                // 插入一条当日帧与会话供单应用详情核对
                tx.execute(
                    "INSERT INTO sr_frames (ts_ms, app_id, rel_path, width, height, bytes, dhash_hex, ocr_text, compressed, starred)
                     VALUES (?1, ?2, 'screen_record/today/b0.webp', 1280, 720, 4096, '11', 'today-b', 0, 0)",
                    rusqlite::params![day_start + 3_600_000, b.id],
                )?;
                tx.commit()?;
                let fid: i64 = c.query_row(
                    "SELECT id FROM sr_frames WHERE app_id = ?1 ORDER BY id ASC LIMIT 1",
                    [a.id],
                    |r| r.get(0),
                )?;
                Ok((a.id, b.id, fid))
            })
            .unwrap();

        let (expired_ids, compress_rows) = super::storage_stats::select_maintenance_candidates_batched(
            &db,
            Some(same_ts + 1),
            None,
            true,
        )
        .unwrap();
        let unique_ids: std::collections::HashSet<i64> = expired_ids.iter().copied().collect();
        assert_eq!(expired_ids.len(), 650, "same-ms keyset pagination must not skip any row");
        assert_eq!(unique_ids.len(), 650, "same-ms keyset pagination must not duplicate any row");
        assert!(compress_rows.is_empty());

        // 2. Item 8：自动维护支持在批次边界即时响应取消信号
        let cancel_flag = std::sync::atomic::AtomicBool::new(true);
        let (c_exp, c_cmp, interrupted) =
            super::storage_stats::select_maintenance_candidates_batched_cancellable(
                &db,
                Some(same_ts + 1),
                None,
                true,
                Some(&cancel_flag),
            )
            .unwrap();
        assert!(interrupted);
        assert!(c_exp.is_empty() && c_cmp.is_empty());

        // 3. Item 3：单应用详情窄查询结果与全量汇总严格一致
        db.with(|c| {
            let full = repo::query_apps_summary(c, day_key)?;
            let b_card = full.iter().find(|x| x.app.id == app_b_id).unwrap();
            let detail = repo::query_app_detail(c, app_b_id, day_key, 7)?;
            assert_eq!(detail.app.id, app_b_id);
            assert_eq!(detail.today_ms, b_card.today_ms);
            assert_eq!(detail.today_frames, b_card.today_frames);
            assert_eq!(detail.week_frames, b_card.week_frames);
            assert_eq!(detail.month_frames, b_card.month_frames);
            assert_eq!(detail.frames.len(), 1);
            let _ = app_a_id;
            Ok(())
        })
        .unwrap();

        // 4. Item 8：后台云端 OCR 等 DB 锁期间收到停机信号，取得锁后必须放弃写库（0 写库）
        let stop_flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (held_tx, held_rx) = std::sync::mpsc::channel();
        let db_hold = std::sync::Arc::clone(&db);
        let stop_hold = std::sync::Arc::clone(&stop_flag);
        let holder = std::thread::spawn(move || {
            db_hold
                .with(|_| {
                    held_tx.send(()).unwrap();
                    std::thread::sleep(std::time::Duration::from_millis(25));
                    stop_hold.store(true, std::sync::atomic::Ordering::SeqCst);
                    Ok(())
                })
                .unwrap();
        });
        held_rx.recv().unwrap();
        let wrote = super::ocr_pipeline::commit_background_ocr_result_if_running(
            &db,
            &stop_flag,
            target_frame_id,
            "cloud-should-not-write",
            "siliconflow",
            Some(0.95),
            day_start + 5_000,
        )
        .unwrap();
        holder.join().unwrap();
        assert!(!wrote, "stop signaled while waiting on DB mutex must abort OCR write");
        let persisted_ocr: String = db
            .with(|c| {
                let s: String = c.query_row(
                    "SELECT ocr_text FROM sr_frames WHERE id = ?1",
                    [target_frame_id],
                    |r| r.get(0),
                )?;
                Ok(s)
            })
            .unwrap();
        assert_eq!(persisted_ocr, "orig-local");

        // 5. R6：OCR WorkerLifecycleController 状态机 —— 真实多线程 Tokio 阻塞任务（无法被 abort 立即终止）
        //    超时后必须维持 Stopping、保留句柄、拒绝二次启动；解除阻塞确认完成后才迁回 Stopped 并允许重启，且旧代次令牌永久失效
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        let ctrl = super::ocr_pipeline::WorkerLifecycleController::<tokio::task::JoinHandle<()>>::default();
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let (gen1, cancel1) = ctrl
            .try_start(
                |h| h.is_finished(),
                |_gen, _c| {
                    rt.spawn(async move {
                        let _ = entered_tx.send(());
                        // 刻意使用同步 recv 模拟正在阻塞同步段的不可立即取消区间
                        let _ = release_rx.recv();
                    })
                },
            )
            .expect("first start must succeed");
        assert_eq!(gen1, 1);
        assert_eq!(ctrl.phase(), super::ocr_pipeline::WorkerLifecycle::Running);
        entered_rx.recv().unwrap();

        // 等待/取消超时：任务仍在阻塞中，不得错误复位为 Stopped
        let finished_early = ctrl.wait_or_abort(
            |h| h.is_finished(),
            |h| h.abort(),
            std::time::Duration::from_millis(20),
            std::time::Duration::from_millis(30),
        );
        assert!(!finished_early, "blocked task must not report finished before unblock");
        assert_eq!(
            ctrl.phase(),
            super::ocr_pipeline::WorkerLifecycle::Stopping,
            "timeout must keep Stopping phase"
        );
        assert!(ctrl.has_tracked_handle(), "timeout must keep tracking old handle");
        assert!(cancel1.load(std::sync::atomic::Ordering::SeqCst));
        // 处于 Stopping 且旧任务未结束时，严禁启动新 worker
        assert!(
            ctrl.try_start(|h| h.is_finished(), |_, _| rt.spawn(async {})).is_none(),
            "second start must be rejected while old task is still Stopping"
        );

        // 解除阻塞并等待真正结束，随后回收成功并允许第 2 代启动
        let _ = release_tx.send(());
        let reap_deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while ctrl.try_reap(|h| h.is_finished()) != super::ocr_pipeline::WorkerLifecycle::Stopped {
            assert!(std::time::Instant::now() < reap_deadline, "task must finish after unblock");
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert!(!ctrl.has_tracked_handle());
        let (gen2, cancel2) = ctrl
            .try_start(|h| h.is_finished(), |_, _| rt.spawn(async {}))
            .expect("start must succeed once old task is confirmed finished");
        assert_eq!(gen2, 2);
        assert!(!cancel2.load(std::sync::atomic::Ordering::SeqCst));
        // 旧代次令牌即使在新一代启动后也永久为 true，绝不会恢复派发或写库
        assert!(cancel1.load(std::sync::atomic::Ordering::SeqCst));
        assert!(
            !super::ocr_pipeline::commit_background_ocr_result_if_running(
                &db,
                &cancel1,
                target_frame_id,
                "stale-gen1-should-not-write",
                "siliconflow",
                Some(0.99),
                day_start + 6_000,
            )
            .unwrap()
        );

        // 6. R7：分页可中断 flush_pending_unlinks_cancellable 与可中断 acquire_maint_lock_cancellable
        let tmp_r7 = std::env::temp_dir().join(format!(
            "dato-ocr-r7-maint-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp_r7).unwrap();
        let db_r7 = std::sync::Arc::new(Db::open_in_memory().unwrap());
        db_r7
            .with(|c| {
                let tx = c.unchecked_transaction()?;
                for i in 0..120_u32 {
                    let p = tmp_r7.join(format!("orphan-{i:03}.webp"));
                    std::fs::write(&p, b"x").unwrap();
                    super::storage_stats::enqueue_pending_unlink_tx(&tx, &p)?;
                }
                tx.commit()?;
                Ok(())
            })
            .unwrap();
        // 预先置停：必须立刻返回 interrupted=true 且保留全部 120 条待删项
        let stop_flush = std::sync::atomic::AtomicBool::new(true);
        let (c_done, c_fail, was_int) =
            super::storage_stats::flush_pending_unlinks_cancellable(&db_r7, Some(&stop_flush));
        assert!(was_int && c_done == 0 && c_fail == 0);
        let remain_unlinks: i64 = db_r7
            .with(|c| {
                let n: i64 = c.query_row(
                    "SELECT COUNT(*) FROM kv WHERE key LIKE 'sr:pending_unlink:%'",
                    [],
                    |r| r.get(0),
                )?;
                Ok(n)
            })
            .unwrap();
        assert_eq!(remain_unlinks, 120);
        // 放开后完整分页清理全部 120 条（跨越 100 条单批上限）
        stop_flush.store(false, std::sync::atomic::Ordering::SeqCst);
        let (all_done, all_fail, all_int) =
            super::storage_stats::flush_pending_unlinks_cancellable(&db_r7, Some(&stop_flush));
        assert!(!all_int && all_done == 120 && all_fail == 0);
        let _ = std::fs::remove_dir_all(&tmp_r7);

        // 另一线程长持维护锁时，自动维护线程收到停止后在有限时间内返回 None，绝不无限等待
        let test_maint_lock = std::sync::Arc::new(parking_lot::Mutex::new(()));
        let maint_cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let _held_guard = test_maint_lock.lock();
        let lock_w = std::sync::Arc::clone(&test_maint_lock);
        let cancel_w = std::sync::Arc::clone(&maint_cancel);
        let waiter = std::thread::spawn(move || {
            let t0 = std::time::Instant::now();
            let got = super::storage_stats::acquire_maint_lock_cancellable(&lock_w, &cancel_w);
            (got.is_some(), t0.elapsed())
        });
        std::thread::sleep(std::time::Duration::from_millis(30));
        maint_cancel.store(true, std::sync::atomic::Ordering::SeqCst);
        let (acquired, wait_dur) = waiter.join().unwrap();
        assert!(!acquired, "cancelled maint lock acquisition must return None");
        assert!(
            wait_dur < std::time::Duration::from_millis(500),
            "cancelled maint lock must return promptly, took {wait_dur:?}"
        );
        drop(_held_guard);

        // 7. Evidence #3：从旧版 016 数据库升级到 017，验证 idx_sr_frames_ts_maint_cover 重建列序与查询计划无 TEMP B-TREE
        let tmp_mig = std::env::temp_dir().join(format!(
            "dato-ocr-mig17-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp_mig).unwrap();
        let mig_db_path = tmp_mig.join("legacy16.db");
        {
            let initial_db = Db::open(&mig_db_path).unwrap();
            // 回退模拟旧版 016 索引与表结构（回滚 017/018/019/020 变更）并设 schema_version=16，验证从 v16 升级到最新全链路
            initial_db
                .with(|c| {
                    c.execute_batch(
                        "DROP INDEX IF EXISTS idx_sr_frames_ts_maint_cover;
                         CREATE INDEX idx_sr_frames_ts_maint_cover
                           ON sr_frames(ts_ms, bytes, compressed, starred);
                         ALTER TABLE sr_sessions DROP COLUMN manual_override;
                         ALTER TABLE sr_segments DROP COLUMN retry_count;
                         ALTER TABLE sr_segments DROP COLUMN next_retry_at;
                         DROP TABLE IF EXISTS sr_segments_staging;
                         DELETE FROM schema_version WHERE version >= 17;",
                    )?;
                    Ok(())
                })
                .unwrap();
        }
        {
            let upgraded = Db::open(&mig_db_path).unwrap();
            upgraded
                .with(|c| {
                    let ver: i64 = c.query_row(
                        "SELECT MAX(version) FROM schema_version",
                        [],
                        |r| r.get(0),
                    )?;
                    assert!(ver >= 17, "migration 017 must apply to legacy v16 database");
                    let cols: Vec<String> = {
                        let mut stmt = c.prepare("PRAGMA index_xinfo('idx_sr_frames_ts_maint_cover')")?;
                        let rows = stmt.query_map([], |r| {
                            Ok((r.get::<_, i64>(5)?, r.get::<_, Option<String>>(2)?))
                        })?;
                        let mut out = Vec::new();
                        for r in rows {
                            let (is_key, name) = r?;
                            if is_key != 0 {
                                out.push(name.unwrap_or_else(|| "rowid".into()));
                            }
                        }
                        out
                    };
                    assert_eq!(
                        cols,
                        vec!["ts_ms", "id", "bytes", "compressed", "starred"],
                        "rebuilt index key columns must place id right after ts_ms"
                    );
                    let plan_sql = format!(
                        "EXPLAIN QUERY PLAN {}",
                        super::storage_stats::MAINT_SCAN_BATCH_SQL
                            .replace("?1", "2000")
                            .replace("?2", "0")
                            .replace("?3", "0")
                            .replace("?4", "500")
                    );
                    let mut stmt = c.prepare(&plan_sql)?;
                    let details: Vec<String> = stmt
                        .query_map([], |r| r.get::<_, String>(3))?
                        .flatten()
                        .collect();
                    assert!(
                        details.iter().any(|d| d.contains("COVERING INDEX idx_sr_frames_ts_maint_cover")),
                        "upgraded v17 plan must use covering index, got: {details:?}"
                    );
                    assert!(
                        !details.iter().any(|d| d.contains("USE TEMP B-TREE")),
                        "upgraded v17 keyset query must not require TEMP B-TREE, got: {details:?}"
                    );
                    Ok(())
                })
                .unwrap();
        }
        let _ = std::fs::remove_dir_all(&tmp_mig);
    }

    /// 阶段 3 实测专项压测（真磁盘 SQLite + 真实 20s OCR 阻塞 + 真实 60s 并发维护扫描 + 60 拍实测 1s 计时节拍）。
    /// 手动执行：`cargo test --manifest-path src-tauri/Cargo.toml --lib stage3_real_20s_ocr_60s_maintenance_pacing_benchmark -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn stage3_real_20s_ocr_60s_maintenance_pacing_benchmark() {
        let tmp_dir = std::env::temp_dir().join(format!(
            "dato-ocr-stage3-bench-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let db_path = tmp_dir.join("bench.db");
        let db = std::sync::Arc::new(Db::open(&db_path).unwrap());

        let day_key = "2026-12-13";
        let (day_start, _) = repo::local_day_bounds(day_key).unwrap();
        let old_ts = day_start - 40 * 86_400_000;

        let app_id = db
            .with(|c| {
                let a = repo::upsert_app(
                    c,
                    &UpsertAppParams {
                        exe_key: "code.exe",
                        display_name: "VS Code",
                        exe_path: None,
                        icon_rel_path: None,
                        dominant_color: None,
                        default_stage: "flow",
                    },
                )?;
                // 写入 3000 帧（含 700 条同毫秒 + 2300 条分布时间戳），构造真实磁盘 WAL 压力
                let tx = c.unchecked_transaction()?;
                for i in 0..3000_i64 {
                    let ts = if i < 700 { old_ts } else { old_ts + i * 1_000 };
                    tx.execute(
                        "INSERT INTO sr_frames (ts_ms, app_id, rel_path, width, height, bytes, dhash_hex, ocr_text, compressed, starred)
                         VALUES (?1, ?2, ?3, 1280, 720, 16384, 'aa', 'bench ocr payload text', 0, 0)",
                        rusqlite::params![ts, a.id, format!("screen_record/bench/f{i}.webp")],
                    )?;
                }
                tx.commit()?;
                Ok(a.id)
            })
            .unwrap();

        // 1. 真实阻塞 20 秒的 OCR 模拟工作线程（验证 BoundedLatestSlot 绝不阻塞主计时线程）
        let visual_slot = std::sync::Arc::new(super::capture_worker::BoundedLatestSlot::<u32>::default());
        let (ocr_started_tx, ocr_started_rx) = std::sync::mpsc::channel();
        let vs_w = std::sync::Arc::clone(&visual_slot);
        let ocr_worker = std::thread::spawn(move || {
            let mut blocked_once = false;
            while let Some(_id) = vs_w.take_blocking() {
                if !blocked_once {
                    blocked_once = true;
                    let _ = ocr_started_tx.send(());
                    std::thread::sleep(std::time::Duration::from_secs(20));
                }
            }
        });
        assert!(visual_slot.submit(1));
        ocr_started_rx.recv().unwrap();

        // 2. 持续 60 秒并发执行真实分批覆盖索引维护扫描 + pending_unlink 刷新
        let db_m = std::sync::Arc::clone(&db);
        let maint_stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let ms_w = std::sync::Arc::clone(&maint_stop);
        let maint_runs = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let mr_w = std::sync::Arc::clone(&maint_runs);
        let maint_thread = std::thread::spawn(move || {
            while !ms_w.load(std::sync::atomic::Ordering::SeqCst) {
                let (exp, _cmp, interrupted) =
                    super::storage_stats::select_maintenance_candidates_batched_cancellable(
                        &db_m,
                        Some(day_start - 30 * 86_400_000),
                        Some(day_start - 7 * 86_400_000),
                        true,
                        Some(&ms_w),
                    )
                    .unwrap();
                if !interrupted {
                    assert_eq!(exp.len(), 3000);
                    mr_w.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                }
                let _ = super::storage_stats::flush_pending_unlinks(&db_m);
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
        });

        // 3. 真实运行 60 秒（60 拍）1 秒绝对单调 deadline 计时循环，使用真实时间戳计算记录时长
        let bench_start = std::time::Instant::now();
        let mut last_mono = bench_start;
        let mut deadline = bench_start + super::POLL_INTERVAL;
        let mut tick_errors_ms: Vec<u128> = Vec::with_capacity(60);
        let mut fake_away_count = 0usize;
        let mut prev_wall_ms = crate::storage::now_ms();

        for step in 1..=60_u32 {
            let wait = deadline.saturating_duration_since(std::time::Instant::now());
            if !wait.is_zero() {
                std::thread::sleep(wait);
            }
            let now_mono = std::time::Instant::now();
            let elapsed = now_mono.saturating_duration_since(last_mono);
            let now_wall_ms = crate::storage::now_ms();
            let wall_gap = now_wall_ms - prev_wall_ms;
            if super::is_sleep_away_gap(false, elapsed, wall_gap) {
                fake_away_count += 1;
            }
            let err_ms = elapsed.as_millis().abs_diff(super::POLL_INTERVAL.as_millis());
            tick_errors_ms.push(err_ms);

            let seg_start = prev_wall_ms.min(now_wall_ms);
            let seg_end = now_wall_ms.max(seg_start + 1);
            db.with(|c| {
                repo::record_session_slice_with_merge(
                    c,
                    &repo::SessionSliceInput {
                        start_ms: seg_start,
                        end_ms: seg_end,
                        app_id: Some(app_id),
                        title_id: None,
                        stage: "flow",
                        project_id: None,
                        rule_id: None,
                        source: "auto",
                        manual_note: None,
                        keystrokes_delta: 3,
                    },
                    true,
                )?;
                Ok(())
            })
            .unwrap();
            visual_slot.submit(step + 1);
            prev_wall_ms = seg_end;
            deadline = super::advance_monotonic_deadline(deadline, now_mono);
            last_mono = now_mono;
        }

        let wall_elapsed_ms = bench_start.elapsed().as_millis();
        maint_stop.store(true, std::sync::atomic::Ordering::SeqCst);
        maint_thread.join().unwrap();
        visual_slot.stop();
        ocr_worker.join().unwrap();

        // 直接从真实磁盘 SQLite `sr_sessions` 回查 away 条数与合并后并集持久化时长（Evidence #2）
        let (db_away_count, db_recorded_ms): (i64, i64) = db
            .with(|c| {
                let away_cnt: i64 = c.query_row(
                    "SELECT COUNT(*) FROM sr_sessions WHERE stage = 'away'",
                    [],
                    |r| r.get(0),
                )?;
                let mut stmt = c.prepare(
                    "SELECT start_ms, end_ms FROM sr_sessions WHERE stage != 'away' ORDER BY start_ms ASC",
                )?;
                let intervals: Vec<(i64, i64)> = stmt
                    .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect::<Result<Vec<_>, _>>()?;
                let mut merged_ms = 0i64;
                let mut cur: Option<(i64, i64)> = None;
                for (s, e) in intervals {
                    match cur {
                        None => cur = Some((s, e)),
                        Some((cs, ce)) if s <= ce => cur = Some((cs, ce.max(e))),
                        Some((cs, ce)) => {
                            merged_ms += (ce - cs).max(0);
                            cur = Some((s, e));
                        }
                    }
                }
                if let Some((cs, ce)) = cur {
                    merged_ms += (ce - cs).max(0);
                }
                Ok((away_cnt, merged_ms))
            })
            .unwrap();
        drop(db);
        let _ = std::fs::remove_dir_all(&tmp_dir);

        tick_errors_ms.sort_unstable();
        let p50_ms = tick_errors_ms[tick_errors_ms.len() / 2];
        let p95_idx = ((tick_errors_ms.len() * 95) / 100).min(tick_errors_ms.len() - 1);
        let p95_ms = tick_errors_ms[p95_idx];
        let max_ms = *tick_errors_ms.last().unwrap();
        let completed_maint_scans = maint_runs.load(std::sync::atomic::Ordering::Relaxed);
        let drift_ms = (db_recorded_ms as i128 - wall_elapsed_ms as i128).abs();

        println!(
            "[STAGE3_BENCH_60S] ticks=60 wall_elapsed_ms={} db_recorded_ms={} drift_ms={} fake_away={} db_away={} p50_err_ms={} p95_err_ms={} max_err_ms={} maint_full_scans_3000rows={}",
            wall_elapsed_ms,
            db_recorded_ms,
            drift_ms,
            fake_away_count,
            db_away_count,
            p50_ms,
            p95_ms,
            max_ms,
            completed_maint_scans
        );

        assert_eq!(fake_away_count, 0, "20s visual block + 60s concurrent maint must produce 0 fake away");
        assert_eq!(db_away_count, 0, "persisted sr_sessions must contain 0 away records");
        assert!(p95_ms <= 200, "60s real pacing P95 error must be <= 200ms, got {p95_ms}ms");
        assert!(drift_ms <= 2_000, "60s DB persisted vs wall drift must be <= 2000ms, got {drift_ms}ms");
        assert!(completed_maint_scans > 0, "concurrent 3000-row batched maintenance must complete scans");
    }

    #[test]
    fn tracker_wait_until_wakes_immediately_on_wake_seq_increment() {
        use std::sync::atomic::{AtomicBool, AtomicU64};
        use std::sync::Arc;
        use std::time::{Duration, Instant};

        use parking_lot::{Condvar, Mutex};

        use super::{LiveState, TrackerRuntime};

        let runtime = Arc::new(TrackerRuntime {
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
            live: Mutex::new(LiveState::default()),
        });

        let rt_bg = Arc::clone(&runtime);
        let observed = runtime.snapshot_wake_seq();
        let t0 = Instant::now();
        let waker = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(30));
            rt_bg.wake_tracker();
        });
        let woken = runtime.wait_until(t0 + Duration::from_secs(30), observed);
        let elapsed = t0.elapsed();
        let _ = waker.join();
        assert!(woken, "wait_until must return true when woken by wake_tracker");
        assert!(
            elapsed < Duration::from_secs(2),
            "wait_until must wake promptly instead of sleeping to deadline, got {:?}",
            elapsed
        );

        // 采样/写库期间到达的切窗唤醒绝不能在下一轮 wait_until 中丢失
        let pre_sample_seq = runtime.snapshot_wake_seq();
        runtime.wake_tracker();
        let t1 = Instant::now();
        let woken_after_work = runtime.wait_until(t1 + Duration::from_secs(30), pre_sample_seq);
        assert!(woken_after_work, "pre-wait wake_tracker must wake wait_until immediately");
        assert!(
            t1.elapsed() < Duration::from_millis(200),
            "pre-wait wake must not sleep to deadline"
        );
    }
}
