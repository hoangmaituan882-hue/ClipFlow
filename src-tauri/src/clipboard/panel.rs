//! 剪贴板面板窗口（Alt+V）与"选中即粘贴"流程（规格 05 §3）。
//!
//! 面板**常驻但隐藏**，打开只是摆位 + show + 通知前端刷新，做到瞬间响应。
//!
//! 粘贴流程：面板打开**之前**记下前台窗口 → 用户选中 → 写剪贴板（不进历史，
//! 让该条冒泡）→ 藏面板 → 焦点还给记下的窗口 → 等焦点稳定 → 模拟 Ctrl+V。

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::error::AppResult;
use crate::platform::{self, FloatingKind, PhysicalRect, WindowHandle};
use crate::state::state;
use crate::{events, wm};

pub const LABEL: &str = "clipboard";
/// 横向面板窗口高：面板 324（顶栏 60 + 卡片上方 8 + 卡片 232 + 下方 24，同 Paste）+ 上下透明边各 8
pub const BOTTOM_HEIGHT: f64 = 340.0;
pub const VERTICAL_SIZE: (f64, f64) = (380.0, 620.0);
/// yabbistir 光标模式尺寸（严格对齐 Tokens.Metrics / PanelPlacement.swift）
pub const YAB_COL_WIDTH: f64 = 360.0;
pub const YAB_PANEL_HEIGHT: f64 = 476.0;
const YAB_MIN_HEIGHT: f64 = 260.0;
const YAB_GAP: f64 = 8.0;
const YAB_LEADING: f64 = 24.0;
const YAB_MARGIN: f64 = 12.0;
/// 非毛玻璃时四周留给投影的透明边（逻辑像素）；毛玻璃时背板铺满窗口不留边
pub const YAB_SHADOW_PAD: f64 = 14.0;
/// 页面里面板四周留给阴影的透明边（和 panel.css 一致）：底部样式 8，竖版 6
const BOTTOM_PAD: f64 = 8.0;
const VERTICAL_PAD: f64 = 6.0;
/// 悬浮样式的圆角：竖版 / yabbistir 均为 16px，横向为 26px（同 Paste）
const RADIUS: f64 = 16.0;
const BOTTOM_RADIUS: f64 = 26.0;
/// 横向面板顶上预留多高（逻辑像素，和页面 PanelView 的 FILTER_RAISE 一致）：筛选面板弹在面板上方。
/// 打开筛选时再把窗口往上长的话，窗口挪动和网页重画对不上同一帧，旧画面会在高出 440 的地方闪一下；
/// 所以面板弹出时（窗口还没显示）就留好，留出来的部分用窗口区域裁掉（不显示、点击穿透），打开筛选时只放开裁剪。
/// 上面放不下这么多就不留，页面退回临时长窗口的做法
const FILTER_ROOM: f64 = 440.0;

static PREVIOUS: Mutex<Option<WindowHandle>> = Mutex::new(None);

/// 打开面板之前用户在用的那个窗口（粘贴回填、智能推荐看"你在做什么"都靠它）。
pub fn previous_window() -> Option<WindowHandle> {
    *PREVIOUS.lock()
}
/// 面板这次停在屏幕上的位置（物理像素）：面板开着时允许被截屏，智能推荐截"你在做什么"的窗口时要把这块涂掉
static SHOWN_AT: Mutex<Option<PhysicalRect>> = Mutex::new(None);

pub fn shown_rect() -> Option<PhysicalRect> {
    *SHOWN_AT.lock()
}
/// 这次是滑进来的：（停下的位置，屏幕底边下面的起点）。收起时照原路滑回去
static SLID: Mutex<Option<(PhysicalRect, PhysicalRect)>> = Mutex::new(None);
/// 每显示一次或准备打开时加一，滑出动画与空闲释放定时器靠它判重
static SHOW_GEN: AtomicU64 = AtomicU64::new(0);
/// 面板销毁进行中标志 + 销毁期间收到 Alt+V 重开请求队列标志
static DESTROYING: AtomicBool = AtomicBool::new(false);
static REOPEN_AFTER_DESTROY: AtomicBool = AtomicBool::new(false);
/// 计划自动销毁的截止时间（供内存诊断面板展示倒计时）
static RELEASE_DEADLINE: Mutex<Option<Instant>> = Mutex::new(None);
const SLIDE_IN_MS: u32 = 280;
const SLIDE_OUT_MS: u32 = 200;
/// 默认 `idle_5m` 策略（保持配置键名兼容）：收起后空闲 60 秒即销毁剪贴板面板 WebView 释放内存
const IDLE_RELEASE_SECS: u64 = 60;
const CLOSE_RELEASE_GRACE_MS: u64 = 450;

pub fn release_left_secs() -> Option<u64> {
    let deadline = (*RELEASE_DEADLINE.lock())?;
    Some(deadline.saturating_duration_since(Instant::now()).as_secs())
}

fn normalized_memory_mode(app: &AppHandle) -> &'static str {
    let mode = state(app).with_settings(|s| s.clipboard.panel_memory_mode.clone());
    match mode.trim().to_ascii_lowercase().as_str() {
        "keep_alive" => "keep_alive",
        "release_on_close" => "release_on_close",
        _ => "idle_5m",
    }
}

/// 仅当用户显式选择了 `keep_alive` 模式时在启动期预热剪贴板面板；默认 `idle_5m` 启动 0 面板进程。
pub fn prewarm_if_configured(app: &AppHandle) {
    if normalized_memory_mode(app) == "keep_alive" {
        prewarm(app);
    }
}

/// 用户在设置里切换 `panel_memory_mode` 时即时生效。
pub fn reconfigure_memory_mode(app: &AppHandle) {
    let mode = normalized_memory_mode(app);
    if mode == "keep_alive" {
        SHOW_GEN.fetch_add(1, Ordering::SeqCst);
        *RELEASE_DEADLINE.lock() = None;
        prewarm(app);
    } else if let Some(win) = app.get_webview_window(LABEL) {
        if !win.is_visible().unwrap_or(false) {
            let gen = SHOW_GEN.fetch_add(1, Ordering::SeqCst) + 1;
            schedule_post_hide_release(app, gen);
        }
    }
}

fn schedule_post_hide_release(app: &AppHandle, hide_gen: u64) {
    let delay = match normalized_memory_mode(app) {
        "keep_alive" => {
            *RELEASE_DEADLINE.lock() = None;
            return;
        }
        "release_on_close" => Duration::from_millis(CLOSE_RELEASE_GRACE_MS),
        _ => Duration::from_secs(IDLE_RELEASE_SECS),
    };
    *RELEASE_DEADLINE.lock() = Some(Instant::now() + delay);
    let app_bg = app.clone();
    std::thread::Builder::new()
        .name("clip-panel-release".into())
        .spawn(move || {
            // 按 200ms 步进检查代次，避免提前退出或配置切换时长时间无谓等待
            let deadline = Instant::now() + delay;
            while Instant::now() < deadline {
                if SHOW_GEN.load(Ordering::SeqCst) != hide_gen {
                    return;
                }
                let step = deadline
                    .saturating_duration_since(Instant::now())
                    .min(Duration::from_millis(500));
                std::thread::sleep(step);
            }
            if SHOW_GEN.load(Ordering::SeqCst) != hide_gen {
                return;
            }
            let ui = app_bg.clone();
            let _ = app_bg.run_on_main_thread(move || {
                try_destroy_if_idle(&ui, hide_gen);
            });
        })
        .ok();
}

