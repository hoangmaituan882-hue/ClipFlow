//! DATO OCR —— 截图 · 识字 · 翻译 · 剪贴板 · AI。（内部代号 chenocr）
//!
//! 启动顺序：
//! 1. `platform::init_process()`：声明 PMv2 DPI 感知（必须在任何窗口之前）
//! 2. `setup`：数据目录 → 日志 → 配置 → 数据库 → 全局状态 → 托盘 → 主窗口
//! 3. `RunEvent::Ready`：注册热键、预建遮罩/面板/toast 窗口、抓屏热身、剪贴板监听
//!    （窗口必须等 Ready 之后再建：`setup()` 里建的窗口拿不到 IPC 初始化脚本）

// 总纲 §6.2 禁止运行时路径上的 unwrap/expect，交给 clippy 拦。测试代码放行。
#![deny(clippy::unwrap_used, clippy::expect_used)]
#![cfg_attr(test, allow(clippy::unwrap_used, clippy::expect_used))]

mod ai;
mod apng;
mod capture;
mod cleanup;
mod clipboard;
mod commands;
mod data_migrate;
mod diagnostics;
mod editor;
mod error;
mod events;
mod focus;
mod gif_record;
mod hotkeys;
mod i18n;
mod i18n_en;
mod i18n_tw;
mod image_store;
mod imaging;
mod input_stats;
mod island;
mod library;
mod library_ocr;
mod lifecycle;
mod logging;
mod longshot;
mod maintenance;
mod mcp;
mod net;
mod notes;
mod ocr;
mod otp;
mod paths;
mod pin;
mod plugins;
mod popmenu;
mod record_edit;
mod record_fx;
mod platform;
mod screen_record;
mod settings;
mod state;
mod storage;
mod subsystem;
mod sync;
mod translate;
mod tray;
mod update;
mod watchdog;
mod web_watch;
mod webview_env;
mod wm;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;

use tauri::{AppHandle, Manager, RunEvent, WindowEvent};
#[cfg(target_os = "macos")]
use tauri_plugin_autostart::MacosLauncher;

use crate::paths::AppPaths;
use crate::platform::SystemEvent;
use crate::settings::Settings;
use crate::state::{state, AppState};
use crate::storage::Db;

static APP: OnceLock<AppHandle> = OnceLock::new();

