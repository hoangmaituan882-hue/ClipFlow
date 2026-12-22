//! 屏幕顶部「灵动岛」窗口控制器。
//!
//! 外形、命中区裁剪与悬停判定思路移植自 Bloom（little-systems/bloom，GPL-3.0）的
//! `window_region.rs` / `windowRegion.ts`：一个覆盖顶部中央的大透明窗口，前端每次形变后上报
//! 它真正画出来的矩形，后端用 `SetWindowRgn` 把窗口裁到这些矩形——区域外内核级点击穿透，
//! 不吞桌面和其他程序的点击。窗口永久 `WS_EX_NOACTIVATE`，展开、点击都不抢焦点。
//!
//! 悬停判定沿用 ClipFlow 边缘便签的做法：由 Rust 线程轮询光标，绕开 WebView2 在裁剪区变化时
//! 丢失 mouseenter / mouseleave 的问题。光标远离屏幕顶部时自动退避，后台几乎不占 CPU。

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use parking_lot::{Condvar, Mutex};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

use crate::events;
use crate::notes::LogicalRect;
use crate::platform::{self, FloatingKind, MonitorInfo, PhysicalRect, WindowHandle};
use crate::state::state;
use crate::wm;

pub mod artwork;
pub mod controls;
pub mod files;
pub mod live;
pub mod lyrics;
pub mod mixer;
pub mod osd_suppress;
pub mod weather;

pub const WINDOW: &str = "island";

/// 灵动岛透明画布的逻辑尺寸：覆盖大屏自适应与手动拖拽放大（最大 820×440）+ 凹形肩部 + 伴随小圆泡 + 柔光投影
pub const LOGICAL_W: f64 = 920.0;
pub const LOGICAL_H: f64 = 560.0;

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IslandHoverPayload {
    pub inside: bool,
    pub x: f64,
    pub y: f64,
}

struct IslandState {
    monitor_bounds: PhysicalRect,
    origin: (i32, i32),
    size: (u32, u32),
    scale: f64,
    rects: Vec<LogicalRect>,
    toolbar: Vec<LogicalRect>,
    pointer_inside: bool,
    hidden_for_fullscreen: bool,
    hidden_for_capture: bool,
    memory_low: bool,
    prev_foreground: Option<WindowHandle>,
}

static ISLAND: Mutex<IslandState> = Mutex::new(IslandState {
    monitor_bounds: PhysicalRect::new(0, 0, 0, 0),
    origin: (0, 0),
    size: (0, 0),
    scale: 1.0,
    rects: Vec::new(),
    toolbar: Vec::new(),
    pointer_inside: false,
    hidden_for_fullscreen: false,
    hidden_for_capture: false,
    memory_low: false,
    prev_foreground: None,
});

static WATCHER_STARTED: AtomicBool = AtomicBool::new(false);
static WATCHER_WAKE_LOCK: Mutex<u64> = Mutex::new(0);
static WATCHER_WAKE_CV: Condvar = Condvar::new();

fn wake_watcher() {
    let mut seq = WATCHER_WAKE_LOCK.lock();
    *seq = seq.wrapping_add(1);
    WATCHER_WAKE_CV.notify_all();
}

fn rects_close(a: &[LogicalRect], b: &[LogicalRect]) -> bool {
    a.len() == b.len()
        && a.iter().zip(b.iter()).all(|(l, r)| {
            (l.x - r.x).abs() < 0.25
                && (l.y - r.y).abs() < 0.25
                && (l.width - r.width).abs() < 0.25
                && (l.height - r.height).abs() < 0.25
        })
}

fn primary_monitor() -> Option<MonitorInfo> {
    let monitors = platform::list_monitors().ok()?;
    monitors
        .iter()
        .find(|m| m.is_primary)
        .cloned()
        .or_else(|| monitors.into_iter().next())
}

