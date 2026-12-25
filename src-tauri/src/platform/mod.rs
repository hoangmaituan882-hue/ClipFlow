//! 跨平台抽象层（规格 07）。
//!
//! **铁律**：`platform/` 之外禁止出现 `#[cfg(windows)]` / `use windows::`，
//! 签名里禁止出现 HWND 之类的平台类型（一律包成 u64）。
//!
//! 规格草案里是 8 个 trait；这里落地成一组模块级函数，由编译期选择 `sys` 实现。
//! 效果相同 —— macOS 移植时只需在 `macos/` 里补齐同名函数，上层零改动 ——
//! 但省掉了 trait object 和一堆只有一个实现的样板。
//!
//! | 能力 | Windows | macOS |
//! |---|---|---|
//! | 抓屏 | xcap + WGC | CGWindowListCreateImage，需「屏幕录制」权限 |
//! | 窗口枚举 | EnumWindows + DWM 扩展边框 | CGWindowListCopyWindowInfo |
//! | 冻结底图层 | 分层窗口 + UpdateLayeredWindow | NSWindow + CALayer |
//! | 浮层窗口 | 置顶窗口 | 不激活应用的 NSPanel |
//! | 剪贴板 | AddClipboardFormatListener | NSPasteboard changeCount 轮询 |
//! | 输入模拟 | SendInput | CGEvent，需「辅助功能」权限 |
//! | 全局钩子 | WH_MOUSE_LL / WH_KEYBOARD_LL | NSEvent 监听 + CGEventTap |
//! | 密钥 | DPAPI | 钥匙串里的主密钥 + AES-GCM |
//! | 系统 OCR | Windows.Media.Ocr | Vision.framework |

mod generic;
pub mod hud_types;
pub mod types;

pub use types::*;

#[cfg(windows)]
mod windows;
#[cfg(windows)]
use self::windows as sys;

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
use self::macos as sys;

use std::path::Path;
use std::sync::mpsc::Sender;

use image::RgbaImage;
use tauri::utils::config::WindowEffectsConfig;
use tauri::{AppHandle, Manager, Runtime, WebviewWindow, WebviewWindowBuilder};

use crate::error::AppResult;

/// 进程启动最早期调用：声明 Per-Monitor V2 DPI 感知等。
pub fn init_process() {
    sys::init_process()
}

/// 静默启动（不显示主窗口）完成后调用：别让一个没有窗口的应用占着前台。
pub fn after_silent_start() {
    sys::after_silent_start()
}

/// 用户点了程序坞图标要求重新打开应用（只有 macOS 有这个事件）。
pub fn is_reopen_event(event: &tauri::RunEvent) -> bool {
    sys::is_reopen_event(event)
}

/// 这个平台的默认热键。
pub fn default_hotkeys() -> &'static DefaultHotkeys {
    &sys::DEFAULT_HOTKEYS
}

/// 托盘菜单项的文字：功能名后面带上快捷键，按平台的习惯写。
pub fn menu_label(text: &str, accelerator: &str) -> String {
    sys::menu_label(text, accelerator)
}

/// 左键点托盘图标是不是直接弹菜单（macOS 的习惯）。false = 左键打开主窗口、右键弹菜单。
pub fn tray_menu_on_left_click() -> bool {
    sys::TRAY_MENU_ON_LEFT_CLICK
}

/// 托盘图标是不是单色的"模板图"，由系统按菜单栏深浅自动上色（macOS）。
pub fn tray_icon_is_template() -> bool {
    sys::TRAY_ICON_IS_TEMPLATE
}

/// 要用户手动授予的系统权限的当前状态（macOS 的屏幕录制、辅助功能）。
pub fn permissions() -> Permissions {
    sys::permissions()
}

/// 弹出系统的授权引导 / 打开对应的系统设置页。
pub fn request_permission(which: Permission) {
    sys::request_permission(which)
}

// ───────────────────────── 手机短信 ─────────────────────────

/// 能不能读到手机转发来的短信（macOS 的「信息」）。
pub fn sms_supported() -> bool {
    sys::sms_supported()
}

/// 开一个后台线程盯着新短信，收到的发进 `tx`。`enabled()` 返回 false 时不读，
/// 再次打开后只管打开之后收到的。只调一次。
pub fn start_sms_watcher(tx: Sender<SmsMessage>, enabled: Box<dyn Fn() -> bool + Send>) {
    sys::start_sms_watcher(tx, enabled)
}

// ───────────────────────── 抓屏 ─────────────────────────

pub fn list_monitors() -> AppResult<Vec<MonitorInfo>> {
    sys::capture::list_monitors()
}

/// 抓取全部显示器。顺序：主屏在前，其余按 x、y 排。
pub fn capture_all() -> AppResult<Vec<(MonitorInfo, RgbaImage)>> {
    sys::capture::capture_all()
}

pub fn capture_monitor(id: MonitorId) -> AppResult<RgbaImage> {
    sys::capture::capture_monitor(id)
}

/// 连续录一块屏里的一个区域（GIF 用）。`start(显示器, 区域)`：区域是这块屏内的物理像素；
/// `next` 取这个区域的新画面（不透明 RGBA），没有新画面时等到超时返回 None；drop 时停止。
pub use sys::capture::ScreenRecorder;
/// 录视频（MP4）的写入器：`create` → `start`（第 0 毫秒）→ 每帧 `push` → `finish`。只在一个线程上用
pub use sys::VideoWriter;
/// 朗读一段文字（`lang` 是翻译用的语言代码，`auto` 按文字猜）。平台没做时返回错误 "unsupported"
pub fn speak(text: &str, lang: &str, options: &SpeakOptions) -> AppResult<()> {
    sys::speak(text, lang, options)
}

pub fn stop_speaking() {
    sys::stop_speaking()
}

pub fn is_speaking() -> bool {
    sys::is_speaking()
}

/// 系统里装好的朗读声音；平台没做时为空
pub fn voices() -> Vec<Voice> {
    sys::voices()
}

/// 截图框选界面元素：`window` 里屏幕物理坐标 `(x, y)` 下面的元素，由里到外（最后是窗口本身）。
/// 没权限、平台没做时返回空
pub fn elements_at(window: WindowHandle, x: i32, y: i32) -> AppResult<Vec<UiElement>> {
    sys::elements_at(window, x, y)
}

/// `(x, y)` 附近的界面元素（链上往上几层的子元素），给遮罩先存着，鼠标挪到旁边时不用等
pub fn elements_near(window: WindowHandle, x: i32, y: i32) -> AppResult<Vec<UiElement>> {
    sys::elements_near(window, x, y)
}

/// 这个点（物理像素）下面是不是能打字的地方。只有 Windows 问得到，别的平台 None
pub fn editable_at(x: i32, y: i32) -> Option<bool> {
    #[cfg(windows)]
    {
        sys::elements::editable_at(x, y)
    }
    #[cfg(target_os = "macos")]
    {
        sys::editable_at(x, y)
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = (x, y);
        None
    }
}

/// 当前正在打字的文本插入符号（光标）在屏幕上的矩形（物理像素）。拿不到返回 None
pub fn caret_rect() -> Option<PhysicalRect> {
    #[cfg(windows)]
    {
        sys::elements::caret_rect()
    }
    #[cfg(not(windows))]
    {
        None
    }
}

/// 现在选中的字在屏幕上的位置（划词按钮"跟着文段"用）。macOS 的划词监听自己就带着它，这里只有 Windows 要问
pub fn selection_text_bounds(x: i32, y: i32) -> Option<TextBounds> {
    #[cfg(windows)]
    {
        sys::elements::selection_bounds(x, y)
    }
    #[cfg(not(windows))]
    {
        let _ = (x, y);
        None
    }
}

/// 摄像头画面（录视频时叠在角落）：`start(边长)` 之后 `latest` 随时取最新一帧（正方形、已镜像）
pub use sys::Camera;

/// 剪辑录好的视频：取一段、变速，按 `encoding` 重新编码；`mix` 时几条音轨混成一条，否则各自保留
pub fn export_video(
    src: &std::path::Path,
    dst: &std::path::Path,
    edit: VideoEdit,
    encoding: VideoEncoding,
    mix: bool,
) -> AppResult<()> {
    sys::export_video(src, dst, edit, encoding, mix)
}

/// 麦克风 / 摄像头的授权状态
pub fn media_access(kind: MediaKind) -> MediaAccess {
    sys::media_access(kind)
}

/// 还没问过就弹系统授权框，等用户点完；返回结果
pub fn request_media_access(kind: MediaKind) -> MediaAccess {
    sys::request_media_access(kind)
}

/// 屏幕上这一块（屏幕物理像素）现在的画面。拿不到（没权限、平台没做）返回 None。
/// 划词按钮是一颗玻璃珠：按底下画面的明暗用浅色或深色玻璃，并把这块画面放进珠子里做出透镜 / 磨砂的效果。
/// `below`：只要这个窗口底下的画面（它自己不算）—— 按钮还显示着就要换位置时，别把旧的那颗抓进去。
pub fn screen_patch(rect: PhysicalRect, below: Option<WindowHandle>) -> Option<RgbaImage> {
    sys::capture::patch(rect, below)
}