pub fn run() {
    // `--mcp`：给 AI 工具用的命令行桥接，不启动界面（见 mcp::bridge）
    if std::env::args().any(|a| a == "--mcp") {
        mcp::bridge::run();
        return;
    }
    platform::init_process();

    // 测试实例（`CHENOCR_TEST_DATA_DIR`，数据放在别处）不参与单实例：可以和用户正在用的那个同时开着，
    // 拍说明用的截图、做自动化测试都不用先让用户退出。它也就收不到 `--action=` 这类转发。
    // 调试版再加 `CHENOCR_TEST_SINGLE=1` 就照样参与（用户的实例已经退出时）：用空数据跑自动化，
    // `--eval=` / `--action=` 也收得到，不碰用户的设置和钥匙串
    let single = std::env::var_os("CHENOCR_TEST_DATA_DIR").is_none()
        || (cfg!(debug_assertions) && std::env::var_os("CHENOCR_TEST_SINGLE").is_some());
    let builder = tauri::Builder::default();
    let builder = if single {
        builder
            // 单实例必须第一个注册：第二次启动只是把已有实例的主窗口叫出来。
            // `--page=settings:translate` 这样的参数可以直接跳到某一页（快捷方式、测试用）；
            // `--translate=文字` 在鼠标旁边弹出划词面板翻译这段文字（脚本、快捷指令、测试用）；
            // `--action=capture` 直接触发一个功能、`--action=cancel` 取消正在进行的截图，
            // 都不叫主窗口（快捷方式、脚本、自动化测试用）
            .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
                // 开机自启 / 静默启动撞上已经在跑的实例：什么都不做（不能把主窗口弹出来）
                if args.iter().any(|a| a == "--autostart" || a == "--hidden") {
                    return;
                }
                if cfg!(debug_assertions) {
                    if let Some(spec) = args.iter().find_map(|a| a.strip_prefix("--eval=")) {
                        debug_eval(app, spec);
                        return;
                    }
                    // `--demo=ocr:图片路径`：拿一张图片文件开一个识字任务（表格 / 公式识别的自动化测试用）
                    #[cfg(debug_assertions)]
                    if let Some(path) = args.iter().find_map(|a| a.strip_prefix("--demo=ocr:")) {
                        match imaging::load(std::path::Path::new(path)) {
                            Ok(image) => {
                                if let Err(err) = ocr::open_job(app, image, None, false) {
                                    tracing::warn!("--demo=ocr 打开失败：{err}");
                                }
                            }
                            Err(err) => tracing::warn!("--demo=ocr 读图失败：{err}"),
                        }
                        return;
                    }
                    // `--demo=drag:x0,y0,x1,y1,...`（全局点坐标）：真的鼠标事件在第一个点按下、拖过各点、在倒数第二个点松开，
                    // 马上挪到最后一个点（测拖放粘贴）
                    #[cfg(all(debug_assertions, target_os = "macos"))]
                    if let Some(p) = args.iter().find_map(|a| a.strip_prefix("--demo=drag:")) {
                        let v: Vec<f64> = p.split(',').filter_map(|s| s.trim().parse().ok()).collect();
                        let points: Vec<(f64, f64)> = v.chunks_exact(2).map(|c| (c[0], c[1])).collect();
                        std::thread::spawn(move || {
                            if let Err(err) = platform::debug_drag(&points) {
                                tracing::warn!("--demo=drag 失败：{err}");
                            }
                        });
                        return;
                    }
                    // `--demo=wheel:x,y,次数,每次的量,单位,间隔毫秒`：真的滚轮事件（量滚动流不流畅用）
                    #[cfg(all(debug_assertions, target_os = "macos"))]
                    if let Some(p) = args.iter().find_map(|a| a.strip_prefix("--demo=wheel:")) {
                        let v: Vec<f64> = p.split(',').filter_map(|s| s.trim().parse().ok()).collect();
                        if v.len() >= 6 {
                            std::thread::spawn(move || {
                                if let Err(err) = platform::debug_wheel((v[0], v[1]), v[2] as u32, v[3] as i32, v[4] as u32, v[5] as u64) {
                                    tracing::warn!("--demo=wheel 失败：{err}");
                                }
                            });
                        }
                        return;
                    }
                    // `--demo=click:x,y,修饰`（全局点坐标）：带着修饰键点一下（⌘ 点选多张卡片对照用）
                    #[cfg(all(debug_assertions, target_os = "macos"))]
                    if let Some(p) = args.iter().find_map(|a| a.strip_prefix("--demo=click:")) {
                        let v: Vec<f64> = p.split(',').filter_map(|s| s.trim().parse().ok()).collect();
                        if v.len() >= 3 {
                            std::thread::spawn(move || {
                                if let Err(err) = platform::debug_click((v[0], v[1]), v[2] as u64) {
                                    tracing::warn!("--demo=click 失败：{err}");
                                }
                            });
                        }
                        return;
                    }
                    // `--demo=key:键码,修饰`：真的按一下这个键（唤出别的程序对照界面用）
                    #[cfg(all(debug_assertions, target_os = "macos"))]
                    if let Some(p) = args.iter().find_map(|a| a.strip_prefix("--demo=key:")) {
                        let mut it = p.split(',').map(|s| s.trim().parse::<u64>().unwrap_or(0));
                        let (key, flags) = (it.next().unwrap_or(0) as u16, it.next().unwrap_or(0));
                        std::thread::spawn(move || {
                            if let Err(err) = platform::debug_key(key, flags) {
                                tracing::warn!("--demo=key 失败：{err}");
                            }
                        });
                        return;
                    }
                    // `--demo=popup:x,y`（屏幕物理像素）：在指定位置弹出划词面板
                    #[cfg(debug_assertions)]
                    if let Some(p) = args.iter().find_map(|a| a.strip_prefix("--demo=popup:")) {
                        if let Some((x, y)) = p.split_once(',') {
                            if let (Ok(x), Ok(y)) = (x.parse(), y.parse()) {
                                translate::selection::show_popup(
                                    app,
                                    "Apple chip".into(),
                                    Some((x, y)),
                                );
                            }
                        }
                        return;
                    }
                    // `--demo=selection`：一秒半后问前台程序选中了什么，写进日志（调划词判断用）
                    #[cfg(debug_assertions)]
                    if args.iter().any(|a| a == "--demo=selection") {
                        std::thread::spawn(|| {
                            std::thread::sleep(std::time::Duration::from_millis(1500));
                            tracing::info!(result = %platform::probe_selection(), "前台程序的选中文字");
                        });
                        return;
                    }
                    // `--demo=selbtn` 或 `--demo=selbtn:x,y`（屏幕物理像素）：不用真的选字，把划词按钮亮出来看样子
                    #[cfg(debug_assertions)]
                    if let Some(spec) = args.iter().find_map(|a| a.strip_prefix("--demo=selbtn")) {
                        let at = spec.strip_prefix(':').and_then(|p| {
                            let (x, y) = p.split_once(',')?;
                            Some((x.parse().ok()?, y.parse().ok()?))
                        });
                        translate::selection::demo_button(app, at);
                        return;
                    }
                }
                if let Some(action) = args.iter().find_map(|a| a.strip_prefix("--action=")) {
                    match hotkeys::HotkeyAction::parse(action) {
                        Some(action) => hotkeys::dispatch(app, action),
                        None if action == "cancel" => capture::cancel_current(app),
                        None => tracing::warn!(action, "不认识的 --action"),
                    }
                    return;
                }
                if let Some(text) = args.iter().find_map(|a| a.strip_prefix("--translate=")) {
                    if !text.trim().is_empty() {
                        translate::selection::show_popup(app, text.to_string(), None);
                    }
                    return;
                }
                let page = args.iter().find_map(|a| a.strip_prefix("--page="));
                wm::show_main(app, page);
            }))
    } else {
        builder
    };
    let builder = builder
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(hotkeys::on_shortcut)
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin({
            let autostart = tauri_plugin_autostart::Builder::new().args(["--autostart"]);
            #[cfg(target_os = "macos")]
            let autostart = autostart.macos_launcher(MacosLauncher::LaunchAgent);
            // 绿色版的自启项换个名字：和安装版同名的话，两边会互相改掉对方的
            if paths::portable_dir().is_some() {
                autostart.app_name("ClipFlow Portable").build()
            } else {
                autostart.build()
            }
        })
        .register_asynchronous_uri_scheme_protocol(image_store::SCHEME, image_store::handle)
        .register_asynchronous_uri_scheme_protocol(
            screen_record::thumbs::SCHEME,
            screen_record::thumbs::handle,
        )
        .register_asynchronous_uri_scheme_protocol(notes::fonts::SCHEME, notes::fonts::handle)
        .setup(setup)
        .on_window_event(on_window_event);
    // macOS 内存紧张时会结束后台窗口的网页进程（常驻托盘挂久了最容易碰上）。Tauri 默认会重新加载，
    // 但不留痕迹；这里自己接管：记一笔、让按需建的窗口重新等页面报到，再重新加载
    #[cfg(target_os = "macos")]
    let builder = builder.on_web_content_process_terminate(on_web_content_terminated);
    let builder = builder
        // 每个窗口的页面都按屏幕刷新率刷新（截图库滚动、拖贴图、划词面板，不止截图遮罩）。
        // 放在这里统一做，新加的窗口也不会漏
        .on_page_load(|webview, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Started {
                if let Some(window) = webview.get_webview_window(webview.label()) {
                    webview_env::remember(&window);
                    platform::unlock_frame_rate(&window);
                    // 截图遮罩藏着时也要先画好下一次截图的画面，不能停；它藏起来时缩成 1×1 省内存
                    if !window.label().starts_with(capture::overlay::LABEL_PREFIX) {
                        platform::track_webview_idle(&window);
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::capture::capture_start,
            commands::capture::capture_session_info,
            commands::capture::capture_overlay_ready,
            commands::capture::capture_window_children,
            commands::capture::capture_finish,
            commands::capture::capture_cancel,
            commands::capture::capture_translate,
            commands::capture::clipboard_write_text,
            commands::capture::clipboard_read_text,
            commands::capture::longshot_set_regions,
            commands::capture::longshot_finish,
            commands::capture::longshot_abort,
            commands::capture::gif_set_regions,
            commands::capture::gif_set_capturable,
            commands::capture::capture_record_prep,
            commands::capture::gif_finish,
            commands::capture::gif_move_to,
            commands::capture::record_glyphs,
            commands::capture::gif_cancel,
            commands::capture::record_edit_info,
            commands::capture::record_edit_save,
            commands::capture::record_edit_discard,
            commands::capture::media_access,
            commands::capture::media_request,
            commands::capture::longshot_undo,
            commands::capture::pin_info,
            commands::capture::pin_ready,
            commands::capture::pin_close,
            commands::capture::pin_set_bounds,
            commands::system::web_pong,
            commands::capture::pin_close_all,
            commands::capture::pin_copy,
            commands::capture::pin_save,
            commands::capture::pin_ocr,
            commands::capture::pin_text,
            commands::capture::pin_scan_codes,
            commands::capture::pin_detect_structure,
            commands::capture::pin_table,
            commands::capture::pin_structure,
            commands::capture::pin_formula_regions,
            commands::capture::pin_region_style,
            commands::capture::popmenu_open,
            commands::capture::popmenu_items,
            commands::capture::popmenu_place,
            commands::capture::popmenu_pick,
            commands::capture::popmenu_close,
            commands::capture::pin_transform,
            commands::capture::pin_edit,
            commands::capture::pin_restore_last,
            commands::library::ocr_structure,
            commands::library::ocr_export_xlsx,
            commands::capture::clipboard_write_rich,
            commands::clipboard::clipboard_pin_image,
            commands::capture::capture_scan_codes,
            commands::capture::capture_structure,
            commands::capture::capture_elements_at,
            commands::capture::capture_elements_near,
            commands::capture::capture_detect_structure,
            commands::capture::capture_table,
            commands::capture::capture_formula_regions,
            commands::capture::capture_region_style,
            commands::capture::capture_overlay_stray,
            commands::capture::capture_pin_color,
            commands::capture::editor_current,
            commands::capture::editor_finish,
            commands::capture::editor_close,
            commands::capture::editor_open_shot,
            commands::clipboard::clipboard_query,
            commands::clipboard::clipboard_get,
            commands::clipboard::clipboard_stats,
            commands::clipboard::clipboard_gif_preview,
            commands::clipboard::clipboard_icon_colors,
            commands::clipboard::clipboard_file_icon,
            commands::clipboard::clipboard_smart_suggest,
            commands::clipboard::mail_codes_status,
            commands::clipboard::mail_codes_set_password,
            commands::clipboard::mail_codes_test,
            commands::clipboard::clipboard_preview_open,
            commands::clipboard::clipboard_preview_current,
            commands::clipboard::clipboard_preview_close,
            commands::clipboard::clipboard_paste,
            commands::clipboard::clipboard_copy,
            commands::clipboard::clipboard_paste_text,
            commands::clipboard::clipboard_copy_text,
            commands::clipboard::clipboard_paste_as_file,
            commands::clipboard::clipboard_convert_image,
            commands::clipboard::clipboard_panel_resize_yab,
            commands::clipboard::clipboard_copy_many,
            commands::clipboard::clipboard_peek_show,
            commands::clipboard::clipboard_peek_yab_show,
            commands::clipboard::clipboard_peek_yab_current,
            commands::clipboard::clipboard_peek_hide,
            commands::clipboard::clipboard_ghost_start,
            commands::clipboard::clipboard_ghost_end,
            commands::clipboard::clipboard_native_drag,
            commands::clipboard::clipboard_ghost_prepare,
            commands::clipboard::clipboard_peek_current,
            commands::clipboard::clipboard_drop_paste,
            commands::clipboard::clipboard_delete,
            commands::clipboard::clipboard_set_pinned,
            commands::clipboard::clipboard_set_favorite,
            commands::clipboard::clipboard_set_note,
            commands::clipboard::clipboard_set_group,
            commands::clipboard::clipboard_groups,
            commands::clipboard::clipboard_source_apps,
            commands::clipboard::clipboard_create_group,
            commands::clipboard::clipboard_rename_group,
            commands::clipboard::clipboard_set_group_color,
            commands::clipboard::clipboard_delete_group,
            commands::clipboard::clipboard_clear,
            commands::clipboard::clipboard_panel_hide,
            commands::clipboard::clipboard_open,
            commands::sync::sync_status,
            commands::sync::sync_approve,
            commands::sync::sync_remove_peer,
            commands::sync::sync_join,
            commands::sync::sync_cancel_join,
            commands::sync::sync_leave,
            commands::sync::sync_regenerate_code,
            commands::sync::sync_qr,
            commands::sync::sync_webdav_connect,
            commands::sync::sync_webdav_disconnect,
            commands::sync::sync_webdav_now,
            commands::sync::sync_webdav_devices,
            commands::update::update_status,
            commands::update::update_check,
            commands::update::update_install,
            commands::update::update_skip,
            commands::library::library_query,
            commands::library::library_delete,
            commands::library::library_set_favorite,
            commands::library::library_set_note,
            commands::library::library_copy,
            commands::library::library_copy_many,
            commands::library::library_drop_paste,
            commands::library::ocr_copy_many,
            commands::library::ocr_drop_paste,
            commands::library::library_pin,
            commands::library::library_save_as,
            commands::library::library_reveal,
            commands::library::library_ocr,
            commands::library::library_ocr_status,
            commands::library::library_ocr_backfill_start,
            commands::library::library_ocr_backfill_cancel,
            commands::library::ocr_current_job,
            commands::library::ocr_rerun,
            commands::library::ocr_save_text,
            commands::library::ocr_status,
            commands::library::ocr_siliconflow_probe,
            commands::library::ocr_paddle_install,
            commands::library::ocr_paddle_remove,
            commands::library::ocr_latex_install,
            commands::library::ocr_latex_remove,
            commands::library::ocr_history,
            commands::library::ocr_open_record,
            commands::library::ocr_delete_record,
            commands::library::ocr_from_clip,
            commands::tools::translate_text,
            commands::tools::translate_providers,
            commands::tools::translate_probe,
            commands::tools::translate_detect,
            commands::tools::translate_popup_text,
            commands::tools::translate_popup_input,
            commands::tools::selection_button_pressed,
            commands::tools::system_language,
            commands::tools::translate_popup_reserve,
            commands::tools::translate_popup_preview,
            commands::tools::translate_set_field,
            commands::ai::ai_models,
            commands::ai::ai_chat,
            commands::ai::ai_cancel,
            commands::ai::ai_keys,
            commands::ai::ai_set_key,
            commands::ai::ai_open,
            commands::ai::ai_context,
            commands::ai::ai_attach_image,
            commands::ai::ai_release_images,
            commands::system::settings_get,
            commands::system::settings_set,
            commands::system::settings_reset,
            commands::system::storage_usage,
            commands::system::storage_breakdown,
            commands::system::storage_clean,
            commands::system::data_dir_inspect,
            commands::system::data_dir_change,
            commands::system::visuals_get,
            commands::system::hotkeys_status,
            commands::system::hotkeys_suspend,
            commands::system::hotkeys_resume,
            commands::system::hotkeys_defaults,
            commands::system::hotkey_validate,
            commands::system::secrets_status,
            commands::system::secret_set,
            commands::system::data_dir,
            commands::system::app_info,
            commands::system::open_data_folder,
            commands::system::open_url,
            commands::system::pick_directory,
            commands::system::show_main,
            commands::system::toast_hide,
            commands::system::toast_show,
            commands::system::speak,
            commands::system::speak_stop,
            commands::system::speak_status,
            commands::system::speak_voices,
            commands::system::mcp_status,
            commands::system::mcp_regenerate_token,
            commands::system::mcp_self_test,
            commands::system::system_memory_snapshot,
            commands::system::system_reclaim_memory,
            commands::system::system_reclaim_module,
            commands::system::system_locate_window,
            commands::system::system_close_window,
            commands::system::system_toggle_module,
            commands::system::window_set_bounds,
            commands::system::window_backdrop,
            commands::system::window_backdrop_fade,
            commands::system::window_glass_snapshot_ready,
            commands::system::window_is_foreground,
            commands::system::window_set_region,
            commands::system::window_hide,
            commands::system::permissions_status,
            commands::system::ui_language,
            commands::system::window_ready,
            commands::system::window_placement,
            commands::system::window_take_focus,
            commands::system::window_start_resize,
            commands::system::permission_request,
            commands::system::quit_app,
            commands::system::report_error,
            commands::notes::notes_list,
            commands::notes::notes_get,
            notes::desktop::notes_desktop,
            notes::stacks::notes_stack_list,
            notes::stacks::notes_stack_get,
            notes::stacks::notes_stack_create,
            notes::stacks::notes_stack_update,
            notes::stacks::notes_stack_delete,
            notes::collector::notes_collector_status,
            notes::collector::notes_collector_start,
            notes::collector::notes_collector_stop,
            notes::collector::notes_collector_undo,
            notes::stickers::notes_sticker_list,
            notes::stickers::notes_sticker_import_file,
            notes::stickers::notes_sticker_import_clipboard,
            notes::stickers::notes_sticker_cutout,
            notes::stickers::notes_sticker_delete,
            notes::stickers::notes_cutout_status,
            notes::stickers::notes_cutout_download,
            notes::context::notes_open_source_frame,
            commands::notes::notes_stats,
            commands::notes::notes_create,
            commands::notes::notes_update,
            commands::notes::notes_set_todo,
            commands::notes::notes_set_status,
            commands::notes::notes_reorder,
            commands::notes::notes_delete,
            commands::notes::notes_open_editor,
            commands::notes::notes_close_editor,
            commands::notes::notes_editor_switch,
            commands::notes::notes_open_last,
            commands::notes::notes_quick_create,
            commands::notes::notes_tear_off,
            commands::notes::notes_editor_start_drag,
            commands::notes::notes_deck_suppress_until_leave,
            commands::notes::notes_sync_now,
            commands::notes::notes_sync_folder_now,
            commands::notes::notes_open_folder,
            commands::notes::notes_open_manager,
            commands::notes::notes_deck_set_rects,
            commands::notes::notes_deck_set_dragging,
            commands::notes::notes_deck_set_dock_y,
            commands::notes::notes_deck_set_resting,
            commands::notes::notes_export,
            commands::notes::notes_import,
            commands::notes::notes_triggers_list,
            commands::notes::notes_triggers_sync,
            commands::notes::notes_trigger_action,
            commands::notes::notes_known_apps,
            commands::notes::notes_save_image_files,
            commands::notes::notes_save_image_bytes,
            commands::notes::notes_pick_images,
            commands::notes::notes_delete_image,
            commands::notes::notes_copy_image,
            commands::notes::notes_drop_paste_image,
            commands::notes::notes_save_audio_bytes,
            commands::notes::notes_delete_audio,
            commands::notes::notes_transcribe_audio,
            commands::notes::notes_polish_transcript,
            commands::notes::notes_folders_list,
            commands::notes::notes_folder_create,
            commands::notes::notes_folder_update,
            commands::notes::notes_folder_delete,
            commands::notes::notes_folder_reorder,
            commands::notes::notes_move_to_folder,
            commands::input_stats::input_stats_report,
            commands::input_stats::input_stats_today,
            commands::input_stats::input_stats_clear,
            commands::input_stats::input_stats_known_apps,
            commands::input_stats::input_stats_export,
            commands::input_stats::input_stats_hardware,
            commands::island::island_set_region,
            commands::island::island_toolbar_apps,
            commands::island::island_toolbar_activate,
            commands::island::island_windows_menu,
            commands::island::island_recent_activity,
            commands::island::island_media_get,
            commands::island::island_media_art,
            commands::island::island_media_control,
            commands::island::island_audio_levels_watch,
            commands::island::island_system_get,
            commands::island::island_system_watch,
            commands::island::island_volume_set,
            commands::island::island_set_focusable,
            commands::island::island_set_idle_memory,
            commands::island::island_enter_native_pill,
            commands::island::island_lyrics_get,
            commands::island::island_copy_files,
            commands::island::island_mic_mute_set,
            commands::island::island_keep_awake_set,
            commands::island::island_zip_files,
            commands::island::island_reveal_file,
            commands::island::island_pin_file,
            commands::island::island_ocr_file,
            commands::island::island_weather_get,
            commands::island::island_weather_search_city,
            commands::island::island_controls_get,
            commands::island::island_wifi_set,
            commands::island::island_wifi_list,
            commands::island::island_wifi_scan,
            commands::island::island_wifi_connect,
            commands::island::island_wifi_disconnect,
            commands::island::island_wifi_forget,
            commands::island::island_bluetooth_set,
            commands::island::island_bluetooth_list,
            commands::island::island_bluetooth_connect,
            commands::island::island_dnd_set,
            commands::island::island_brightness_set,
            commands::island::island_open_system_page,
            commands::island::island_mixer_list,
            commands::island::island_mixer_set,
            commands::island::island_mixer_reset,
            commands::island::island_mixer_watch,
            commands::screen_record::screen_record_day_overview,
            commands::screen_record::screen_record_week_overview,
            commands::screen_record::screen_record_month_overview,
            commands::screen_record::screen_record_sidebar_summary,
            commands::screen_record::screen_record_apps_summary,
            commands::screen_record::screen_record_app_detail,
            commands::screen_record::screen_record_search_frames,
            commands::screen_record::screen_record_replay_frames,
            commands::screen_record::screen_record_export_replay_gif,
            commands::screen_record::screen_record_delete_app_frames,
            commands::screen_record::screen_record_delete_frame,
            commands::screen_record::screen_record_live_tick,
            commands::screen_record::screen_record_set_paused,
            commands::screen_record::screen_record_set_privacy_blur,
            commands::screen_record::screen_record_open_window,
            commands::screen_record::screen_record_open_simple_window,
            commands::screen_record::screen_record_toggle_resume_window,
            commands::screen_record::screen_record_open_settings_window,
            commands::screen_record::screen_record_simple_day,
            commands::screen_record::screen_record_simple_threads,
            commands::screen_record::screen_record_simple_thread_detail,
            commands::screen_record::screen_record_simple_moment_detail,
            commands::screen_record::screen_record_simple_canvas,
            commands::screen_record::screen_record_simple_search,
            commands::screen_record::screen_record_simple_rename_thread,
            commands::screen_record::screen_record_simple_merge_thread,
            commands::screen_record::screen_record_simple_set_category,
            commands::screen_record::screen_record_simple_move_moment,
            commands::screen_record::screen_record_simple_not_this_thread,
            commands::screen_record::screen_record_simple_split_moment,
            commands::screen_record::screen_record_simple_delete_moment,
            commands::screen_record::screen_record_simple_open_place,
            commands::screen_record::screen_record_simple_resume_palette,
            commands::screen_record::screen_record_simple_resume_thread,
            commands::screen_record::screen_record_simple_polish_headline,
            commands::screen_record::screen_record_focus_last_flow,
            commands::screen_record::screen_record_add_manual_session,
            commands::screen_record::screen_record_projects_list,
            commands::screen_record::screen_record_project_upsert,
            commands::screen_record::screen_record_project_delete,
            commands::screen_record::screen_record_rules_list,
            commands::screen_record::screen_record_rule_create,
            commands::screen_record::screen_record_rule_toggle,
            commands::screen_record::screen_record_rule_delete,
            commands::screen_record::screen_record_app_update,
            commands::screen_record::screen_record_session_reclassify,
            commands::screen_record::screen_record_memory_read,
            commands::screen_record::screen_record_memory_write,
            commands::screen_record::screen_record_events_list,
            commands::screen_record::screen_record_standup_md,
            commands::screen_record::screen_record_ask_memory,
            commands::screen_record::screen_record_ask_memory_stream,
            commands::screen_record::screen_record_ask_memory_cancel,
            commands::screen_record::screen_record_island_state,
            commands::screen_record::screen_record_island_dashboard,
            commands::screen_record::screen_record_island_rest,
            commands::screen_record::screen_record_island_end_rest,
            commands::screen_record::screen_record_island_not_drift,
            commands::screen_record::screen_record_storage_overview,
            commands::screen_record::screen_record_maintenance_update,
            commands::screen_record::screen_record_maintenance_preview,
            commands::screen_record::screen_record_maintenance_run,
            commands::screen_record::screen_record_set_capture_dir,
            commands::screen_record::screen_record_open_frames_dir,
            commands::screen_record::screen_record_clear_cache,
            commands::screen_record::screen_record_recompress_legacy_preview,
            commands::screen_record::screen_record_recompress_legacy_status,
            commands::screen_record::screen_record_recompress_legacy_start,
            commands::screen_record::screen_record_recompress_legacy_cancel,
            commands::screen_record::screen_record_toggle_frame_star,
            commands::screen_record::screen_record_day_frames,
            commands::screen_record::screen_record_update_frame_note,
            commands::screen_record::screen_record_reveal_frame_in_folder,
            commands::screen_record::screen_record_dynamics_day,
            commands::screen_record::screen_record_dynamics_plan,
            commands::screen_record::screen_record_dynamics_run,
            commands::screen_record::screen_record_dynamics_cancel,
            commands::screen_record::screen_record_dynamics_delete,
            commands::screen_record::screen_record_dynamics_force_merge,
            commands::screen_record::screen_record_dynamics_frames,
            commands::screen_record::screen_record_dynamics_reset_malformed,
            commands::screen_record::screen_record_ai_health_snapshot,
            commands::screen_record::screen_record_probe_ai,
            commands::screen_record::screen_record_probe_provider,
            commands::screen_record::screen_record_ocr_queue_stats,
            commands::screen_record::screen_record_enqueue_day_ocr_upgrade,
            commands::screen_record::screen_record_reocr_frame,
            commands::screen_record::screen_record_local_ocr_status,
            commands::screen_record::screen_record_local_ocr_backfill_start,
            commands::screen_record::screen_record_local_ocr_backfill_cancel,
            commands::screen_record::screen_record_list_day_gaps,
            commands::screen_record::screen_record_parse_manual_backfill,
            commands::screen_record::screen_record_apply_manual_backfill,
            commands::screen_record::screen_record_update_manual_session,
            commands::screen_record::screen_record_delete_manual_sessions,
            commands::screen_record::screen_record_ai_conversations,
            commands::screen_record::screen_record_ai_create_conversation,
            commands::screen_record::screen_record_ai_rename_conversation,
            commands::screen_record::screen_record_ai_delete_conversation,
            commands::screen_record::screen_record_ai_messages,
            commands::screen_record::screen_record_ai_send,
            commands::screen_record::screen_record_ai_cancel,
            commands::screen_record::screen_record_reclassify_recent,
            commands::screen_record::screen_record_calendar_upsert,
            commands::screen_record::screen_record_calendar_delete,
            commands::screen_record::screen_record_copy_frame_image,
            commands::screen_record::screen_record_frame_to_note,
            commands::screen_record::screen_record_life_overview,
            commands::screen_record::screen_record_life_read,
            commands::screen_record::screen_record_life_write,
            commands::screen_record::screen_record_life_generate,
            commands::screen_record::screen_record_life_open_folder,
            commands::screen_record::screen_record_pulse_range,
            commands::screen_record::screen_record_pulse_config_get,
            commands::screen_record::screen_record_pulse_config_set,
            commands::screen_record::screen_record_pulse_retention_preview,
            commands::screen_record::screen_record_pulse_categories_get,
            commands::screen_record::screen_record_pulse_categories_save,
            commands::screen_record::screen_record_pulse_categories_reset,
            commands::screen_record::screen_record_pulse_categories_open_file,
            commands::screen_record::screen_record_dnd_status,
            commands::screen_record::screen_record_reminder_snooze,
            commands::screen_record::screen_record_reminder_history,
            commands::screen_record::screen_record_reminder_clear_history,
            commands::screen_record::screen_record_reminder_preview,
            commands::screen_record::screen_record_period_report,
            commands::screen_record::screen_record_weekly_prompt_status,
            commands::screen_record::screen_record_weekly_prompt_dismiss,
            commands::screen_record::screen_record_save_report_png,
            commands::screen_record::screen_record_copy_report_png,
            commands::plugins::plugins_list,
            commands::plugins::plugins_check_remote,
            commands::plugins::plugins_download_install,
            commands::plugins::plugins_pick_exe,
            commands::plugins::plugins_import_local,
            commands::plugins::plugins_link_local,
            commands::plugins::plugins_launch,
            commands::plugins::plugins_stop,
            commands::plugins::plugins_open_folder,
            commands::plugins::plugins_uninstall,
            commands::focus::focus_snapshot,
            commands::focus::focus_categories_list,
            commands::focus::focus_category_save,
            commands::focus::focus_category_delete,
            commands::focus::focus_category_rules_list,
            commands::focus::focus_category_rule_save,
            commands::focus::focus_category_rule_delete,
            commands::focus::focus_start,
            commands::focus::focus_pause,
            commands::focus::focus_resume,
            commands::focus::focus_extend,
            commands::focus::focus_finish,
            commands::focus::focus_undo_auto_pause,
            commands::focus::focus_reclassify_span,
            commands::focus::focus_mark_app_aligned,
            commands::focus::focus_session_review,
            commands::focus::focus_sessions_recent,
            commands::focus::focus_recent_presets,
            commands::focus::focus_toggle_widget_popout,
            commands::focus::focus_insights,
            commands::focus::tool_launch_action,
        ]);

    // 这是 windows_subsystem = "windows" 的 GUI 进程，没有控制台，panic 信息进虚空。
    // 初始化失败时至少往日志里留一笔，再以非零码退出。
    let app = match builder.build(tauri::generate_context!()) {
        Ok(app) => app,
        Err(err) => {
            tracing::error!("应用初始化失败：{err}");
            eprintln!("DATO OCR 初始化失败：{err}");
            std::process::exit(1);
        }
    };

    app.run(|app, event| match event {
        RunEvent::Ready => on_ready(app),
        // 所有窗口都关了也不退出：常驻托盘
        RunEvent::ExitRequested { api, code, .. } if code.is_none() => api.prevent_exit(),
        RunEvent::Exit => shutdown(app),
        // macOS：主窗口关到菜单栏之后，点程序坞图标把它叫回来
        event if platform::is_reopen_event(&event) => wm::show_main(app, None),
        _ => {}
    });
}

/// 调试版专用：`--eval=窗口标签:脚本文件`，在指定窗口的页面里执行一段脚本。
///
/// 自动化测试用：macOS 上没有「辅助功能」权限就模拟不了鼠标键盘，只能在页面里合成指针事件；
/// 量拖动帧率也靠它。正式版里没有这个入口。
fn debug_eval(app: &AppHandle, spec: &str) {
    let Some((label, path)) = spec.split_once(':') else {
        tracing::warn!(spec, "--eval 的写法是 窗口标签:脚本文件");
        return;
    };
    let result = std::fs::read_to_string(path)
        .map_err(|e| e.to_string())
        .and_then(|js| {
            app.get_webview_window(label)
                .ok_or_else(|| format!("没有窗口 {label}"))?
                .eval(js)
                .map_err(|e| e.to_string())
        });
    match result {
        Ok(()) => tracing::info!(label, path, "已执行调试脚本"),
        Err(err) => tracing::warn!(label, path, "执行调试脚本失败：{err}"),
    }
}

fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let handle = app.handle().clone();
    let _ = APP.set(handle.clone());

    let paths = AppPaths::resolve(&handle)?;
    // 先按系统语言定一次：第一次运行时设置的默认内容（AI 预设提示词）要按它生成
    i18n::set_language("system");
    let mut settings = Settings::load(&paths.settings_file());
    i18n::set_language(&settings.general.language);
    // 没改过的 AI 默认提示词跟着界面语言走（系统语言变了、或者上次是另一种语言）
    settings.ai.follow_language(i18n::english());
    let log_guard = logging::init(&paths.logs(), false);
    tracing::info!(version = %app.package_info().version, data = %paths.root().display(), "DATO OCR 启动");
    if let Some(old) = &paths.migrated_from {
        tracing::info!(from = %old.display(), "已把旧数据目录搬到新位置");
    }
    match &paths.relocated {
        Some(Ok(from)) => tracing::info!(from = %from.display(), to = %paths.root().display(), "按设置搬了数据位置"),
        Some(Err(err)) => tracing::error!("搬数据位置失败，继续用原来的：{err}"),
        None => {}
    }
    if let Err(err) = paths.reset_temp() {
        tracing::warn!("清空 temp 目录失败：{err}");
    }

    let db = match Db::open(&paths.db_file()) {
        Ok(db) => db,
        Err(err) if storage::is_corrupt_db_error(&err) => {
            // 仅确认库文件损坏时成套隔离主库 + WAL/SHM 后重建；锁定/空间不足/迁移异常绝不误换空库（P1-06）
            tracing::error!("检测到数据库损坏，成套隔离主库及 WAL/SHM 后重建：{err}");
            let tag = chrono::Local::now().format("%Y%m%d%H%M%S").to_string();
            storage::quarantine_corrupt_db_files(&paths.db_file(), &tag)?;
            Db::open(&paths.db_file())?
        }
        Err(err) => {
            tracing::error!("打开数据库失败（非损坏错误，拒绝重建以免覆盖历史数据）：{err}");
            return Err(err.into());
        }
    };

    // 新数据目录数据库已成功打开：如上一次迁移留下待清理旧目录，后台安全清理并清除标记
    if let Some(old_dir) = paths.pending_cleanup.clone() {
        if !paths::same_path(&old_dir, paths.root()) {
            let paths_bg = paths.clone();
            std::thread::Builder::new()
                .name("data-migrate-cleanup".into())
                .spawn(move || {
                    tracing::info!(
                        old = %old_dir.display(),
                        current = %paths_bg.root().display(),
                        "新数据目录数据库就绪，后台清理旧数据目录"
                    );
                    if paths::remove_old_data_dir(&old_dir, &paths_bg.default_root) {
                        paths::clear_pending_cleanup(&paths_bg, &old_dir);
                        tracing::info!(old = %old_dir.display(), "旧数据目录清理完成");
                    } else {
                        tracing::warn!(
                            old = %old_dir.display(),
                            "旧数据目录未能完全清理，保留待清理标记待下次启动重试"
                        );
                    }
                })
                .ok();
        } else {
            paths::clear_pending_cleanup(&paths, &old_dir);
        }
    }

    // 绿色版 WebView2 已迁移至 <portable_dir>/webview，启动后静默清理旧版遗留的 data/webview
    if paths::portable_dir().is_some() {
        let legacy_wv = paths.default_root.join("webview");
        if legacy_wv.symlink_metadata().is_ok_and(|m| m.is_dir()) {
            std::thread::Builder::new()
                .name("portable-webview-cleanup".into())
                .spawn(move || {
                    let _ = std::fs::remove_dir_all(&legacy_wv);
                })
                .ok();
        }
    }

    // 授权 asset: 协议访问当前数据目录、当前自定义抓帧目录以及历史未迁移自定义目录（P2-02）
    let _ = app.asset_protocol_scope().allow_directory(paths.root(), true);
    let custom_sr_dir = settings.screen_record.capture_dir.trim();
    if !custom_sr_dir.is_empty() {
        let p = std::path::PathBuf::from(custom_sr_dir);
        let _ = std::fs::create_dir_all(&p);
        let _ = app.asset_protocol_scope().allow_directory(&p, true);
    }
    if let Ok(extra_dirs) = db.with(screen_record::storage_stats::list_historical_frame_dirs) {
        for dir in extra_dirs {
            if dir.is_dir() {
                let _ = app.asset_protocol_scope().allow_directory(&dir, true);
            }
        }
    }

    app.manage(AppState::new(paths, settings, db, log_guard));
    tray::build(&handle)?;
    Ok(())
}

