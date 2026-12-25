//! 藏起来的窗口让网页省内存。
//!
//! WebView2 不会自己察觉宿主窗口被藏起来了：Tauri 的 `hide()` 和我们自己的 `ShowWindow` 只藏窗口，
//! 网页照样当自己在前台，渲染进程按"可见"留着画面缓冲和各种缓存。这里给窗口挂一层子类，
//! 窗口藏够 [`IDLE_AFTER`] 就告诉 WebView2"不可见"（`IsVisible = false`）并把内存目标降到 Low，
//! 让它丢掉画面、压缩缓存；窗口要显示时（`WM_WINDOWPOSCHANGING` 带 `SWP_SHOWWINDOW`，
//! 比真正上屏早一步）立刻恢复。
//!
//! 不马上降：刚藏起来的页面常常还有收尾（关闭动画之后复位状态、等一两帧），网页不可见时
//! `requestAnimationFrame` 停、定时器被压到一秒一次，收尾会拖到下次显示才跑完。

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use tauri::{AppHandle, Manager, WebviewWindow};
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2Controller, ICoreWebView2Environment13, ICoreWebView2FrameInfo2,
    ICoreWebView2ProcessExtendedInfoCollection, ICoreWebView2_19, ICoreWebView2_2,
    ICoreWebView2_20, ICoreWebView2_3, COREWEBVIEW2_FRAME_KIND,
    COREWEBVIEW2_FRAME_KIND_MAIN_FRAME, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL, COREWEBVIEW2_PERMISSION_KIND_MICROPHONE,
    COREWEBVIEW2_PERMISSION_STATE_ALLOW, COREWEBVIEW2_PROCESS_KIND,
    COREWEBVIEW2_PROCESS_KIND_BROWSER, COREWEBVIEW2_PROCESS_KIND_GPU,
    COREWEBVIEW2_PROCESS_KIND_PPAPI_BROKER, COREWEBVIEW2_PROCESS_KIND_PPAPI_PLUGIN,
    COREWEBVIEW2_PROCESS_KIND_RENDERER, COREWEBVIEW2_PROCESS_KIND_UTILITY,
};
use webview2_com::{
    GetProcessExtendedInfosCompletedHandler, PermissionRequestedEventHandler,
    TrySuspendCompletedHandler,
};
use windows::core::{Interface, BOOL};
use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::ProcessStatus::{
    K32EmptyWorkingSet, K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS,
    PROCESS_MEMORY_COUNTERS_EX, PROCESS_MEMORY_COUNTERS_EX2,
};
use windows::Win32::System::Threading::{
    GetCurrentProcess, OpenProcess, TerminateProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    PROCESS_TERMINATE, PROCESS_VM_READ,
};
use windows::Win32::UI::Shell::{
    DefSubclassProc, GetWindowSubclass, RemoveWindowSubclass, SetWindowSubclass,
};
use windows::Win32::UI::WindowsAndMessaging::{
    IsIconic, IsWindowVisible, KillTimer, SetTimer, SIZE_MAXIMIZED, SIZE_MINIMIZED, SIZE_RESTORED,
    SWP_HIDEWINDOW, SWP_SHOWWINDOW, WINDOWPOS, WM_NCDESTROY, WM_SIZE, WM_TIMER,
    WM_WINDOWPOSCHANGED, WM_WINDOWPOSCHANGING,
};

use crate::platform::types::{ProcessMemoryBytes, WebviewInventory, WebviewProcessEntry};

/// 子类 id，也拿来当定时器 id（定时器 id 只在这个窗口里唯一就行）
const ID: usize = 0x5744_4C45; // "WDLE"
/// 藏了这么久还没再显示，才让网页进入省内存状态
const IDLE_AFTER: Duration = Duration::from_secs(8);

/// 当前处于低内存/省电目标状态的窗口标签集合（供内存诊断只读展示）。
static LOW_MEMORY_WINDOWS: Mutex<Option<HashSet<String>>> = Mutex::new(None);

fn mark_low_memory(label: &str, low: bool) {
    let mut guard = LOW_MEMORY_WINDOWS.lock();
    let set = guard.get_or_insert_with(HashSet::new);
    if low {
        set.insert(label.to_string());
    } else {
        set.remove(label);
    }
}

pub fn is_window_low_memory(label: &str) -> bool {
    LOW_MEMORY_WINDOWS
        .lock()
        .as_ref()
        .is_some_and(|s| s.contains(label))
}

/// 窗口省内存与 `TrySuspend` 6 态状态机（UI 线程实例表弱引用句柄，绝不把裸指针传给异步 COM 回调）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum IdlePhase {
    Active,
    Hidden,
    Suspending,
    Suspended,
    Resuming,
}

static NEXT_INSTANCE_ID: AtomicU64 = AtomicU64::new(1);

struct IdleEntry {
    label: String,
    controller: ICoreWebView2Controller,
    webview_mem: Option<ICoreWebView2_19>,
    webview_suspend: Option<ICoreWebView2_3>,
    phase: IdlePhase,
    /// `Suspending` 期间若窗口被重新显示，记下补偿恢复意图；待 `TrySuspendCompletedHandler` 回到 UI 线程时立刻 `Resume()`
    want_resume: bool,
    suspend_gen: u64,
    /// `Suspending` 期间调用 `wake()` 暂存的唤醒回调：待 `TrySuspendCompletedHandler` 补完 `Resume()` 后立即执行
    on_resumed: Option<Box<dyn FnOnce()>>,
}

thread_local! {
    static IDLE_REGISTRY: RefCell<HashMap<u64, IdleEntry>> = RefCell::new(HashMap::new());
    /// 未挂子类窗口（极早期停靠的遮罩）使用的 UI 线程代次表，防止异步 TrySuspend 回调与唤醒竞态
    static PARK_SUSPEND_GEN: RefCell<HashMap<String, u64>> = RefCell::new(HashMap::new());
}

