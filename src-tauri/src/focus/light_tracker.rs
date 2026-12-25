//! 专注轻量前台追踪器：
//! - 屏幕时间开启时，零额外轮询搭便车消费 `tracker_loop` 的采样；
//! - 屏幕时间关闭且平台支持时，仅在专注 `running` 期间按需启动独立事件监听 + 3 秒心跳，
//!   暂停/结束后立刻卸载钩子并退出（静息 0 Hz）。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use parking_lot::{Condvar, Mutex};
use rusqlite::OptionalExtension;
use tauri::AppHandle;

use crate::focus::model::FocusActivitySliceRow;
use crate::focus::review::{load_rule_context, resolve_verdict, ActivityVerdict, RuleContext};
use crate::focus::stasis::{self, StasisEval};
use crate::platform::{self, ActiveWindowSample, ForegroundWatchGuard};
use crate::screen_record::{privacy_guard, rules::parse_window_title};
use crate::state::state;
use crate::storage::{focus as repo, now_ms};

const DISTRACT_DEBOUNCE: Duration = Duration::from_secs(5);
const STANDALONE_HEARTBEAT: Duration = Duration::from_secs(3);
const AUDIO_PROBE_INTERVAL: Duration = Duration::from_secs(10);
const WIDGET_FS_CHECK_INTERVAL: Duration = Duration::from_millis(1_200);
const MAX_STEP_MS: i64 = 15_000;
const PRIVACY_CACHE_TTL: Duration = Duration::from_secs(60);

#[derive(Clone)]
struct PrevWindow {
    hwnd: u64,
    exe_key: String,
    display_name: String,
    title: String,
    is_private: bool,
}

enum SliceTarget {
    Prev(PrevWindow),
    Current,
    None,
}

#[derive(Clone, Debug)]
pub(crate) struct StaticIdleTracker {
    pub last_change_mono: Instant,
    pub last_audio_alive_mono: Option<Instant>,
    pub last_audio_probe_mono: Option<Instant>,
}

impl StaticIdleTracker {
    pub(crate) fn new(now_mono: Instant) -> Self {
        Self {
            last_change_mono: now_mono,
            last_audio_alive_mono: None,
            last_audio_probe_mono: None,
        }
    }

    pub(crate) fn on_foreground_changed(&mut self, now_mono: Instant) {
        self.last_change_mono = now_mono;
        self.last_audio_alive_mono = None;
        self.last_audio_probe_mono = None;
    }

    pub(crate) fn on_input_active(&mut self) {
        self.last_audio_alive_mono = None;
        self.last_audio_probe_mono = None;
    }

    pub(crate) fn should_probe_audio(
        &self,
        now_mono: Instant,
        idle_ms: i64,
        threshold_ms: i64,
        audio_keeps_alive: bool,
        is_locked_or_inactive: bool,
    ) -> bool {
        if !audio_keeps_alive || threshold_ms <= 0 || idle_ms < threshold_ms {
            return false;
        }
        let unchanged_ms = now_mono.saturating_duration_since(self.last_change_mono).as_millis() as i64;
        if !is_locked_or_inactive && unchanged_ms < threshold_ms {
            return false;
        }
        self.last_audio_probe_mono
            .is_none_or(|t| now_mono.saturating_duration_since(t) >= AUDIO_PROBE_INTERVAL)
    }

    pub(crate) fn record_audio_probe(&mut self, now_mono: Instant, active: bool) {
        self.last_audio_probe_mono = Some(now_mono);
        if active {
            self.last_audio_alive_mono = Some(now_mono);
        }
    }