fn try_destroy_if_idle(app: &AppHandle, hide_gen: u64) {
    if SHOW_GEN.load(Ordering::SeqCst) != hide_gen {
        return;
    }
    if normalized_memory_mode(app) == "keep_alive" {
        *RELEASE_DEADLINE.lock() = None;
        return;
    }
    // 拖拽影子或悬浮预览仍在活跃时严禁销毁面板
    if super::ghost::is_active() || super::peek::is_active() {
        schedule_post_hide_release(app, hide_gen);
        return;
    }
    let Some(window) = app.get_webview_window(LABEL) else {
        *RELEASE_DEADLINE.lock() = None;
        return;
    };
    if window.is_visible().unwrap_or(false) {
        *RELEASE_DEADLINE.lock() = None;
        return;
    }
    DESTROYING.store(true, Ordering::SeqCst);
    *RELEASE_DEADLINE.lock() = None;
    crate::lifecycle::forget(LABEL);
    crate::web_watch::clear(LABEL);
    let res = window.destroy();
    DESTROYING.store(false, Ordering::SeqCst);
    if let Err(err) = res {
        tracing::warn!("释放闲置剪贴板面板失败：{err}");
    } else {
        tracing::info!("剪贴板面板已按内存策略自动释放");
        platform::trim_process_memory();
    }
    if REOPEN_AFTER_DESTROY.swap(false, Ordering::SeqCst) {
        toggle(app);
    }
}

#[derive(Clone, Copy)]
pub struct YabAnchor {
    /// 真实光标或鼠标兜底矩形（物理像素）
    pub caret: PhysicalRect,
    /// 可见面板本体区域（物理像素，不含透明投影边）
    pub panel_rect: PhysicalRect,
    /// 所在显示器工作区（物理像素）
    pub work_area: PhysicalRect,
    pub scale: f64,
    /// 窗口透明投影边（逻辑像素）：毛玻璃 0，非毛玻璃 YAB_SHADOW_PAD
    pub pad: f64,
    pub max_columns: u32,
}

static YAB_ANCHOR: Mutex<Option<YabAnchor>> = Mutex::new(None);

pub fn yab_anchor() -> Option<YabAnchor> {
    *YAB_ANCHOR.lock()
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PanelShow {
    style: String,
    /// 窗口顶上预留了多高（逻辑像素，见 `FILTER_ROOM`），面板在这下面
    reserve: f64,
    /// yabbistir 模式：面板是否开在光标上方（决定入场缩放锚点）
    opens_above: bool,
    /// yabbistir 模式：可用高度（逻辑像素，默认 476）
    panel_height: f64,
    /// yabbistir 模式：当前屏幕最多同时展示几列（1–3）
    max_columns: u32,
    /// yabbistir 模式：窗口四周的透明投影边（逻辑像素）
    pad: f64,
    /// 打开面板前的前台应用类别（explorer / terminal / browser / editor / other）
    target_kind: String,
}

/// 根据前台应用的进程名 / 标题归类目标上下文（用于 yabbistir 转换面板上下文感知，如"发送到资源管理器"）。
pub fn classify_target_app(info: Option<&platform::AppInfo>) -> &'static str {
    let Some(info) = info else {
        return "other";
    };
    let stem = info
        .exe_path
        .as_deref()
        .and_then(|p| p.file_stem())
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let name = info.name.to_ascii_lowercase();
    if matches!(
        stem.as_str(),
        "explorer" | "files" | "finder" | "totalcmd" | "totalcmd64" | "dopus" | "onecommander"
    ) || name.contains("file explorer")
        || info.name.contains("文件资源管理器")
    {
        return "explorer";
    }
    if matches!(
        stem.as_str(),
        "windowsterminal"
            | "wt"
            | "powershell"
            | "pwsh"
            | "cmd"
            | "wezterm-gui"
            | "alacritty"
            | "kitty"
            | "iterm2"
            | "terminal"
            | "mintty"
            | "conemu64"
            | "tabby"
            | "warp"
    ) {
        return "terminal";
    }
    if matches!(
        stem.as_str(),
        "chrome" | "msedge" | "firefox" | "brave" | "arc" | "opera" | "vivaldi" | "safari" | "zen"
    ) {
        return "browser";
    }
    if matches!(
        stem.as_str(),
        "code"
            | "cursor"
            | "windsurf"
            | "idea64"
            | "webstorm64"
            | "pycharm64"
            | "clion64"
            | "goland64"
            | "rider64"
            | "devenv"
            | "notepad"
            | "notepad++"
            | "sublime_text"
            | "obsidian"
            | "zed"
            | "antigravity"
    ) {
        return "editor";
    }
    "other"
}

pub fn prewarm(app: &AppHandle) {
    if app.get_webview_window(LABEL).is_some() {
        return;
    }
    match crate::webview_env::build_with_retry(|| {
        let panel = wm::builder(app, LABEL)
            .transparent(true)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .shadow(false)
            .focused(false)
            // 卡片要能拖到分组标签上、拖进别的程序：Tauri 默认接管拖放（Windows 上网页里的拖放就失灵了），面板不需要接外面拖进来的文件
            .disable_drag_drop_handler()
            // 卡片（图片 / 文件）拖回面板里松手时 WebKit 会打开那个文件，页面就被导航走了：不许打开本地文件
            .on_navigation(|url| url.scheme() != "file")
            .inner_size(1200.0, BOTTOM_HEIGHT);
        platform::build_floating(panel, FloatingKind::Panel)
    }) {
        Ok(window) => {
            platform::set_exclude_from_capture(&window, true);
            wm::track_glass(&window);
            apply_material(app);
        }
        Err(err) => tracing::warn!("创建剪贴板面板失败：{err}"),
    }
}

/// 面板材质：毛玻璃时窗口就是面板本身（不留透明边），悬浮样式裁成圆角，贴边是直角。
/// 只能在 UI 线程调用。
pub fn apply_material(app: &AppHandle) {
    let Some(window) = app.get_webview_window(LABEL) else {
        return;
    };
    let cb = state(app).settings.read().clipboard.clone();
    let docked = cb.panel_style == "bottom" && cb.panel_docked;
    let radius = match (docked, cb.panel_style.as_str()) {
        (true, _) => 0.0,
        (false, "vertical" | "yabbistir") => RADIUS,
        _ => BOTTOM_RADIUS,
    };
    wm::set_glass(&window, cb.panel_blur, radius, 0.0);
}

