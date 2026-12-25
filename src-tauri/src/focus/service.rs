//! 专注计时器核心服务：0 Hz Condvar 调度、崩溃恢复、状态机与灵动岛/前端同步。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use parking_lot::{Condvar, Mutex};
use tauri::{AppHandle, Emitter};
use uuid::Uuid;

use crate::error::{AppError, AppResult};
use crate::events;
use crate::focus::model::{
    compute_span_totals, normalize_mode, parse_hex_rgb, FocusAutoPauseUndo, FocusFinishResult,
    FocusReviewReport, FocusSessionRow, FocusSpanDto, FocusStartInput, FocusTimerSnapshot,
    DEFAULT_CATEGORY_COLOR, MIN_SAVE_FOCUS_MS,
};
use crate::focus::{light_tracker, review, widget};
use crate::platform::{self, NativeIslandFocusSlot};
use crate::state::state;
use crate::storage::{focus as repo, now_ms};

const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(30);
const SLEEP_GAP_MS: i64 = 90_000;

pub(crate) fn normalize_task_title(raw: Option<&str>) -> String {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(120).collect())
        .unwrap_or_default()
}

#[derive(Clone)]
pub(crate) struct RunningTrackerContext {
    pub session_id: String,
    pub open_span_start_ms: i64,
    pub auto_pause_static_ms: i64,
    pub audio_keeps_alive: bool,
}

pub(crate) fn resolve_static_pause_ms(
    input_ms: Option<i64>,
    sub_ms: Option<i64>,
    major_ms: Option<i64>,
    default_static_pause_secs: u32,
) -> i64 {
    let raw = input_ms
        .filter(|&v| v >= 0)
        .or_else(|| sub_ms.filter(|&v| v >= 0))
        .or_else(|| major_ms.filter(|&v| v >= 0))
        .unwrap_or_else(|| i64::from(default_static_pause_secs) * 1_000);
    if raw <= 0 {
        0
    } else {
        raw.clamp(60_000, 1_800_000)
    }
}

#[derive(Default)]
struct RuntimeInner {
    session: Option<FocusSessionRow>,
    spans: Vec<FocusSpanDto>,
    category_name: Option<String>,
    subcategory_name: Option<String>,
    category_color: String,
    category_archetype: String,
    distracted: bool,
    current_distract_app: Option<String>,
    auto_pause_pending_undo: Option<FocusAutoPauseUndo>,
    overtime_notified: bool,
    overtime_chime_session_id: Option<String>,
    last_chime_mono: Option<Instant>,
}

impl RuntimeInner {
    fn clear_session(&mut self) {
        self.session = None;
        self.spans.clear();
        self.category_archetype = "study".into();
        self.distracted = false;
        self.current_distract_app = None;
        self.auto_pause_pending_undo = None;
        self.overtime_notified = false;
        self.overtime_chime_session_id = None;
    }

    fn apply_state(&mut self, sess: FocusSessionRow, spans: Vec<FocusSpanDto>, undo: Option<FocusAutoPauseUndo>) {
        self.session = Some(sess);
        self.spans = spans;
        self.distracted = false;
        self.current_distract_app = None;
        self.auto_pause_pending_undo = undo;
    }
}

pub struct FocusTimerService {
    running_flag: AtomicBool,
    active_flag: AtomicBool,
    stop_flag: AtomicBool,
    op_lock: Mutex<()>,
    inner: Mutex<RuntimeInner>,
    wake_seq: Mutex<u64>,
    wake_cv: Condvar,
    worker: Mutex<Option<std::thread::JoinHandle<()>>>,
}

static SERVICE: OnceLock<FocusTimerService> = OnceLock::new();

fn svc() -> &'static FocusTimerService {
    SERVICE.get_or_init(|| FocusTimerService {
        running_flag: AtomicBool::new(false),
        active_flag: AtomicBool::new(false),
        stop_flag: AtomicBool::new(false),
        op_lock: Mutex::new(()),
        inner: Mutex::new(RuntimeInner {
            category_color: DEFAULT_CATEGORY_COLOR.into(),
            category_archetype: "study".into(),
            ..Default::default()
        }),
        wake_seq: Mutex::new(0),
        wake_cv: Condvar::new(),
        worker: Mutex::new(None),
    })
}

impl FocusTimerService {
    fn notify_worker(&self) {
        let mut seq = self.wake_seq.lock();
        *seq = seq.wrapping_add(1);
        self.wake_cv.notify_all();
    }

