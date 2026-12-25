//! Windows 屏幕时间采集底层（前台窗口 / UWP 解包 / 锁屏与壳面过滤 / 空闲计时 / WASAPI 伴随音轨 / 唤回心流窗 / 磁盘余量）。
//!
//! 版权致谢：前台窗口归属、壳面过滤与 WASAPI 音频会话采样逻辑参考并移植自
//! Patina (https://github.com/Ceceliaee/patina, MIT License, Copyright (c) 2026 Ceceliaee)，
//! 已按 ClipFlow 规范清理全部运行时 unwrap/expect，并复用 `window_enum` 的 PE FileDescription 缓存与 UWP 子进程解析。

use std::cell::RefCell;
use std::collections::HashSet;
use std::path::Path;

use windows::core::Interface;
use windows::Win32::Foundation::{CloseHandle, HWND, RECT, S_FALSE, S_OK};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS};
use windows::Win32::Graphics::Gdi::{
    GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONULL,
};
use windows::Win32::Media::Audio::{
    eMultimedia, eRender, AudioSessionStateActive, IAudioSessionControl2, IAudioSessionManager2,
    IMMDeviceEnumerator, MMDeviceEnumerator,
};
use windows::Win32::Storage::FileSystem::{
    CreateFileW, GetDiskFreeSpaceExW, GetFileInformationByHandle,
    GetVolumeNameForVolumeMountPointW, GetVolumePathNameW, BY_HANDLE_FILE_INFORMATION,
    FILE_FLAG_BACKUP_SEMANTICS, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
    OPEN_EXISTING,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
};
use windows::Win32::System::SystemInformation::GetTickCount;
use windows::Win32::System::Threading::GetCurrentProcessId;
use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
use windows::Win32::UI::Shell::{
    SHQueryUserNotificationState, QUNS_APP, QUNS_BUSY, QUNS_PRESENTATION_MODE, QUNS_QUIET_TIME,
    QUNS_RUNNING_D3D_FULL_SCREEN,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetAncestor, GetClassNameW, GetForegroundWindow, GetWindow, GetWindowLongPtrW, GetWindowRect,
    GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible,
    SetForegroundWindow, ShowWindow, GA_ROOT, GA_ROOTOWNER, GWL_EXSTYLE, GW_OWNER, SW_RESTORE,
    WS_EX_TOOLWINDOW,
};

use super::util::{from_wide, handle_of, hwnd as to_hwnd, pcwstr, wide};
use super::window_enum;
use crate::platform::{
    ActiveAudioApp, ActiveWindowSample, PhysicalRect, SystemDndState, WindowHandle,
};

/// 查询 Windows 通知免打扰状态（直接移植自 Mystic-Stars/echo `dnd.rs`）。
pub fn query_system_dnd() -> SystemDndState {
    // SAFETY: 只读 Shell 通知状态查询。
    let Ok(state) = (unsafe { SHQueryUserNotificationState() }) else {
        return SystemDndState::default();
    };
    SystemDndState {
        fullscreen: matches!(state, QUNS_BUSY | QUNS_RUNNING_D3D_FULL_SCREEN | QUNS_APP),
        presentation: state == QUNS_PRESENTATION_MODE,
        focus_assist: state == QUNS_QUIET_TIME,
    }
}

const MAX_TITLE_CHARS: usize = 512;
const MAX_AUDIO_SESSIONS: usize = 48;