/// 应用就绪与设置变更时调用：按设置显示 / 隐藏灵动岛（关闭时直接销毁窗口释放 WebView2 渲染进程）。
pub fn reconfigure(app: &AppHandle) {
    let cfg = state(app).settings.read().island.clone();
    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        if !cfg.enabled {
            if let Some(win) = ui.get_webview_window(WINDOW) {
                apply_focusable(&win, false);
                platform::hide_window(&win);
                crate::lifecycle::forget(WINDOW);
                crate::web_watch::clear(WINDOW);
                let _ = win.destroy();
                platform::trim_process_memory();
            }
            {
                let mut st = ISLAND.lock();
                st.pointer_inside = false;
                st.memory_low = false;
            }
            return;
        }
        ensure_window(&ui);
    });
    if cfg.enabled {
        start_watcher(app);
        live::start(app);
        weather::start(app);
        controls::start(app);
    } else {
        live::set_levels_wanted(false);
        live::set_system_wanted(false);
        mixer::pause_watch();
        clear_caches();
        set_idle_memory(app, true);
    }
    wake_watcher();
    live::notify_reconfigured();
    osd_suppress::sync(app);
}

/// 清空灵动岛歌曲封面与歌词内存缓存（主动释放内存或关闭灵动岛时调用）。
pub fn clear_caches() {
    artwork::clear_cache();
    lyrics::clear_cache();
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoticePayload {
    pub kind: &'static str,
    pub message: String,
}

/// 把 ClipFlow 的通知交给灵动岛弹出。岛没开、没就绪、被全屏或截图藏起来时返回 false，由调用方走原来的右下角通知。
pub fn try_notice(app: &AppHandle, kind: &'static str, message: &str) -> bool {
    {
        let st = state(app);
        let s = st.settings.read();
        if !s.island.enabled || !s.island.replace_toasts {
            return false;
        }
    }
    if !crate::lifecycle::is_ready(WINDOW) || app.get_webview_window(WINDOW).is_none() {
        return false;
    }
    {
        let st = ISLAND.lock();
        if st.hidden_for_fullscreen || st.hidden_for_capture {
            return false;
        }
    }
    set_idle_memory(app, false);
    app.emit_to(
        WINDOW,
        events::ISLAND_NOTICE,
        NoticePayload { kind, message: message.to_string() },
    )
    .is_ok()
}

/// 显示器分辨率 / 缩放变化后重新贴到主屏顶部中央。
pub fn reposition(app: &AppHandle) {
    if !state(app).settings.read().island.enabled {
        return;
    }
    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(win) = ui.get_webview_window(WINDOW) {
            place_on_primary(&win);
            apply_region(&win);
        }
    });
}

fn create_window(app: &AppHandle) {
    if app.get_webview_window(WINDOW).is_some() {
        return;
    }
    let builder = wm::builder(app, WINDOW)
        .title("ClipFlow Island")
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .focused(false);
    match platform::build_floating(builder, FloatingKind::Panel) {
        Ok(win) => {
            platform::set_rounded(&win, false);
            platform::set_no_activate(&win);
            place_on_primary(&win);
            apply_region(&win);
            tracing::info!("灵动岛窗口已就绪");
        }
        Err(err) => tracing::error!("创建灵动岛窗口失败：{err}"),
    }
}

fn ensure_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(WINDOW) {
        place_on_primary(&win);
        apply_region(&win);
        let st = ISLAND.lock();
        if !st.hidden_for_fullscreen && !st.hidden_for_capture && crate::lifecycle::is_ready(WINDOW) {
            let _ = platform::show_without_activate(&win);
        }
        return;
    }
    // 等前端首帧报到后再显示，避免启动时闪一下黑块
    crate::lifecycle::when_ready(app, WINDOW, create_window, |app, win| {
        place_on_primary(&win);
        apply_region(&win);
        let enabled = state(app).settings.read().island.enabled;
        let st = ISLAND.lock();
        if enabled && !st.hidden_for_fullscreen && !st.hidden_for_capture {
            let _ = platform::show_without_activate(&win);
        }
    });
}