const SUBSYSTEMS: &[subsystem::SubsystemSpec] = &[
    subsystem::SubsystemSpec {
        name: "capture_overlay_prewarm",
        phase: subsystem::SubsystemPhase::CoreUi,
        start: capture::overlay::prewarm,
        stop: None,
    },
    subsystem::SubsystemSpec {
        name: "clipboard_panel_prewarm",
        phase: subsystem::SubsystemPhase::CoreUi,
        start: clipboard::panel::prewarm_if_configured,
        stop: None,
    },
    subsystem::SubsystemSpec {
        name: "window_lifecycle",
        phase: subsystem::SubsystemPhase::CoreUi,
        start: lifecycle::start,
        stop: None,
    },
    subsystem::SubsystemSpec {
        name: "selection_translate",
        phase: subsystem::SubsystemPhase::Feature,
        start: translate::selection::reconfigure,
        stop: None,
    },
    subsystem::SubsystemSpec {
        name: "notes",
        phase: subsystem::SubsystemPhase::Feature,
        start: |app| {
            notes::reconfigure(app);
            notes::desktop::restore(app);
            notes::triggers::start(app);
        },
        stop: None,
    },
    subsystem::SubsystemSpec {
        name: "island",
        phase: subsystem::SubsystemPhase::Feature,
        start: island::reconfigure,
        stop: Some(|_| {
            island::mixer::pause_watch();
            island::osd_suppress::stop();
        }),
    },
    subsystem::SubsystemSpec {
        name: "input_stats",
        phase: subsystem::SubsystemPhase::Feature,
        start: input_stats::start,
        stop: Some(input_stats::shutdown),
    },
    subsystem::SubsystemSpec {
        name: "screen_record",
        phase: subsystem::SubsystemPhase::Feature,
        start: screen_record::start,
        stop: Some(|_| screen_record::shutdown()),
    },
    subsystem::SubsystemSpec {
        name: "clipboard",
        phase: subsystem::SubsystemPhase::Feature,
        start: clipboard::start,
        stop: None,
    },
    subsystem::SubsystemSpec {
        name: "sync",
        phase: subsystem::SubsystemPhase::Feature,
        start: sync::start,
        stop: Some(sync::shutdown),
    },
    subsystem::SubsystemSpec {
        name: "otp",
        phase: subsystem::SubsystemPhase::Feature,
        start: otp::start,
        stop: None,
    },
    subsystem::SubsystemSpec {
        name: "mcp",
        phase: subsystem::SubsystemPhase::Feature,
        start: |app| {
            let ui = app.clone();
            std::thread::spawn(move || mcp::reconfigure(&ui));
        },
        stop: Some(mcp::shutdown),
    },
    subsystem::SubsystemSpec {
        name: "plugins",
        phase: subsystem::SubsystemPhase::Feature,
        start: plugins::start,
        stop: Some(plugins::shutdown),
    },
    subsystem::SubsystemSpec {
        name: "focus",
        phase: subsystem::SubsystemPhase::Background,
        start: focus::init,
        stop: Some(focus::shutdown),
    },
    subsystem::SubsystemSpec {
        name: "library_ocr_idle_watcher",
        phase: subsystem::SubsystemPhase::Background,
        start: library_ocr::spawn_idle_watcher,
        stop: Some(library_ocr::shutdown),
    },
    subsystem::SubsystemSpec {
        name: "update",
        phase: subsystem::SubsystemPhase::Background,
        start: update::start,
        stop: None,
    },
    subsystem::SubsystemSpec {
        name: "watchdog_and_web",
        phase: subsystem::SubsystemPhase::Background,
        start: |app| {
            platform::watch_system_events(on_system_event);
            watchdog::start(app, state(app).paths.logs());
            web_watch::start(app);
            webview_env::init(app);
            #[cfg(debug_assertions)]
            watchdog::run_demo(app);
        },
        stop: None,
    },
    subsystem::SubsystemSpec {
        name: "capture_warmup_and_maintenance",
        phase: subsystem::SubsystemPhase::Background,
        start: |app| {
            std::thread::spawn(platform::warm_up_capture);
            maintenance::spawn(app);
            cleanup::spawn_schedule(app);
            let ui = app.clone();
            std::thread::spawn(move || after_rename(&ui));
        },
        stop: None,
    },
];

