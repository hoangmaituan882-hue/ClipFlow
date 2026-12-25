//! 9 大功能模块诚实内存归因（零虚假分摊、零跨进程重复计数、绝不读取窗口标题）。

use std::collections::{HashMap, HashSet};

use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::ocr::latex::LatexDiag;
use crate::platform::{self, MonitorInfo};
use crate::{ai, capture, island, notes, ocr, pin, storage};

use super::{
    is_window_reclaim_eligible, read_busy_flags, OcrEngineBreakdown, ProcessBreakdown,
    WebviewSharedBreakdown, WindowMemoryBreakdown,
};

pub(super) const MODULE_ORDER: [&str; 9] = [
    "screen_time",
    "capture_ocr",
    "notes",
    "island",
    "clipboard",
    "translate",
    "tools",
    "telemetry_sync",
    "core",
];

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleMemoryBreakdown {
    pub id: String,
    pub enabled: bool,
    pub state: String,
    pub memory_bytes: Option<u64>,
    pub native_buffer_bytes: u64,
    pub shared_with_modules: Vec<String>,
    pub can_toggle: bool,
    pub can_release: bool,
    pub release_left_secs: Option<u64>,
    pub tools: Vec<ModuleToolItem>,
    pub windows: Vec<ModuleWindowItem>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleToolItem {
    pub id: String,
    pub kind: String,
    pub status: String,
    pub memory_bytes: Option<u64>,
    pub idle_secs: Option<u64>,
    pub auto_release_secs: Option<u64>,
    pub action: Option<String>,
    pub enabled: Option<bool>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleWindowItem {
    pub id: String,
    pub kind: String,
    pub display_kind: String,
    pub index: Option<u32>,
    pub meta_text: Option<String>,
    pub visible: bool,
    pub monitor_name: Option<String>,
    pub state: String,
    pub release_left_secs: Option<u64>,
    pub memory_bytes: Option<u64>,
    pub shared_renderer: bool,
    pub locate_mode: String,
    pub can_close: bool,
    pub can_release: bool,
}

#[derive(Clone, Debug)]
pub(super) struct CaptureChildProc {
    pub pid: u32,
    pub display_bytes: Option<u64>,
}

#[derive(Clone, Debug, Default)]
pub(super) struct ModulesContext {
    pub screen_record_enabled: bool,
    pub notes_enabled: bool,
    pub notes_folder_sync_active: bool,
    pub island_enabled: bool,
    pub island_toolbar_enabled: bool,
    pub island_osd_suppress: bool,
    pub clipboard_enabled: bool,
    pub clipboard_otp_enabled: bool,
    pub translate_selection_enabled: bool,
    pub input_stats_enabled: bool,
    pub lan_sync_enabled: bool,
    pub webdav_sync_enabled: bool,
    pub uses_native_island_pill: bool,
    pub uses_native_deck_pill: bool,
    pub island_native_pill_active: bool,
    pub notes_native_pill_active: bool,
    pub focus_widget_active: bool,
    pub capture_busy: bool,
    pub clipboard_busy: bool,
    pub popmenu_busy: bool,
    pub primary_capture_label: Option<String>,
    pub primary_capture_reclaimable: bool,
    pub sqlite_memory_bytes: u64,
    pub latex_diag: LatexDiag,
    pub ocr_cached_jobs_bytes: u64,
    pub capture_session_bytes: u64,
    pub backdrop_bytes: u64,
    pub native_capture_bytes: u64,
    pub native_deck_pill_bytes: u64,
    pub native_island_pill_bytes: u64,
    pub island_cache_bytes: u64,
    pub native_ghost_bytes: u64,
    pub native_selbtn_bytes: u64,
    pub ai_stored_images_bytes: u64,
    pub native_focus_widget_bytes: u64,
    pub native_toast_bytes: u64,
    pub window_monitors: HashMap<String, String>,
    pub capture_monitor_meta: HashMap<String, String>,
    pub pin_dims: HashMap<String, (u32, u32)>,
}

pub(super) fn collect_context(app: &AppHandle, monitors: &[MonitorInfo]) -> ModulesContext {
    let busy = read_busy_flags(app, monitors);
    let (
        screen_record_enabled,
        notes_enabled,
        notes_folder_sync_active,
        island_enabled,
        island_toolbar_enabled,
        island_osd_suppress,
        clipboard_enabled,
        clipboard_otp_enabled,
        translate_selection_enabled,
        input_stats_enabled,
        lan_sync_enabled,
        webdav_sync_enabled,
    ) = crate::state::state(app).with_settings(|s| {
        (
            s.screen_record.enabled,
            s.notes.enabled,
            !s.notes.notes_folder.trim().is_empty(),
            s.island.enabled,
            s.island.toolbar_enabled,
            s.island.hide_system_volume_osd,
            s.clipboard.enabled,
            s.clipboard.otp_expire_secs > 0 || s.clipboard.mail_codes.enabled || s.clipboard.sms_codes,
            s.translate.selection.show_button || s.translate.selection.modifier != "none",
            s.input_stats.enabled,
            s.sync.lan_enabled,
            s.sync.webdav_enabled,
        )
    });

    let mon_label = |idx: usize, m: &MonitorInfo| {
        if !m.name.trim().is_empty() { m.name.clone() } else { format!("Display {}", idx + 1) }
    };
    let mut capture_monitor_meta = HashMap::new();
    let mut monitor_by_capture_label: HashMap<String, String> = HashMap::new();
    for (idx, m) in monitors.iter().enumerate() {
        let cap_label = capture::overlay::label_for(m.id);
        monitor_by_capture_label.insert(cap_label.clone(), mon_label(idx, m));
        let meta = if m.is_primary { "primary".to_string() } else { format!("{}", idx + 1) };
        capture_monitor_meta.insert(cap_label, meta);
    }

    let mut window_monitors = HashMap::new();
    let mut pin_dims = HashMap::new();
    for (label, win) in app.webview_windows() {
        if let Some(mname) = monitor_by_capture_label.get(&label) {
            window_monitors.insert(label.clone(), mname.clone());
        } else if let (Ok(pos), Ok(sz)) = (win.outer_position(), win.outer_size()) {
            let (cx, cy) = (pos.x + (sz.width as i32) / 2, pos.y + (sz.height as i32) / 2);
            if let Some((idx, m)) = monitors.iter().enumerate().find(|(_, m)| m.bounds.contains_point(cx, cy)) {
                window_monitors.insert(label.clone(), mon_label(idx, m));
            }
        }
        if label.starts_with(pin::LABEL_PREFIX) && !label.starts_with(pin::COLOR_PREFIX) {
            if let Some(dims) = pin::pin_dimensions(app, &label) {
                pin_dims.insert(label, dims);
            }
        }
    }
    if let Some((wx, wy, ww, wh)) = platform::native_focus_widget_rect() {
        let (cx, cy) = (wx + ww / 2, wy + wh / 2);
        if let Some((idx, m)) = monitors.iter().enumerate().find(|(_, m)| m.bounds.contains_point(cx, cy)) {
            window_monitors.insert("native:focus-widget".into(), mon_label(idx, m));
        }
    }

    ModulesContext {
        screen_record_enabled,
        notes_enabled,
        notes_folder_sync_active,
        island_enabled,
        island_toolbar_enabled,
        island_osd_suppress,
        clipboard_enabled,
        clipboard_otp_enabled,
        translate_selection_enabled,
        input_stats_enabled,
        lan_sync_enabled,
        webdav_sync_enabled,
        uses_native_island_pill: platform::uses_native_island_pill(),
        uses_native_deck_pill: platform::uses_native_deck_pill(),
        island_native_pill_active: island::is_native_pill_active(),
        notes_native_pill_active: notes::is_native_pill_active(),
        focus_widget_active: crate::focus::widget::is_visible(),
        capture_busy: busy.capture_busy,
        clipboard_busy: busy.clipboard_busy,
        popmenu_busy: busy.popmenu_busy,
        primary_capture_label: busy.primary_capture_label,
        primary_capture_reclaimable: busy.primary_capture_reclaimable,
        sqlite_memory_bytes: storage::sqlite_memory_bytes(),
        latex_diag: ocr::latex_diagnostics(),
        ocr_cached_jobs_bytes: ocr::cached_jobs_memory_bytes(app),
        capture_session_bytes: capture::session_memory_bytes(app),
        backdrop_bytes: platform::backdrop::memory_bytes(),
        native_capture_bytes: platform::native_capture::memory_bytes(),
        native_deck_pill_bytes: platform::native_deck_pill_memory_bytes(),
        native_island_pill_bytes: platform::native_island_pill_memory_bytes(),
        island_cache_bytes: island::cache_memory_bytes(),
        native_ghost_bytes: platform::native_ghost_memory_bytes(),
        native_selbtn_bytes: platform::native_selbtn_memory_bytes(),
        ai_stored_images_bytes: ai::stored_images_memory_bytes(app),
        native_focus_widget_bytes: platform::native_focus_widget_memory_bytes(),
        native_toast_bytes: platform::native_toast_memory_bytes(),
        window_monitors,
        capture_monitor_meta,
        pin_dims,
    }
}

pub(super) fn window_module_id(label: &str) -> &'static str {
    if label == crate::screen_record::window::WINDOW
        || label == crate::screen_record::window::SIMPLE_WINDOW
        || label == crate::screen_record::window::RESUME_WINDOW
    {
        "screen_time"
    } else if label.starts_with(capture::overlay::LABEL_PREFIX)
        || label == ocr::WINDOW
        || label == crate::editor::WINDOW
        || label == crate::record_edit::WINDOW
    {
        "capture_ocr"
    } else if label == notes::DECK_WINDOW
        || label == notes::MANAGER_WINDOW
        || label.starts_with(notes::EDITOR_PREFIX)
        || label.starts_with("note-")
    {
        "notes"
    } else if label == island::WINDOW {
        "island"
    } else if label == crate::clipboard::panel::LABEL
        || label == "clipboard-panel"
        || label == crate::clipboard::peek::LABEL
        || label == crate::clipboard::preview::LABEL
        || label == crate::clipboard::ghost::LABEL
        || label.starts_with("peek-")
        || label.starts_with("ghost-")
    {
        "clipboard"
    } else if label == crate::translate::selection::WINDOW
        || label == crate::translate::spotlight::WINDOW
        || label == crate::translate::selection::BUTTON_WINDOW
        || label.starts_with("translate-")
    {
        "translate"
    } else if label == ai::WINDOW
        || label.starts_with(pin::COLOR_PREFIX)
        || label.starts_with(pin::LABEL_PREFIX)
        || label == crate::popmenu::WINDOW
    {
        "tools"
    } else {
        "core"
    }
}

pub(super) fn is_visible_closable_window(label: &str) -> bool {
    label.starts_with(pin::COLOR_PREFIX)
        || label.starts_with(pin::LABEL_PREFIX)
        || label.starts_with(notes::EDITOR_PREFIX)
        || matches!(
            label,
            crate::screen_record::window::WINDOW
                | crate::screen_record::window::SIMPLE_WINDOW
                | crate::screen_record::window::RESUME_WINDOW
                | crate::notes::MANAGER_WINDOW
                | crate::ocr::WINDOW
                | crate::ai::WINDOW
                | crate::editor::WINDOW
                | crate::record_edit::WINDOW
                | crate::clipboard::preview::LABEL
                | crate::translate::selection::WINDOW
                | crate::translate::spotlight::WINDOW
        )
}

fn display_kind_for(label: &str) -> &'static str {
    if label == crate::wm::MAIN {
        "main"
    } else if label == crate::screen_record::window::WINDOW {
        "screenTime"
    } else if label == crate::screen_record::window::SIMPLE_WINDOW {
        "screenTimeSimple"
    } else if label == crate::screen_record::window::RESUME_WINDOW {
        "screenTimeResume"
    } else if label == island::WINDOW {
        "island"
    } else if label == notes::DECK_WINDOW {
        "notesDeck"
    } else if label == notes::MANAGER_WINDOW {
        "notesManager"
    } else if label.starts_with(notes::EDITOR_PREFIX) || label.starts_with("note-") {
        "noteCard"
    } else if label == crate::clipboard::panel::LABEL || label == "clipboard-panel" {
        "clipboard"
    } else if label == crate::clipboard::peek::LABEL || label.starts_with("peek-") {
        "clipPeek"
    } else if label == crate::clipboard::preview::LABEL {
        "preview"
    } else if label.starts_with(capture::overlay::LABEL_PREFIX) {
        "captureOverlay"
    } else if label == ocr::WINDOW {
        "ocr"
    } else if label == crate::editor::WINDOW {
        "editor"
    } else if label == crate::record_edit::WINDOW {
        "recedit"
    } else if label == crate::translate::selection::WINDOW || label.starts_with("translate-") {
        "translate"
    } else if label == crate::translate::spotlight::WINDOW {
        "spotlight"
    } else if label == ai::WINDOW {
        "ai"
    } else if label.starts_with(pin::COLOR_PREFIX) {
        "pinColor"
    } else if label.starts_with(pin::LABEL_PREFIX) {
        "pinImage"
    } else if label == crate::popmenu::WINDOW {
        "popmenu"
    } else if label == crate::wm::TOAST {
        "toast"
    } else {
        "other"
    }
}

