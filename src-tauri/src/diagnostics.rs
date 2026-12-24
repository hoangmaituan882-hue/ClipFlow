//! 内存与性能诊断（只读快照）：按唯一 PID 去重汇总 Rust 主进程、本地 OCR 子进程与
//! WebView2 共享/窗口渲染进程占用，供设置页「内存与性能」面板展示。
//!
//! 设计要点：
//! - 严格不碰 `tauri::Window::title()` 等可能含敏感信息的窗口标题，仅按窗口 label 归类。
//! - 总内存按唯一操作系统 PID 去重累加；多个窗口共享同一 WebView2 Renderer PID 时，
//!   窗口行标记 `sharedRenderer = true` 与 `sharedWith`，总计绝不重复相加。
//! - 无法采集的字节数返回 `None`（前端显示「未知」），不伪装成 `0 B`。

use std::collections::{BTreeMap, HashMap, HashSet};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::ocr::OcrEngineDiag;
use crate::platform::{ProcessMemoryBytes, WebviewInventory};
use crate::{lifecycle, ocr, platform};

/// 供前端「内存与性能」设置页消费的完整快照。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemorySnapshot {
    pub sampled_at_ms: i64,
    /// 按唯一 PID 去重后的总工作集（字节）；若全部进程均无法采集则为 `None`
    pub total_working_set_bytes: Option<u64>,
    /// 按唯一 PID 去重后的总私有提交量（字节）
    pub total_private_bytes: Option<u64>,
    /// 去重后的活跃进程数
    pub process_count: usize,
    /// 当前平台/运行时是否支持 WebView2 进程级归因
    pub webview_attribution_supported: bool,
    /// Rust 主进程占用
    pub main_process: ProcessBreakdown,
    /// 本地 OCR 子进程（RapidOCR / PaddleOCR）
    pub ocr_engines: Vec<OcrEngineBreakdown>,
    /// WebView2 共享基础设施进程（Browser / GPU / Utility / 未归属 Renderer）
    pub webview_shared: Vec<WebviewSharedBreakdown>,
    /// 按 Tauri 窗口归类的 WebView 渲染器列表
    pub windows: Vec<WindowMemoryBreakdown>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessBreakdown {
    pub pid: u32,
    pub working_set_bytes: Option<u64>,
    pub private_bytes: Option<u64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrEngineBreakdown {
    /// `rapid` | `paddle`
    pub kind: String,
    pub running: bool,
    pub pid: Option<u32>,
    pub working_set_bytes: Option<u64>,
    pub private_bytes: Option<u64>,
    pub idle_secs: Option<u64>,
    pub auto_release_secs: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebviewSharedBreakdown {
    pub pid: u32,
    /// `browser` | `gpu` | `utility` | `renderer` | `plugin` | `ppapi` | `other`
    pub kind: String,
    pub working_set_bytes: Option<u64>,
    pub private_bytes: Option<u64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowMemoryBreakdown {
    pub label: String,
    /// 友好模块分类键（前端按 i18n 渲染）
    pub role: String,
    /// 驻留原因键（前端按 i18n 渲染）
    pub reason: String,
    pub visible: bool,
    pub low_memory: bool,
    pub release_left_secs: Option<u64>,
    pub renderer_pid: Option<u32>,
    pub working_set_bytes: Option<u64>,
    pub private_bytes: Option<u64>,
    pub shared_renderer: bool,
    pub shared_with: Vec<String>,
}

#[derive(Clone, Debug)]
struct LiveWindowMeta {
    label: String,
    visible: bool,
    release_left_secs: Option<u64>,
}

/// 主动安全回收动作结果（A7）：绝不强杀可见窗口、灵动岛、便签牌组或在途 OCR 任务。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReclaimResult {
    pub ocr_released: bool,
    pub windows_destroyed: usize,
    pub snapshot: MemorySnapshot,
}

/// 按目标执行安全主动内存回收（`target`: `"ocr"` | `"windows"` | `"all"`），随后返回最新内存快照。
pub fn reclaim_memory(app: &AppHandle, target: &str) -> ReclaimResult {
    let norm = target.trim().to_ascii_lowercase();
    let do_ocr = norm == "ocr" || norm == "all";
    let do_windows = norm == "windows" || norm == "all";

    let ocr_released = if do_ocr {
        ocr::release_idle_engines(app)
    } else {
        false
    };

    let windows_destroyed = if do_windows {
        reclaim_idle_hidden_windows(app)
    } else {
        0
    };

    if do_windows || norm == "all" {
        let ai_open = app
            .get_webview_window(crate::ai::WINDOW)
            .and_then(|w| w.is_visible().ok())
            .unwrap_or(false);
        if !ai_open {
            crate::ai::clear_stored_images(app);
        }
        crate::island::clear_caches();
        crate::state::state(app).db.trim_memory();
        platform::trim_process_memory();
    }

    let snapshot = snapshot(app);
    ReclaimResult {
        ocr_released,
        windows_destroyed,
        snapshot,
    }
}

/// 显式安全白名单判定可主动销毁的隐藏闲置窗口（P1-2）：
/// - 任何可见窗口、主窗口、灵动岛、便签牌组、所有便签编辑器（`notes-editor-*`）、贴图（`pin-*`）、标注/AI 等一律默认不可销毁；
/// - `capture-*` 遮罩：当前无截图/录制活动时，若 `primary_capture_reclaimable` 为 true（非 `keep_alive` 模式）可回收全部隐藏遮罩，
///   否则仅当成功解析到主屏遮罩 `Some(primary)` 时才允许回收非主屏副屏遮罩；
/// - 剪贴板面板仅在无拖拽影子且无悬浮预览时可回收；右键菜单（`popmenu`）仅在未处于打开/测量态时可回收；
/// - 其余仅限显式列举的按需一次性工具窗（`toast`、`ocr`、`translate`、`selbtn`、`spotlight`、`preview`、`notes-manager`、`screen-time` 等）。
fn is_window_reclaim_eligible(
    label: &str,
    visible: bool,
    capture_busy: bool,
    primary_capture_label: Option<&str>,
    primary_capture_reclaimable: bool,
    clipboard_busy: bool,
    popmenu_busy: bool,
) -> bool {
    if visible {
        return false;
    }
    if label.starts_with(crate::capture::overlay::LABEL_PREFIX) {
        if capture_busy {
            return false;
        }
        return primary_capture_reclaimable
            || primary_capture_label.is_some_and(|primary| primary != label);
    }
    if label == crate::clipboard::panel::LABEL
        || label == crate::clipboard::peek::LABEL
        || label == crate::clipboard::ghost::LABEL
    {
        return !clipboard_busy;
    }
    if label == crate::popmenu::WINDOW {
        return !popmenu_busy;
    }
    matches!(
        label,
        crate::wm::TOAST
            | crate::ocr::WINDOW
            | crate::translate::selection::WINDOW
            | crate::translate::selection::BUTTON_WINDOW
            | crate::translate::spotlight::WINDOW
            | crate::clipboard::preview::LABEL
            | crate::notes::MANAGER_WINDOW
            | crate::screen_record::window::WINDOW
            | crate::screen_record::window::SIMPLE_WINDOW
            | crate::screen_record::window::RESUME_WINDOW
    )
}

/// 仅信任明确标记 `is_primary == true` 的主屏遮罩；若主屏读取失败导致列表中缺失 `is_primary`，
/// 返回 `None` 以便保守保护全部 `capture-*` 遮罩，绝不把副屏误判为主屏（P2-1）。
fn resolve_primary_capture_label(monitors: &[platform::MonitorInfo]) -> Option<String> {
    monitors
        .iter()
        .find(|m| m.is_primary)
        .map(|m| crate::capture::overlay::label_for(m.id))
}

fn reclaim_idle_hidden_windows(app: &AppHandle) -> usize {
    let (tx, rx) = std::sync::mpsc::channel::<usize>();
    let ui = app.clone();
    let scheduled = app.run_on_main_thread(move || {
        let st = crate::state::state(&ui);
        let capture_busy = st.capture.is_busy()
            || st.capture.current().is_some()
            || st.capture.is_nested()
            || st.longshot.is_active()
            || crate::gif_record::is_active()
            || crate::capture::record_prep::is_active();
        let clipboard_busy =
            crate::clipboard::ghost::is_active() || crate::clipboard::peek::is_active();
        let popmenu_busy = crate::popmenu::is_open();
        let primary_capture_label = platform::list_monitors()
            .ok()
            .and_then(|ms| resolve_primary_capture_label(&ms));
        let primary_capture_reclaimable =
            crate::capture::overlay::effective_memory_mode(&ui) != "keep_alive";

        let mut destroyed = 0usize;
        for (label, window) in ui.webview_windows() {
            let visible = window.is_visible().unwrap_or(true);
            let eligible = is_window_reclaim_eligible(
                &label,
                visible,
                capture_busy,
                primary_capture_label.as_deref(),
                primary_capture_reclaimable,
                clipboard_busy,
                popmenu_busy,
            );

            if eligible {
                lifecycle::forget(&label);
                if label.starts_with(crate::capture::overlay::LABEL_PREFIX) {
                    crate::capture::overlay::clear_release_deadline(&label);
                }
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
    rx.recv_timeout(std::time::Duration::from_secs(2))
        .unwrap_or(0)
}

/// 采集当前应用的实时内存只读快照（安全可在后台线程调用）。
pub fn snapshot(app: &AppHandle) -> MemorySnapshot {
    let main_pid = std::process::id();
    let ocr_diags = ocr::engine_diagnostics(app);
    let webview_inv = platform::collect_webview_inventory(app);

    let mut live_windows: Vec<LiveWindowMeta> = app
        .webview_windows()
        .into_iter()
        .map(|(label, win)| {
            let visible = win.is_visible().unwrap_or(false);
            let release_left_secs = lifecycle::release_left_secs(&label)
                .or_else(|| {
                    (label == crate::clipboard::panel::LABEL)
                        .then(crate::clipboard::panel::release_left_secs)
                        .flatten()
                })
                .or_else(|| {
                    label
                        .starts_with(crate::capture::overlay::LABEL_PREFIX)
                        .then(|| crate::capture::overlay::release_left_secs(&label))
                        .flatten()
                });
            LiveWindowMeta {
                label,
                visible,
                release_left_secs,
            }
        })
        .collect();
    live_windows.sort_by(|a, b| a.label.cmp(&b.label));

    let mut pid_mem_cache: HashMap<u32, Option<ProcessMemoryBytes>> = HashMap::new();
    let mut read_mem = |pid: u32| -> Option<ProcessMemoryBytes> {
        *pid_mem_cache
            .entry(pid)
            .or_insert_with(|| platform::process_memory(pid))
    };

    let sampled_at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);

    aggregate_snapshot(
        sampled_at_ms,
        main_pid,
        &ocr_diags,
        &webview_inv,
        &live_windows,
        &mut read_mem,
    )
}

/// 纯聚合函数：便于单元测试校验唯一 PID 去重、共享渲染器归因与 `None` 未知语义。
fn aggregate_snapshot<F>(
    sampled_at_ms: i64,
    main_pid: u32,
    ocr_diags: &[OcrEngineDiag],
    webview_inv: &WebviewInventory,
    live_windows: &[LiveWindowMeta],
    read_mem: &mut F,
) -> MemorySnapshot
where
    F: FnMut(u32) -> Option<ProcessMemoryBytes>,
{
    let mut counted_pids: HashSet<u32> = HashSet::new();
    let mut total_ws: u64 = 0;
    let mut total_priv: u64 = 0;
    let mut any_ws = false;
    let mut any_priv = false;

    let mut account_pid = |pid: u32, mem: Option<ProcessMemoryBytes>| {
        if pid == 0 || !counted_pids.insert(pid) {
            return;
        }
        if let Some(m) = mem {
            total_ws = total_ws.saturating_add(m.working_set_bytes);
            total_priv = total_priv.saturating_add(m.private_bytes);
            any_ws = true;
            any_priv = true;
        }
    };

    // 1. Rust 主进程
    let main_mem = read_mem(main_pid);
    account_pid(main_pid, main_mem);
    let main_process = ProcessBreakdown {
        pid: main_pid,
        working_set_bytes: main_mem.map(|m| m.working_set_bytes),
        private_bytes: main_mem.map(|m| m.private_bytes),
    };

    // 2. 本地 OCR 子进程
    let mut ocr_engines = Vec::with_capacity(ocr_diags.len());
    for diag in ocr_diags {
        let mem = diag.pid.and_then(|pid| {
            let m = read_mem(pid);
            account_pid(pid, m);
            m
        });
        ocr_engines.push(OcrEngineBreakdown {
            kind: diag.kind.to_string(),
            running: diag.running,
            pid: diag.pid,
            working_set_bytes: mem.map(|m| m.working_set_bytes),
            private_bytes: mem.map(|m| m.private_bytes),
            idle_secs: diag.idle_secs,
            auto_release_secs: diag.auto_release_secs,
        });
    }

    // 3. 建立 FrameId -> renderer PID 映射与窗口低内存状态映射
    let mut frame_to_pid: HashMap<u32, u32> = HashMap::new();
    for proc_entry in &webview_inv.processes {
        if proc_entry.kind == "renderer" {
            for &fid in &proc_entry.main_frame_ids {
                frame_to_pid.insert(fid, proc_entry.pid);
            }
        }
    }

    let mut inv_window_map: HashMap<&str, (Option<u32>, bool)> = HashMap::new();
    for (label, frame_id, low_mem) in &webview_inv.windows {
        inv_window_map.insert(label.as_str(), (*frame_id, *low_mem));
    }

    // 合并窗口列表（以 live_windows 为主，补全 inv 里可能存在但未重复的窗口）
    let mut merged_labels: BTreeMap<String, (bool, Option<u64>)> = BTreeMap::new();
    for w in live_windows {
        merged_labels.insert(w.label.clone(), (w.visible, w.release_left_secs));
    }
    for (label, _, _) in &webview_inv.windows {
        merged_labels.entry(label.clone()).or_insert((false, None));
    }

    // 计算每个窗口对应的 renderer PID，并记录共享同一 PID 的窗口组
    let mut label_to_pid: HashMap<String, u32> = HashMap::new();
    let mut pid_to_labels: HashMap<u32, Vec<String>> = HashMap::new();
    for label in merged_labels.keys() {
        let frame_id = inv_window_map.get(label.as_str()).and_then(|(fid, _)| *fid);
        if let Some(pid) = frame_id.and_then(|fid| frame_to_pid.get(&fid).copied()) {
            label_to_pid.insert(label.clone(), pid);
            pid_to_labels.entry(pid).or_default().push(label.clone());
        }
    }

    let mut attributed_renderer_pids: HashSet<u32> = HashSet::new();
    let mut windows = Vec::with_capacity(merged_labels.len());
    for (label, (visible, release_left_secs)) in merged_labels {
        let (_, low_memory) = inv_window_map
            .get(label.as_str())
            .copied()
            .unwrap_or((None, false));
        let renderer_pid = label_to_pid.get(&label).copied();
        let mem = renderer_pid.and_then(|pid| {
            attributed_renderer_pids.insert(pid);
            let m = read_mem(pid);
            account_pid(pid, m);
            m
        });

        let shared_with: Vec<String> = renderer_pid
            .and_then(|pid| pid_to_labels.get(&pid))
            .map(|siblings| {
                siblings
                    .iter()
                    .filter(|other| other.as_str() != label.as_str())
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        let shared_renderer = !shared_with.is_empty();

        let (role, reason) = classify_window(&label, visible, low_memory, release_left_secs);
        windows.push(WindowMemoryBreakdown {
            label,
            role: role.to_string(),
            reason: reason.to_string(),
            visible,
            low_memory,
            release_left_secs,
            renderer_pid,
            working_set_bytes: mem.map(|m| m.working_set_bytes),
            private_bytes: mem.map(|m| m.private_bytes),
            shared_renderer,
            shared_with,
        });
    }
    // 按内存从高到低排，内存相同时按可见优先再按 label
    windows.sort_by(|a, b| {
        b.working_set_bytes
            .unwrap_or(0)
            .cmp(&a.working_set_bytes.unwrap_or(0))
            .then_with(|| b.visible.cmp(&a.visible))
            .then_with(|| a.label.cmp(&b.label))
    });

    // 4. WebView2 共享基础设施进程（Browser / GPU / Utility / 未归属到窗口的 Renderer）
    let mut seen_shared_pids: HashSet<u32> = HashSet::new();
    let mut webview_shared = Vec::new();
    for proc_entry in &webview_inv.processes {
        if proc_entry.kind == "renderer" && attributed_renderer_pids.contains(&proc_entry.pid) {
            continue;
        }
        if !seen_shared_pids.insert(proc_entry.pid) {
            continue;
        }
        let mem = read_mem(proc_entry.pid);
        account_pid(proc_entry.pid, mem);
        webview_shared.push(WebviewSharedBreakdown {
            pid: proc_entry.pid,
            kind: proc_entry.kind.clone(),
            working_set_bytes: mem.map(|m| m.working_set_bytes),
            private_bytes: mem.map(|m| m.private_bytes),
        });
    }
    webview_shared.sort_by(|a, b| {
        b.working_set_bytes
            .unwrap_or(0)
            .cmp(&a.working_set_bytes.unwrap_or(0))
            .then_with(|| a.pid.cmp(&b.pid))
    });

    MemorySnapshot {
        sampled_at_ms,
        total_working_set_bytes: any_ws.then_some(total_ws),
        total_private_bytes: any_priv.then_some(total_priv),
        process_count: counted_pids.len(),
        webview_attribution_supported: webview_inv.process_attribution_supported,
        main_process,
        ocr_engines,
        webview_shared,
        windows,
    }
}

/// 按窗口 label 归类模块名与驻留原因（绝不接触窗口标题文本）。
fn classify_window(
    label: &str,
    visible: bool,
    low_memory: bool,
    release_left_secs: Option<u64>,
) -> (&'static str, &'static str) {
    let role = if label == "main" {
        "main"
    } else if label == crate::clipboard::panel::LABEL || label == "clipboard-panel" {
        "clipboardPanel"
    } else if label.starts_with("capture-") {
        "captureOverlay"
    } else if label == "island" {
        "island"
    } else if label == crate::notes::DECK_WINDOW
        || label == crate::notes::MANAGER_WINDOW
        || label.starts_with(crate::notes::EDITOR_PREFIX)
        || label.starts_with("note-")
    {
        "notes"
    } else if label == "screen-time"
        || label == crate::screen_record::window::SIMPLE_WINDOW
        || label == crate::screen_record::window::RESUME_WINDOW
    {
        "screenTime"
    } else if label == "toast" {
        "toast"
    } else if label == crate::ocr::WINDOW
        || label == crate::translate::selection::WINDOW
        || label == crate::translate::selection::BUTTON_WINDOW
        || label == crate::translate::spotlight::WINDOW
        || label == crate::clipboard::peek::LABEL
        || label == crate::clipboard::ghost::LABEL
        || label == crate::clipboard::preview::LABEL
        || label == crate::record_edit::WINDOW
        || label == crate::editor::WINDOW
        || label == crate::ai::WINDOW
        || label == crate::popmenu::WINDOW
        || label.starts_with(crate::pin::LABEL_PREFIX)
        || label.starts_with("translate-")
        || label.starts_with("peek-")
        || label.starts_with("ghost-")
    {
        "toolWindow"
    } else {
        "other"
    };

    let reason = if visible {
        "visible"
    } else if low_memory {
        "suspended"
    } else if release_left_secs.is_some() {
        "idleCountdown"
    } else if label.starts_with("capture-") {
        "capturePrewarm"
    } else if label == crate::clipboard::panel::LABEL || label == "clipboard-panel" {
        "clipboardPrewarm"
    } else if label == "toast" {
        "toastResident"
    } else if label == "main" {
        "mainHidden"
    } else {
        "hiddenResident"
    };

    (role, reason)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::WebviewProcessEntry;

    fn mb(n: u64) -> ProcessMemoryBytes {
        ProcessMemoryBytes {
            working_set_bytes: n * 1024 * 1024,
            private_bytes: n * 1024 * 1024 / 2,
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

        let snap = aggregate_snapshot(1234, 100, &ocr_diags, &inv, &live, &mut |pid| {
            map.get(&pid).copied()
        });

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
        let snap = aggregate_snapshot(5678, 100, &[], &inv, &live, &mut |_| None);
        assert_eq!(snap.total_working_set_bytes, None);
        assert_eq!(snap.total_private_bytes, None);
        assert_eq!(snap.main_process.working_set_bytes, None);
        assert!(!snap.webview_attribution_supported);
        assert_eq!(snap.windows.len(), 1);
        assert_eq!(snap.windows[0].working_set_bytes, None);
    }

    #[test]
    fn p1_2_reclaim_allowlist_protects_notes_editors_and_primary_capture() {
        // 绝不可销毁的核心窗、常驻窗、便签编辑器、贴图及未知未来窗口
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

        // 显示器枚举失败（primary = None）且主屏不可回收时，保守保护全部 capture-* 遮罩
        assert!(!is_window_reclaim_eligible(
            "capture-1",
            false,
            false,
            None,
            false,
            false,
            false
        ));
        assert!(!is_window_reclaim_eligible(
            "capture-2",
            false,
            false,
            None,
            false,
            false,
            false
        ));

        // keep_alive（primary_capture_reclaimable = false）：主屏遮罩永不销毁；副屏遮罩仅在非截图繁忙时可销毁
        assert!(!is_window_reclaim_eligible(
            "capture-1",
            false,
            false,
            Some("capture-1"),
            false,
            false,
            false
        ));
        assert!(is_window_reclaim_eligible(
            "capture-2",
            false,
            false,
            Some("capture-1"),
            false,
            false,
            false
        ));
        assert!(!is_window_reclaim_eligible(
            "capture-2",
            false,
            true,
            Some("capture-1"),
            false,
            false,
            false
        ));

        // 剪贴板面板受 ghost/peek 保护
        assert!(is_window_reclaim_eligible(
            crate::clipboard::panel::LABEL,
            false,
            false,
            Some("capture-1"),
            false,
            false,
            false
        ));
        assert!(!is_window_reclaim_eligible(
            crate::clipboard::panel::LABEL,
            false,
            false,
            Some("capture-1"),
            false,
            true,
            false
        ));

        // popmenu 在隐藏且未处于打开/测量态时可回收；测量态受保护
        assert!(is_window_reclaim_eligible(
            crate::popmenu::WINDOW,
            false,
            false,
            Some("capture-1"),
            false,
            false,
            false
        ));
        assert!(!is_window_reclaim_eligible(
            crate::popmenu::WINDOW,
            false,
            false,
            Some("capture-1"),
            false,
            false,
            true
        ));

        // 显式白名单按需工具窗仅在隐藏时可回收，可见时一律不回收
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
                disposable,
                false,
                false,
                Some("capture-1"),
                false,
                false,
                false
            ));
            assert!(!is_window_reclaim_eligible(
                disposable,
                true,
                false,
                Some("capture-1"),
                false,
                false,
                false
            ));
        }

        // 诊断归类识别 notes-editor-* 与 notes-manager 为 notes，所有实际工具窗标签为 toolWindow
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

        // P2-1：若主屏读取失败导致返回列表仅含非主屏（is_primary = false），绝不可把副屏误判为主屏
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
            "capture-10",
            false,
            false,
            resolved_none.as_deref(),
            false,
            false,
            false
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
        // 非 keep_alive（primary_capture_reclaimable = true）：主屏遮罩在隐藏且空闲时允许主动回收
        assert!(is_window_reclaim_eligible(
            "capture-1",
            false,
            false,
            Some("capture-1"),
            true,
            false,
            false
        ));
        assert!(is_window_reclaim_eligible(
            "capture-1",
            false,
            false,
            None,
            true,
            false,
            false
        ));
        // 截图繁忙或可见时，即使 primary_capture_reclaimable = true 也严禁回收
        assert!(!is_window_reclaim_eligible(
            "capture-1",
            false,
            true,
            Some("capture-1"),
            true,
            false,
            false
        ));
        assert!(!is_window_reclaim_eligible(
            "capture-1",
            true,
            false,
            Some("capture-1"),
            true,
            false,
            false
        ));

        // keep_alive（primary_capture_reclaimable = false）：主屏遮罩受保护，副屏遮罩仍可回收
        assert!(!is_window_reclaim_eligible(
            "capture-1",
            false,
            false,
            Some("capture-1"),
            false,
            false,
            false
        ));
        assert!(is_window_reclaim_eligible(
            "capture-2",
            false,
            false,
            Some("capture-1"),
            false,
            false,
            false
        ));
    }
}