    /// 结合视觉静止探测与音频保活双门控，返回 `Some((frozen_since_ms, reason))`。
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn evaluate_with_stasis(
        &self,
        stasis: StasisEval,
        now_mono: Instant,
        now_wall: i64,
        idle_ms: i64,
        threshold_ms: i64,
        open_span_start_ms: i64,
        is_locked_or_inactive: bool,
    ) -> Option<(i64, &'static str)> {
        if threshold_ms <= 0 {
            return None;
        }
        match stasis {
            StasisEval::Active | StasisEval::ActiveMotion | StasisEval::PendingBaseline => None,
            StasisEval::StaticFallback => self
                .evaluate_auto_pause(
                    now_mono,
                    now_wall,
                    idle_ms,
                    threshold_ms,
                    open_span_start_ms,
                    is_locked_or_inactive,
                )
                .map(|frozen| {
                    let reason = if is_locked_or_inactive {
                        "screen_locked"
                    } else {
                        "auto_static_5m"
                    };
                    (frozen, reason)
                }),
            StasisEval::VerifiedStatic {
                since_mono,
                since_wall_ms,
            } => {
                let audio_silent_ms = self
                    .last_audio_alive_mono
                    .map(|t| now_mono.saturating_duration_since(t).as_millis() as i64)
                    .unwrap_or(i64::MAX);
                let visual_static_ms = now_mono
                    .saturating_duration_since(since_mono)
                    .as_millis() as i64;
                let unchanged_ms = now_mono
                    .saturating_duration_since(self.last_change_mono)
                    .as_millis() as i64;
                let effective_stasis_ms = idle_ms
                    .min(visual_static_ms)
                    .min(audio_silent_ms)
                    .min(unchanged_ms);
                if effective_stasis_ms >= threshold_ms {
                    let frozen = since_wall_ms
                        .max(now_wall.saturating_sub(effective_stasis_ms))
                        .max(open_span_start_ms);
                    Some((frozen, "auto_static_5m"))
                } else {
                    None
                }
            }
        }
    }

    /// 返回 `Some(frozen_since_ms)` 表示应触发静态/离开自动暂停。
    pub(crate) fn evaluate_auto_pause(
        &self,
        now_mono: Instant,
        now_wall: i64,
        idle_ms: i64,
        threshold_ms: i64,
        open_span_start_ms: i64,
        is_locked_or_inactive: bool,
    ) -> Option<i64> {
        if threshold_ms <= 0 {
            return None;
        }
        let audio_silent_ms = self
            .last_audio_alive_mono
            .map(|t| now_mono.saturating_duration_since(t).as_millis() as i64)
            .unwrap_or(i64::MAX);
        let effective_idle_ms = idle_ms.min(audio_silent_ms);
        let unchanged_ms = now_mono.saturating_duration_since(self.last_change_mono).as_millis() as i64;
        if effective_idle_ms >= threshold_ms && (is_locked_or_inactive || unchanged_ms >= threshold_ms) {
            Some(now_wall.saturating_sub(effective_idle_ms).max(open_span_start_ms))
        } else {
            None
        }
    }
}

struct ObservationState {
    session_id: String,
    last_obs_mono: Option<Instant>,
    prev_win: Option<PrevWindow>,
    idle: StaticIdleTracker,
    distract_since: Option<Instant>,
    rule_cache_gen: u64,
    cached_rules: Option<RuleContext>,
    privacy_cache: HashMap<String, (Instant, bool, bool)>,
}

impl Default for ObservationState {
    fn default() -> Self {
        Self {
            session_id: String::new(),
            last_obs_mono: None,
            prev_win: None,
            idle: StaticIdleTracker::new(Instant::now()),
            distract_since: None,
            rule_cache_gen: 0,
            cached_rules: None,
            privacy_cache: HashMap::new(),
        }
    }
}

struct WatcherControl {
    lifecycle_lock: Mutex<()>,
    running: AtomicBool,
    exiting: AtomicBool,
    stop: AtomicBool,
    wake_seq: Mutex<u64>,
    wake_cv: Condvar,
    thread_id: Mutex<Option<std::thread::ThreadId>>,
    handle: Mutex<Option<std::thread::JoinHandle<()>>>,
}

static OBS: OnceLock<Mutex<ObservationState>> = OnceLock::new();
static RULE_CACHE_GEN: AtomicU64 = AtomicU64::new(1);
static WATCHER: OnceLock<WatcherControl> = OnceLock::new();
static LAST_WIDGET_FS_CHECK: Mutex<Option<Instant>> = Mutex::new(None);

fn maybe_check_widget_fullscreen(app: &AppHandle, now_mono: Instant) {
    let due = {
        let mut last = LAST_WIDGET_FS_CHECK.lock();
        if last.is_none_or(|t| now_mono.saturating_duration_since(t) >= WIDGET_FS_CHECK_INTERVAL) {
            *last = Some(now_mono);
            true
        } else {
            false
        }
    };
    if due {
        super::widget::on_foreground_changed(app);
    }
}

