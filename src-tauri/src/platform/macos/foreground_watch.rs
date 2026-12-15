//! macOS 前台应用切换监听（按需启停，仅在存在待触发 `@软件` 便签提醒时挂载）。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use crate::platform::WindowHandle;

type ForegroundCallback = Arc<dyn Fn(WindowHandle) + Send + Sync>;

pub struct ForegroundWatchGuard {
    stop: Arc<AtomicBool>,
    join: Option<std::thread::JoinHandle<()>>,
}

impl Drop for ForegroundWatchGuard {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(j) = self.join.take() {
            let _ = j.join();
        }
    }
}

pub fn watch_foreground_changes(callback: ForegroundCallback) -> Option<ForegroundWatchGuard> {
    let stop = Arc::new(AtomicBool::new(false));
    let stop_bg = stop.clone();
    let join = std::thread::Builder::new()
        .name("notes-fg-watch-mac".into())
        .spawn(move || {
            let mut last: Option<WindowHandle> = None;
            while !stop_bg.load(Ordering::Acquire) {
                if let Some(fg) = super::window_enum::foreground_window() {
                    if last != Some(fg) {
                        last = Some(fg);
                        if !super::window_enum::is_own_window(fg) {
                            callback(fg);
                        }
                    }
                }
                std::thread::sleep(Duration::from_millis(600));
            }
        })
        .ok()?;
    Some(ForegroundWatchGuard {
        stop,
        join: Some(join),
    })
}

/// macOS 暂由屏幕时间内部定频驱动，返回 `None` 优雅退回固定轮询。
pub fn watch_foreground_and_title(_callback: ForegroundCallback) -> Option<ForegroundWatchGuard> {
    None
}