fn on_ready(app: &AppHandle) {
    let statuses = hotkeys::register_all(app);
    if statuses.iter().any(|s| !s.ok) {
        // 刚退出的旧实例可能还没释放热键（开发时重启、自动更新后重启都会遇到），过一会儿再试一次
        let retry = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(3));
            let ui = retry.clone();
            let _ = retry.run_on_main_thread(move || {
                hotkeys::register_all(&ui);
            });
        });
    }
    // 预建按下快捷键 / 选中文字就要立刻出来的窗口，并按注册表有序拉起各后台子系统
    state(app).subsystems.start_all(app, SUBSYSTEMS);

    platform::apply_theme(app, &state(app).settings.read().appearance.theme);
    // 开机自启时安静地待在托盘里（主窗口不建，用到才建）；手动启动时显示主窗口
    let silent = std::env::args().any(|a| a == "--autostart" || a == "--hidden");
    if silent {
        platform::after_silent_start();
    } else {
        wm::show_main(app, None);
    }
}

/// 品牌从 DATO COR 改名为 DATO OCR 之后要补的事（每次启动都检查，做过了就什么都不动）：
/// - 用默认保存位置的：图片\DATO COR 改名成 图片\DATO OCR
/// - 开机自启项按产品名登记，旧名字那一项删掉；设置里开着自启的，用新名字重新登记
fn after_rename(app: &AppHandle) {
    use tauri_plugin_autostart::ManagerExt;
    // 测试实例（数据放在别处）不碰用户真正的图片文件夹和开机自启项
    if std::env::var_os("CHENOCR_TEST_DATA_DIR").is_some() {
        return;
    }
    let settings = state(app).settings();
    capture::migrate_save_directory(&settings.capture);
    if platform::remove_autostart_entry("DATO COR") && settings.general.auto_start {
        if let Err(err) = app.autolaunch().enable() {
            tracing::warn!("改名后重新登记开机自启失败：{err}");
        }
    }
}