fn obs() -> &'static Mutex<ObservationState> {
    OBS.get_or_init(|| Mutex::new(ObservationState::default()))
}

fn watcher() -> &'static WatcherControl {
    WATCHER.get_or_init(|| WatcherControl {
        lifecycle_lock: Mutex::new(()),
        running: AtomicBool::new(false),
        exiting: AtomicBool::new(false),
        stop: AtomicBool::new(false),
        wake_seq: Mutex::new(0),
        wake_cv: Condvar::new(),
        thread_id: Mutex::new(None),
        handle: Mutex::new(None),
    })
}

fn is_watcher_thread(w: &WatcherControl) -> bool {
    w.thread_id
        .lock()
        .is_some_and(|tid| tid == std::thread::current().id())
}

pub(crate) fn invalidate_rule_cache() {
    RULE_CACHE_GEN.fetch_add(1, Ordering::SeqCst);
}

pub(crate) fn reset_session_tracking() {
    {
        let mut o = obs().lock();
        o.session_id.clear();
        o.last_obs_mono = None;
        o.prev_win = None;
        o.idle = StaticIdleTracker::new(Instant::now());
        o.distract_since = None;
        o.cached_rules = None;
    }
    stasis::reset();
    *LAST_WIDGET_FS_CHECK.lock() = None;
}

/// 暂停 / 结束 / 切会话前把驻留在内存中的尾段活跃窗口切片落盘，避免丢失最后一段停留。
pub(crate) fn flush_active_slice(app: &AppHandle, session_id: &str, now_wall: i64) {
    let now_mono = Instant::now();
    let pending = {
        let mut o = obs().lock();
        if o.session_id != session_id {
            return;
        }
        let prev = o.prev_win.take();
        let step_ms = o
            .last_obs_mono
            .replace(now_mono)
            .map(|p| now_mono.saturating_duration_since(p).as_millis().min(MAX_STEP_MS as u128) as i64)
            .unwrap_or(0);
        prev.filter(|_| step_ms > 0).map(|pw| (pw, step_ms))
    };
    if let Some((prev, step_ms)) = pending {
        let slice = build_slice(
            session_id,
            now_wall.saturating_sub(step_ms),
            now_wall,
            &prev.exe_key,
            &prev.display_name,
            &prev.title,
            prev.is_private,
        );
        if let Err(err) = state(app).db.with(|c| repo::append_or_merge_activity_slice(c, &slice)) {
            tracing::debug!("落盘尾段专注活动切片失败：{err}");
        }
    }
}