fn next_wake_phase(prev: IdlePhase) -> (IdlePhase, bool) {
    match prev {
        IdlePhase::Suspending | IdlePhase::Resuming => (IdlePhase::Resuming, true),
        IdlePhase::Active | IdlePhase::Hidden | IdlePhase::Suspended => (IdlePhase::Active, false),
    }
}

fn transition_to_active(id: u64) {
    IDLE_REGISTRY.with(|reg| {
        let mut map = reg.borrow_mut();
        let Some(entry) = map.get_mut(&id) else {
            return;
        };
        let prev = entry.phase;
        if prev == IdlePhase::Active {
            return;
        }
        entry.suspend_gen = entry.suspend_gen.wrapping_add(1);
        mark_low_memory(&entry.label, false);
        crate::web_watch::clear(&entry.label);
        let (next_phase, want_resume) = next_wake_phase(prev);
        // SAFETY: 均在 UI 线程调用，COM 接口由 `IdleEntry` 持有。
        unsafe {
            if prev == IdlePhase::Suspended {
                if let Some(ref w3) = entry.webview_suspend {
                    let _ = w3.Resume();
                }
            }
            entry.want_resume = want_resume;
            entry.phase = next_phase;
            if let Some(ref w19) = entry.webview_mem {
                let _ = w19.SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL);
            }
            let _ = entry.controller.SetIsVisible(true);
        }
    });
}

fn transition_to_hidden(id: u64) {
    IDLE_REGISTRY.with(|reg| {
        let mut map = reg.borrow_mut();
        if let Some(entry) = map.get_mut(&id) {
            if entry.phase == IdlePhase::Active {
                entry.phase = IdlePhase::Hidden;
            }
            crate::web_watch::clear(&entry.label);
        }
    });
}

fn begin_suspend(id: u64) {
    // 提取需要发起异步调用的 COM 句柄，避免在 COM 同步回调中重入 `RefCell::borrow_mut()`
    let task: Option<(ICoreWebView2_3, u64)> = IDLE_REGISTRY.with(|reg| {
        let mut map = reg.borrow_mut();
        let entry = map.get_mut(&id)?;
        if matches!(entry.phase, IdlePhase::Suspending | IdlePhase::Suspended) {
            return None;
        }
        entry.suspend_gen = entry.suspend_gen.wrapping_add(1);
        let gen = entry.suspend_gen;
        entry.want_resume = false;
        mark_low_memory(&entry.label, true);
        crate::web_watch::clear(&entry.label);
        // SAFETY: UI 线程调用；先置不可见再降内存目标，随后若支持 ICoreWebView2_3 则发起异步 TrySuspend。
        unsafe {
            let _ = entry.controller.SetIsVisible(false);
            if let Some(ref w19) = entry.webview_mem {
                let _ = w19.SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW);
            }
        }
        if let Some(ref w3) = entry.webview_suspend {
            entry.phase = IdlePhase::Suspending;
            Some((w3.clone(), gen))
        } else {
            entry.phase = IdlePhase::Suspended;
            None
        }
    });

    if let Some((w3, gen)) = task {
        let handler = TrySuspendCompletedHandler::create(Box::new(move |result, succeeded| {
            let ok = result.is_ok() && succeeded;
            let on_resumed = IDLE_REGISTRY.with(|reg| {
                let mut map = reg.borrow_mut();
                let Some(entry) = map.get_mut(&id) else {
                    // 窗口已在 TrySuspend 期间销毁：安全忽略，绝无 UAF
                    return None;
                };
                if entry.want_resume || entry.suspend_gen != gen || entry.phase == IdlePhase::Resuming {
                    if ok {
                        // SAFETY: 窗口在 TrySuspend 期间已被唤醒，立刻做补偿 Resume()
                        unsafe {
                            if let Some(ref w) = entry.webview_suspend {
                                let _ = w.Resume();
                            }
                            if let Some(ref w19) = entry.webview_mem {
                                let _ = w19.SetMemoryUsageTargetLevel(
                                    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
                                );
                            }
                            let _ = entry.controller.SetIsVisible(true);
                        }
                    }
                    entry.want_resume = false;
                    entry.phase = IdlePhase::Active;
                    mark_low_memory(&entry.label, false);
                    return entry.on_resumed.take();
                } else if ok {
                    entry.phase = IdlePhase::Suspended;
                } else {
                    // TrySuspend 被拒（如正在播音/页面忙）：保持 IsVisible=false + LOW 内存，记回 Hidden 即可
                    entry.phase = IdlePhase::Hidden;
                }
                None
            });
            if let Some(cb) = on_resumed {
                cb();
            }
            Ok(())
        }));
        // SAFETY: UI 线程发起异步 TrySuspend；若同步报错则立刻回落到 Hidden（若期间已被唤醒则恢复 Active 并执行回调）。
        if unsafe { w3.TrySuspend(&handler) }.is_err() {
            let on_resumed = IDLE_REGISTRY.with(|reg| {
                let mut map = reg.borrow_mut();
                let entry = map.get_mut(&id)?;
                if entry.want_resume || entry.phase == IdlePhase::Resuming {
                    entry.want_resume = false;
                    entry.phase = IdlePhase::Active;
                    mark_low_memory(&entry.label, false);
                    return entry.on_resumed.take();
                }
                if entry.phase == IdlePhase::Suspending && entry.suspend_gen == gen {
                    entry.phase = IdlePhase::Hidden;
                }
                None
            });
            if let Some(cb) = on_resumed {
                cb();
            }
        }
    }
}

fn destroy_entry(id: u64) {
    IDLE_REGISTRY.with(|reg| {
        if let Some(entry) = reg.borrow_mut().remove(&id) {
            mark_low_memory(&entry.label, false);
            crate::web_watch::clear(&entry.label);
        }
    });
}

