//! 专注常驻悬浮小组件跨平台编排器（零 `#[cfg]`，托管互斥展示、全屏策略、穿透、位置持久化与截图隐身守卫）。

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tauri::AppHandle;

use crate::focus::model::{parse_hex_rgb, FocusTimerSnapshot};
use crate::platform::{self, FocusWidgetEvent, NativeFocusWidgetSpec};
use crate::state::state;

static POPPED_OUT: AtomicBool = AtomicBool::new(false);
static ACTIVE_WIDGET: AtomicBool = AtomicBool::new(false);
static HIDDEN_MANUALLY: AtomicBool = AtomicBool::new(false);
static LAST_FULLSCREEN: AtomicBool = AtomicBool::new(false);
static WIDGET_SYNC_GEN: AtomicU64 = AtomicU64::new(0);

pub fn is_visible() -> bool { ACTIVE_WIDGET.load(Ordering::Acquire) }
pub fn is_popped_out() -> bool { POPPED_OUT.load(Ordering::Acquire) }
pub fn pulse() -> bool { is_visible() && platform::native_focus_widget_pulse() }
pub fn reposition() { if is_visible() { platform::native_focus_widget_reposition(); } }
pub fn reassert_topmost_if_needed() { if is_visible() { platform::native_focus_widget_reassert_topmost(); } }

pub fn clear_manual_hide() {
    HIDDEN_MANUALLY.store(false, Ordering::SeqCst);
}

fn hide_if_active() {
    WIDGET_SYNC_GEN.fetch_add(1, Ordering::SeqCst);
    if ACTIVE_WIDGET.swap(false, Ordering::SeqCst) || platform::native_focus_widget_is_visible() {
        platform::native_focus_widget_hide();
    }
}

pub(crate) fn on_session_started() {
    HIDDEN_MANUALLY.store(false, Ordering::SeqCst);
}

pub(crate) fn on_session_ended() {
    POPPED_OUT.store(false, Ordering::SeqCst);
    HIDDEN_MANUALLY.store(false, Ordering::SeqCst);
    LAST_FULLSCREEN.store(false, Ordering::SeqCst);
    hide_if_active();
}

pub fn toggle_popout(app: &AppHandle) -> FocusTimerSnapshot {
    if !platform::uses_native_focus_widget() || !super::service::has_active_session() {
        return super::service::snapshot(app);
    }
    let display_mode = state(app).with_settings(|s| s.focus.display_mode.clone());
    if matches!(display_mode.as_str(), "none" | "island") {
        return super::service::snapshot(app);
    }
    let island_available = crate::island::is_visible_for_focus(app);
    if display_mode == "floating" || !island_available {
        let was_hidden = HIDDEN_MANUALLY.load(Ordering::Acquire);
        HIDDEN_MANUALLY.store(!was_hidden, Ordering::SeqCst);
        POPPED_OUT.store(false, Ordering::SeqCst);
    } else if HIDDEN_MANUALLY.swap(false, Ordering::SeqCst) {
        POPPED_OUT.store(true, Ordering::SeqCst);
    } else {
        let next = !POPPED_OUT.load(Ordering::Acquire);
        POPPED_OUT.store(next, Ordering::SeqCst);
    }
    super::service::refresh_widget_and_emit(app)
}

pub fn hide_manual(app: &AppHandle) {
    WIDGET_SYNC_GEN.fetch_add(1, Ordering::SeqCst);
    HIDDEN_MANUALLY.store(true, Ordering::SeqCst);
    POPPED_OUT.store(false, Ordering::SeqCst);
    let _ = super::service::refresh_widget_and_emit(app);
}

pub fn sync_current(app: &AppHandle) {
    if !super::service::has_active_session() {
        hide_if_active();
        return;
    }
    let _ = super::service::refresh_widget_and_emit(app);
}

pub(crate) fn on_foreground_changed(app: &AppHandle) {
    if !super::service::has_active_session() || !platform::uses_native_focus_widget() {
        return;
    }
    let mon = state(app).with_settings(|s| s.focus.widget_monitor.clone());
    let is_fs = target_monitor_fullscreen(mon.as_deref());
    if LAST_FULLSCREEN.swap(is_fs, Ordering::SeqCst) != is_fs {
        let _ = super::service::refresh_widget_and_emit(app);
    }
}