/// 由 `screen_record/tracker_loop.rs`（`if is_away` 之前）及独立监听线程共同调用。
/// 非专注运行态下仅做一次无锁原子读即刻返回。
pub fn on_tracker_observation(app: &AppHandle, sample: &ActiveWindowSample) {
    if !super::service::has_active_session() {
        return;
    }
    let now_mono = Instant::now();
    maybe_check_widget_fullscreen(app, now_mono);
    if !super::service::is_running() {
        return;
    }
    super::service::maybe_chime_overtime(app);
    let Some(ctx) = super::service::running_tracker_context() else {
        return;
    };

    let now_wall = now_ms();
    let exe_lower = sample.exe_key.trim().to_ascii_lowercase();
    let cur_inactive = sample.is_locked_or_inactive || exe_lower.is_empty();
    let cur_gen = RULE_CACHE_GEN.load(Ordering::Acquire);

    // 0. 缓存命中检查（绝不持 OBS 锁跨 DB 查询）
    let (need_rules, cached_privacy) = {
        let o = obs().lock();
        let need_rules = o.session_id != ctx.session_id
            || o.cached_rules.is_none()
            || o.rule_cache_gen != cur_gen;
        let cached_privacy = if exe_lower.is_empty() {
            Some((false, false))
        } else {
            o.privacy_cache.get(&exe_lower).and_then(|&(ts, ign, trk)| {
                (now_mono.saturating_duration_since(ts) < PRIVACY_CACHE_TTL).then_some((ign, trk))
            })
        };
        (need_rules, cached_privacy)
    };

    let fetched_rules = if need_rules {
        state(app)
            .db
            .with_read(|c| {
                let Some(row) = repo::get_session(c, &ctx.session_id)? else {
                    return Ok(None);
                };
                load_rule_context(c, &row).map(Some)
            })
            .ok()
            .flatten()
    } else {
        None
    };

    let (is_ignored, is_track_only) = match cached_privacy {
        Some(v) => v,
        None => query_sr_app_privacy(app, &exe_lower),
    };
    let cur_private =
        privacy_guard::is_private_session_window(&sample.exe_key, &sample.title, true) || is_ignored;
    let forbid_capture = cur_private || is_track_only;
    let idle_ms = i64::from(sample.idle_ms);

    let (step_ms, slice_target, reset_stasis, need_audio_probe, rule_ctx) = {
        let mut o = obs().lock();
        if cached_privacy.is_none() && !exe_lower.is_empty() {
            if o.privacy_cache.len() > 256 {
                o.privacy_cache.clear();
            }
            o.privacy_cache
                .insert(exe_lower.clone(), (now_mono, is_ignored, is_track_only));
        }

        let new_session = o.session_id != ctx.session_id;
        if new_session {
            o.session_id = ctx.session_id.clone();
            o.last_obs_mono = Some(now_mono);
            o.prev_win = None;
            o.idle = StaticIdleTracker::new(now_mono);
            o.distract_since = None;
            o.cached_rules = None;
        }
        if let Some(rc) = fetched_rules {
            o.cached_rules = Some(rc);
            o.rule_cache_gen = cur_gen;
        }

        let step_ms = if new_session {
            0
        } else {
            o.last_obs_mono
                .map(|p| now_mono.saturating_duration_since(p).as_millis().min(MAX_STEP_MS as u128) as i64)
                .unwrap_or(0)
        };
        let same_as_prev = !cur_inactive
            && o.prev_win.as_ref().is_some_and(|pw| {
                pw.hwnd == sample.hwnd && pw.title == sample.title && pw.exe_key == exe_lower
            });
        if !new_session && step_ms < 200 && same_as_prev {
            return;
        }
        o.last_obs_mono = Some(now_mono);

        // 区分切窗、续窗与锁屏/桌面空窗恢复：从空窗恢复时绝不把锁屏空档算给新聚焦应用
        let slice_target = if same_as_prev {
            SliceTarget::Current
        } else if let Some(prev) = o.prev_win.clone() {
            SliceTarget::Prev(prev)
        } else {
            SliceTarget::None
        };

        let same_state = same_as_prev || (o.prev_win.is_none() && cur_inactive);
        if !same_state {
            o.idle.on_foreground_changed(now_mono);
        }
        if ctx.auto_pause_static_ms <= 0 || idle_ms < ctx.auto_pause_static_ms {
            o.idle.on_input_active();
        }
        let reset_stasis = new_session || !same_state || ctx.auto_pause_static_ms <= 0;

        if cur_inactive {
            o.prev_win = None;
        } else {
            o.prev_win = Some(PrevWindow {
                hwnd: sample.hwnd,
                exe_key: exe_lower.clone(),
                display_name: if sample.display_name.trim().is_empty() {
                    sample.exe_key.clone()
                } else {
                    sample.display_name.clone()
                },
                title: sample.title.clone(),
                is_private: cur_private,
            });
        }

        let need_audio_probe = o.idle.should_probe_audio(
            now_mono,
            idle_ms,
            ctx.auto_pause_static_ms,
            ctx.audio_keeps_alive,
            sample.is_locked_or_inactive,
        );
        (step_ms, slice_target, reset_stasis, need_audio_probe, o.cached_rules.clone())
    };

    // 1. 双门控静态画面 / 离开自动暂停检测（绝不持 OBS 锁调用抓屏或 WASAPI）
    if reset_stasis {
        stasis::reset();
    }
    let stasis_eval = if ctx.auto_pause_static_ms > 0 {
        stasis::evaluate_global(sample, forbid_capture, idle_ms, now_mono, now_wall)
    } else {
        StasisEval::Active
    };
    let audio_active_opt = if need_audio_probe
        && matches!(
            stasis_eval,
            StasisEval::StaticFallback | StasisEval::VerifiedStatic { .. }
        )
    {
        Some(!platform::list_active_audio_apps().is_empty())
    } else {
        None
    };
    let pause_trigger = {
        let mut o = obs().lock();
        if o.session_id == ctx.session_id {
            if let Some(audio_active) = audio_active_opt {
                o.idle.record_audio_probe(now_mono, audio_active);
            }
            o.idle.evaluate_with_stasis(
                stasis_eval,
                now_mono,
                now_wall,
                idle_ms,
                ctx.auto_pause_static_ms,
                ctx.open_span_start_ms,
                sample.is_locked_or_inactive,
            )
        } else {
            None
        }
    };
    if let Some((static_frozen_since, reason)) = pause_trigger {
        stasis::reset();
        super::service::trigger_auto_pause(app, &ctx.session_id, static_frozen_since, now_wall, reason);
        return;
    }

    // 2. 落盘活动切片（切窗结算上一窗口，续窗续写当前窗口，锁屏/桌面空档丢弃）
    if step_ms > 0 {
        let slice_opt = match slice_target {
            SliceTarget::Prev(prev) => Some(build_slice(
                &ctx.session_id, now_wall - step_ms, now_wall,
                &prev.exe_key, &prev.display_name, &prev.title, prev.is_private,
            )),
            SliceTarget::Current if !cur_inactive => {
                let disp = if sample.display_name.trim().is_empty() { &sample.exe_key } else { &sample.display_name };
                Some(build_slice(
                    &ctx.session_id, now_wall - step_ms, now_wall,
                    &exe_lower, disp, &sample.title, cur_private,
                ))
            }
            _ => None,
        };
        if let Some(slice) = slice_opt {
            if let Err(err) = state(app).db.with(|c| repo::append_or_merge_activity_slice(c, &slice)) {
                tracing::debug!("写入专注活动切片失败：{err}");
            }
        }
    }

    if cur_inactive {
        return;
    }

    // 3. 实时分心状态（5 秒短暂瞥视防抖；本软件与系统壳层保持上一态不变）
    let parsed = if cur_private { Default::default() } else { parse_window_title(&exe_lower, &sample.title) };
    let verdict = if cur_private {
        ActivityVerdict::Neutral
    } else {
        rule_ctx.as_ref().map(|rc| {
            resolve_verdict(rc, &exe_lower, &sample.title, parsed.domain.as_deref(), false, sample.is_own_process)
        }).unwrap_or(ActivityVerdict::Neutral)
    };
    match verdict {
        ActivityVerdict::Inherit => {}
        ActivityVerdict::Distract => {
            let ready = {
                let mut o = obs().lock();
                let since = *o.distract_since.get_or_insert(now_mono);
                now_mono.saturating_duration_since(since) >= DISTRACT_DEBOUNCE
            };
            if ready {
                let label = parsed.domain.unwrap_or_else(|| {
                    if sample.display_name.trim().is_empty() { sample.exe_key.clone() } else { sample.display_name.clone() }
                });
                super::service::set_live_distracted(app, true, Some(label));
            }
        }
        ActivityVerdict::Aligned | ActivityVerdict::Neutral => {
            obs().lock().distract_since = None;
            super::service::set_live_distracted(app, false, None);
        }
    }
}