/// 自动放行本机便签窗口的 WebView2 麦克风权限请求，避免无边框贴纸窗弹出系统浏览器权限条或静默拒绝。
pub fn allow_microphone(window: &WebviewWindow) {
    let _ = window.with_webview(move |webview| {
        // SAFETY: 回调在事件循环 UI 线程执行，CoreWebView2 句柄存活。
        unsafe {
            if let Ok(core) = webview.controller().CoreWebView2() {
                let handler = PermissionRequestedEventHandler::create(Box::new(
                    |_sender, args| {
                        if let Some(args) = args {
                            let mut kind = Default::default();
                            if args.PermissionKind(&mut kind).is_ok()
                                && kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE
                            {
                                let _ = args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW);
                            }
                        }
                        Ok(())
                    },
                ));
                let mut token = 0i64;
                let _ = core.add_PermissionRequested(&handler, &mut token);
            }
        }
    });
}

/// 仅调整网页的内存目标（`LOW` / `NORMAL`），绝不改变 `IsVisible` 或发起 `TrySuspend`。
/// 供可见窗口（如灵动岛 `IslandView` 12 秒收起闲置）安全降内存，不隐藏也不冻结页面（P1-1）。
pub fn set_memory_low(window: &WebviewWindow, low: bool) {
    let label = window.label().to_string();
    mark_low_memory(&label, low);
    let level = if low {
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
    } else {
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
    };
    let _ = window.with_webview(move |webview| {
        // SAFETY: 在事件循环线程上，controller 是这个窗口存活的 WebView2 控制器。
        unsafe {
            if let Ok(core) = webview.controller().CoreWebView2() {
                if let Ok(w19) = core.cast::<ICoreWebView2_19>() {
                    let _ = w19.SetMemoryUsageTargetLevel(level);
                }
            }
        }
    });
}

/// 隐藏态截图遮罩专用停靠/唤醒挂起通道（仅由 `effects::park_overlay` / `unpark_overlay` 调用，P1-1）：
/// - `suspend = true` 前在 UI 线程实查 `!IsWindowVisible(hwnd)`，绝不对任何可见窗口调用 `SetIsVisible(false)` / `TrySuspend`；
/// - 优先复用 `IDLE_REGISTRY` 的 6 态状态机（`begin_suspend` / `transition_to_active`），避免与 `WM_WINDOWPOSCHANGING` 冲突；
/// - 若窗口尚未挂子类则回退到 UI 线程 `PARK_SUSPEND_GEN` 代次守卫，确保唤醒时可靠补偿 `Resume()`。
pub fn park_suspend_overlay(window: &WebviewWindow, suspend: bool) {
    let Ok(hwnd) = window.hwnd() else { return };
    let hwnd_raw = hwnd.0 as isize;
    let label = window.label().to_string();
    crate::web_watch::clear(&label);
    let _ = window.with_webview(move |webview| {
        let hwnd = HWND(hwnd_raw as *mut _);
        // SAFETY: 在窗口所在 UI 线程查询子类与窗口可见态。
        unsafe {
            let mut existing = 0usize;
            if GetWindowSubclass(hwnd, Some(proc), ID, Some(&mut existing)).as_bool() {
                let instance_id = existing as u64;
                let _ = KillTimer(Some(hwnd), ID);
                if suspend {
                    if !IsWindowVisible(hwnd).as_bool() {
                        begin_suspend(instance_id);
                    }
                } else {
                    transition_to_active(instance_id);
                }
                return;
            }

            // 尚未挂子类时的兜底路径（如极早期预热停靠）：严格以 UI 线程代次守卫 TrySuspend/Resume
            let gen = PARK_SUSPEND_GEN.with(|m| {
                let mut map = m.borrow_mut();
                let entry = map.entry(label.clone()).or_insert(0);
                *entry = entry.wrapping_add(1);
                *entry
            });
            let controller = webview.controller();
            let Ok(core) = controller.CoreWebView2() else {
                return;
            };
            if !suspend {
                mark_low_memory(&label, false);
                if let Ok(w3) = core.cast::<ICoreWebView2_3>() {
                    let _ = w3.Resume();
                }
                if let Ok(w19) = core.cast::<ICoreWebView2_19>() {
                    let _ = w19.SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL);
                }
                let _ = controller.SetIsVisible(true);
                return;
            }
            if IsWindowVisible(hwnd).as_bool() {
                return;
            }
            mark_low_memory(&label, true);
            let _ = controller.SetIsVisible(false);
            if let Ok(w19) = core.cast::<ICoreWebView2_19>() {
                let _ = w19.SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW);
            }
            if let Ok(w3) = core.cast::<ICoreWebView2_3>() {
                let lbl = label.clone();
                let w3_cb = w3.clone();
                let ctrl_cb = controller.clone();
                let w19_cb = core.cast::<ICoreWebView2_19>().ok();
                let handler = TrySuspendCompletedHandler::create(Box::new(move |result, succeeded| {
                    let stale = PARK_SUSPEND_GEN.with(|m| m.borrow().get(&lbl).copied() != Some(gen));
                    if result.is_ok() && succeeded && stale {
                        let _ = w3_cb.Resume();
                        if let Some(ref w19) = w19_cb {
                            let _ = w19.SetMemoryUsageTargetLevel(
                                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
                            );
                        }
                        let _ = ctrl_cb.SetIsVisible(true);
                    }
                    Ok(())
                }));
                let _ = w3.TrySuspend(&handler);
            }
        }
    });
}

