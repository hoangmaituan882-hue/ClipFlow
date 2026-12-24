//! 截图遮罩窗口的生命周期。
//!
//! 每块显示器一个窗口，标签 `capture-{monitor_id}`。遮罩是**透明的，只画压暗层、选区
//! 和工具条**；冻结的屏幕画面在它正下方的原生底图窗口里（`platform::backdrop`）。
//!
//! 内存策略（`capture.overlay_memory_mode`）：
//! - `"idle_release"`（Windows 默认）：启动时不预热 WebView2，框选阶段走原生选区零冷启，
//!   按需创建后的副屏遮罩闲置 20 秒释放、主屏遮罩闲置 45 秒释放；macOS 自动退化为 `"keep_alive"`。
//! - `"release_on_close"`：截图结束后 500ms 释放全部 `capture-*` 遮罩窗口。
//! - `"keep_alive"`：启动时预热主屏遮罩并常驻复用，副屏遮罩闲置 20 秒释放。

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use tauri::{AppHandle, Manager, WebviewWindow};

use crate::error::{AppError, AppResult};
use crate::platform::{self, FloatingKind, MonitorId, MonitorInfo};
use crate::state::state;
use crate::wm;

pub const LABEL_PREFIX: &str = "capture-";
const SECONDARY_IDLE_DESTROY_SECS: u64 = 20;
const PRIMARY_IDLE_DESTROY_SECS: u64 = 45;
const RELEASE_ON_CLOSE_GRACE_MS: u64 = 500;
static IDLE_CLEANUP_GEN: AtomicU64 = AtomicU64::new(0);
/// 计划自动销毁的各 `capture-*` 截图遮罩截止时间（含主屏与副屏），供诊断面板展示倒计时。
static RELEASE_DEADLINES: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();

fn release_deadlines() -> &'static Mutex<HashMap<String, Instant>> {
    RELEASE_DEADLINES.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn label_for(monitor: MonitorId) -> String {
    format!("{LABEL_PREFIX}{}", monitor.0)
}

fn primary_monitor(monitors: &[MonitorInfo]) -> Option<&MonitorInfo> {
    monitors.iter().find(|m| m.is_primary).or_else(|| monitors.first())
}

fn normalize_memory_mode(raw: &str, uses_native_capture: bool) -> &'static str {
    let mode = match raw.trim().to_ascii_lowercase().as_str() {
        "keep_alive" => "keep_alive",
        "release_on_close" => "release_on_close",
        _ => "idle_release",
    };
    if !uses_native_capture && mode == "idle_release" {
        "keep_alive"
    } else {
        mode
    }
}

/// 当前生效的截图遮罩内存策略：
/// - Windows（支持原生选区）：返回 `"idle_release"` | `"release_on_close"` | `"keep_alive"`；
/// - macOS（不支持原生选区）：`"release_on_close"` 保留，`"idle_release"` 退化为 `"keep_alive"` 以避免冷启延迟。
pub fn effective_memory_mode(app: &AppHandle) -> &'static str {
    let raw = state(app).settings.read().capture.overlay_memory_mode.clone();
    normalize_memory_mode(&raw, platform::uses_native_capture())
}

/// 当前截图入口是否应使用原生选区阶段（0 WebView2 启动延迟）。
pub fn should_use_native_selection(app: &AppHandle, focus_monitor: MonitorId) -> bool {
    if !platform::uses_native_capture() {
        return false;
    }
    if effective_memory_mode(app) == "keep_alive" {
        let label = label_for(focus_monitor);
        let ready =
            app.get_webview_window(&label).is_some() && crate::lifecycle::is_ready(&label);
        return !ready;
    }
    true
}

/// 返回指定 `capture-*` 窗口距自动释放的剩余秒数（仅当命中计划释放目标且截止时间在未来时返回 `Some`）。
pub fn release_left_secs(label: &str) -> Option<u64> {
    let guard = release_deadlines().lock();
    let deadline = guard.get(label)?;
    let now = Instant::now();
    if *deadline <= now {
        return None;
    }
    Some(deadline.saturating_duration_since(now).as_secs())
}