pub fn toggle(app: &AppHandle) {
    let app = app.clone();
    let _ = app.clone().run_on_main_thread(move || {
        if DESTROYING.load(Ordering::SeqCst) {
            REOPEN_AFTER_DESTROY.store(true, Ordering::SeqCst);
            return;
        }
        if app
            .get_webview_window(LABEL)
            .is_some_and(|w| w.is_visible().unwrap_or(false))
        {
            dismiss(&app);
            return;
        }
        // 热键意图到达即推进代次并取消任何排队中的自动销毁
        SHOW_GEN.fetch_add(1, Ordering::SeqCst);
        *RELEASE_DEADLINE.lock() = None;
        let started = std::time::Instant::now();
        let cold = app.get_webview_window(LABEL).is_none();
        crate::lifecycle::when_ready(&app, LABEL, prewarm, move |app, _| {
            if let Err(err) = show(app) {
                tracing::error!("打开剪贴板面板失败：{err}");
            }
            let elapsed_ms = started.elapsed().as_millis() as u64;
            tracing::info!(elapsed_ms, cold, "剪贴板面板可见");
        });
    });
}

fn show(app: &AppHandle) -> AppResult<()> {
    let window = app
        .get_webview_window(LABEL)
        .ok_or_else(|| crate::error::AppError::msg("剪贴板面板不存在"))?;
    // 必须在面板显示之前记，之后前台就是面板自己了
    let own = platform::native_handle(&window).ok();
    let prev = platform::foreground_window().filter(|h| Some(h.0) != own);
    *PREVIOUS.lock() = prev;
    let target_kind = classify_target_app(prev.and_then(platform::app_info_of).as_ref()).to_string();

    let cb = state(app).settings.read().clipboard.clone();
    let style = cb.panel_style.clone();
    let mut slide = None;
    let mut placed = None;
    let mut reserve = 0.0;
    let mut opens_above = false;
    let mut panel_height = YAB_PANEL_HEIGHT;
    let mut max_columns = 1u32;
    let mut yab_pad = 0.0;
    *YAB_ANCHOR.lock() = None;
    // 上一次滑出去时窗口被裁成了一条看不见的缝（Windows 的滑动是边挪边裁），这次不管滑不滑都先放开
    platform::set_rect_region(&window, None);
    // 上一次筛选面板开着时被收起：窗口往上长过、背板只铺在下面一块。这次窗口重新摆，背板也恢复铺满
    platform::set_backdrop_rect(&window, None, 0);
    // 盖在程序坞上面：底边按整块屏算，不按扣掉程序坞的可用区域；窗口层级也要提到程序坞之上
    let over_dock = style == "bottom" && cb.panel_over_dock;
    platform::set_above_dock(&window, over_dock);
    let caret_phys = if style == "yabbistir" {
        platform::caret_rect()
    } else {
        None
    };
    let monitor_opt = if let Some(c) = caret_phys {
        wm::monitor_at(c.x + (c.width as i32) / 2, c.y + (c.height as i32) / 2)
            .or_else(wm::monitor_under_cursor)
    } else {
        wm::monitor_under_cursor()
    };
    if let Some(mut monitor) = monitor_opt {
        if over_dock {
            let bottom = monitor.bounds.bottom();
            monitor.work_area.height = (bottom - monitor.work_area.y).max(1) as u32;
        }
        // 毛玻璃时窗口就是面板（材质铺满整个窗口），页面里那圈透明边要从窗口尺寸里扣掉
        let blur = cb.panel_blur;
        if style == "yabbistir" {
            let s = monitor.scale_factor.max(0.5);
            let wa = monitor.work_area;
            let caret = caret_phys.unwrap_or_else(|| {
                let (cx, cy) = platform::cursor_position().unwrap_or((
                    wa.x + (wa.width as i32) / 2,
                    wa.y + (wa.height as i32) / 2,
                ));
                PhysicalRect::new(cx, cy, 1, (18.0 * s).round().max(1.0) as u32)
            });
            let (sheet, above, log_h) = place_yab_panel(YAB_COL_WIDTH, YAB_PANEL_HEIGHT, caret, wa, s);
            opens_above = above;
            panel_height = log_h;
            let avail_w = (f64::from(wa.width) / s - 2.0 * YAB_MARGIN).max(YAB_COL_WIDTH);
            max_columns = (avail_w / YAB_COL_WIDTH).floor().clamp(1.0, 3.0) as u32;
            yab_pad = if blur { 0.0 } else { YAB_SHADOW_PAD };
            let pad_px = (yab_pad * s).round() as i32;
            let win = PhysicalRect::new(
                sheet.x - pad_px,
                sheet.y - pad_px,
                (sheet.width as i32 + pad_px * 2).max(1) as u32,
                (sheet.height as i32 + pad_px * 2).max(1) as u32,
            );
            placed = Some(sheet);
            *YAB_ANCHOR.lock() = Some(YabAnchor {
                caret,
                panel_rect: sheet,
                work_area: wa,
                scale: s,
                pad: yab_pad,
                max_columns,
            });
            platform::place_window(&window, win.x, win.y, win.width, win.height)?;
        } else if style == "vertical" {
            let inset = if blur { VERTICAL_PAD * 2.0 } else { 0.0 };
            wm::place_on_monitor(
                &window,
                &monitor,
                VERTICAL_SIZE.0 - inset,
                VERTICAL_SIZE.1 - inset,
                wm::Anchor::Cursor,
            )?;
        } else {
            let s = monitor.scale_factor.max(0.5);
            let width = f64::from(monitor.work_area.width) / s;
            // 悬浮面板离底边的距离：平时是 BOTTOM_PAD，盖住程序坞 / 任务栏时按平台来
            let gap = if over_dock {
                platform::over_dock_gap()
            } else {
                BOTTOM_PAD
            };
            let rect = match (cb.panel_docked, blur) {
                // 贴边：紧贴工作区底边、整屏宽；不开毛玻璃时页面只在上面留阴影
                (true, true) => wm::rect_on_monitor(
                    &monitor,
                    width,
                    BOTTOM_HEIGHT - BOTTOM_PAD,
                    wm::Anchor::BottomFull,
                ),
                // 悬浮 + 毛玻璃：窗口本身四周缩进，和不开毛玻璃时的卡片位置一样
                (false, true) => {
                    let wa = monitor.work_area;
                    let pad = (BOTTOM_PAD * s).round() as i32;
                    let w = ((width - BOTTOM_PAD * 2.0) * s).round() as i32;
                    let h = ((BOTTOM_HEIGHT - BOTTOM_PAD * 2.0) * s).round() as i32;
                    PhysicalRect::new(
                        wa.x + pad,
                        wa.bottom() - (gap * s).round() as i32 - h,
                        w.max(1) as u32,
                        h.max(1) as u32,
                    )
                }
                (true, false) => {
                    wm::rect_on_monitor(&monitor, width, BOTTOM_HEIGHT, wm::Anchor::BottomFull)
                }
                // 悬浮、不开毛玻璃：页面自己在窗口里留了 BOTTOM_PAD 的边，要贴得更近就把整个窗口往下挪
                (false, false) => {
                    let mut r =
                        wm::rect_on_monitor(&monitor, width, BOTTOM_HEIGHT, wm::Anchor::BottomFull);
                    r.y += ((BOTTOM_PAD - gap) * s).round() as i32;
                    r
                }
            };
            placed = Some(rect);
            let mut win = rect;
            {
                let want = (FILTER_ROOM * s).round() as i32;
                let rp = want.min(rect.y - monitor.bounds.y);
                if rp >= want / 2 {
                    win = PhysicalRect::new(rect.x, rect.y - rp, rect.width, rect.height + rp as u32);
                    reserve = f64::from(rp) / s;
                    let (w, h) = (rect.width as i32, rect.height as i32);
                    platform::set_rect_region(&window, Some((0, rp, w, h)));
                    platform::set_backdrop_rect(&window, Some((0.0, rp as f32, w as f32, h as f32)), 0);
                }
            }
            if cb.panel_animation && platform::slides_windows(blur) {
                // 先摆在滑入的起点（看不见），显示出来之后再滑上去
                let start = platform::slide_start(win, &monitor);
                platform::set_bounds(&window, start.x, start.y, start.width, start.height)?;
                slide = Some((win, start));
            } else {
                platform::place_window(&window, win.x, win.y, win.width, win.height)?;
            }
        }
    }
    SHOW_GEN.fetch_add(1, Ordering::SeqCst);
    *SLID.lock() = slide;
    *SHOWN_AT.lock() = placed.or_else(|| {
        let p = window.outer_position().ok()?;
        let s = window.outer_size().ok()?;
        Some(PhysicalRect::new(p.x, p.y, s.width, s.height))
    });
    let _ = app.emit_to(
        LABEL,
        events::CLIPBOARD_PANEL_SHOW,
        PanelShow {
            style,
            reserve,
            opens_above,
            panel_height,
            max_columns,
            pad: yab_pad,
            target_kind,
        },
    );
    window.show()?;
    platform::take_focus(&window)?;
    // 面板开着的时候允许被截图（用户就是想截它）；藏起来时再排除 —— 不排除的隐藏窗口会被
    // WGC 画成一块带标题栏的白块
    platform::set_exclude_from_capture(&window, false);
    if let Some((rect, _)) = slide {
        platform::slide_window(&window, rect, SLIDE_IN_MS);
    }
    // 趁用户还在看面板，后台先把"你在做什么"读好，点 ✨ 时就不用等了
    super::smart::prefetch(app);
    Ok(())
}