/// 主动唤醒仍处于隐藏态但需立即执行 JS 的窗口（例如 `popmenu` 需先渲染测量再 `show()`）。
///
/// 若窗口已被 `TrySuspend` 挂起，本函数同步 `Resume()`、`SetIsVisible(true)` 并恢复正常内存目标后立刻执行 `on_active`；
/// 若 `TrySuspend` 仍在异步在途（`Suspending` / `Resuming`），则暂存 `on_active`，待 `TrySuspendCompletedHandler`
/// 完成补偿 `Resume()` 后立即回调。**只能在 UI 线程调用。**
pub fn wake(window: &WebviewWindow, on_active: Box<dyn FnOnce()>) {
    let Ok(hwnd) = window.hwnd() else {
        on_active();
        return;
    };
    let mut existing = 0usize;
    // SAFETY: 在窗口所在 UI 线程查询 `WDLE` 子类句柄。
    let tracked = unsafe { GetWindowSubclass(hwnd, Some(proc), ID, Some(&mut existing)).as_bool() };
    if !tracked {
        on_active();
        return;
    }
    let instance_id = existing as u64;
    // SAFETY: 取消已武装的 8 秒闲置挂起定时器，防止刚唤醒就落入挂起。
    unsafe {
        let _ = KillTimer(Some(hwnd), ID);
    }
    transition_to_active(instance_id);
    let immediate = IDLE_REGISTRY.with(|reg| {
        let mut map = reg.borrow_mut();
        let Some(entry) = map.get_mut(&instance_id) else {
            return Some(on_active);
        };
        if entry.phase == IdlePhase::Resuming {
            entry.on_resumed = Some(on_active);
            None
        } else {
            Some(on_active)
        }
    });
    if let Some(cb) = immediate {
        cb();
    }
}

/// 给窗口挂上（页面每次开始加载都会调，已经挂过就什么都不做）。
pub fn track(window: &WebviewWindow) {
    let Ok(hwnd) = window.hwnd() else { return };
    let hwnd = hwnd.0 as isize;
    let label = window.label().to_string();
    let _ = window.with_webview(move |webview| {
        let hwnd = HWND(hwnd as *mut _);
        let mut existing = 0usize;
        // SAFETY: 在窗口所在的 UI 线程（with_webview 的回调就在事件循环线程上）查询本窗口的子类。
        if unsafe { GetWindowSubclass(hwnd, Some(proc), ID, Some(&mut existing)) }.as_bool() {
            return;
        }
        let controller = webview.controller();
        // SAFETY: controller 是这个窗口存活的 WebView2 控制器。
        let core = unsafe { controller.CoreWebView2() }.ok();
        let webview_mem = core
            .as_ref()
            .and_then(|w| w.cast::<ICoreWebView2_19>().ok());
        let webview_suspend = core.and_then(|w| w.cast::<ICoreWebView2_3>().ok());
        let instance_id = NEXT_INSTANCE_ID.fetch_add(1, Ordering::Relaxed);
        IDLE_REGISTRY.with(|reg| {
            reg.borrow_mut().insert(
                instance_id,
                IdleEntry {
                    label,
                    controller,
                    webview_mem,
                    webview_suspend,
                    phase: IdlePhase::Active,
                    want_resume: false,
                    suspend_gen: 0,
                    on_resumed: None,
                },
            );
        });
        // SAFETY: 同一线程；子类仅保存纯整数 `instance_id`，绝不持有裸指针，WM_NCDESTROY 时从表里摘除。
        if !unsafe { SetWindowSubclass(hwnd, Some(proc), ID, instance_id as usize) }.as_bool() {
            destroy_entry(instance_id);
            tracing::debug!("挂窗口子类失败，藏起来的窗口不会省内存");
        }
    });
}

unsafe extern "system" fn proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _id: usize,
    data: usize,
) -> LRESULT {
    let instance_id = data as u64;
    match msg {
        WM_WINDOWPOSCHANGING => {
            // SAFETY: 这两条消息的 lparam 是系统给的 WINDOWPOS
            let flags = unsafe { (*(lparam.0 as *const WINDOWPOS)).flags };
            if flags.contains(SWP_SHOWWINDOW) {
                // SAFETY: 本窗口的定时器
                let _ = unsafe { KillTimer(Some(hwnd), ID) };
                transition_to_active(instance_id);
            }
        }
        WM_WINDOWPOSCHANGED => {
            // SAFETY: 同上
            let flags = unsafe { (*(lparam.0 as *const WINDOWPOS)).flags };
            if flags.contains(SWP_HIDEWINDOW) {
                transition_to_hidden(instance_id);
                // SAFETY: 本窗口的定时器；同一个 id 再设只是重新计时
                unsafe { SetTimer(Some(hwnd), ID, IDLE_AFTER.as_millis() as u32, None) };
            }
        }
        WM_SIZE => {
            // 最小化到任务栏同样视为不可见：保留任务栏窗口壳不销毁，但 8 秒后切入 LOW 内存并 TrySuspend，
            // 从任务栏还原（SIZE_RESTORED / SIZE_MAXIMIZED）时立刻唤醒恢复正常渲染。
            if wparam.0 == SIZE_MINIMIZED as usize {
                transition_to_hidden(instance_id);
                // SAFETY: 本窗口的定时器
                unsafe { SetTimer(Some(hwnd), ID, IDLE_AFTER.as_millis() as u32, None) };
            } else if (wparam.0 == SIZE_RESTORED as usize || wparam.0 == SIZE_MAXIMIZED as usize)
                && unsafe { IsWindowVisible(hwnd).as_bool() }
            {
                // SAFETY: 仅在窗口处于可见态（从任务栏还原/最大化）时唤醒，避免隐藏窗调尺寸误取消挂起定时
                let _ = unsafe { KillTimer(Some(hwnd), ID) };
                transition_to_active(instance_id);
            }
        }
        WM_TIMER if wparam.0 == ID => {
            // SAFETY: 本窗口
            unsafe {
                let _ = KillTimer(Some(hwnd), ID);
                if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
                    begin_suspend(instance_id);
                }
            }
            return LRESULT(0);
        }
        WM_NCDESTROY => {
            // SAFETY: 窗口要没了：摘掉子类、从 UI 实例表移除（在途 TrySuspend 回调找不到该 id 会安全跳过）
            unsafe {
                let _ = KillTimer(Some(hwnd), ID);
                let _ = RemoveWindowSubclass(hwnd, Some(proc), ID);
                destroy_entry(instance_id);
                return DefSubclassProc(hwnd, msg, wparam, lparam);
            }
        }
        _ => {}
    }
    // SAFETY: 原样交给下一层窗口过程。
    unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
}