fn locate_mode_for(label: &str, visible: bool) -> &'static str {
    if label == crate::wm::MAIN
        || label.starts_with(capture::overlay::LABEL_PREFIX)
        || label == crate::popmenu::WINDOW
        || label == crate::wm::TOAST
        || label == crate::clipboard::ghost::LABEL
        || label == crate::translate::selection::BUTTON_WINDOW
    {
        return "none";
    }
    if label == crate::clipboard::panel::LABEL
        || label == "clipboard-panel"
        || label == crate::translate::spotlight::WINDOW
    {
        return if visible { "focus" } else { "open" };
    }
    if label == crate::clipboard::peek::LABEL && !visible {
        return "none";
    }
    if visible { "focus" } else { "none" }
}

fn parse_pin_color_hex(label: &str) -> Option<String> {
    let rest = label.strip_prefix(pin::COLOR_PREFIX)?;
    let hex = rest.get(..6)?;
    if hex.chars().all(|c| c.is_ascii_hexdigit()) {
        Some(format!("#{}", hex.to_ascii_uppercase()))
    } else {
        None
    }
}

fn module_rank(id: &str) -> usize {
    MODULE_ORDER
        .iter()
        .position(|&m| m == id)
        .unwrap_or(MODULE_ORDER.len())
}

pub(super) fn build_modules(
    main_process: &ProcessBreakdown,
    ocr_engines: &[OcrEngineBreakdown],
    webview_shared: &[WebviewSharedBreakdown],
    windows: &[WindowMemoryBreakdown],
    capture_children: &[CaptureChildProc],
    ctx: &ModulesContext,
) -> (Option<u64>, Vec<ModuleMemoryBreakdown>) {
    // 1. 解析每个 Renderer PID 的唯一归属模块与跨模块共享关系
    let mut pid_windows: HashMap<u32, Vec<&WindowMemoryBreakdown>> = HashMap::new();
    for w in windows {
        if let Some(pid) = w.renderer_pid {
            pid_windows.entry(pid).or_default().push(w);
        }
    }

    let mut pid_primary_module: HashMap<u32, &'static str> = HashMap::new();
    let mut pid_primary_window: HashMap<u32, String> = HashMap::new();
    let mut module_shared_with: HashMap<&'static str, HashSet<&'static str>> = HashMap::new();

    for (&pid, group) in &pid_windows {
        let mut mod_set: Vec<&'static str> = group
            .iter()
            .map(|w| window_module_id(&w.label))
            .collect();
        mod_set.sort_by_key(|m| module_rank(m));
        mod_set.dedup();

        let owner_mod = if mod_set.contains(&"core") {
            "core"
        } else if let Some(vis_w) = group.iter().find(|w| w.visible) {
            window_module_id(&vis_w.label)
        } else {
            mod_set.first().copied().unwrap_or("core")
        };
        pid_primary_module.insert(pid, owner_mod);

        let mut owner_candidates: Vec<&WindowMemoryBreakdown> = group
            .iter()
            .copied()
            .filter(|w| window_module_id(&w.label) == owner_mod)
            .collect();
        owner_candidates.sort_by(|a, b| {
            (b.label == crate::wm::MAIN)
                .cmp(&(a.label == crate::wm::MAIN))
                .then_with(|| b.visible.cmp(&a.visible))
                .then_with(|| a.label.cmp(&b.label))
        });
        if let Some(first) = owner_candidates.first() {
            pid_primary_window.insert(pid, first.label.clone());
        }

        if mod_set.len() > 1 {
            for &m in &mod_set {
                let entry = module_shared_with.entry(m).or_default();
                for &other in &mod_set {
                    if other != m {
                        entry.insert(other);
                    }
                }
            }
        }
    }

    // 2. 为同类动态窗分配稳定 1-based 序号（noteCard / pinImage）
    let mut note_labels: Vec<&str> = windows
        .iter()
        .map(|w| w.label.as_str())
        .filter(|l| l.starts_with(notes::EDITOR_PREFIX) || l.starts_with("note-"))
        .collect();
    note_labels.sort_unstable();
    let note_index: HashMap<&str, u32> = note_labels
        .into_iter()
        .enumerate()
        .map(|(i, l)| (l, (i + 1) as u32))
        .collect();

    let mut pin_labels: Vec<&str> = windows
        .iter()
        .map(|w| w.label.as_str())
        .filter(|l| l.starts_with(pin::LABEL_PREFIX) && !l.starts_with(pin::COLOR_PREFIX))
        .collect();
    pin_labels.sort_unstable();
    let pin_index: HashMap<&str, u32> = pin_labels
        .into_iter()
        .enumerate()
        .map(|(i, l)| (l, (i + 1) as u32))
        .collect();

    // 3. 按模块分组窗口并归集每模块独占/主归属渲染器 PID 字节
    let mut mod_windows: HashMap<&'static str, Vec<ModuleWindowItem>> = HashMap::new();
    let mut mod_pid_bytes: HashMap<&'static str, u64> = HashMap::new();
    let mut mod_has_unknown_pid: HashMap<&'static str, bool> = HashMap::new();
    let mut mod_has_unowned_webview: HashMap<&'static str, bool> = HashMap::new();
    let mut counted_mod_pids: HashSet<u32> = HashSet::new();

    for w in windows {
        let mid = window_module_id(&w.label);
        let dkind = display_kind_for(&w.label);
        let is_primary_win = w
            .renderer_pid
            .and_then(|pid| pid_primary_window.get(&pid))
            .is_some_and(|primary| primary == &w.label);
        let win_mem = if is_primary_win { w.working_set_bytes } else { None };

        if let Some(pid) = w.renderer_pid {
            if pid_primary_module.get(&pid).copied() == Some(mid) {
                if counted_mod_pids.insert(pid) {
                    match w.working_set_bytes {
                        Some(b) => {
                            let e = mod_pid_bytes.entry(mid).or_insert(0);
                            *e = e.saturating_add(b);
                        }
                        None => {
                            mod_has_unknown_pid.insert(mid, true);
                        }
                    }
                }
            } else {
                mod_has_unowned_webview.insert(mid, true);
            }
        } else {
            mod_has_unowned_webview.insert(mid, true);
        }

        let state = if w.label == crate::wm::MAIN {
            "self"
        } else if w.visible {
            "visible"
        } else if w.release_left_secs.is_some() {
            "countdown"
        } else if w.low_memory {
            "suspended"
        } else {
            "prewarm"
        };

        let meta_text = match dkind {
            "captureOverlay" => ctx
                .capture_monitor_meta
                .get(&w.label)
                .cloned()
                .or_else(|| {
                    (ctx.primary_capture_label.as_deref() == Some(w.label.as_str()))
                        .then(|| "primary".to_string())
                }),
            "pinImage" => ctx
                .pin_dims
                .get(&w.label)
                .map(|(pw, ph)| format!("{pw}×{ph}")),
            "pinColor" => parse_pin_color_hex(&w.label),
            _ => None,
        };

        let index = match dkind {
            "noteCard" => note_index.get(w.label.as_str()).copied(),
            "pinImage" => pin_index.get(w.label.as_str()).copied(),
            _ => None,
        };

        let can_release = is_window_reclaim_eligible(
            &w.label,
            w.visible,
            ctx.capture_busy,
            ctx.primary_capture_label.as_deref(),
            ctx.primary_capture_reclaimable,
            ctx.clipboard_busy,
            ctx.popmenu_busy,
        );
        let can_close = w.visible && is_visible_closable_window(&w.label);

        mod_windows.entry(mid).or_default().push(ModuleWindowItem {
            id: w.label.clone(),
            kind: "webview".into(),
            display_kind: dkind.into(),
            index,
            meta_text,
            visible: w.visible,
            monitor_name: ctx.window_monitors.get(&w.label).cloned(),
            state: state.into(),
            release_left_secs: w.release_left_secs,
            memory_bytes: win_mem,
            shared_renderer: w.shared_renderer,
            locate_mode: locate_mode_for(&w.label, w.visible).into(),
            can_close,
            can_release,
        });
    }

    // 4. 注入原生分层合成窗口（便签药丸 / 灵动岛药丸 / 专注悬浮小组件）
    let make_native_win = |id: &str, display_kind: &str, bytes: u64, can_close: bool| {
        ModuleWindowItem {
            id: id.into(),
            kind: "native".into(),
            display_kind: display_kind.into(),
            index: None,
            meta_text: None,
            visible: true,
            monitor_name: ctx.window_monitors.get(id).cloned(),
            state: "native_light".into(),
            release_left_secs: None,
            memory_bytes: Some(bytes),
            shared_renderer: false,
            locate_mode: "native_pulse".into(),
            can_close,
            can_release: false,
        }
    };
    if ctx.notes_native_pill_active {
        mod_windows.entry("notes").or_default().insert(
            0,
            make_native_win("native:deck-pill", "notesDeckPill", ctx.native_deck_pill_bytes, false),
        );
    }
    if ctx.island_native_pill_active {
        mod_windows.entry("island").or_default().insert(
            0,
            make_native_win("native:island-pill", "islandPill", ctx.native_island_pill_bytes, false),
        );
    }
    if ctx.focus_widget_active {
        mod_windows.entry("tools").or_default().insert(
            0,
            make_native_win("native:focus-widget", "focusWidget", ctx.native_focus_widget_bytes, true),
        );
    }

    // 5. 计算各非 core 模块进程与缓冲内存
    let mut capture_proc_bytes = mod_pid_bytes.get("capture_ocr").copied().unwrap_or(0);
    let mut capture_unknown = mod_has_unknown_pid.get("capture_ocr").copied().unwrap_or(false);
    for eng in ocr_engines {
        if eng.running {
            match eng.working_set_bytes {
                Some(b) => capture_proc_bytes = capture_proc_bytes.saturating_add(b),
                None => capture_unknown = true,
            }
        }
    }
    for ch in capture_children {
        match ch.display_bytes {
            Some(b) => capture_proc_bytes = capture_proc_bytes.saturating_add(b),
            None => capture_unknown = true,
        }
    }

    let capture_buf_bytes = ctx
        .capture_session_bytes
        .saturating_add(ctx.backdrop_bytes)
        .saturating_add(ctx.native_capture_bytes);
    let capture_native = ctx
        .latex_diag
        .memory_bytes
        .unwrap_or(0)
        .saturating_add(ctx.ocr_cached_jobs_bytes)
        .saturating_add(capture_buf_bytes);

    let mut native_map: HashMap<&'static str, u64> = HashMap::from([
        ("screen_time", ctx.sqlite_memory_bytes),
        ("capture_ocr", capture_native),
        ("notes", ctx.native_deck_pill_bytes),
        (
            "island",
            ctx.native_island_pill_bytes
                .saturating_add(ctx.island_cache_bytes),
        ),
        ("clipboard", ctx.native_ghost_bytes),
        ("translate", ctx.native_selbtn_bytes),
        (
            "tools",
            ctx.ai_stored_images_bytes
                .saturating_add(ctx.native_focus_widget_bytes),
        ),
        ("telemetry_sync", 0),
    ]);
    let other_native_sum: u64 = native_map.values().copied().fold(0u64, u64::saturating_add);

    let core_rust_bytes = match main_process.working_set_bytes {
        Some(main_ws) if other_native_sum > main_ws => {
            for val in native_map.values_mut() {
                *val = ((*val as u128 * main_ws as u128) / other_native_sum as u128) as u64;
            }
            Some(0)
        }
        Some(main_ws) => Some(main_ws - other_native_sum),
        None => None,
    };
    let shared_wv_bytes: u64 = webview_shared
        .iter()
        .filter_map(|s| s.working_set_bytes)
        .fold(0u64, u64::saturating_add);
    let core_renderer_bytes = mod_pid_bytes.get("core").copied().unwrap_or(0);

    let standby_estimate_bytes = main_process.working_set_bytes.map(|main_ws| {
        let transient = ctx
            .latex_diag
            .memory_bytes
            .unwrap_or(0)
            .saturating_add(capture_buf_bytes)
            .saturating_add(ctx.ocr_cached_jobs_bytes)
            .saturating_add(ctx.ai_stored_images_bytes)
            .saturating_add(ctx.native_focus_widget_bytes)
            .saturating_add(ctx.island_cache_bytes);
        let floor = main_ws.min(20 * 1024 * 1024);
        main_ws.saturating_sub(transient).max(floor).min(main_ws)
    });

    // 6. 组装全部 9 个模块
    let metrics = super::tools::ModuleMetrics {
        ctx,
        ocr_engines,
        capture_children,
        mod_pid_bytes: &mod_pid_bytes,
        mod_has_unknown_pid: &mod_has_unknown_pid,
        mod_has_unowned_webview: &mod_has_unowned_webview,
        mod_native_bytes: &native_map,
        capture_proc_bytes,
        capture_unknown,
        capture_buf_bytes,
        core_rust_bytes,
        shared_wv_bytes,
        core_renderer_bytes,
    };
    let mut modules = Vec::with_capacity(MODULE_ORDER.len());
    for &mid in &MODULE_ORDER {
        let wins = mod_windows.remove(mid).unwrap_or_default();
        let mut shared_with: Vec<String> = module_shared_with
            .get(mid)
            .map(|set| {
                let mut v: Vec<&'static str> = set.iter().copied().collect();
                v.sort_by_key(|m| module_rank(m));
                v.into_iter().map(str::to_string).collect()
            })
            .unwrap_or_default();
        shared_with.dedup();

        let (enabled, can_toggle, native_buffer_bytes, memory_bytes, tools) =
            super::tools::build_module_summary(mid, &wins, &metrics);

        let release_left_secs = wins.iter().filter_map(|w| w.release_left_secs).min();
        let has_visible_webview = wins.iter().any(|w| w.kind == "webview" && w.visible);
        let has_native_light = wins.iter().any(|w| w.kind == "native" && w.visible);
        let has_running_model = mid == "capture_ocr"
            && (ocr_engines.iter().any(|e| e.running)
                || ctx.latex_diag.loaded
                || !capture_children.is_empty());

        let state = if mid == "core" {
            "active"
        } else if !enabled {
            "disabled"
        } else if has_visible_webview || has_running_model {
            "active"
        } else if has_native_light {
            "native_light"
        } else if release_left_secs.is_some() {
            "countdown"
        } else {
            "idle"
        };

        let can_release = if mid == "core" || mid == "telemetry_sync" {
            false
        } else {
            wins.iter().any(|w| w.can_release)
                || tools.iter().any(|t| {
                    matches!(
                        t.action.as_deref(),
                        Some("unload" | "clear_cache" | "switch_light")
                    )
                })
        };

        modules.push(ModuleMemoryBreakdown {
            id: mid.into(),
            enabled,
            state: state.into(),
            memory_bytes,
            native_buffer_bytes,
            shared_with_modules: shared_with,
            can_toggle,
            can_release,
            release_left_secs,
            tools,
            windows: wins,
        });
    }

    (standby_estimate_bytes, modules)
}
