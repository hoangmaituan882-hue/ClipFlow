//! Windows Raw Input 键鼠遥测采集器（`RegisterRawInputDevices` + `RIDEV_INPUTSINK`）。
//!
//! 架构优势：
//! - 零输入延迟：只读旁路监听，不阻塞任何键盘或鼠标消息（1000Hz–8000Hz 电竞鼠标零掉帧）；
//! - 永不静默失效：不同于 `WH_KEYBOARD_LL` / `WH_MOUSE_LL`，不会因 `LowLevelHooksTimeout` 被系统摘除；
//! - 物理精准：键盘用硬件扫描码（`MakeCode` + `E0`）映射到 87 键 TKL 标准键位（不受输入法/大小写影响）；
//!   鼠标用传感器原始相对计数（`lLastX` / `lLastY`），配合用户 DPI 换算真实物理手腕移动距离；
//! - 同步前台归属：同线程挂载 `EVENT_SYSTEM_FOREGROUND`，零轮询实时追踪当前激活软件。

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use windows::core::{w, PCWSTR, PWSTR};
use windows::Win32::Devices::HumanInterfaceDevice::{
    HidD_GetManufacturerString, HidD_GetProductString,
};
use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::Storage::FileSystem::{
    CreateFileW, FILE_FLAGS_AND_ATTRIBUTES, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Registry::{
    RegCloseKey, RegEnumKeyExW, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_LOCAL_MACHINE,
    KEY_READ, REG_SZ, REG_VALUE_TYPE,
};
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK};
use windows::Win32::UI::Input::{
    GetRawInputData, GetRawInputDeviceInfoW, GetRawInputDeviceList, RegisterRawInputDevices,
    HRAWINPUT, RAWINPUT, RAWINPUTDEVICE, RAWINPUTDEVICELIST, RAWINPUTHEADER, RAWKEYBOARD, RAWMOUSE,
    RIDEV_INPUTSINK, RIDEV_REMOVE, RIDI_DEVICEINFO, RIDI_DEVICENAME, RID_DEVICE_INFO, RID_INPUT,
    RIM_TYPEKEYBOARD, RIM_TYPEMOUSE,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW,
    PostThreadMessageW, RegisterClassExW, TranslateMessage, EVENT_SYSTEM_FOREGROUND, HWND_MESSAGE,
    MSG, WINDOW_EX_STYLE, WINDOW_STYLE, WINEVENT_OUTOFCONTEXT, WM_INPUT, WM_QUIT, WNDCLASSEXW,
};

use super::util::handle_of;
use super::window_enum;
use crate::platform::{
    DetectedInputDevice, InputHardwareSnapshot, MouseButton, RawTelemetryEvent, WindowHandle,
};

pub type TelemetryCallback = Arc<dyn Fn(RawTelemetryEvent) + Send + Sync>;

/// 最近产生真实按键 / 鼠标移动的原始 Win32 `hDevice` 句柄（零锁原子记录，用于精准锁定主力外设）
static LAST_KBD_HDEVICE: AtomicUsize = AtomicUsize::new(0);
static LAST_MOUSE_HDEVICE: AtomicUsize = AtomicUsize::new(0);
/// 实时测得的鼠标回报率（Hz，已对齐 125/250/500/1000/2000/4000/8000 标准档位）
static MEASURED_MOUSE_HZ: AtomicU32 = AtomicU32::new(0);

struct ThreadTelemetryState {
    enabled: Arc<AtomicBool>,
    stopped: Arc<AtomicBool>,
    callback: TelemetryCallback,
}

struct PollTracker {
    last_move: Option<Instant>,
    last_publish: Option<Instant>,
    samples_us: [u32; 32],
    count: usize,
    cursor: usize,
}

impl PollTracker {
    const fn new() -> Self {
        Self {
            last_move: None,
            last_publish: None,
            samples_us: [0; 32],
            count: 0,
            cursor: 0,
        }
    }

    fn record_move(&mut self) {
        let now = Instant::now();
        if let Some(prev) = self.last_move {
            let dt_us = now.duration_since(prev).as_micros() as u32;
            if (80..=25_000).contains(&dt_us) {
                self.samples_us[self.cursor] = dt_us;
                self.cursor = (self.cursor + 1) % self.samples_us.len();
                if self.count < self.samples_us.len() {
                    self.count += 1;
                }
            }
        }
        self.last_move = Some(now);

        let should_pub = self.count >= 6
            && self
                .last_publish
                .is_none_or(|t| now.duration_since(t) >= Duration::from_millis(120));
        if should_pub {
            let mut copy = [0u32; 32];
            copy[..self.count].copy_from_slice(&self.samples_us[..self.count]);
            copy[..self.count].sort_unstable();
            // 取约 35% 分位数，避免手腕短暂停顿拖低高频鼠标实测回报率
            let idx = (self.count * 35) / 100;
            let dt = copy[idx].max(1);
            let raw_hz = 1_000_000u32 / dt;
            MEASURED_MOUSE_HZ.store(snap_polling_rate(raw_hz), Ordering::Relaxed);
            self.last_publish = Some(now);
        }
    }
}

thread_local! {
    /// 采集线程本地回调与开关状态：在 1000–8000Hz `WM_INPUT` 热路径彻底消除全局互斥锁争抢与 `Arc` 克隆。
    static TL_STATE: RefCell<Option<ThreadTelemetryState>> = const { RefCell::new(None) };
    /// 标记当前消息循环线程是否已注册 Raw Input 设备，供禁用/退出时成对 `RIDEV_REMOVE`。
    static RAW_REGISTERED: Cell<bool> = const { Cell::new(false) };
    /// 采集线程本地鼠标位移合并累加器：保留每微米弧线长度，同时以 40ms 节拍批量上送，避免 4k–8kHz 鼠标频繁抢锁。
    static MOUSE_ACCUM: Cell<f64> = const { Cell::new(0.0) };
    static MOUSE_LAST_FLUSH: Cell<Option<Instant>> = const { Cell::new(None) };
    static MOUSE_POLL: RefCell<PollTracker> = const { RefCell::new(PollTracker::new()) };
}

unsafe fn register_raw_input(hwnd: HWND) -> windows::core::Result<()> {
    // 注册 HID Generic Desktop: Keyboard (UsagePage 1, Usage 6) & Mouse (UsagePage 1, Usage 2)
    let devices = [
        RAWINPUTDEVICE {
            usUsagePage: 0x01,
            usUsage: 0x06,
            dwFlags: RIDEV_INPUTSINK,
            hwndTarget: hwnd,
        },
        RAWINPUTDEVICE {
            usUsagePage: 0x01,
            usUsage: 0x02,
            dwFlags: RIDEV_INPUTSINK,
            hwndTarget: hwnd,
        },
    ];
    RegisterRawInputDevices(&devices, std::mem::size_of::<RAWINPUTDEVICE>() as u32)
}