/// 系统事件回调（在系统事件线程上，必须立刻返回）。
fn on_system_event(event: SystemEvent) {
    static WARMING: AtomicBool = AtomicBool::new(false);
    let Some(app) = APP.get() else { return };
    match event {
        SystemEvent::DisplayChanged | SystemEvent::Resumed => {
            // 插拔屏 / 改分辨率 / 睡眠唤醒后 GPU 侧的抓屏热身状态可能已经没了，
            // 首次 F1 会悄悄慢回 137ms。重新热一次；多个连续事件只热一次。
            if WARMING
                .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
            {
                std::thread::spawn(|| {
                    std::thread::sleep(std::time::Duration::from_millis(800));
                    platform::warm_up_capture();
                    WARMING.store(false, Ordering::SeqCst);
                });
            }
            if event == SystemEvent::Resumed {
                tracing::info!("系统从睡眠中唤醒");
                // 睡了一觉，邮箱那条连接多半已经断了：关掉让它马上重连，别等到超时
                otp::mail::kick();
                // 清理休眠前遗留的键盘按住态，避免唤醒后出现假修饰键组合
                input_stats::on_system_resume();
                screen_record::on_system_resume();
                focus::on_system_resume(app);
            }
            if event == SystemEvent::DisplayChanged {
                schedule_overlay_prewarm(app);
                notes::reposition_deck(app);
                island::reposition(app);
                focus::widget::reposition();
            }
        }
        SystemEvent::Suspending => {
            focus::on_system_suspend_or_lock(app, "system_sleep");
        }
        SystemEvent::SessionLocked => {
            focus::on_system_suspend_or_lock(app, "system_lock");
        }
        SystemEvent::SessionUnlocked => {
            focus::widget::reassert_topmost_if_needed();
        }
        SystemEvent::ThemeChanged => {
            let ui = app.clone();
            let _ = app.run_on_main_thread(move || wm::refresh_visuals(&ui));
        }
    }
}

