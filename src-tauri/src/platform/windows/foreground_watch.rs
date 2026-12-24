//! 多订阅者共享的 Windows 前台窗口切换与前台标题变化监听（`SetWinEventHook`）。
//!
//! - 零轮询：完全由 OS 推送回调，空闲 0% CPU；
//! - 共享单线程消息循环：多个模块（`@软件` 便签触发器、屏幕时间追踪）共享同一个 `WinEvent` 线程，
//!   最后一个 `ForegroundWatchGuard` drop 时自动 `WM_QUIT` + `UnhookWinEvent` 卸载，零常驻残留；
//! - 两个独立 Hook：`EVENT_SYSTEM_FOREGROUND` 与 `EVENT_OBJECT_NAMECHANGE` 分别注册（绝不按位或）；
//!   且不带 `WINEVENT_SKIPOWNPROCESS`，由各订阅者按 `include_own_process` 独立过滤，保证屏幕时间能观测切回 ClipFlow 自身。

use std::cell::Cell;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
use windows::Win32::System::Threading::{GetCurrentProcessId, GetCurrentThreadId};
use windows::Win32::UI::Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK};
use windows::Win32::UI::WindowsAndMessaging::{
    DispatchMessageW, GetForegroundWindow, GetMessageW, GetWindowThreadProcessId, PeekMessageW,
    PostThreadMessageW, TranslateMessage, EVENT_OBJECT_NAMECHANGE, EVENT_SYSTEM_FOREGROUND, MSG,
    PM_NOREMOVE, WINEVENT_OUTOFCONTEXT, WM_APP, WM_QUIT, WM_USER,
};

use super::util::handle_of;
use crate::platform::WindowHandle;

type ForegroundCallback = Arc<dyn Fn(WindowHandle) + Send + Sync>;

const OBJID_WINDOW_RAW: i32 = 0;
const CHILDID_SELF_RAW: i32 = 0;
const TITLE_DEBOUNCE: Duration = Duration::from_millis(150);
const WM_APP_REFRESH_NAME_HOOK: u32 = WM_APP + 1;

#[derive(Clone, Copy)]
struct NameHookState {
    pid: u32,
    hook: HWINEVENTHOOK,
}

thread_local! {
    /// 仅在 `clipflow-fg-watch` 线程上维护：动态限定到当前前台窗口所属单一 PID 的 `EVENT_OBJECT_NAMECHANGE` 钩子，
    /// 彻底避免 `pid=0, tid=0` 全系统广播引起的后台进程无障碍 IPC 风暴。
    static NAME_HOOK: Cell<NameHookState> = const {
        Cell::new(NameHookState {
            pid: 0,
            hook: HWINEVENTHOOK(std::ptr::null_mut()),
        })
    };
}

fn has_title_subscribers() -> bool {
    hub().lock().subs.values().any(|sub| sub.include_title_changes)
}

unsafe fn unhook_name_current() {
    let old = NAME_HOOK.with(|cell| {
        cell.replace(NameHookState {
            pid: 0,
            hook: HWINEVENTHOOK(std::ptr::null_mut()),
        })
    });
    if !old.hook.is_invalid() {
        let _ = UnhookWinEvent(old.hook);
    }
}

unsafe fn rehook_name_for_hwnd(hwnd: HWND) {
    if !has_title_subscribers() {
        unhook_name_current();
        return;
    }
    let mut pid = 0u32;
    if !hwnd.is_invalid() {
        let _ = GetWindowThreadProcessId(hwnd, Some(&mut pid));
    }
    let cur = NAME_HOOK.with(|cell| cell.get());
    if pid == cur.pid && (pid == 0 || !cur.hook.is_invalid()) {
        return;
    }
    unhook_name_current();
    let new_hook = if pid != 0 {
        SetWinEventHook(
            EVENT_OBJECT_NAMECHANGE,
            EVENT_OBJECT_NAMECHANGE,
            None,
            Some(win_event_proc),
            pid,
            0,
            WINEVENT_OUTOFCONTEXT,
        )
    } else {
        HWINEVENTHOOK(std::ptr::null_mut())
    };
    let displaced = NAME_HOOK.with(|cell| {
        cell.replace(NameHookState {
            pid: if new_hook.is_invalid() { 0 } else { pid },
            hook: new_hook,
        })
    });
    if !displaced.hook.is_invalid() && displaced.hook != new_hook {
        let _ = UnhookWinEvent(displaced.hook);
    }
}

