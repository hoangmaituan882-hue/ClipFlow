//! 截图遮罩窗口的生命周期。
//!
//! 每块显示器一个窗口，标签 `capture-{monitor_id}`。遮罩是**透明的，只画压暗层、选区
//! 和工具条**；冻结的屏幕画面在它正下方的原生底图窗口里（`platform::backdrop`）。
//!
//! 遮罩窗口必须**启动时建好并隐藏**，热键路径上只 show：WebView2 建一个窗口要
//! 400–1000ms，放在热键之后 150ms 的预算直接爆掉。

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use tauri::{AppHandle, Manager, WebviewWindow};

use crate::error::{AppError, AppResult};
use crate::platform::{self, FloatingKind, MonitorId, MonitorInfo};
use crate::wm;

pub const LABEL_PREFIX: &str = "capture-";
const SECONDARY_IDLE_DESTROY_SECS: u64 = 20;
static SECONDARY_CLEANUP_GEN: AtomicU64 = AtomicU64::new(0);

pub fn label_for(monitor: MonitorId) -> String {
    format!("{LABEL_PREFIX}{}", monitor.0)
}

fn primary_monitor(monitors: &[MonitorInfo]) -> Option<&MonitorInfo> {
    monitors.iter().find(|m| m.is_primary).or_else(|| monitors.first())
}

/// 启动时（和插拔屏之后）仅预建**主显示器**的 1 个遮罩窗口与所有屏幕的原生底图窗口。**必须在 UI 线程调用。**
///
/// 副屏遮罩按需在截图热键触发时创建，并在截图结束空闲约 20 秒后自动销毁（A4），
/// 在多屏环境下直接省去 1–N 个常驻 WebView2 渲染进程，同时保持主屏热键零冷启动。
pub fn prewarm(app: &AppHandle) {
    let st = crate::state::state(app);
    if st.capture.current().is_some() || st.longshot.is_active() || crate::gif_record::is_active() {
        tracing::debug!("截图进行中，跳过预建遮罩");
        return;
    }
    let started = std::time::Instant::now();
    let monitors = match platform::list_monitors() {
        Ok(m) => m,
        Err(err) => {
            tracing::warn!("预建遮罩时枚举显示器失败：{err}");
            return;
        }
    };
    let primary_label = primary_monitor(&monitors).map(|m| label_for(m.id));
    // 清理拔掉的屏以及闲置副屏的旧遮罩窗口，只保留主屏 1 枚常驻预热遮罩
    for (label, window) in app.webview_windows() {
        if label.starts_with(LABEL_PREFIX) && primary_label.as_deref() != Some(label.as_str()) {
            crate::lifecycle::forget(&label);
            crate::web_watch::clear(&label);
            let _ = window.destroy();
        }
    }
    let ids: Vec<MonitorId> = monitors.iter().map(|m| m.id).collect();
    platform::backdrop::retain(&ids);
    for info in &monitors {
        if let Err(err) = platform::backdrop::ensure(info.id) {
            tracing::warn!(monitor = %info.id, "预建底图窗口失败：{err}");
        }
    }
    if let Some(primary) = primary_monitor(&monitors) {
        let p_label = label_for(primary.id);
        if app.get_webview_window(&p_label).is_none() {
            match ensure_one(app, primary) {
                Ok(window) => {
                    check_loaded(app, window);
                    // 等主屏遮罩首次加载报到完毕后再自动停靠并 TrySuspend，避免加载未完成就被挂起
                    let park_app = app.clone();
                    let park_lbl = p_label.clone();
                    std::thread::Builder::new()
                        .name("capture-primary-park".into())
                        .spawn(move || {
                            for _ in 0..40 {
                                std::thread::sleep(Duration::from_millis(150));
                                if crate::lifecycle::is_ready(&park_lbl) {
                                    let ui = park_app.clone();
                                    let lbl = park_lbl.clone();
                                    let _ = park_app.run_on_main_thread(move || {
                                        let st = crate::state::state(&ui);
                                        if st.capture.current().is_none()
                                            && !st.longshot.is_active()
                                            && !crate::gif_record::is_active()
                                        {
                                            if let Some(w) = ui.get_webview_window(&lbl) {
                                                if !w.is_visible().unwrap_or(false) {
                                                    platform::park_overlay(&w);
                                                }
                                            }
                                        }
                                    });
                                    return;
                                }
                            }
                        })
                        .ok();
                }
                Err(err) => tracing::warn!(monitor = %primary.id, "预建主屏遮罩窗口失败：{err}"),
            }
        }
    }
    // 已就绪且隐藏的遮罩先缩起来并挂起，截图时 `arrange` 再铺满唤醒（见 `platform::park_overlay`）
    for_each(app, |w| {
        if crate::lifecycle::is_ready(w.label()) && !w.is_visible().unwrap_or(false) {
            platform::park_overlay(w);
        }
    });
    tracing::info!(
        monitors = monitors.len(),
        elapsed_ms = started.elapsed().as_millis() as u64,
        "主屏遮罩窗口预建完成"
    );
}