/// 采集一次前台活动窗口与系统空闲时长快照。
pub fn sample_active_window() -> ActiveWindowSample {
    let idle_ms = query_idle_ms();

    // SAFETY: 只读 Win32 窗口查询。
    let fg = unsafe { GetForegroundWindow() };
    if is_inactive_hwnd(fg) {
        return ActiveWindowSample {
            idle_ms,
            is_locked_or_inactive: true,
            ..Default::default()
        };
    }

    let root_owner = unsafe {
        let root = GetAncestor(fg, GA_ROOTOWNER);
        if root.0.is_null() {
            fg
        } else {
            root
        }
    };
    if is_inactive_hwnd(root_owner) {
        return ActiveWindowSample {
            idle_ms,
            is_locked_or_inactive: true,
            ..Default::default()
        };
    }

    let mut pid = 0u32;
    // SAFETY: 只读查询。
    unsafe { GetWindowThreadProcessId(root_owner, Some(&mut pid)) };
    let own_pid = unsafe { GetCurrentProcessId() };
    let is_own_process = pid != 0 && pid == own_pid;

    let window_class = read_window_class(fg);
    let raw_title = read_window_title(fg);
    let title = sanitize_title(&raw_title);

    let win_handle = WindowHandle(handle_of(root_owner));
    let Some(app_info) = window_enum::app_info_of(win_handle) else {
        return ActiveWindowSample {
            hwnd: handle_of(fg),
            idle_ms,
            is_locked_or_inactive: true,
            is_own_process,
            ..Default::default()
        };
    };

    let exe_key = app_info
        .exe_path
        .as_ref()
        .and_then(|p| p.file_name())
        .map(|n| n.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_else(|| app_info.name.to_ascii_lowercase());

    if exe_key.is_empty() || is_lock_or_shell_surface(root_owner, &exe_key, &window_class) {
        return ActiveWindowSample {
            hwnd: handle_of(fg),
            exe_key,
            display_name: app_info.name,
            exe_path: app_info.exe_path,
            title,
            idle_ms,
            is_locked_or_inactive: true,
            is_own_process,
        };
    }

    ActiveWindowSample {
        hwnd: handle_of(fg),
        exe_key,
        display_name: app_info.name,
        exe_path: app_info.exe_path,
        title,
        idle_ms,
        is_locked_or_inactive: false,
        is_own_process,
    }
}

/// 判断 WASAPI `IAudioSessionControl2::IsSystemSoundsSession()` 返回值是否应跳过：
/// `S_OK`（0）表示系统提示音，`S_FALSE`（1）表示正常应用音频会话；
/// 因 `S_FALSE.is_ok() == true`，绝不能使用 `.is_ok()` 判定系统音，否则会过滤掉全部正常媒体与通话会话（P1-02）。
#[inline]
pub(crate) fn should_skip_system_sounds_hr(hr: windows::core::HRESULT) -> bool {
    hr == S_OK || hr.is_err()
}

/// 线程本地复用的 WASAPI COM 上下文与 `IMMDeviceEnumerator`，避免每 10 秒重复 `CoInitializeEx`/`CoUninitialize`/`CoCreateInstance`。
struct ThreadAudioCom {
    enumerator: Option<IMMDeviceEnumerator>,
    should_uninit: bool,
}

impl ThreadAudioCom {
    fn init() -> Self {
        // SAFETY: 仅在调用线程首次查询时初始化 MTA COM；仅当返回 S_OK/S_FALSE 时记录成对反初始化。
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        let should_uninit = hr == S_OK || hr == S_FALSE;
        Self {
            enumerator: None,
            should_uninit,
        }
    }

    fn enumerator(&mut self) -> windows::core::Result<&IMMDeviceEnumerator> {
        if self.enumerator.is_none() {
            // SAFETY: 当前线程已初始化 COM；失败时保持 None 以便下次重试。
            let inst: IMMDeviceEnumerator =
                unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)? };
            self.enumerator = Some(inst);
        }
        self.enumerator
            .as_ref()
            .ok_or_else(|| windows::core::Error::from(windows::Win32::Foundation::E_FAIL))
    }

    fn invalidate(&mut self) {
        self.enumerator = None;
    }
}

impl Drop for ThreadAudioCom {
    fn drop(&mut self) {
        // 先释放 COM 接口引用，再按初始化配对结果反初始化 COM
        self.enumerator = None;
        if self.should_uninit {
            // SAFETY: 仅当本线程曾以 S_OK/S_FALSE 增加 COM 引用计数时成对释放。
            unsafe {
                CoUninitialize();
            }
            self.should_uninit = false;
        }
    }
}

thread_local! {
    static THREAD_AUDIO_COM: RefCell<Option<ThreadAudioCom>> = const { RefCell::new(None) };
}