unsafe fn unregister_raw_input() {
    // Win32 规范要求 RIDEV_REMOVE 时 hwndTarget 必须为 NULL，彻底停止内核继续投递 WM_INPUT
    let devices = [
        RAWINPUTDEVICE {
            usUsagePage: 0x01,
            usUsage: 0x06,
            dwFlags: RIDEV_REMOVE,
            hwndTarget: HWND::default(),
        },
        RAWINPUTDEVICE {
            usUsagePage: 0x01,
            usUsage: 0x02,
            dwFlags: RIDEV_REMOVE,
            hwndTarget: HWND::default(),
        },
    ];
    let _ = RegisterRawInputDevices(&devices, std::mem::size_of::<RAWINPUTDEVICE>() as u32);
}

#[inline]
fn is_enabled() -> bool {
    TL_STATE.with(|slot| {
        slot.borrow().as_ref().is_some_and(|st| {
            !st.stopped.load(Ordering::Acquire) && st.enabled.load(Ordering::Relaxed)
        })
    })
}

#[inline]
fn emit(ev: RawTelemetryEvent) {
    TL_STATE.with(|slot| {
        if let Some(st) = slot.borrow().as_ref() {
            if !st.stopped.load(Ordering::Acquire) {
                (st.callback)(ev);
            }
        }
    });
}

fn flush_mouse_accum(force: bool) {
    MOUSE_ACCUM.with(|acc| {
        let pending = acc.get();
        if pending <= 0.0 {
            return;
        }
        let should_flush = force
            || MOUSE_LAST_FLUSH.with(|last| match last.get() {
                None => true,
                Some(t) => t.elapsed() >= Duration::from_millis(40),
            });
        if should_flush {
            acc.set(0.0);
            MOUSE_LAST_FLUSH.with(|last| last.set(Some(Instant::now())));
            emit(RawTelemetryEvent::MouseDistance { counts: pending });
        }
    });
}

pub struct InputTelemetryGuard {
    thread_id: Arc<AtomicU32>,
    stopped: Arc<AtomicBool>,
    join: Option<std::thread::JoinHandle<()>>,
}

impl Drop for InputTelemetryGuard {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::Release);
        let tid = self.thread_id.load(Ordering::Acquire);
        if tid != 0 {
            // SAFETY: tid 是本模块创建的专用 Win32 消息循环线程。
            unsafe {
                let _ = PostThreadMessageW(tid, WM_QUIT, WPARAM(0), LPARAM(0));
            }
        }
        if let Some(j) = self.join.take() {
            let _ = j.join();
        }
    }
}

pub fn start(enabled: Arc<AtomicBool>, callback: TelemetryCallback) -> Option<InputTelemetryGuard> {
    let thread_id = Arc::new(AtomicU32::new(0));
    let stopped = Arc::new(AtomicBool::new(false));
    let tid_bg = thread_id.clone();
    let stopped_bg = stopped.clone();
    let (ready_tx, ready_rx) = std::sync::mpsc::sync_channel::<bool>(1);

    let join = std::thread::Builder::new()
        .name("input-telemetry".into())
        .spawn(move || telemetry_thread(tid_bg, enabled, stopped_bg, callback, ready_tx))
        .ok()?;

    let ok = ready_rx
        .recv_timeout(Duration::from_secs(5))
        .unwrap_or(false);
    if !ok {
        stopped.store(true, Ordering::Release);
        let _ = join.join();
        return None;
    }

    Some(InputTelemetryGuard {
        thread_id,
        stopped,
        join: Some(join),
    })
}

fn emit_foreground(win: WindowHandle) {
    // 切换前台窗口前先冲刷旧窗口残留鼠标位移，确保归属毫秒级精确
    flush_mouse_accum(true);
    let Some(info) = window_enum::app_info_of(win) else {
        return;
    };
    let app_id = info
        .exe_path
        .as_ref()
        .and_then(|p| p.file_name())
        .map(|n| n.to_string_lossy().to_lowercase())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| info.name.to_lowercase());
    emit(RawTelemetryEvent::ForegroundApp {
        app_id,
        app_name: info.name,
        exe_path: info.exe_path,
    });
}

fn telemetry_thread(
    tid_slot: Arc<AtomicU32>,
    enabled: Arc<AtomicBool>,
    stopped: Arc<AtomicBool>,
    callback: TelemetryCallback,
    ready: std::sync::mpsc::SyncSender<bool>,
) {
    TL_STATE.with(|slot| {
        *slot.borrow_mut() = Some(ThreadTelemetryState {
            enabled,
            stopped,
            callback,
        });
    });
    struct ClearTlsOnExit;
    impl Drop for ClearTlsOnExit {
        fn drop(&mut self) {
            RAW_REGISTERED.with(|reg| reg.set(false));
            TL_STATE.with(|slot| {
                *slot.borrow_mut() = None;
            });
        }
    }
    let _tls_guard = ClearTlsOnExit;

    // SAFETY: 专用线程注册 message-only 窗口接收 WM_INPUT + EVENT_SYSTEM_FOREGROUND，
    // 退出时清理钩子与窗口句柄。
    unsafe {
        let tid = GetCurrentThreadId();
        tid_slot.store(tid, Ordering::Release);

        let Ok(instance) = GetModuleHandleW(None) else {
            let _ = ready.send(false);
            return;
        };
        let class_name = w!("ClipFlowInputTelemetry");
        let class = WNDCLASSEXW {
            cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
            lpfnWndProc: Some(wnd_proc),
            hInstance: instance.into(),
            lpszClassName: class_name,
            ..Default::default()
        };
        RegisterClassExW(&class);

        let Ok(hwnd) = CreateWindowExW(
            WINDOW_EX_STYLE(0),
            class_name,
            w!("ClipFlow Input Telemetry"),
            WINDOW_STYLE(0),
            0,
            0,
            0,
            0,
            Some(HWND_MESSAGE),
            None,
            Some(instance.into()),
            None,
        ) else {
            tracing::warn!("创建 Raw Input 监听窗口失败");
            let _ = ready.send(false);
            return;
        };

        if is_enabled() {
            if let Err(err) = register_raw_input(hwnd) {
                tracing::warn!("注册 Raw Input 键鼠监听失败：{err}");
                let _ = DestroyWindow(hwnd);
                let _ = ready.send(false);
                return;
            }
            RAW_REGISTERED.with(|reg| reg.set(true));
        }

        // 不跳过本进程：在 ClipFlow 自己窗口里打字（如记便签、搜剪贴板）也准确归属到 ClipFlow
        let fg_hook = SetWinEventHook(
            EVENT_SYSTEM_FOREGROUND,
            EVENT_SYSTEM_FOREGROUND,
            None,
            Some(fg_win_event_proc),
            0,
            0,
            WINEVENT_OUTOFCONTEXT,
        );

        let _ = ready.send(true);

        // 启动时先抓取一次当前前台应用
        if let Some(fg) = window_enum::foreground_window() {
            emit_foreground(fg);
        }

        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }

        if RAW_REGISTERED.with(|reg| reg.replace(false)) {
            unregister_raw_input();
        }
        if !fg_hook.is_invalid() {
            let _ = UnhookWinEvent(fg_hook);
        }
        let _ = DestroyWindow(hwnd);
    }
}