/// 用户收起面板（点外面、Esc、再按一次热键）：平台自己滑窗口的话先滑下去再藏。
pub fn dismiss(app: &AppHandle) {
    let Some(window) = app.get_webview_window(LABEL) else {
        return;
    };
    let Some((_, start)) = SLID.lock().take() else {
        hide(app);
        return;
    };
    platform::slide_window(&window, start, SLIDE_OUT_MS);
    let gen = SHOW_GEN.load(Ordering::SeqCst);
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(u64::from(SLIDE_OUT_MS)));
        let ui = app.clone();
        let _ = app.run_on_main_thread(move || {
            // 滑到一半又被叫出来了：那一次已经重新摆好位置，不要藏
            if SHOW_GEN.load(Ordering::SeqCst) == gen {
                hide(&ui);
            }
        });
    });
}

pub fn hide(app: &AppHandle) {
    platform::stop_slide();
    super::peek::hide(app);
    super::ghost::end(app);
    *SLID.lock() = None;
    *SHOWN_AT.lock() = None;
    *YAB_ANCHOR.lock() = None;
    crate::web_watch::clear(LABEL);
    if let Some(window) = app.get_webview_window(LABEL) {
        platform::hide_window(&window);
        platform::set_exclude_from_capture(&window, true);
        let hide_gen = SHOW_GEN.fetch_add(1, Ordering::SeqCst) + 1;
        schedule_post_hide_release(app, hide_gen);
    }
}

#[derive(Clone, Copy, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct YabResizeResult {
    /// 旧卡片相对新窗口左边缘的水平偏移（逻辑像素；贴近屏幕右边缘展开时 > 0）
    pub old_offset_x: f64,
    pub old_width: f64,
    pub new_width: f64,
}

/// yabbistir 模式动态增减分类列时按整列宽度调整窗口（严格对齐 `PanelPlacement.resized`：
/// 左边尽量不动、绝不改变垂直位置，保证光标始终不被遮挡）。必须在 UI 线程调用。
/// `hold_backdrop = true` 时在扩大 HWND 前先将毛玻璃背板锁在旧卡片区域，避免动画前闪整块背景。
pub fn resize_yabbistir(app: &AppHandle, columns: u32, hold_backdrop: bool) -> AppResult<YabResizeResult> {
    let Some(window) = app.get_webview_window(LABEL) else {
        return Ok(YabResizeResult {
            old_offset_x: 0.0,
            old_width: YAB_COL_WIDTH,
            new_width: YAB_COL_WIDTH,
        });
    };
    let mut guard = YAB_ANCHOR.lock();
    let Some(anchor) = guard.as_mut() else {
        return Ok(YabResizeResult {
            old_offset_x: 0.0,
            old_width: YAB_COL_WIDTH,
            new_width: YAB_COL_WIDTH,
        });
    };
    let s = anchor.scale.max(0.5);
    let cols = columns.clamp(1, anchor.max_columns);
    let new_w_log = f64::from(cols) * YAB_COL_WIDTH;
    let old_sheet = anchor.panel_rect;
    let next_sheet = resize_yab_panel(old_sheet, new_w_log, anchor.work_area, s);
    let old_offset_x = (f64::from(old_sheet.x - next_sheet.x) / s).max(0.0);
    let result = YabResizeResult {
        old_offset_x,
        old_width: f64::from(old_sheet.width) / s,
        new_width: f64::from(next_sheet.width) / s,
    };
    let pad_px = (anchor.pad * s).round() as i32;
    if old_sheet == next_sheet {
        drop(guard);
        if !hold_backdrop {
            platform::set_backdrop_rect(&window, None, 0);
        }
        return Ok(result);
    }
    anchor.panel_rect = next_sheet;
    let win = PhysicalRect::new(
        next_sheet.x - pad_px,
        next_sheet.y - pad_px,
        (next_sheet.width as i32 + pad_px * 2).max(1) as u32,
        (next_sheet.height as i32 + pad_px * 2).max(1) as u32,
    );
    drop(guard);
    *SHOWN_AT.lock() = Some(next_sheet);
    let blur = state(app).settings.read().clipboard.panel_blur;
    if blur && hold_backdrop {
        let bx = (pad_px + (old_sheet.x - next_sheet.x)) as f32;
        let by = pad_px as f32;
        platform::set_backdrop_rect(
            &window,
            Some((bx, by, old_sheet.width as f32, old_sheet.height as f32)),
            0,
        );
    }
    platform::place_window(&window, win.x, win.y, win.width, win.height)?;
    if !hold_backdrop {
        platform::set_backdrop_rect(&window, None, 0);
    }
    Ok(result)
}