/// 新建的遮罩页面过一会儿还没报到（网页进程没起来、加载失败），重新加载一次。
/// 不然要等到按下截图那一刻才发现这块屏的遮罩是空壳（见 `start` 里的看门狗）。
fn check_loaded(app: &AppHandle, window: WebviewWindow) {
    const GRACE: std::time::Duration = std::time::Duration::from_secs(10);
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(GRACE);
        let label = window.label().to_string();
        // 这期间窗口被清掉（屏拔了）、换成了新的，就不归这里管了
        let current = app.get_webview_window(&label);
        if current.is_none() || crate::lifecycle::is_ready(&label) {
            return;
        }
        let st = crate::state::state(&app);
        if st.capture.current().is_some() || st.longshot.is_active() {
            return;
        }
        tracing::warn!(%label, "预建的遮罩页面迟迟没报到，重新加载");
        crate::web_watch::restart(&window);
    });
}

/// 热键路径：优先唤醒鼠标所在屏遮罩，再按需补建副屏遮罩，同时清掉已拔掉的显示器窗口。**UI 线程。**
pub fn arrange(app: &AppHandle, monitors: &[MonitorInfo], focus: Option<MonitorId>) -> AppResult<()> {
    // 取消上一次截图结束后排队的副屏销毁定时器
    SECONDARY_CLEANUP_GEN.fetch_add(1, Ordering::SeqCst);

    for (label, window) in app.webview_windows() {
        if label.starts_with(LABEL_PREFIX) && !monitors.iter().any(|m| label_for(m.id) == label) {
            crate::lifecycle::forget(&label);
            crate::web_watch::clear(&label);
            let _ = window.destroy();
        }
    }
    let ids: Vec<MonitorId> = monitors.iter().map(|m| m.id).collect();
    platform::backdrop::retain(&ids);

    // 将鼠标所在屏排在首位优先准备与唤醒
    let mut ordered: Vec<&MonitorInfo> = monitors.iter().collect();
    if let Some(fm) = focus {
        ordered.sort_by_key(|m| if m.id == fm { 0u8 } else { 1u8 });
    }

    let mut usable = 0;
    for info in ordered {
        match ensure_one(app, info) {
            Ok(window) => {
                // 上次截图收起时排着的"稍后藏起来/挂起"作废，立刻唤醒
                platform::unpark_overlay(&window);
                usable += 1;
            }
            Err(err) => tracing::error!(monitor = %info.id, "准备遮罩窗口失败：{err}"),
        }
    }
    if usable == 0 {
        return Err(AppError::msg("没有可用的遮罩窗口"));
    }
    Ok(())
}

fn ensure_one(app: &AppHandle, info: &MonitorInfo) -> AppResult<WebviewWindow> {
    let label = label_for(info.id);
    if let Some(existing) = app.get_webview_window(&label) {
        place(&existing, info)?;
        return Ok(existing);
    }
    // 构建器只收逻辑单位，这里给的是"落在目标屏、尺寸大致对"的提示：窗口一出生就在
    // 目标屏上，WebView2 才能在建立时拿到该屏 DPI，少一次 WM_DPICHANGED 重排。
    // 精确定位交给下面 `place` 的物理像素 API。
    let s = if info.scale_factor > 0.0 {
        info.scale_factor
    } else {
        1.0
    };
    let overlay = wm::builder(app, &label)
        .position(f64::from(info.bounds.x) / s, f64::from(info.bounds.y) / s)
        .inner_size(
            f64::from(info.bounds.width) / s,
            f64::from(info.bounds.height) / s,
        )
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .shadow(false)
        // 焦点在 show 时再抢。预建阶段抢焦点会把用户正在打字的窗口顶掉
        .focused(false);
    let window = platform::build_floating(overlay, FloatingKind::Overlay)?;
    place(&window, info)?;
    platform::set_exclude_from_capture(&window, true);
    Ok(window)
}

