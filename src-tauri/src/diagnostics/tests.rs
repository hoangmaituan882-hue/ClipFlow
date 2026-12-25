use std::collections::HashMap;

use super::modules::ModulesContext;
use super::*;
use crate::ocr::latex::LatexDiag;
use crate::platform::{JobChildProcess, WebviewProcessEntry};

fn mb(n: u64) -> ProcessMemoryBytes {
    ProcessMemoryBytes {
        working_set_bytes: n * 1024 * 1024,
        private_bytes: n * 1024 * 1024 / 2,
        private_working_set_bytes: None,
    }
}

fn mb_pws(ws: u64, pws: u64, priv_bytes: u64) -> ProcessMemoryBytes {
    ProcessMemoryBytes {
        working_set_bytes: ws * 1024 * 1024,
        private_bytes: priv_bytes * 1024 * 1024,
        private_working_set_bytes: Some(pws * 1024 * 1024),
    }
}

#[test]
fn deduplicates_shared_renderer_pid_in_total_and_marks_siblings() {
    let ocr_diags = vec![
        OcrEngineDiag {
            kind: "rapid",
            running: true,
            pid: Some(200),
            idle_secs: Some(12),
            auto_release_secs: 300,
        },
        OcrEngineDiag {
            kind: "paddle",
            running: false,
            pid: None,
            idle_secs: None,
            auto_release_secs: 300,
        },
    ];
    let inv = WebviewInventory {
        windows: vec![
            ("main".into(), Some(11), false),
            ("clipboard-panel".into(), Some(12), true),
            ("capture-0".into(), Some(13), false),
        ],
        processes: vec![
            WebviewProcessEntry {
                pid: 300,
                kind: "browser".into(),
                main_frame_ids: vec![],
            },
            WebviewProcessEntry {
                pid: 301,
                kind: "gpu".into(),
                main_frame_ids: vec![],
            },
            // main 和 clipboard-panel 共享 PID 400
            WebviewProcessEntry {
                pid: 400,
                kind: "renderer".into(),
                main_frame_ids: vec![11, 12],
            },
            // capture-0 独占 PID 401
            WebviewProcessEntry {
                pid: 401,
                kind: "renderer".into(),
                main_frame_ids: vec![13],
            },
            // 未归属到窗口的孤立 renderer PID 402
            WebviewProcessEntry {
                pid: 402,
                kind: "renderer".into(),
                main_frame_ids: vec![99],
            },
        ],
        process_attribution_supported: true,
    };
    let live = vec![
        LiveWindowMeta {
            label: "main".into(),
            visible: true,
            release_left_secs: None,
        },
        LiveWindowMeta {
            label: "clipboard-panel".into(),
            visible: false,
            release_left_secs: Some(180),
        },
        LiveWindowMeta {
            label: "capture-0".into(),
            visible: false,
            release_left_secs: None,
        },
    ];

    let mut map = HashMap::new();
    map.insert(100u32, mb(110)); // main Rust
    map.insert(200, mb(470)); // RapidOCR
    map.insert(300, mb(50)); // browser
    map.insert(301, mb(80)); // gpu
    map.insert(400, mb(30)); // shared renderer (counted ONCE!)
    map.insert(401, mb(20)); // capture-0 renderer
    map.insert(402, mb(10)); // unattributed renderer

    let ctx = ModulesContext::default();
    let snap = aggregate_snapshot(
        1234,
        100,
        &ocr_diags,
        &inv,
        &live,
        &[],
        &ctx,
        &mut |pid| map.get(&pid).copied(),
    );

    // 唯一 PID 共 7 个：100, 200, 300, 301, 400, 401, 402
    // 合计 = 110 + 470 + 50 + 80 + 30 + 20 + 10 = 770 MB（400 不应重复计两次）
    assert_eq!(snap.process_count, 7);
    assert_eq!(snap.total_working_set_bytes, Some(770 * 1024 * 1024));
    assert_eq!(snap.total_private_bytes, Some(385 * 1024 * 1024));

    let main_w = snap.windows.iter().find(|w| w.label == "main").unwrap();
    assert!(main_w.shared_renderer);
    assert_eq!(main_w.shared_with, vec!["clipboard-panel".to_string()]);
    assert_eq!(main_w.reason, "visible");

    let clip_w = snap
        .windows
        .iter()
        .find(|w| w.label == "clipboard-panel")
        .unwrap();
    assert!(clip_w.shared_renderer);
    assert_eq!(clip_w.shared_with, vec!["main".to_string()]);
    assert_eq!(clip_w.reason, "suspended");

    let cap_w = snap
        .windows
        .iter()
        .find(|w| w.label == "capture-0")
        .unwrap();
    assert!(!cap_w.shared_renderer);
    assert_eq!(cap_w.reason, "capturePrewarm");

    // 未归属 renderer 402 应进入 webview_shared，已归属的 400/401 不进入
    let shared_pids: Vec<u32> = snap.webview_shared.iter().map(|s| s.pid).collect();
    assert!(shared_pids.contains(&300));
    assert!(shared_pids.contains(&301));
    assert!(shared_pids.contains(&402));
    assert!(!shared_pids.contains(&400));
    assert!(!shared_pids.contains(&401));
}