fn place_on_primary(win: &WebviewWindow) {
    let Some(monitor) = primary_monitor() else {
        return;
    };
    let s = monitor.scale_factor.max(0.5);
    let b = monitor.bounds;
    let toolbar = platform::SUPPORTS_ISLAND_TOOLBAR && state(win.app_handle()).settings.read().island.toolbar_enabled;
    let area = if toolbar { monitor.work_area } else { b };
    let pw = if toolbar { area.width } else { (LOGICAL_W * s).round().max(1.0) as u32 };
    let ph = (LOGICAL_H * s).round().max(1.0) as u32;
    // 贴住整块屏幕（不是工作区）的最顶边：岛体从屏幕边缘「长」出来
    let px = area.x + ((area.width as i32 - pw as i32) / 2);
    let py = area.y;
    let _ = platform::place_window(win, px, py, pw, ph);
    let mut st = ISLAND.lock();
    let width_changed = (f64::from(st.size.0) / st.scale).round() != (f64::from(pw) / s).round();
    if width_changed || !toolbar {
        st.toolbar.clear();
    }
    st.monitor_bounds = b;
    st.origin = (px, py);
    st.size = (pw, ph);
    st.scale = s;
    if st.rects.is_empty() || width_changed {
        // 前端第一次上报前的兜底：默认收起胶囊的位置
        st.rects = vec![LogicalRect {
            x: f64::from(pw) / s / 2.0 - 130.0,
            y: 0.0,
            width: 260.0,
            height: 40.0,
        }];
    }
}

fn apply_region(win: &WebviewWindow) {
    let (scale, size, rects) = {
        let st = ISLAND.lock();
        let mut rects = st.rects.clone();
        rects.extend_from_slice(&st.toolbar);
        (st.scale.max(0.5), st.size, rects)
    };
    let (pw, ph) = (size.0 as i32, size.1 as i32);
    if pw <= 0 || ph <= 0 {
        return;
    }
    let phys: Vec<(i32, i32, i32, i32)> = rects
        .iter()
        .filter_map(|r| {
            // 向外取整，分数缩放下也不会切掉边缘那半个像素
            let x = ((r.x * scale).floor() as i32).clamp(0, pw);
            let y = ((r.y * scale).floor() as i32).clamp(0, ph);
            let right = (((r.x + r.width) * scale).ceil() as i32).clamp(0, pw);
            let bottom = (((r.y + r.height) * scale).ceil() as i32).clamp(0, ph);
            (right > x && bottom > y).then_some((x, y, right - x, bottom - y))
        })
        .collect();
    if phys.is_empty() {
        // 不能留空区域：空区域的窗口一点都不显示，前端也就再也收不到悬停
        let w = (260.0 * scale).round() as i32;
        let h = (40.0 * scale).round() as i32;
        platform::set_rects_region(win, &[((pw - w) / 2, 0, w, h)]);
        return;
    }
    platform::set_rects_region(win, &phys);
}

/// 前端上报当前画出来的矩形（窗口逻辑像素）。
pub fn set_region(app: &AppHandle, rects: Vec<LogicalRect>, toolbar: Vec<LogicalRect>, canvas_width: u32) {
    {
        let mut st = ISLAND.lock();
        if (f64::from(st.size.0) / st.scale - f64::from(canvas_width)).abs() > 1.0 {
            return;
        }
        if rects_close(&st.rects, &rects) && rects_close(&st.toolbar, &toolbar) {
            return;
        }
        st.rects = rects;
        st.toolbar = toolbar;
    }
    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(win) = ui.get_webview_window(WINDOW) {
            apply_region(&win);
        }
    });
}

/// 在不隐藏窗口的前提下切入 / 退出 WebView2 低内存目标（带去重，避免重复跨线程派发）。
pub fn set_idle_memory(app: &AppHandle, low: bool) {
    {
        let mut st = ISLAND.lock();
        if st.memory_low == low {
            return;
        }
        st.memory_low = low;
    }
    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(win) = ui.get_webview_window(WINDOW) {
            platform::set_webview_memory_low(&win, low);
        }
    });
}

