//! 窗口按需创建、闲置释放。
//!
//! 每个窗口背后是一个独立的 WebView 进程，光是空着就要几十到一百多 MB（macOS 实测：主窗口藏着 105MB、
//! 截图遮罩 107MB、剪贴板面板 60MB、划词面板 26MB、提示条和划词按钮各 19MB）。以前启动时全部预建、
//! 一直挂着，空闲时整个应用 600 多 MB。现在：
//!
//! - 只有截图遮罩常驻（热键到出现要在 100ms 内，等不起建窗口）；
//! - 其余窗口用到时才建（`when_ready`：建好、等页面报到，再显示），藏起来超过一段时间就销毁（`start` 里的巡检）。
//!
//! 页面加载完会调 `window_ready` 报到（`src/main.tsx`），这之前发给它的事件它收不到，所以显示之前要等。

use std::collections::{HashMap, HashSet};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use tauri::{AppHandle, Manager, WebviewWindow};

/// 藏起来多久就销毁。重型窗口（主窗口、屏幕时间、AI、识字、便签管理）点关闭到托盘后 15 秒即回收
/// WebView2 进程与 GPU 缓冲（兼顾防误关）；热键/划词小浮窗适当留短缓存保持跟手。
const RELEASE_AFTER: &[(&str, Duration)] = &[
    (crate::wm::MAIN, Duration::from_secs(15)),
    (crate::ocr::WINDOW, Duration::from_secs(15)),
    (crate::ai::WINDOW, Duration::from_secs(15)),
    (crate::notes::MANAGER_WINDOW, Duration::from_secs(15)),
    (crate::screen_record::WINDOW, Duration::from_secs(15)),
    (crate::screen_record::window::SIMPLE_WINDOW, Duration::from_secs(15)),
    (crate::screen_record::window::RESUME_WINDOW, Duration::from_secs(15)),
    (crate::editor::WINDOW, Duration::from_secs(20)),
    (crate::wm::TOAST, Duration::from_secs(20)),
    (crate::clipboard::ghost::LABEL, Duration::from_secs(30)),
    (crate::clipboard::preview::LABEL, Duration::from_secs(30)),
    (crate::clipboard::peek::LABEL, Duration::from_secs(45)),
    (crate::popmenu::WINDOW, Duration::from_secs(60)),
    (
        crate::translate::spotlight::WINDOW,
        Duration::from_secs(90),
    ),
    (
        crate::translate::selection::WINDOW,
        Duration::from_secs(120),
    ),
    (
        crate::translate::selection::BUTTON_WINDOW,
        Duration::from_secs(120),
    ),
];

/// 巡检间隔（5 秒一次轻巡检，保证关窗 15 秒释放精准触发）
const SWEEP_EVERY: Duration = Duration::from_secs(5);
/// 等页面报到最多等多久（正常两三百毫秒）
const READY_TIMEOUT: Duration = Duration::from_secs(4);

static READY: Mutex<Option<HashSet<String>>> = Mutex::new(None);
static WAITERS: Mutex<Option<HashMap<String, Vec<SyncSender<()>>>>> = Mutex::new(None);
/// 窗口从什么时候开始一直藏着
static HIDDEN_SINCE: Mutex<Option<HashMap<String, Instant>>> = Mutex::new(None);

/// 页面加载完了（前端调 `window_ready`）。
pub fn mark_ready(label: &str) {
    crate::web_watch::clear(label);
    READY
        .lock()
        .get_or_insert_with(HashSet::new)
        .insert(label.to_string());
    let waiters = WAITERS
        .lock()
        .get_or_insert_with(HashMap::new)
        .remove(label)
        .unwrap_or_default();
    for tx in waiters {
        let _ = tx.try_send(());
    }
}

/// 页面报到过、还没被忘掉（窗口销毁、网页进程没了之后要重新报到）
pub fn is_ready(label: &str) -> bool {
    READY.lock().as_ref().is_some_and(|r| r.contains(label))
}

/// 窗口没了（销毁事件里调）。下次再建要重新等页面报到。
pub fn forget(label: &str) {
    crate::web_watch::clear(label);
    forget_ready_only(label);
}

/// 仅清除页面报到态与隐藏计时，不推进 `web_watch` 代次（供 `web_watch` 恢复流程在已认领本轮恢复代次后调用，P1-A）。
pub(crate) fn forget_ready_only(label: &str) {
    if let Some(ready) = READY.lock().as_mut() {
        ready.remove(label);
    }
    if let Some(hidden) = HIDDEN_SINCE.lock().as_mut() {
        hidden.remove(label);
    }
}

/// 页面报到时收到通知。已经报到过的话马上就有。
fn wait(label: &str) -> Receiver<()> {
    let (tx, rx) = sync_channel(1);
    // 先拿着等待表的锁再看报没报到，免得"刚看完没报到、它就报到了"这一下漏掉
    let mut waiters = WAITERS.lock();
    if is_ready(label) {
        let _ = tx.try_send(());
    } else {
        waiters
            .get_or_insert_with(HashMap::new)
            .entry(label.to_string())
            .or_default()
            .push(tx);
    }
    rx
}