#[test]
fn preserves_none_when_process_memory_unavailable() {
    let inv = WebviewInventory::default();
    let live = vec![LiveWindowMeta {
        label: "main".into(),
        visible: true,
        release_left_secs: None,
    }];
    let ctx = ModulesContext::default();
    let snap = aggregate_snapshot(5678, 100, &[], &inv, &live, &[], &ctx, &mut |_| None);
    assert_eq!(snap.total_working_set_bytes, None);
    assert_eq!(snap.total_private_bytes, None);
    assert_eq!(snap.main_process.working_set_bytes, None);
    assert_eq!(snap.standby_estimate_bytes, None);
    assert!(!snap.webview_attribution_supported);
    assert_eq!(snap.windows.len(), 1);
    assert_eq!(snap.windows[0].working_set_bytes, None);
}

#[test]
fn prefers_private_working_set_display_bytes_over_working_set() {
    let inv = WebviewInventory {
        windows: vec![("main".into(), Some(11), false)],
        processes: vec![WebviewProcessEntry {
            pid: 400,
            kind: "renderer".into(),
            main_frame_ids: vec![11],
        }],
        process_attribution_supported: true,
    };
    let live = vec![LiveWindowMeta {
        label: "main".into(),
        visible: true,
        release_left_secs: None,
    }];
    let mut map = HashMap::new();
    // working_set = 120 MB, private_working_set = 45 MB -> display_bytes() must pick 45 MB!
    map.insert(100u32, mb_pws(120, 45, 60));
    map.insert(400u32, mb_pws(90, 30, 40));

    let ctx = ModulesContext::default();
    let snap = aggregate_snapshot(1, 100, &[], &inv, &live, &[], &ctx, &mut |pid| {
        map.get(&pid).copied()
    });
    assert_eq!(snap.main_process.working_set_bytes, Some(45 * 1024 * 1024));
    assert_eq!(snap.total_working_set_bytes, Some(75 * 1024 * 1024));
    assert_eq!(snap.windows[0].working_set_bytes, Some(30 * 1024 * 1024));
    let core = snap.modules.iter().find(|m| m.id == "core").unwrap();
    assert_eq!(core.memory_bytes, Some(75 * 1024 * 1024));
}