    fn set_running_flag(&self, running: bool) {
        self.running_flag.store(running, Ordering::SeqCst);
    }

    fn set_active_flag(&self, active: bool) {
        self.active_flag.store(active, Ordering::SeqCst);
    }
}

pub fn is_running() -> bool { svc().running_flag.load(Ordering::Acquire) }
pub(crate) fn has_active_session() -> bool { svc().active_flag.load(Ordering::Acquire) }
pub(crate) fn is_shutting_down() -> bool { svc().stop_flag.load(Ordering::Acquire) }

pub(crate) fn active_archetype() -> String {
    let g = svc().inner.lock();
    if g.category_archetype.is_empty() {
        "study".into()
    } else {
        g.category_archetype.clone()
    }
}

pub(crate) fn running_tracker_context() -> Option<RunningTrackerContext> {
    let g = svc().inner.lock();
    let sess = g.session.as_ref().filter(|s| s.status == "running")?;
    let open_start = g.spans.iter().rev()
        .find(|s| s.kind == "running" && s.end_ms.is_none())
        .map(|s| s.start_ms)
        .unwrap_or(sess.started_at_ms);
    Some(RunningTrackerContext {
        session_id: sess.id.clone(), open_span_start_ms: open_start,
        auto_pause_static_ms: sess.auto_pause_static_ms, audio_keeps_alive: sess.audio_keeps_alive,
    })
}

/// 供 `island/` 与原生灵动岛药丸读取当前活跃专注槽（纯内存无 DB，零开销）。
pub fn active_island_slot() -> Option<NativeIslandFocusSlot> {
    let g = svc().inner.lock();
    let sess = g.session.as_ref()?;
    let (running, paused) = (sess.status == "running", sess.status == "paused" || sess.status == "auto_paused");
    if !running && !paused { return None; }
    let totals = compute_span_totals(&g.spans, now_ms());
    let is_countdown = sess.mode == "countdown";
    let target_ms = if is_countdown { sess.target_ms.unwrap_or(0).max(0) } else { 0 };
    let label = if !sess.task_title.trim().is_empty() { sess.task_title.clone() } else {
        g.subcategory_name
            .clone()
            .or_else(|| g.category_name.clone())
            .unwrap_or_else(|| crate::i18n::localize("专注").into_owned())
    };
    Some(NativeIslandFocusSlot {
        label, running, paused, distracted: running && g.distracted,
        overtime: is_countdown && target_ms > 0 && totals.net_focus_ms >= target_ms,
        is_countdown, base_focus_ms: totals.base_focus_ms,
        running_since_ms: if running { totals.running_since_ms.unwrap_or(0) } else { 0 },
        target_ms, color_rgb: parse_hex_rgb(&g.category_color),
    })
}

pub(crate) fn sr_flags(app: &AppHandle) -> (bool, bool) {
    state(app).with_settings(|s| (s.screen_record.enabled, s.screen_record.enabled && s.screen_record.capture_enabled))
}

fn build_snapshot(app: &AppHandle, g: &RuntimeInner) -> FocusTimerSnapshot {
    let (sr_enabled, cap_enabled) = sr_flags(app);
    let tracking_supported = platform::supports_focus_activity_tracking();
    let Some(ref sess) = g.session else {
        return FocusTimerSnapshot::idle(tracking_supported, sr_enabled, cap_enabled);
    };
    let totals = compute_span_totals(&g.spans, now_ms());
    let running = sess.status == "running";
    FocusTimerSnapshot {
        active: matches!(sess.status.as_str(), "running" | "paused" | "auto_paused"),
        session_id: Some(sess.id.clone()), status: sess.status.clone(), mode: sess.mode.clone(),
        category_id: sess.category_id.clone(), subcategory_id: sess.subcategory_id.clone(),
        category_name: g.category_name.clone(), subcategory_name: g.subcategory_name.clone(),
        category_color: g.category_color.clone(), task_title: sess.task_title.clone(),
        started_at_ms: sess.started_at_ms, target_ms: sess.target_ms, net_focus_ms: totals.net_focus_ms,
        running_since_ms: if running { totals.running_since_ms } else { None },
        base_focus_ms: totals.base_focus_ms,
        overtime: sess.mode == "countdown" && sess.target_ms.is_some_and(|t| t > 0 && totals.net_focus_ms >= t),
        distracted: running && g.distracted,
        current_distract_app: if running && g.distracted { g.current_distract_app.clone() } else { None },
        auto_pause_pending_undo: g.auto_pause_pending_undo.clone(),
        tracking_supported, screen_record_enabled: sr_enabled, capture_enabled: cap_enabled,
        widget_visible: widget::is_visible(), widget_popped_out: widget::is_popped_out(),
    }
}

