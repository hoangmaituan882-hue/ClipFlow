//! 「屏幕时间」独立工作台窗口（`screen-time`）。
//!
//! - 复用 `lifecycle::when_ready` 按需创建 + 120s 隐藏闲置自动释放 WebView 进程；
//! - 窗口打开前校验坐标在当前可见显示器工作区内，防止热插拔副屏后掉到屏外。

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use tauri::{AppHandle, Emitter, Manager, WindowEvent};

use crate::{events, lifecycle, platform, wm};

pub const WINDOW: &str = "screen-time";
pub const SIMPLE_WINDOW: &str = "screen-time-simple";
pub const RESUME_WINDOW: &str = "screen-time-resume";

static RESUME_OPEN_GEN: AtomicU64 = AtomicU64::new(0);
static RESUME_PENDING: AtomicBool = AtomicBool::new(false);

const DEFAULT_W: f64 = 1280.0;
const DEFAULT_H: f64 = 820.0;
const MIN_W: f64 = 860.0;
const MIN_H: f64 = 580.0;

const SIMPLE_W: f64 = 1220.0;
const SIMPLE_H: f64 = 800.0;
const SIMPLE_MIN_W: f64 = 880.0;
const SIMPLE_MIN_H: f64 = 580.0;

const RESUME_W: f64 = 880.0;
const RESUME_H: f64 = 496.0;

pub fn open_window(app: &AppHandle, tab: Option<&str>) {
    let target_tab = tab.map(str::to_string);
    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        lifecycle::when_ready(&ui, WINDOW, create_window, move |app, window| {
            ensure_window_on_visible_monitor(&window, DEFAULT_W, DEFAULT_H, MIN_W, MIN_H);
            let _ = window.unminimize();
            platform::set_popup_dismiss_flag(platform::PopupDismissFlag::Resume, true);
            let _ = window.show();
            let _ = platform::take_focus(&window);
            if let Some(tab) = target_tab {
                let _ = app.emit_to(WINDOW, events::NAVIGATE, tab);
            }
        });
    });
}

/// 打开「屏幕时间 · 简洁模式」独立窗口（1:1 Screencap 极简原生体验，与完整模式共用后端数据）。
pub fn open_simple_window(app: &AppHandle, section: Option<&str>) {
    let target = section.map(str::to_string);
    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        lifecycle::when_ready(&ui, SIMPLE_WINDOW, create_simple_window, move |app, window| {
            ensure_window_on_visible_monitor(
                &window,
                SIMPLE_W,
                SIMPLE_H,
                SIMPLE_MIN_W,
                SIMPLE_MIN_H,
            );
            let _ = window.unminimize();
            platform::set_popup_dismiss_flag(platform::PopupDismissFlag::Resume, true);
            let _ = window.show();
            let _ = platform::take_focus(&window);
            if let Some(sec) = target {
                let _ = app.emit_to(SIMPLE_WINDOW, events::NAVIGATE, sec);
            }
        });
    });
}

/// 切换「主题现场唤回浮层」（1:1 Screencap ResumePalette，置顶居中浮窗，失焦或按 Esc 自动收起）。
pub fn toggle_resume_window(app: &AppHandle) {
    // 唤起前先采样当前前台进程名，供 ResumePalette 把当前正在用的主题排到最底（回车直接回到上一个被打断的主题）
    let active = platform::sample_active_window();
    let current_exe = if !active.is_own_process && !active.is_locked_or_inactive {
        active.exe_key
    } else {
        String::new()
    };
    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        let already_visible = ui
            .get_webview_window(RESUME_WINDOW)
            .is_some_and(|w| w.is_visible().unwrap_or(false));
        // 若已显示或冷启动等待中再次按热键，立即取消/隐藏并推进代次，杜绝双击热键重复弹出
        if already_visible || RESUME_PENDING.swap(false, Ordering::SeqCst) {
            RESUME_OPEN_GEN.fetch_add(1, Ordering::SeqCst);
            platform::set_popup_dismiss_flag(platform::PopupDismissFlag::Resume, false);
            if let Some(existing) = ui.get_webview_window(RESUME_WINDOW) {
                let _ = existing.hide();
            }
            return;
        }
        RESUME_PENDING.store(true, Ordering::SeqCst);
        let expected_gen = RESUME_OPEN_GEN.fetch_add(1, Ordering::SeqCst) + 1;
        lifecycle::when_ready(&ui, RESUME_WINDOW, create_resume_window, move |app, window| {
            if RESUME_OPEN_GEN.load(Ordering::SeqCst) != expected_gen {
                return;
            }
            RESUME_PENDING.store(false, Ordering::SeqCst);
            if let Some(monitor) = wm::monitor_under_cursor().or_else(|| {
                platform::list_monitors()
                    .ok()
                    .and_then(|ms| ms.into_iter().find(|m| m.is_primary))
            }) {
                let scale = monitor.scale_factor.max(1.0);
                let max_w = (f64::from(monitor.work_area.width) / scale - 32.0).max(480.0);
                let max_h = (f64::from(monitor.work_area.height) / scale - 32.0).max(360.0);
                let w = RESUME_W.min(max_w);
                let h = RESUME_H.min(max_h);
                let _ = wm::place_on_monitor(&window, &monitor, w, h, wm::Anchor::Center);
            }
            let _ = window.unminimize();
            platform::set_popup_dismiss_flag(platform::PopupDismissFlag::Resume, true);
            let _ = window.show();
            let _ = platform::take_focus(&window);
            let _ = app.emit_to(RESUME_WINDOW, events::NAVIGATE, current_exe);
        });
    });
}