/// 用物理像素精确摆放，避免逻辑换算带来的 1px 错位和模糊。
fn place(window: &WebviewWindow, info: &MonitorInfo) -> AppResult<()> {
    let b = info.bounds;
    platform::place_window(window, b.x, b.y, b.width, b.height)
}

/// 底图与遮罩同一帧显示。**UI 线程。**
///
/// 批次之后还要补一次 Tauri 的 `show()`：tao 自己记着一份可见性标志，原生
/// `SWP_SHOWWINDOW` 绕过了它，不同步的话 `set_focus()` 会以为窗口隐藏着而什么都不做
/// —— 表现是遮罩在屏幕上，Esc 和 Enter 却全没反应。顺序不能反，放到批次前会真的
/// 把遮罩提前显示出来，原子性就白做了。
pub fn show_with_backdrop(app: &AppHandle, monitor: MonitorId, focus: bool) -> AppResult<()> {
    let label = label_for(monitor);
    let window = app
        .get_webview_window(&label)
        .ok_or_else(|| AppError::msg(format!("遮罩窗口 {label} 不存在")))?;
    let handle = platform::native_handle(&window)?;
    platform::unpark_overlay(&window);
    platform::backdrop::show_below(monitor, handle)?;
    window.show()?;
    platform::set_overlay_capturable(&window, true);
    if focus {
        platform::take_focus(&window)?;
    }
    Ok(())
}

/// 把键盘焦点还给这块屏的遮罩。
pub fn refocus(app: &AppHandle, monitor: MonitorId) {
    if let Some(window) = app.get_webview_window(&label_for(monitor)) {
        if let Err(err) = platform::take_focus(&window) {
            tracing::debug!(%monitor, "还焦点给遮罩失败：{err}");
        }
    }
}

/// 只显示遮罩（长截图模式：底图隐藏，露出真实桌面）。
pub fn for_each(app: &AppHandle, mut f: impl FnMut(&WebviewWindow)) {
    for (label, window) in app.webview_windows() {
        if label.starts_with(LABEL_PREFIX) {
            f(&window);
        }
    }
}

/// 收工：藏起并挂起所有遮罩与底图；主屏遮罩保留复用，副屏遮罩在空闲约 20 秒后自动销毁释放内存。
pub fn hide_all(app: &AppHandle) {
    for_each(app, |w| {
        let _ = w.set_ignore_cursor_events(false);
        // 先排除再藏（见 `platform::set_overlay_capturable`）
        platform::set_overlay_capturable(w, false);
        platform::park_overlay(w);
    });
    platform::backdrop::release_all();
    schedule_secondary_cleanup(app);
}

fn schedule_secondary_cleanup(app: &AppHandle) {
    let gen = SECONDARY_CLEANUP_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    let app_bg = app.clone();
    std::thread::Builder::new()
        .name("capture-secondary-cleanup".into())
        .spawn(move || {
            let deadline = std::time::Instant::now() + Duration::from_secs(SECONDARY_IDLE_DESTROY_SECS);
            while std::time::Instant::now() < deadline {
                if SECONDARY_CLEANUP_GEN.load(Ordering::SeqCst) != gen {
                    return;
                }
                std::thread::sleep(Duration::from_millis(500));
            }
            if SECONDARY_CLEANUP_GEN.load(Ordering::SeqCst) != gen {
                return;
            }
            let ui = app_bg.clone();
            let _ = app_bg.run_on_main_thread(move || {
                if SECONDARY_CLEANUP_GEN.load(Ordering::SeqCst) != gen {
                    return;
                }
                let st = crate::state::state(&ui);
                if st.capture.current().is_some()
                    || st.capture.outer.lock().is_some()
                    || st.longshot.is_active()
                    || crate::gif_record::is_active()
                {
                    return;
                }
                let Ok(monitors) = platform::list_monitors() else {
                    return;
                };
                let primary_label = primary_monitor(&monitors).map(|m| label_for(m.id));
                let mut destroyed = 0usize;
                for (label, window) in ui.webview_windows() {
                    if label.starts_with(LABEL_PREFIX)
                        && primary_label.as_deref() != Some(label.as_str())
                        && !window.is_visible().unwrap_or(false)
                    {
                        crate::lifecycle::forget(&label);
                        crate::web_watch::clear(&label);
                        if window.destroy().is_ok() {
                            destroyed += 1;
                        }
                    }
                }
                if destroyed > 0 {
                    tracing::info!(destroyed, "已销毁闲置副屏截图遮罩窗口");
                }
            });
        })
        .ok();
}