fn emit_state_and_island(app: &AppHandle, snap: &mut FocusTimerSnapshot) {
    snap.widget_visible = widget::sync(app, snap);
    snap.widget_popped_out = widget::is_popped_out();
    let _ = app.emit(events::FOCUS_TIMER_STATE, &*snap);
    crate::island::refresh_native_pill_for_focus(app);
}

pub(crate) fn refresh_widget_and_emit(app: &AppHandle) -> FocusTimerSnapshot {
    let mut snap = build_snapshot(app, &svc().inner.lock());
    emit_state_and_island(app, &mut snap);
    snap
}

pub(crate) fn emit_state_without_widget_sync(app: &AppHandle) {
    let snap = build_snapshot(app, &svc().inner.lock());
    let _ = app.emit(events::FOCUS_TIMER_STATE, &snap);
    crate::island::refresh_native_pill_for_focus(app);
}

fn is_chime_allowed(app: &AppHandle) -> bool {
    if !state(app).with_settings(|s| s.focus.sound_enabled) {
        return false;
    }
    let dnd = platform::query_system_dnd();
    !(dnd.fullscreen || dnd.presentation || dnd.focus_assist)
}

pub(crate) fn maybe_chime_overtime(app: &AppHandle) {
    let should_chime = {
        let mut g = svc().inner.lock();
        let Some(ref sess) = g.session else { return; };
        if sess.status != "running" || sess.mode != "countdown" {
            return;
        }
        let Some(target_ms) = sess.target_ms.filter(|&t| t > 0) else {
            return;
        };
        if compute_span_totals(&g.spans, now_ms()).net_focus_ms < target_ms {
            return;
        }
        if g.overtime_chime_session_id.as_deref() == Some(sess.id.as_str()) {
            false
        } else {
            g.overtime_chime_session_id = Some(sess.id.clone());
            true
        }
    };
    if should_chime && is_chime_allowed(app) {
        svc().inner.lock().last_chime_mono = Some(Instant::now());
        platform::play_focus_chime();
    }
}

fn maybe_chime_on_finish(app: &AppHandle) {
    let recently_chimed = svc()
        .inner
        .lock()
        .last_chime_mono
        .is_some_and(|t| t.elapsed() < Duration::from_secs(3));
    if !recently_chimed && is_chime_allowed(app) {
        svc().inner.lock().last_chime_mono = Some(Instant::now());
        platform::play_focus_chime();
    }
}

fn post_transition(app: &AppHandle, snap: &mut FocusTimerSnapshot, reset_tracker: bool) {
    if reset_tracker { light_tracker::reset_session_tracking(); }
    light_tracker::sync_standalone_watcher(app);
    svc().notify_worker();
    emit_state_and_island(app, snap);
}

fn resolve_archetype(conn: &rusqlite::Connection, sess: &FocusSessionRow) -> String {
    let sub = sess.subcategory_id.as_deref().and_then(|id| repo::get_category(conn, id).ok().flatten());
    let maj = sess.category_id.as_deref().and_then(|id| repo::get_category(conn, id).ok().flatten());
    sub.or(maj).map(|c| c.archetype).unwrap_or_else(|| "study".into())
}

fn reload_sess_spans(conn: &rusqlite::Connection, sid: &str) -> AppResult<(FocusSessionRow, Vec<FocusSpanDto>)> {
    Ok((
        repo::get_session(conn, sid)?.ok_or_else(|| AppError::NotFound("专注会话".into()))?,
        repo::list_spans(conn, sid)?,
    ))
}