/// 1:1 复刻 yabbistir `PanelPlacement.place`（适配 Windows 向下增长坐标系）。
/// 规则：优先在光标下方留 8pt 打开；下方放不下则放上方；两边都放不下取更宽敞的一侧并收缩（不低于 260pt）。
pub fn place_yab_panel(
    panel_w: f64,
    panel_h: f64,
    caret: PhysicalRect,
    work_area: PhysicalRect,
    scale: f64,
) -> (PhysicalRect, bool, f64) {
    let s = scale.max(0.5);
    let gap = YAB_GAP * s;
    let margin = YAB_MARGIN * s;
    let leading = YAB_LEADING * s;
    let min_h = YAB_MIN_HEIGHT * s;
    let want_w = (panel_w * s).round();
    let want_h = (panel_h * s).round();

    let wa_top = f64::from(work_area.y);
    let wa_bottom = f64::from(work_area.bottom());
    let wa_left = f64::from(work_area.x);
    let wa_right = f64::from(work_area.right());

    let caret_top = f64::from(caret.y);
    let caret_bottom = f64::from(caret.bottom());
    let caret_left = f64::from(caret.x);

    let room_below = (wa_bottom - margin) - (caret_bottom + gap);
    let room_above = (caret_top - gap) - (wa_top + margin);

    let (height_px, opens_above) = if want_h <= room_below {
        (want_h, false)
    } else if want_h <= room_above {
        (want_h, true)
    } else if room_above > room_below {
        (room_above.max(min_h), true)
    } else {
        (room_below.max(min_h), false)
    };
    let max_h = (wa_bottom - wa_top - 2.0 * margin).max(1.0);
    let height_px = height_px.min(max_h);

    let raw_y = if opens_above {
        caret_top - gap - height_px
    } else {
        caret_bottom + gap
    };
    let min_y = wa_top + margin;
    let max_y = (wa_bottom - margin - height_px).max(min_y);
    let y = raw_y.clamp(min_y, max_y);

    let width_px = want_w.min((wa_right - wa_left - 2.0 * margin).max(1.0));
    let min_x = wa_left + margin;
    let max_x = (wa_right - margin - width_px).max(min_x);
    let x = (caret_left - leading).clamp(min_x, max_x);

    (
        PhysicalRect::new(
            x.round() as i32,
            y.round() as i32,
            width_px.round().max(1.0) as u32,
            height_px.round().max(1.0) as u32,
        ),
        opens_above,
        (height_px / s).round(),
    )
}

/// 1:1 复刻 yabbistir `PanelPlacement.resized`：保持左边缘与纵坐标不变，仅在超出屏幕右边时向左回缩。
pub fn resize_yab_panel(
    current: PhysicalRect,
    new_width_log: f64,
    work_area: PhysicalRect,
    scale: f64,
) -> PhysicalRect {
    let s = scale.max(0.5);
    let margin = YAB_MARGIN * s;
    let wa_left = f64::from(work_area.x);
    let wa_right = f64::from(work_area.right());
    let max_avail = (wa_right - wa_left - 2.0 * margin).max(1.0);
    let w = (new_width_log * s).round().min(max_avail);
    let min_x = wa_left + margin;
    let max_x = (wa_right - margin - w).max(min_x);
    let x = f64::from(current.x).clamp(min_x, max_x);
    PhysicalRect::new(x.round() as i32, current.y, w.round().max(1.0) as u32, current.height)
}

/// 粘贴到面板打开前的那个窗口。
pub fn paste(app: &AppHandle, id: i64, plain: bool) -> AppResult<()> {
    let payload = super::payload_of(app, id, plain)?;
    super::write_own(app, &payload, Some(id))?;
    let target = *PREVIOUS.lock();
    let ui_app = app.clone();
    app.run_on_main_thread(move || hide(&ui_app))?;
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(30));
        if let Some(target) = target {
            if let Err(err) = platform::focus_window(target) {
                tracing::debug!("还原焦点失败：{err}");
            }
        }
        // 等焦点切换完成，否则 Ctrl+V 会发给还没激活的窗口
        std::thread::sleep(Duration::from_millis(70));
        if let Err(err) = platform::send_paste() {
            tracing::warn!("模拟粘贴失败：{err}");
        }
    });
    Ok(())
}

/// 把卡片拖出面板、在别的地方松手：粘贴到松手的那个位置。先收起面板，在松手的地方点一下
/// （那个窗口拿到焦点、光标落到那儿），再粘贴。`ids` 可以是多选的几张
pub fn drop_paste(app: &AppHandle, ids: &[i64]) -> AppResult<()> {
    tracing::debug!(count = ids.len(), "拖放粘贴：开始");
    let at = super::ghost::take_release_point().or_else(platform::cursor_position);
    let touch = (ids.len() == 1).then(|| ids[0]);
    let mut runs = super::paste_runs(app, ids)?;
    if runs.len() <= 1 {
        let payload = runs.pop().ok_or_else(|| crate::error::AppError::msg("没有选中的记录"))?;
        return paste_at(app, &payload, touch, at);
    }
    // 文字和图片混着：在松手的地方点一下，然后一段一段写进剪贴板、粘贴
    let ui_app = app.clone();
    app.run_on_main_thread(move || hide(&ui_app))?;
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(60));
        click_drop_point(at);
        let count = runs.len();
        for (i, payload) in runs.iter().enumerate() {
            if let Err(err) = super::write_own(&app, payload, None) {
                tracing::warn!("多选粘贴：写剪贴板失败：{err}");
                break;
            }
            // 剪贴板换了内容，目标程序要一点时间才认得到
            std::thread::sleep(Duration::from_millis(40));
            if let Err(err) = platform::send_paste() {
                tracing::warn!("模拟粘贴失败：{err}");
                break;
            }
            // 等它读完这一段再换下一段，不然它读到的是下一段（图片读得慢）
            if i + 1 < count {
                std::thread::sleep(Duration::from_millis(350));
            }
        }
        tracing::info!(runs = count, "多选粘贴：文字和图片分段粘完");
    });
    Ok(())
}

/// 在松手的地方点一下，让那里的输入框拿到焦点。鼠标下面的程序不在前台时先把它叫到前台再点：
/// 面板打开时焦点在我们这儿，对方不在前台，Electron / Chromium 系程序（Claude、VS Code、浏览器）
/// 不在前台时的第一下点击只用来激活窗口、不传给网页 —— 焦点还留在它原来的输入框（比如分屏里的另一栏），
/// 粘贴就进了那里
fn click_drop_point(at: Option<(i32, i32)>) {
    let app_of = |w| platform::app_info_of(w).map(|a| (a.name, a.exe_path));
    let cursor = at.or_else(platform::cursor_position);
    let target = cursor
        .and_then(|(x, y)| platform::window_at(x, y))
        .filter(|w| !platform::is_own_window(*w));
    let front = platform::foreground_window().and_then(app_of).map(|a| a.0);
    tracing::debug!(
        ?cursor,
        target = ?target.and_then(app_of).map(|a| a.0),
        ?front,
        own_active = platform::own_app_active(),
        focus = ?target.and_then(platform::focused_element),
        "拖放粘贴：松手时"
    );
    if let Some(target) = target {
        let want = app_of(target);
        let ready = || !platform::own_app_active() && platform::foreground_window().and_then(app_of) == want;
        if !ready() {
            platform::activate_app(target);
            // 等它真的到前台、我们交出键盘（快慢不定，固定等一下有时候还没切过去，点击、粘贴就被吞掉）
            let started = std::time::Instant::now();
            while !ready() && started.elapsed() < Duration::from_millis(800) {
                std::thread::sleep(Duration::from_millis(20));
            }
            tracing::debug!(
                waited_ms = started.elapsed().as_millis() as u64,
                ready = ready(),
                "拖放粘贴：叫目标程序到前台"
            );
            // 到了之后再等一拍，让它的窗口变成接收键盘的那个
            std::thread::sleep(Duration::from_millis(80));
        }
    }
    let clicked = match cursor {
        Some((x, y)) => platform::click_at(x, y),
        None => platform::click_here(),
    };
    if let Err(err) = clicked {
        tracing::warn!("拖放粘贴：点一下失败：{err}");
    }
    // 等光标落到点的那个输入框（网页里换焦点要走一趟渲染进程）
    std::thread::sleep(Duration::from_millis(200));
    if platform::own_app_active() {
        tracing::warn!("拖放粘贴：要粘贴时键盘还在我们这儿，再把目标程序叫到前台");
        if let Some(target) = target {
            platform::activate_app(target);
            std::thread::sleep(Duration::from_millis(150));
        }
    }
    tracing::debug!(
        cursor = ?platform::cursor_position(),
        own_active = platform::own_app_active(),
        focus = ?target.and_then(platform::focused_element),
        "拖放粘贴：点完、要粘贴时"
    );
}