unsafe extern "system" fn fg_win_event_proc(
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
    emit_foreground(WindowHandle(handle_of(hwnd)));
}

unsafe extern "system" fn wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if msg == WM_INPUT {
        // 暂停统计时立即通过 RIDEV_REMOVE 注销 Raw Input，彻底消除 1000–8000Hz WM_INPUT 内核唤醒
        if is_enabled() {
            handle_wm_input(lparam);
        } else {
            MOUSE_ACCUM.with(|acc| acc.set(0.0));
            RAW_REGISTERED.with(|reg| {
                if reg.replace(false) {
                    // SAFETY: 在所属消息循环线程上注销 Raw Input 设备。
                    unsafe {
                        unregister_raw_input();
                    }
                }
            });
        }
        return LRESULT(0);
    }
    // SAFETY: 原样转发非 WM_INPUT 消息。
    unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
}

fn handle_wm_input(lparam: LPARAM) {
    let hraw = HRAWINPUT(lparam.0 as *mut core::ffi::c_void);
    let mut raw = RAWINPUT::default();
    let mut size = std::mem::size_of::<RAWINPUT>() as u32;
    let header_size = std::mem::size_of::<RAWINPUTHEADER>() as u32;

    // SAFETY: 栈上 RAWINPUT 缓冲足够容纳键盘与鼠标标准包；返回值等于 u32::MAX 表示查询失败。
    let read = unsafe {
        GetRawInputData(
            hraw,
            RID_INPUT,
            Some(&mut raw as *mut RAWINPUT as *mut core::ffi::c_void),
            &mut size,
            header_size,
        )
    };
    if read == u32::MAX || read < header_size {
        return;
    }

    let hdev = raw.header.hDevice.0 as usize;
    if raw.header.dwType == RIM_TYPEKEYBOARD.0 {
        // SAFETY: dwType == RIM_TYPEKEYBOARD 时 union 活动字段为 keyboard。
        let kb = unsafe { raw.data.keyboard };
        handle_keyboard(kb, hdev);
    } else if raw.header.dwType == RIM_TYPEMOUSE.0 {
        // SAFETY: dwType == RIM_TYPEMOUSE 时 union 活动字段为 mouse。
        let mouse = unsafe { raw.data.mouse };
        handle_mouse(mouse, hdev);
    }
}

const RI_KEY_BREAK: u16 = 0x0001;
const RI_KEY_E0: u16 = 0x0002;
const RI_KEY_E1: u16 = 0x0004;
const KEYBOARD_OVERRUN_MAKE_CODE: u16 = 0x00FF;

fn handle_keyboard(kb: RAWKEYBOARD, hdev: usize) {
    // 忽略驱动注入的假扩展键（VKey == 0xFF）以及多键冲突溢出码（MakeCode == 0xFF）
    if kb.VKey == 0xFF || kb.MakeCode == KEYBOARD_OVERRUN_MAKE_CODE || (kb.MakeCode == 0 && kb.VKey == 0) {
        return;
    }
    let is_up = (kb.Flags & RI_KEY_BREAK) != 0;
    let is_e0 = (kb.Flags & RI_KEY_E0) != 0;
    let is_e1 = (kb.Flags & RI_KEY_E1) != 0;

    let Some(key_code) = map_scancode_to_tkl(kb.MakeCode, is_e0, is_e1, kb.VKey) else {
        return;
    };
    if hdev != 0 {
        LAST_KBD_HDEVICE.store(hdev, Ordering::Relaxed);
    }

    flush_mouse_accum(false);
    if is_up {
        emit(RawTelemetryEvent::KeyUp { key_code });
    } else {
        emit(RawTelemetryEvent::KeyDown {
            key_code,
            is_modifier: is_modifier_key(key_code),
        });
    }
}

const RI_MOUSE_LEFT_BUTTON_DOWN: u16 = 0x0001;
const RI_MOUSE_RIGHT_BUTTON_DOWN: u16 = 0x0004;
const RI_MOUSE_MIDDLE_BUTTON_DOWN: u16 = 0x0010;
const RI_MOUSE_WHEEL: u16 = 0x0400;
const RI_MOUSE_HWHEEL: u16 = 0x0800;
const MOUSE_MOVE_ABSOLUTE: u16 = 0x0001;
const MOUSE_VIRTUAL_DESKTOP: u16 = 0x0002;

fn handle_mouse(m: RAWMOUSE, hdev: usize) {
    // 仅统计纯相对物理位移（排除绝对坐标数位板/触控屏/RDP 虚拟桌面跳变），线程本地 40ms 合并降低 160 倍锁开销
    if (m.usFlags.0 & (MOUSE_MOVE_ABSOLUTE | MOUSE_VIRTUAL_DESKTOP)) == 0
        && (m.lLastX != 0 || m.lLastY != 0)
    {
        if hdev != 0 {
            LAST_MOUSE_HDEVICE.store(hdev, Ordering::Relaxed);
        }
        MOUSE_POLL.with(|p| p.borrow_mut().record_move());
        let dist = f64::from(m.lLastX).hypot(f64::from(m.lLastY));
        if dist > 0.0 && dist <= 2500.0 && dist.is_finite() {
            MOUSE_ACCUM.with(|acc| acc.set(acc.get() + dist));
            flush_mouse_accum(false);
        }
    }
    // SAFETY: 标准鼠标包使用 Anonymous.Anonymous 视图读取按钮状态与滚轮值。
    let (flags, data) = unsafe {
        (
            m.Anonymous.Anonymous.usButtonFlags,
            m.Anonymous.Anonymous.usButtonData,
        )
    };
    if flags != 0 && hdev != 0 {
        LAST_MOUSE_HDEVICE.store(hdev, Ordering::Relaxed);
    }
    if (flags & RI_MOUSE_LEFT_BUTTON_DOWN) != 0 {
        flush_mouse_accum(true);
        emit(RawTelemetryEvent::MouseClick {
            button: MouseButton::Left,
        });
    }
    if (flags & RI_MOUSE_RIGHT_BUTTON_DOWN) != 0 {
        flush_mouse_accum(true);
        emit(RawTelemetryEvent::MouseClick {
            button: MouseButton::Right,
        });
    }
    if (flags & RI_MOUSE_MIDDLE_BUTTON_DOWN) != 0 {
        flush_mouse_accum(true);
        emit(RawTelemetryEvent::MouseClick {
            button: MouseButton::Middle,
        });
    }
    if (flags & (RI_MOUSE_WHEEL | RI_MOUSE_HWHEEL)) != 0 {
        flush_mouse_accum(false);
        let delta = (data as i16).abs() as i32;
        let ticks = (delta / 120).max(1);
        emit(RawTelemetryEvent::MouseScroll { ticks });
    }
}