pub fn init(app: &AppHandle) {
    let s = svc();
    s.stop_flag.store(false, Ordering::SeqCst);
    let recovered = state(app).db.with(|c| {
        Ok(super::recover_stale_sessions_conn(c, now_ms())?.map(|(sess, spans, undo)| {
            let meta = super::resolve_display_meta(c, &sess);
            let arch = resolve_archetype(c, &sess);
            (sess, spans, undo, meta, arch)
        }))
    });
    match recovered {
        Ok(Some((sess, spans, undo, (cn, sn, col), arch))) => {
            let mut snap = {
                let mut g = s.inner.lock();
                g.category_name = cn; g.subcategory_name = sn; g.category_color = col;
                g.category_archetype = arch;
                g.overtime_notified = false;
                g.apply_state(sess, spans, undo);
                build_snapshot(app, &g)
            };
            s.set_running_flag(false);
            s.set_active_flag(snap.active);
            light_tracker::sync_standalone_watcher(app);
            emit_state_and_island(app, &mut snap);
        }
        Ok(None) => {
            s.set_running_flag(false);
            s.set_active_flag(false);
        }
        Err(err) => tracing::warn!("初始化专注计时器恢复失败：{err}"),
    }
    let mut slot = s.worker.lock();
    if slot.is_none() {
        let app_bg = app.clone();
        if let Ok(h) = std::thread::Builder::new().name("focus-timer-worker".into()).spawn(move || worker_loop(app_bg)) {
            *slot = Some(h);
        }
    }
}

pub fn shutdown(_app: &AppHandle) {
    let s = svc();
    s.stop_flag.store(true, Ordering::SeqCst);
    s.set_running_flag(false);
    s.set_active_flag(false);
    widget::on_session_ended();
    s.notify_worker();
    if let Some(h) = s.worker.lock().take() { let _ = h.join(); }
    light_tracker::stop_standalone_watcher();
}

/// 系统休眠或锁屏瞬间调用（位于系统事件线程，立刻在后台线程截断当前运行段，绝不回溯扣减锁屏前 5 分钟）。
pub fn on_system_suspend_or_lock(app: &AppHandle, reason: &str) {
    if !is_running() || is_shutting_down() {
        return;
    }
    let app_bg = app.clone();
    let reason_owned = reason.to_string();
    std::thread::Builder::new()
        .name("focus-suspend-pause".into())
        .spawn(move || {
            let snap_opt = {
                let _op = svc().op_lock.lock();
                let sid = {
                    let g = svc().inner.lock();
                    g.session
                        .as_ref()
                        .filter(|s| s.status == "running")
                        .map(|s| s.id.clone())
                };
                let Some(sid) = sid else { return; };
                let now = now_ms();
                light_tracker::flush_active_slice(&app_bg, &sid, now);
                let token = Uuid::new_v4().simple().to_string();
                let Ok((sp, (sess, spans))) = state(&app_bg).db.with(|c| {
                    let sp = repo::pause_open_span(
                        c,
                        &sid,
                        "auto_pause",
                        Some(&reason_owned),
                        now,
                        Some(now),
                        Some(&token),
                    )?;
                    Ok((sp, reload_sess_spans(c, &sid)?))
                }) else {
                    return;
                };
                let undo = FocusAutoPauseUndo {
                    span_id: sp.id,
                    undo_token: token,
                    reason: sp.reason.clone().unwrap_or_else(|| reason_owned.clone()),
                    frozen_since_ms: sp.start_ms,
                    triggered_at_ms: now,
                    retro_ms: 0,
                };
                let mut g = svc().inner.lock();
                g.apply_state(sess, spans, Some(undo));
                svc().set_running_flag(false);
                svc().set_active_flag(true);
                Some(build_snapshot(&app_bg, &g))
            };
            if let Some(mut snap) = snap_opt {
                post_transition(&app_bg, &mut snap, true);
            }
        })
        .ok();
}

pub fn on_system_resume(app: &AppHandle) {
    if !is_running() || is_shutting_down() {
        return;
    }
    let app_bg = app.clone();
    std::thread::Builder::new()
        .name("focus-resume-check".into())
        .spawn(move || {
            let gap = {
                let now = now_ms();
                let g = svc().inner.lock();
                g.session.as_ref().filter(|s| s.status == "running").and_then(|sess| {
                    let hb = sess.last_heartbeat_ms.max(sess.started_at_ms);
                    (now.saturating_sub(hb) > SLEEP_GAP_MS).then(|| (sess.id.clone(), hb, now))
                })
            };
            if let Some((sid, hb, now)) = gap {
                trigger_auto_pause(&app_bg, &sid, hb, now, "system_sleep");
            } else {
                svc().notify_worker();
            }
        })
        .ok();
}

pub fn snapshot(app: &AppHandle) -> FocusTimerSnapshot { build_snapshot(app, &svc().inner.lock()) }

