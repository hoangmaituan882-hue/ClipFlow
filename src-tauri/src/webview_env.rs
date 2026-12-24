//! 建窗口（网页）失败时自救，Windows 上所有窗口共用一个 WebView2 环境。
//!
//! 用户遇到过的“假死”：截图遮罩、剪贴板面板这些常驻窗口还好好的，但凡要**新建**的窗口全建不出来
//! （日志里每次都是 `failed to create webview ... 0x80010108 被调用的对象已与其客户端断开连接`）——
//! 主窗口、识字窗口、划词翻译面板、提示条、便签编辑窗都是用到才建、闲置一阵就释放的，于是托盘菜单点了没反应、
//! 划词小圆点点了不出面板，只有不靠网页的托盘右键菜单还能弹出来，只能退出重开。
//!
//! 两层办法：
//! - Windows：Tauri 默认每建一个窗口就重新向 WebView2 要一个“环境”（背后连着同一个浏览器进程）。
//!   程序常驻久了，新要的环境偶尔连不上，而已有窗口用的那个环境一直好好的。这里把第一个窗口的环境
//!   记下来，之后建窗口都用它（微软也建议一个程序共用一个环境）；用它建失败了就丢掉，下次重新要一个。
//! - 两个平台：建窗口连着失败（[`FAILS_BEFORE_RESTART`] 次），或者 WebView2 的浏览器进程崩了
//!   （所有窗口都跟着没了），就自动重启程序，重启后弹个提示说明一下。正在截图、长截图、录屏时不重启，
//!   免得把用户手上的东西弄丢，等下一次失败再说。[`RESTART_GAP`] 里只自动重启一次，
//!   重启了还是建不出来就不再重启（免得反复重启），留在日志里。

use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime};

use parking_lot::Mutex;
use tauri::{AppHandle, WebviewWindow, WebviewWindowBuilder};

use crate::state::state;

/// 连着几次建窗口失败就重启（中间有一次成功就重新数）
const FAILS_BEFORE_RESTART: u32 = 2;
/// 自动重启过之后，这么久里不再自动重启
const RESTART_GAP: Duration = Duration::from_secs(10 * 60);
/// 记“上次自动重启”的文件（放在日志目录里），重启后据此弹提示
const MARKER: &str = "webview-recovered";

static APP: OnceLock<AppHandle> = OnceLock::new();
static FAILS: AtomicU32 = AtomicU32::new(0);
static TRACKER: Mutex<StaleEnvTracker> = Mutex::new(StaleEnvTracker::new());

/// 追踪共享 WebView2 环境的注入与 1-5 秒退出竞态：
/// 当最后一个 WebviewWindow 销毁后，旧 `ICoreWebView2Environment` 在浏览器进程退出的
/// 1-5 秒内可能仍被缓存；此时用它建窗会报 `RPC_E_DISCONNECTED` / `ERROR_INVALID_STATE`。
/// 命中这类旧环境竞态时应立即丢弃旧环境、不计入 `FAILS_BEFORE_RESTART`，并允许 1 次干净重试。
#[derive(Debug, Default)]
struct StaleEnvTracker {
    attached_cached: bool,
    retry_pending: bool,
}

impl StaleEnvTracker {
    const fn new() -> Self {
        Self {
            attached_cached: false,
            retry_pending: false,
        }
    }

    fn on_attach(&mut self, used_cached: bool) {
        self.attached_cached = used_cached;
        self.retry_pending = false;
    }

    fn on_build_ok(&mut self) {
        self.attached_cached = false;
        self.retry_pending = false;
    }

    fn clear_attach(&mut self) {
        self.attached_cached = false;
        self.retry_pending = false;
    }

    /// 返回 `true` 表示本次失败属于缓存旧环境竞态：应跳过失败计数并允许 1 次干净重试。
    fn on_build_err(&mut self, err_msg: &str, env_was_present: bool) -> bool {
        let used_cached = self.attached_cached || env_was_present;
        self.attached_cached = false;
        if used_cached && (is_stale_env_error(err_msg) || is_create_webview_error(err_msg)) {
            self.retry_pending = true;
            true
        } else {
            self.retry_pending = false;
            false
        }
    }