#[test]
fn nine_modules_dedup_shared_renderer_and_subtract_native_buffers_without_underflow() {
    let ocr_diags = vec![OcrEngineDiag {
        kind: "rapid",
        running: true,
        pid: Some(200),
        idle_secs: Some(5),
        auto_release_secs: 300,
    }];
    let inv = WebviewInventory {
        windows: vec![
            ("main".into(), Some(11), false),
            ("clipboard".into(), Some(12), true),
            ("pin-color-ff88aa-1234".into(), Some(13), false),
            ("pin-abc".into(), Some(14), false),
        ],
        processes: vec![
            WebviewProcessEntry {
                pid: 300,
                kind: "browser".into(),
                main_frame_ids: vec![],
            },
            // main (core) + clipboard share PID 400 -> bytes attributed ONLY to core
            WebviewProcessEntry {
                pid: 400,
                kind: "renderer".into(),
                main_frame_ids: vec![11, 12],
            },
            // both pins in tools share PID 401 -> counted ONCE in tools
            WebviewProcessEntry {
                pid: 401,
                kind: "renderer".into(),
                main_frame_ids: vec![13, 14],
            },
        ],
        process_attribution_supported: true,
    };
    let live = vec![
        LiveWindowMeta { label: "main".into(), visible: true, release_left_secs: None },
        LiveWindowMeta { label: "clipboard".into(), visible: false, release_left_secs: Some(45) },
        LiveWindowMeta { label: "pin-color-ff88aa-1234".into(), visible: true, release_left_secs: None },
        LiveWindowMeta { label: "pin-abc".into(), visible: true, release_left_secs: None },
    ];
    let job_children = vec![
        JobChildProcess { pid: 200, exe_name: "RapidOCR-json.exe".into() }, // already counted!
        JobChildProcess { pid: 500, exe_name: "ffmpeg.exe".into() },        // -> capture_ocr
        JobChildProcess { pid: 501, exe_name: "helper.exe".into() },        // -> core / webview_shared
    ];

    let mut map = HashMap::new();
    map.insert(100u32, mb_pws(150, 80, 90)); // main Rust = 80 MB
    map.insert(200, mb_pws(300, 200, 220));  // RapidOCR = 200 MB
    map.insert(300, mb_pws(60, 40, 45));     // browser = 40 MB
    map.insert(400, mb_pws(50, 25, 30));     // shared core+clipboard renderer = 25 MB
    map.insert(401, mb_pws(40, 15, 20));     // shared tools pins renderer = 15 MB
    map.insert(500, mb_pws(30, 10, 12));     // ffmpeg = 10 MB
    map.insert(501, mb_pws(12, 5, 6));       // helper = 5 MB

    let mut ctx = ModulesContext {
        sqlite_memory_bytes: 6 * 1024 * 1024,
        ai_stored_images_bytes: 10 * 1024 * 1024,
        native_island_pill_bytes: 2 * 1024 * 1024,
        island_native_pill_active: true,
        latex_diag: LatexDiag {
            loaded: true,
            memory_bytes: Some(12 * 1024 * 1024),
            idle_secs: Some(8),
            auto_release_secs: 300,
        },
        ..Default::default()
    };
    ctx.pin_dims.insert("pin-abc".into(), (640, 480));

    let snap = aggregate_snapshot(
        999,
        100,
        &ocr_diags,
        &inv,
        &live,
        &job_children,
        &ctx,
        &mut |pid| map.get(&pid).copied(),
    );

    let ids: Vec<&str> = snap.modules.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(
        ids,
        vec![
            "screen_time",
            "capture_ocr",
            "notes",
            "island",
            "clipboard",
            "translate",
            "tools",
            "telemetry_sync",
            "core",
        ]
    );

    // Total = 80 + 200 + 40 + 25 + 15 + 10 + 5 = 375 MB
    assert_eq!(snap.process_count, 7);
    assert_eq!(snap.total_working_set_bytes, Some(375 * 1024 * 1024));

    // Shared renderer honesty: clipboard gets None (not double-counted), shared_with_modules = ["core"]
    let clip = snap.modules.iter().find(|m| m.id == "clipboard").unwrap();
    assert_eq!(clip.memory_bytes, None);
    assert_eq!(clip.shared_with_modules, vec!["core".to_string()]);
    assert!(clip.windows[0].shared_renderer);
    assert_eq!(clip.windows[0].memory_bytes, None);

    // Core subtracts other native buffers (6 + 12 + 2 + 10 = 30 MB): 80 - 30 + 40 + 5 + 25 = 120 MB
    let core = snap.modules.iter().find(|m| m.id == "core").unwrap();
    assert_eq!(core.memory_bytes, Some(120 * 1024 * 1024));
    assert_eq!(core.shared_with_modules, vec!["clipboard".to_string()]);

    // Sum across all 9 modules MUST equal total_working_set_bytes (zero double-count!)
    let mod_sum: u64 = snap
        .modules
        .iter()
        .filter_map(|m| m.memory_bytes)
        .sum();
    assert_eq!(mod_sum, snap.total_working_set_bytes.unwrap());

    // Pin metadata & color parsing
    let tools = snap.modules.iter().find(|m| m.id == "tools").unwrap();
    let pin_img = tools.windows.iter().find(|w| w.id == "pin-abc").unwrap();
    assert_eq!(pin_img.display_kind, "pinImage");
    assert_eq!(pin_img.index, Some(1));
    assert_eq!(pin_img.meta_text.as_deref(), Some("640×480"));
    let pin_clr = tools
        .windows
        .iter()
        .find(|w| w.id == "pin-color-ff88aa-1234")
        .unwrap();
    assert_eq!(pin_clr.display_kind, "pinColor");
    assert_eq!(pin_clr.meta_text.as_deref(), Some("#FF88AA"));

    // Capture ffmpeg child uses `ffmpeg:<pid>` tool ID
    let cap_mod = snap.modules.iter().find(|m| m.id == "capture_ocr").unwrap();
    let ffmpeg_tool = cap_mod.tools.iter().find(|t| t.id == "ffmpeg:500").unwrap();
    assert_eq!(ffmpeg_tool.kind, "service");
    assert_eq!(ffmpeg_tool.memory_bytes, Some(10 * 1024 * 1024));

    // Underflow protection & proportional capping when native buffers exceed main_process working set
    let mut big_ctx = ctx.clone();
    big_ctx.capture_session_bytes = 500 * 1024 * 1024;
    let snap2 = aggregate_snapshot(
        1000,
        100,
        &[],
        &WebviewInventory::default(),
        &[],
        &[],
        &big_ctx,
        &mut |pid| map.get(&pid).copied(),
    );
    let core2 = snap2.modules.iter().find(|m| m.id == "core").unwrap();
    assert_eq!(core2.memory_bytes, Some(0));
    let mod_sum2: u64 = snap2.modules.iter().filter_map(|m| m.memory_bytes).sum();
    assert!(mod_sum2 <= snap2.total_working_set_bytes.unwrap());
    assert!(snap2.standby_estimate_bytes.unwrap() > 0);
    assert!(snap2.standby_estimate_bytes.unwrap() <= 80 * 1024 * 1024);
}