#[cfg(windows)]
fn apply_focusable(win: &WebviewWindow, focusable: bool) {
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos, GWL_EXSTYLE, SWP_FRAMECHANGED,
        SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, WS_EX_NOACTIVATE,
    };
    let Ok(h) = win.hwnd() else { return };
    if focusable && !platform::window_is_foreground(win) {
        if let Some(prev) = platform::foreground_window() {
            ISLAND.lock().prev_foreground = Some(prev);
        }
    }
    // SAFETY: h 是存活的 Tauri 窗口；修改 GWL_EXSTYLE 后立即 SWP_FRAMECHANGED 刷新缓存样式，
    // 退出输入时恢复 WS_EX_NOACTIVATE 并把焦点无感交还给先前的前台应用。
    unsafe {
        let ex = GetWindowLongPtrW(h, GWL_EXSTYLE);
        let next = if focusable {
            ex & !(WS_EX_NOACTIVATE.0 as isize)
        } else {
            ex | (WS_EX_NOACTIVATE.0 as isize)
        };
        if next != ex {
            SetWindowLongPtrW(h, GWL_EXSTYLE, next);
            let _ = SetWindowPos(
                h,
                None,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
        }
    }
    if focusable {
        let _ = platform::take_focus(win);
    } else if let Some(prev) = ISLAND.lock().prev_foreground.take() {
        if platform::window_is_foreground(win) {
            let _ = platform::focus_window(prev);
        }
    }
}

#[cfg(not(windows))]
fn apply_focusable(win: &WebviewWindow, focusable: bool) {
    if focusable {
        if !platform::window_is_foreground(win) {
            if let Some(prev) = platform::foreground_window() {
                ISLAND.lock().prev_foreground = Some(prev);
            }
        }
        let _ = platform::take_focus(win);
    } else if let Some(prev) = ISLAND.lock().prev_foreground.take() {
        if platform::window_is_foreground(win) {
            let _ = platform::focus_window(prev);
        }
    }
}

/// 切换灵动岛是否可接键盘焦点（平时 WS_EX_NOACTIVATE 不抢焦点，进入问答 / 翻译 / 快捷待办输入时临时允许打字）。
pub fn set_focusable(app: &AppHandle, focusable: bool) {
    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(win) = ui.get_webview_window(WINDOW) {
            apply_focusable(&win, focusable);
        }
    });
}

/// 全局热键呼出 / 收起灵动岛悬浮 AI 问答、速算与翻译胶囊。
pub fn toggle_ask(app: &AppHandle) {
    if !state(app).settings.read().island.enabled {
        return;
    }
    set_idle_memory(app, false);
    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        ensure_window(&ui);
        if let Some(win) = ui.get_webview_window(WINDOW) {
            if crate::lifecycle::is_ready(WINDOW) {
                let _ = platform::show_without_activate(&win);
                let _ = ui.emit_to(WINDOW, events::ISLAND_ASK_TOGGLE, ());
            }
        }
    });
}

/// 截图抓屏瞬间短暂藏起灵动岛（与边缘便签一致，不挂常驻 WDA_EXCLUDEFROMCAPTURE，规避 Win10 HDR 黑条）。
pub struct CaptureHideGuard {
    app: AppHandle,
}

impl CaptureHideGuard {
    pub fn begin(app: &AppHandle) -> Option<Self> {
        if !state(app).settings.read().island.enabled {
            return None;
        }
        app.get_webview_window(WINDOW)?;
        {
            let mut st = ISLAND.lock();
            if st.hidden_for_fullscreen || st.hidden_for_capture {
                return None;
            }
            st.hidden_for_capture = true;
        }
        let (tx, rx) = std::sync::mpsc::channel();
        let ui = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(win) = ui.get_webview_window(WINDOW) {
                platform::hide_window(&win);
            }
            let _ = tx.send(());
        });
        let _ = rx.recv_timeout(Duration::from_millis(80));
        Some(Self { app: app.clone() })
    }
}