    /// 消费一次旧环境重试资格（支持 `built()` 已先判定或直接由调用方判定的两种路径）。
    fn consume_retry(&mut self, err_msg: &str, env_was_present: bool) -> bool {
        if self.retry_pending {
            self.retry_pending = false;
            return true;
        }
        let used_cached = self.attached_cached || env_was_present;
        self.attached_cached = false;
        used_cached && (is_stale_env_error(err_msg) || is_create_webview_error(err_msg))
    }
}

/// 判断建窗错误是否属于 WebView2 共享环境失效 / 浏览器进程退出竞态。
pub fn is_stale_env_error(err_msg: &str) -> bool {
    let lower = err_msg.to_ascii_lowercase();
    lower.contains("0x80010108")
        || lower.contains("rpc_e_disconnected")
        || lower.contains("0x8007139f")
        || lower.contains("error_invalid_state")
        || lower.contains("0x800706ba")
        || lower.contains("rpc_s_server_unavailable")
        || lower.contains("invalid state")
        || err_msg.contains("断开连接")
        || err_msg.contains("状态不正确")
        || (lower.contains("browser process")
            && (lower.contains("exit") || lower.contains("closed")))
}

fn is_create_webview_error(err_msg: &str) -> bool {
    err_msg.to_ascii_lowercase().contains("create webview")
}

fn clear_shared_env() -> bool {
    #[cfg(windows)]
    {
        shared::clear()
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// 启动时调一次。上次是因为建不出窗口自动重启的，就告诉用户一声。
pub fn init(app: &AppHandle) {
    let _ = APP.set(app.clone());
    if let Some(age) = marker_age(app) {
        if age < Duration::from_secs(120) {
            crate::wm::toast(
                app,
                "info",
                "界面刚才出了问题（窗口打不开），ClipFlow 已自动重启",
            );
        }
    }
}

/// 建窗口之前套上：Windows 上用记下来的共用环境。
pub fn attach<'a>(
    builder: WebviewWindowBuilder<'a, tauri::Wry, AppHandle>,
) -> WebviewWindowBuilder<'a, tauri::Wry, AppHandle> {
    #[cfg(windows)]
    {
        match shared::get() {
            Some(env) => {
                TRACKER.lock().on_attach(true);
                builder.with_environment(env)
            }
            None => {
                TRACKER.lock().on_attach(false);
                builder
            }
        }
    }
    #[cfg(not(windows))]
    {
        TRACKER.lock().on_attach(false);
        builder
    }
}

/// 窗口的页面开始加载（`lib.rs` 的 `on_page_load`）：还没记下共用环境就记下这个窗口的。
pub fn remember(window: &WebviewWindow) {
    #[cfg(windows)]
    shared::remember(window);
    #[cfg(not(windows))]
    let _ = window;
}

/// 若建窗失败命中了旧共享 WebView2 环境退出竞态，立即清理共享环境并返回 `true`（允许调用方重试 1 次）。
pub fn invalidate_if_stale(err_msg: &str) -> bool {
    let relevant = is_stale_env_error(err_msg) || is_create_webview_error(err_msg);
    let env_was_present = if relevant { clear_shared_env() } else { false };
    TRACKER.lock().consume_retry(err_msg, env_was_present)
}

/// 执行一次建窗；若命中缓存共享 WebView2 环境的退出竞态（1–5s），丢弃旧环境并用新环境干净重试 1 次。
pub fn build_with_retry<T, E, F>(mut build_once: F) -> Result<T, E>
where
    E: std::fmt::Display,
    F: FnMut() -> Result<T, E>,
{
    match build_once() {
        Ok(window) => Ok(window),
        Err(err) => {
            let msg = err.to_string();
            if invalidate_if_stale(&msg) {
                tracing::info!("检测到共享 WebView2 环境退出竞态，已清除旧环境并重试建窗一次");
                build_once()
            } else {
                Err(err)
            }
        }
    }
}

