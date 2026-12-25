//! 9 大功能模块的工具/服务/模型/缓存条目构建（从 `modules.rs` 拆出以保持单文件精炼）。

use std::collections::HashMap;

use crate::{island, notes};

use super::modules::{CaptureChildProc, ModuleToolItem, ModuleWindowItem, ModulesContext};
use super::OcrEngineBreakdown;

pub(super) struct ModuleMetrics<'a> {
    pub ctx: &'a ModulesContext,
    pub ocr_engines: &'a [OcrEngineBreakdown],
    pub capture_children: &'a [CaptureChildProc],
    pub mod_pid_bytes: &'a HashMap<&'static str, u64>,
    pub mod_has_unknown_pid: &'a HashMap<&'static str, bool>,
    pub mod_has_unowned_webview: &'a HashMap<&'static str, bool>,
    pub mod_native_bytes: &'a HashMap<&'static str, u64>,
    pub capture_proc_bytes: u64,
    pub capture_unknown: bool,
    pub capture_buf_bytes: u64,
    pub core_rust_bytes: Option<u64>,
    pub shared_wv_bytes: u64,
    pub core_renderer_bytes: u64,
}

pub(super) fn build_module_summary(
    mid: &'static str,
    wins: &[ModuleWindowItem],
    m: &ModuleMetrics<'_>,
) -> (bool, bool, u64, Option<u64>, Vec<ModuleToolItem>) {
    let ctx = m.ctx;
    let attributed_native = m.mod_native_bytes.get(mid).copied().unwrap_or(0);
    match mid {
        "screen_time" => {
            let tools = vec![
                ModuleToolItem {
                    id: "screen_record_tracker".into(),
                    kind: "service".into(),
                    status: if ctx.screen_record_enabled { "running" } else { "stopped" }.into(),
                    memory_bytes: None,
                    idle_secs: None,
                    auto_release_secs: None,
                    action: None,
                    enabled: Some(ctx.screen_record_enabled),
                },
                ModuleToolItem {
                    id: "sqlite_cache".into(),
                    kind: "cache".into(),
                    status: if ctx.sqlite_memory_bytes > 0 { "loaded" } else { "idle" }.into(),
                    memory_bytes: Some(ctx.sqlite_memory_bytes),
                    idle_secs: None,
                    auto_release_secs: None,
                    action: (ctx.sqlite_memory_bytes > 0).then(|| "clear_cache".into()),
                    enabled: None,
                },
            ];
            let mem = resolve_non_core_mem(
                m.mod_pid_bytes.get(mid).copied().unwrap_or(0),
                attributed_native,
                m.mod_has_unknown_pid.get(mid).copied().unwrap_or(false),
                m.mod_has_unowned_webview.get(mid).copied().unwrap_or(false),
            );
            (ctx.screen_record_enabled, true, attributed_native, mem, tools)
        }
        "capture_ocr" => {
            let mut tools = Vec::new();
            for eng in m.ocr_engines {
                tools.push(ModuleToolItem {
                    id: eng.kind.clone(),
                    kind: "model".into(),
                    status: if eng.running { "running" } else { "stopped" }.into(),
                    memory_bytes: eng.working_set_bytes,
                    idle_secs: eng.idle_secs,
                    auto_release_secs: Some(eng.auto_release_secs),
                    action: eng.running.then(|| "unload".into()),
                    enabled: None,
                });
            }
            tools.push(ModuleToolItem {
                id: "latex".into(),
                kind: "model".into(),
                status: if ctx.latex_diag.loaded { "loaded" } else { "stopped" }.into(),
                memory_bytes: ctx.latex_diag.memory_bytes,
                idle_secs: ctx.latex_diag.idle_secs,
                auto_release_secs: Some(ctx.latex_diag.auto_release_secs),
                action: ctx.latex_diag.loaded.then(|| "unload".into()),
                enabled: None,
            });
            tools.push(ModuleToolItem {
                id: "ocr_jobs".into(),
                kind: "cache".into(),
                status: if ctx.ocr_cached_jobs_bytes > 0 { "loaded" } else { "idle" }.into(),
                memory_bytes: Some(ctx.ocr_cached_jobs_bytes),
                idle_secs: None,
                auto_release_secs: None,
                action: (ctx.ocr_cached_jobs_bytes > 0).then(|| "clear_cache".into()),
                enabled: None,
            });
            if m.capture_buf_bytes > 0 {
                tools.push(ModuleToolItem {
                    id: "capture_buffers".into(),
                    kind: "native_layer".into(),
                    status: "loaded".into(),
                    memory_bytes: Some(m.capture_buf_bytes),
                    idle_secs: None,
                    auto_release_secs: None,
                    action: None,
                    enabled: None,
                });
            }
            for ch in m.capture_children {
                tools.push(ModuleToolItem {
                    id: format!("ffmpeg:{}", ch.pid),
                    kind: "service".into(),
                    status: "running".into(),
                    memory_bytes: ch.display_bytes,
                    idle_secs: None,
                    auto_release_secs: None,
                    action: None,
                    enabled: None,
                });
            }
            let mem = resolve_non_core_mem(
                m.capture_proc_bytes,
                attributed_native,
                m.capture_unknown,
                m.mod_has_unowned_webview.get(mid).copied().unwrap_or(false),
            );
            (true, false, attributed_native, mem, tools)
        }
        "notes" => {
            let mut tools = Vec::new();
            let has_deck_wv = wins.iter().any(|w| w.id == notes::DECK_WINDOW);
            if ctx.notes_native_pill_active {
                tools.push(ModuleToolItem {
                    id: "notes_deck_pill".into(),
                    kind: "native_layer".into(),
                    status: "lightweight".into(),
                    memory_bytes: Some(ctx.native_deck_pill_bytes),
                    idle_secs: None,
                    auto_release_secs: None,
                    action: None,
                    enabled: None,
                });
            } else if ctx.notes_enabled && ctx.uses_native_deck_pill && has_deck_wv {
                tools.push(ModuleToolItem {
                    id: "notes_deck_pill".into(),
                    kind: "native_layer".into(),
                    status: "running".into(),
                    memory_bytes: None,
                    idle_secs: None,
                    auto_release_secs: None,
                    action: Some("switch_light".into()),
                    enabled: None,
                });
            }
            tools.push(ModuleToolItem {
                id: "notes_folder_sync".into(),
                kind: "service".into(),
                status: if ctx.notes_enabled && ctx.notes_folder_sync_active {
                    "running"
                } else {
                    "stopped"
                }
                .into(),
                memory_bytes: None,
                idle_secs: None,
                auto_release_secs: None,
                action: None,
                enabled: Some(ctx.notes_folder_sync_active),
            });
            let mem = resolve_non_core_mem(
                m.mod_pid_bytes.get(mid).copied().unwrap_or(0),
                attributed_native,
                m.mod_has_unknown_pid.get(mid).copied().unwrap_or(false),
                m.mod_has_unowned_webview.get(mid).copied().unwrap_or(false),
            );
            (ctx.notes_enabled, true, attributed_native, mem, tools)
        }
        "island" => {
            let mut tools = Vec::new();
            let has_island_wv = wins.iter().any(|w| w.id == island::WINDOW);
            if ctx.island_native_pill_active {
                tools.push(ModuleToolItem {
                    id: "island_native_pill".into(),
                    kind: "native_layer".into(),
                    status: "lightweight".into(),
                    memory_bytes: Some(ctx.native_island_pill_bytes),
                    idle_secs: None,
                    auto_release_secs: None,
                    action: None,
                    enabled: None,
                });
            } else if ctx.island_enabled
                && !ctx.island_toolbar_enabled
                && ctx.uses_native_island_pill
                && has_island_wv
            {
                tools.push(ModuleToolItem {
                    id: "island_native_pill".into(),
                    kind: "native_layer".into(),
                    status: "running".into(),
                    memory_bytes: None,
                    idle_secs: None,
                    auto_release_secs: None,
                    action: Some("switch_light".into()),
                    enabled: None,
                });
            }
            tools.push(ModuleToolItem {
                id: "island_cache".into(),
                kind: "cache".into(),
                status: if ctx.island_cache_bytes > 0 { "loaded" } else { "idle" }.into(),
                memory_bytes: Some(ctx.island_cache_bytes),
                idle_secs: None,
                auto_release_secs: None,
                action: (ctx.island_cache_bytes > 0).then(|| "clear_cache".into()),
                enabled: None,
            });
            if ctx.island_osd_suppress {
                tools.push(ModuleToolItem {
                    id: "island_osd_suppress".into(),
                    kind: "hook".into(),
                    status: if ctx.island_enabled { "running" } else { "stopped" }.into(),
                    memory_bytes: None,
                    idle_secs: None,
                    auto_release_secs: None,
                    action: None,
                    enabled: Some(ctx.island_enabled),
                });
            }
            let mem = resolve_non_core_mem(
                m.mod_pid_bytes.get(mid).copied().unwrap_or(0),
                attributed_native,
                m.mod_has_unknown_pid.get(mid).copied().unwrap_or(false),
                m.mod_has_unowned_webview.get(mid).copied().unwrap_or(false),
            );
            (ctx.island_enabled, true, attributed_native, mem, tools)
        }
        "clipboard" => {
            let mut tools = vec![
                ModuleToolItem {
                    id: "clipboard_monitor".into(),
                    kind: "hook".into(),
                    status: if ctx.clipboard_enabled { "running" } else { "stopped" }.into(),
                    memory_bytes: None,
                    idle_secs: None,
                    auto_release_secs: None,
                    action: None,
                    enabled: Some(ctx.clipboard_enabled),
                },
                ModuleToolItem {
                    id: "clipboard_otp".into(),
                    kind: "service".into(),
                    status: if ctx.clipboard_enabled && ctx.clipboard_otp_enabled {
                        "running"
                    } else {
                        "stopped"
                    }
                    .into(),
                    memory_bytes: None,
                    idle_secs: None,
                    auto_release_secs: None,
                    action: None,
                    enabled: Some(ctx.clipboard_otp_enabled),
                },
            ];
            if ctx.native_ghost_bytes > 0 {
                tools.push(ModuleToolItem {
                    id: "native_ghost".into(),
                    kind: "native_layer".into(),
                    status: "lightweight".into(),
                    memory_bytes: Some(ctx.native_ghost_bytes),
                    idle_secs: None,
                    auto_release_secs: None,
                    action: None,
                    enabled: None,
                });
            }
            let mem = resolve_non_core_mem(
                m.mod_pid_bytes.get(mid).copied().unwrap_or(0),
                attributed_native,
                m.mod_has_unknown_pid.get(mid).copied().unwrap_or(false),
                m.mod_has_unowned_webview.get(mid).copied().unwrap_or(false),
            );
            (ctx.clipboard_enabled, true, attributed_native, mem, tools)
        }
        "translate" => {
            let mut tools = vec![ModuleToolItem {
                id: "selection_hook".into(),
                kind: "hook".into(),
                status: if ctx.translate_selection_enabled { "running" } else { "stopped" }.into(),
                memory_bytes: None,
                idle_secs: None,
                auto_release_secs: None,
                action: None,
                enabled: Some(ctx.translate_selection_enabled),
            }];
            if ctx.native_selbtn_bytes > 0 {
                tools.push(ModuleToolItem {
                    id: "native_selbtn".into(),
                    kind: "native_layer".into(),
                    status: "lightweight".into(),
                    memory_bytes: Some(ctx.native_selbtn_bytes),
                    idle_secs: None,
                    auto_release_secs: None,
                    action: None,
                    enabled: None,
                });
            }
            let mem = resolve_non_core_mem(
                m.mod_pid_bytes.get(mid).copied().unwrap_or(0),
                attributed_native,
                m.mod_has_unknown_pid.get(mid).copied().unwrap_or(false),
                m.mod_has_unowned_webview.get(mid).copied().unwrap_or(false),
            );
            (ctx.translate_selection_enabled, true, attributed_native, mem, tools)
        }
        "tools" => {
            let mut tools = vec![
                ModuleToolItem {
                    id: "focus_timer".into(),
                    kind: "service".into(),
                    status: if crate::focus::is_running() { "running" } else { "idle" }.into(),
                    memory_bytes: None,
                    idle_secs: None,
                    auto_release_secs: None,
                    action: None,
                    enabled: None,
                },
                ModuleToolItem {
                    id: "ai_image_cache".into(),
                    kind: "cache".into(),
                    status: if ctx.ai_stored_images_bytes > 0 { "loaded" } else { "idle" }.into(),
                    memory_bytes: Some(ctx.ai_stored_images_bytes),
                    idle_secs: None,
                    auto_release_secs: None,
                    action: (ctx.ai_stored_images_bytes > 0).then(|| "clear_cache".into()),
                    enabled: None,
                },
            ];
            if ctx.focus_widget_active || ctx.native_focus_widget_bytes > 0 {
                tools.push(ModuleToolItem {
                    id: "native_focus_widget".into(),
                    kind: "native_layer".into(),
                    status: "lightweight".into(),
                    memory_bytes: Some(ctx.native_focus_widget_bytes),
                    idle_secs: None,
                    auto_release_secs: None,
                    action: None,
                    enabled: None,
                });
            }
            let mem = resolve_non_core_mem(
                m.mod_pid_bytes.get(mid).copied().unwrap_or(0),
                attributed_native,
                m.mod_has_unknown_pid.get(mid).copied().unwrap_or(false),
                m.mod_has_unowned_webview.get(mid).copied().unwrap_or(false),
            );
            (true, false, attributed_native, mem, tools)
        }
        "telemetry_sync" => {
            let any_enabled =
                ctx.input_stats_enabled || ctx.lan_sync_enabled || ctx.webdav_sync_enabled;
            let tools = vec![
                ModuleToolItem {
                    id: "input_stats".into(),
                    kind: "hook".into(),
                    status: if ctx.input_stats_enabled { "running" } else { "stopped" }.into(),
                    memory_bytes: None,
                    idle_secs: None,
                    auto_release_secs: None,
                    action: Some("toggle_input_stats".into()),
                    enabled: Some(ctx.input_stats_enabled),
                },
                ModuleToolItem {
                    id: "lan_sync".into(),
                    kind: "service".into(),
                    status: if ctx.lan_sync_enabled {
                        "running"
                    } else {
                        "stopped"
                    }
                    .into(),
                    memory_bytes: None,
                    idle_secs: None,
                    auto_release_secs: None,
                    action: Some("toggle_sync".into()),
                    enabled: Some(ctx.lan_sync_enabled),
                },
                ModuleToolItem {
                    id: "webdav_sync".into(),
                    kind: "service".into(),
                    status: if ctx.webdav_sync_enabled {
                        "running"
                    } else {
                        "stopped"
                    }
                    .into(),
                    memory_bytes: None,
                    idle_secs: None,
                    auto_release_secs: None,
                    action: Some("toggle_webdav_sync".into()),
                    enabled: Some(ctx.webdav_sync_enabled),
                },
            ];
            (any_enabled, false, 0, Some(0), tools)
        }
        _ => {
            let mut tools = vec![ModuleToolItem {
                id: "core_runtime".into(),
                kind: "service".into(),
                status: "running".into(),
                memory_bytes: m.core_rust_bytes,
                idle_secs: None,
                auto_release_secs: None,
                action: None,
                enabled: Some(true),
            }];
            if m.shared_wv_bytes > 0 {
                tools.push(ModuleToolItem {
                    id: "webview_engine".into(),
                    kind: "service".into(),
                    status: "running".into(),
                    memory_bytes: Some(m.shared_wv_bytes),
                    idle_secs: None,
                    auto_release_secs: None,
                    action: None,
                    enabled: Some(true),
                });
            }
            if ctx.native_toast_bytes > 0 {
                tools.push(ModuleToolItem {
                    id: "native_toast".into(),
                    kind: "native_layer".into(),
                    status: "lightweight".into(),
                    memory_bytes: Some(ctx.native_toast_bytes),
                    idle_secs: None,
                    auto_release_secs: None,
                    action: None,
                    enabled: None,
                });
            }
            let mem = if m.core_rust_bytes.is_some()
                || m.shared_wv_bytes > 0
                || m.core_renderer_bytes > 0
            {
                Some(
                    m.core_rust_bytes
                        .unwrap_or(0)
                        .saturating_add(m.shared_wv_bytes)
                        .saturating_add(m.core_renderer_bytes),
                )
            } else {
                None
            };
            (true, false, ctx.native_toast_bytes, mem, tools)
        }
    }
}

fn resolve_non_core_mem(
    pid_bytes: u64,
    native_bytes: u64,
    has_unknown_pid: bool,
    has_unowned_webview: bool,
) -> Option<u64> {
    let sum = pid_bytes.saturating_add(native_bytes);
    if sum > 0 {
        Some(sum)
    } else if has_unknown_pid || has_unowned_webview {
        None
    } else {
        Some(0)
    }
}