/// 清除指定 `capture-*` 窗口的自动释放倒计时（窗口被销毁、重新展示或被主动回收时调用）。
pub fn clear_release_deadline(label: &str) {
    release_deadlines().lock().remove(label);
}

fn clear_all_release_deadlines() {
    release_deadlines().lock().clear();
}

fn is_capture_busy(app: &AppHandle) -> bool {
    let st = state(app);
    st.capture.is_busy()
        || st.capture.current().is_some()
        || st.capture.is_nested()
        || st.longshot.is_active()
        || crate::gif_record::is_active()
        || crate::capture::record_prep::is_active()
}

/// 启动时（和插拔屏之后）准备所有屏幕的原生底图窗口；仅当生效策略为 `"keep_alive"` 时
/// 预建主显示器的 1 个遮罩 WebView2 窗口。**必须在 UI 线程调用。**
pub fn prewarm(app: &AppHandle) {
    if is_capture_busy(app) {
        tracing::debug!("截图进行中，跳过预建遮罩");
        return;
    }
    let started = Instant::now();
    let monitors = match platform::list_monitors() {
        Ok(m) => m,
        Err(err) => {
            tracing::warn!("预建遮罩时枚举显示器失败：{err}");
            return;
        }
    };
    let mode = effective_memory_mode(app);
    let primary_label = primary_monitor(&monitors).map(|m| label_for(m.id));
    // 清理拔掉的屏；在 keep_alive 模式下同时清掉闲置副屏，只保留主屏 1 枚常驻预热遮罩
    for (label, window) in app.webview_windows() {
        if !label.starts_with(LABEL_PREFIX) {
            continue;
        }
        let plugged = monitors.iter().any(|m| label_for(m.id) == label);
        let drop_secondary = mode == "keep_alive" && primary_label.as_deref() != Some(label.as_str());
        if !plugged || drop_secondary {
            clear_release_deadline(&label);
            crate::lifecycle::forget(&label);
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
    if mode == "keep_alive" {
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
                                            if !is_capture_busy(&ui) {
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
    }
    // 已就绪且隐藏的遮罩先缩起来并挂起，截图时 `arrange` / `arrange_single` 再铺满唤醒（见 `platform::park_overlay`）
    for_each(app, |w| {
        if crate::lifecycle::is_ready(w.label()) && !w.is_visible().unwrap_or(false) {
            platform::park_overlay(w);
        }
    });
    tracing::info!(
        mode,
        monitors = monitors.len(),
        elapsed_ms = started.elapsed().as_millis() as u64,
        "截图遮罩预热检查完成"
    );
}

/// 用户在设置里切换 `capture.overlay_memory_mode` 时即时生效。**必须在 UI 线程调用。**
pub fn reconfigure_memory_mode(app: &AppHandle) {
    let mode = effective_memory_mode(app);
    if mode == "keep_alive" {
        IDLE_CLEANUP_GEN.fetch_add(1, Ordering::SeqCst);
        clear_all_release_deadlines();
        if !is_capture_busy(app) {
            prewarm(app);
        }
        return;
    }
    if is_capture_busy(app) {
        return;
    }
    let has_hidden_overlay = app.webview_windows().iter().any(|(label, win)| {
        label.starts_with(LABEL_PREFIX) && !win.is_visible().unwrap_or(false)
    });
    if has_hidden_overlay {
        schedule_idle_cleanup(app);
    } else {
        IDLE_CLEANUP_GEN.fetch_add(1, Ordering::SeqCst);
        clear_all_release_deadlines();
    }
}

/// 若当前空闲且存在隐藏的 `capture-*` 遮罩窗口，则排队闲置清理（供非会话退出路径在 `release_busy()` 后调用）。
pub fn schedule_idle_cleanup_if_hidden(app: &AppHandle) {
    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        if is_capture_busy(&ui) {
            return;
        }
        let has_hidden_overlay = ui.webview_windows().iter().any(|(label, win)| {
            label.starts_with(LABEL_PREFIX) && !win.is_visible().unwrap_or(false)
        });
        if has_hidden_overlay {
            schedule_idle_cleanup(&ui);
        }
    });
}

/// 新建的遮罩页面过一会儿还没报到（网页进程没起来、加载失败），重新加载一次。
/// 不然要等到按下截图那一刻才发现这块屏的遮罩是空壳（见 `start` 里的看门狗）。
fn check_loaded(app: &AppHandle, window: WebviewWindow) {
    const GRACE: Duration = Duration::from_secs(10);
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(GRACE);
        let label = window.label().to_string();
        // 这期间窗口被清掉（屏拔了）、换成了新的，就不归这里管了
        let current = app.get_webview_window(&label);
        if current.is_none() || crate::lifecycle::is_ready(&label) {
            return;
        }
        if is_capture_busy(&app) {
            return;
        }
        tracing::warn!(%label, "预建的遮罩页面迟迟没报到，重新加载");
        crate::web_watch::restart(&window);
    });
}