#[test]
fn hidden_capture_overlay_has_none_locate_mode_and_can_release_when_idle() {
    let inv = WebviewInventory {
        windows: vec![("capture-1".into(), Some(21), false)],
        processes: vec![WebviewProcessEntry {
            pid: 410,
            kind: "renderer".into(),
            main_frame_ids: vec![21],
        }],
        process_attribution_supported: true,
    };
    let live = vec![LiveWindowMeta {
        label: "capture-1".into(),
        visible: false,
        release_left_secs: Some(30),
    }];
    let mut map = HashMap::new();
    map.insert(100u32, mb(50));
    map.insert(410u32, mb(25));

    let mut ctx = ModulesContext {
        capture_busy: false,
        primary_capture_label: Some("capture-1".into()),
        primary_capture_reclaimable: true,
        ..Default::default()
    };
    let snap = aggregate_snapshot(10, 100, &[], &inv, &live, &[], &ctx, &mut |pid| {
        map.get(&pid).copied()
    });
    let cap_mod = snap.modules.iter().find(|m| m.id == "capture_ocr").unwrap();
    let cap_win = cap_mod.windows.iter().find(|w| w.id == "capture-1").unwrap();
    assert_eq!(cap_win.display_kind, "captureOverlay");
    assert_eq!(cap_win.meta_text.as_deref(), Some("primary"));
    assert_eq!(cap_win.locate_mode, "none");
    assert!(cap_win.can_release);
    assert!(cap_mod.can_release);

    // When capture is busy, hidden capture-* must NOT be releasable
    ctx.capture_busy = true;
    let snap_busy = aggregate_snapshot(11, 100, &[], &inv, &live, &[], &ctx, &mut |pid| {
        map.get(&pid).copied()
    });
    let cap_mod_busy = snap_busy
        .modules
        .iter()
        .find(|m| m.id == "capture_ocr")
        .unwrap();
    let cap_win_busy = cap_mod_busy
        .windows
        .iter()
        .find(|w| w.id == "capture-1")
        .unwrap();
    assert_eq!(cap_win_busy.locate_mode, "none");
    assert!(!cap_win_busy.can_release);
}

