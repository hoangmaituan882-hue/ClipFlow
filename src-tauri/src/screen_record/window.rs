//! 「屏幕时间」独立工作台窗口（`screen-time`，默认快捷键 `Alt+Shift+T` / macOS `⌥⌘T`）。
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

fn create_window(app: &AppHandle) {
    let builder = wm::framed_builder(app, WINDOW)
        .title("ClipFlow · Screen Time")
        .inner_size(DEFAULT_W, DEFAULT_H)
        .min_inner_size(MIN_W, MIN_H)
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
                    .max(MIN_W);
                let max_h = (f64::from(monitor.work_area.height) / monitor.scale_factor.max(1.0) - 48.0)
                    .max(MIN_H);
                let w = DEFAULT_W.min(max_w);
                let h = DEFAULT_H.min(max_h);
                let _ = wm::place_on_monitor(&window, &monitor, w, h, wm::Anchor::Center);
            }
        }
        Err(err) => tracing::error!("创建屏幕时间独立工作台窗口失败：{err}"),
    }
}