#[derive(Clone)]
struct Subscriber {
    cb: ForegroundCallback,
    include_own_process: bool,
    include_title_changes: bool,
}

struct WatchHub {
    subs: HashMap<u64, Subscriber>,
    thread_id: Arc<AtomicU32>,
    join: Option<std::thread::JoinHandle<()>>,
    last_title_fire: Option<Instant>,
}

static NEXT_SUB_ID: AtomicU64 = AtomicU64::new(1);
static HUB: OnceLock<Mutex<WatchHub>> = OnceLock::new();

fn hub() -> &'static Mutex<WatchHub> {
    HUB.get_or_init(|| {
        Mutex::new(WatchHub {
            subs: HashMap::new(),
            thread_id: Arc::new(AtomicU32::new(0)),
            join: None,
            last_title_fire: None,
        })
    })
}

fn is_own_hwnd(hwnd: HWND) -> bool {
    let mut pid = 0u32;
    // SAFETY: 仅查询指定 HWND 所属进程 ID。
    unsafe {
        let _ = GetWindowThreadProcessId(hwnd, Some(&mut pid));
        pid != 0 && pid == GetCurrentProcessId()
    }
}

unsafe extern "system" fn win_event_proc(
    _hook: HWINEVENTHOOK,
    event: u32,
    hwnd: HWND,
    id_object: i32,
    id_child: i32,
    _id_event_thread: u32,
    _event_time: u32,
) {
    if hwnd.is_invalid() {
        return;
    }
    let is_title_event = if event == EVENT_SYSTEM_FOREGROUND {
        // 前台切换时同步将 EVENT_OBJECT_NAMECHANGE 重新绑定到新前台窗口所属 PID（同 PID 自动跳过）
        unsafe {
            rehook_name_for_hwnd(hwnd);
        }
        false
    } else if event == EVENT_OBJECT_NAMECHANGE {
        if id_object != OBJID_WINDOW_RAW || id_child != CHILDID_SELF_RAW {
            return;
        }
        // 仅关心当前前台窗口自身标题变化，忽略所有后台窗口标题抖动
        if unsafe { GetForegroundWindow() } != hwnd {
            return;
        }
        true
    } else {
        return;
    };

    let own = is_own_hwnd(hwnd);
    let targets: Vec<ForegroundCallback> = {
        let mut h = hub().lock();
        if is_title_event {
            let now = Instant::now();
            if h.last_title_fire
                .is_some_and(|prev| now.saturating_duration_since(prev) < TITLE_DEBOUNCE)
            {
                return;
            }
            h.last_title_fire = Some(now);
        }
        h.subs
            .values()
            .filter(|sub| {
                (!is_title_event || sub.include_title_changes)
                    && (!own || sub.include_own_process)
            })
            .map(|sub| Arc::clone(&sub.cb))
            .collect()
    };

    let wh = WindowHandle(handle_of(hwnd));
    for cb in targets {
        cb(wh);
    }
}

pub struct ForegroundWatchGuard {
    sub_id: u64,
}

impl Drop for ForegroundWatchGuard {
    fn drop(&mut self) {
        enum Action {
            Stop(u32, Option<std::thread::JoinHandle<()>>),
            Refresh(u32),
            None,
        }
        let action = {
            let mut h = hub().lock();
            h.subs.remove(&self.sub_id);
            if h.subs.is_empty() {
                let tid = h.thread_id.swap(0, Ordering::AcqRel);
                let join = h.join.take();
                Action::Stop(tid, join)
            } else {
                let tid = h.thread_id.load(Ordering::Acquire);
                if tid != 0 {
                    Action::Refresh(tid)
                } else {
                    Action::None
                }
            }
        };
        match action {
            Action::Stop(tid, join) => {
                if tid != 0 {
                    // SAFETY: tid 是本模块创建的 Win32 消息循环线程 ID，WM_QUIT 安全唤醒 GetMessageW。
                    unsafe {
                        let _ = PostThreadMessageW(tid, WM_QUIT, WPARAM(0), LPARAM(0));
                    }
                }
                if let Some(j) = join {
                    let _ = j.join();
                }
            }
            Action::Refresh(tid) => {
                // SAFETY: 通知消息循环线程按剩余订阅者重新评估是否需要挂载标题变化钩子。
                unsafe {
                    let _ = PostThreadMessageW(
                        tid,
                        WM_APP_REFRESH_NAME_HOOK,
                        WPARAM(0),
                        LPARAM(0),
                    );
                }
            }
            Action::None => {}
        }
    }
}