pub fn is_modifier_key(code: &str) -> bool {
    matches!(
        code,
        "ControlLeft"
            | "ControlRight"
            | "ShiftLeft"
            | "ShiftRight"
            | "AltLeft"
            | "AltRight"
            | "MetaLeft"
            | "MetaRight"
    )
}

/// 将 Windows PS/2 Set 1 硬件扫描码映射为标准 87 键 ANSI TKL 规范键码（对齐 W3C KeyboardEvent.code）。
pub fn map_scancode_to_tkl(
    make_code: u16,
    is_e0: bool,
    is_e1: bool,
    vkey: u16,
) -> Option<&'static str> {
    if is_e1 {
        return (make_code == 0x1D || vkey == 0x13).then_some("Pause");
    }
    if vkey == 0x13 {
        return Some("Pause");
    }
    if is_e0 {
        return match make_code {
            0x1C => Some("Enter"),        // 小键盘回车归入 Enter
            0x1D => Some("ControlRight"),
            0x35 => Some("Slash"),        // 小键盘除号归入 Slash
            0x36 => Some("ShiftRight"),
            0x37 => Some("PrintScreen"),
            0x38 => Some("AltRight"),
            0x47 => Some("Home"),
            0x48 => Some("ArrowUp"),
            0x49 => Some("PageUp"),
            0x4B => Some("ArrowLeft"),
            0x4D => Some("ArrowRight"),
            0x4F => Some("End"),
            0x50 => Some("ArrowDown"),
            0x51 => Some("PageDown"),
            0x52 => Some("Insert"),
            0x53 => Some("Delete"),
            0x5B => Some("MetaLeft"),
            0x5C => Some("MetaRight"),
            0x5D => Some("ContextMenu"),
            _ => None,
        };
    }

    match make_code {
        // Row 0 — Esc + F1..F12 + Nav top
        0x01 => Some("Escape"),
        0x3B => Some("F1"),
        0x3C => Some("F2"),
        0x3D => Some("F3"),
        0x3E => Some("F4"),
        0x3F => Some("F5"),
        0x40 => Some("F6"),
        0x41 => Some("F7"),
        0x42 => Some("F8"),
        0x43 => Some("F9"),
        0x44 => Some("F10"),
        0x57 => Some("F11"),
        0x58 => Some("F12"),
        0x46 => Some("ScrollLock"),

        // Row 1 — Number row
        0x29 => Some("Backquote"),
        0x02 => Some("Digit1"),
        0x03 => Some("Digit2"),
        0x04 => Some("Digit3"),
        0x05 => Some("Digit4"),
        0x06 => Some("Digit5"),
        0x07 => Some("Digit6"),
        0x08 => Some("Digit7"),
        0x09 => Some("Digit8"),
        0x0A => Some("Digit9"),
        0x0B => Some("Digit0"),
        0x0C => Some("Minus"),
        0x0D => Some("Equal"),
        0x0E => Some("Backspace"),

        // Row 2 — QWERTY
        0x0F => Some("Tab"),
        0x10 => Some("KeyQ"),
        0x11 => Some("KeyW"),
        0x12 => Some("KeyE"),
        0x13 => Some("KeyR"),
        0x14 => Some("KeyT"),
        0x15 => Some("KeyY"),
        0x16 => Some("KeyU"),
        0x17 => Some("KeyI"),
        0x18 => Some("KeyO"),
        0x19 => Some("KeyP"),
        0x1A => Some("BracketLeft"),
        0x1B => Some("BracketRight"),
        0x2B => Some("Backslash"),

        // Row 3 — Home row
        0x3A => Some("CapsLock"),
        0x1E => Some("KeyA"),
        0x1F => Some("KeyS"),
        0x20 => Some("KeyD"),
        0x21 => Some("KeyF"),
        0x22 => Some("KeyG"),
        0x23 => Some("KeyH"),
        0x24 => Some("KeyJ"),
        0x25 => Some("KeyK"),
        0x26 => Some("KeyL"),
        0x27 => Some("Semicolon"),
        0x28 => Some("Quote"),
        0x1C => Some("Enter"),

        // Row 4 — Bottom alpha
        0x2A => Some("ShiftLeft"),
        0x2C => Some("KeyZ"),
        0x2D => Some("KeyX"),
        0x2E => Some("KeyC"),
        0x2F => Some("KeyV"),
        0x30 => Some("KeyB"),
        0x31 => Some("KeyN"),
        0x32 => Some("KeyM"),
        0x33 => Some("Comma"),
        0x34 => Some("Period"),
        0x35 => Some("Slash"),
        0x36 => Some("ShiftRight"),

        // Row 5 — Spacebar row
        0x1D => Some("ControlLeft"),
        0x38 => Some("AltLeft"),
        0x39 => Some("Space"),

        // 兼容偶尔外接 104 键小键盘时的数字/方向回退，不丢失击键并点亮对应主区键位
        0x47 => Some(if vkey == 0x24 { "Home" } else { "Digit7" }),
        0x48 => Some(if vkey == 0x26 { "ArrowUp" } else { "Digit8" }),
        0x49 => Some(if vkey == 0x21 { "PageUp" } else { "Digit9" }),
        0x4A => Some("Minus"),
        0x4B => Some(if vkey == 0x25 { "ArrowLeft" } else { "Digit4" }),
        0x4C => Some("Digit5"),
        0x4D => Some(if vkey == 0x27 { "ArrowRight" } else { "Digit6" }),
        0x4E => Some("Equal"),
        0x4F => Some(if vkey == 0x23 { "End" } else { "Digit1" }),
        0x50 => Some(if vkey == 0x28 { "ArrowDown" } else { "Digit2" }),
        0x51 => Some(if vkey == 0x22 { "PageDown" } else { "Digit3" }),
        0x52 => Some(if vkey == 0x2D { "Insert" } else { "Digit0" }),
        0x53 => Some(if vkey == 0x2E { "Delete" } else { "Period" }),
        _ => None,
    }
}

// ───────────────────────── 本机键鼠硬件自动识别与画像 ─────────────────────────

pub fn snap_polling_rate(raw_hz: u32) -> u32 {
    const TIERS: [u32; 7] = [125, 250, 500, 1000, 2000, 4000, 8000];
    if raw_hz < 60 {
        return 0;
    }
    let mut best = TIERS[0];
    let mut best_diff = raw_hz.abs_diff(best);
    for &tier in &TIERS[1..] {
        let d = raw_hz.abs_diff(tier);
        if d < best_diff {
            best_diff = d;
            best = tier;
        }
    }
    best
}

#[derive(Default)]
struct RawHidAggregate {
    id: String,
    vid: Option<String>,
    pid: Option<String>,
    ble_mac: Option<String>,
    mfg: String,
    product: String,
    ble_friendly: String,
    has_kbd: bool,
    has_mouse: bool,
    kbd_mi: Option<u32>,
    mouse_mi: Option<u32>,
    kbd_active: bool,
    mouse_active: bool,
    button_count: Option<u32>,
    key_count: Option<u32>,
}