pub fn start(app: &AppHandle, input: FocusStartInput) -> AppResult<FocusTimerSnapshot> {
    let mut prior_saved: Option<FocusFinishResult> = None;
    let mut snap = {
        let _op = svc().op_lock.lock();
        if is_shutting_down() { return Err(AppError::msg("应用正在退出")); }
        let now = now_ms();
        if let Some(old_id) = svc().inner.lock().session.as_ref().map(|s| s.id.clone()) {
            prior_saved = finalize_active_locked(app, &old_id, false, now)?;
        }
        let st = state(app);
        let def_static_secs = st.with_settings(|s| s.focus.default_static_pause_secs);
        let (sess, span, cn, sn, col, arch) = st.db.with(|c| {
            repo::ensure_default_categories(c)?;
            let sub = input.subcategory_id.as_deref().map(str::trim).filter(|s| !s.is_empty())
                .map(|id| repo::get_category(c, id)).transpose()?.flatten()
                .filter(|cat| !cat.archived);
            let maj_id = input.category_id.as_deref().map(str::trim).filter(|s| !s.is_empty())
                .map(str::to_string).or_else(|| sub.as_ref().and_then(|sc| sc.parent_id.clone()));
            let major = maj_id.as_deref().map(|id| repo::get_category(c, id)).transpose()?.flatten()
                .filter(|cat| !cat.archived);
            let sub = sub.filter(|sc| sc.parent_id.is_none() || major.is_some());
            let pref = sub.as_ref().or(major.as_ref());
            let mode = if input.mode.trim().is_empty() { pref.map(|c| normalize_mode(&c.default_mode)).unwrap_or("countdown") } else { normalize_mode(&input.mode) };
            let target_ms = (mode == "countdown").then(|| input.target_ms.or_else(|| pref.map(|c| c.default_duration_ms)).unwrap_or(1_500_000).clamp(60_000, 43_200_000));
            let auto_pause_static_ms = resolve_static_pause_ms(
                input.auto_pause_static_ms,
                sub.as_ref().map(|c| c.auto_pause_static_ms),
                major.as_ref().map(|c| c.auto_pause_static_ms),
                def_static_secs,
            );
            let audio_keeps_alive = input.audio_keeps_alive.or_else(|| pref.map(|c| c.audio_keeps_alive)).unwrap_or(true);
            let (cn, sn) = (major.as_ref().map(|c| c.name.clone()), sub.as_ref().map(|c| c.name.clone()));
            let col = major.as_ref().or(sub.as_ref()).map(|c| c.color.clone()).unwrap_or_else(|| DEFAULT_CATEGORY_COLOR.into());
            let arch = pref.map(|c| c.archetype.clone()).unwrap_or_else(|| "study".into());
            let task_title = normalize_task_title(input.task_title.as_deref());
            let row = FocusSessionRow {
                id: format!("fs_{}", Uuid::new_v4().simple()),
                category_id: major.as_ref().map(|c| c.id.clone()), subcategory_id: sub.as_ref().map(|c| c.id.clone()),
                category_name_snapshot: cn.clone(), subcategory_name_snapshot: sn.clone(),
                category_color_snapshot: Some(col.clone()), task_title, mode: mode.into(), target_ms,
                status: "running".into(), started_at_ms: now, ended_at_ms: None, last_heartbeat_ms: now,
                auto_pause_static_ms, audio_keeps_alive, auto_pause_count: 0,
                auto_complete_at_zero: input.auto_complete_at_zero.unwrap_or(false),
                override_rules_json: "[]".into(), cached_summary_json: None,
            };
            let sp = repo::create_session_with_span(c, &row)?;
            Ok((row, sp, cn, sn, col, arch))
        })?;
        let mut g = svc().inner.lock();
        g.category_name = cn; g.subcategory_name = sn; g.category_color = col;
        g.category_archetype = arch;
        g.overtime_notified = false;
        g.overtime_chime_session_id = None;
        g.apply_state(sess, vec![span], None);
        svc().set_running_flag(true);
        svc().set_active_flag(true);
        build_snapshot(app, &g)
    };
    if let Some(saved) = prior_saved.filter(|s| s.saved) { let _ = app.emit(events::FOCUS_SESSION_SAVED, &saved); }
    widget::on_session_started();
    post_transition(app, &mut snap, true);
    Ok(snap)
}