/// 某个窗口的网页进程没了（系统回收内存、网页进程崩溃）。在主线程上、WebKit 的回调里被调用。
#[cfg(target_os = "macos")]
fn on_web_content_terminated(webview: &tauri::Webview) {
    let label = webview.label().to_string();
    tracing::warn!(%label, "窗口的网页进程被系统结束了，重新加载页面");
    // 页面重新加载完会再报到；这之前发给它的事件它收不到，按需建的窗口要重新等
    lifecycle::forget(&label);
    // 别在 WebKit 的回调里同步重载（Tauri 默认的处理也是先试着借窗口表、借不到就放弃），稍后走事件循环
    let webview = webview.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(50));
        if let Err(err) = webview.reload() {
            tracing::error!(%label, "重新加载页面失败：{err}");
        }
    });
}

/// 屏幕参数一变就重建遮罩太勤了：菜单栏 / 程序坞出现消失、切全屏空间时，系统一秒连发几十次。
/// 停下 400ms 后才重建一次，而且只在显示器的数量、位置、大小、缩放真的变了时才做。
fn schedule_overlay_prewarm(app: &AppHandle) {
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    static LAST: parking_lot::Mutex<Option<String>> = parking_lot::Mutex::new(None);
    let id = SEQ.fetch_add(1, Ordering::SeqCst) + 1;
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(400));
        if SEQ.load(Ordering::SeqCst) != id {
            return;
        }
        let layout = platform::list_monitors()
            .map(|ms| {
                ms.iter()
                    .map(|m| format!("{}:{:?}:{}", m.id, m.bounds, m.scale_factor))
                    .collect::<Vec<_>>()
                    .join("|")
            })
            .unwrap_or_default();
        {
            let mut last = LAST.lock();
            if last.as_deref() == Some(layout.as_str()) {
                return;
            }
            *last = Some(layout);
        }
        let ui = app.clone();
        let _ = app.run_on_main_thread(move || capture::overlay::prewarm(&ui));
    });
}