/// 把 `payload` 粘贴到鼠标现在的位置：收起面板，在那儿点一下，再粘贴（主窗口截图库、识字记录拖出去也走这里）
pub fn paste_at_cursor(app: &AppHandle, payload: &platform::ClipboardPayload, touch: Option<i64>) -> AppResult<()> {
    let at = super::ghost::take_release_point().or_else(platform::cursor_position);
    paste_at(app, payload, touch, at)
}

/// 粘贴到屏幕物理坐标 `at`（松手的地方）
fn paste_at(
    app: &AppHandle,
    payload: &platform::ClipboardPayload,
    touch: Option<i64>,
    at: Option<(i32, i32)>,
) -> AppResult<()> {
    super::write_own(app, payload, touch)?;
    let ui_app = app.clone();
    app.run_on_main_thread(move || hide(&ui_app))?;
    std::thread::spawn(move || {
        // 等面板藏好，点下去才落在后面的窗口上
        std::thread::sleep(Duration::from_millis(60));
        click_drop_point(at);
        if let Err(err) = platform::send_paste() {
            tracing::warn!("模拟粘贴失败：{err}");
        }
        tracing::debug!("拖放粘贴：已发出粘贴");
    });
    Ok(())
}

/// 多选复制：几条合成一份写进剪贴板（见 `payload_of_many`）
pub fn copy_many(app: &AppHandle, ids: &[i64]) -> AppResult<()> {
    let payload = super::payload_of_many(app, ids, false)?;
    let touch = (ids.len() == 1).then(|| ids[0]);
    super::write_own(app, &payload, touch)
}

/// 只复制，不粘贴（Shift+Enter / 右键菜单"复制"）。
pub fn copy(app: &AppHandle, id: i64, plain: bool) -> AppResult<()> {
    let payload = super::payload_of(app, id, plain)?;
    super::write_own(app, &payload, Some(id))
}

/// 把任意变换结果 / 生成器文本直接粘贴回打开面板前的前台窗口（yabbistir 转换与 UUID/Base64/色值转换用）。
pub fn paste_text(app: &AppHandle, text: String, touch: Option<i64>) -> AppResult<()> {
    let payload = platform::ClipboardPayload::Text {
        text,
        html: None,
        rtf: None,
    };
    super::write_own(app, &payload, touch)?;
    let target = *PREVIOUS.lock();
    let ui_app = app.clone();
    app.run_on_main_thread(move || hide(&ui_app))?;
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(30));
        if let Some(target) = target {
            if let Err(err) = platform::focus_window(target) {
                tracing::debug!("还原焦点失败：{err}");
            }
        }
        std::thread::sleep(Duration::from_millis(70));
        if let Err(err) = platform::send_paste() {
            tracing::warn!("模拟粘贴失败：{err}");
        }
    });
    Ok(())
}

/// 只复制变换结果 / 生成器文本到剪贴板，不触发自动粘贴。
pub fn copy_text(app: &AppHandle, text: String, touch: Option<i64>) -> AppResult<()> {
    let payload = platform::ClipboardPayload::Text {
        text,
        html: None,
        rtf: None,
    };
    super::write_own(app, &payload, touch)
}

fn trigger_paste_to_previous(app: &AppHandle) -> AppResult<()> {
    let target = *PREVIOUS.lock();
    let ui_app = app.clone();
    app.run_on_main_thread(move || hide(&ui_app))?;
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(30));
        if let Some(target) = target {
            if let Err(err) = platform::focus_window(target) {
                tracing::debug!("还原焦点失败：{err}");
            }
        }
        std::thread::sleep(Duration::from_millis(70));
        if let Err(err) = platform::send_paste() {
            tracing::warn!("模拟粘贴失败：{err}");
        }
    });
    Ok(())
}

/// 导出文件落盘到应用数据目录（严格跟随配置的数据目录，不写系统盘临时目录）。
fn yab_export_dir(app: &AppHandle) -> AppResult<std::path::PathBuf> {
    let dir = state(app).paths.abs("yab-exports");
    std::fs::create_dir_all(&dir)?;
    prune_export_dir(&dir, 40);
    Ok(dir)
}

fn prune_export_dir(dir: &std::path::Path, max_keep: usize) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<(std::time::SystemTime, std::path::PathBuf)> = rd
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let meta = e.metadata().ok()?;
            if !meta.is_file() {
                return None;
            }
            let mtime = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
            Some((mtime, e.path()))
        })
        .collect();
    if entries.len() <= max_keep {
        return;
    }
    entries.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, path) in entries.into_iter().skip(max_keep) {
        let _ = std::fs::remove_file(path);
    }
}

fn sanitize_filename_stem(raw: &str, fallback: &str) -> String {
    let first_line = raw
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("");
    let mut out = String::new();
    let mut prev_space = false;
    for ch in first_line.chars() {
        if out.chars().count() >= 28 {
            break;
        }
        if ch.is_control()
            || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
        {
            if !prev_space && !out.is_empty() {
                out.push('-');
                prev_space = true;
            }
            continue;
        }
        if ch.is_whitespace() {
            if !prev_space && !out.is_empty() {
                out.push(' ');
                prev_space = true;
            }
            continue;
        }
        out.push(ch);
        prev_space = false;
    }
    let cleaned = out.trim_matches(|c: char| c == ' ' || c == '.' || c == '-');
    if cleaned.is_empty() {
        fallback.to_string()
    } else {
        cleaned.to_string()
    }
}

fn detect_text_ext(text: &str) -> &'static str {
    let trimmed = text.trim();
    if (trimmed.starts_with('{') && trimmed.ends_with('}'))
        || (trimmed.starts_with('[') && trimmed.ends_with(']'))
    {
        if serde_json::from_str::<serde_json::Value>(trimmed).is_ok() {
            return "json";
        }
    }
    let lower_head: String = trimmed.chars().take(16).collect::<String>().to_ascii_lowercase();
    if lower_head.starts_with("<svg") {
        return "svg";
    }
    if lower_head.starts_with("<!doctype html") || lower_head.starts_with("<html") {
        return "html";
    }
    "txt"
}

