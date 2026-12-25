//! 子进程启动与生命周期。

use std::ffi::c_void;
use std::path::Path;
use std::process::{Child, Command};

use crate::platform::types::ProcessMemoryBytes;

const RUSAGE_INFO_V4: i32 = 4;

/// 严格对应 macOS `<sys/resource.h>` `struct rusage_info_v4`（总长 296 字节，`ri_phys_footprint` 位于偏移 72）。
#[repr(C)]
struct RusageInfoV4 {
    ri_uuid: [u8; 16],
    ri_user_time: u64,
    ri_system_time: u64,
    ri_pkg_idle_wkups: u64,
    ri_interrupt_wkups: u64,
    ri_pageins: u64,
    ri_wired_size: u64,
    ri_resident_size: u64,
    ri_phys_footprint: u64,
    _tail: [u64; 27],
}

const _: () = assert!(std::mem::offset_of!(RusageInfoV4, ri_phys_footprint) == 72);
const _: () = assert!(std::mem::size_of::<RusageInfoV4>() == 296);

extern "C" {
    fn proc_pid_rusage(pid: i32, flavor: i32, buffer: *mut c_void) -> i32;
}

/// 读取指定 PID 的 macOS 物理内存足迹（`ri_phys_footprint`，与「活动监视器」口径一致）。
pub fn process_memory(pid: u32) -> Option<ProcessMemoryBytes> {
    if pid == 0 {
        return None;
    }
    let pid_i32 = i32::try_from(pid).ok()?;
    let mut info = RusageInfoV4 {
        ri_uuid: [0; 16],
        ri_user_time: 0,
        ri_system_time: 0,
        ri_pkg_idle_wkups: 0,
        ri_interrupt_wkups: 0,
        ri_pageins: 0,
        ri_wired_size: 0,
        ri_resident_size: 0,
        ri_phys_footprint: 0,
        _tail: [0; 27],
    };
    // SAFETY: info 布局严格匹配 macOS `rusage_info_v4`（296 字节）且栈上完整初始化。
    let rc = unsafe { proc_pid_rusage(pid_i32, RUSAGE_INFO_V4, (&mut info as *mut RusageInfoV4).cast()) };
    if rc != 0 {
        return None;
    }
    Some(ProcessMemoryBytes {
        working_set_bytes: info.ri_phys_footprint,
        private_bytes: info.ri_phys_footprint,
        private_working_set_bytes: Some(info.ri_phys_footprint),
    })
}

/// macOS 的子进程本来就不带窗口。
pub fn hidden_command(program: &Path) -> Command {
    Command::new(program)
}

/// macOS 版用系统自带的识字引擎，没有常驻的子进程，暂时不用做事。
/// 以后要带子进程的话：没有 Windows 那种作业对象，得在子进程里盯着父进程
/// （kqueue 的 `NOTE_EXIT`，或定时看 `getppid()` 有没有变成 1）。
pub fn tie_to_current_process(_child: &Child) {}

pub fn is_process_alive(_pid: u32) -> bool {
    false
}

pub fn find_process_by_exe(_target_exe: &Path) -> Option<u32> {
    None
}

pub fn focus_process_window(_pid: u32) {}

pub fn stop_process(_pid: u32) {}