/// 用一个按需创建的窗口：在、而且页面加载好了，就直接 `then`；不在就先 `create`，等页面报到
/// （最多几秒）再 `then`。**只能在 UI 线程调用**，`then` 也在 UI 线程上跑。
pub fn when_ready<F>(app: &AppHandle, label: &str, create: fn(&AppHandle), then: F)
where
    F: FnOnce(&AppHandle, WebviewWindow) + Send + 'static,
{
    if let Some(hidden) = HIDDEN_SINCE.lock().as_mut() {
        hidden.remove(label);
    }
    match app.get_webview_window(label) {
        Some(window) if is_ready(label) => {
            then(app, window);
            return;
        }
        Some(_) => {}
        None => create(app),
    }
    let started = Instant::now();
    let rx = wait(label);
    let (app, label) = (app.clone(), label.to_string());
    std::thread::spawn(move || {
        if rx.recv_timeout(READY_TIMEOUT).is_err() {
            tracing::warn!(label, "窗口页面迟迟没报到，照样显示");
        } else {
            tracing::debug!(
                label,
                elapsed_ms = started.elapsed().as_millis() as u64,
                "窗口按需建好"
            );
        }
        let ui = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(window) = ui.get_webview_window(&label) {
                then(&ui, window);
            }
        });
    });
}

/// 后台巡检：藏着超过时限的窗口销毁掉，把它的 WebView 进程连同内存一起还给系统。
pub fn start(app: &AppHandle) {
    let app = app.clone();
    std::thread::Builder::new()
        .name("window-release".into())
        .spawn(move || loop {
            std::thread::sleep(SWEEP_EVERY);
            let ui = app.clone();
            let _ = app.run_on_main_thread(move || sweep(&ui));
        })
        .ok();
}

/// 查询指定隐藏窗口距离自动释放的剩余秒数（仅已进入倒计时的受管窗口返回 `Some`）。
pub fn release_left_secs(label: &str) -> Option<u64> {
    let (_, after) = RELEASE_AFTER.iter().find(|&&(l, _)| l == label)?;
    let since = HIDDEN_SINCE.lock().as_ref().and_then(|m| m.get(label).copied())?;
    Some(after.saturating_sub(since.elapsed()).as_secs())
}

fn sweep(app: &AppHandle) {
    reap_zombie_overlays(app);
    let now = Instant::now();
    let mut to_destroy: Vec<WebviewWindow> = Vec::new();
    {
        let mut hidden = HIDDEN_SINCE.lock();
        let hidden = hidden.get_or_insert_with(HashMap::new);
        for &(label, after) in RELEASE_AFTER {
            let Some(window) = app.get_webview_window(label) else {
                hidden.remove(label);
                continue;
            };
            // 收进程序坞的窗口不算藏着：那是用户放着待会儿要用的。销毁的话程序坞里会留下一个没有页面的空窗口
            let busy = (label == crate::editor::WINDOW && crate::editor::is_open())
                || (label == crate::popmenu::WINDOW && crate::popmenu::is_open());
            if busy
                || crate::platform::is_window_visible(&window)
                || window.is_minimized().unwrap_or(false)
            {
                hidden.remove(label);
                continue;
            }
            let since = *hidden.entry(label.to_string()).or_insert(now);
            if now.duration_since(since) >= after {
                hidden.remove(label);
                to_destroy.push(window);
            }
        }
    }
    // 锁外复核再销毁，避免同步触发 WindowEvent::Destroyed -> forget() 重入 HIDDEN_SINCE 死锁
    let mut destroyed_any = false;
    for window in to_destroy {
        if !crate::platform::is_window_visible(&window) && !window.is_minimized().unwrap_or(false) {
            tracing::debug!(label = window.label(), "窗口闲置，释放");
            if window.destroy().is_ok() {
                destroyed_any = true;
            }
        }
    }
    if destroyed_any {
        crate::platform::trim_process_memory();
    }
}

/// 顶层透明浮窗僵尸自愈：如果逻辑状态已经关闭，但 Win32 窗口仍处于可见状态（会变成隐形吞点区域，
/// 甚至缩小主软件后也挡住其他软件与弹窗点击），立即强行隐藏并记告警。
fn reap_zombie_overlays(app: &AppHandle) {
    if !crate::clipboard::peek::is_active() {
        if let Some(w) = app.get_webview_window(crate::clipboard::peek::LABEL) {
            if crate::platform::is_window_visible(&w) {
                tracing::warn!("检测到残留的 clip-peek 顶层浮窗，已强制隐藏并恢复穿透");
                crate::clipboard::peek::hide(app);
            }
        }
    }
    if !crate::clipboard::ghost::is_active() {
        if let Some(w) = app.get_webview_window(crate::clipboard::ghost::LABEL) {
            if crate::platform::is_window_visible(&w) {
                tracing::warn!("检测到残留的 clip-ghost 顶层浮窗，已强制隐藏");
                crate::clipboard::ghost::end(app);
            }
        }
    }
    if !crate::popmenu::is_open() {
        if let Some(w) = app.get_webview_window(crate::popmenu::WINDOW) {
            if crate::platform::is_window_visible(&w) {
                tracing::warn!("检测到残留的 popmenu 顶层浮窗，已强制隐藏");
                crate::popmenu::hide(app);
            }
        }
    }
    if !crate::translate::selection::is_button_active() {
        if let Some(w) = app.get_webview_window(crate::translate::selection::BUTTON_WINDOW) {
            if crate::platform::is_window_visible(&w) {
                tracing::warn!("检测到残留的划词按钮浮窗，已强制隐藏");
                crate::wm::conceal_floating(&w);
                crate::platform::hide_window(&w);
            }
        }
    }
    let st = crate::state::state(app);
    if st.capture.current().is_none()
        && !st.longshot.is_active()
        && !crate::gif_record::is_active()
    {
        crate::capture::overlay::for_each(app, |w| {
            if crate::platform::is_window_visible(w) {
                tracing::warn!(label = w.label(), "检测到无会话残留的截图遮罩，已强制收起");
                let _ = w.set_ignore_cursor_events(false);
                crate::platform::set_overlay_capturable(w, false);
                crate::platform::park_overlay(w);
            }
        });
    }
}
