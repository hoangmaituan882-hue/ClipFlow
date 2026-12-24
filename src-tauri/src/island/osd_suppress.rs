//! 拦截 Windows 原生音量（及 Win10 伴随媒体条）弹出 UI，由 ClipFlow 灵动岛统一接管反馈。
//!
//! 采用零全局低级键盘钩子的三重架构，实现 0 帧零闪烁与安全还原：
//! 1. **主层（窗口级 `RegisterHotKey` 接管音量键）**：在现有 `island-osd-watcher` 隐藏窗口上注册
//!    `VK_VOLUME_UP / DOWN`（允许按住自然连发）与 `VK_VOLUME_MUTE`（`MOD_NOREPEAT` 防止连触抖动），
//!    彻底移除 `WH_KEYBOARD_LL` 全局键盘钩子与独立钩子线程，完全避免所有非音量按键的跨进程派发开销与
//!    `LowLevelHooksTimeout` 风险；`WM_HOTKEY` 投递至独立 Core Audio 线程按系统标准 2% 步进调音。
//!    若任意一枚热键注册失败（如 ModernFlyouts / EarTrumpet 冲突），立即回滚已注册项并优雅降级至 Layer 2 + Layer 3。
//! 2. **Win10 根治层（`SW_SHOWMINNOACTIVE` + `SW_HIDE` 持久化最小化态）**：
//!    Windows 10 的 `explorer.exe` 复用同一个 `NativeHWNDHost`（子窗口 `DirectUIHWND`）承载音量/媒体 OSD，
//!    每次弹出仅调 `SW_SHOWNOACTIVATE`（不会解除 `WS_MINIMIZE`）。启动时及 `EVENT_OBJECT_CREATE`
//!    创建瞬间将其置为「不激活最小化 + 隐藏」（保留 `WS_MINIMIZE` 且清除 `WS_VISIBLE`），
//!    此后无论是键盘、蓝牙耳机、USB 旋钮、媒体键还是管理员权限窗口下调音，均 0 帧不绘制、绝不闪烁；
//!    同时监听 `TaskbarCreated` 在资源管理器重启后自动重新挂载，关闭开关或退出应用时以
//!    `SW_RESTORE` + `SW_HIDE` 无痕还原系统原生 OSD。
//! 3. **Win11 安全兜底层（精准限定 `explorer.exe` PID 的独立 `SetWinEventHook` 线程）**：
//!    仅订阅 `explorer.exe` 进程的 `EVENT_OBJECT_CREATE..=EVENT_OBJECT_SHOW`（零堆分配类名比对），
//!    严格校验无标题 + 紧凑胶囊尺寸 + 650ms 内发生过 Core Audio 音量事件后异步 `SW_HIDE`，绝不误伤 Alt+Tab / 任务视图。

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use tauri::AppHandle;

use crate::state::state;

/// 最近一次收到系统音量变更事件或音量按键的时间戳（Unix 毫秒），供 Win11 `XamlExplorerHostIslandWindow` 关联判定。
static LAST_VOL_EVENT_MS: AtomicU64 = AtomicU64::new(0);

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 记录刚发生过一次系统音量变动（由 Core Audio 回调或按键拦截调用）。
pub fn note_volume_event() {
    LAST_VOL_EVENT_MS.store(now_ms(), Ordering::Release);
}

/// 判断距最近一次音量变动是否在 `window_ms` 毫秒以内。
#[cfg_attr(not(windows), allow(dead_code))]
pub fn volume_event_recent(window_ms: u64) -> bool {
    let last = LAST_VOL_EVENT_MS.load(Ordering::Acquire);
    last > 0 && now_ms().saturating_sub(last) <= window_ms
}

/// 零堆分配比对 Win32 UTF-16 窗口类名与 ASCII 字面量。
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn matches_utf16_ascii(buf: &[u16], ascii: &str) -> bool {
    buf.len() == ascii.len()
        && buf
            .iter()
            .zip(ascii.bytes())
            .all(|(&u, b)| u == u16::from(b))
}

/// 按 Windows 标准 2% 偶数步进计算下一个音量百分比（0..=100）。
pub fn step_volume_pct(cur_pct: i32, steps: i32) -> i32 {
    let cur = cur_pct.clamp(0, 100);
    if steps == 0 {
        return cur;
    }
    let delta = steps.saturating_mul(2);
    let raw = if steps > 0 && cur % 2 != 0 {
        cur.saturating_add(delta - 1)
    } else if steps < 0 && cur % 2 != 0 {
        cur.saturating_add(delta + 1)
    } else {
        cur.saturating_add(delta)
    };
    raw.clamp(0, 100)
}