fn on_window_event(window: &tauri::Window, event: &WindowEvent) {
    let label = window.label();
    if let WindowEvent::CloseRequested { api, .. } = event {
        match label {
            wm::MAIN => {
                let app = window.app_handle();
                if state(app).settings.read().general.close_to_tray {
                    api.prevent_close();
                    let _ = window.hide();
                    lifecycle::wake_sweep();
                } else {
                    quit(app);
                }
            }
            // 识字窗口、AI 窗口、所有笔记窗口、屏幕时间工作台与设置窗口复用，关闭 = 隐藏
            ocr::WINDOW
            | ai::WINDOW
            | notes::MANAGER_WINDOW
            | screen_record::WINDOW => {
                api.prevent_close();
                let _ = window.hide();
                lifecycle::wake_sweep();
            }
            editor::WINDOW => {
                api.prevent_close();
                editor::close(window.app_handle());
                lifecycle::wake_sweep();
            }
            _ => {}
        }
    }
    if let WindowEvent::Destroyed = event {
        lifecycle::forget(label);
        wm::cleanup_window(label);
        platform::cleanup_window_effects(window);
        if label == ai::WINDOW {
            ai::clear_stored_images(window.app_handle());
        }
        if label.starts_with(pin::LABEL_PREFIX) {
            pin::close(window.app_handle(), label);
        }
        if label.starts_with(notes::EDITOR_PREFIX) {
            notes::on_editor_destroyed(window.app_handle(), label);
        }
    }
}