/// 热键路径：优先唤醒鼠标所在屏遮罩，再按需补建副屏遮罩，同时清掉已拔掉的显示器窗口。**UI 线程。**
pub fn arrange(app: &AppHandle, monitors: &[MonitorInfo], focus: Option<MonitorId>) -> AppResult<()> {
    // 取消上一次截图结束后排队的闲置销毁定时器
    IDLE_CLEANUP_GEN.fetch_add(1, Ordering::SeqCst);
    clear_all_release_deadlines();

    for (label, window) in app.webview_windows() {
        if label.starts_with(LABEL_PREFIX) && !monitors.iter().any(|m| label_for(m.id) == label) {
            clear_release_deadline(&label);
            crate::lifecycle::forget(&label);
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

/// 按需准备单块显示器的遮罩窗口（例如原生选区完成后交接给 WebView2 标注工具条）。**UI 线程。**
pub fn arrange_single(app: &AppHandle, info: &MonitorInfo) -> AppResult<()> {
    IDLE_CLEANUP_GEN.fetch_add(1, Ordering::SeqCst);
    clear_all_release_deadlines();
    if let Err(err) = platform::backdrop::ensure(info.id) {
        tracing::warn!(monitor = %info.id, "准备单屏底图窗口失败：{err}");
    }
    let window = ensure_one(app, info)?;
    platform::unpark_overlay(&window);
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
    let window = crate::webview_env::build_with_retry(|| {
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
        platform::build_floating(overlay, FloatingKind::Overlay)
    })?;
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
    clear_release_deadline(&label);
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

/// 收工：藏起并挂起所有遮罩与底图，并按生效内存策略排队清理闲置 `capture-*` 遮罩窗口。
pub fn hide_all(app: &AppHandle) {
    for_each(app, |w| {
        let _ = w.set_ignore_cursor_events(false);
        // 先排除再藏（见 `platform::set_overlay_capturable`）
        platform::set_overlay_capturable(w, false);
        platform::park_overlay(w);
    });
    platform::backdrop::release_all();
    schedule_idle_cleanup(app);
}

fn wait_until_gen(deadline: Instant, gen: u64, poll: Duration) -> bool {
    while Instant::now() < deadline {
        if IDLE_CLEANUP_GEN.load(Ordering::SeqCst) != gen {
            return false;
        }
        let step = deadline.saturating_duration_since(Instant::now()).min(poll);
        std::thread::sleep(step);
    }
    IDLE_CLEANUP_GEN.load(Ordering::SeqCst) == gen
}

fn wait_while_busy(app: &AppHandle, gen: u64, poll: Duration) -> bool {
    while is_capture_busy(app) {
        if IDLE_CLEANUP_GEN.load(Ordering::SeqCst) != gen {
            return false;
        }
        std::thread::sleep(poll);
    }
    IDLE_CLEANUP_GEN.load(Ordering::SeqCst) == gen
}

fn destroy_hidden_overlays(app: &AppHandle, keep_label: Option<&str>) {
    let mut destroyed = Vec::new();
    for (label, window) in app.webview_windows() {
        if !label.starts_with(LABEL_PREFIX) {
            continue;
        }
        if keep_label == Some(label.as_str()) {
            continue;
        }
        if window.is_visible().unwrap_or(false) {
            continue;
        }
        clear_release_deadline(&label);
        crate::lifecycle::forget(&label);
        let _ = window.destroy();
        destroyed.push(label);
    }
    if !destroyed.is_empty() {
        let any_remaining = app
            .webview_windows()
            .keys()
            .any(|l| l.starts_with(LABEL_PREFIX) && !destroyed.iter().any(|d| d == l));
        if !any_remaining {
            platform::trim_process_memory();
        }
        tracing::info!(
            destroyed = destroyed.len(),
            any_remaining,
            "已销毁闲置截图遮罩窗口"
        );
    }
}

fn schedule_idle_cleanup(app: &AppHandle) {
    let gen = IDLE_CLEANUP_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    let existing: Vec<String> = app
        .webview_windows()
        .keys()
        .filter(|l| l.starts_with(LABEL_PREFIX))
        .cloned()
        .collect();
    if existing.is_empty() {
        clear_all_release_deadlines();
        return;
    }

    let mode = effective_memory_mode(app);
    let primary_label = platform::list_monitors()
        .ok()
        .and_then(|ms| primary_monitor(&ms).map(|m| label_for(m.id)));

    if mode == "release_on_close" {
        let delay = Duration::from_millis(RELEASE_ON_CLOSE_GRACE_MS);
        let deadline = Instant::now() + delay;
        let deadlines: HashMap<String, Instant> = existing
            .iter()
            .map(|lbl| (lbl.clone(), deadline))
            .collect();
        *release_deadlines().lock() = deadlines;
        let app_bg = app.clone();
        std::thread::Builder::new()
            .name("capture-idle-cleanup".into())
            .spawn(move || {
                if !wait_until_gen(deadline, gen, Duration::from_millis(100))
                    || !wait_while_busy(&app_bg, gen, Duration::from_millis(250))
                {
                    return;
                }
                let ui = app_bg.clone();
                let _ = app_bg.run_on_main_thread(move || {
                    if IDLE_CLEANUP_GEN.load(Ordering::SeqCst) != gen {
                        return;
                    }
                    if is_capture_busy(&ui) {
                        schedule_idle_cleanup(&ui);
                        return;
                    }
                    clear_all_release_deadlines();
                    if effective_memory_mode(&ui) == "keep_alive" {
                        return;
                    }
                    destroy_hidden_overlays(&ui, None);
                });
            })
            .ok();
        return;
    }

    if mode == "keep_alive" {
        let has_secondary = match primary_label.as_deref() {
            Some(primary) => existing.iter().any(|l| l.as_str() != primary),
            None => existing.len() > 1,
        };
        if !has_secondary {
            clear_all_release_deadlines();
            return;
        }
        let deadline = Instant::now() + Duration::from_secs(SECONDARY_IDLE_DESTROY_SECS);
        let deadlines: HashMap<String, Instant> = if let Some(primary) = primary_label.as_deref() {
            existing
                .iter()
                .filter(|l| l.as_str() != primary)
                .map(|l| (l.clone(), deadline))
                .collect()
        } else {
            HashMap::new()
        };
        *release_deadlines().lock() = deadlines;
        let app_bg = app.clone();
        std::thread::Builder::new()
            .name("capture-idle-cleanup".into())
            .spawn(move || {
                if !wait_until_gen(deadline, gen, Duration::from_millis(500))
                    || !wait_while_busy(&app_bg, gen, Duration::from_millis(500))
                {
                    return;
                }
                let ui = app_bg.clone();
                let _ = app_bg.run_on_main_thread(move || {
                    if IDLE_CLEANUP_GEN.load(Ordering::SeqCst) != gen {
                        return;
                    }
                    if is_capture_busy(&ui) {
                        schedule_idle_cleanup(&ui);
                        return;
                    }
                    clear_all_release_deadlines();
                    let Ok(monitors) = platform::list_monitors() else {
                        return;
                    };
                    let primary = primary_monitor(&monitors).map(|m| label_for(m.id));
                    destroy_hidden_overlays(&ui, primary.as_deref());
                });
            })
            .ok();
        return;
    }

    // "idle_release"：副屏 20 秒释放，主屏 45 秒释放，全量暴露倒计时
    let now = Instant::now();
    let secondary_deadline = now + Duration::from_secs(SECONDARY_IDLE_DESTROY_SECS);
    let primary_deadline = now + Duration::from_secs(PRIMARY_IDLE_DESTROY_SECS);
    let has_secondary = primary_label.is_some()
        && existing
            .iter()
            .any(|l| primary_label.as_deref() != Some(l.as_str()));
    let deadlines: HashMap<String, Instant> = existing
        .iter()
        .map(|lbl| {
            let is_primary =
                primary_label.is_none() || primary_label.as_deref() == Some(lbl.as_str());
            let dl = if is_primary {
                primary_deadline
            } else {
                secondary_deadline
            };
            (lbl.clone(), dl)
        })
        .collect();
    *release_deadlines().lock() = deadlines;

    let app_bg = app.clone();
    std::thread::Builder::new()
        .name("capture-idle-cleanup".into())
        .spawn(move || {
            if has_secondary {
                if !wait_until_gen(secondary_deadline, gen, Duration::from_millis(500))
                    || !wait_while_busy(&app_bg, gen, Duration::from_millis(500))
                {
                    return;
                }
                let ui = app_bg.clone();
                let _ = app_bg.run_on_main_thread(move || {
                    if IDLE_CLEANUP_GEN.load(Ordering::SeqCst) != gen {
                        return;
                    }
                    if is_capture_busy(&ui) {
                        schedule_idle_cleanup(&ui);
                        return;
                    }
                    let Ok(monitors) = platform::list_monitors() else {
                        return;
                    };
                    let primary = primary_monitor(&monitors).map(|m| label_for(m.id));
                    destroy_hidden_overlays(&ui, primary.as_deref());
                });
            }
            if !wait_until_gen(primary_deadline, gen, Duration::from_millis(500))
                || !wait_while_busy(&app_bg, gen, Duration::from_millis(500))
            {
                return;
            }
            let ui = app_bg.clone();
            let _ = app_bg.run_on_main_thread(move || {
                if IDLE_CLEANUP_GEN.load(Ordering::SeqCst) != gen {
                    return;
                }
                if is_capture_busy(&ui) {
                    schedule_idle_cleanup(&ui);
                    return;
                }
                clear_all_release_deadlines();
                if effective_memory_mode(&ui) == "keep_alive" {
                    return;
                }
                destroy_hidden_overlays(&ui, None);
            });
        })
        .ok();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn effective_mode_degrades_idle_release_without_native_capture() {
        assert_eq!(normalize_memory_mode("idle_release", true), "idle_release");
        assert_eq!(normalize_memory_mode("release_on_close", true), "release_on_close");
        assert_eq!(normalize_memory_mode("keep_alive", true), "keep_alive");
        assert_eq!(normalize_memory_mode("unknown", true), "idle_release");

        assert_eq!(normalize_memory_mode("idle_release", false), "keep_alive");
        assert_eq!(normalize_memory_mode("release_on_close", false), "release_on_close");
        assert_eq!(normalize_memory_mode("keep_alive", false), "keep_alive");
        assert_eq!(normalize_memory_mode("unknown", false), "keep_alive");
    }
}