/// 预先支付首次抓屏的设备初始化开销（冷 137ms vs 热 49ms），结果丢弃。
pub fn warm_up_capture() {
    sys::capture::warm_up()
}

/// 显示器配置变化 / 睡眠与唤醒 / 锁屏与解锁 / 系统主题变化时回调（回调必须立刻返回）。
pub fn watch_system_events(handler: fn(SystemEvent)) {
    sys::system_events::install(handler)
}

// ───────────────────────── 窗口 ─────────────────────────

/// 按 Z 序从上到下枚举可见顶层窗口（已过滤最小化、隐藏、工具窗、本进程窗口）。
pub fn enumerate_windows() -> AppResult<Vec<WindowInfo>> {
    sys::window_enum::enumerate_top_level()
}

pub const SUPPORTS_ISLAND_TOOLBAR: bool = cfg!(windows);

pub fn toolbar_windows() -> AppResult<Vec<WindowInfo>> {
    #[cfg(windows)]
    return sys::window_enum::enumerate_apps();
    #[cfg(not(windows))]
    Ok(Vec::new())
}

pub fn open_windows_menu(search: bool) -> AppResult<()> {
    #[cfg(windows)]
    return sys::input::open_windows_menu(search);
    #[cfg(not(windows))]
    {
        let _ = search;
        Err(crate::error::AppError::msg("仅支持 Windows"))
    }
}

/// 指定窗口内的可见子控件矩形（截图时的区域细分检测）。
pub fn enumerate_children(window: WindowHandle) -> AppResult<Vec<PhysicalRect>> {
    sys::window_enum::enumerate_children(window)
}

pub fn foreground_window() -> Option<WindowHandle> {
    sys::window_enum::foreground_window()
}

/// 按需挂载的前台窗口切换监听（支持多订阅者共享，drop 即卸载）。
pub use sys::foreground_watch::{
    watch_foreground_and_title, watch_foreground_changes, ForegroundWatchGuard,
};

/// 诊断用：窗口所属的应用现在键盘焦点在哪（macOS；其他平台 None）
pub fn focused_element(window: WindowHandle) -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        sys::focused_element(window)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window;
        None
    }
}

/// DATO OCR 自己是不是当前激活的应用（键盘事件发给它）。只有 macOS 问得到，其他平台给 false
pub fn own_app_active() -> bool {
    #[cfg(target_os = "macos")]
    {
        sys::window_enum::own_app_active()
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

/// 把窗口所属的应用叫到前台（macOS 上就算它已经是"最前面的应用"也再激活一次）
pub fn activate_app(window: WindowHandle) {
    #[cfg(target_os = "macos")]
    {
        sys::window_enum::activate_app(window);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = focus_window(window);
    }
}

/// 这个窗口是不是 DATO OCR 自己的。
pub fn is_own_window(window: WindowHandle) -> bool {
    sys::window_enum::is_own_window(window)
}

/// 某个屏幕点上实际可见的顶层窗口（跳过鼠标穿透的窗口）。
pub fn window_at(x: i32, y: i32) -> Option<WindowHandle> {
    sys::window_enum::window_at(x, y)
}

pub fn app_info_of(window: WindowHandle) -> Option<AppInfo> {
    sys::window_enum::app_info_of(window)
}

/// 按进程 PID 解析应用显示名与可执行文件路径（Windows 走 PE FileDescription 缓存，其他平台返回 None）。
pub fn app_info_of_pid(pid: u32) -> Option<AppInfo> {
    #[cfg(windows)]
    {
        sys::window_enum::app_info_of_pid(pid)
    }
    #[cfg(not(windows))]
    {
        let _ = pid;
        None
    }
}

/// 把焦点还给指定窗口（绕过前台锁）。
pub fn focus_window(window: WindowHandle) -> AppResult<()> {
    sys::input::focus_window(window)
}

/// 长截图：让滚轮发给这个窗口。Windows 上要把焦点交给它；macOS 的滚轮跟着鼠标走，不用动。
pub fn route_scroll_to(window: WindowHandle) -> AppResult<()> {
    sys::input::route_scroll_to(window)
}

pub fn cursor_position() -> Option<(i32, i32)> {
    sys::input::cursor_position()
}

/// Tauri 窗口的原生句柄（不透明 u64）。
pub fn native_handle(window: &WebviewWindow) -> AppResult<u64> {
    sys::effects::native_handle(window)
}

/// 窗口是否从抓屏结果里排除（Win10 2004+）。
pub fn set_exclude_from_capture(window: &WebviewWindow, exclude: bool) {
    sys::effects::set_exclude_from_capture(window, exclude)
}

/// 应用设置里的深浅色（system | light | dark）同步给原生层：系统材质（毛玻璃）、原生菜单按它画。
pub fn apply_theme(app: &AppHandle, theme: &str) {
    sys::effects::apply_theme(app, theme);
}

/// 面板的滑入滑出是不是由平台挪窗口来做（见 `slide_window`）。不是的话由页面自己做动画。
/// `glass`：面板开着毛玻璃（窗口就是面板本身，页面在窗口里没有地方可滑）。
pub fn slides_windows(glass: bool) -> bool {
    sys::effects::slides_windows(glass)
}

/// 面板滑入前 / 滑出后待的位置。`rect` 是面板停稳时的位置。
pub fn slide_start(rect: PhysicalRect, monitor: &MonitorInfo) -> PhysicalRect {
    sys::effects::slide_start(rect, monitor)
}

/// 把窗口从现在的位置滑到目标位置（屏幕物理像素），`ms` 毫秒。
pub fn slide_window(window: &WebviewWindow, to: PhysicalRect, ms: u32) {
    sys::effects::slide_window(window, to, ms);
}

/// 悬浮的底部面板盖住程序坞 / 任务栏时，离屏幕底边留多少（逻辑像素）。
pub fn over_dock_gap() -> f64 {
    sys::effects::OVER_DOCK_GAP
}

/// 窗口的位置和所在屏的可用区域。None = 这个平台上页面自己读（`window.screenX` 那一套是准的）。
pub fn window_placement(window: &WebviewWindow) -> Option<WindowPlacement> {
    sys::effects::window_placement(window)
}

/// 鼠标已经按在窗口上：跟着鼠标改窗口大小或者挪窗口，直到松开。
/// `direction`：North / South / East / West / NorthEast / NorthWest / SouthEast / SouthWest，或者 Move（挪）。
/// `min`：窗口最小多大；`top_inset`：窗口顶上不属于面板的那一截（划词面板的预留区），挪的时候面板本身
/// 可以一直挪到屏幕顶，这一截允许伸到屏幕外面。都是逻辑像素。
/// 返回 false = 这个平台用 Tauri 自带的 `startResizeDragging` / `startDragging` 就行。
pub fn start_resize_drag(
    window: &WebviewWindow,
    direction: &str,
    min: (f64, f64),
    top_inset: f64,
) -> bool {
    sys::effects::start_resize_drag(window, direction, min, top_inset)
}

/// 鼠标现在是不是在这个窗口上（含四周拖边改大小的那一圈）。
// Windows 上翻译面板改用"鼠标下面是不是面板窗口"来判断（见 translate::selection::outside_click）
#[cfg_attr(windows, allow(dead_code))]
pub fn cursor_in_window(window: &WebviewWindow) -> bool {
    sys::effects::cursor_in_window(window)
}

/// 浮层要不要盖在程序坞上面（macOS：程序坞比普通浮层高一层；别的平台不用管）。
pub fn set_above_dock(window: &WebviewWindow, above: bool) {
    sys::effects::set_above_dock(window, above);
}

/// 截图遮罩显示 / 收起时调：显示着的时候能被抓屏看到，收起时排除。
///
/// 远程控制、屏幕共享、录屏软件看到的画面都是抓屏抓来的，遮罩一直排除的话，对面只看到屏幕不动，
/// 看不到选区和工具条（用户用远程控制时报过）。收起时必须排除：刚藏起来的窗口在下一帧合成之前
/// 还可能被抓到，连着截两张图时第二张里会有上一次的遮罩。
/// 长截图、录 GIF 期间遮罩一直显示着，那时要另外排除掉（提示条、控制条不能被录进去）。
pub fn set_overlay_capturable(window: &WebviewWindow, visible: bool) {
    sys::effects::set_overlay_capturable(window, visible)
}

/// 收起截图遮罩。macOS 上还会缩到最小：藏着的透明窗口仍按整块屏的大小留着画面缓冲（5K 屏一个
/// 将近 190MB）。下次截图摆窗口时（`place_window`）会铺回整屏。
pub fn park_overlay(window: &WebviewWindow) {
    sys::effects::park_overlay(window)
}

/// 遮罩要拿来截图了：作废之前的 `park_overlay`（它稍后才真的藏窗口）
pub fn unpark_overlay(window: &WebviewWindow) {
    sys::effects::unpark_overlay(window)
}

/// 让这个窗口里的页面按屏幕的刷新率刷新（macOS 上网页默认压在 60 帧上下，高刷屏上拖动不跟手）。
/// 每个窗口的页面开始加载时调（`lib.rs` 的 `on_page_load`）。Windows 上的网页本来就跟着屏幕刷新率，不用做事。
pub fn unlock_frame_rate(window: &WebviewWindow) {
    sys::effects::unlock_frame_rate(window);
}

/// 结束这个窗口的网页进程（页面卡死时用，见 web_watch.rs）。结束了返回 true；macOS 之后系统会通知
/// 网页进程没了、页面自动重新加载，Windows 要上层自己重新加载。做不到返回 false，由上层直接重新加载页面。
/// 若传入 `expected_gen`，Windows 异步 COM 回调会在真正执行 `TerminateProcess` 前复核窗口代次未变化（P1-A）。
pub fn kill_web_content(window: &WebviewWindow, expected_gen: Option<u64>) -> bool {
    #[cfg(target_os = "macos")]
    {
        let _ = expected_gen;
        return sys::effects::kill_web_content(window);
    }
    #[cfg(windows)]
    return sys::webview_idle::kill_renderer(window, expected_gen);
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = (window, expected_gen);
        false
    }
}

/// 窗口藏起来一阵之后，让里面的网页进入省内存状态，再显示时恢复（Windows：WebView2 自己不知道
/// 宿主窗口藏起来了，见 `windows/webview_idle.rs`；macOS 的 WKWebView 自己会处理）。
/// 每个窗口的页面开始加载时调（`lib.rs` 的 `on_page_load`）；截图遮罩不调。
pub fn track_webview_idle(window: &WebviewWindow) {
    #[cfg(windows)]
    sys::webview_idle::track(window);
    #[cfg(not(windows))]
    let _ = window;
}

/// 回收当前宿主进程的闲置物理工作集页（空闲维护、闲置窗口释放或用户主动释放内存后调用）。
pub fn trim_process_memory() {
    #[cfg(windows)]
    sys::webview_idle::trim_process_memory();
}

/// 唤醒可能已被隐藏闲置挂起的 WebView（例如 `popmenu` 需在窗口仍隐藏时先执行前端测量再显示）。
/// 只能在 UI 线程调用；挂起恢复完成后（同步或异步）必定执行一次 `on_active`。
pub fn wake_webview(window: &WebviewWindow, on_active: impl FnOnce() + 'static) {
    #[cfg(windows)]
    sys::webview_idle::wake(window, Box::new(on_active));
    #[cfg(not(windows))]
    {
        let _ = window;
        on_active();
    }
}

/// 窗口不抢焦点地置顶显示（toast 之类）。
/// 让窗口永远不被激活（点它、显示它都不抢焦点）。悬浮按钮这类"浮在别人上面"的窗口用。
pub fn set_no_activate(window: &WebviewWindow) {
    sys::effects::set_no_activate(window);
}

/// 动态切换无焦点浮窗是否允许接管键盘焦点（Windows 移除/恢复 `WS_EX_NOACTIVATE`）。
pub fn set_window_focusable(window: &WebviewWindow, focusable: bool) {
    sys::effects::set_window_focusable(window, focusable);
}

/// 划词翻译面板外部点击判定：
/// - `Some(point)` 表示应向面板派发 `TRANSLATE_OUTSIDE`（Windows 携带面板内逻辑坐标以便二次判断）
/// - `None` 表示点击仍在面板内，无需派发
pub fn outside_click_for_popup(window: &WebviewWindow) -> Option<Option<[f64; 2]>> {
    #[cfg(windows)]
    {
        let on_popup = cursor_position().and_then(|c| {
            let own = native_handle(window).ok()?;
            (window_at(c.0, c.1)?.0 == own).then_some(c)
        });
        let point = on_popup.and_then(|c| {
            let pos = window.inner_position().ok()?;
            let s = window.scale_factor().ok()?.max(0.5);
            Some([f64::from(c.0 - pos.x) / s, f64::from(c.1 - pos.y) / s])
        });
        Some(point)
    }
    #[cfg(not(windows))]
    {
        if !cursor_in_window(window) {
            Some(None)
        } else {
            None
        }
    }
}

/// 建一个浮层窗口：能浮在别的程序（包括全屏的）上面，收键盘时不把用户正在用的程序切走。
/// 浮层一律用它建，不要直接 `builder.build()`（macOS 上窗口的种类在创建那一刻就定了）。
pub fn build_floating(
    builder: WebviewWindowBuilder<'_, tauri::Wry, AppHandle>,
    kind: FloatingKind,
) -> AppResult<WebviewWindow> {
    let built = sys::effects::build_floating(builder, kind);
    crate::webview_env::built(&built);
    built
}

/// 这个窗口现在是不是用户正在用的那个（收键盘的那个）。
pub fn window_is_foreground(window: &WebviewWindow) -> bool {
    sys::effects::is_foreground(window)
}

/// 把键盘焦点交给窗口（窗口要已经显示）。浮层拿焦点不会把整个应用切到前台。
pub fn take_focus(window: &WebviewWindow) -> AppResult<()> {
    sys::effects::take_focus(window)
}

/// 摆放窗口：外框左上角的屏幕物理坐标 + 内容区的物理尺寸。
pub fn place_window(
    window: &WebviewWindow,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
) -> AppResult<()> {
    sys::effects::place_window(window, x, y, width, height)
}

/// 带标题栏的"正经窗口"（识字、编辑、AI）用什么外框，在建窗时套上。
pub fn frame_window<'a, R: Runtime, M: Manager<R>>(
    builder: WebviewWindowBuilder<'a, R, M>,
) -> WebviewWindowBuilder<'a, R, M> {
    sys::effects::frame_window(builder)
}