/// 枚举本机真实物理键盘与鼠标（自动过滤虚拟驱动、结合 HID 描述符与 BLE 注册表名称、标注实时活跃设备）。
pub fn detect_hardware() -> InputHardwareSnapshot {
    let active_kbd = LAST_KBD_HDEVICE.load(Ordering::Relaxed);
    let active_mouse = LAST_MOUSE_HDEVICE.load(Ordering::Relaxed);

    let mut count = 0u32;
    let elem_size = std::mem::size_of::<RAWINPUTDEVICELIST>() as u32;
    // SAFETY: 标准两次调用模式：首次传 None 获取设备数量，二次传入缓冲拉取列表。
    unsafe {
        if GetRawInputDeviceList(None, &mut count, elem_size) == u32::MAX || count == 0 {
            return InputHardwareSnapshot {
                measured_mouse_hz: MEASURED_MOUSE_HZ.load(Ordering::Relaxed),
                ..Default::default()
            };
        }
    }
    let mut list = vec![RAWINPUTDEVICELIST::default(); count as usize];
    let got = unsafe { GetRawInputDeviceList(Some(list.as_mut_ptr()), &mut count, elem_size) };
    if got == u32::MAX {
        return InputHardwareSnapshot {
            measured_mouse_hz: MEASURED_MOUSE_HZ.load(Ordering::Relaxed),
            ..Default::default()
        };
    }
    list.truncate(got as usize);

    let mut grouped: BTreeMap<String, RawHidAggregate> = BTreeMap::new();

    for dev in list {
        let is_kbd = dev.dwType == RIM_TYPEKEYBOARD;
        let is_mouse = dev.dwType == RIM_TYPEMOUSE;
        if !is_kbd && !is_mouse {
            continue;
        }
        let Some(path) = query_device_path(dev.hDevice) else {
            continue;
        };
        if is_virtual_device_path(&path) {
            continue;
        }
        let parsed = parse_hid_path(&path);
        let Some(phys_id) = parsed.physical_id.clone() else {
            continue;
        };

        let (mfg, prod) = query_hid_strings(&path);
        let dev_info = query_device_info(dev.hDevice);

        let entry = grouped
            .entry(phys_id.clone())
            .or_insert_with(|| RawHidAggregate {
                id: phys_id,
                vid: parsed.vid.clone(),
                pid: parsed.pid.clone(),
                ble_mac: parsed.ble_mac.clone(),
                ..Default::default()
            });

        if entry.mfg.is_empty() && !mfg.is_empty() {
            entry.mfg = mfg;
        }
        if entry.product.is_empty() && !prod.is_empty() {
            entry.product = prod;
        }
        if entry.ble_friendly.is_empty() {
            if let Some(mac) = entry.ble_mac.as_deref() {
                if let Some(name) = query_ble_friendly_name(mac) {
                    entry.ble_friendly = name;
                }
            }
        }

        let hval = dev.hDevice.0 as usize;
        if is_kbd {
            entry.has_kbd = true;
            if parsed.mi.is_some() && entry.kbd_mi.is_none_or(|cur| parsed.mi.unwrap_or(99) < cur) {
                entry.kbd_mi = parsed.mi;
            }
            if active_kbd != 0 && hval == active_kbd {
                entry.kbd_active = true;
            }
            if let Some(keys) = dev_info.0 {
                if keys > 0 {
                    entry.key_count = Some(keys);
                }
            }
        }
        if is_mouse {
            entry.has_mouse = true;
            if parsed.mi.is_some()
                && entry.mouse_mi.is_none_or(|cur| parsed.mi.unwrap_or(99) < cur)
            {
                entry.mouse_mi = parsed.mi;
            }
            if active_mouse != 0 && hval == active_mouse {
                entry.mouse_active = true;
            }
            if let Some(btns) = dev_info.1 {
                if btns > 0 {
                    entry.button_count = Some(btns);
                }
            }
        }
    }

    let mut keyboards = Vec::new();
    let mut mice = Vec::new();

    for agg in grouped.into_values() {
        if let Some(dev) = enrich_device_profile(&agg) {
            if dev.kind == "keyboard" {
                keyboards.push(dev);
            } else {
                mice.push(dev);
            }
        }
    }

    // 活跃设备优先，其次优先有明确品牌/型号的独立硬件
    let sort_key = |d: &DetectedInputDevice| {
        (
            !d.is_active,
            d.name.eq_ignore_ascii_case("Wireless Device")
                || d.name.eq_ignore_ascii_case("USB Receiver"),
            d.name.to_lowercase(),
        )
    };
    keyboards.sort_by_key(sort_key);
    mice.sort_by_key(sort_key);

    let active_keyboard_id = keyboards
        .iter()
        .find(|d| d.is_active)
        .or_else(|| keyboards.first())
        .map(|d| d.id.clone());
    let active_mouse_id = mice
        .iter()
        .find(|d| d.is_active)
        .or_else(|| mice.first())
        .map(|d| d.id.clone());

    InputHardwareSnapshot {
        keyboards,
        mice,
        measured_mouse_hz: MEASURED_MOUSE_HZ.load(Ordering::Relaxed),
        active_keyboard_id,
        active_mouse_id,
    }
}

fn query_device_path(hdevice: HANDLE) -> Option<String> {
    let mut len = 0u32;
    // SAFETY: 首次传 None 仅请求缓冲区长度（单位：UTF-16 字符数）。
    unsafe {
        if GetRawInputDeviceInfoW(Some(hdevice), RIDI_DEVICENAME, None, &mut len) == u32::MAX
            || len == 0
        {
            return None;
        }
    }
    let mut buf = vec![0u16; len as usize + 2];
    let mut size = len;
    let got = unsafe {
        GetRawInputDeviceInfoW(
            Some(hdevice),
            RIDI_DEVICENAME,
            Some(buf.as_mut_ptr() as *mut core::ffi::c_void),
            &mut size,
        )
    };
    if got == u32::MAX {
        return None;
    }
    let nul = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    Some(String::from_utf16_lossy(&buf[..nul]))
}

fn query_device_info(hdevice: HANDLE) -> (Option<u32>, Option<u32>) {
    let mut info = RID_DEVICE_INFO {
        cbSize: std::mem::size_of::<RID_DEVICE_INFO>() as u32,
        ..Default::default()
    };
    let mut size = info.cbSize;
    // SAFETY: cbSize 已设为 RID_DEVICE_INFO 结构体字节大小，按 dwType 读取对应 union 成员。
    let got = unsafe {
        GetRawInputDeviceInfoW(
            Some(hdevice),
            RIDI_DEVICEINFO,
            Some(&mut info as *mut RID_DEVICE_INFO as *mut core::ffi::c_void),
            &mut size,
        )
    };
    if got == u32::MAX {
        return (None, None);
    }
    if info.dwType == RIM_TYPEKEYBOARD {
        let keys = unsafe { info.Anonymous.keyboard.dwNumberOfKeysTotal };
        (Some(keys), None)
    } else if info.dwType == RIM_TYPEMOUSE {
        let btns = unsafe { info.Anonymous.mouse.dwNumberOfButtons };
        (None, Some(btns))
    } else {
        (None, None)
    }
}