impl Drop for CaptureHideGuard {
    fn drop(&mut self) {
        let should_show = {
            let mut st = ISLAND.lock();
            st.hidden_for_capture = false;
            !st.hidden_for_fullscreen && state(&self.app).settings.read().island.enabled
        };
        if should_show {
            let ui = self.app.clone();
            let _ = self.app.run_on_main_thread(move || {
                if let Some(win) = ui.get_webview_window(WINDOW) {
                    let _ = platform::show_without_activate(&win);
                }
            });
            wake_watcher();
        }
    }
}

fn start_watcher(app: &AppHandle) {
    if WATCHER_STARTED
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    let app = app.clone();
    let _ = std::thread::Builder::new()
        .name("island-watcher".into())
        .spawn(move || watcher_loop(app));
}

fn emit_hover(app: &AppHandle, inside: bool, cx: i32, cy: i32, origin: (i32, i32), scale: f64) {
    let _ = app.emit_to(
        WINDOW,
        events::ISLAND_HOVER,
        IslandHoverPayload {
            inside,
            x: f64::from(cx - origin.0) / scale,
            y: f64::from(cy - origin.1) / scale,
        },
    );
}

fn watcher_loop(app: AppHandle) {
    let mut last_foreground = None;
    let mut last_fs_check = Instant::now() - Duration::from_secs(2);
    let mut outside_since: Option<Instant> = None;
    let mut last_cursor: Option<(i32, i32)> = None;
    let mut idle_ticks: u32 = 0;
    let mut resting_since: Option<Instant> = None;

    loop {
        let seen_wake = *WATCHER_WAKE_LOCK.lock();
        let (enabled, hide_in_fullscreen, toolbar) = {
            let st = state(&app);
            let s = st.settings.read();
            (s.island.enabled, s.island.hide_in_fullscreen, s.island.toolbar_enabled)
        };
        if !enabled {
            outside_since = None;
            resting_since = None;
            let mut seq = WATCHER_WAKE_LOCK.lock();
            if *seq == seen_wake {
                WATCHER_WAKE_CV.wait(&mut seq);
            }
            continue;
        }

        // 每 1200ms 看一次前台是否全屏（看视频 / 打游戏时不打扰）
        if last_fs_check.elapsed() >= Duration::from_millis(1200) {
            last_fs_check = Instant::now();
            let (bounds, was_hidden, hidden_cap) = {
                let st = ISLAND.lock();
                (st.monitor_bounds, st.hidden_for_fullscreen, st.hidden_for_capture)
            };
            if toolbar && !hidden_cap && !was_hidden {
                let current = platform::foreground_window();
                if last_foreground != current {
                    last_foreground = current;
                    let _ = app.emit_to(WINDOW, events::ISLAND_APPS_CHANGED, ());
                }
            }
            let rect_fs = !bounds.is_empty() && platform::is_fullscreen_on_monitor(bounds);
            crate::screen_record::reminders::set_island_fullscreen_hint(&app, rect_fs);
            if !hidden_cap && (hide_in_fullscreen || was_hidden) {
                let should_hide = hide_in_fullscreen && rect_fs;
                if should_hide != was_hidden {
                    let was_inside = {
                        let mut st = ISLAND.lock();
                        st.hidden_for_fullscreen = should_hide;
                        if should_hide {
                            std::mem::replace(&mut st.pointer_inside, false)
                        } else {
                            false
                        }
                    };
                    if should_hide {
                        // 进入全屏游戏/视频：立刻收起展开态、停掉混音/声波/遥测采样并切入低内存
                        if was_inside {
                            let _ = app.emit_to(
                                WINDOW,
                                events::ISLAND_HOVER,
                                IslandHoverPayload { inside: false, x: 0.0, y: 0.0 },
                            );
                        }
                        live::set_levels_wanted(false);
                        live::set_system_wanted(false);
                        mixer::pause_watch();
                        set_idle_memory(&app, true);
                    }
                    let ui = app.clone();
                    let _ = app.run_on_main_thread(move || {
                        if let Some(win) = ui.get_webview_window(WINDOW) {
                            if should_hide {
                                apply_focusable(&win, false);
                                platform::hide_window(&win);
                            } else if crate::lifecycle::is_ready(WINDOW) {
                                let _ = platform::show_without_activate(&win);
                            }
                        }
                    });
                }
            }
        }

        let cursor = platform::cursor_position();
        let (origin, scale, prev_inside, hidden, hit, near_box) = {
            let st = ISLAND.lock();
            let sc = st.scale.max(0.5);
            let mut min_x = i32::MAX;
            let mut max_r = i32::MIN;
            let mut max_b = i32::MIN;
            let mut hit = false;
            for r in &st.rects {
                let left = st.origin.0 + (r.x * sc).floor() as i32;
                // 顶边多给 6px 容差：鼠标甩到屏幕最上沿也算碰到岛
                let top = st.origin.1 + (r.y * sc).floor() as i32 - 6;
                let right = st.origin.0 + ((r.x + r.width) * sc).ceil() as i32;
                let bottom = st.origin.1 + ((r.y + r.height) * sc).ceil() as i32;
                min_x = min_x.min(left);
                max_r = max_r.max(right);
                max_b = max_b.max(bottom);
                if let Some((cx, cy)) = cursor {
                    if cx >= left && cx <= right && cy >= top && cy <= bottom {
                        hit = true;
                    }
                }
            }
            let pad_x = (72.0 * sc) as i32;
            let pad_y = (56.0 * sc) as i32;
            let near_box = if min_x <= max_r && max_b > i32::MIN {
                (min_x - pad_x, max_r + pad_x, max_b + pad_y)
            } else {
                (
                    st.origin.0 - pad_x,
                    st.origin.0 + st.size.0 as i32 + pad_x,
                    st.origin.1 + (96.0 * sc) as i32,
                )
            };
            (
                st.origin,
                sc,
                st.pointer_inside,
                st.hidden_for_fullscreen || st.hidden_for_capture,
                hit,
                near_box,
            )
        };

        if hidden {
            outside_since = None;
            resting_since = None;
            let mut seq = WATCHER_WAKE_LOCK.lock();
            if *seq == seen_wake {
                let _ = WATCHER_WAKE_CV.wait_for(&mut seq, Duration::from_millis(400));
            }
            continue;
        }
        let Some((cx, cy)) = cursor else {
            std::thread::sleep(Duration::from_millis(200));
            continue;
        };

        if hit {
            outside_since = None;
            if !prev_inside {
                ISLAND.lock().pointer_inside = true;
                set_idle_memory(&app, false);
                emit_hover(&app, true, cx, cy, origin, scale);
            }
        } else if prev_inside {
            // 离开 110ms 防抖：岛体形变、裁剪区刚刷新的那几毫秒不误判为离开
            let since = *outside_since.get_or_insert_with(Instant::now);
            if since.elapsed() >= Duration::from_millis(110) {
                outside_since = None;
                ISLAND.lock().pointer_inside = false;
                emit_hover(&app, false, cx, cy, origin, scale);
            }
        }

        // 自适应轮询：仅贴近当前实际可见区域（收起态顶部约 100px，而非整块 560px 画布）才进高帧监测；远离且静止退避至 220ms
        let moved = last_cursor != Some((cx, cy));
        last_cursor = Some((cx, cy));
        if moved || hit || prev_inside {
            idle_ticks = 0;
        } else {
            idle_ticks = idle_ticks.saturating_add(1);
        }
        let near = cx >= near_box.0 && cx <= near_box.1 && cy <= near_box.2;
        let sleep_ms = if hit || prev_inside {
            resting_since = None;
            set_idle_memory(&app, false);
            16
        } else if near {
            resting_since = None;
            set_idle_memory(&app, false);
            if idle_ticks < 20 { 20 } else { 64 }
        } else {
            // 光标远离顶部灵动岛区域持续 >= 10 秒，静默切入 WebView2 低内存目标（保持可见，靠近前即刻唤醒）
            let since = *resting_since.get_or_insert_with(Instant::now);
            if since.elapsed() >= Duration::from_secs(10) {
                set_idle_memory(&app, true);
            }
            if idle_ticks < 8 { 96 } else { 220 }
        };
        std::thread::sleep(Duration::from_millis(sleep_ms));
    }
}
