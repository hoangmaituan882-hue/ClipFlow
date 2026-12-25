//! 内存与性能诊断：按唯一 PID 去重汇总 Rust 主进程、本地 OCR/作业子进程、
//! WebView 共享/窗口渲染进程与 9 大功能模块内存占用，并提供定位/关闭/释放/开关动作。
//!
//! 设计要点：
//! - 严格不碰 `tauri::Window::title()` 等可能含敏感信息的窗口标题，仅按窗口 label 归类。
//! - 统一采用 `ProcessMemoryBytes::display_bytes()`（Windows 私有工作集 / macOS phys_footprint），
//!   与系统任务管理器 / 活动监视器口径 1:1 对齐。
//! - 总内存按唯一操作系统 PID 去重累加；多个窗口或模块共享同一渲染器 PID 时只计一次，绝不重复相加。
//! - 无法采集的字节数返回 `None`（前端显示「未知」），不伪装成 `0 B`。

pub mod actions;
pub mod modules;
#[cfg(test)]
mod tests;
mod tools;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::ocr::OcrEngineDiag;
use crate::platform::{JobChildProcess, ProcessMemoryBytes, WebviewInventory};
use crate::{lifecycle, ocr, platform};

pub use actions::{
    close_window, locate_window, reclaim_memory, reclaim_module, toggle_module,
    ModuleActionResult, ReclaimResult, WindowLocateResult,
};
pub use modules::ModuleMemoryBreakdown;

/// 供前端「内存与性能」设置页消费的完整快照。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemorySnapshot {
    pub sampled_at_ms: i64,
    /// 按唯一 PID 去重后的总显示内存（私有工作集优先，字节）；若全部进程均无法采集则为 `None`
    pub total_working_set_bytes: Option<u64>,
    /// 按唯一 PID 去重后的总私有提交量（字节）
    pub total_private_bytes: Option<u64>,
    /// 去重后的活跃进程数
    pub process_count: usize,
    /// 当前平台/运行时是否支持 WebView 进程级归因
    pub webview_attribution_supported: bool,
    /// Rust 主进程占用
    pub main_process: ProcessBreakdown,
    /// 本地 OCR 子进程（RapidOCR / PaddleOCR）
    pub ocr_engines: Vec<OcrEngineBreakdown>,
    /// WebView 共享基础设施进程（Browser / GPU / Utility / 未归属 Renderer / 其他子进程）
    pub webview_shared: Vec<WebviewSharedBreakdown>,
    /// 按 Tauri 窗口归类的 WebView 渲染器列表
    pub windows: Vec<WindowMemoryBreakdown>,
    /// 诚实估算的常驻待机内存（主进程扣除瞬态截图/AI/OCR/公式缓存后，下限保守钳位）
    pub standby_estimate_bytes: Option<u64>,
    /// 9 大功能模块诚实归因明细
    pub modules: Vec<ModuleMemoryBreakdown>,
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
pub(super) struct LiveWindowMeta {
    pub label: String,
    pub visible: bool,
    pub release_left_secs: Option<u64>,
}

#[derive(Clone, Debug)]
pub(super) struct BusyFlags {
    pub capture_busy: bool,
    pub clipboard_busy: bool,
    pub popmenu_busy: bool,
    pub primary_capture_label: Option<String>,
    pub primary_capture_reclaimable: bool,
}

pub(super) fn read_busy_flags(
    app: &AppHandle,
    monitors: &[platform::MonitorInfo],
) -> BusyFlags {
    let st = crate::state::state(app);
    let capture_busy = st.capture.is_busy()
        || st.capture.current().is_some()
        || st.capture.is_nested()
        || st.longshot.is_active()
        || crate::gif_record::is_active()
        || crate::capture::record_prep::is_active();
    let clipboard_busy =
        crate::clipboard::ghost::is_active() || crate::clipboard::peek::is_active();
    let popmenu_busy = crate::popmenu::is_open();
    let primary_capture_label = resolve_primary_capture_label(monitors);
    let primary_capture_reclaimable =
        crate::capture::overlay::effective_memory_mode(app) != "keep_alive";
    BusyFlags {
        capture_busy,
        clipboard_busy,
        popmenu_busy,
        primary_capture_label,
        primary_capture_reclaimable,
    }
}