fn query_hid_strings(path: &str) -> (String, String) {
    let wide: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();
    // SAFETY: 以 0 权限位（仅元数据查询，无需管理员权限）只读打开 HID 符号链接并查询标准字符串描述符。
    let handle = unsafe {
        CreateFileW(
            PCWSTR(wide.as_ptr()),
            0,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            None,
            OPEN_EXISTING,
            FILE_FLAGS_AND_ATTRIBUTES(0),
            None,
        )
    };
    let Ok(h) = handle else {
        return (String::new(), String::new());
    };

    let mut mfg_buf = [0u16; 128];
    let mfg = unsafe {
        if HidD_GetManufacturerString(
            h,
            mfg_buf.as_mut_ptr() as *mut core::ffi::c_void,
            (mfg_buf.len() * 2) as u32,
        ) {
            utf16_z_to_string(&mfg_buf)
        } else {
            String::new()
        }
    };

    let mut prod_buf = [0u16; 128];
    let prod = unsafe {
        if HidD_GetProductString(
            h,
            prod_buf.as_mut_ptr() as *mut core::ffi::c_void,
            (prod_buf.len() * 2) as u32,
        ) {
            utf16_z_to_string(&prod_buf)
        } else {
            String::new()
        }
    };

    unsafe {
        let _ = CloseHandle(h);
    }
    (mfg, prod)
}

fn query_ble_friendly_name(mac: &str) -> Option<String> {
    let key_path = format!("SYSTEM\\CurrentControlSet\\Enum\\BTHLE\\DEV_{mac}");
    let wide_path: Vec<u16> = key_path.encode_utf16().chain(std::iter::once(0)).collect();
    let mut parent = HKEY::default();
    // SAFETY: 只读打开 HKLM 蓝牙 LE 枚举键，查首个实例的 FriendlyName，查完立刻关闭句柄。
    let err = unsafe {
        RegOpenKeyExW(
            HKEY_LOCAL_MACHINE,
            PCWSTR(wide_path.as_ptr()),
            Some(0),
            KEY_READ,
            &mut parent,
        )
    };
    if err.is_err() {
        return None;
    }

    let mut sub_buf = [0u16; 256];
    let mut sub_len = sub_buf.len() as u32;
    let enum_err = unsafe {
        RegEnumKeyExW(
            parent,
            0,
            Some(PWSTR(sub_buf.as_mut_ptr())),
            &mut sub_len,
            None,
            None,
            None,
            None,
        )
    };
    let mut result = None;
    if enum_err.is_ok() {
        let mut child = HKEY::default();
        let open_child = unsafe {
            RegOpenKeyExW(
                parent,
                PCWSTR(sub_buf.as_ptr()),
                Some(0),
                KEY_READ,
                &mut child,
            )
        };
        if open_child.is_ok() {
            let mut val_type = REG_VALUE_TYPE(0);
            let mut bytes = [0u8; 512];
            let mut byte_len = bytes.len() as u32;
            let q = unsafe {
                RegQueryValueExW(
                    child,
                    w!("FriendlyName"),
                    None,
                    Some(&mut val_type),
                    Some(bytes.as_mut_ptr()),
                    Some(&mut byte_len),
                )
            };
            if q.is_ok() && val_type == REG_SZ && byte_len >= 2 {
                let u16s: Vec<u16> = bytes[..(byte_len as usize) & !1]
                    .chunks_exact(2)
                    .map(|c| u16::from_le_bytes([c[0], c[1]]))
                    .collect();
                let s = utf16_z_to_string(&u16s);
                if !s.is_empty() {
                    result = Some(s);
                }
            }
            unsafe {
                let _ = RegCloseKey(child);
            }
        }
    }
    unsafe {
        let _ = RegCloseKey(parent);
    }
    result
}

fn utf16_z_to_string(buf: &[u16]) -> String {
    let nul = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..nul]).trim().to_string()
}

struct ParsedHidPath {
    physical_id: Option<String>,
    vid: Option<String>,
    pid: Option<String>,
    ble_mac: Option<String>,
    mi: Option<u32>,
}

fn is_virtual_device_path(path: &str) -> bool {
    let up = path.to_ascii_uppercase();
    up.contains("HID_DEVICE_SYSTEM_VHF")
        || up.contains("RDP_KBD")
        || up.contains("RDP_MOU")
        || up.contains("ROOT#")
        || up.contains("LGHUBDEVICE")
        || (up.contains("VID_046D") && up.contains("PID_C232"))
}

fn extract_hex_after(upper: &str, marker: &str, min_len: usize, max_len: usize) -> Option<String> {
    let pos = upper.find(marker)?;
    let rest = &upper[pos + marker.len()..];
    let hex: String = rest
        .chars()
        .take(max_len)
        .take_while(|c| c.is_ascii_hexdigit())
        .collect();
    if hex.len() >= min_len {
        Some(hex)
    } else {
        None
    }
}

fn parse_hid_path(path: &str) -> ParsedHidPath {
    let up = path.to_ascii_uppercase();

    // 标准 USB HID: VID_35BB&PID_D00B&MI_02
    let mut vid = extract_hex_after(&up, "VID_", 4, 4);
    let mut pid = extract_hex_after(&up, "PID_", 4, 4);

    // 蓝牙 LE GATT HID: DEV_VID&02245A_PID&8276_REV&0001_D30277079082
    if vid.is_none() {
        if let Some(raw) = extract_hex_after(&up, "VID&", 4, 8) {
            let trimmed = if raw.len() > 4 {
                raw[raw.len() - 4..].to_string()
            } else {
                raw
            };
            vid = Some(trimmed);
        }
    }
    if pid.is_none() {
        pid = extract_hex_after(&up, "PID&", 4, 4);
    }

    let ble_mac = if up.contains("{00001812-") || up.contains("BTHLE") {
        extract_hex_after(&up, "REV&", 4, 4).and_then(|rev| {
            let needle = format!("REV&{rev}_");
            extract_hex_after(&up, &needle, 12, 12).map(|m| m.to_ascii_lowercase())
        })
    } else {
        None
    };

    let mi = extract_hex_after(&up, "MI_", 2, 2).and_then(|s| u32::from_str_radix(&s, 16).ok());

    let physical_id = if let Some(mac) = &ble_mac {
        Some(format!("ble:{mac}"))
    } else if let (Some(v), Some(p)) = (&vid, &pid) {
        Some(format!("usb:{}:{}", v.to_ascii_lowercase(), p.to_ascii_lowercase()))
    } else {
        None
    };

    ParsedHidPath {
        physical_id,
        vid,
        pid,
        ble_mac,
        mi,
    }
}