pub fn pause(app: &AppHandle) -> AppResult<FocusTimerSnapshot> {
    let mut snap = {
        let _op = svc().op_lock.lock();
        let sid = {
            let g = svc().inner.lock();
            let sess = g.session.as_ref().ok_or_else(|| AppError::msg("当前没有进行中的专注"))?;
            if sess.status != "running" { return Ok(build_snapshot(app, &g)); }
            sess.id.clone()
        };
        let now = now_ms();
        light_tracker::flush_active_slice(app, &sid, now);
        let (sess, spans) = state(app).db.with(|c| {
            repo::pause_open_span(c, &sid, "manual_pause", None, now, None, None)?;
            reload_sess_spans(c, &sid)
        })?;
        let mut g = svc().inner.lock();
        g.apply_state(sess, spans, None);
        svc().set_running_flag(false);
        build_snapshot(app, &g)
    };
    post_transition(app, &mut snap, false);
    Ok(snap)
}

pub fn resume(app: &AppHandle) -> AppResult<FocusTimerSnapshot> {
    let mut snap = {
        let _op = svc().op_lock.lock();
        if is_shutting_down() { return Err(AppError::msg("应用正在退出")); }
        let sid = {
            let g = svc().inner.lock();
            let sess = g.session.as_ref().ok_or_else(|| AppError::msg("当前没有可恢复的专注"))?;
            if sess.status == "running" { return Ok(build_snapshot(app, &g)); }
            sess.id.clone()
        };
        let (sess, spans) = state(app).db.with(|c| {
            repo::resume_with_new_span(c, &sid, now_ms())?;
            reload_sess_spans(c, &sid)
        })?;
        let mut g = svc().inner.lock();
        g.apply_state(sess, spans, None);
        svc().set_running_flag(true);
        build_snapshot(app, &g)
    };
    post_transition(app, &mut snap, true);
    Ok(snap)
}

pub fn extend(app: &AppHandle, delta_ms: i64) -> AppResult<FocusTimerSnapshot> {
    let mut snap = {
        let _op = svc().op_lock.lock();
        let sid = svc().inner.lock().session.as_ref().ok_or_else(|| AppError::msg("当前没有活跃的专注"))?.id.clone();
        let next = state(app).db.with(|c| repo::extend_target(c, &sid, delta_ms, now_ms()))?;
        let mut g = svc().inner.lock();
        if let Some(ref mut sess) = g.session { sess.target_ms = Some(next); sess.mode = "countdown".into(); }
        g.overtime_notified = false;
        if compute_span_totals(&g.spans, now_ms()).net_focus_ms < next {
            g.overtime_chime_session_id = None;
        }
        build_snapshot(app, &g)
    };
    svc().notify_worker();
    emit_state_and_island(app, &mut snap);
    Ok(snap)
}

fn finalize_active_locked(app: &AppHandle, session_id: &str, discard: bool, at_ms: i64) -> AppResult<Option<FocusFinishResult>> {
    let was_running = svc().inner.lock().session.as_ref().is_some_and(|s| s.id == session_id && s.status == "running");
    if was_running && !discard {
        light_tracker::flush_active_slice(app, session_id, at_ms);
    }
    let (sr, cap) = sr_flags(app);
    let result = state(app).db.with(|c| {
        let totals = compute_span_totals(&repo::list_spans(c, session_id)?, at_ms);
        if discard || totals.net_focus_ms < MIN_SAVE_FOCUS_MS {
            repo::delete_session(c, session_id)?;
            return Ok(FocusFinishResult { session_id: session_id.into(), saved: false, discarded_short: !discard, review: None });
        }
        repo::finish_session(c, session_id, "completed", at_ms, None)?;
        let report = review::build_review_report_conn(c, session_id, sr, cap, at_ms)?;
        if let Ok(json) = serde_json::to_string(&review::summary_from_report(&report)) {
            let _ = repo::update_cached_summary(c, session_id, &json);
        }
        Ok(FocusFinishResult { session_id: session_id.into(), saved: true, discarded_short: false, review: Some(report) })
    })?;
    svc().inner.lock().clear_session();
    svc().set_running_flag(false);
    svc().set_active_flag(false);
    Ok(Some(result))
}

pub fn finish(app: &AppHandle, discard: bool) -> AppResult<FocusFinishResult> {
    let (result, mut snap) = {
        let _op = svc().op_lock.lock();
        let sid = svc().inner.lock().session.as_ref().ok_or_else(|| AppError::msg("当前没有进行中的专注"))?.id.clone();
        let res = finalize_active_locked(app, &sid, discard, now_ms())?.ok_or_else(|| AppError::msg("结算专注失败"))?;
        (res, build_snapshot(app, &svc().inner.lock()))
    };
    widget::on_session_ended();
    if !discard { maybe_chime_on_finish(app); }
    if result.saved { let _ = app.emit(events::FOCUS_SESSION_SAVED, &result); }
    post_transition(app, &mut snap, true);
    Ok(result)
}