fn target_monitor_fullscreen(saved_monitor: Option<&str>) -> bool {
    let Ok(monitors) = platform::list_monitors() else { return false };
    saved_monitor
        .and_then(|name| monitors.iter().find(|m| m.name == name))
        .or_else(|| monitors.iter().find(|m| m.is_primary))
        .or_else(|| monitors.first())
        .is_some_and(|m| platform::is_fullscreen_on_monitor(m.bounds))
}

pub fn should_show_widget(app: &AppHandle, snap: &FocusTimerSnapshot) -> bool {
    if !snap.active || !platform::uses_native_focus_widget() || HIDDEN_MANUALLY.load(Ordering::Acquire) {
        LAST_FULLSCREEN.store(false, Ordering::SeqCst);
        return false;
    }
    let (display_mode, fs_policy, saved_mon) = state(app).with_settings(|s| {
        (s.focus.display_mode.clone(), s.focus.fullscreen_policy.clone(), s.focus.widget_monitor.clone())
    });
    let popped = POPPED_OUT.load(Ordering::Acquire);
    let base_show = match display_mode.as_str() {
        "none" | "island" => false,
        "floating" => true,
        _ => popped || !crate::island::is_visible_for_focus(app),
    };
    if !base_show {
        LAST_FULLSCREEN.store(false, Ordering::SeqCst);
        return false;
    }
    let is_fs = target_monitor_fullscreen(saved_mon.as_deref());
    LAST_FULLSCREEN.store(is_fs, Ordering::SeqCst);
    if is_fs {
        let hide_fs = fs_policy == "hide"
            || (fs_policy == "auto" && super::service::active_archetype() != "game" && !popped);
        if hide_fs { return false; }
    }
    true
}

pub(crate) fn sync(app: &AppHandle, snap: &FocusTimerSnapshot) -> bool {
    if !snap.active {
        on_session_ended();
        return false;
    }
    if !should_show_widget(app, snap) {
        hide_if_active();
        return false;
    }
    let is_fs = LAST_FULLSCREEN.load(Ordering::Acquire);

    let (focus_cfg, island_enabled, dark) = {
        let st = state(app);
        let (s, v) = (st.settings.read(), *st.visuals.read());
        let dark = match s.appearance.theme.as_str() { "dark" => true, "light" => false, _ => v.dark_mode };
        (s.focus.clone(), s.island.enabled, dark)
    };
    let click_through = is_fs && focus_cfg.click_through_in_fullscreen;

    let label = if !snap.task_title.trim().is_empty() {
        snap.task_title.clone()
    } else {
        snap.subcategory_name
            .clone()
            .or_else(|| snap.category_name.clone())
            .unwrap_or_else(|| crate::i18n::localize("专注").into_owned())
    };
    let running = snap.status == "running";
    let paused = snap.status == "paused" || snap.status == "auto_paused";
    let is_countdown = snap.mode == "countdown";
    let spec = NativeFocusWidgetSpec {
        label, running, paused,
        auto_paused: snap.status == "auto_paused",
        distracted: running && snap.distracted,
        overtime: snap.overtime, is_countdown,
        base_focus_ms: snap.base_focus_ms,
        running_since_ms: if running { snap.running_since_ms.unwrap_or(0) } else { 0 },
        target_ms: if is_countdown { snap.target_ms.unwrap_or(0).max(0) } else { 0 },
        color_rgb: parse_hex_rgb(&snap.category_color),
        dark, click_through,
        monitor_name: focus_cfg.widget_monitor,
        anchor_x: focus_cfg.widget_x, anchor_y: focus_cfg.widget_y,
        can_dock_island: island_enabled,
    };

    let my_gen = WIDGET_SYNC_GEN.fetch_add(1, Ordering::SeqCst).wrapping_add(1);
    let was_active = ACTIVE_WIDGET.swap(true, Ordering::SeqCst);
    if was_active && platform::native_focus_widget_is_visible() {
        platform::native_focus_widget_update(spec);
    } else {
        let cb_app = app.clone();
        let fail_app = app.clone();
        let dispatched = app.run_on_main_thread(move || {
            if WIDGET_SYNC_GEN.load(Ordering::Acquire) != my_gen
                || !ACTIVE_WIDGET.load(Ordering::Acquire)
            {
                return;
            }
            let cb = Arc::new(move |ev: FocusWidgetEvent| {
                let app_ev = cb_app.clone();
                tauri::async_runtime::spawn_blocking(move || handle_event(&app_ev, ev));
            });
            let shown = platform::native_focus_widget_show(spec, cb);
            if WIDGET_SYNC_GEN.load(Ordering::Acquire) != my_gen
                || !ACTIVE_WIDGET.load(Ordering::Acquire)
            {
                platform::native_focus_widget_hide();
                return;
            }
            if shown.is_none() {
                ACTIVE_WIDGET.store(false, Ordering::SeqCst);
                POPPED_OUT.store(false, Ordering::SeqCst);
                let app_restore = fail_app.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    super::service::emit_state_without_widget_sync(&app_restore);
                });
            }
        });
        if dispatched.is_err() {
            ACTIVE_WIDGET.store(false, Ordering::SeqCst);
            return false;
        }
    }
    true
}

