//! 内存与性能诊断动作：安全回收、模块定向释放、窗口定位、关闭窗口与模块开关热生效。

use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::error::AppResult;
use crate::{ai, capture, clipboard, island, notes, ocr, pin, platform, screen_record, wm};

use super::modules::{is_visible_closable_window, window_module_id};
use super::{is_window_reclaim_eligible, read_busy_flags, snapshot, MemorySnapshot};

/// 主动安全回收动作结果（A7）：绝不强杀可见窗口、灵动岛、便签牌组或在途 OCR 任务。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReclaimResult {
    pub ocr_released: bool,
    pub windows_destroyed: usize,
    pub caches_cleared: bool,
    pub snapshot: MemorySnapshot,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleActionResult {
    pub changed: bool,
    pub freed_bytes: u64,
    pub snapshot: MemorySnapshot,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowLocateResult {
    pub located: bool,
    /// `"focused"` | `"pulsed"` | `"opened"` | `"unavailable"`
    pub action: String,
    pub monitor_index: Option<u32>,
}

/// 按目标执行安全主动内存回收（`target`: `"ocr"` | `"windows"` | `"all"`），随后返回最新内存快照。
pub fn reclaim_memory(app: &AppHandle, target: &str) -> ReclaimResult {
    let norm = target.trim().to_ascii_lowercase();
    let do_ocr = norm == "ocr" || norm == "all";
    let do_windows = norm == "windows" || norm == "all";

    let mut ocr_released = if do_ocr {
        ocr::release_idle_engines(app)
    } else {
        false
    };

    let windows_destroyed = if do_windows {
        reclaim_hidden_windows(app, None)
    } else {
        0
    };

    let mut caches_cleared = false;
    if norm == "all" {
        if ocr::latex::unload_now() {
            ocr_released = true;
            caches_cleared = true;
        }
        let ocr_visible = app
            .get_webview_window(ocr::WINDOW)
            .is_some_and(|w| platform::is_window_visible(&w));
        if ocr::clear_cached_jobs(app, ocr_visible) {
            caches_cleared = true;
        }
    }

    if do_windows || norm == "all" {
        let ai_open = app
            .get_webview_window(ai::WINDOW)
            .is_some_and(|w| platform::is_window_visible(&w));
        if !ai_open {
            if ai::stored_images_memory_bytes(app) > 0 {
                caches_cleared = true;
            }
            ai::clear_stored_images(app);
        }
        if island::cache_memory_bytes() > 0 {
            caches_cleared = true;
        }
        island::clear_caches();
        let sql_before = crate::storage::sqlite_memory_bytes();
        crate::state::state(app).db.trim_memory();
        if crate::storage::sqlite_memory_bytes() < sql_before {
            caches_cleared = true;
        }
        platform::trim_process_memory();
    }

    let snap = snapshot(app);
    ReclaimResult {
        ocr_released,
        windows_destroyed,
        caches_cleared,
        snapshot: snap,
    }
}

/// 按模块或具体工具执行定向安全回收，返回释放前后真实内存差值与最新快照。
pub fn reclaim_module(
    app: &AppHandle,
    module_id: &str,
    tool_id: Option<&str>,
) -> AppResult<ModuleActionResult> {
    let mid = module_id.trim();
    let tid = tool_id.map(str::trim).filter(|s| !s.is_empty());

    // 遥测与同步开关工具直接委托给 toggle_module，复用热重载与前后快照逻辑
    match tid {
        Some("input_stats" | "toggle_input_stats") => {
            let cur = crate::state::state(app).with_settings(|s| s.input_stats.enabled);
            return toggle_module(app, "input_stats", !cur);
        }
        Some("lan_sync" | "sync" | "toggle_sync") => {
            let cur = crate::state::state(app).with_settings(|s| s.sync.lan_enabled);
            return toggle_module(app, "lan_sync", !cur);
        }
        Some("webdav_sync" | "toggle_webdav_sync") => {
            let cur = crate::state::state(app).with_settings(|s| s.sync.webdav_enabled);
            return toggle_module(app, "webdav_sync", !cur);
        }
        _ => {}
    }

    let before_bytes = snapshot(app).total_working_set_bytes.unwrap_or(0);
    let changed = match tid {
        Some("rapid") => ocr::release_idle_engine(app, "rapid").0 > 0,
        Some("paddle") => ocr::release_idle_engine(app, "paddle").0 > 0,
        Some("latex") => ocr::release_idle_engine(app, "latex").0 > 0,
        Some("ocr_jobs") => {
            let ocr_visible = app
                .get_webview_window(ocr::WINDOW)
                .is_some_and(|w| platform::is_window_visible(&w));
            ocr::clear_cached_jobs(app, ocr_visible)
        }
        Some("sqlite_cache") => {
            let before = crate::storage::sqlite_memory_bytes();
            crate::state::state(app).db.trim_memory();
            crate::storage::sqlite_memory_bytes() < before
        }
        Some("island_cache") => {
            let had = island::cache_memory_bytes() > 0;
            island::clear_caches();
            had
        }
        Some("island_native_pill") => island::switch_to_native_pill(app),
        Some("notes_deck_pill") => notes::switch_to_native_pill(app),
        Some("ai_image_cache") => {
            let had = ai::stored_images_memory_bytes(app) > 0;
            ai::clear_stored_images(app);
            had
        }
        Some(_) => false,
        None => match mid {
            "capture_ocr" => {
                let mut ch = ocr::release_idle_engines(app);
                if ocr::latex::unload_now() {
                    ch = true;
                }
                let ocr_visible = app
                    .get_webview_window(ocr::WINDOW)
                    .is_some_and(|w| platform::is_window_visible(&w));
                if ocr::clear_cached_jobs(app, ocr_visible) {
                    ch = true;
                }
                if reclaim_hidden_windows(app, Some("capture_ocr")) > 0 {
                    ch = true;
                }
                ch
            }
            "screen_time" => {
                let before = crate::storage::sqlite_memory_bytes();
                crate::state::state(app).db.trim_memory();
                let shrunk = crate::storage::sqlite_memory_bytes() < before;
                let destroyed = reclaim_hidden_windows(app, Some("screen_time"));
                shrunk || destroyed > 0
            }
            "notes" => {
                let switched = notes::switch_to_native_pill(app);
                let destroyed = reclaim_hidden_windows(app, Some("notes"));
                switched || destroyed > 0
            }
            "island" => {
                let had_cache = island::cache_memory_bytes() > 0;
                island::clear_caches();
                let switched = island::switch_to_native_pill(app);
                let destroyed = reclaim_hidden_windows(app, Some("island"));
                had_cache || switched || destroyed > 0
            }
            "tools" => {
                let ai_open = app
                    .get_webview_window(ai::WINDOW)
                    .is_some_and(|w| platform::is_window_visible(&w));
                let had_ai = !ai_open && ai::stored_images_memory_bytes(app) > 0;
                if !ai_open {
                    ai::clear_stored_images(app);
                }
                let destroyed = reclaim_hidden_windows(app, Some("tools"));
                had_ai || destroyed > 0
            }
            _ => reclaim_hidden_windows(app, Some(mid)) > 0,
        },
    };

    if changed {
        std::thread::sleep(Duration::from_millis(120));
        platform::trim_process_memory();
    }
    let after_snap = snapshot(app);
    let after_bytes = after_snap.total_working_set_bytes.unwrap_or(0);
    Ok(ModuleActionResult {
        changed,
        freed_bytes: before_bytes.saturating_sub(after_bytes),
        snapshot: after_snap,
    })
}

/// 定位或唤起指定窗口/原生药丸（绝不弹出空白截图遮罩或隐藏工具窗）。
pub fn locate_window(app: &AppHandle, window_id: &str) -> WindowLocateResult {
    let id = window_id.trim();
    if id == "native:island-pill" {
        if island::pulse_native_pill() {
            return WindowLocateResult {
                located: true,
                action: "pulsed".into(),
                monitor_index: primary_diff_monitor_index(app),
            };
        }
        return WindowLocateResult {
            located: false,
            action: "unavailable".into(),
            monitor_index: None,
        };
    }
    if id == "native:deck-pill" {
        if notes::pulse_native_pill(app) {
            return WindowLocateResult {
                located: true,
                action: "pulsed".into(),
                monitor_index: primary_diff_monitor_index(app),
            };
        }
        return WindowLocateResult {
            located: false,
            action: "unavailable".into(),
            monitor_index: None,
        };
    }
    if id == "native:focus-widget" {
        if crate::focus::widget::pulse() {
            return WindowLocateResult {
                located: true,
                action: "pulsed".into(),
                monitor_index: rect_diff_monitor_index(app, platform::native_focus_widget_rect()),
            };
        }
        return WindowLocateResult {
            located: false,
            action: "unavailable".into(),
            monitor_index: None,
        };
    }
    if id == wm::MAIN
        || id.starts_with(capture::overlay::LABEL_PREFIX)
        || id == crate::popmenu::WINDOW
        || id == wm::TOAST
        || id == clipboard::ghost::LABEL
        || id == crate::translate::selection::BUTTON_WINDOW
    {
        return WindowLocateResult {
            located: false,
            action: "unavailable".into(),
            monitor_index: None,
        };
    }

    if id == clipboard::panel::LABEL || id == "clipboard-panel" {
        let visible = app
            .get_webview_window(clipboard::panel::LABEL)
            .is_some_and(|w| platform::is_window_visible(&w));
        if !visible {
            clipboard::panel::toggle(app);
            return WindowLocateResult {
                located: true,
                action: "opened".into(),
                monitor_index: None,
            };
        }
    }
    if id == crate::translate::spotlight::WINDOW {
        let visible = app
            .get_webview_window(crate::translate::spotlight::WINDOW)
            .is_some_and(|w| platform::is_window_visible(&w));
        if !visible {
            crate::translate::spotlight::show(app);
            return WindowLocateResult {
                located: true,
                action: "opened".into(),
                monitor_index: None,
            };
        }
    }

    let (tx, rx) = std::sync::mpsc::channel::<WindowLocateResult>();
    let ui = app.clone();
    let target_id = if id == "clipboard-panel" {
        clipboard::panel::LABEL.to_string()
    } else {
        id.to_string()
    };
    let scheduled = app.run_on_main_thread(move || {
        let Some(win) = ui.get_webview_window(&target_id) else {
            let _ = tx.send(WindowLocateResult {
                located: false,
                action: "unavailable".into(),
                monitor_index: None,
            });
            return;
        };
        if !platform::is_window_visible(&win) {
            let _ = tx.send(WindowLocateResult {
                located: false,
                action: "unavailable".into(),
                monitor_index: None,
            });
            return;
        }
        let is_floating_preserved = target_id.starts_with(pin::LABEL_PREFIX)
            || target_id.starts_with(pin::COLOR_PREFIX)
            || target_id == island::WINDOW
            || target_id == notes::DECK_WINDOW;
        let _ = win.unminimize();
        let monitors = platform::list_monitors().unwrap_or_default();
        if !is_floating_preserved {
            ensure_on_visible_monitor(&win, &monitors);
            let _ = win.show();
            let _ = platform::take_focus(&win);
        } else {
            let _ = platform::show_without_activate(&win);
        }
        let monitor_index = diff_monitor_index(&ui, &win, &monitors);
        let _ = tx.send(WindowLocateResult {
            located: true,
            action: "focused".into(),
            monitor_index,
        });
    });
    if scheduled.is_err() {
        return WindowLocateResult {
            located: false,
            action: "unavailable".into(),
            monitor_index: None,
        };
    }
    rx.recv_timeout(Duration::from_secs(2))
        .unwrap_or(WindowLocateResult {
            located: false,
            action: "unavailable".into(),
            monitor_index: None,
        })
}

/// 安全关闭或释放单个窗口（拒绝主窗、原生合成项与繁忙中的截图/录制/剪贴板窗）。
pub fn close_window(app: &AppHandle, window_id: &str) -> ModuleActionResult {
    let id = window_id.trim();
    let before_snap = snapshot(app);
    let before_bytes = before_snap.total_working_set_bytes.unwrap_or(0);
    if id == "native:focus-widget" {
        let was_visible = crate::focus::widget::is_visible();
        if was_visible {
            crate::focus::widget::hide_manual(app);
            std::thread::sleep(Duration::from_millis(80));
            platform::trim_process_memory();
        }
        let after_snap = snapshot(app);
        let after_bytes = after_snap.total_working_set_bytes.unwrap_or(0);
        return ModuleActionResult {
            changed: was_visible,
            freed_bytes: before_bytes.saturating_sub(after_bytes),
            snapshot: after_snap,
        };
    }
    if id == wm::MAIN || id.starts_with("native:") || id.is_empty() {
        return ModuleActionResult {
            changed: false,
            freed_bytes: 0,
            snapshot: before_snap,
        };
    }

    let (tx, rx) = std::sync::mpsc::channel::<bool>();
    let ui = app.clone();
    let target_id = id.to_string();
    let scheduled = app.run_on_main_thread(move || {
        let Some(win) = ui.get_webview_window(&target_id) else {
            let _ = tx.send(false);
            return;
        };
        let monitors = platform::list_monitors().unwrap_or_default();
        let busy = read_busy_flags(&ui, &monitors);
        let visible = platform::is_window_visible(&win);

        let closed = if !visible {
            let eligible = is_window_reclaim_eligible(
                &target_id,
                false,
                busy.capture_busy,
                busy.primary_capture_label.as_deref(),
                busy.primary_capture_reclaimable,
                busy.clipboard_busy,
                busy.popmenu_busy,
            );
            if eligible {
                if target_id.starts_with(capture::overlay::LABEL_PREFIX) {
                    capture::overlay::clear_release_deadline(&target_id);
                }
                clear_popup_dismiss_flag_for(&target_id);
                win.destroy().is_ok()
            } else {
                false
            }
        } else if !is_visible_closable_window(&target_id) {
            false
        } else if (target_id == crate::editor::WINDOW || target_id == crate::record_edit::WINDOW)
            && busy.capture_busy
        {
            false
        } else if target_id.starts_with(pin::COLOR_PREFIX) {
            win.destroy().is_ok()
        } else if target_id.starts_with(pin::LABEL_PREFIX) {
            pin::close(&ui, &target_id);
            true
        } else if target_id.starts_with(notes::EDITOR_PREFIX) {
            notes::close_editor_by_label(&ui, &target_id)
        } else if target_id == clipboard::preview::LABEL {
            clipboard::preview::close(&ui);
            win.destroy().is_ok()
        } else {
            if target_id == crate::editor::WINDOW {
                crate::editor::close(&ui);
            }
            clear_popup_dismiss_flag_for(&target_id);
            win.destroy().is_ok()
        };
        let _ = tx.send(closed);
    });

    let changed = if scheduled.is_ok() {
        rx.recv_timeout(Duration::from_secs(2)).unwrap_or(false)
    } else {
        false
    };
    if changed {
        std::thread::sleep(Duration::from_millis(120));
        platform::trim_process_memory();
    }
    let after_snap = snapshot(app);
    let after_bytes = after_snap.total_working_set_bytes.unwrap_or(0);
    ModuleActionResult {
        changed,
        freed_bytes: before_bytes.saturating_sub(after_bytes),
        snapshot: after_snap,
    }
}

/// 切换功能模块开关，保存设置并复用与 `settings_set` 一致的热重载路径。
pub fn toggle_module(
    app: &AppHandle,
    module_id: &str,
    enabled: bool,
) -> AppResult<ModuleActionResult> {
    let mid = module_id.trim();
    let supported = matches!(
        mid,
        "screen_time"
            | "island"
            | "notes"
            | "clipboard"
            | "translate"
            | "input_stats"
            | "sync"
            | "lan_sync"
            | "webdav_sync"
    ) || (mid == "telemetry_sync" && !enabled);
    if !supported {
        return Ok(ModuleActionResult {
            changed: false,
            freed_bytes: 0,
            snapshot: snapshot(app),
        });
    }

    let before_bytes = snapshot(app).total_working_set_bytes.unwrap_or(0);
    let mut actually_changed = false;
    crate::settings::update_settings_with(app, |s| match mid {
        "screen_time" => {
            actually_changed = s.screen_record.enabled != enabled;
            s.screen_record.enabled = enabled;
        }
        "island" => {
            actually_changed = s.island.enabled != enabled;
            s.island.enabled = enabled;
        }
        "notes" => {
            actually_changed = s.notes.enabled != enabled;
            s.notes.enabled = enabled;
        }
        "clipboard" => {
            actually_changed = s.clipboard.enabled != enabled;
            s.clipboard.enabled = enabled;
        }
        "translate" => {
            if enabled {
                actually_changed = !s.translate.selection.show_button;
                s.translate.selection.show_button = true;
            } else {
                actually_changed = s.translate.selection.show_button
                    || s.translate.selection.modifier != "none";
                s.translate.selection.show_button = false;
                s.translate.selection.modifier = "none".into();
            }
        }
        "input_stats" => {
            actually_changed = s.input_stats.enabled != enabled;
            s.input_stats.enabled = enabled;
        }
        "sync" | "lan_sync" => {
            actually_changed = s.sync.lan_enabled != enabled;
            s.sync.lan_enabled = enabled;
        }
        "webdav_sync" => {
            actually_changed = s.sync.webdav_enabled != enabled;
            s.sync.webdav_enabled = enabled;
        }
        "telemetry_sync" if !enabled => {
            actually_changed =
                s.input_stats.enabled || s.sync.lan_enabled || s.sync.webdav_enabled;
            s.input_stats.enabled = false;
            s.sync.lan_enabled = false;
            s.sync.webdav_enabled = false;
        }
        _ => {}
    })?;

    match mid {
        "screen_time" => {
            screen_record::reconfigure(app);
            if !enabled {
                close_windows_on_ui(
                    app,
                    &[
                        screen_record::window::WINDOW,
                        screen_record::window::SIMPLE_WINDOW,
                        screen_record::window::RESUME_WINDOW,
                    ],
                );
            }
        }
        "island" => island::reconfigure(app),
        "notes" => notes::reconfigure(app),
        "clipboard" => {
            if !enabled {
                let ui = app.clone();
                let _ = app.run_on_main_thread(move || clipboard::panel::hide(&ui));
                let _ = reclaim_hidden_windows(app, Some("clipboard"));
            }
        }
        "translate" => crate::translate::selection::reconfigure(app),
        "input_stats" => crate::input_stats::reconfigure(app),
        "sync" | "lan_sync" | "webdav_sync" => {
            let ui = app.clone();
            std::thread::spawn(move || crate::sync::reconfigure(&ui));
        }
        "telemetry_sync" => {
            crate::input_stats::reconfigure(app);
            let ui = app.clone();
            std::thread::spawn(move || crate::sync::reconfigure(&ui));
        }
        _ => {}
    }

    std::thread::sleep(Duration::from_millis(180));
    platform::trim_process_memory();
    let after_snap = snapshot(app);
    let after_bytes = after_snap.total_working_set_bytes.unwrap_or(0);
    Ok(ModuleActionResult {
        changed: actually_changed,
        freed_bytes: before_bytes.saturating_sub(after_bytes),
        snapshot: after_snap,
    })
}

fn reclaim_hidden_windows(app: &AppHandle, only_module: Option<&str>) -> usize {
    let (tx, rx) = std::sync::mpsc::channel::<usize>();
    let ui = app.clone();
    let filter = only_module.map(str::to_string);
    let scheduled = app.run_on_main_thread(move || {
        let monitors = platform::list_monitors().unwrap_or_default();
        let busy = read_busy_flags(&ui, &monitors);
        let mut destroyed = 0usize;
        for (label, window) in ui.webview_windows() {
            if let Some(ref target_mod) = filter {
                if window_module_id(&label) != target_mod.as_str() {
                    continue;
                }
            }
            let visible = platform::is_window_visible(&window);
            let eligible = is_window_reclaim_eligible(
                &label,
                visible,
                busy.capture_busy,
                busy.primary_capture_label.as_deref(),
                busy.primary_capture_reclaimable,
                busy.clipboard_busy,
                busy.popmenu_busy,
            );
            if eligible {
                if label.starts_with(capture::overlay::LABEL_PREFIX) {
                    capture::overlay::clear_release_deadline(&label);
                }
                clear_popup_dismiss_flag_for(&label);
                if window.destroy().is_ok() {
                    destroyed += 1;
                }
            }
        }
        let _ = tx.send(destroyed);
    });
    if scheduled.is_err() {
        return 0;
    }
    rx.recv_timeout(Duration::from_secs(2)).unwrap_or(0)
}

fn clear_popup_dismiss_flag_for(label: &str) {
    match label {
        crate::translate::selection::WINDOW => {
            platform::set_popup_dismiss_flag(platform::PopupDismissFlag::Translate, false);
        }
        crate::translate::spotlight::WINDOW => {
            platform::set_popup_dismiss_flag(platform::PopupDismissFlag::Spotlight, false);
        }
        screen_record::window::RESUME_WINDOW => {
            platform::set_popup_dismiss_flag(platform::PopupDismissFlag::Resume, false);
        }
        crate::popmenu::WINDOW => {
            platform::set_popup_dismiss_flag(platform::PopupDismissFlag::Popmenu, false);
        }
        crate::translate::selection::BUTTON_WINDOW => {
            platform::set_popup_dismiss_flag(platform::PopupDismissFlag::SelBtn, false);
        }
        _ => {}
    }
}

fn close_windows_on_ui(app: &AppHandle, labels: &[&'static str]) {
    let (tx, rx) = std::sync::mpsc::channel::<()>();
    let ui = app.clone();
    let list: Vec<&'static str> = labels.to_vec();
    if app
        .run_on_main_thread(move || {
            for label in list {
                clear_popup_dismiss_flag_for(label);
                if let Some(w) = ui.get_webview_window(label) {
                    let _ = w.destroy();
                }
            }
            let _ = tx.send(());
        })
        .is_ok()
    {
        let _ = rx.recv_timeout(Duration::from_secs(2));
    }
}

fn ensure_on_visible_monitor(window: &tauri::WebviewWindow, monitors: &[platform::MonitorInfo]) {
    let on_screen = window
        .outer_position()
        .ok()
        .zip(window.outer_size().ok())
        .is_some_and(|(pos, sz)| {
            let cx = pos.x + (sz.width as i32) / 2;
            let cy = pos.y + (sz.height as i32) / 2;
            monitors.iter().any(|m| m.bounds.contains_point(cx, cy))
        });
    if on_screen {
        return;
    }
    let Some(monitor) = monitors
        .iter()
        .find(|m| m.is_primary)
        .or_else(|| monitors.first())
    else {
        return;
    };
    let s = monitor.scale_factor.max(0.5);
    let (w, h) = window
        .outer_size()
        .ok()
        .map(|sz| (f64::from(sz.width) / s, f64::from(sz.height) / s))
        .unwrap_or((900.0, 620.0));
    let _ = wm::place_on_monitor(window, monitor, w.max(320.0), h.max(240.0), wm::Anchor::Center);
}

fn window_monitor_index(
    window: &tauri::WebviewWindow,
    monitors: &[platform::MonitorInfo],
) -> Option<u32> {
    let pos = window.outer_position().ok()?;
    let sz = window.outer_size().ok()?;
    let cx = pos.x + (sz.width as i32) / 2;
    let cy = pos.y + (sz.height as i32) / 2;
    monitors
        .iter()
        .position(|m| m.bounds.contains_point(cx, cy))
        .map(|idx| (idx + 1) as u32)
}

fn diff_monitor_index(
    app: &AppHandle,
    target: &tauri::WebviewWindow,
    monitors: &[platform::MonitorInfo],
) -> Option<u32> {
    let target_idx = window_monitor_index(target, monitors)?;
    let main_idx = app
        .get_webview_window(wm::MAIN)
        .and_then(|m| window_monitor_index(&m, monitors));
    match main_idx {
        Some(mi) if mi != target_idx => Some(target_idx),
        _ => None,
    }
}

fn primary_diff_monitor_index(app: &AppHandle) -> Option<u32> {
    rect_diff_monitor_index(app, None)
}

fn rect_diff_monitor_index(app: &AppHandle, rect: Option<(i32, i32, i32, i32)>) -> Option<u32> {
    let monitors = platform::list_monitors().ok()?;
    let target_idx = rect
        .and_then(|(x, y, w, h)| {
            let (cx, cy) = (x + w / 2, y + h / 2);
            monitors.iter().position(|m| m.bounds.contains_point(cx, cy))
        })
        .or_else(|| monitors.iter().position(|m| m.is_primary))
        .map(|i| (i + 1) as u32)?;
    let main_idx = app
        .get_webview_window(wm::MAIN)
        .and_then(|m| window_monitor_index(&m, &monitors));
    match main_idx {
        Some(mi) if mi != target_idx => Some(target_idx),
        _ => None,
    }
}