/// 显式安全白名单判定可主动销毁的隐藏闲置窗口（P1-2）：
/// - 任何可见窗口、主窗口、灵动岛、便签牌组、所有便签编辑器（`notes-editor-*`）、贴图（`pin-*`）、标注/AI 等一律默认不可销毁；
/// - `capture-*` 遮罩：当前无截图/录制活动时，若 `primary_capture_reclaimable` 为 true（非 `keep_alive` 模式）可回收全部隐藏遮罩，
///   否则仅当成功解析到主屏遮罩 `Some(primary)` 时才允许回收非主屏副屏遮罩；
/// - 剪贴板面板仅在无拖拽影子且无悬浮预览时可回收；右键菜单（`popmenu`）仅在未处于打开/测量态时可回收；
/// - 其余仅限显式列举的按需一次性工具窗（`toast`、`ocr`、`translate`、`selbtn`、`spotlight`、`preview`、`notes-manager`、`screen-time` 等）。
pub(super) fn is_window_reclaim_eligible(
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
pub(super) fn resolve_primary_capture_label(monitors: &[platform::MonitorInfo]) -> Option<String> {
    monitors
        .iter()
        .find(|m| m.is_primary)
        .map(|m| crate::capture::overlay::label_for(m.id))
}

/// 采集当前应用的实时内存只读快照（安全可在后台线程调用）。
pub fn snapshot(app: &AppHandle) -> MemorySnapshot {
    let main_pid = std::process::id();
    let ocr_diags = ocr::engine_diagnostics(app);
    let webview_inv = platform::collect_webview_inventory(app);
    let job_children = platform::list_job_children();
    let monitors = platform::list_monitors().unwrap_or_default();
    let modules_ctx = modules::collect_context(app, &monitors);

    let mut live_windows: Vec<LiveWindowMeta> = app
        .webview_windows()
        .into_iter()
        .map(|(label, win)| {
            let visible = platform::is_window_visible(&win);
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
        &job_children,
        &modules_ctx,
        &mut read_mem,
    )
}

/// 纯聚合函数：便于单元测试校验唯一 PID 去重、共享渲染器归因、9 模块拆分与 `None` 未知语义。
#[allow(clippy::too_many_arguments)]
fn aggregate_snapshot<F>(
    sampled_at_ms: i64,
    main_pid: u32,
    ocr_diags: &[OcrEngineDiag],
    webview_inv: &WebviewInventory,
    live_windows: &[LiveWindowMeta],
    job_children: &[JobChildProcess],
    modules_ctx: &modules::ModulesContext,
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

    let mut account_pid = |pid: u32, mem: Option<ProcessMemoryBytes>| -> bool {
        if pid == 0 || !counted_pids.insert(pid) {
            return false;
        }
        if let Some(m) = mem {
            total_ws = total_ws.saturating_add(m.display_bytes());
            total_priv = total_priv.saturating_add(m.private_bytes);
            any_ws = true;
            any_priv = true;
        }
        true
    };

    // 1. Rust 主进程
    let main_mem = read_mem(main_pid);
    account_pid(main_pid, main_mem);
    let main_process = ProcessBreakdown {
        pid: main_pid,
        working_set_bytes: main_mem.map(|m| m.display_bytes()),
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
            working_set_bytes: mem.map(|m| m.display_bytes()),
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
            working_set_bytes: mem.map(|m| m.display_bytes()),
            private_bytes: mem.map(|m| m.private_bytes),
            shared_renderer,
            shared_with,
        });
    }
    windows.sort_by(|a, b| {
        b.working_set_bytes
            .unwrap_or(0)
            .cmp(&a.working_set_bytes.unwrap_or(0))
            .then_with(|| b.visible.cmp(&a.visible))
            .then_with(|| a.label.cmp(&b.label))
    });

    // 4. WebView 共享基础设施进程（Browser / GPU / Utility / 未归属到窗口的 Renderer）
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
            working_set_bytes: mem.map(|m| m.display_bytes()),
            private_bytes: mem.map(|m| m.private_bytes),
        });
    }

    // 5. 扫描作业对象（Job Object）剩余活跃子进程，防止 ffmpeg 等子进程漏计
    let mut capture_children: Vec<modules::CaptureChildProc> = Vec::new();
    for child in job_children {
        if child.pid == 0 {
            continue;
        }
        let mem = read_mem(child.pid);
        if !account_pid(child.pid, mem) {
            continue;
        }
        let lower = child.exe_name.to_ascii_lowercase();
        if lower.contains("ffmpeg") {
            capture_children.push(modules::CaptureChildProc {
                pid: child.pid,
                display_bytes: mem.map(|m| m.display_bytes()),
            });
        } else if seen_shared_pids.insert(child.pid) {
            webview_shared.push(WebviewSharedBreakdown {
                pid: child.pid,
                kind: "other".into(),
                working_set_bytes: mem.map(|m| m.display_bytes()),
                private_bytes: mem.map(|m| m.private_bytes),
            });
        }
    }

    webview_shared.sort_by(|a, b| {
        b.working_set_bytes
            .unwrap_or(0)
            .cmp(&a.working_set_bytes.unwrap_or(0))
            .then_with(|| a.pid.cmp(&b.pid))
    });

    // 6. 聚合 9 大功能模块与常驻待机估算
    let (standby_estimate_bytes, modules) = modules::build_modules(
        &main_process,
        &ocr_engines,
        &webview_shared,
        &windows,
        &capture_children,
        modules_ctx,
    );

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
        standby_estimate_bytes,
        modules,
    }
}

/// 按窗口 label 归类模块名与驻留原因（绝不接触窗口标题文本）。
pub(super) fn classify_window(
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