struct KillGateState {
    timed_out: bool,
    done: Option<bool>,
}

/// 异步终止渲染进程的严格互斥协调器（P1-A）：
/// `do_terminate()` 与超时收尾 `resolve_after_timeout()` 共享同一把短临界区互斥锁，
/// 彻底消除"回调已进入提交阶段、主调方超时后提前执行 reload() 与 TerminateProcess 重叠"的竞态。
struct KillCommitGate {
    state: Mutex<KillGateState>,
}

impl KillCommitGate {
    fn new() -> Self {
        Self {
            state: Mutex::new(KillGateState {
                timed_out: false,
                done: None,
            }),
        }
    }

    fn is_timed_out(&self) -> bool {
        self.state.lock().timed_out
    }

    /// 回调端在真正执行 `terminate(pid)` 前调用：持锁验证未超时、未完成且窗口代次未变化，
    /// 在同一临界区内完成 `do_terminate()` 并记录结果，确保绝不与主调方备用 `reload()` 重叠。
    fn try_commit<G, F>(&self, gen_still_valid: G, do_terminate: F) -> bool
    where
        G: Fn() -> bool,
        F: FnOnce() -> bool,
    {
        let mut st = self.state.lock();
        if st.timed_out || st.done.is_some() || !gen_still_valid() {
            return false;
        }
        let killed = do_terminate();
        st.done = Some(killed);
        killed
    }

    /// 调用端 2 秒等待超时后调用：
    /// - 若回调尚未进入 `try_commit`：置 `timed_out = true` 并返回 `false`（迟到回调绝不再调用 `terminate`）；
    /// - 若回调正在执行 `try_commit`：互斥等待 `do_terminate()` 完成并返回其精确结果（绝不与 `reload()` 重叠）。
    fn resolve_after_timeout(&self) -> bool {
        let mut st = self.state.lock();
        if let Some(killed) = st.done {
            return killed;
        }
        st.timed_out = true;
        false
    }
}

/// 结束这个窗口的网页（渲染）进程。页面卡在死循环里时光重新加载没用：WebView2 要先等旧页面卸载，
/// 卡住的页面永远轮不到，实测重新加载后 30 秒还卡着。每个窗口各有一个渲染进程（同源的几个窗口也是
/// 分开的，实测），按窗口主框架的编号找到它再结束。结束后页面停在"崩溃"状态，由调用方重新加载。
///
/// **别在 UI 线程调**：要到 UI 线程上问 WebView2、等它回话，最多等 2 秒。
/// 若 2 秒超时已退回 reload，或窗口代次已发生外部变化，通过互斥协调器禁止迟到的 COM 回调与 `reload()` 重叠（P1-A）。
pub fn kill_renderer(window: &WebviewWindow, expected_gen: Option<u64>) -> bool {
    let label = window.label().to_string();
    if !crate::web_watch::is_gen_current(&label, expected_gen) {
        return false;
    }

    let (tx, rx) = std::sync::mpsc::channel::<bool>();
    let gate = Arc::new(KillCommitGate::new());
    let gate_cb = Arc::clone(&gate);
    let label_ui = label.clone();
    let sent = window.with_webview(move |webview| {
        if gate_cb.is_timed_out() || !crate::web_watch::is_gen_current(&label_ui, expected_gen) {
            let _ = tx.send(false);
            return;
        }
        let reply = tx.clone();
        let label_cb = label_ui.clone();
        let gate_inner = Arc::clone(&gate_cb);
        // SAFETY: 在事件循环线程上，controller 是这个窗口存活的 WebView2 控制器。
        let started = unsafe {
            (|| -> windows::core::Result<()> {
                let core = webview.controller().CoreWebView2()?;
                let mut frame = 0u32;
                core.cast::<ICoreWebView2_20>()?.FrameId(&mut frame)?;
                let env = core
                    .cast::<ICoreWebView2_2>()?
                    .Environment()?
                    .cast::<ICoreWebView2Environment13>()?;
                let handler = GetProcessExtendedInfosCompletedHandler::create(Box::new(
                    move |result, list| {
                        if gate_inner.is_timed_out()
                            || !crate::web_watch::is_gen_current(&label_cb, expected_gen)
                        {
                            let _ = reply.send(false);
                            return Ok(());
                        }
                        let pid = result.ok().and(list).and_then(|l| renderer_of(&l, frame));
                        tracing::debug!(frame, ?pid, "找卡死页面的网页进程");
                        let killed = if let Some(pid) = pid {
                            gate_inner.try_commit(
                                || crate::web_watch::is_gen_current(&label_cb, expected_gen),
                                || terminate(pid),
                            )
                        } else {
                            false
                        };
                        let _ = reply.send(killed);
                        Ok(())
                    },
                ));
                env.GetProcessExtendedInfos(&handler)
            })()
        };
        if started.is_err() {
            let _ = tx.send(false);
        }
    });
    if sent.is_err() {
        return false;
    }
    match rx.recv_timeout(Duration::from_secs(2)) {
        Ok(killed) => killed,
        Err(_) => gate.resolve_after_timeout(),
    }
}

