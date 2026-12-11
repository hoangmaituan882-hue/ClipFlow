//! 按需挂载的 Windows 前台窗口切换监听（`EVENT_SYSTEM_FOREGROUND`）。
//!
//! - 零轮询：完全由 OS 推送回调，空闲 0% CPU；
//! - 懒生命周期：仅当存在待触发的 `@软件` 便签提醒时才创建监听线程，
//!   drop `ForegroundWatchGuard` 立刻 `WM_QUIT` + `UnhookWinEvent` 退出，零后台常驻开销。

use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, OnceLock};

use parking_lot::Mutex;
use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK};
use windows::Win32::UI::WindowsAndMessaging::{
    DispatchMessageW, GetMessageW, PostThreadMessageW, TranslateMessage, EVENT_SYSTEM_FOREGROUND,
    MSG, WINEVENT_OUTOFCONTEXT, WINEVENT_SKIPOWNPROCESS, WM_QUIT,
};

use super::util::handle_of;
use crate::platform::WindowHandle;

type ForegroundCallback = Arc<dyn Fn(WindowHandle) + Send + Sync>;

static CALLBACK: OnceLock<Mutex<Option<ForegroundCallback>>> = OnceLock::new();

fn cb_slot() -> &'static Mutex<Option<ForegroundCallback>> {
    CALLBACK.get_or_init(|| Mutex::new(None))
}

unsafe extern "system" fn win_event_proc(
    _hook: HWINEVENTHOOK,
    event: u32,
    hwnd: HWND,
    _id_object: i32,
    _id_child: i32,
    _id_event_thread: u32,
    _event_time: u32,
) {
    if event != EVENT_SYSTEM_FOREGROUND || hwnd.is_invalid() {
        return;
    }
    let cb = cb_slot().lock().clone();
    if let Some(cb) = cb {
        cb(WindowHandle(handle_of(hwnd)));
    }
}

pub struct ForegroundWatchGuard {
    thread_id: Arc<AtomicU32>,
    join: Option<std::thread::JoinHandle<()>>,
}

impl Drop for ForegroundWatchGuard {
    fn drop(&mut self) {
        *cb_slot().lock() = None;
        let tid = self.thread_id.load(Ordering::Acquire);
        if tid != 0 {
            // SAFETY: tid 是本模块创建的 Win32 消息循环线程 ID，WM_QUIT 安全唤醒 GetMessageW。
            unsafe {
                let _ = PostThreadMessageW(tid, WM_QUIT, WPARAM(0), LPARAM(0));
            }
        }
        if let Some(j) = self.join.take() {
            let _ = j.join();
        }
    }
}

pub fn watch_foreground_changes(callback: ForegroundCallback) -> Option<ForegroundWatchGuard> {
    *cb_slot().lock() = Some(callback);
    let thread_id = Arc::new(AtomicU32::new(0));
    let tid_bg = thread_id.clone();
    let (ready_tx, ready_rx) = std::sync::mpsc::sync_channel::<bool>(1);

    let join = std::thread::Builder::new()
        .name("notes-fg-watch".into())
        .spawn(move || {
            // SAFETY: 本线程专用 Win32 消息循环，WINEVENT_OUTOFCONTEXT 不注入任何 DLL。
            unsafe {
                let tid = GetCurrentThreadId();
                tid_bg.store(tid, Ordering::Release);
                // 强制初始化线程消息队列，防止 ready 后立刻 WM_QUIT 丢失
                let mut msg = MSG::default();
                let hook = SetWinEventHook(
                    EVENT_SYSTEM_FOREGROUND,
                    EVENT_SYSTEM_FOREGROUND,
                    None,
                    Some(win_event_proc),
                    0,
                    0,
                    WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
                );
                let ok = !hook.is_invalid();
                let _ = ready_tx.send(ok);
                if !ok {
                    return;
                }
                while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
                let _ = UnhookWinEvent(hook);
            }
        })
        .ok()?;

    let ok = ready_rx.recv().unwrap_or(false);
    if !ok {
        let _ = join.join();
        return None;
    }

    Some(ForegroundWatchGuard {
        thread_id,
        join: Some(join),
    })
}