fn build_slice(
    session_id: &str, start_ms: i64, end_ms: i64,
    exe_lower: &str, display_name: &str, raw_title: &str, is_private: bool,
) -> FocusActivitySliceRow {
    if is_private {
        FocusActivitySliceRow {
            session_id: session_id.into(), start_ms, end_ms,
            app_id: None, title_id: None, exe_key: "__private__".into(),
            display_name: "隐私窗口".into(), subwindow_name: String::new(),
            domain: None, is_private: true,
        }
    } else {
        let parsed = parse_window_title(exe_lower, raw_title);
        FocusActivitySliceRow {
            session_id: session_id.into(), start_ms, end_ms,
            app_id: None, title_id: None, exe_key: exe_lower.into(),
            display_name: display_name.into(), subwindow_name: parsed.subwindow_name,
            domain: parsed.domain, is_private: false,
        }
    }
}

fn query_sr_app_privacy(app: &AppHandle, exe_lower: &str) -> (bool, bool) {
    state(app).db.with_read(|c| {
        let mode: Option<String> = c.query_row(
            "SELECT privacy_mode FROM sr_apps WHERE exe_key = ?1 LIMIT 1",
            [exe_lower], |r| r.get(0),
        ).optional()?;
        Ok((
            mode.as_deref() == Some("ignore"),
            mode.as_deref() == Some("track_only"),
        ))
    }).unwrap_or((false, false))
}