pub(crate) fn trigger_auto_pause(app: &AppHandle, session_id: &str, frozen_since_ms: i64, triggered_at_ms: i64, reason: &str) {
    let (mut snap, retro_ms) = {
        let _op = svc().op_lock.lock();
        if !svc().inner.lock().session.as_ref().is_some_and(|s| s.id == session_id && s.status == "running") { return; }
        let token = Uuid::new_v4().simple().to_string();
        let Ok((sp, (sess, spans))) = state(app).db.with(|c| {
            let sp = repo::pause_open_span(c, session_id, "auto_pause", Some(reason), frozen_since_ms, Some(triggered_at_ms), Some(&token))?;
            Ok((sp, reload_sess_spans(c, session_id)?))
        }) else { return; };
        let retro_ms = (triggered_at_ms - sp.start_ms).max(0);
        let undo = FocusAutoPauseUndo {
            span_id: sp.id,
            undo_token: token,
            reason: sp.reason.clone().unwrap_or_else(|| reason.to_string()),
            frozen_since_ms: sp.start_ms,
            triggered_at_ms,
            retro_ms,
        };
        let mut g = svc().inner.lock();
        g.apply_state(sess, spans, Some(undo));
        svc().set_running_flag(false);
        (build_snapshot(app, &g), retro_ms)
    };
    post_transition(app, &mut snap, false);
    let dnd = platform::query_system_dnd();
    if reason == "auto_static_5m" && !(dnd.fullscreen || dnd.presentation || dnd.focus_assist) {
        let mins = (retro_ms.max(60_000) + 30_000) / 60_000;
        crate::wm::toast(app, "info", format!("画面静止 {mins} 分钟，已自动暂停并退回 {mins} 分钟"));
    }
}

pub fn undo_auto_pause(app: &AppHandle, session_id: Option<&str>, undo_token: &str, scope: Option<&str>) -> AppResult<FocusTimerSnapshot> {
    let (mut snap, touched_active) = {
        let _op = svc().op_lock.lock();
        if is_shutting_down() { return Err(AppError::msg("应用正在退出")); }
        let target_sid = match session_id.map(str::trim).filter(|s| !s.is_empty()) {
            Some(id) => id.to_string(),
            None => state(app).db.with_read(|c| repo::find_session_by_undo_token(c, undo_token))?
                .ok_or_else(|| AppError::NotFound("自动暂停撤销令牌".into()))?,
        };
        let scope_str = if scope.is_some_and(|s| s.trim().eq_ignore_ascii_case("retro_only")) {
            "retro_only"
        } else {
            "full_span"
        };
        let now = now_ms();
        let (reverted, sess_opt, spans, meta) = state(app).db.with(|c| {
            let ok = repo::undo_auto_pause_tx(c, &target_sid, undo_token, scope_str, now)?;
            let sess = repo::get_session(c, &target_sid)?;
            let meta = sess.as_ref().map(|s| (super::resolve_display_meta(c, s), resolve_archetype(c, s)));
            Ok((ok, sess, repo::list_spans(c, &target_sid)?, meta))
        })?;
        if !reverted { return Err(AppError::msg("该自动暂停已撤销或不存在")); }
        let mut g = svc().inner.lock();
        let touched_active = g.session.as_ref().is_some_and(|cur| cur.id == target_sid);
        if touched_active {
            if let Some(sess) = sess_opt {
                if let Some(((cn, sn, col), arch)) = meta {
                    g.category_name = cn; g.subcategory_name = sn; g.category_color = col;
                    g.category_archetype = arch;
                }
                let is_run = sess.status == "running";
                let reached = sess.mode == "countdown"
                    && sess.target_ms.is_some_and(|t| t > 0 && compute_span_totals(&spans, now).net_focus_ms >= t);
                g.overtime_notified = reached;
                if reached { g.overtime_chime_session_id = Some(sess.id.clone()); }
                g.apply_state(sess, spans, None);
                svc().set_running_flag(is_run);
            }
        }
        (build_snapshot(app, &g), touched_active)
    };
    if touched_active {
        post_transition(app, &mut snap, true);
    }
    Ok(snap)
}