/// 建完一个窗口报一下结果（`builder.build()` 的结果）。
pub fn built<T, E: std::fmt::Display>(result: &Result<T, E>) {
    match result {
        Ok(_) => {
            TRACKER.lock().on_build_ok();
            FAILS.store(0, Ordering::SeqCst);
        }
        Err(err) => {
            let message = err.to_string();
            let is_webview_err = is_create_webview_error(&message);
            let is_stale_err = is_stale_env_error(&message);
            // 只管网页建不出来或共享环境失效的情况，别的（参数不对之类）不算
            if !is_webview_err && !is_stale_err {
                TRACKER.lock().clear_attach();
                return;
            }
            let env_was_present = clear_shared_env();
            if TRACKER.lock().on_build_err(&message, env_was_present) {
                tracing::warn!(
                    "建窗口命中旧共享 WebView2 环境竞态，已丢弃旧环境且不计入重启次数：{message}"
                );
                return;
            }
            let fails = FAILS.fetch_add(1, Ordering::SeqCst) + 1;
            tracing::error!(fails, "建窗口失败（网页建不出来）：{message}");
            if fails >= FAILS_BEFORE_RESTART {
                recover("窗口一直建不出来");
            }
        }
    }
}

/// 同 [`built`]，把结果原样交回（接在 `.build()` 后面用）。
pub fn check<T, E: std::fmt::Display>(result: Result<T, E>) -> Result<T, E> {
    built(&result);
    result
}

/// 自动重启程序（条件见模块说明）。
fn recover(why: &str) {
    let Some(app) = APP.get() else { return };
    let st = state(app);
    if st.capture.is_busy()
        || st.longshot.is_active()
        || crate::gif_record::is_active()
        || crate::capture::record_prep::is_active()
    {
        tracing::warn!(why, "该自动重启了，但正在截图 / 录屏，先不重启");
        return;
    }
    if marker_age(app).is_some_and(|age| age < RESTART_GAP) {
        tracing::error!(
            why,
            "刚自动重启过还是不行，不再自动重启；请手动重启 ClipFlow"
        );
        return;
    }
    if let Err(err) = std::fs::write(marker(app), b"") {
        // 记不下来就不重启：下次启动认不出“刚重启过”，万一还是不行会反复重启
        tracing::error!(why, "该自动重启了，但写不了标记文件，不重启：{err}");
        return;
    }
    tracing::error!(why, "界面建不出来，自动重启 ClipFlow");
    FAILS.store(0, Ordering::SeqCst);
    let app = app.clone();
    std::thread::spawn(move || {
        // 让这次的日志先写出去
        std::thread::sleep(Duration::from_millis(300));
        app.restart();
    });
}

fn marker(app: &AppHandle) -> PathBuf {
    state(app).paths.logs().join(MARKER)
}

/// 上次自动重启到现在多久（没重启过就 None）
fn marker_age(app: &AppHandle) -> Option<Duration> {
    let modified = std::fs::metadata(marker(app)).ok()?.modified().ok()?;
    SystemTime::now().duration_since(modified).ok()
}