/// 哪个渲染进程装着这个主框架。找到不止一个（理论上编号不该重）、共享进程或枚举过程发生任意 COM 错误时
/// 一律 fail-closed 返回 `None`（退回安全 reload，绝不误杀兄弟窗口，P1-4）。
fn renderer_of(list: &ICoreWebView2ProcessExtendedInfoCollection, frame: u32) -> Option<u32> {
    let mut found = None;
    // SAFETY: 在 WebView2 回调里（UI 线程），集合和里面的对象都有效。
    unsafe {
        let mut n = 0u32;
        list.Count(&mut n).ok()?;
        for i in 0..n {
            let Ok(info) = list.GetValueAtIndex(i) else { continue };
            let Ok(process) = info.ProcessInfo() else { continue };
            let mut kind = COREWEBVIEW2_PROCESS_KIND::default();
            if process.Kind(&mut kind).is_err() || kind != COREWEBVIEW2_PROCESS_KIND_RENDERER {
                continue;
            }
            // 集合要一直拿着：WebView2 的迭代器不替集合续命，集合一放掉迭代器就指向释放了的内存（实测直接崩）
            let Ok(frames) = info.AssociatedFrameInfos() else { continue };
            let Ok(it) = frames.GetIterator() else { continue };
            let mut matched = false;
            let mut main_frames = 0u32;
            let mut uncertain = false;
            loop {
                let mut has = BOOL(0);
                if it.HasCurrent(&mut has).is_err() {
                    uncertain = true;
                    break;
                }
                if !has.as_bool() {
                    break;
                }
                match it
                    .GetCurrent()
                    .and_then(|f| f.cast::<ICoreWebView2FrameInfo2>())
                {
                    Ok(f) => {
                        let mut id = 0u32;
                        let mut fk = COREWEBVIEW2_FRAME_KIND::default();
                        if f.FrameId(&mut id).is_ok() && f.FrameKind(&mut fk).is_ok() {
                            if fk == COREWEBVIEW2_FRAME_KIND_MAIN_FRAME {
                                main_frames += 1;
                                if id == frame {
                                    matched = true;
                                }
                            }
                        } else {
                            uncertain = true;
                        }
                    }
                    Err(_) => {
                        uncertain = true;
                    }
                }
                let mut moved = BOOL(0);
                if it.MoveNext(&mut moved).is_err() {
                    uncertain = true;
                    break;
                }
                if !moved.as_bool() {
                    break;
                }
            }
            if matched {
                // 若多个窗口共享同一渲染进程，或枚举过程存在不确定错误，严禁强杀进程，退回仅 reload
                if uncertain || main_frames != 1 {
                    tracing::warn!(
                        frame,
                        main_frames,
                        uncertain,
                        "卡死窗口共享渲染进程或帧枚举不完整，跳过 TerminateProcess 改用 reload"
                    );
                    return None;
                }
                let mut pid = 0i32;
                process.ProcessId(&mut pid).ok()?;
                if found.is_some() {
                    return None;
                }
                found = u32::try_from(pid).ok();
            }
        }
    }
    found
}

fn terminate(pid: u32) -> bool {
    // SAFETY: 打开、结束、关掉句柄，句柄只在这里用。
    unsafe {
        let Ok(handle) = OpenProcess(PROCESS_TERMINATE, false, pid) else { return false };
        let ok = TerminateProcess(handle, 1).is_ok();
        let _ = CloseHandle(handle);
        ok
    }
}

/// 读取指定 PID 的内存占用（私有工作集、常驻工作集与私有提交量）。进程已退出或权限不足时返回 `None`。
pub fn process_memory(pid: u32) -> Option<ProcessMemoryBytes> {
    if pid == 0 {
        return None;
    }
    // SAFETY: 仅查询进程内存计数并立即关闭句柄。
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, false, pid)
            .or_else(|_| OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid))
            .ok()?;
        let mut pmc2 = PROCESS_MEMORY_COUNTERS_EX2::default();
        let cb2 = std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX2>() as u32;
        pmc2.cb = cb2;
        if K32GetProcessMemoryInfo(
            handle,
            (&mut pmc2 as *mut PROCESS_MEMORY_COUNTERS_EX2).cast::<PROCESS_MEMORY_COUNTERS>(),
            cb2,
        )
        .as_bool()
        {
            let _ = CloseHandle(handle);
            return Some(ProcessMemoryBytes {
                working_set_bytes: pmc2.WorkingSetSize as u64,
                private_bytes: pmc2.PrivateUsage as u64,
                private_working_set_bytes: Some(pmc2.PrivateWorkingSetSize as u64),
            });
        }
        let mut pmc = PROCESS_MEMORY_COUNTERS_EX::default();
        let cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32;
        pmc.cb = cb;
        let ok = K32GetProcessMemoryInfo(
            handle,
            (&mut pmc as *mut PROCESS_MEMORY_COUNTERS_EX).cast::<PROCESS_MEMORY_COUNTERS>(),
            cb,
        )
        .as_bool();
        let _ = CloseHandle(handle);
        if !ok {
            return None;
        }
        Some(ProcessMemoryBytes {
            working_set_bytes: pmc.WorkingSetSize as u64,
            private_bytes: pmc.PrivateUsage as u64,
            private_working_set_bytes: None,
        })
    }
}

/// 提示 Windows 将当前宿主进程中闲置已释放的物理页移出工作集，降低常驻 Working Set。
pub fn trim_process_memory() {
    // SAFETY: GetCurrentProcess() 返回当前进程伪句柄，无需关闭；K32EmptyWorkingSet 仅修剪工作集，不影响堆内存正确性。
    unsafe {
        let _ = K32EmptyWorkingSet(GetCurrentProcess());
    }
}

fn process_kind_name(kind: COREWEBVIEW2_PROCESS_KIND) -> &'static str {
    if kind == COREWEBVIEW2_PROCESS_KIND_BROWSER {
        "browser"
    } else if kind == COREWEBVIEW2_PROCESS_KIND_RENDERER {
        "renderer"
    } else if kind == COREWEBVIEW2_PROCESS_KIND_GPU {
        "gpu"
    } else if kind == COREWEBVIEW2_PROCESS_KIND_UTILITY {
        "utility"
    } else if kind == COREWEBVIEW2_PROCESS_KIND_PPAPI_PLUGIN
        || kind == COREWEBVIEW2_PROCESS_KIND_PPAPI_BROKER
    {
        "ppapi"
    } else {
        "other"
    }
}