fn enrich_device_profile(agg: &RawHidAggregate) -> Option<DetectedInputDevice> {
    let vid = agg.vid.as_deref().unwrap_or("");
    let pid = agg.pid.as_deref().unwrap_or("");
    let raw_name = if !agg.ble_friendly.is_empty() {
        agg.ble_friendly.as_str()
    } else {
        agg.product.as_str()
    };
    let name_up = raw_name.to_ascii_uppercase();
    let mfg_up = agg.mfg.to_ascii_uppercase();

    // 1. 精准型号档案识别（覆盖常见主流无线/机械键盘与电竞鼠标）
    if (vid == "35BB" && pid == "D00B") || name_up.contains("G5M PRO") || name_up.contains("HECATE")
    {
        return Some(DetectedInputDevice {
            id: agg.id.clone(),
            kind: "mouse".into(),
            name: if raw_name.is_empty() {
                "HECATE G5M Pro".into()
            } else {
                raw_name.into()
            },
            brand: "Edifier HECATE".into(),
            connection: if agg.ble_mac.is_some() {
                "bluetooth".into()
            } else {
                "wireless_24g".into()
            },
            vid: agg.vid.clone(),
            pid: agg.pid.clone(),
            is_active: agg.mouse_active || agg.kbd_active,
            suggested_layout: None,
            suggested_shape: Some("symmetrical".into()),
            suggested_finish: "obsidian".into(),
            spec_badge: "PAW3395 · 65g · Q-Click 热插拔微动".into(),
            suggested_dpi: Some(1600),
            key_or_button_count: agg.button_count.or(Some(6)),
        });
    }

    if name_up.contains("IQUNIX") || (vid == "245A" && pid == "8276") {
        let is_q101 = name_up.contains("Q101") || name_up.contains("MQ80");
        return Some(DetectedInputDevice {
            id: agg.id.clone(),
            kind: "keyboard".into(),
            name: if raw_name.is_empty() {
                "IQUNIX Mechanical Keyboard".into()
            } else {
                raw_name.into()
            },
            brand: "IQUNIX".into(),
            connection: if agg.ble_mac.is_some() {
                "bluetooth".into()
            } else {
                "wireless_24g".into()
            },
            vid: agg.vid.clone(),
            pid: agg.pid.clone(),
            is_active: agg.kbd_active,
            suggested_layout: Some(if is_q101 { "compact75" } else { "tkl87" }.into()),
            suggested_shape: None,
            suggested_finish: "silver".into(),
            spec_badge: if is_q101 {
                "CNC 阳极铝 · 75% 矮轴蓝牙三模".into()
            } else {
                "CNC 全铝机身 · 无线机械键盘".into()
            },
            suggested_dpi: None,
            key_or_button_count: Some(if is_q101 { 80 } else { 87 }),
        });
    }

    if vid == "046D" && matches!(pid, "C547" | "C54D" | "C539" | "C53F" | "C541" | "C545") {
        return Some(DetectedInputDevice {
            id: agg.id.clone(),
            kind: "mouse".into(),
            name: if raw_name.is_empty() || name_up == "USB RECEIVER" {
                "Logitech LIGHTSPEED Mouse".into()
            } else {
                raw_name.into()
            },
            brand: "Logitech G".into(),
            connection: "wireless_24g".into(),
            vid: agg.vid.clone(),
            pid: agg.pid.clone(),
            is_active: agg.mouse_active,
            suggested_layout: None,
            suggested_shape: Some("symmetrical".into()),
            suggested_finish: "frost".into(),
            spec_badge: "LIGHTSPEED 2.4GHz · HERO 光学传感器".into(),
            suggested_dpi: Some(800),
            key_or_button_count: agg.button_count.or(Some(5)),
        });
    }

    if vid == "3151" && pid == "3020" {
        return Some(DetectedInputDevice {
            id: agg.id.clone(),
            kind: "keyboard".into(),
            name: if raw_name.is_empty() || name_up == "WIRELESS DEVICE" {
                "2.4G 无线机械键盘 (YICHIP)".into()
            } else {
                raw_name.into()
            },
            brand: "YICHIP 2.4G".into(),
            connection: "wireless_24g".into(),
            vid: agg.vid.clone(),
            pid: agg.pid.clone(),
            is_active: agg.kbd_active,
            suggested_layout: Some("tkl87".into()),
            suggested_shape: None,
            suggested_finish: "obsidian".into(),
            spec_badge: "2.4GHz 无线接收器 · 87 键 TKL 配列".into(),
            suggested_dpi: None,
            key_or_button_count: Some(87),
        });
    }

    // 2. 通用物理角色判定（优先关键词 → 再看接口序 MI_00 → 再看实际活跃端）
    let looks_mouse = name_up.contains("MOUSE")
        || name_up.contains("SUPERLIGHT")
        || name_up.contains("VIPER")
        || name_up.contains("DEATHADDER")
        || name_up.contains("G502")
        || name_up.contains("G304")
        || name_up.contains("MX MASTER")
        || name_up.contains("MX ANYWHERE")
        || name_up.contains("LAMZU")
        || name_up.contains("PULSAR")
        || name_up.contains("DRAGONFLY")
        || name_up.contains("FINALMOUSE");
    let looks_kbd = name_up.contains("KEYBOARD")
        || name_up.contains("KEYCHRON")
        || name_up.contains("WOOTING")
        || name_up.contains("NUPHY")
        || name_up.contains("HHKB")
        || name_up.contains("FILCO")
        || name_up.contains("LEOPOLD")
        || name_up.contains("AULA")
        || name_up.contains("BLACKWIDOW")
        || name_up.contains("HUNTSMAN");

    let is_keyboard = if looks_kbd && !looks_mouse {
        true
    } else if looks_mouse && !looks_kbd {
        false
    } else if agg.has_kbd && !agg.has_mouse {
        true
    } else if agg.has_mouse && !agg.has_kbd {
        false
    } else if agg.kbd_active && !agg.mouse_active {
        true
    } else if agg.mouse_active && !agg.kbd_active {
        false
    } else {
        agg.kbd_mi.unwrap_or(99) <= agg.mouse_mi.unwrap_or(99)
    };

    let connection = if agg.ble_mac.is_some() || name_up.contains("BT") || name_up.contains("BLE") {
        "bluetooth"
    } else if name_up.contains("WIRELESS")
        || name_up.contains("RECEIVER")
        || name_up.contains("2.4G")
        || name_up.contains("LIGHTSPEED")
        || name_up.contains("DONGLE")
    {
        "wireless_24g"
    } else {
        "wired"
    };

    let brand = infer_brand(vid, &agg.mfg, &name_up, &mfg_up);
    let display_name = if !raw_name.is_empty() {
        raw_name.to_string()
    } else if is_keyboard {
        format!("{brand} Keyboard")
    } else {
        format!("{brand} Mouse")
    };

    if is_keyboard {
        let layout = if name_up.contains("60") || name_up.contains("65") || name_up.contains("68") {
            "compact65"
        } else if name_up.contains("75") || name_up.contains("80") || name_up.contains("84") {
            "compact75"
        } else if name_up.contains("104") || name_up.contains("108") || name_up.contains("98") {
            "full104"
        } else {
            "tkl87"
        };
        let finish = if name_up.contains("APPLE") || name_up.contains("MAGIC") || vid == "05AC" {
            "silver"
        } else {
            "obsidian"
        };
        let conn_label = match connection {
            "bluetooth" => "蓝牙无线",
            "wireless_24g" => "2.4GHz 无线",
            _ => "USB 有线",
        };
        Some(DetectedInputDevice {
            id: agg.id.clone(),
            kind: "keyboard".into(),
            name: display_name,
            brand,
            connection: connection.into(),
            vid: agg.vid.clone(),
            pid: agg.pid.clone(),
            is_active: agg.kbd_active,
            suggested_layout: Some(layout.into()),
            suggested_shape: None,
            suggested_finish: finish.into(),
            spec_badge: format!("{conn_label} · HID 标准扫描码"),
            suggested_dpi: None,
            key_or_button_count: agg.key_count.or(Some(87)),
        })
    } else {
        let shape = if name_up.contains("DEATHADDER")
            || name_up.contains("G502")
            || name_up.contains("MX MASTER")
            || name_up.contains("ERGO")
        {
            "ergonomic"
        } else if name_up.contains("ANYWHERE") || name_up.contains("MAGIC") {
            "compact"
        } else {
            "symmetrical"
        };
        let conn_label = match connection {
            "bluetooth" => "蓝牙无线",
            "wireless_24g" => "2.4GHz 无线",
            _ => "USB 有线",
        };
        Some(DetectedInputDevice {
            id: agg.id.clone(),
            kind: "mouse".into(),
            name: display_name,
            brand,
            connection: connection.into(),
            vid: agg.vid.clone(),
            pid: agg.pid.clone(),
            is_active: agg.mouse_active,
            suggested_layout: None,
            suggested_shape: Some(shape.into()),
            suggested_finish: "obsidian".into(),
            spec_badge: format!("{conn_label} · Raw Input 传感器"),
            suggested_dpi: Some(800),
            key_or_button_count: agg.button_count.or(Some(5)),
        })
    }
}