fn handle_event(app: &AppHandle, ev: FocusWidgetEvent) {
    match ev {
        FocusWidgetEvent::TogglePause => {
            let snap = super::service::snapshot(app);
            if snap.status == "running" { let _ = super::service::pause(app); }
            else if snap.active { let _ = super::service::resume(app); }
        }
        FocusWidgetEvent::Finish => match super::service::finish(app, false) {
            Ok(res) if res.saved => crate::wm::toast(app, "success", "已完成专注并保存记录"),
            Ok(res) if res.discarded_short => crate::wm::toast(app, "info", "专注不足 1 分钟，未保存记录"),
            Ok(_) => {}
            Err(err) => tracing::warn!("悬浮小组件结束专注失败：{err}"),
        },
        FocusWidgetEvent::OpenReview => crate::wm::show_main(app, Some("tools:focus")),
        FocusWidgetEvent::DockToIsland => {
            POPPED_OUT.store(false, Ordering::SeqCst);
            HIDDEN_MANUALLY.store(false, Ordering::SeqCst);
            if state(app).with_settings(|s| s.focus.display_mode == "floating") {
                let _ = crate::settings::update_settings_with(app, |s| {
                    if s.focus.display_mode == "floating" { s.focus.display_mode = "auto".into(); }
                });
            }
            let _ = super::service::refresh_widget_and_emit(app);
        }
        FocusWidgetEvent::HideWidget => hide_manual(app),
        FocusWidgetEvent::Moved { monitor_name, norm_x, norm_y } => {
            if norm_x.is_finite() && norm_y.is_finite() {
                let mon = monitor_name.trim().to_string();
                let (nx, ny) = (norm_x.clamp(0.0, 1.0), norm_y.clamp(0.0, 1.0));
                let _ = crate::settings::update_settings_with(app, |s| {
                    s.focus.widget_monitor = (!mon.is_empty()).then_some(mon);
                    s.focus.widget_x = Some(nx);
                    s.focus.widget_y = Some(ny);
                });
            }
        }
    }
}

/// 截图抓屏瞬间隐藏原生专注小组件并在 Drop 时恢复（与 `island::CaptureHideGuard` 对齐）。
pub struct CaptureHideGuard {
    app: AppHandle,
}

impl CaptureHideGuard {
    pub fn begin(app: &AppHandle) -> Option<Self> {
        if !platform::uses_native_focus_widget() || !is_visible() { return None; }
        let (tx, rx) = std::sync::mpsc::channel();
        let _ = app.run_on_main_thread(move || {
            let vis = platform::native_focus_widget_is_visible();
            platform::native_focus_widget_set_capture_hidden(true);
            let _ = tx.send(vis);
        });
        if rx.recv_timeout(Duration::from_millis(80)).unwrap_or(true) {
            std::thread::sleep(Duration::from_millis(24));
        }
        Some(Self { app: app.clone() })
    }
}

impl Drop for CaptureHideGuard {
    fn drop(&mut self) {
        let _ = self.app.run_on_main_thread(|| platform::native_focus_widget_set_capture_hidden(false));
    }
}