/// 枚举当前默认播放设备上的活跃发声应用（跳过系统提示音与零 PID）。
pub fn list_active_audio_apps() -> Vec<ActiveAudioApp> {
    let mut out = Vec::new();
    let mut seen = HashSet::<String>::new();

    THREAD_AUDIO_COM.with(|slot| {
        let mut guard = slot.borrow_mut();
        let com = guard.get_or_insert_with(ThreadAudioCom::init);

        // SAFETY: 在当前线程复用的 COM 上下文中只读枚举活跃 WASAPI 音频会话；设备/服务异常时失效缓存安全降级。
        let result = (|| -> windows::core::Result<()> {
            unsafe {
                let enumerator = com.enumerator()?;
                let device = enumerator.GetDefaultAudioEndpoint(eRender, eMultimedia)?;
                let mgr: IAudioSessionManager2 = device.Activate(CLSCTX_ALL, None)?;
                let sessions = mgr.GetSessionEnumerator()?;
                let count = (sessions.GetCount()? as usize).min(MAX_AUDIO_SESSIONS);

                for i in 0..count {
                    let Ok(ctrl) = sessions.GetSession(i as i32) else {
                        continue;
                    };
                    let Ok(ctrl2) = ctrl.cast::<IAudioSessionControl2>() else {
                        continue;
                    };
                    if should_skip_system_sounds_hr(ctrl2.IsSystemSoundsSession()) {
                        continue;
                    }
                    let Ok(st) = ctrl2.GetState() else {
                        continue;
                    };
                    if st != AudioSessionStateActive {
                        continue;
                    }
                    let Ok(pid) = ctrl2.GetProcessId() else {
                        continue;
                    };
                    if pid == 0 {
                        continue;
                    }
                    let Some(info) = window_enum::app_info_of_pid(pid) else {
                        continue;
                    };
                    let exe_key = info
                        .exe_path
                        .as_ref()
                        .and_then(|p| p.file_name())
                        .map(|n| n.to_string_lossy().to_ascii_lowercase())
                        .unwrap_or_else(|| info.name.to_ascii_lowercase());
                    if exe_key.is_empty() || !seen.insert(exe_key.clone()) {
                        continue;
                    }
                    let is_call_like = is_call_app(&exe_key, &info.name);
                    out.push(ActiveAudioApp {
                        exe_key,
                        display_name: info.name,
                        is_call_like,
                    });
                }
                Ok(())
            }
        })();

        if result.is_err() || !com.should_uninit {
            // 音频设备拔出、AudioSrv 重启，或调用线程处于非本模块持有的 STA/外部 COM 公寓时，
            // 失效枚举器缓存避免公寓卸载后持有悬空代理
            com.invalidate();
        }
    });

    out
}

/// 查询指定前台窗口句柄所在物理显示器的屏幕坐标矩形（供多屏精准抓帧匹配使用）。
pub fn monitor_rect_for_window(handle: u64) -> Option<PhysicalRect> {
    if handle == 0 {
        return None;
    }
    let h = to_hwnd(handle);
    // SAFETY: 只读 Win32 显示器边界查询，先检查 IsWindow 避免失效句柄。
    unsafe {
        if !IsWindow(Some(h)).as_bool() {
            return None;
        }
        // 严格使用 MONITOR_DEFAULTTONULL：窗口完全离屏/无交集时返回无效句柄，绝不退回到邻近屏幕误拍（R1 / B3）
        let hmon = MonitorFromWindow(h, MONITOR_DEFAULTTONULL);
        if hmon.is_invalid() {
            return None;
        }
        let mut info = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if !GetMonitorInfoW(hmon, &mut info).as_bool() {
            return None;
        }
        let r = info.rcMonitor;
        let w = (r.right - r.left).max(0) as u32;
        let h_px = (r.bottom - r.top).max(0) as u32;
        if w == 0 || h_px == 0 {
            return None;
        }
        Some(PhysicalRect::new(r.left, r.top, w, h_px))
    }
}

/// 查询指定窗口的物理屏幕矩形（先解析顶层根窗口防子浮窗误裁，优先 DWM 真实可见边框过滤透明阴影区，回退 `GetWindowRect`）。
pub fn window_rect_for_handle(handle: u64) -> Option<PhysicalRect> {
    if handle == 0 {
        return None;
    }
    let raw = to_hwnd(handle);
    // SAFETY: 只读 Win32 窗口外框查询，先校验 IsWindow。
    unsafe {
        if !IsWindow(Some(raw)).as_bool() {
            return None;
        }
        let root = GetAncestor(raw, GA_ROOT);
        let h = if !root.is_invalid() && IsWindow(Some(root)).as_bool() {
            root
        } else {
            raw
        };
        if IsIconic(h).as_bool() || !IsWindowVisible(h).as_bool() {
            return None;
        }
        let mut rect = RECT::default();
        let dwm_ok = DwmGetWindowAttribute(
            h,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            (&mut rect as *mut RECT).cast(),
            std::mem::size_of::<RECT>() as u32,
        )
        .is_ok();
        if !dwm_ok && GetWindowRect(h, &mut rect).is_err() {
            return None;
        }
        let w = (rect.right - rect.left).max(0) as u32;
        let h_px = (rect.bottom - rect.top).max(0) as u32;
        if w < 120 || h_px < 100 {
            return None;
        }
        Some(PhysicalRect::new(rect.left, rect.top, w, h_px))
    }
}