pub(crate) fn quit(app: &AppHandle) {
    shutdown(app);
    app.exit(0);
}

/// 重启或退出前的统一静默收尾：停后台子系统、关 OCR 子进程、删 `mcp.json`、落盘当前 `settings.json`。
/// `subsystems.stop_all` 与 `ocr.shutdown` 均幂等；不设永久门闩，确保后续 `shutdown()` 仍可安全刷盘。
pub(crate) fn prepare_restart(app: &AppHandle) {
    if let Some(st) = app.try_state::<AppState>() {
        st.subsystems.stop_all(app);
        // 退出/重启前必须杀掉识字子进程，防止残留
        st.ocr.shutdown();
        // 删掉 mcp.json：命令行桥接就知道 DATO OCR 没在运行，不会去连一个没人听的端口
        let _ = std::fs::remove_file(st.paths.mcp_file());
        if st.paths.root().is_dir() {
            let snapshot = st.settings();
            if let Err(err) = snapshot.save(&st.paths.settings_file()) {
                tracing::warn!("退出/重启前刷写 settings.json 失败：{err}");
            }
        }
    }
}

fn shutdown(app: &AppHandle) {
    static DONE: AtomicBool = AtomicBool::new(false);
    if DONE.swap(true, Ordering::SeqCst) {
        return;
    }
    prepare_restart(app);
    tracing::info!("DATO OCR 退出");
}