fn collect_processes_from_list(
    list: &ICoreWebView2ProcessExtendedInfoCollection,
) -> Vec<WebviewProcessEntry> {
    let mut out = Vec::new();
    // SAFETY: 在 WebView2 COM 回调内遍历集合；遍历期间保持 `frames` 集合存活防止迭代器悬空。
    unsafe {
        let mut n = 0u32;
        if list.Count(&mut n).is_err() {
            return out;
        }
        for i in 0..n {
            let Ok(info) = list.GetValueAtIndex(i) else { continue };
            let Ok(process) = info.ProcessInfo() else { continue };
            let mut pid_i32 = 0i32;
            if process.ProcessId(&mut pid_i32).is_err() {
                continue;
            }
            let Ok(pid) = u32::try_from(pid_i32) else { continue };
            let mut kind = COREWEBVIEW2_PROCESS_KIND::default();
            let kind_str = if process.Kind(&mut kind).is_ok() {
                process_kind_name(kind)
            } else {
                "other"
            };
            let mut main_frame_ids = Vec::new();
            if kind_str == "renderer" {
                if let Ok(frames) = info.AssociatedFrameInfos() {
                    if let Ok(it) = frames.GetIterator() {
                        let mut has = BOOL(0);
                        while it.HasCurrent(&mut has).is_ok() && has.as_bool() {
                            if let Ok(f) =
                                it.GetCurrent().and_then(|f| f.cast::<ICoreWebView2FrameInfo2>())
                            {
                                let mut id = 0u32;
                                let mut fk = COREWEBVIEW2_FRAME_KIND::default();
                                if f.FrameId(&mut id).is_ok()
                                    && f.FrameKind(&mut fk).is_ok()
                                    && fk == COREWEBVIEW2_FRAME_KIND_MAIN_FRAME
                                {
                                    main_frame_ids.push(id);
                                }
                            }
                            if it.MoveNext(&mut has).is_err() {
                                break;
                            }
                        }
                    }
                }
            }
            out.push(WebviewProcessEntry {
                pid,
                kind: kind_str.to_string(),
                main_frame_ids,
            });
        }
    }
    out
}