fn register_subscriber(
    callback: ForegroundCallback,
    include_own_process: bool,
    include_title_changes: bool,
) -> Option<ForegroundWatchGuard> {
    let sub_id = NEXT_SUB_ID.fetch_add(1, Ordering::Relaxed);
    let mut h = hub().lock();
    let need_spawn = h.join.is_none();
    h.subs.insert(
        sub_id,
        Subscriber {
            cb: callback,
            include_own_process,
            include_title_changes,
        },
    );
    if !need_spawn {
        let tid = h.thread_id.load(Ordering::Acquire);
        drop(h);
        if include_title_changes && tid != 0 {
            // SAFETY: 若已有线程此前未挂载标题钩子，通知其立即按当前前台 PID 补挂。
            unsafe {
                let _ = PostThreadMessageW(tid, WM_APP_REFRESH_NAME_HOOK, WPARAM(0), LPARAM(0));
            }
        }
        return Some(ForegroundWatchGuard { sub_id });
    }

    let thread_id = Arc::new(AtomicU32::new(0));
    let tid_bg = Arc::clone(&thread_id);
    let (ready_tx, ready_rx) = std::sync::mpsc::sync_channel::<bool>(1);

    let spawn_res = std::thread::Builder::new()
        .name("clipflow-fg-watch".into())
        .spawn(move || {
            // SAFETY: 本线程专用 Win32 消息循环，WINEVENT_OUTOFCONTEXT 不注入任何 DLL。
            unsafe {
                let mut msg = MSG::default();
                // 在发布 tid_bg 与 ready_tx 前强制创建本线程 Win32 消息队列，防止外部 PostThreadMessageW 丢失
                let _ = PeekMessageW(&mut msg, None, WM_USER, WM_USER, PM_NOREMOVE);
                let tid = GetCurrentThreadId();
                tid_bg.store(tid, Ordering::Release);
                let hook_fg = SetWinEventHook(
                    EVENT_SYSTEM_FOREGROUND,
                    EVENT_SYSTEM_FOREGROUND,
                    None,
                    Some(win_event_proc),
                    0,
                    0,
                    WINEVENT_OUTOFCONTEXT,
                );
                let ok = !hook_fg.is_invalid();
                if ok {
                    rehook_name_for_hwnd(GetForegroundWindow());
                }
                let _ = ready_tx.send(ok);
                if !ok {
                    return;
                }
                while GetMessageW(&mut msg, None, 0, 0).0 > 0 {
                    if msg.hwnd.is_invalid() && msg.message == WM_APP_REFRESH_NAME_HOOK {
                        rehook_name_for_hwnd(GetForegroundWindow());
                        continue;
                    }
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
                unhook_name_current();
                let _ = UnhookWinEvent(hook_fg);
            }
        });

    let Ok(join) = spawn_res else {
        h.subs.remove(&sub_id);
        return None;
    };
    h.thread_id = thread_id;
    h.join = Some(join);
    drop(h);

    let ok = ready_rx.recv().unwrap_or(false);
    if !ok {
        let join_to_wait = {
            let mut h = hub().lock();
            h.subs.remove(&sub_id);
            if h.subs.is_empty() {
                h.thread_id.store(0, Ordering::Release);
                h.join.take()
            } else {
                None
            }
        };
        if let Some(j) = join_to_wait {
            let _ = j.join();
        }
        return None;
    }

    Some(ForegroundWatchGuard { sub_id })
}

/// 订阅前台窗口切换（跳过本进程窗口，供 `@软件` 便签触发器使用）。
pub fn watch_foreground_changes(callback: ForegroundCallback) -> Option<ForegroundWatchGuard> {
    register_subscriber(callback, false, false)
}

/// 订阅前台窗口切换与当前前台窗口标题变化（包含 ClipFlow 自身窗口，供屏幕时间事件驱动唤醒使用）。
pub fn watch_foreground_and_title(callback: ForegroundCallback) -> Option<ForegroundWatchGuard> {
    register_subscriber(callback, true, true)
}