/// 根据当前专注状态、屏幕时间开关与平台能力同步独立轻量监听线程（静息 0 Hz）。
pub(crate) fn sync_standalone_watcher(app: &AppHandle) {
    let want = !super::service::is_shutting_down()
        && super::service::has_active_session()
        && !state(app).with_settings(|s| s.screen_record.enabled)
        && platform::supports_focus_activity_tracking();
    if want { start_standalone_watcher(app); } else { stop_standalone_watcher(); }
}

fn start_standalone_watcher(app: &AppHandle) {
    let w = watcher();
    if is_watcher_thread(w) {
        return;
    }
    let _life = w.lifecycle_lock.lock();
    if super::service::is_shutting_down() {
        return;
    }
    if w.running.load(Ordering::Acquire) && !w.exiting.load(Ordering::Acquire) && !w.stop.load(Ordering::Acquire) {
        return;
    }
    if let Some(h) = w.handle.lock().take() {
        let _ = h.join();
    }
    *w.thread_id.lock() = None;
    if super::service::is_shutting_down() || !super::service::has_active_session() {
        w.running.store(false, Ordering::SeqCst);
        w.exiting.store(false, Ordering::SeqCst);
        return;
    }
    w.stop.store(false, Ordering::SeqCst);
    w.exiting.store(false, Ordering::SeqCst);
    w.running.store(true, Ordering::SeqCst);
    let app_bg = app.clone();
    let mut tid_guard = w.thread_id.lock();
    match std::thread::Builder::new().name("focus-light-tracker".into()).spawn(move || standalone_loop(app_bg)) {
        Ok(h) => {
            *tid_guard = Some(h.thread().id());
            *w.handle.lock() = Some(h);
        }
        Err(err) => {
            w.running.store(false, Ordering::SeqCst);
            tracing::warn!("启动专注独立前台监听失败：{err}");
        }
    }
}

pub(crate) fn stop_standalone_watcher() {
    let w = watcher();
    if is_watcher_thread(w) {
        w.stop.store(true, Ordering::SeqCst);
        w.exiting.store(true, Ordering::SeqCst);
        let mut seq = w.wake_seq.lock();
        *seq = seq.wrapping_add(1);
        w.wake_cv.notify_all();
        return;
    }
    let _life = w.lifecycle_lock.lock();
    w.stop.store(true, Ordering::SeqCst);
    w.exiting.store(true, Ordering::SeqCst);
    {
        let mut seq = w.wake_seq.lock();
        *seq = seq.wrapping_add(1);
        w.wake_cv.notify_all();
    }
    if let Some(h) = w.handle.lock().take() {
        let _ = h.join();
    }
    *w.thread_id.lock() = None;
    w.running.store(false, Ordering::SeqCst);
    w.exiting.store(false, Ordering::SeqCst);
}

fn standalone_loop(app: AppHandle) {
    let w = watcher();
    let fg_guard: Option<ForegroundWatchGuard> = platform::watch_foreground_and_title(Arc::new(|_| {
        let w = watcher();
        let mut seq = w.wake_seq.lock();
        *seq = seq.wrapping_add(1);
        w.wake_cv.notify_all();
    }));
    let mut seen_seq = *w.wake_seq.lock();

    while !w.stop.load(Ordering::Acquire) {
        if super::service::is_shutting_down()
            || !super::service::has_active_session()
            || state(&app).with_settings(|s| s.screen_record.enabled)
        {
            break;
        }
        let sample = platform::sample_active_window();
        on_tracker_observation(&app, &sample);

        let mut seq = w.wake_seq.lock();
        if !w.stop.load(Ordering::Acquire) && *seq == seen_seq {
            let _ = w.wake_cv.wait_for(&mut seq, STANDALONE_HEARTBEAT);
        }
        seen_seq = *seq;
    }

    drop(fg_guard);
    w.exiting.store(true, Ordering::SeqCst);
    w.running.store(false, Ordering::SeqCst);
}