/// 将指定窗口句柄置回前台（供灵动岛分心轻提「切回上一心流窗口 ↩」使用）。
pub fn focus_window_handle(handle: u64) -> bool {
    if handle == 0 {
        return false;
    }
    let h = to_hwnd(handle);
    // SAFETY: 先检查 IsWindow 防止无效句柄，最小化时先还原再置前。
    unsafe {
        if !IsWindow(Some(h)).as_bool() {
            return false;
        }
        if IsIconic(h).as_bool() {
            let _ = ShowWindow(h, SW_RESTORE);
        }
        SetForegroundWindow(h).as_bool()
    }
}

/// 当原窗口句柄已关闭时，回退查找同 `exe_key` 的存活可见顶层窗口并置前。
pub fn focus_window_by_exe(exe_key: &str) -> bool {
    let target = exe_key.trim().to_ascii_lowercase();
    if target.is_empty() {
        return false;
    }
    let Ok(windows) = window_enum::enumerate_top_level() else {
        return false;
    };
    for w in windows {
        let Some(info) = window_enum::app_info_of(w.handle) else {
            continue;
        };
        let key = info
            .exe_path
            .as_ref()
            .and_then(|p| p.file_name())
            .map(|n| n.to_string_lossy().to_ascii_lowercase())
            .unwrap_or_else(|| info.name.to_ascii_lowercase());
        if key == target && focus_window_handle(w.handle.0) {
            return true;
        }
    }
    false
}

/// 查询目标路径所在磁盘卷的 `(总字节数, 可用字节数)`（用于存储页整盘分段条与 `< 500 MB` 熔断保护）。
pub fn disk_space_bytes(path: &Path) -> Option<(u64, u64)> {
    let probe = if path.exists() {
        path
    } else {
        path.parent().unwrap_or(path)
    };
    let w = wide(&probe.to_string_lossy());
    let mut free_for_caller = 0u64;
    let mut total_bytes = 0u64;
    // SAFETY: 只读查询目录所在卷总容量与剩余空间。
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            pcwstr(&w),
            Some(&mut free_for_caller),
            Some(&mut total_bytes),
            None,
        )
        .is_ok()
    };
    ok.then_some((total_bytes, free_for_caller))
}

/// 查询路径所在磁盘卷的底层唯一标识（优先 `GetVolumePathNameW` + `GetVolumeNameForVolumeMountPointW` 卷 GUID，
/// 覆盖 NTFS 文件夹挂载点与驱动器映射；失败时回退 `CreateFileW(FILE_FLAG_BACKUP_SEMANTICS)` + `GetFileInformationByHandle` 卷序列号）。
pub fn volume_id(path: &Path) -> Option<String> {
    let probe = path.ancestors().find(|a| a.exists())?;
    let w_path = wide(&probe.to_string_lossy());
    let mut mount_buf = [0u16; 1024];
    // SAFETY: 只读查询路径所属卷挂载点与卷 GUID。
    let guid = unsafe {
        if GetVolumePathNameW(pcwstr(&w_path), &mut mount_buf).is_ok() {
            let mut guid_buf = [0u16; 128];
            if GetVolumeNameForVolumeMountPointW(pcwstr(&mount_buf), &mut guid_buf).is_ok() {
                let len = guid_buf.iter().position(|&c| c == 0).unwrap_or(guid_buf.len());
                let s = from_wide(&guid_buf[..len]);
                (!s.is_empty()).then(|| s.to_ascii_lowercase())
            } else {
                None
            }
        } else {
            None
        }
    };
    if guid.is_some() {
        return guid;
    }
    // SAFETY: 以零权限与 FILE_FLAG_BACKUP_SEMANTICS 打开句柄只读查询卷序列号，立即关闭句柄。
    unsafe {
        let handle = CreateFileW(
            pcwstr(&w_path),
            0,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            None,
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS,
            None,
        )
        .ok()?;
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        let ok = GetFileInformationByHandle(handle, &mut info).is_ok();
        let _ = CloseHandle(handle);
        ok.then(|| format!("win-vol-serial:{:08x}", info.dwVolumeSerialNumber))
    }
}