/// 异步盘点所有存活 WebView2 窗口的 `FrameId` 与底层浏览器/GPU/渲染进程（**禁止在 UI 线程调用**）。
pub fn collect_webview_inventory(app: &AppHandle) -> WebviewInventory {
    struct InventoryAcc {
        labels: Vec<String>,
        frames: Mutex<HashMap<String, (Option<u32>, bool)>>,
        seen_envs: Mutex<HashSet<usize>>,
        merged: Mutex<HashMap<u32, WebviewProcessEntry>>,
        any_ok: std::sync::atomic::AtomicBool,
        pending: AtomicUsize,
        tx: Mutex<Option<std::sync::mpsc::Sender<WebviewInventory>>>,
    }

    impl InventoryAcc {
        fn finish_one(&self) {
            if self.pending.fetch_sub(1, Ordering::SeqCst) == 1 {
                let map = self.frames.lock();
                let windows: Vec<(String, Option<u32>, bool)> = self
                    .labels
                    .iter()
                    .map(|l| {
                        let (fid, low) = map
                            .get(l)
                            .copied()
                            .unwrap_or((None, is_window_low_memory(l)));
                        (l.clone(), fid, low)
                    })
                    .collect();
                let processes: Vec<WebviewProcessEntry> =
                    self.merged.lock().values().cloned().collect();
                let supported = self.any_ok.load(Ordering::SeqCst);
                if let Some(tx) = self.tx.lock().take() {
                    let _ = tx.send(WebviewInventory {
                        windows,
                        processes,
                        process_attribution_supported: supported,
                    });
                }
            }
        }
    }

    let (tx, rx) = std::sync::mpsc::channel::<WebviewInventory>();
    let ui = app.clone();
    let scheduled = app.run_on_main_thread(move || {
        let windows_map = ui.webview_windows();
        let mut labels: Vec<String> = windows_map.keys().cloned().collect();
        labels.sort();

        if labels.is_empty() {
            let _ = tx.send(WebviewInventory {
                windows: Vec::new(),
                processes: Vec::new(),
                process_attribution_supported: true,
            });
            return;
        }

        let acc = Arc::new(InventoryAcc {
            labels: labels.clone(),
            frames: Mutex::new(HashMap::new()),
            seen_envs: Mutex::new(HashSet::new()),
            merged: Mutex::new(HashMap::new()),
            any_ok: std::sync::atomic::AtomicBool::new(false),
            // 1 = 外层遍历哨兵，保证至少等所有窗口排队并完成遍历后再汇总发送
            pending: AtomicUsize::new(1),
            tx: Mutex::new(Some(tx)),
        });

        for label in &labels {
            let low = is_window_low_memory(label);
            let Some(window) = windows_map.get(label) else {
                continue;
            };
            acc.pending.fetch_add(1, Ordering::SeqCst);
            let acc_win = Arc::clone(&acc);
            let lbl = label.clone();
            let res = window.with_webview(move |webview| {
                // SAFETY: 已在 UI 线程；在同线程直接读取 FrameId 并在去重后的 Environment13 上发起异步盘点，COM 指针永不跨线程。
                unsafe {
                    if let Ok(core) = webview.controller().CoreWebView2() {
                        let mut fid = 0u32;
                        let frame_id = core
                            .cast::<ICoreWebView2_20>()
                            .ok()
                            .and_then(|c| c.FrameId(&mut fid).ok().map(|()| fid));
                        acc_win.frames.lock().insert(lbl, (frame_id, low));

                        if let Ok(env13) = core
                            .cast::<ICoreWebView2_2>()
                            .and_then(|c| c.Environment())
                            .and_then(|e| e.cast::<ICoreWebView2Environment13>())
                        {
                            let ptr = env13.as_raw() as usize;
                            if acc_win.seen_envs.lock().insert(ptr) {
                                acc_win.pending.fetch_add(1, Ordering::SeqCst);
                                let acc_cb = Arc::clone(&acc_win);
                                let handler = GetProcessExtendedInfosCompletedHandler::create(
                                    Box::new(move |result, list| {
                                        if let Some(list) = result.ok().and(list) {
                                            acc_cb.any_ok.store(true, Ordering::SeqCst);
                                            let entries = collect_processes_from_list(&list);
                                            let mut m = acc_cb.merged.lock();
                                            for entry in entries {
                                                let slot = m
                                                    .entry(entry.pid)
                                                    .or_insert_with(|| WebviewProcessEntry {
                                                        pid: entry.pid,
                                                        kind: entry.kind.clone(),
                                                        main_frame_ids: Vec::new(),
                                                    });
                                                for fid in entry.main_frame_ids {
                                                    if !slot.main_frame_ids.contains(&fid) {
                                                        slot.main_frame_ids.push(fid);
                                                    }
                                                }
                                            }
                                        }
                                        acc_cb.finish_one();
                                        Ok(())
                                    }),
                                );
                                if env13.GetProcessExtendedInfos(&handler).is_err() {
                                    acc_win.finish_one();
                                }
                            }
                        }
                    } else {
                        acc_win.frames.lock().insert(lbl, (None, low));
                    }
                }
                acc_win.finish_one();
            });
            if res.is_err() {
                acc.finish_one();
            }
        }

        acc.finish_one();
    });

    if scheduled.is_err() {
        return WebviewInventory::default();
    }
    rx.recv_timeout(Duration::from_secs(2)).unwrap_or_else(|_| {
        // 超时退化：仍返回当前窗口标签列表，避免设置页卡死或空白
        let mut labels: Vec<String> = app.webview_windows().keys().cloned().collect();
        labels.sort();
        WebviewInventory {
            windows: labels
                .into_iter()
                .map(|l| {
                    let low = is_window_low_memory(&l);
                    (l, None, low)
                })
                .collect(),
            processes: Vec::new(),
            process_attribution_supported: false,
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn p1_a_kill_commit_gate_blocks_late_com_callback_and_serializes_in_flight_commit() {
        use std::sync::atomic::AtomicBool;
        use std::sync::mpsc;

        // 1. 2s COM 超时先抢占 timed_out，迟到的 COM 回调绝不能执行 terminate
        let gate_timeout = KillCommitGate::new();
        assert!(!gate_timeout.resolve_after_timeout());
        let mut terminated = false;
        let killed = gate_timeout.try_commit(
            || true,
            || {
                terminated = true;
                true
            },
        );
        assert!(!killed);
        assert!(!terminated, "timed-out COM callback must never call terminate");

        // 2. 回调到达前窗口代次已变，绝不能执行 terminate
        let gate_stale = KillCommitGate::new();
        let mut terminated_stale = false;
        let killed_stale = gate_stale.try_commit(
            || false,
            || {
                terminated_stale = true;
                true
            },
        );
        assert!(!killed_stale);
        assert!(!terminated_stale, "stale generation must prevent terminate");

        // 3. 回调已进入提交阶段且持续阻塞：超时后的 resolve_after_timeout 必须互斥等待至 terminate 完成，
        //    绝不可在 terminate 仍执行期间提前返回并重叠触发 reload()（P1-A）
        let gate_overlap = Arc::new(KillCommitGate::new());
        let (entered_tx, entered_rx) = mpsc::channel::<()>();
        let (allow_finish_tx, allow_finish_rx) = mpsc::channel::<()>();
        let (resolved_tx, resolved_rx) = mpsc::channel::<bool>();
        let terminate_done = Arc::new(AtomicBool::new(false));

        let g_cb = Arc::clone(&gate_overlap);
        let done_cb = Arc::clone(&terminate_done);
        let cb_thread = std::thread::spawn(move || {
            g_cb.try_commit(
                || true,
                || {
                    let _ = entered_tx.send(());
                    let _ = allow_finish_rx.recv();
                    done_cb.store(true, Ordering::SeqCst);
                    true
                },
            )
        });
        entered_rx.recv_timeout(Duration::from_secs(2)).unwrap();

        let g_caller = Arc::clone(&gate_overlap);
        let caller_thread = std::thread::spawn(move || {
            let res = g_caller.resolve_after_timeout();
            let _ = resolved_tx.send(res);
        });

        // 只要 terminate 尚未结束，调用方绝不可提前返回进入 reload()
        assert!(
            resolved_rx.recv_timeout(Duration::from_millis(80)).is_err(),
            "resolve_after_timeout must stay blocked until in-flight terminate finishes"
        );
        assert!(!terminate_done.load(Ordering::SeqCst));

        // 放行 terminate 结束，调用方随后立刻解除阻塞并拿到精确结果 true
        allow_finish_tx.send(()).unwrap();
        let resolved_killed = resolved_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(terminate_done.load(Ordering::SeqCst));
        assert!(resolved_killed);
        assert!(cb_thread.join().unwrap());
        caller_thread.join().unwrap();
    }

    #[test]
    fn wake_phase_preserves_resuming_while_try_suspend_in_flight() {
        assert_eq!(next_wake_phase(IdlePhase::Hidden), (IdlePhase::Active, false));
        assert_eq!(next_wake_phase(IdlePhase::Suspended), (IdlePhase::Active, false));
        assert_eq!(next_wake_phase(IdlePhase::Suspending), (IdlePhase::Resuming, true));
        // 连续两次唤醒时，若 TrySuspend 仍在途必须继续停在 Resuming，不可提前落回 Active
        assert_eq!(next_wake_phase(IdlePhase::Resuming), (IdlePhase::Resuming, true));
    }
}