#[cfg(windows)]
mod shared {
    use parking_lot::Mutex;
    use tauri::WebviewWindow;
    use webview2_com::BrowserProcessExitedEventHandler;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Environment, ICoreWebView2Environment5,
        COREWEBVIEW2_BROWSER_PROCESS_EXIT_KIND, COREWEBVIEW2_BROWSER_PROCESS_EXIT_KIND_FAILED,
    };
    use windows::core::Interface;

    struct Env(ICoreWebView2Environment);
    // SAFETY: 只在这里存着、取出来克隆一份（加引用计数）交给 Tauri 建窗口（Tauri 自己也是这么跨线程
    // 传环境的，见 `WebviewAttributes` 的 `unsafe impl Send`），真正调它的方法都在事件循环线程上。
    unsafe impl Send for Env {}

    static ENV: Mutex<Option<Env>> = Mutex::new(None);

    pub fn get() -> Option<ICoreWebView2Environment> {
        ENV.lock().as_ref().map(|e| e.0.clone())
    }

    pub fn clear() -> bool {
        if ENV.lock().take().is_some() {
            tracing::warn!("共用的网页环境建不出窗口了，丢掉，下次重新要一个");
            true
        } else {
            false
        }
    }

    pub fn remember(window: &WebviewWindow) {
        if ENV.lock().is_some() {
            return;
        }
        let _ = window.with_webview(|webview| {
            let env = webview.environment();
            {
                let mut slot = ENV.lock();
                if slot.is_some() {
                    return;
                }
                *slot = Some(Env(env.clone()));
            }
            watch_browser(&env);
        });
    }

    /// 浏览器进程崩了（所有窗口的页面都跟着没了，光重新加载救不回来）：丢掉环境，自动重启。
    /// 正常退出（窗口全关了）只丢掉环境。在事件循环线程上调。
    fn watch_browser(env: &ICoreWebView2Environment) {
        let Ok(env5) = env.cast::<ICoreWebView2Environment5>() else {
            return;
        };
        let watched = env.clone();
        let handler = BrowserProcessExitedEventHandler::create(Box::new(move |_, args| {
            let mut kind = COREWEBVIEW2_BROWSER_PROCESS_EXIT_KIND::default();
            if let Some(args) = args {
                // SAFETY: WebView2 回调里，args 有效
                let _ = unsafe { args.BrowserProcessExitKind(&mut kind) };
            }
            {
                // 只认记下来的那个环境（之后换过新的就不管旧的了）
                let mut slot = ENV.lock();
                if slot.as_ref().is_some_and(|e| e.0 == watched) {
                    *slot = None;
                }
            }
            if kind == COREWEBVIEW2_BROWSER_PROCESS_EXIT_KIND_FAILED {
                tracing::error!("网页的浏览器进程崩了");
                super::recover("网页的浏览器进程崩了");
            } else {
                tracing::info!("网页的浏览器进程退出了");
            }
            Ok(())
        }));
        let mut token = 0i64;
        // SAFETY: 事件循环线程上，env5 有效；处理器一直挂着（和环境同生命周期）
        if let Err(err) = unsafe { env5.add_BrowserProcessExited(&handler, &mut token) } {
            tracing::debug!("挂浏览器进程退出的通知失败：{err}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stale_env_error_classification_matches_known_codes() {
        for msg in [
            "failed to create webview: 0x80010108 被调用的对象已与其客户端断开连接",
            "HRESULT(0x8007139F): ERROR_INVALID_STATE",
            "RPC_E_DISCONNECTED",
            "0x800706BA RPC_S_SERVER_UNAVAILABLE",
            "组或资源的状态不正确",
            "WebView2 browser process exited",
        ] {
            assert!(is_stale_env_error(msg), "expected stale env error for: {msg}");
        }
        for msg in [
            "window with label capture-1 already exists",
            "invalid window dimensions",
            "",
        ] {
            assert!(
                !is_stale_env_error(msg),
                "unexpected stale env classification for: {msg}"
            );
        }
    }

    #[test]
    fn stale_env_tracker_grants_one_shot_retry_and_skips_restart_count() {
        let mut tracker = StaleEnvTracker::new();

        // 1. 注入缓存环境后命中旧环境竞态：不计入重启失败次数，且仅授权 1 次重试
        tracker.on_attach(true);
        assert!(tracker.on_build_err("failed to create webview: 0x80010108", true));
        assert!(tracker.consume_retry("failed to create webview: 0x80010108", false));
        // 消费完一次后，再次查询不得重复重试
        assert!(!tracker.consume_retry("failed to create webview: 0x80010108", false));

        // 2. 重试时未注入缓存环境：若仍失败则属于真实失败，必须计入重启次数且不再重试
        tracker.on_attach(false);
        assert!(!tracker.on_build_err("failed to create webview: 0x8007139F", false));
        assert!(!tracker.consume_retry("failed to create webview: 0x8007139F", false));

        // 3. 即使 BrowserProcessExited 在 build 返回 Err 前刚清掉 ENV，只要本次 attach 注入过缓存环境，仍可 1 次重试
        tracker.on_attach(true);
        assert!(tracker.on_build_err("failed to create webview: 0x8007139F", false));
        assert!(tracker.consume_retry("failed to create webview: 0x8007139F", false));
        assert!(!tracker.consume_retry("failed to create webview: 0x8007139F", false));

        // 4. 非旧环境错误（普通参数错误）不触发重试
        tracker.on_attach(true);
        assert!(!tracker.on_build_err("window label already exists", true));
        assert!(!tracker.consume_retry("window label already exists", false));
    }
}
