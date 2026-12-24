//! 子进程启动与生命周期。

use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::{Child, Command};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use windows::core::{BOOL, PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND, LPARAM, RECT, STILL_ACTIVE, WPARAM};
use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows::Win32::System::ProcessStatus::EnumProcesses;
use windows::Win32::System::Threading::{
    GetExitCodeProcess, OpenProcess, QueryFullProcessImageNameW, TerminateProcess,
    PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetWindowRect, GetWindowThreadProcessId, IsIconic, PostMessageW,
    SetForegroundWindow, ShowWindow, SW_RESTORE, SW_SHOW, WM_CLOSE,
};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub fn hidden_command(program: &Path) -> Command {
    let mut cmd = Command::new(program);
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
}

/// 进程级的作业对象，句柄故意不关：本进程退出时系统关掉它，作业里的子进程随之被杀。
fn job() -> Option<HANDLE> {
    static JOB: OnceLock<Option<isize>> = OnceLock::new();
    let raw = JOB.get_or_init(|| {
        // SAFETY: 创建匿名作业对象并设置限制；结构体大小如实传入。
        unsafe {
            let job = CreateJobObjectW(None, PCWSTR::null()).ok()?;
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                std::ptr::from_ref(&info).cast(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
            .ok()?;
            Some(job.0 as isize)
        }
    });
    raw.map(|h| HANDLE(h as *mut std::ffi::c_void))
}

/// 让子进程跟本进程同生共死。正常退出时上层会自己关掉子进程，这里兜的是崩溃
/// （release 是 panic=abort，不走退出流程）和被任务管理器结束这两种情况。
pub fn tie_to_current_process(child: &Child) {
    let Some(job) = job() else {
        tracing::warn!("创建作业对象失败，子进程可能在崩溃后残留");
        return;
    };
    let process = HANDLE(child.as_raw_handle());
    // SAFETY: 两个句柄都有效；子进程句柄由 Child 持有，调用期间不会被关闭。
    if let Err(err) = unsafe { AssignProcessToJobObject(job, process) } {
        tracing::warn!("子进程加入作业对象失败：{err}");
    }
}

fn strip_verbatim_str(p: &Path) -> String {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        s.into_owned()
    }
}

pub fn is_process_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    // SAFETY: 仅查询指定 PID 退出码，立即关闭句柄。
    unsafe {
        let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return false;
        };
        let mut code: u32 = 0;
        let alive =
            GetExitCodeProcess(handle, &mut code).is_ok() && code == STILL_ACTIVE.0 as u32;
        let _ = CloseHandle(handle);
        alive
    }
}

pub fn find_process_by_exe(target_exe: &Path) -> Option<u32> {
    let target = std::fs::canonicalize(target_exe)
        .ok()
        .map(|p| strip_verbatim_str(&p))
        .unwrap_or_else(|| target_exe.to_string_lossy().into_owned());

    let mut pids = vec![0u32; 1024];
    let mut bytes_returned = 0u32;
    // SAFETY: 传入有效缓冲区指针与字节大小。
    unsafe {
        if EnumProcesses(
            pids.as_mut_ptr(),
            (pids.len() * std::mem::size_of::<u32>()) as u32,
            &mut bytes_returned,
        )
        .is_err()
        {
            return None;
        }
    }
    let count = (bytes_returned as usize) / std::mem::size_of::<u32>();
    let mut buf = vec![0u16; 512];
    for &pid in &pids[..count] {
        if pid == 0 {
            continue;
        }
        // SAFETY: 打开只读查询句柄，读取完整镜像路径后立即关闭。
        unsafe {
            let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
                continue;
            };
            let mut len = buf.len() as u32;
            let ok = QueryFullProcessImageNameW(
                handle,
                PROCESS_NAME_WIN32,
                PWSTR(buf.as_mut_ptr()),
                &mut len,
            )
            .is_ok();
            let _ = CloseHandle(handle);
            if ok && len > 0 {
                let path = String::from_utf16_lossy(&buf[..len as usize]);
                if path.eq_ignore_ascii_case(&target) {
                    return Some(pid);
                }
            }
        }
    }
    None
}

struct EnumTarget {
    pid: u32,
    hwnds: Vec<HWND>,
}

unsafe extern "system" fn collect_pid_windows(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let target = &mut *(lparam.0 as *mut EnumTarget);
    let mut win_pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut win_pid));
    if win_pid == target.pid {
        target.hwnds.push(hwnd);
    }
    BOOL(1)
}

fn windows_of_pid(pid: u32) -> Vec<HWND> {
    let mut target = EnumTarget {
        pid,
        hwnds: Vec::new(),
    };
    // SAFETY: target 在 EnumWindows 同步回调期间保持有效。
    unsafe {
        let _ = EnumWindows(
            Some(collect_pid_windows),
            LPARAM(&mut target as *mut EnumTarget as isize),
        );
    }
    target.hwnds
}

/// 聚焦已有进程主窗口：跳过 0×0 隐形托盘辅助窗。
pub fn focus_process_window(pid: u32) {
    for hwnd in windows_of_pid(pid) {
        // SAFETY: hwnd 来自刚完成的 EnumWindows 枚举。
        unsafe {
            let mut rect = RECT::default();
            if GetWindowRect(hwnd, &mut rect).is_err() {
                continue;
            }
            if rect.right - rect.left < 60 || rect.bottom - rect.top < 40 {
                continue;
            }
            if IsIconic(hwnd).as_bool() {
                let _ = ShowWindow(hwnd, SW_RESTORE);
            } else {
                let _ = ShowWindow(hwnd, SW_SHOW);
            }
            let _ = SetForegroundWindow(hwnd);
            break;
        }
    }
}

/// 先向进程窗口发 `WM_CLOSE` 让其优雅清理并保存配置；超时后再 `TerminateProcess`。
pub fn stop_process(pid: u32) {
    for hwnd in windows_of_pid(pid) {
        // SAFETY: 异步投递 WM_CLOSE，不阻塞调用线程。
        unsafe {
            let _ = PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0));
        }
    }
    let deadline = Instant::now() + Duration::from_millis(1200);
    while Instant::now() < deadline {
        if !is_process_alive(pid) {
            return;
        }
        std::thread::sleep(Duration::from_millis(60));
    }
    // SAFETY: 优雅退出超时后兜底终止指定 PID。
    unsafe {
        if let Ok(handle) = OpenProcess(PROCESS_TERMINATE, false, pid) {
            let _ = TerminateProcess(handle, 0);
            let _ = CloseHandle(handle);
        }
    }
}