#[test]
fn p1_2_reclaim_allowlist_protects_notes_editors_and_primary_capture() {
    for protected in [
        "main",
        "island",
        "notes-deck",
        "notes-editor-abc123",
        "pin-42",
        "editor",
        "ai",
        "translate-btn",
        "unknown-future-window",
    ] {
        assert!(
            !is_window_reclaim_eligible(
                protected,
                false,
                false,
                Some("capture-1"),
                false,
                false,
                false
            ),
            "{protected} must NEVER be destroyed by active reclaim"
        );
    }

    assert!(!is_window_reclaim_eligible(
        "capture-1", false, false, None, false, false, false
    ));
    assert!(!is_window_reclaim_eligible(
        "capture-2", false, false, None, false, false, false
    ));
    assert!(!is_window_reclaim_eligible(
        "capture-1", false, false, Some("capture-1"), false, false, false
    ));
    assert!(is_window_reclaim_eligible(
        "capture-2", false, false, Some("capture-1"), false, false, false
    ));
    assert!(!is_window_reclaim_eligible(
        "capture-2", false, true, Some("capture-1"), false, false, false
    ));

    assert!(is_window_reclaim_eligible(
        crate::clipboard::panel::LABEL, false, false, Some("capture-1"), false, false, false
    ));
    assert!(!is_window_reclaim_eligible(
        crate::clipboard::panel::LABEL, false, false, Some("capture-1"), false, true, false
    ));

    assert!(is_window_reclaim_eligible(
        crate::popmenu::WINDOW, false, false, Some("capture-1"), false, false, false
    ));
    assert!(!is_window_reclaim_eligible(
        crate::popmenu::WINDOW, false, false, Some("capture-1"), false, false, true
    ));

    for disposable in [
        crate::wm::TOAST,
        crate::ocr::WINDOW,
        crate::translate::selection::WINDOW,
        crate::translate::selection::BUTTON_WINDOW,
        crate::translate::spotlight::WINDOW,
        crate::clipboard::preview::LABEL,
        crate::popmenu::WINDOW,
        crate::notes::MANAGER_WINDOW,
        crate::screen_record::window::WINDOW,
    ] {
        assert!(is_window_reclaim_eligible(
            disposable, false, false, Some("capture-1"), false, false, false
        ));
        assert!(!is_window_reclaim_eligible(
            disposable, true, false, Some("capture-1"), false, false, false
        ));
    }

    assert_eq!(classify_window("notes-editor-xyz", false, false, None).0, "notes");
    assert_eq!(classify_window(crate::notes::MANAGER_WINDOW, false, false, None).0, "notes");
    assert_eq!(classify_window(crate::notes::DECK_WINDOW, true, false, None).0, "notes");
    for tool in [
        crate::translate::selection::WINDOW,
        crate::translate::selection::BUTTON_WINDOW,
        crate::translate::spotlight::WINDOW,
        crate::clipboard::peek::LABEL,
        crate::clipboard::ghost::LABEL,
        crate::clipboard::preview::LABEL,
        crate::record_edit::WINDOW,
        crate::popmenu::WINDOW,
    ] {
        assert_eq!(
            classify_window(tool, false, false, None).0,
            "toolWindow",
            "{tool} should classify as toolWindow"
        );
    }

    let only_secondary = vec![platform::MonitorInfo {
        id: platform::MonitorId(20),
        name: "Secondary".into(),
        bounds: platform::PhysicalRect { x: 1920, y: 0, width: 1920, height: 1080 },
        work_area: platform::PhysicalRect { x: 1920, y: 0, width: 1920, height: 1040 },
        scale_factor: 1.0,
        is_primary: false,
    }];
    let resolved_none = resolve_primary_capture_label(&only_secondary);
    assert_eq!(resolved_none, None);
    assert!(!is_window_reclaim_eligible(
        "capture-10", false, false, resolved_none.as_deref(), false, false, false
    ));

    let with_primary = vec![
        only_secondary[0].clone(),
        platform::MonitorInfo {
            id: platform::MonitorId(10),
            name: "Primary".into(),
            bounds: platform::PhysicalRect { x: 0, y: 0, width: 1920, height: 1080 },
            work_area: platform::PhysicalRect { x: 0, y: 0, width: 1920, height: 1040 },
            scale_factor: 1.0,
            is_primary: true,
        },
    ];
    assert_eq!(
        resolve_primary_capture_label(&with_primary).as_deref(),
        Some("capture-10")
    );
}