/// Win11 底部音量胶囊尺寸判定（覆盖 100%~250% DPI 物理像素，排除 Alt+Tab / 任务视图等大窗）。
#[cfg_attr(not(windows), allow(dead_code))]
pub fn is_compact_win11_osd(width: i32, height: i32) -> bool {
    (120..=640).contains(&width) && (36..=220).contains(&height)
}

/// 根据当前设置决定开启或关闭原生音量 OSD 拦截。
pub fn sync(app: &AppHandle) {
    let want = {
        let st = state(app);
        let s = st.settings.read();
        s.island.enabled && s.island.show_hud && s.island.hide_system_volume_osd
    };
    if want {
        imp::start(app);
    } else {
        imp::stop(true);
    }
}

/// 应用退出时主动卸载音量热键与窗口事件钩子并还原原生 OSD。
pub fn stop() {
    imp::stop(false);
}

#[cfg(windows)]
mod imp {
    use std::cell::{Cell, RefCell};
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU32, Ordering};
    use std::sync::mpsc::{self, Sender};
    use std::sync::Arc;
    use std::thread::JoinHandle;
    use std::time::Duration;

    use parking_lot::Mutex;
    use tauri::AppHandle;
    use windows::core::{w, PCWSTR, PWSTR};
    use windows::Win32::Foundation::{CloseHandle, HINSTANCE, HWND, LPARAM, LRESULT, RECT, WPARAM};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::System::Threading::{
        GetCurrentThreadId, OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK};
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        RegisterHotKey, UnregisterHotKey, HOT_KEY_MODIFIERS, MOD_NOREPEAT, VK_VOLUME_DOWN,
        VK_VOLUME_MUTE, VK_VOLUME_UP,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, FindWindowExW,
        FindWindowW, GetClassNameW, GetMessageW, GetParent, GetShellWindow, GetWindowRect,
        GetWindowTextLengthW, GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible,
        PeekMessageW, PostThreadMessageW, RegisterClassW, RegisterWindowMessageW, ShowWindowAsync,
        TranslateMessage, UnregisterClassW, CW_USEDEFAULT, EVENT_OBJECT_CREATE, EVENT_OBJECT_SHOW,
        MSG, OBJID_WINDOW, PM_NOREMOVE, SW_HIDE, SW_RESTORE, SW_SHOWMINNOACTIVE, WINDOW_EX_STYLE,
        WINEVENT_OUTOFCONTEXT, WINEVENT_SKIPOWNPROCESS, WM_HOTKEY, WM_QUIT, WNDCLASSW,
        WS_OVERLAPPED,
    };

    use super::{is_compact_win11_osd, matches_utf16_ascii, note_volume_event, volume_event_recent};
    use crate::island::live;

    const ID_VOL_UP: i32 = 1;
    const ID_VOL_DOWN: i32 = 2;
    const ID_VOL_MUTE: i32 = 3;
    const WATCHER_CLASS: PCWSTR = w!("ClipFlowOsdWatchWnd");

    const VOLUME_HOTKEYS: [(i32, HOT_KEY_MODIFIERS, u32); 3] = [
        (ID_VOL_UP, HOT_KEY_MODIFIERS(0), VK_VOLUME_UP.0 as u32),
        (ID_VOL_DOWN, HOT_KEY_MODIFIERS(0), VK_VOLUME_DOWN.0 as u32),
        (ID_VOL_MUTE, MOD_NOREPEAT, VK_VOLUME_MUTE.0 as u32),
    ];

    #[derive(Clone, Copy)]
    enum VolAction {
        Up,
        Down,
        Mute,
    }

    struct SuppressHandle {
        watcher_tid: Arc<AtomicU32>,
        stop_requested: Arc<AtomicBool>,
        watcher_join: Option<JoinHandle<()>>,
        worker_join: Option<JoinHandle<()>>,
    }

    static HANDLE: Mutex<Option<SuppressHandle>> = Mutex::new(None);
    static EXPLORER_PID: AtomicU32 = AtomicU32::new(0);
    static SUPPRESSED_WIN10_HWND: AtomicIsize = AtomicIsize::new(0);
    static TASKBAR_CREATED_MSG: AtomicU32 = AtomicU32::new(0);

    thread_local! {
        /// 窗口监听线程私有音量动作发送端：WM_HOTKEY 回调内零互斥锁投递至 Core Audio 执行线程。
        static VOL_TX: RefCell<Option<Sender<VolAction>>> = const { RefCell::new(None) };
        /// 窗口监听线程当前挂载的 WinEventHook 句柄，便于 explorer.exe 重启后热重挂。
        static WATCHER_EV_HOOK: Cell<isize> = const { Cell::new(0) };
    }

    pub fn start(app: &AppHandle) {
        let mut guard = HANDLE.lock();
        if guard.is_some() {
            return;
        }

        let (tx, rx) = mpsc::channel::<VolAction>();

        // 1. Core Audio 执行线程：WM_HOTKEY 回调只做纳秒级入队，绝不在窗口过程里触碰 COM
        let worker_app = app.clone();
        let worker_join = std::thread::Builder::new()
            .name("island-vol-key".into())
            .spawn(move || {
                while let Ok(first) = rx.recv() {
                    match first {
                        VolAction::Mute => {
                            live::toggle_mute(&worker_app);
                        }
                        VolAction::Up | VolAction::Down => {
                            let mut net = if matches!(first, VolAction::Up) { 1 } else { -1 };
                            let mut pending_mute = false;
                            while let Ok(extra) = rx.try_recv() {
                                match extra {
                                    VolAction::Up => net += 1,
                                    VolAction::Down => net -= 1,
                                    VolAction::Mute => pending_mute = !pending_mute,
                                }
                            }
                            if net != 0 {
                                live::adjust_volume_step(&worker_app, net);
                            }
                            if pending_mute {
                                live::toggle_mute(&worker_app);
                            }
                        }
                    }
                }
            })
            .ok();

        // 2. 独立 explorer.exe 窗口事件监听 + 音量热键线程：
        //    - 在 msg_hwnd 上通过 RegisterHotKey 接管 3 枚音量键（冲突时原子回滚并降级）；
        //    - Win10 启动即持久化最小化并隐藏已有 NativeHWNDHost，并监听 CREATE/SHOW；
        //    - Win11 精准限定 explorer.exe PID，零堆分配匹配紧凑音量胶囊；
        //    - 监听 TaskbarCreated 广播，explorer.exe 重启后自动重挂。
        let watcher_tid = Arc::new(AtomicU32::new(0));
        let stop_requested = Arc::new(AtomicBool::new(false));
        let watcher_tid_bg = Arc::clone(&watcher_tid);
        let stop_requested_bg = Arc::clone(&stop_requested);
        let (w_ready_tx, w_ready_rx) = mpsc::channel::<()>();
        let watcher_join = std::thread::Builder::new()
            .name("island-osd-watcher".into())
            .spawn(move || {
                VOL_TX.with(|cell| *cell.borrow_mut() = Some(tx));
                // SAFETY: 标准线程级隐藏窗口 + RegisterHotKey + SetWinEventHook 消息循环，退出前成对释放资源。
                unsafe {
                    let tid = GetCurrentThreadId();
                    watcher_tid_bg.store(tid, Ordering::Release);
                    // 即使 CreateWindowExW 失败也强制建立线程消息队列，防止 stop() 的 PostThreadMessageW 丢失 WM_QUIT
                    let mut init_msg = MSG::default();
                    let _ = PeekMessageW(&mut init_msg, None, 0, 0, PM_NOREMOVE);

                    let hinst: HINSTANCE = GetModuleHandleW(PCWSTR::null())
                        .map(Into::into)
                        .unwrap_or_default();

                    let tb_msg = RegisterWindowMessageW(w!("TaskbarCreated"));
                    TASKBAR_CREATED_MSG.store(tb_msg, Ordering::Release);

                    let wc = WNDCLASSW {
                        lpfnWndProc: Some(watcher_wnd_proc),
                        hInstance: hinst,
                        lpszClassName: WATCHER_CLASS,
                        ..Default::default()
                    };
                    let _ = RegisterClassW(&wc);
                    let msg_hwnd = CreateWindowExW(
                        WINDOW_EX_STYLE(0),
                        WATCHER_CLASS,
                        PCWSTR::null(),
                        WS_OVERLAPPED,
                        CW_USEDEFAULT,
                        CW_USEDEFAULT,
                        0,
                        0,
                        None,
                        None,
                        Some(hinst),
                        None,
                    )
                    .ok();

                    let hotkeys_registered = match msg_hwnd {
                        Some(hwnd) => register_volume_hotkeys(hwnd),
                        None => {
                            tracing::warn!(
                                "创建 OSD 监听隐藏窗口失败，跳过音量热键注册并降级至窗口事件隐藏层"
                            );
                            false
                        }
                    };
                    if !hotkeys_registered {
                        // 热键层降级后立即释放发送端，让 Core Audio 监听线程自然退出，避免闲置常驻
                        VOL_TX.with(|cell| *cell.borrow_mut() = None);
                    }

                    reinstall_explorer_hook();
                    suppress_existing_win10_osd();
                    let _ = w_ready_tx.send(());

                    let mut msg = MSG::default();
                    while !stop_requested_bg.load(Ordering::Acquire)
                        && GetMessageW(&mut msg, None, 0, 0).0 > 0
                    {
                        let _ = TranslateMessage(&msg);
                        DispatchMessageW(&msg);
                    }

                    unhook_watcher_event();
                    if let Some(hwnd) = msg_hwnd {
                        if hotkeys_registered {
                            unregister_volume_hotkeys(hwnd);
                        }
                        let _ = DestroyWindow(hwnd);
                    }
                    let _ = UnregisterClassW(WATCHER_CLASS, Some(hinst));
                }
                VOL_TX.with(|cell| *cell.borrow_mut() = None);
            })
            .ok();

        let _ = w_ready_rx.recv_timeout(Duration::from_millis(800));
        *guard = Some(SuppressHandle {
            watcher_tid,
            stop_requested,
            watcher_join,
            worker_join,
        });
        tracing::info!("已启用系统原生音量弹窗零闪烁拦截（RegisterHotKey + 窗口事件层）");
    }

    pub fn stop(heal_orphaned: bool) {
        // 持锁贯穿线程回收，防止并发 stop()/start() 触发热键占用冲突或 RegisterClassW/UnregisterClassW 竞态
        let mut guard = HANDLE.lock();
        let taken = guard.take();
        let was_active = taken.is_some();
        if let Some(mut h) = taken {
            h.stop_requested.store(true, Ordering::Release);
            for _ in 0..30 {
                let tid = h.watcher_tid.load(Ordering::Acquire);
                if tid != 0 {
                    // SAFETY: 向窗口监听线程投递 WM_QUIT 以安全退出 GetMessageW 并释放热键与钩子。
                    let posted = unsafe {
                        PostThreadMessageW(tid, WM_QUIT, WPARAM(0), LPARAM(0)).is_ok()
                    };
                    if posted {
                        break;
                    }
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            if let Some(j) = h.watcher_join.take() {
                let _ = j.join();
            }
            if let Some(j) = h.worker_join.take() {
                let _ = j.join();
            }
        }
        drop(guard);

        // 先等 watcher 线程完全摘除钩子，再还原被最小化的 Win10 原生 OSD，防止还原动作被自身钩子重新压制；
        // 若用户显式关闭开关（heal_orphaned=true），一并自愈异常崩溃遗留的最小化 OSD。
        if was_active || heal_orphaned {
            restore_win10_osd(heal_orphaned);
        }
        if was_active {
            tracing::info!("已关闭系统原生音量弹窗拦截并还原原生状态");
        }
    }

    unsafe fn register_volume_hotkeys(hwnd: HWND) -> bool {
        let mut registered = [0i32; 3];
        let mut count = 0usize;
        for &(id, mods, vk) in &VOLUME_HOTKEYS {
            match RegisterHotKey(Some(hwnd), id, mods, vk) {
                Ok(()) => {
                    registered[count] = id;
                    count += 1;
                }
                Err(err) => {
                    for &prev_id in &registered[..count] {
                        let _ = UnregisterHotKey(Some(hwnd), prev_id);
                    }
                    tracing::warn!(
                        hotkey_id = id,
                        vk,
                        %err,
                        "注册音量热键失败（可能与 ModernFlyouts / EarTrumpet 等工具冲突），已回滚并降级至窗口事件隐藏层"
                    );
                    return false;
                }
            }
        }
        true
    }

    unsafe fn unregister_volume_hotkeys(hwnd: HWND) {
        for &(id, _, _) in &VOLUME_HOTKEYS {
            let _ = UnregisterHotKey(Some(hwnd), id);
        }
    }

    unsafe extern "system" fn watcher_wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        if msg == WM_HOTKEY {
            let action = match wparam.0 as i32 {
                ID_VOL_UP => Some(VolAction::Up),
                ID_VOL_DOWN => Some(VolAction::Down),
                ID_VOL_MUTE => Some(VolAction::Mute),
                _ => None,
            };
            if let Some(act) = action {
                note_volume_event();
                VOL_TX.with(|cell| {
                    if let Some(tx) = cell.borrow().as_ref() {
                        let _ = tx.send(act);
                    }
                });
                return LRESULT(0);
            }
        }
        let tb = TASKBAR_CREATED_MSG.load(Ordering::Acquire);
        if tb != 0 && msg == tb {
            // explorer.exe 重启后会重建 Shell 与 NativeHWNDHost：刷新 PID、重挂钩子并立刻压制新 OSD
            EXPLORER_PID.store(0, Ordering::Release);
            SUPPRESSED_WIN10_HWND.store(0, Ordering::Release);
            // SAFETY: 仅在 watcher 线程内执行。
            unsafe {
                reinstall_explorer_hook();
            }
            suppress_existing_win10_osd();
            return LRESULT(0);
        }
        // SAFETY: 标准默认窗口过程
        unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
    }

    fn resolve_explorer_pid() -> u32 {
        // SAFETY: 纯只读查询 Shell 窗口所属进程 PID
        unsafe {
            let mut shell = GetShellWindow();
            if shell.0.is_null() {
                shell = FindWindowW(w!("Shell_TrayWnd"), PCWSTR::null()).unwrap_or_default();
            }
            if shell.0.is_null() {
                return 0;
            }
            let mut pid = 0u32;
            let _ = GetWindowThreadProcessId(shell, Some(&mut pid));
            if pid != 0 {
                EXPLORER_PID.store(pid, Ordering::Release);
            }
            pid
        }
    }

    unsafe fn unhook_watcher_event() {
        let raw = WATCHER_EV_HOOK.replace(0);
        if raw != 0 {
            let _ = UnhookWinEvent(HWINEVENTHOOK(raw as *mut c_void));
        }
    }

    unsafe fn reinstall_explorer_hook() {
        unhook_watcher_event();
        let exp_pid = resolve_explorer_pid();
        let ev_hook: HWINEVENTHOOK = SetWinEventHook(
            EVENT_OBJECT_CREATE,
            EVENT_OBJECT_SHOW,
            None,
            Some(win_event_proc),
            exp_pid,
            0,
            WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
        );
        WATCHER_EV_HOOK.set(ev_hook.0 as isize);
    }

    fn is_explorer_window(hwnd: HWND) -> bool {
        let mut pid = 0u32;
        // SAFETY: 标准只读查询
        unsafe {
            let _ = GetWindowThreadProcessId(hwnd, Some(&mut pid));
        }
        if pid == 0 {
            return false;
        }
        let cached = EXPLORER_PID.load(Ordering::Acquire);
        if cached != 0 {
            return cached == pid;
        }
        let shell_pid = resolve_explorer_pid();
        if shell_pid != 0 {
            return shell_pid == pid;
        }
        // SAFETY: Shell 尚未就绪时的兜底只读进程路径校验，用完立即 CloseHandle
        unsafe {
            let Ok(proc) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
                return false;
            };
            let mut buf = [0u16; 260];
            let mut len = buf.len() as u32;
            let ok = QueryFullProcessImageNameW(
                proc,
                PROCESS_NAME_WIN32,
                PWSTR(buf.as_mut_ptr()),
                &mut len,
            )
            .is_ok();
            let _ = CloseHandle(proc);
            if !ok || len == 0 {
                return false;
            }
            let path = String::from_utf16_lossy(&buf[..len as usize]);
            let is_exp = path
                .rsplit(['\\', '/'])
                .next()
                .is_some_and(|name| name.eq_ignore_ascii_case("explorer.exe"));
            if is_exp {
                EXPLORER_PID.store(pid, Ordering::Release);
            }
            is_exp
        }
    }

    fn is_win10_osd(hwnd: HWND) -> bool {
        // SAFETY: 只读查询窗口标题、子窗口与进程归属
        unsafe {
            if GetWindowTextLengthW(hwnd) != 0 {
                return false;
            }
            let has_dui = FindWindowExW(Some(hwnd), None, w!("DirectUIHWND"), PCWSTR::null())
                .is_ok_and(|child| !child.0.is_null());
            has_dui && is_explorer_window(hwnd)
        }
    }

    fn is_win11_volume_osd(hwnd: HWND) -> bool {
        // 严格要求 650ms 内刚发生过系统音量变化，彻底规避 Alt+Tab / 任务视图 / 贴靠布局误判
        if !volume_event_recent(650) {
            return false;
        }
        // SAFETY: 只读查询窗口标题、矩形与进程归属
        unsafe {
            if GetWindowTextLengthW(hwnd) != 0 {
                return false;
            }
            let mut rect = RECT::default();
            if GetWindowRect(hwnd, &mut rect).is_err() {
                return false;
            }
            let w = rect.right - rect.left;
            let h = rect.bottom - rect.top;
            is_compact_win11_osd(w, h) && is_explorer_window(hwnd)
        }
    }

    /// 持久化压制 Win10 `NativeHWNDHost`：
    /// - 未最小化时发 `SW_SHOWMINNOACTIVE`（不抢焦点设置 `WS_MINIMIZE`）+ `SW_HIDE`（清除 `WS_VISIBLE` 同时保留 `WS_MINIMIZE`）；
    /// - 已最小化但被 explorer 翻开可见标志时仅补 `SW_HIDE` 清理可见位。
    fn suppress_win10_osd(hwnd: HWND) {
        SUPPRESSED_WIN10_HWND.store(hwnd.0 as isize, Ordering::Release);
        // SAFETY: 异步投递窗口显示状态，绝不阻塞消息循环或跨进程死锁。
        unsafe {
            if !IsIconic(hwnd).as_bool() {
                let _ = ShowWindowAsync(hwnd, SW_SHOWMINNOACTIVE);
                let _ = ShowWindowAsync(hwnd, SW_HIDE);
            } else if IsWindowVisible(hwnd).as_bool() {
                let _ = ShowWindowAsync(hwnd, SW_HIDE);
            }
        }
    }

    /// 启动或 explorer 重启时，不论当前是否可见，提前将已存在的 Win10 原生 OSD 压制为隐藏最小化态。
    fn suppress_existing_win10_osd() {
        // SAFETY: 遍历顶层 NativeHWNDHost，匹配 explorer.exe 音量/媒体 OSD（含隐藏态）
        unsafe {
            let mut cur: Option<HWND> = None;
            for _ in 0..32 {
                let Ok(next) = FindWindowExW(None, cur, w!("NativeHWNDHost"), PCWSTR::null())
                else {
                    break;
                };
                if next.0.is_null() {
                    break;
                }
                if is_win10_osd(next) {
                    suppress_win10_osd(next);
                }
                cur = Some(next);
            }
        }
    }

    fn restore_single_win10_osd(hwnd: HWND) {
        // SAFETY: 仅在目标仍为有效 Win10 OSD 且处于最小化态时执行 SW_RESTORE + SW_HIDE 还原
        unsafe {
            if !hwnd.0.is_null()
                && IsWindow(Some(hwnd)).as_bool()
                && is_win10_osd(hwnd)
                && IsIconic(hwnd).as_bool()
            {
                let _ = ShowWindowAsync(hwnd, SW_RESTORE);
                let _ = ShowWindowAsync(hwnd, SW_HIDE);
            }
        }
    }

    fn restore_win10_osd(scan_all: bool) {
        let saved = SUPPRESSED_WIN10_HWND.swap(0, Ordering::AcqRel);
        if saved != 0 {
            restore_single_win10_osd(HWND(saved as *mut c_void));
        }
        if !scan_all {
            return;
        }
        // SAFETY: 兜底扫描异常退出可能遗留的最小化 Win10 OSD 并还原
        unsafe {
            let mut cur: Option<HWND> = None;
            for _ in 0..32 {
                let Ok(next) = FindWindowExW(None, cur, w!("NativeHWNDHost"), PCWSTR::null())
                else {
                    break;
                };
                if next.0.is_null() {
                    break;
                }
                if next.0 as isize != saved {
                    restore_single_win10_osd(next);
                }
                cur = Some(next);
            }
        }
    }

    unsafe extern "system" fn win_event_proc(
        _hook: HWINEVENTHOOK,
        event: u32,
        hwnd: HWND,
        id_object: i32,
        id_child: i32,
        _id_event_thread: u32,
        _dwms_event_time: u32,
    ) {
        if (event != EVENT_OBJECT_CREATE && event != EVENT_OBJECT_SHOW)
            || id_object != OBJID_WINDOW.0
            || id_child != 0
            || hwnd.0.is_null()
        {
            return;
        }
        let mut buf = [0u16; 64];
        // SAFETY: 只读获取窗口类名（栈上缓冲零堆分配）
        let len = unsafe { GetClassNameW(hwnd, &mut buf) };
        if len <= 0 {
            return;
        }
        let cls = &buf[..len as usize];

        if matches_utf16_ascii(cls, "NativeHWNDHost") {
            if is_win10_osd(hwnd) {
                suppress_win10_osd(hwnd);
            }
            return;
        }

        // Win10 首次创建 OSD 时，DirectUIHWND 子窗创建瞬间父窗 NativeHWNDHost 尚未 ShowWindow：
        // 趁首次绘制之前抢先最小化并隐藏父窗，彻底消除首次冷启动的 1 帧闪烁。
        if matches_utf16_ascii(cls, "DirectUIHWND") {
            // SAFETY: 只读获取父窗句柄与类名
            let parent = unsafe { GetParent(hwnd) }.ok();
            if let Some(p) = parent {
                if !p.0.is_null() {
                    let mut pbuf = [0u16; 64];
                    let plen = unsafe { GetClassNameW(p, &mut pbuf) };
                    if plen > 0
                        && matches_utf16_ascii(&pbuf[..plen as usize], "NativeHWNDHost")
                        && is_win10_osd(p)
                    {
                        suppress_win10_osd(p);
                    }
                }
            }
            return;
        }

        if event == EVENT_OBJECT_SHOW
            && matches_utf16_ascii(cls, "XamlExplorerHostIslandWindow")
            && is_win11_volume_osd(hwnd)
        {
            // SAFETY: Win11 复用 XamlExplorerHostIslandWindow，仅异步隐藏而不最小化，避免影响任务视图
            unsafe {
                let _ = ShowWindowAsync(hwnd, SW_HIDE);
            }
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use tauri::AppHandle;

    pub fn start(_app: &AppHandle) {}
    pub fn stop(_heal_orphaned: bool) {}
}

#[cfg(test)]
mod tests {
    use super::{is_compact_win11_osd, matches_utf16_ascii, step_volume_pct};

    #[test]
    fn steps_volume_by_windows_even_two_percent_increments() {
        assert_eq!(step_volume_pct(0, 1), 2);
        assert_eq!(step_volume_pct(4, 1), 6);
        assert_eq!(step_volume_pct(3, 1), 4);
        assert_eq!(step_volume_pct(4, -1), 2);
        assert_eq!(step_volume_pct(3, -1), 2);
        assert_eq!(step_volume_pct(100, 1), 100);
        assert_eq!(step_volume_pct(0, -1), 0);
        assert_eq!(step_volume_pct(10, 3), 16);
        assert_eq!(step_volume_pct(5, -2), 2);
    }

    #[test]
    fn accepts_win11_osd_pill_dimensions_and_rejects_alt_tab() {
        // 100% / 150% / 200% DPI 下的 Win11 音量胶囊尺寸
        assert!(is_compact_win11_osd(212, 56));
        assert!(is_compact_win11_osd(318, 84));
        assert!(is_compact_win11_osd(424, 112));
        // Alt+Tab / 任务视图等大尺寸窗口必须放行
        assert!(!is_compact_win11_osd(1280, 720));
        assert!(!is_compact_win11_osd(1920, 1080));
        assert!(!is_compact_win11_osd(40, 20));
    }

    #[test]
    fn matches_utf16_class_names_without_allocation() {
        let native: Vec<u16> = "NativeHWNDHost".encode_utf16().collect();
        assert!(matches_utf16_ascii(&native, "NativeHWNDHost"));
        assert!(!matches_utf16_ascii(&native, "DirectUIHWND"));
        assert!(!matches_utf16_ascii(&native, "NativeHWNDHos"));
    }
}
