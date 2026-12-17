//! 「屏幕时间」独立工作台窗口（`screen-time`）。
//!
//! - 复用 `lifecycle::when_ready` 按需创建 + 120s 隐藏闲置自动释放 WebView 进程；
//! - 窗口打开前校验坐标在当前可见显示器工作区内，防止热插拔副屏后掉到屏外。

use tauri::{AppHandle, Emitter};

use crate::{events, lifecycle, platform, wm};

pub const WINDOW: &str = "screen-time";

const DEFAULT_W: f64 = 1280.0;
const DEFAULT_H: f64 = 820.0;
const MIN_W: f64 = 860.0;
const MIN_H: f64 = 580.0;

pub fn open_window(app: &AppHandle, tab: Option<&str>) {
    let target_tab = tab.map(str::to_string);
    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        lifecycle::when_ready(&ui, WINDOW, create_window, move |app, window| {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = platform::take_focus(&window);
            if let Some(tab) = target_tab {
                let _ = app.emit_to(WINDOW, events::NAVIGATE, tab);
            }
        });
    });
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

    match builder.build() {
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