/// 主窗口这类窗口的系统材质；`glass` 为 false 时不用材质。
pub fn window_effects(glass: bool) -> Option<WindowEffectsConfig> {
    sys::effects::window_effects(glass)
}

/// 一次同时改窗口位置和大小（屏幕物理像素，和 `MonitorInfo` 同一套坐标）。
pub fn set_bounds(
    window: &WebviewWindow,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
) -> AppResult<()> {
    sys::effects::set_bounds(window, x, y, width, height)
}

/// 仅平移窗口位置（物理像素，SWP_NOSIZE），用于 120Hz 窗口飞行与拖拽跟随。
pub fn move_window(window: &WebviewWindow, x: i32, y: i32) -> AppResult<()> {
    #[cfg(windows)]
    {
        sys::effects::move_window(window, x, y)
    }
    #[cfg(not(windows))]
    {
        window.set_position(tauri::PhysicalPosition::new(x, y))?;
        Ok(())
    }
}

/// 同上，单位是逻辑像素（和前端 `window.screenX` 同一套坐标）。
pub fn set_bounds_logical(
    window: &WebviewWindow,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> AppResult<()> {
    sys::effects::set_bounds_logical(window, x, y, width, height)
}

/// 把窗口裁成圆角矩形（物理像素半径，0 = 不裁）。
pub fn set_round_region(window: &WebviewWindow, radius: u32) {
    sys::effects::set_round_region(window, radius);
}

/// 毛玻璃背板铺满时四周留出的边（物理像素），页面在这圈里画阴影。只有 Windows 有；只能在 UI 线程调用
pub fn set_backdrop_pad(window: &WebviewWindow, pad: u32) {
    #[cfg(windows)]
    sys::effects::set_backdrop_pad(window, pad);
    #[cfg(not(windows))]
    let _ = (window, pad);
}

/// 毛玻璃背板：`Some(物理像素半径)` 挂上 / 更新，`None` 去掉（见 windows/effects.rs）。只能在 UI 线程调用。
/// 系统有没有液态玻璃（macOS 26 起；其他平台 false）
pub fn liquid_glass_available() -> bool {
    #[cfg(target_os = "macos")]
    {
        sys::effects::liquid_glass_available()
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

pub fn set_backdrop(window: &WebviewWindow, radius: Option<u32>) -> bool {
    sys::effects::set_backdrop(window, radius)
}

/// 背板只铺窗口里的一块（物理像素），`ms` > 0 时动画过去；`None` = 铺满窗口。只能在 UI 线程调用。
pub fn set_backdrop_rect(window: &WebviewWindow, rect: Option<(f32, f32, f32, f32)>, ms: u32) {
    sys::effects::set_backdrop_rect(window, rect, ms);
}

/// 背板整体淡入（略放大）/ 淡出（略缩小，停在透明），`ms` = 0 直接到位。只能在 UI 线程调用。
pub fn fade_backdrop(window: &WebviewWindow, visible: bool, ms: u32) {
    sys::effects::fade_backdrop(window, visible, ms);
}

/// 窗口大小变了，背板的圆角裁剪跟上。
pub fn resize_backdrop(window: &WebviewWindow) -> bool {
    sys::effects::resize_backdrop(window)
}

/// 窗口销毁时清理原生特效表与 WinRT Composition 背板对象（仅 UI 线程调用）。
pub fn cleanup_window_effects(window: &tauri::Window) {
    #[cfg(windows)]
    sys::effects::cleanup_window_effects(window);
    #[cfg(not(windows))]
    let _ = window;
}

/// 窗口只保留一个矩形（物理像素）：外面不显示、点击穿透。`None` = 整个窗口。
pub fn set_rect_region(window: &WebviewWindow, rect: Option<(i32, i32, i32, i32)>) {
    sys::effects::set_rect_region(window, rect);
}

/// 窗口裁剪为多个物理像素矩形的并集（区域外内核级点击穿透，不触碰 WS_EX_LAYERED）。
pub fn set_rects_region(window: &WebviewWindow, rects: &[(i32, i32, i32, i32)]) {
    #[cfg(windows)]
    {
        sys::effects::set_rects_region(window, rects);
    }
    #[cfg(not(windows))]
    {
        let _ = (window, rects);
    }
}

/// 系统圆角（Win11）。
pub fn set_rounded(window: &WebviewWindow, rounded: bool) {
    sys::effects::set_rounded(window, rounded);
}

pub fn show_without_activate(window: &WebviewWindow) -> AppResult<()> {
    sys::effects::show_without_activate(window)
}

/// 把当前鼠标指针画进截图（`origin` = 图左上角的虚拟桌面物理坐标）。瞬间截屏用。
pub fn draw_cursor(image: &mut image::RgbaImage, origin: (i32, i32)) {
    sys::cursor::draw_cursor(image, origin);
}

/// 原生隐藏（配合 `show_without_activate` 用；Windows 上同步清除 Win32 WS_VISIBLE 与 tao 缓存）。
pub fn hide_window(window: &WebviewWindow) {
    sys::effects::hide_window(window);
}

/// 查询系统层真实的窗口可见状态（不依赖 tao 内部缓存，用于检测和清理残留顶层浮窗）。
pub fn is_window_visible(window: &WebviewWindow) -> bool {
    #[cfg(windows)]
    {
        sys::effects::is_window_visible(window)
    }
    #[cfg(not(windows))]
    {
        window.is_visible().unwrap_or(false)
    }
}

/// 取消正在进行的面板滑动线程。
pub fn stop_slide() {
    #[cfg(windows)]
    {
        sys::effects::stop_slide();
    }
}

// ───────────────────────── 冻结底图层 ─────────────────────────
//
// 截图时冻结的屏幕画面不进 WebView：4K 传输解码要 170ms 且 Chromium 色彩管理会改
// 像素值。每块屏一个原生分层窗口，画面在隐藏状态就交给 DWM，和透明遮罩原子上屏。
// **以下函数只能在 UI 线程调用**（窗口归创建线程所有）。

pub mod backdrop {
    use super::*;

    pub fn ensure(monitor: MonitorId) -> AppResult<()> {
        sys::backdrop::ensure(monitor)
    }

    pub fn hwnd_u64(monitor: MonitorId) -> Option<u64> {
        #[cfg(windows)]
        {
            sys::backdrop::hwnd_u64(monitor)
        }
        #[cfg(not(windows))]
        {
            let _ = monitor;
            None
        }
    }

    /// 底图和会话共用同一份像素（`Arc`），不拷贝。
    pub fn load(
        monitor: MonitorId,
        image: &std::sync::Arc<RgbaImage>,
        at: PhysicalRect,
    ) -> AppResult<()> {
        sys::backdrop::load(monitor, image, at)
    }

    /// 底图摆到遮罩正下方，两者同一批次显示，杜绝先亮一帧未压暗的画面。
    pub fn show_below(monitor: MonitorId, overlay: u64) -> AppResult<()> {
        sys::backdrop::show_below(monitor, overlay)
    }

    pub fn hide_all() {
        sys::backdrop::hide_all()
    }

    pub fn release_all() {
        sys::backdrop::release_all()
    }

    pub fn retain(keep: &[MonitorId]) {
        sys::backdrop::retain(keep)
    }

    pub fn memory_bytes() -> u64 {
        #[cfg(windows)]
        {
            sys::backdrop::memory_bytes()
        }
        #[cfg(not(windows))]
        {
            0
        }
    }
}

// ───────────────────────── 剪贴板 ─────────────────────────

/// 启动剪贴板监听线程，每次变化推送一份快照。
pub fn start_clipboard_listener(tx: Sender<ClipboardSnapshot>) -> AppResult<()> {
    sys::clipboard::start_listener(tx)
}

pub fn clipboard_write(payload: &ClipboardPayload) -> AppResult<()> {
    sys::clipboard::write(payload)
}

pub fn clipboard_read_text() -> Option<String> {
    sys::clipboard::read_text()
}

/// 整份备份当前剪贴板（划词翻译模拟复制前用，事后原样恢复）。
pub fn clipboard_backup() -> Option<ClipboardBackup> {
    sys::clipboard::backup().map(ClipboardBackup)
}

pub fn clipboard_restore(backup: ClipboardBackup) {
    sys::clipboard::restore(backup.0)
}

pub fn clipboard_sequence() -> u32 {
    sys::clipboard::sequence_number()
}

#[derive(Clone)]
pub struct ClipboardBackup(sys::clipboard::Backup);

// ───────────────────────── 输入模拟 / 钩子 ─────────────────────────

/// 先释放所有修饰键（用户可能还按着 Alt+V 的 Alt），再发 Ctrl+V。
/// 在鼠标现在的位置点一下左键
pub fn click_here() -> AppResult<()> {
    sys::input::click_here()
}

#[cfg(all(debug_assertions, target_os = "macos"))]
pub fn debug_wheel(at: (f64, f64), count: u32, delta: i32, units: u32, every_ms: u64) -> AppResult<()> {
    sys::input::debug_wheel(at, count, delta, units, every_ms)
}

#[cfg(all(debug_assertions, target_os = "macos"))]
pub fn debug_key(key: u16, flags: u64) -> AppResult<()> {
    sys::input::debug_key(key, flags)
}

#[cfg(all(debug_assertions, target_os = "macos"))]
pub fn debug_click(at: (f64, f64), flags: u64) -> AppResult<()> {
    sys::input::debug_click(at, flags)
}

#[cfg(all(debug_assertions, target_os = "macos"))]
pub fn debug_drag(points: &[(f64, f64)]) -> AppResult<()> {
    sys::input::debug_drag(points)
}

/// 在屏幕物理坐标 `(x, y)` 点一下左键（指针会跳到那儿）
pub fn click_at(x: i32, y: i32) -> AppResult<()> {
    sys::input::click_at(x, y)
}

pub fn send_paste() -> AppResult<()> {
    sys::input::send_paste()
}

pub fn send_copy() -> AppResult<()> {
    sys::input::send_copy()
}

/// 安装全局鼠标/键盘钩子（长截图用）。Enter/Esc/Backspace 会被吞掉，其余放行。
/// 返回的守卫 drop 时卸载钩子。
pub fn install_input_hook(tx: Sender<HookEvent>) -> AppResult<InputHookGuard> {
    sys::hook::install(tx).map(InputHookGuard)
}

pub struct InputHookGuard(#[allow(dead_code)] sys::hook::Guard);

/// 安装常驻的划词监听钩子（只看鼠标，只吞悬浮按钮上的点击）。守卫 drop 时卸载。
/// 录屏时监听键盘和滚轮（按键显示、滚动箭头）。返回的守卫丢掉就停
pub fn start_record_input(tx: Sender<RecordInput>) -> AppResult<RecordInputGuard> {
    sys::record_input::install(tx).map(RecordInputGuard)
}

pub struct RecordInputGuard(#[allow(dead_code)] sys::record_input::Guard);

/// 现在按着哪几个鼠标键：第 0 位左键、第 1 位右键、第 2 位中键
pub fn mouse_buttons() -> u8 {
    sys::record_input::mouse_buttons()
}

pub fn start_selection_watch(tx: Sender<SelectionEvent>) -> AppResult<SelectionWatchGuard> {
    sys::selection_hook::install(tx).map(SelectionWatchGuard)
}

/// 调试版：现在问前台程序"选中了什么"会得到什么（`--demo=selection`，看划词判断用）
#[cfg(debug_assertions)]
pub fn probe_selection() -> String {
    sys::selection_hook::probe()
}

pub struct SelectionWatchGuard(#[allow(dead_code)] sys::selection_hook::Guard);

/// 告诉划词钩子悬浮按钮的位置（屏幕物理坐标）；None = 按钮已隐藏。
pub fn set_selection_button_rect(rect: Option<PhysicalRect>) {
    sys::selection_hook::set_button_rect(rect);
}

/// 依赖全局鼠标点击判定"点在浮层外面"的浮窗标记位。
/// 所有位均为 0 且无悬浮按钮时，全局鼠标钩子不向 UI 线程派发 `SelectionEvent::PointerDown`。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum PopupDismissFlag {
    Popmenu = 1 << 0,
    Translate = 1 << 1,
    Spotlight = 1 << 2,
    Resume = 1 << 3,
    SelBtn = 1 << 4,
}

/// 是否允许划词钩子在双击/三击选字时预热 UI Automation（仅 Windows 且开启"悬浮按钮 + 跟着文段"时需要）。
pub fn set_selection_warm_up(enabled: bool) {
    #[cfg(windows)]
    sys::selection_hook::set_warm_up_enabled(enabled);
    #[cfg(not(windows))]
    let _ = enabled;
}

/// 标记某类浮层是否处于打开状态，用于按需门控全局鼠标钩子的 `PointerDown` 唤醒。
pub fn set_popup_dismiss_flag(flag: PopupDismissFlag, open: bool) {
    #[cfg(windows)]
    sys::selection_hook::set_popup_dismiss_flag(flag, open);
    #[cfg(not(windows))]
    let _ = (flag, open);
}

// ───────────────────────── 密钥 ─────────────────────────

pub fn protect(plain: &[u8]) -> AppResult<Vec<u8>> {
    sys::secret::protect(plain)
}

pub fn unprotect(cipher: &[u8]) -> AppResult<Vec<u8>> {
    sys::secret::unprotect(cipher)
}

// ───────────────────────── 系统信息 ─────────────────────────

pub fn system_visuals() -> SystemVisuals {
    sys::system_info::visuals()
}

/// 可执行文件图标（32×32 RGBA）。
pub fn extract_app_icon(exe: &Path) -> Option<RgbaImage> {
    sys::app_icon::extract(exe)
}

/// 本机是哪种设备：`mac` / `macbook` / `pc` / `laptop`（有电池的算笔记本）。剪贴板记录的设备图标用。
pub fn device_kind() -> &'static str {
    static KIND: std::sync::OnceLock<&'static str> = std::sync::OnceLock::new();
    KIND.get_or_init(sys::system_info::device_kind)
}

/// 默认的"图片"文件夹。
pub fn pictures_dir() -> Option<std::path::PathBuf> {
    sys::system_info::pictures_dir()
}

/// 删掉当前用户"开机自启"里叫 `name` 的那一项（品牌改名后清旧名字用）。删掉了返回 true。
pub fn remove_autostart_entry(name: &str) -> bool {
    sys::system_info::remove_autostart_entry(name)
}

/// 启动子进程时不弹控制台窗口（Windows 的 CREATE_NO_WINDOW）。
pub fn hidden_command(program: &Path) -> std::process::Command {
    sys::process::hidden_command(program)
}

/// 让子进程随本进程退出（包括崩溃、被强制结束）而结束，不留孤儿进程。
pub fn tie_to_current_process(child: &std::process::Child) {
    sys::process::tie_to_current_process(child);
}

/// 指定 PID 进程是否仍存活。
pub fn is_process_alive(pid: u32) -> bool {
    sys::process::is_process_alive(pid)
}

/// 按可执行文件路径查找正在运行的进程 PID。
pub fn find_process_by_exe(target_exe: &Path) -> Option<u32> {
    sys::process::find_process_by_exe(target_exe)
}

/// 将指定 PID 的主窗口置前（跳过 0×0 隐形托盘辅助窗）。
pub fn focus_process_window(pid: u32) {
    sys::process::focus_process_window(pid);
}

/// 优雅关闭指定 PID 进程（先发窗口关闭消息，超时后强制终止）。
pub fn stop_process(pid: u32) {
    sys::process::stop_process(pid);
}

/// 枚举归属当前进程作业对象（Job Object）的子进程列表（不主动创建作业对象；非 Windows 返回空）。
pub fn list_job_children() -> Vec<JobChildProcess> {
    #[cfg(windows)]
    {
        sys::process::list_job_children()
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

/// 文件选择对话框的可执行文件扩展名过滤（Windows 返回 `Some(&["exe"])`）。
pub fn executable_file_extensions() -> Option<&'static [&'static str]> {
    #[cfg(windows)]
    {
        Some(&["exe"])
    }
    #[cfg(not(windows))]
    {
        None
    }
}

/// 校验文件路径是否为当前平台允许的可执行程序。
pub fn is_executable_path(path: &Path) -> bool {
    #[cfg(windows)]
    {
        path.extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("exe"))
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        true
    }
}

/// 按平台文件系统语义判断两个路径是否指向同一物理位置（Windows 忽略大小写与分隔符差异）。
pub fn paths_equal(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    if let (Ok(ca), Ok(cb)) = (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        #[cfg(windows)]
        {
            return ca
                .to_string_lossy()
                .eq_ignore_ascii_case(&cb.to_string_lossy());
        }
        #[cfg(not(windows))]
        {
            return ca == cb;
        }
    }
    #[cfg(windows)]
    {
        let na = a.to_string_lossy().replace('/', "\\").to_ascii_lowercase();
        let nb = b.to_string_lossy().replace('/', "\\").to_ascii_lowercase();
        na.trim_end_matches('\\') == nb.trim_end_matches('\\')
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// 去除 Windows 扩展路径前缀（`\\?\` / `\\?\UNC\`）以便展示或持久化。
pub fn strip_verbatim_path(p: &Path) -> String {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        s.into_owned()
    }
}

/// 当前设备的系统主机名。
pub fn device_name() -> Option<String> {
    sys::system_info::device_name()
}

/// 在系统文件管理器中定位并选中指定文件；返回 `false` 时由调用方回退打开父目录。
pub fn reveal_in_file_manager(path: &Path) -> bool {
    sys::system_info::reveal_in_file_manager(path)
}

// ───────────────────────── 系统 OCR ─────────────────────────

pub fn system_ocr_available() -> bool {
    sys::ocr::available()
}

/// 系统 OCR 引擎的名字（识字结果里显示）。
pub fn system_ocr_name() -> &'static str {
    sys::SYSTEM_OCR_NAME
}

/// 这个系统上有没有可下载的 PaddleOCR 引擎。
pub fn paddle_ocr_supported() -> bool {
    sys::PADDLE_OCR_SUPPORTED
}

pub fn system_ocr(image: &RgbaImage) -> AppResult<Vec<SysOcrLine>> {
    sys::ocr::recognize(image)
}

/// 识别图里的二维码 / 条码。macOS 用系统的 Vision（二维码和各种条码都认），Windows 只认二维码。
pub fn scan_codes(image: &RgbaImage) -> AppResult<Vec<ScannedCode>> {
    sys::scan_codes(image)
}

/// 剪贴板卡片的系统原生拖拽（只有 macOS；Windows 还是自己画的影子窗口）
#[cfg(target_os = "macos")]
pub use sys::drag as native_drag;

/// 检测某块显示器当前是否被其他程序全屏占满（视频/游戏防打扰）。
pub fn is_fullscreen_on_monitor(monitor_bounds: PhysicalRect) -> bool {
    #[cfg(windows)]
    {
        sys::window_enum::is_fullscreen_on_monitor(monitor_bounds)
    }
    #[cfg(not(windows))]
    {
        let _ = monitor_bounds;
        false
    }
}

/// 查询系统免打扰状态（Windows 使用 `SHQueryUserNotificationState`，覆盖全屏游戏/演示/安静时间）。
pub fn query_system_dnd() -> SystemDndState {
    #[cfg(windows)]
    {
        sys::screen_track::query_system_dnd()
    }
    #[cfg(not(windows))]
    {
        SystemDndState::default()
    }
}

/// 自动放行指定窗口的 WebView 麦克风权限请求（Windows WebView2 需显式授权，macOS 走系统权限）。
pub fn allow_webview_microphone(window: &WebviewWindow) {
    #[cfg(windows)]
    {
        sys::webview_idle::allow_microphone(window);
    }
    #[cfg(not(windows))]
    {
        let _ = window;
    }
}

/// 调整指定可见窗口的 WebView 内存目标（低内存模式可在不隐藏窗口的情况下压缩 V8 堆与渲染缓存）。
pub fn set_webview_memory_low(window: &WebviewWindow, low: bool) {
    #[cfg(windows)]
    {
        sys::webview_idle::set_memory_low(window, low);
    }
    #[cfg(not(windows))]
    {
        let _ = (window, low);
    }
}

/// 查询指定进程的内存占用（私有工作集 / 工作集 / 私有提交量）。
pub fn process_memory(pid: u32) -> Option<ProcessMemoryBytes> {
    #[cfg(windows)]
    {
        sys::webview_idle::process_memory(pid)
    }
    #[cfg(target_os = "macos")]
    {
        sys::process::process_memory(pid)
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = pid;
        None
    }
}

/// 异步盘点当前所有存活 WebView 窗口与底层进程归因（禁止在 UI 线程调用）。
pub fn collect_webview_inventory(app: &AppHandle) -> WebviewInventory {
    #[cfg(windows)]
    {
        sys::webview_idle::collect_webview_inventory(app)
    }
    #[cfg(not(windows))]
    {
        let mut labels: Vec<String> = app.webview_windows().keys().cloned().collect();
        labels.sort();
        WebviewInventory {
            windows: labels.into_iter().map(|l| (l, None, false)).collect(),
            processes: Vec::new(),
            process_attribution_supported: false,
        }
    }
}

/// 键盘记录与鼠标硬件里程后台遥测守卫（drop 即释放 Raw Input 监听与前台窗口钩子）。
pub struct InputTelemetryGuard {
    #[cfg(windows)]
    _inner: sys::input_telemetry::InputTelemetryGuard,
}

/// 启动系统级键鼠只读旁路遥测（Windows 基于 Raw Input + RIDEV_INPUTSINK，零输入延迟，暂停时零系统调用）。
pub fn start_input_telemetry(
    enabled: std::sync::Arc<std::sync::atomic::AtomicBool>,
    callback: std::sync::Arc<dyn Fn(RawTelemetryEvent) + Send + Sync>,
) -> Option<InputTelemetryGuard> {
    #[cfg(windows)]
    {
        sys::input_telemetry::start(enabled, callback).map(|_inner| InputTelemetryGuard { _inner })
    }
    #[cfg(not(windows))]
    {
        let _ = (enabled, callback);
        None
    }
}

/// 枚举本机物理键盘与鼠标（自动过滤虚拟驱动、结合 BLE 注册表友好名与实时 WM_INPUT 活跃设备与回报率）。
pub fn detect_input_hardware() -> InputHardwareSnapshot {
    #[cfg(windows)]
    {
        sys::input_telemetry::detect_hardware()
    }
    #[cfg(not(windows))]
    {
        InputHardwareSnapshot::default()
    }
}

/// 当前平台是否已实现专注计时所需的前台窗口与空闲时长实时追踪。
pub fn supports_focus_activity_tracking() -> bool {
    #[cfg(windows)]
    {
        true
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// 查询系统距离最近一次键鼠输入的空闲毫秒数（供屏幕时间空闲自动 OCR 与即时暂停检测使用）。
pub fn system_idle_ms() -> u64 {
    #[cfg(windows)]
    {
        u64::from(sys::screen_track::query_idle_ms())
    }
    #[cfg(not(windows))]
    {
        0
    }
}

/// 采集当前前台窗口、应用标识与系统空闲时长快照（供「屏幕时间」后台线程使用）。
pub fn sample_active_window() -> ActiveWindowSample {
    #[cfg(windows)]
    {
        sys::screen_track::sample_active_window()
    }
    #[cfg(not(windows))]
    {
        ActiveWindowSample {
            is_locked_or_inactive: true,
            ..Default::default()
        }
    }
}

/// 枚举当前正在发声的后台应用（用于「屏幕时间」伴随轨：音乐 / 语音会议）。
pub fn list_active_audio_apps() -> Vec<ActiveAudioApp> {
    #[cfg(windows)]
    {
        sys::screen_track::list_active_audio_apps()
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

/// 查询指定前台窗口所在显示器的物理矩形（多屏抓帧时精准定位副屏，无匹配返回 `None`）。
pub fn monitor_rect_for_window(handle: u64) -> Option<PhysicalRect> {
    #[cfg(windows)]
    {
        sys::screen_track::monitor_rect_for_window(handle)
    }
    #[cfg(not(windows))]
    {
        let _ = handle;
        None
    }
}

/// 查询指定窗口的物理屏幕矩形（用于抓帧时记录前台窗口归一化裁剪区，老帧或查询失败时返回 `None`）。
pub fn window_rect_for_handle(handle: u64) -> Option<PhysicalRect> {
    #[cfg(windows)]
    {
        sys::screen_track::window_rect_for_handle(handle)
    }
    #[cfg(not(windows))]
    {
        let _ = handle;
        None
    }
}

/// 将指定窗口句柄置回前台（灵动岛「切回原心流窗口」）。
pub fn focus_window_handle(handle: u64) -> bool {
    #[cfg(windows)]
    {
        sys::screen_track::focus_window_handle(handle)
    }
    #[cfg(not(windows))]
    {
        let _ = handle;
        false
    }
}

/// 按归一化进程名回退置前存活窗口（原句柄已关闭时的兜底）。
pub fn focus_window_by_exe(exe_key: &str) -> bool {
    #[cfg(windows)]
    {
        sys::screen_track::focus_window_by_exe(exe_key)
    }
    #[cfg(not(windows))]
    {
        let _ = exe_key;
        false
    }
}

/// 查询路径所在磁盘卷的 `(总字节数, 可用字节数)`（用于存储页整盘分段条与剩余空间推算）。
pub fn disk_space_bytes(path: &Path) -> Option<(u64, u64)> {
    #[cfg(windows)]
    {
        sys::screen_track::disk_space_bytes(path)
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        None
    }
}

/// 查询路径所在磁盘卷的可用字节数（视觉回溯磁盘空间熔断保护）。
pub fn available_disk_bytes(path: &Path) -> Option<u64> {
    disk_space_bytes(path).map(|(_, free)| free)
}

/// 查询路径所在磁盘卷的底层唯一标识（Windows 卷 GUID / 序列号，Unix `st_dev` 设备号）。
pub fn volume_id(path: &Path) -> Option<String> {
    #[cfg(windows)]
    {
        sys::screen_track::volume_id(path)
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let probe = path.ancestors().find(|a| a.exists())?;
        let meta = std::fs::metadata(probe).ok()?;
        Some(format!("dev:{}", meta.dev()))
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = path;
        None
    }
}

// ───────────────────────── 原生分层微浮窗（M2：零 WebView2 瞬态弹层） ─────────────────────────

/// 原生划词悬浮按钮的渲染规格（Windows 直读 `&RgbaImage`，零 PNG/base64 编解码）。
pub struct NativeSelBtnSpec<'a> {
    pub rect: PhysicalRect,
    pub scale: f64,
    pub dark: bool,
    pub reduced_motion: bool,
    pub patch: Option<&'a image::RgbaImage>,
    pub settings: &'a crate::settings::SelectionTranslateSettings,
    pub capturable: bool,
}

/// 同步系统原生菜单暗色/亮色主题（Windows `uxtheme.dll` #135/#136；非 Windows 空操作）。
pub fn sync_native_menu_theme(dark: Option<bool>) {
    #[cfg(windows)]
    {
        sys::effects::sync_native_menu_theme(dark);
    }
    #[cfg(not(windows))]
    {
        let _ = dark;
    }
}

/// 显示原生分层 Toast 通知（Windows 返回 `true`，非 Windows 返回 `false` 回退 WebView）。
pub fn show_native_toast(
    kind: &str,
    message: &str,
    dark: bool,
    reduced_motion: bool,
    capturable: bool,
    monitor: &MonitorInfo,
) -> bool {
    #[cfg(windows)]
    {
        sys::native_toast::show(kind, message, dark, reduced_motion, capturable, monitor)
    }
    #[cfg(not(windows))]
    {
        let _ = (kind, message, dark, reduced_motion, capturable, monitor);
        false
    }
}

/// 隐藏原生分层 Toast 通知。
pub fn hide_native_toast() {
    #[cfg(windows)]
    {
        sys::native_toast::hide();
    }
}

/// 原生分层 Toast 当前活跃 DIB 像素字节数（隐藏时为 0）。
pub fn native_toast_memory_bytes() -> u64 {
    #[cfg(windows)]
    {
        sys::native_toast::memory_bytes()
    }
    #[cfg(not(windows))]
    {
        0
    }
}

/// 截图前对所有可见的原生分层浮窗开启防抓屏（`WDA_EXCLUDEFROMCAPTURE`）。
pub fn conceal_native_floating() {
    #[cfg(windows)]
    {
        sys::native_toast::conceal_from_capture();
        sys::native_selbtn::conceal_from_capture();
    }
}

/// 显示原生分层划词悬浮按钮（Windows 返回原生 HWND `Some(u64)`，非 Windows 返回 `None` 回退 WebView）。
pub fn show_native_selection_button(spec: NativeSelBtnSpec<'_>) -> Option<u64> {
    #[cfg(windows)]
    {
        sys::native_selbtn::show(spec)
    }
    #[cfg(not(windows))]
    {
        let _ = spec;
        None
    }
}

/// 更新原生划词按钮悬停缩放态。
pub fn set_native_selection_button_hover(hovered: bool) {
    #[cfg(windows)]
    {
        sys::native_selbtn::set_hover(hovered);
    }
    #[cfg(not(windows))]
    {
        let _ = hovered;
    }
}

/// 隐藏原生划词按钮并释放 DIB 像素内存。
pub fn hide_native_selection_button() -> bool {
    #[cfg(windows)]
    {
        sys::native_selbtn::hide()
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// 原生划词按钮当前是否可见。
pub fn is_native_selection_button_visible() -> bool {
    #[cfg(windows)]
    {
        sys::native_selbtn::is_visible()
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// 原生划词悬浮按钮当前活跃 DIB 像素字节数（隐藏时为 0）。
pub fn native_selbtn_memory_bytes() -> u64 {
    #[cfg(windows)]
    {
        sys::native_selbtn::memory_bytes()
    }
    #[cfg(not(windows))]
    {
        0
    }
}

/// 当前平台是否使用原生分层 `clip-ghost` 拖拽影子（Windows 启用，macOS 沿用 WebView）。
pub fn uses_native_ghost() -> bool {
    cfg!(windows)
}

/// 启动原生 `clip-ghost` 拖拽影子窗口并返回原生 HWND（`Some(u64)`）。
pub fn native_ghost_start(
    items: &serde_json::Value,
    grab: (f64, f64),
    pos: (i32, i32),
    scale: f64,
    dark: bool,
    data_dir: &Path,
) -> Option<u64> {
    #[cfg(windows)]
    {
        sys::native_ghost::start(items, grab, pos, scale, dark, data_dir)
    }
    #[cfg(not(windows))]
    {
        let _ = (items, grab, pos, scale, dark, data_dir);
        None
    }
}

/// 跨线程异步平移原生分层窗口（8ms 拖拽跟随零 UI 线程跳转）。
pub fn move_hwnd_async(hwnd_raw: u64, x: i32, y: i32) {
    #[cfg(windows)]
    {
        sys::native_hud::move_hwnd_async(hwnd_raw, x, y);
    }
    #[cfg(not(windows))]
    {
        let _ = (hwnd_raw, x, y);
    }
}

/// 更新原生 `clip-ghost` 悬停可编辑目标区缩放状态。
pub fn native_ghost_set_target(over: bool) {
    #[cfg(windows)]
    {
        sys::native_ghost::set_target(over);
    }
    #[cfg(not(windows))]
    {
        let _ = over;
    }
}

/// 结束原生 `clip-ghost` 拖拽预览并释放资源。
pub fn native_ghost_end() -> bool {
    #[cfg(windows)]
    {
        sys::native_ghost::end()
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// 原生 `clip-ghost` 当前是否可见。
pub fn is_native_ghost_visible() -> bool {
    #[cfg(windows)]
    {
        sys::native_ghost::is_visible()
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// 原生 `clip-ghost` 当前活跃 DIB 像素字节数（隐藏时为 0）。
pub fn native_ghost_memory_bytes() -> u64 {
    #[cfg(windows)]
    {
        sys::native_ghost::memory_bytes()
    }
    #[cfg(not(windows))]
    {
        0
    }
}

// ───────────────────────── 原生边缘便签静息药丸（M3：零 WebView2 静息驻留） ─────────────────────────

/// 原生边缘便签静息药丸上的单条色条（State 01）。
#[derive(Clone, Debug, PartialEq)]
pub struct NativeDeckPillDash {
    pub rgb: (u8, u8, u8),
    pub pinned: bool,
    pub timer_progress: Option<f32>,
    pub overdue: bool,
}

/// 原生边缘便签静息药丸的渲染与定位规格。
#[derive(Clone, Debug, PartialEq)]
pub struct NativeDeckPillSpec {
    /// 0 = Right, 1 = Left, 2 = Bottom
    pub edge: u8,
    pub stack_style: bool,
    pub dock_ratio: f64,
    pub dashes: Vec<NativeDeckPillDash>,
    pub work_area: PhysicalRect,
    pub scale: f32,
    pub capturable: bool,
}

/// 原生边缘便签静息药丸派发的交互事件。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DeckPillEvent {
    Hover { x: i32, y: i32 },
    Click { x: i32, y: i32 },
    RightClick,
}

/// 当前平台是否使用原生分层边缘便签静息药丸（Windows 启用，非 Windows 回退 WebView）。
pub fn uses_native_deck_pill() -> bool {
    cfg!(windows)
}

/// 在 UI 线程显示（或原位刷新）原生边缘便签静息药丸；成功返回原生 HWND `Some(u64)`。
pub fn show_native_deck_pill(
    spec: NativeDeckPillSpec,
    on_event: std::sync::Arc<dyn Fn(DeckPillEvent) + Send + Sync>,
) -> Option<u64> {
    #[cfg(windows)]
    {
        sys::native_deck_pill::show(spec, on_event)
    }
    #[cfg(not(windows))]
    {
        let _ = (spec, on_event);
        None
    }
}

/// 更新已显示的原生边缘便签药丸（色条/样式/位置变化时零 WebView2 唤醒刷新）。
pub fn update_native_deck_pill(spec: NativeDeckPillSpec) {
    #[cfg(windows)]
    {
        sys::native_deck_pill::update(spec);
    }
    #[cfg(not(windows))]
    {
        let _ = spec;
    }
}

/// 在原生边缘便签药丸上播放 400ms 收入脉动动效（零 WebView2 唤醒）。
pub fn pulse_native_deck_pill(rgb: (u8, u8, u8)) {
    #[cfg(windows)]
    {
        sys::native_deck_pill::pulse(rgb);
    }
    #[cfg(not(windows))]
    {
        let _ = rgb;
    }
}

/// 隐藏原生边缘便签药丸并释放 DIB 像素内存。
pub fn hide_native_deck_pill() {
    #[cfg(windows)]
    {
        sys::native_deck_pill::hide();
    }
}

/// 抓屏瞬间同步隐藏或恢复原生边缘便签药丸（规避 Win10 HDR 黑条）。
pub fn set_native_deck_pill_hidden_for_capture(hidden: bool) {
    #[cfg(windows)]
    {
        sys::native_deck_pill::set_hidden_for_capture(hidden);
    }
    #[cfg(not(windows))]
    {
        let _ = hidden;
    }
}

/// 原生边缘便签静息药丸当前是否可见（任意线程可读）。
pub fn is_native_deck_pill_visible() -> bool {
    #[cfg(windows)]
    {
        sys::native_deck_pill::is_visible()
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// 原生边缘便签静息药丸当前活跃 DIB 像素字节数（隐藏时为 0）。
pub fn native_deck_pill_memory_bytes() -> u64 {
    #[cfg(windows)]
    {
        sys::native_deck_pill::memory_bytes()
    }
    #[cfg(not(windows))]
    {
        0
    }
}

// ───────────────────────── 原生灵动岛静息药丸（M3：零 WebView2 静息驻留） ─────────────────────────

/// 原生灵动岛静息药丸的伴随小圆泡（经典模式左右各最多 1 个）。
#[derive(Clone, Debug, PartialEq)]
pub struct NativeIslandOrbit {
    /// 0 = dot/status, 1 = media, 2 = weather, 3 = screentime, 4 = calendar, 5 = mic, 6 = awake
    pub icon_kind: u8,
    pub accent_rgb: (u8, u8, u8),
    pub label: String,
    /// 可选 20×20 预乘 BGRA 圆形专辑封面像素（1600 字节）
    pub art_bgra: Option<Vec<u8>>,
}

/// 原生灵动岛循环缺口条单槽规格。
#[derive(Clone, Debug, PartialEq)]
pub struct NativeIslandTickerSlot {
    pub key: String,
    /// 0 = clock, 1 = weather, 2 = screentime, 3 = media, 4 = calendar, 5 = system, 6 = year, 7 = input
    pub icon_kind: u8,
    pub label: String,
    pub accent_rgb: (u8, u8, u8),
    pub progress: Option<f32>,
}

/// 原生灵动岛静息药丸的渲染与定位规格。
#[derive(Clone, Debug, PartialEq)]
pub struct NativeIslandPillSpec {
    pub floating: bool,
    pub glass: bool,
    pub dark: bool,
    pub width_dp: f32,
    pub height_dp: f32,
    pub top_offset_dp: f32,
    pub is_ticker: bool,
    pub clock_text: String,
    pub left_orbit: Option<NativeIslandOrbit>,
    pub right_orbit: Option<NativeIslandOrbit>,
    pub ticker_slots: Vec<NativeIslandTickerSlot>,
    pub active_ticker_key: Option<String>,
    pub ticker_interval_sec: u32,
    pub focus_slot: Option<NativeIslandFocusSlot>,
    pub monitor_bounds: PhysicalRect,
    pub scale: f32,
    pub capturable: bool,
}

/// 原生灵动岛 1.2s 紧凑音量条规格（零 WebView2 唤醒）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct NativeIslandVolumeSpec {
    pub percent: u8,
    pub muted: bool,
}

/// 原生灵动岛静息药丸派发的交互事件。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum IslandPillEvent {
    Hover { x: i32, y: i32 },
    Click,
    RightClick,
    DragOver,
    TickerStepped { key: String },
}

/// 当前平台是否使用原生分层灵动岛静息药丸（Windows 启用，非 Windows 回退 WebView）。
pub fn uses_native_island_pill() -> bool {
    cfg!(windows)
}

/// 在 UI 线程显示（或原位刷新）原生灵动岛静息药丸；成功返回原生 HWND `Some(u64)`。
pub fn show_native_island_pill(
    spec: NativeIslandPillSpec,
    on_event: std::sync::Arc<dyn Fn(IslandPillEvent) + Send + Sync>,
) -> Option<u64> {
    #[cfg(windows)]
    {
        sys::native_island_pill::show(spec, on_event)
    }
    #[cfg(not(windows))]
    {
        let _ = (spec, on_event);
        None
    }
}

/// 更新已显示的原生灵动岛药丸（任意线程可调用，零 WebView2 唤醒）。
pub fn update_native_island_pill(spec: NativeIslandPillSpec) {
    #[cfg(windows)]
    {
        sys::native_island_pill::update(spec);
    }
    #[cfg(not(windows))]
    {
        let _ = spec;
    }
}

/// 在原生灵动岛药丸内显示 1.2s 紧凑音量条（任意线程可调用，零 WebView2 唤醒）。
pub fn show_native_island_volume(vol: NativeIslandVolumeSpec) {
    #[cfg(windows)]
    {
        sys::native_island_pill::show_volume(vol);
    }
    #[cfg(not(windows))]
    {
        let _ = vol;
    }
}

/// 隐藏原生灵动岛药丸并释放 DIB 像素内存。
pub fn hide_native_island_pill() {
    #[cfg(windows)]
    {
        sys::native_island_pill::hide();
    }
}

/// 抓屏瞬间同步隐藏或恢复原生灵动岛药丸（规避 Win10 HDR 黑条）。
pub fn set_native_island_pill_hidden_for_capture(hidden: bool) {
    #[cfg(windows)]
    {
        sys::native_island_pill::set_hidden_for_capture(hidden);
    }
    #[cfg(not(windows))]
    {
        let _ = hidden;
    }
}

/// 原生灵动岛静息药丸当前是否可见（任意线程可读）。
pub fn is_native_island_pill_visible() -> bool {
    #[cfg(windows)]
    {
        sys::native_island_pill::is_visible()
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// 在已显示的原生灵动岛静息药丸上触发 400ms 高光描边脉动（零 WebView2 唤醒）。
pub fn pulse_native_island_pill() -> bool {
    #[cfg(windows)]
    {
        sys::native_island_pill::pulse()
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// 原生灵动岛静息药丸当前活跃 DIB 像素字节数（隐藏时为 0）。
pub fn native_island_pill_memory_bytes() -> u64 {
    #[cfg(windows)]
    {
        sys::native_island_pill::memory_bytes()
    }
    #[cfg(not(windows))]
    {
        0
    }
}

/// 原生灵动岛静息药丸当前窗口在虚拟桌面上的物理像素矩形 `(x, y, w, h)`（隐藏时为 `None`）。
pub fn native_island_pill_rect() -> Option<(i32, i32, i32, i32)> {
    #[cfg(windows)]
    {
        sys::native_island_pill::current_screen_rect()
    }
    #[cfg(not(windows))]
    {
        None
    }
}

// ───────────────────────── 原生专注浮窗小组件（零 WebView2、固定宽胶囊） ─────────────────────────

/// 当前平台是否使用原生 Direct2D 专注浮窗小组件（Windows 启用，非 Windows 走 no-op）。
pub fn uses_native_focus_widget() -> bool {
    cfg!(windows)
}

/// 在 UI 线程显示（或原位刷新）原生专注浮窗小组件；成功返回原生 HWND `Some(u64)`。
pub fn native_focus_widget_show(
    spec: NativeFocusWidgetSpec,
    cb: std::sync::Arc<dyn Fn(FocusWidgetEvent) + Send + Sync>,
) -> Option<u64> {
    #[cfg(windows)]
    {
        sys::native_focus_widget::show(spec, cb)
    }
    #[cfg(not(windows))]
    {
        let _ = (spec, cb);
        None
    }
}

/// 更新已显示的原生专注浮窗小组件（任意线程可调用）。
pub fn native_focus_widget_update(spec: NativeFocusWidgetSpec) {
    #[cfg(windows)]
    {
        sys::native_focus_widget::update(spec);
    }
    #[cfg(not(windows))]
    {
        let _ = spec;
    }
}

/// 隐藏原生专注浮窗小组件并释放 DIB 像素内存（任意线程可调用）。
pub fn native_focus_widget_hide() {
    #[cfg(windows)]
    {
        sys::native_focus_widget::hide();
    }
}

/// 抓屏瞬间同步隐藏或恢复原生专注浮窗小组件（规避 Win10 HDR 黑条）。
pub fn native_focus_widget_set_capture_hidden(hidden: bool) {
    #[cfg(windows)]
    {
        sys::native_focus_widget::set_capture_hidden(hidden);
    }
    #[cfg(not(windows))]
    {
        let _ = hidden;
    }
}

/// 在已显示的原生专注浮窗小组件上触发 400ms 高光描边脉动（任意线程可调用）。
pub fn native_focus_widget_pulse() -> bool {
    #[cfg(windows)]
    {
        sys::native_focus_widget::pulse()
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// 原生专注浮窗小组件当前是否可见（任意线程可读）。
pub fn native_focus_widget_is_visible() -> bool {
    #[cfg(windows)]
    {
        sys::native_focus_widget::is_visible()
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// 原生专注浮窗小组件当前胶囊在虚拟桌面上的物理像素矩形 `(x, y, w, h)`（隐藏时为 `None`）。
pub fn native_focus_widget_rect() -> Option<(i32, i32, i32, i32)> {
    #[cfg(windows)]
    {
        sys::native_focus_widget::current_screen_rect()
    }
    #[cfg(not(windows))]
    {
        None
    }
}

/// 原生专注浮窗小组件当前活跃 DIB 像素字节数（隐藏时为 0）。
pub fn native_focus_widget_memory_bytes() -> u64 {
    #[cfg(windows)]
    {
        sys::native_focus_widget::memory_bytes()
    }
    #[cfg(not(windows))]
    {
        0
    }
}

/// 重新置顶当前可见的原生专注浮窗小组件（不抢焦点、不误显隐藏窗口）。
pub fn native_focus_widget_reassert_topmost() {
    #[cfg(windows)]
    {
        sys::native_focus_widget::reassert_topmost();
    }
}

/// 显示器拓扑或 DPI 变化后重新对齐原生专注浮窗小组件位置与像素尺寸。
pub fn native_focus_widget_reposition() {
    #[cfg(windows)]
    {
        sys::native_focus_widget::reposition();
    }
}

/// 播放柔和的原生专注倒计时完成提示音（非 Windows 或单测环境静默空操作）。
pub fn play_focus_chime() {
    #[cfg(all(windows, not(test)))]
    {
        sys::play_focus_chime();
    }
}

// ───────────────────────── 原生 Direct2D 截图选区层（M4：零 WebView2 选区冷启动） ─────────────────────────

/// 是否在当前平台启用原生 Direct2D 截图选区层（Windows = true，其余平台 = false）。
pub fn uses_native_capture() -> bool {
    cfg!(windows)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NativeCaptureFinishAction {
    Copy,
    Save,
    Pin,
    Ocr,
    Longshot,
}

#[derive(Clone, Debug)]
pub enum NativeCaptureOutcome {
    Cancel,
    Finish {
        monitor_id: MonitorId,
        /// 本屏局部物理坐标
        rect: PhysicalRect,
        /// 自由选区轮廓（本屏局部物理坐标）
        shape: Option<Vec<[f64; 2]>>,
        action: NativeCaptureFinishAction,
    },
    PinColor {
        monitor_id: MonitorId,
        /// 虚拟桌面全局物理坐标
        x: i32,
        y: i32,
        rgb: [u8; 3],
    },
    CopyColor {
        text: String,
    },
    HandoffEdit {
        monitor_id: MonitorId,
        /// 本屏局部物理坐标
        rect: PhysicalRect,
        /// 自由选区轮廓（本屏局部物理坐标）
        shape: Option<Vec<[f64; 2]>>,
    },
    /// Passive monitor clicked while another monitor is in WebView2 HandoffEdit/Editing
    RefocusActive,
}

pub struct NativeCaptureMonitorInput {
    pub info: MonitorInfo,
    pub image: std::sync::Arc<image::RgbaImage>,
    /// Backdrop HWND for Z-order pairing (placed directly below native capture HWND)
    pub backdrop_hwnd: Option<u64>,
}

pub struct NativeCaptureConfig {
    pub session_id: u64,
    pub focus_monitor: MonitorId,
    /// `"capture"` / `"normal"` | `"ocr"` | `"translate"` | `"record"` | `"longshot"`
    pub intent: String,
    pub ocr_instant: bool,
    pub smart_detect: bool,
    pub element_detect: bool,
    pub show_magnifier: bool,
    pub show_size: bool,
    pub snap_threshold: i32,
    pub mask_opacity: f32,
    pub ocr_mask_opacity: f32,
    /// `"none"` | `"cancel"` | `"exit"` | `"reselect"` | `"cancelSelection"`
    pub right_click_action: String,
    /// `"hex"` | `"rgb"` | `"hsl"`
    pub color_format: String,
    pub frame: crate::settings::FrameStyle,
    pub windows: Vec<WindowInfo>,
    pub monitors: Vec<NativeCaptureMonitorInput>,
}

pub mod native_capture {
    use super::*;

    pub fn start(
        cfg: NativeCaptureConfig,
        on_outcome: std::sync::Arc<dyn Fn(u64, NativeCaptureOutcome) + Send + Sync>,
    ) -> AppResult<()> {
        #[cfg(windows)]
        {
            sys::native_capture::start(cfg, on_outcome)
        }
        #[cfg(not(windows))]
        {
            let _ = (cfg, on_outcome);
            Err(crate::error::AppError::msg("当前平台不支持原生 Direct2D 截图层"))
        }
    }

    pub fn hide_monitor(monitor_id: MonitorId) {
        #[cfg(windows)]
        {
            sys::native_capture::hide_monitor(monitor_id);
        }
        #[cfg(not(windows))]
        {
            let _ = monitor_id;
        }
    }

    pub fn hide_all() {
        #[cfg(windows)]
        {
            sys::native_capture::hide_all();
        }
    }

    pub fn is_active() -> bool {
        #[cfg(windows)]
        {
            sys::native_capture::is_active()
        }
        #[cfg(not(windows))]
        {
            false
        }
    }

    /// Called when the user presses the capture hotkey again while native capture is active.
    pub fn handle_hotkey(intent: &str) {
        #[cfg(windows)]
        {
            sys::native_capture::handle_hotkey(intent);
        }
        #[cfg(not(windows))]
        {
            let _ = intent;
        }
    }

    pub fn memory_bytes() -> u64 {
        #[cfg(windows)]
        {
            sys::native_capture::memory_bytes()
        }
        #[cfg(not(windows))]
        {
            0
        }
    }
}