#[test]
fn primary_capture_reclaimable_respects_policy_and_capture_busy() {
    assert!(is_window_reclaim_eligible(
        "capture-1", false, false, Some("capture-1"), true, false, false
    ));
    assert!(is_window_reclaim_eligible(
        "capture-1", false, false, None, true, false, false
    ));
    assert!(!is_window_reclaim_eligible(
        "capture-1", false, true, Some("capture-1"), true, false, false
    ));
    assert!(!is_window_reclaim_eligible(
        "capture-1", true, false, Some("capture-1"), true, false, false
    ));
    assert!(!is_window_reclaim_eligible(
        "capture-1", false, false, Some("capture-1"), false, false, false
    ));
    assert!(is_window_reclaim_eligible(
        "capture-2", false, false, Some("capture-1"), false, false, false
    ));
}

#[test]
fn proportional_native_scaling_caps_module_sum_at_total_working_set() {
    let ocr_diags = vec![OcrEngineDiag {
        kind: "rapid",
        running: true,
        pid: Some(200),
        idle_secs: Some(3),
        auto_release_secs: 300,
    }];
    let mut map = HashMap::new();
    map.insert(100u32, mb_pws(120, 100, 110)); // main_ws = 100 MB
    map.insert(200u32, mb_pws(70, 50, 60));    // RapidOCR = 50 MB

    // Native buffers total 200 MB (> 100 MB main_ws): 40 + 120 + 40 -> scaled 20 + 60 + 20
    let ctx = ModulesContext {
        sqlite_memory_bytes: 40 * 1024 * 1024,
        capture_session_bytes: 120 * 1024 * 1024,
        ai_stored_images_bytes: 40 * 1024 * 1024,
        ..Default::default()
    };
    let snap = aggregate_snapshot(
        2000,
        100,
        &ocr_diags,
        &WebviewInventory::default(),
        &[],
        &[],
        &ctx,
        &mut |pid| map.get(&pid).copied(),
    );
    let total = snap.total_working_set_bytes.unwrap();
    assert_eq!(total, 150 * 1024 * 1024);

    let st_mod = snap.modules.iter().find(|m| m.id == "screen_time").unwrap();
    let cap_mod = snap.modules.iter().find(|m| m.id == "capture_ocr").unwrap();
    let tools_mod = snap.modules.iter().find(|m| m.id == "tools").unwrap();
    let core_mod = snap.modules.iter().find(|m| m.id == "core").unwrap();

    assert_eq!(st_mod.memory_bytes, Some(20 * 1024 * 1024));
    assert_eq!(cap_mod.memory_bytes, Some(110 * 1024 * 1024)); // 50 MB OCR + 60 MB scaled native
    assert_eq!(tools_mod.memory_bytes, Some(20 * 1024 * 1024));
    assert_eq!(core_mod.memory_bytes, Some(0));

    let mod_sum: u64 = snap.modules.iter().filter_map(|m| m.memory_bytes).sum();
    assert!(mod_sum <= total);

    // Indivisible ratio: main_ws = 100 bytes, three modules with 100 bytes each -> 33 * 3 = 99 <= 100
    let mut small_map = HashMap::new();
    small_map.insert(
        100u32,
        ProcessMemoryBytes {
            working_set_bytes: 100,
            private_bytes: 100,
            private_working_set_bytes: Some(100),
        },
    );
    let small_ctx = ModulesContext {
        sqlite_memory_bytes: 100,
        capture_session_bytes: 100,
        ai_stored_images_bytes: 100,
        ..Default::default()
    };
    let snap_small = aggregate_snapshot(
        2001,
        100,
        &[],
        &WebviewInventory::default(),
        &[],
        &[],
        &small_ctx,
        &mut |pid| small_map.get(&pid).copied(),
    );
    let small_sum: u64 = snap_small.modules.iter().filter_map(|m| m.memory_bytes).sum();
    assert_eq!(small_sum, 99);
    assert!(small_sum <= snap_small.total_working_set_bytes.unwrap());
}