pub fn query_idle_ms() -> u32 {
    let mut info = LASTINPUTINFO {
        cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
        dwTime: 0,
    };
    // SAFETY: 结构体大小已显式填写。
    unsafe {
        if GetLastInputInfo(&mut info).as_bool() {
            GetTickCount().wrapping_sub(info.dwTime)
        } else {
            0
        }
    }
}

fn is_inactive_hwnd(h: HWND) -> bool {
    // SAFETY: 只读查询。
    unsafe {
        h.0.is_null()
            || !IsWindow(Some(h)).as_bool()
            || !IsWindowVisible(h).as_bool()
            || IsIconic(h).as_bool()
    }
}

fn read_window_title(h: HWND) -> String {
    let mut buf = [0u16; 512];
    // SAFETY: 固定栈缓冲区。
    let len = unsafe { GetWindowTextW(h, &mut buf) };
    if len <= 0 {
        return String::new();
    }
    from_wide(&buf[..len as usize])
}

fn read_window_class(h: HWND) -> String {
    let mut buf = [0u16; 256];
    // SAFETY: 固定栈缓冲区。
    let len = unsafe { GetClassNameW(h, &mut buf) };
    if len <= 0 {
        return String::new();
    }
    from_wide(&buf[..len as usize])
}

fn is_lock_or_shell_surface(root_owner: HWND, exe_key: &str, window_class: &str) -> bool {
    if matches!(
        exe_key,
        "lockapp.exe"
            | "logonui.exe"
            | "searchhost.exe"
            | "searchapp.exe"
            | "shellexperiencehost.exe"
            | "startmenuexperiencehost.exe"
            | "textinputhost.exe"
            | "screenclippinghost.exe"
    ) {
        return true;
    }

    if exe_key == "explorer.exe" {
        let cls = window_class.to_ascii_lowercase();
        if !matches!(cls.as_str(), "cabinetwclass" | "explorewclass") {
            return true;
        }
        // 仅允许真正的资源管理器顶层窗，过滤工具窗与从属弹层
        unsafe {
            if let Ok(owner) = GetWindow(root_owner, GW_OWNER) {
                if !owner.0.is_null() {
                    return true;
                }
            }
            let ex = GetWindowLongPtrW(root_owner, GWL_EXSTYLE) as u32;
            if (ex & WS_EX_TOOLWINDOW.0) != 0 {
                return true;
            }
        }
    }

    false
}

fn sanitize_title(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(MAX_TITLE_CHARS)
        .collect();
    cleaned.trim().to_string()
}

fn is_call_app(exe_key: &str, display_name: &str) -> bool {
    let hay = format!(
        "{} {}",
        exe_key.to_ascii_lowercase(),
        display_name.to_ascii_lowercase()
    );
    const CALL_TOKENS: &[&str] = &[
        "wemeet",
        "tencent meeting",
        "腾讯会议",
        "zoom",
        "teams",
        "discord",
        "feishu",
        "lark",
        "飞书",
        "dingtalk",
        "钉钉",
        "slack",
        "skype",
        "webex",
        "facetime",
    ];
    CALL_TOKENS.iter().any(|t| hay.contains(t))
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::Foundation::{E_FAIL, S_FALSE, S_OK};

    #[test]
    fn wasapi_audio_session_distinguishes_system_media_and_call() {
        // S_OK = 系统提示音，必须跳过；S_FALSE = 普通应用音频会话，绝不能因为 S_FALSE.is_ok() 被误过滤（P1-02）
        assert!(should_skip_system_sounds_hr(S_OK));
        assert!(!should_skip_system_sounds_hr(S_FALSE));
        assert!(should_skip_system_sounds_hr(E_FAIL));

        assert!(!is_call_app("spotify.exe", "Spotify"));
        assert!(!is_call_app("cloudmusic.exe", "网易云音乐"));
        assert!(is_call_app("zoom.exe", "Zoom Workplace"));
        assert!(is_call_app("wemeetapp.exe", "腾讯会议"));
    }
}