pub fn reclassify_span(app: &AppHandle, session_id: &str, span_id: i64, new_kind: &str) -> AppResult<FocusReviewReport> {
    let active_snap = {
        let _op = svc().op_lock.lock();
        let (sess_opt, spans) = state(app).db.with(|c| {
            repo::reclassify_span(c, session_id, span_id, new_kind)?;
            Ok((repo::get_session(c, session_id)?, repo::list_spans(c, session_id)?))
        })?;
        let mut g = svc().inner.lock();
        if g.session.as_ref().is_some_and(|s| s.id == session_id) {
            if let Some(sess) = sess_opt { g.session = Some(sess); }
            g.spans = spans;
            Some(build_snapshot(app, &g))
        } else {
            None
        }
    };
    if let Some(mut snap) = active_snap {
        svc().notify_worker();
        emit_state_and_island(app, &mut snap);
    }
    let report = review::build_review_report(app, session_id)?;
    if let Ok(json) = serde_json::to_string(&review::summary_from_report(&report)) {
        let _ = state(app).db.with(|c| repo::update_cached_summary(c, session_id, &json));
    }
    Ok(report)
}

pub(crate) fn set_live_distracted(app: &AppHandle, distracted: bool, app_label: Option<String>) {
    let mut snap = {
        let mut g = svc().inner.lock();
        if !g.session.as_ref().is_some_and(|s| s.status == "running") { return; }
        let next_app = if distracted { app_label } else { None };
        if g.distracted == distracted && g.current_distract_app == next_app { return; }
        g.distracted = distracted;
        g.current_distract_app = next_app;
        build_snapshot(app, &g)
    };
    emit_state_and_island(app, &mut snap);
}

fn worker_loop(app: AppHandle) {
    let s = svc();
    let mut seen_seq = *s.wake_seq.lock();
    while !s.stop_flag.load(Ordering::Acquire) {
        let wait_opt: Option<Duration> = {
            let g = s.inner.lock();
            g.session.as_ref().filter(|ss| ss.status == "running").map(|sess| {
                if sess.mode == "countdown" && !g.overtime_notified {
                    if let Some(target) = sess.target_ms {
                        let rem = target.saturating_sub(compute_span_totals(&g.spans, now_ms()).net_focus_ms);
                        if rem > 0 { return Duration::from_millis(rem.min(30_000) as u64).max(Duration::from_millis(250)); }
                    }
                }
                HEARTBEAT_INTERVAL
            })
        };
        {
            let mut seq = s.wake_seq.lock();
            if !s.stop_flag.load(Ordering::Acquire) && *seq == seen_seq {
                match wait_opt { Some(d) => { let _ = s.wake_cv.wait_for(&mut seq, d); } None => s.wake_cv.wait(&mut seq) }
            }
            seen_seq = *seq;
        }
        if s.stop_flag.load(Ordering::Acquire) { break; }
        let now = now_ms();
        let sleep_gap = {
            let g = s.inner.lock();
            g.session.as_ref().filter(|ss| ss.status == "running").and_then(|sess| {
                let hb = sess.last_heartbeat_ms.max(sess.started_at_ms);
                (now.saturating_sub(hb) > SLEEP_GAP_MS).then(|| (sess.id.clone(), hb))
            })
        };
        if let Some((sid, hb)) = sleep_gap {
            trigger_auto_pause(&app, &sid, hb, now, "system_sleep");
            continue;
        }
        let check = {
            let g = s.inner.lock();
            g.session.as_ref().filter(|ss| ss.status == "running").map(|sess| {
                let reached = sess.mode == "countdown" && sess.target_ms.is_some_and(|t| t > 0 && compute_span_totals(&g.spans, now).net_focus_ms >= t);
                (sess.id.clone(), reached, sess.auto_complete_at_zero, g.overtime_notified)
            })
        };
        let Some((sid, reached, auto_complete, notified)) = check else { continue; };
        let hb_now = now_ms();
        if state(&app).db.with(|c| repo::update_heartbeat(c, &sid, hb_now)).is_ok() {
            let mut g = s.inner.lock();
            if let Some(ref mut sess) = g.session {
                if sess.id == sid {
                    sess.last_heartbeat_ms = hb_now;
                }
            }
        }
        light_tracker::sync_standalone_watcher(&app);
        if reached {
            if auto_complete { let _ = finish(&app, false); }
            else if !notified {
                let mut snap = { let mut g = s.inner.lock(); g.overtime_notified = true; build_snapshot(&app, &g) };
                maybe_chime_overtime(&app);
                emit_state_and_island(&app, &mut snap);
            }
        }
    }
}