/// 将任意剪贴板条目落盘为干净文件并通过 CF_HDROP 写入剪贴板（资源管理器直接粘贴成文件）。
pub fn paste_as_file(app: &AppHandle, id: i64, copy_only: bool) -> AppResult<String> {
    let st = state(app);
    let detail = st.db.with(|c| super::repo::get_detail(c, id))?;
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S").to_string();

    let (files, display_name): (Vec<std::path::PathBuf>, String) = match detail.item.kind.as_str() {
        "files" => {
            let existing: Vec<std::path::PathBuf> = detail
                .item
                .files
                .iter()
                .map(std::path::PathBuf::from)
                .filter(|p| p.exists())
                .collect();
            if existing.is_empty() {
                return Err(crate::error::AppError::msg("原文件已不存在"));
            }
            let first = existing[0]
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("file")
                .to_string();
            (existing, first)
        }
        "image" => {
            let rel = detail
                .item
                .file_path
                .as_deref()
                .ok_or_else(|| crate::error::AppError::msg("图片文件不存在"))?;
            let src = st.paths.abs(rel);
            let ext = src
                .extension()
                .and_then(|e| e.to_str())
                .filter(|e| !e.is_empty())
                .unwrap_or("png")
                .to_ascii_lowercase();
            let dir = yab_export_dir(app)?;
            let name = format!("image-{stamp}.{ext}");
            let dest = dir.join(&name);
            std::fs::copy(&src, &dest)?;
            (vec![dest], name)
        }
        "link" => {
            let url = detail.content_text.unwrap_or_default().trim().to_string();
            let stem_src = url
                .strip_prefix("https://")
                .or_else(|| url.strip_prefix("http://"))
                .unwrap_or(&url);
            let stem = sanitize_filename_stem(stem_src, "link");
            let dir = yab_export_dir(app)?;
            let name = format!("{stem}-{stamp}.url");
            let dest = dir.join(&name);
            std::fs::write(&dest, format!("[InternetShortcut]\r\nURL={url}\r\n"))?;
            (vec![dest], name)
        }
        _ => {
            let text = detail.content_text.unwrap_or_default();
            let ext = detect_text_ext(&text);
            let stem = sanitize_filename_stem(&text, "clip");
            let dir = yab_export_dir(app)?;
            let name = format!("{stem}-{stamp}.{ext}");
            let dest = dir.join(&name);
            std::fs::write(&dest, text.as_bytes())?;
            (vec![dest], name)
        }
    };

    let payload = platform::ClipboardPayload::Files(files);
    super::write_own(app, &payload, Some(id))?;
    if !copy_only {
        trigger_paste_to_previous(app)?;
    }
    Ok(display_name)
}

/// 原生图片格式转换 / 缩放：`format` 支持 `"jpeg"` | `"png"` | `"half"`。
/// 当 `as_file = true`（目标应用是资源管理器）时写入导出文件并走 `Files` 剪贴板格式。
pub fn convert_image(
    app: &AppHandle,
    id: i64,
    format: &str,
    copy_only: bool,
    as_file: bool,
) -> AppResult<(u32, u32)> {
    let st = state(app);
    let detail = st.db.with(|c| super::repo::get_detail(c, id))?;
    if detail.item.kind != "image" {
        return Err(crate::error::AppError::msg("仅支持图片条目"));
    }
    let rel = detail
        .item
        .file_path
        .as_deref()
        .ok_or_else(|| crate::error::AppError::msg("图片文件不存在"))?;
    let src = st.paths.abs(rel);
    let rgba = crate::imaging::load(&src)?;
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S").to_string();

    let (payload, out_dims): (platform::ClipboardPayload, (u32, u32)) = match format {
        "jpeg" => {
            let mut flat = rgba.clone();
            for px in flat.pixels_mut() {
                let a = u16::from(px[3]);
                if a < 255 {
                    let inv = 255 - a;
                    px[0] = ((u16::from(px[0]) * a + 255 * inv) / 255) as u8;
                    px[1] = ((u16::from(px[1]) * a + 255 * inv) / 255) as u8;
                    px[2] = ((u16::from(px[2]) * a + 255 * inv) / 255) as u8;
                    px[3] = 255;
                }
            }
            let dims = flat.dimensions();
            let jpg = crate::imaging::encode_jpeg(&flat, 90)?;
            let dir = yab_export_dir(app)?;
            let dest = dir.join(format!("image-{stamp}.jpg"));
            std::fs::write(&dest, &jpg)?;
            let payload = if as_file {
                platform::ClipboardPayload::Files(vec![dest])
            } else {
                platform::ClipboardPayload::Image {
                    image: flat,
                    png: None,
                }
            };
            (payload, dims)
        }
        "png" => {
            let dims = rgba.dimensions();
            let png = crate::imaging::encode_png(&rgba)?;
            let payload = if as_file {
                let dir = yab_export_dir(app)?;
                let dest = dir.join(format!("image-{stamp}.png"));
                std::fs::write(&dest, &png)?;
                platform::ClipboardPayload::Files(vec![dest])
            } else {
                platform::ClipboardPayload::Image {
                    image: rgba,
                    png: Some(png),
                }
            };
            (payload, dims)
        }
        "half" => {
            let nw = (rgba.width() / 2).max(1);
            let nh = (rgba.height() / 2).max(1);
            let resized =
                image::imageops::resize(&rgba, nw, nh, image::imageops::FilterType::Lanczos3);
            let dims = resized.dimensions();
            let png = crate::imaging::encode_png(&resized)?;
            let payload = if as_file {
                let dir = yab_export_dir(app)?;
                let dest = dir.join(format!("image-{stamp}-50pct.png"));
                std::fs::write(&dest, &png)?;
                platform::ClipboardPayload::Files(vec![dest])
            } else {
                platform::ClipboardPayload::Image {
                    image: resized,
                    png: Some(png),
                }
            };
            (payload, dims)
        }
        other => {
            return Err(crate::error::AppError::msg(format!(
                "不支持的图片转换格式：{other}"
            )));
        }
    };

    super::write_own(app, &payload, Some(id))?;
    if !copy_only {
        trigger_paste_to_previous(app)?;
    }
    Ok(out_dims)
}

/// 拖卡片结束（系统原生拖拽，macOS）：`accepted` 有程序收下了，`inside` 松手时还在面板里
#[cfg(target_os = "macos")]
#[derive(Clone, serde::Serialize)]
pub struct NativeDragEnd {
    pub accepted: bool,
    pub inside: bool,
    /// 松手的位置（面板页面里的 CSS 像素）：松在分组标签上由页面自己归组
    pub x: f64,
    pub y: f64,
}