fn create_resume_window(app: &AppHandle) {
    // 浮层使用无边框纯面板 builder（不注入 macOS 红黄绿交通灯，避免压住顶部搜索栏）
    let builder = wm::builder(app, RESUME_WINDOW)
        .title("ClipFlow · Resume")
        .inner_size(RESUME_W, RESUME_H)
        .resizable(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .transparent(true)
        .shadow(true)
        .center();

    match crate::webview_env::check(builder.build()) {
        Ok(window) => {
            wm::apply_window_effects(app, &window);
            let win_clone = window.clone();
            window.on_window_event(move |ev| match ev {
                WindowEvent::Focused(false) => {
                    let _ = win_clone.hide();
                    platform::set_popup_dismiss_flag(platform::PopupDismissFlag::Resume, false);
                }
                WindowEvent::Destroyed => {
                    platform::set_popup_dismiss_flag(platform::PopupDismissFlag::Resume, false);
                }
                _ => {}
            });
        }
        Err(err) => tracing::error!("创建主题唤回浮层（{RESUME_WINDOW}）失败：{err}"),
    }
}

/// 复用窗口前校验其中心点仍位于可见显示器内（例如热插拔副屏后自动迁回当前光标所在屏）。
fn ensure_window_on_visible_monitor(
    window: &tauri::WebviewWindow,
    default_w: f64,
    default_h: f64,
    min_w: f64,
    min_h: f64,
) {
    let on_screen = window
        .outer_position()
        .ok()
        .zip(window.outer_size().ok())
        .is_some_and(|(pos, sz)| {
            let cx = pos.x + (sz.width as i32) / 2;
            let cy = pos.y + (sz.height as i32) / 2;
            wm::monitor_at(cx, cy).is_some()
        });
    if on_screen {
        return;
    }
    if let Some(monitor) = wm::monitor_under_cursor().or_else(|| {
        platform::list_monitors()
            .ok()
            .and_then(|ms| ms.into_iter().find(|m| m.is_primary))
    }) {
        let scale = monitor.scale_factor.max(1.0);
        let max_w = (f64::from(monitor.work_area.width) / scale - 48.0).max(min_w);
        let max_h = (f64::from(monitor.work_area.height) / scale - 48.0).max(min_h);
        let _ = wm::place_on_monitor(
            window,
            &monitor,
            default_w.min(max_w),
            default_h.min(max_h),
            wm::Anchor::Center,
        );
    }
}

/// 屏幕时间设置已统一并入主窗口「设置 → 屏幕时间」，不再弹出重复的独立设置窗口。
pub fn open_settings_window(app: &AppHandle, section: Option<&str>) {
    let target = match section
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("ai") | Some("ocr") => "settings:screenRecord-ai",
        Some("telemetry") | Some("pulse") => "settings:screenRecord-telemetry",
        Some("privacy") => "settings:screenRecord-privacy",
        Some("focus") | Some("island") => "settings:screenRecord-focus",
        _ => "settings:screenRecord",
    };
    wm::show_main(app, Some(target));
}

fn create_window(app: &AppHandle) {
    create_framed(
        app,
        WINDOW,
        "ClipFlow · Screen Time",
        DEFAULT_W,
        DEFAULT_H,
        MIN_W,
        MIN_H,
    );
}

fn create_simple_window(app: &AppHandle) {
    create_framed(
        app,
        SIMPLE_WINDOW,
        "ClipFlow · Screen Time",
        SIMPLE_W,
        SIMPLE_H,
        SIMPLE_MIN_W,
        SIMPLE_MIN_H,
    );
}

fn create_framed(
    app: &AppHandle,
    label: &str,
    title: &str,
    default_w: f64,
    default_h: f64,
    min_w: f64,
    min_h: f64,
) {
    let builder = wm::framed_builder(app, label)
        .title(title)
        .inner_size(default_w, default_h)
        .min_inner_size(min_w, min_h)
        .transparent(true)
        .resizable(true)
        .shadow(true)
        .center();

    match crate::webview_env::check(builder.build()) {
        Ok(window) => {
            wm::apply_window_effects(app, &window);
            if let Some(monitor) = wm::monitor_under_cursor().or_else(|| {
                platform::list_monitors()
                    .ok()
                    .and_then(|ms| ms.into_iter().find(|m| m.is_primary))
            }) {
                let max_w = (f64::from(monitor.work_area.width) / monitor.scale_factor.max(1.0) - 48.0)
                    .max(min_w);
                let max_h = (f64::from(monitor.work_area.height) / monitor.scale_factor.max(1.0) - 48.0)
                    .max(min_h);
                let w = default_w.min(max_w);
                let h = default_h.min(max_h);
                let _ = wm::place_on_monitor(&window, &monitor, w, h, wm::Anchor::Center);
            }
        }
        Err(err) => tracing::error!("创建屏幕时间窗口（{label}）失败：{err}"),
    }
}