#[test]
fn telemetry_sync_separates_lan_and_webdav_tools_with_strict_status() {
    let mut map = HashMap::new();
    map.insert(100u32, mb(50));

    // Only WebDAV enabled: lan_sync MUST remain "stopped", webdav_sync MUST be "running"
    let ctx_dav = ModulesContext {
        input_stats_enabled: false,
        lan_sync_enabled: false,
        webdav_sync_enabled: true,
        ..Default::default()
    };
    let snap_dav = aggregate_snapshot(
        3000,
        100,
        &[],
        &WebviewInventory::default(),
        &[],
        &[],
        &ctx_dav,
        &mut |pid| map.get(&pid).copied(),
    );
    let ts_dav = snap_dav
        .modules
        .iter()
        .find(|m| m.id == "telemetry_sync")
        .unwrap();
    assert!(ts_dav.enabled);
    let lan = ts_dav.tools.iter().find(|t| t.id == "lan_sync").unwrap();
    assert_eq!(lan.status, "stopped");
    assert_eq!(lan.enabled, Some(false));
    assert_eq!(lan.action.as_deref(), Some("toggle_sync"));
    let dav = ts_dav.tools.iter().find(|t| t.id == "webdav_sync").unwrap();
    assert_eq!(dav.kind, "service");
    assert_eq!(dav.status, "running");
    assert_eq!(dav.enabled, Some(true));
    assert_eq!(dav.action.as_deref(), Some("toggle_webdav_sync"));

    // Only LAN enabled: lan_sync is "running", webdav_sync is "stopped"
    let ctx_lan = ModulesContext {
        input_stats_enabled: false,
        lan_sync_enabled: true,
        webdav_sync_enabled: false,
        ..Default::default()
    };
    let snap_lan = aggregate_snapshot(
        3001,
        100,
        &[],
        &WebviewInventory::default(),
        &[],
        &[],
        &ctx_lan,
        &mut |pid| map.get(&pid).copied(),
    );
    let ts_lan = snap_lan
        .modules
        .iter()
        .find(|m| m.id == "telemetry_sync")
        .unwrap();
    assert_eq!(
        ts_lan.tools.iter().find(|t| t.id == "lan_sync").unwrap().status,
        "running"
    );
    assert_eq!(
        ts_lan.tools.iter().find(|t| t.id == "webdav_sync").unwrap().status,
        "stopped"
    );
}

#[test]
fn hidden_island_and_notes_deck_use_none_locate_mode_and_ffmpeg_uses_prefixed_id() {
    let live = vec![
        LiveWindowMeta {
            label: crate::island::WINDOW.into(),
            visible: false,
            release_left_secs: None,
        },
        LiveWindowMeta {
            label: crate::notes::DECK_WINDOW.into(),
            visible: false,
            release_left_secs: None,
        },
    ];
    let job_children = vec![
        JobChildProcess { pid: 601, exe_name: "ffmpeg.exe".into() },
        JobChildProcess { pid: 602, exe_name: "FFMPEG".into() },
    ];
    let mut map = HashMap::new();
    map.insert(100u32, mb(60));
    map.insert(601u32, mb(15));
    map.insert(602u32, mb(12));

    let ctx = ModulesContext {
        island_enabled: true,
        notes_enabled: true,
        island_native_pill_active: true,
        notes_native_pill_active: true,
        ..Default::default()
    };
    let snap = aggregate_snapshot(
        4000,
        100,
        &[],
        &WebviewInventory::default(),
        &live,
        &job_children,
        &ctx,
        &mut |pid| map.get(&pid).copied(),
    );

    let island_mod = snap.modules.iter().find(|m| m.id == "island").unwrap();
    let island_wv = island_mod
        .windows
        .iter()
        .find(|w| w.id == crate::island::WINDOW)
        .unwrap();
    assert_eq!(island_wv.locate_mode, "none");
    let island_pill = island_mod
        .windows
        .iter()
        .find(|w| w.id == "native:island-pill")
        .unwrap();
    assert_eq!(island_pill.locate_mode, "native_pulse");

    let notes_mod = snap.modules.iter().find(|m| m.id == "notes").unwrap();
    let deck_wv = notes_mod
        .windows
        .iter()
        .find(|w| w.id == crate::notes::DECK_WINDOW)
        .unwrap();
    assert_eq!(deck_wv.locate_mode, "none");
    let deck_pill = notes_mod
        .windows
        .iter()
        .find(|w| w.id == "native:deck-pill")
        .unwrap();
    assert_eq!(deck_pill.locate_mode, "native_pulse");

    let cap_mod = snap.modules.iter().find(|m| m.id == "capture_ocr").unwrap();
    assert!(cap_mod.tools.iter().any(|t| t.id == "ffmpeg:601"));
    assert!(cap_mod.tools.iter().any(|t| t.id == "ffmpeg:602"));
    assert!(!cap_mod.tools.iter().any(|t| t.id.starts_with("child:")));
}