/// 用系统原生拖拽把卡片拖出面板（macOS，参照 Paste）：拖动图像由系统画、跟手；松手由目标程序自己收
/// （文字插在松手处、图片 / 文件按它的方式收），不碰剪贴板、不模拟按键。
/// 鼠标出了面板发 `CLIP_GHOST_LEFT`（面板让开）；结束发 `CLIP_NATIVE_DRAG_END`，被面板外的程序收下时
/// 先收起面板、单条的冒到最前
#[cfg(target_os = "macos")]
pub fn native_drag(
    app: &AppHandle,
    window: &tauri::WebviewWindow,
    ids: Vec<i64>,
    cards: Vec<Option<[f64; 4]>>,
    grabbed: usize,
    grab: (f64, f64),
) -> AppResult<()> {
    use platform::native_drag::{DragCard, DragEntry, DragEvents};
    use std::sync::atomic::AtomicBool;
    use std::sync::Arc;

    let st = super::state(app);
    let details = st
        .db
        .with(|c| ids.iter().map(|id| super::repo::get_detail(c, *id)).collect::<AppResult<Vec<_>>>())?;
    let mut drag_cards = Vec::new();
    let mut images = 0;
    for (n, d) in details.into_iter().enumerate() {
        let mut entries = Vec::new();
        match d.item.kind.as_str() {
            "image" => {
                if let Some(rel) = d.item.file_path.as_deref() {
                    let src = st.paths.abs(rel);
                    let file = drag_copy(&src, images).unwrap_or_else(|| src.clone());
                    images += 1;
                    let png = src
                        .extension()
                        .is_some_and(|e| e.eq_ignore_ascii_case("png"))
                        .then(|| std::fs::read(&src).ok())
                        .flatten();
                    entries.push(DragEntry::Image { file, png });
                }
            }
            "files" => entries.extend(d.item.files.iter().map(|f| DragEntry::File(f.into()))),
            kind => {
                let text = d.content_text.unwrap_or_default();
                let url = (kind == "link").then(|| text.trim().to_string());
                entries.push(DragEntry::Text {
                    text,
                    html: d.content_html,
                    rtf: d.content_rtf,
                    url,
                });
            }
        }
        let rect = cards.get(n).copied().flatten().map(|r| (r[0], r[1], r[2], r[3]));
        drag_cards.push(DragCard { entries, rect });
    }

    let label = window.label().to_string();
    let left = Arc::new(AtomicBool::new(false));
    let (moved_app, moved_label, moved_left) = (app.clone(), label.clone(), left.clone());
    let ended_app = app.clone();
    let touch = (ids.len() == 1).then(|| ids[0]);
    let (began_app, began_label) = (app.clone(), label.clone());
    let events = DragEvents {
        began: Box::new(move || {
            let _ = began_app.emit_to(began_label.as_str(), events::CLIP_NATIVE_DRAG_BEGIN, ());
        }),
        moved: Box::new(move |inside| {
            if !inside && !moved_left.swap(true, Ordering::SeqCst) {
                let _ = moved_app.emit_to(moved_label.as_str(), events::CLIP_GHOST_LEFT, ());
            }
        }),
        ended: Box::new(move |accepted, inside, (x, y)| {
            tracing::debug!(accepted, inside, "原生拖拽结束");
            if accepted && !inside {
                if let Some(id) = touch {
                    if super::state(&ended_app).db.with(|c| super::repo::touch(c, id)).is_ok() {
                        let _ = ended_app.emit(events::CLIPBOARD_CHANGED, super::ClipChanged { id, is_new: false });
                    }
                }
                hide(&ended_app);
            }
            let _ = ended_app.emit_to(label.as_str(), events::CLIP_NATIVE_DRAG_END, NativeDragEnd { accepted, inside, x, y });
        }),
    };
    platform::native_drag::start(window, drag_cards, grabbed, grab, events)
}

/// 拖出去的图片给一份好认的文件名（拖进访达 / 聊天程序时看到的名字），放在临时目录里
#[cfg(target_os = "macos")]
fn drag_copy(src: &std::path::Path, index: usize) -> Option<std::path::PathBuf> {
    let dir = std::env::temp_dir().join("DATO OCR 拖出");
    std::fs::create_dir_all(&dir).ok()?;
    let ext = src.extension().and_then(|e| e.to_str()).unwrap_or("png");
    let stamp = chrono::Local::now().format("%Y-%m-%d %H.%M.%S");
    let name = if index == 0 { format!("图片 {stamp}.{ext}") } else { format!("图片 {stamp} ({}).{ext}", index + 1) };
    let dest = dir.join(name);
    std::fs::copy(src, &dest).ok()?;
    Some(dest)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn yab_panel_opens_below_caret_when_room_fits() {
        let wa = PhysicalRect::new(0, 0, 1920, 1040);
        let caret = PhysicalRect::new(400, 200, 2, 20);
        let (rect, above, log_h) = place_yab_panel(YAB_COL_WIDTH, YAB_PANEL_HEIGHT, caret, wa, 1.0);
        assert!(!above);
        assert_eq!(rect.x, 400 - 24);
        assert_eq!(rect.y, 220 + 8);
        assert_eq!(rect.width, 360);
        assert_eq!(rect.height, 476);
        assert_eq!(log_h, 476.0);
    }

    #[test]
    fn yab_panel_flips_above_caret_near_bottom() {
        let wa = PhysicalRect::new(0, 0, 1920, 1040);
        let caret = PhysicalRect::new(500, 800, 2, 20);
        let (rect, above, _) = place_yab_panel(YAB_COL_WIDTH, YAB_PANEL_HEIGHT, caret, wa, 1.0);
        assert!(above);
        assert_eq!(rect.bottom(), 800 - 8);
        assert_eq!(rect.height, 476);
    }

    #[test]
    fn yab_panel_resize_keeps_y_and_clamps_right_edge() {
        let wa = PhysicalRect::new(0, 0, 1440, 900);
        let cur = PhysicalRect::new(1000, 200, 360, 476);
        let resized = resize_yab_panel(cur, 720.0, wa, 1.0);
        assert_eq!(resized.y, 200);
        assert_eq!(resized.height, 476);
        assert_eq!(resized.width, 720);
        assert_eq!(resized.right(), 1440 - 12);
    }

    #[test]
    fn target_app_classification_covers_explorer_and_editors() {
        let mk = |name: &str, exe: &str| platform::AppInfo {
            name: name.into(),
            exe_path: Some(std::path::PathBuf::from(exe)),
        };
        assert_eq!(
            classify_target_app(Some(&mk("File Explorer", r"C:\Windows\explorer.exe"))),
            "explorer"
        );
        assert_eq!(
            classify_target_app(Some(&mk("Windows Terminal", r"C:\Apps\WindowsTerminal.exe"))),
            "terminal"
        );
        assert_eq!(
            classify_target_app(Some(&mk("Chrome", r"C:\Apps\chrome.exe"))),
            "browser"
        );
        assert_eq!(
            classify_target_app(Some(&mk("VS Code", r"C:\Apps\Code.exe"))),
            "editor"
        );
        assert_eq!(classify_target_app(None), "other");
    }

    #[test]
    fn filename_stem_and_ext_detection_are_safe() {
        assert_eq!(sanitize_filename_stem("hello: world? /foo*", "clip"), "hello-world-foo");
        assert_eq!(sanitize_filename_stem("   \n  ", "clip"), "clip");
        assert_eq!(detect_text_ext(r#"{"a": 1}"#), "json");
        assert_eq!(detect_text_ext("<html><body>hi</body></html>"), "html");
        assert_eq!(detect_text_ext("plain text"), "txt");
    }
}