fn infer_brand(vid: &str, mfg: &str, name_up: &str, mfg_up: &str) -> String {
    match vid {
        "046D" => return "Logitech".into(),
        "1532" => return "Razer".into(),
        "05AC" | "004C" => return "Apple".into(),
        "3434" => return "Keychron".into(),
        "31E3" => return "Wooting".into(),
        "19F5" => return "NuPhy".into(),
        "1038" => return "SteelSeries".into(),
        "1B1C" => return "Corsair".into(),
        "0B05" => return "ASUS ROG".into(),
        "046A" => return "Cherry".into(),
        "35BB" => return "Edifier HECATE".into(),
        "3151" => return "YICHIP".into(),
        _ => {}
    }
    if name_up.contains("IQUNIX") {
        return "IQUNIX".into();
    }
    if !mfg.is_empty() && !mfg_up.contains("STANDARD") && !mfg_up.contains("GENERIC") {
        return mfg.to_string();
    }
    "HID".into()
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::*;

    #[test]
    fn scancode_map_covers_all_87_tkl_keys() {
        let mut seen: HashSet<&'static str> = HashSet::new();
        for sc in 0u16..=0x7F {
            if let Some(k) = map_scancode_to_tkl(sc, false, false, 0) {
                seen.insert(k);
            }
            if let Some(k) = map_scancode_to_tkl(sc, true, false, 0) {
                seen.insert(k);
            }
        }
        if let Some(k) = map_scancode_to_tkl(0x1D, false, true, 0x13) {
            seen.insert(k);
        }
        assert_eq!(seen.len(), 87, "mapped {} keys: {:?}", seen.len(), seen);
        assert!(seen.contains("Escape"));
        assert!(seen.contains("PrintScreen"));
        assert!(seen.contains("Pause"));
        assert!(seen.contains("MetaLeft"));
        assert!(seen.contains("ContextMenu"));
        assert!(seen.contains("ArrowUp"));
    }

    #[test]
    fn hid_path_parser_handles_usb_ble_and_virtual_filters() {
        assert!(is_virtual_device_path(
            r"\\?\HID#HID_DEVICE_SYSTEM_VHF&Col01#2&1c7a88b2&0&0000#{884b96c3}"
        ));
        assert!(is_virtual_device_path(
            r"\\?\HID#VID_046D&PID_C232#2&2079ce7f&0&0000#{884b96c3}"
        ));

        let g5m = parse_hid_path(
            r"\\?\HID#VID_35BB&PID_D00B&MI_02#a&183dfc9c&0&0000#{378de44c}",
        );
        assert_eq!(g5m.physical_id.as_deref(), Some("usb:35bb:d00b"));
        assert_eq!(g5m.vid.as_deref(), Some("35BB"));
        assert_eq!(g5m.pid.as_deref(), Some("D00B"));
        assert_eq!(g5m.mi, Some(2));

        let ble = parse_hid_path(
            r"\\?\HID#{00001812-0000-1000-8000-00805f9b34fb}_Dev_VID&02245a_PID&8276_REV&0001_d30277079082&Col01#d&1c2b690c&0&0000",
        );
        assert_eq!(ble.physical_id.as_deref(), Some("ble:d30277079082"));
        assert_eq!(ble.vid.as_deref(), Some("245A"));
        assert_eq!(ble.pid.as_deref(), Some("8276"));
        assert_eq!(ble.ble_mac.as_deref(), Some("d30277079082"));
    }

    #[test]
    fn enrich_profiles_classify_known_mice_and_keyboards() {
        let g5m = RawHidAggregate {
            id: "usb:35bb:d00b".into(),
            vid: Some("35BB".into()),
            pid: Some("D00B".into()),
            mfg: "NordicSemiconductor".into(),
            product: "HECATE G5M Pro".into(),
            has_kbd: true,
            has_mouse: true,
            mouse_active: true,
            ..Default::default()
        };
        let d1 = enrich_device_profile(&g5m).unwrap();
        assert_eq!(d1.kind, "mouse");
        assert_eq!(d1.brand, "Edifier HECATE");
        assert_eq!(d1.suggested_dpi, Some(1600));

        let iqunix = RawHidAggregate {
            id: "ble:d30277079082".into(),
            vid: Some("245A".into()),
            pid: Some("8276".into()),
            ble_mac: Some("d30277079082".into()),
            ble_friendly: "IQUNIX Q101 BT3".into(),
            has_kbd: true,
            has_mouse: true,
            kbd_active: true,
            ..Default::default()
        };
        let d2 = enrich_device_profile(&iqunix).unwrap();
        assert_eq!(d2.kind, "keyboard");
        assert_eq!(d2.name, "IQUNIX Q101 BT3");
        assert_eq!(d2.suggested_layout.as_deref(), Some("compact75"));
        assert_eq!(d2.connection, "bluetooth");

        assert_eq!(snap_polling_rate(980), 1000);
        assert_eq!(snap_polling_rate(3850), 4000);
        assert_eq!(snap_polling_rate(130), 125);
        assert_eq!(snap_polling_rate(20), 0);
    }
}
