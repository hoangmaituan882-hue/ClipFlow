//! 截图流程编排（规格 02）。
//!
//! 整条链路由 Rust 驱动，不经主窗口中转：
//!
//! 1. 热键回调 → 工作线程 `start`：记前台窗口 → 抓全部显示器 → 枚举窗口 → 建会话
//! 2. UI 线程：摆好预建的遮罩窗口，把冻结画面装进隐藏的原生底图层，给每个遮罩发
//!    `capture-session-start`
//! 3. 遮罩前端拉会话信息、画好压暗层，调 `capture_overlay_ready` → Rust 把底图和遮罩
//!    原子上屏（实测 4K 单屏热键到可见 ~70ms）
//! 4. 原始像素随后经 `shot:` 协议异步进 WebView（放大镜/取色/马赛克用），不在关键路径
//! 5. 用户完成 → `capture_finish`：裁剪 + 叠标注 → 复制/保存/贴图/识字/翻译/长截图

pub mod overlay;
pub mod record_prep;
pub mod region_translate;

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use image::RgbaImage;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_dialog::DialogExt;

use crate::error::{AppError, AppResult};
use crate::platform::{
    self, ClipboardPayload, MonitorId, MonitorInfo, PhysicalRect, WindowHandle, WindowInfo,
};
use crate::settings::CaptureSettings;
use crate::state::state;
use crate::{ai, events, imaging, library, longshot, ocr, pin, wm};

/// 每个窗口最多记这么多子控件（有的程序几千个，再多对框选没帮助，只拖慢）
const MAX_CHILDREN_PER_WINDOW: usize = 400;

/// 抓屏 + 枚举窗口最多等多久。正常几十毫秒，睡眠唤醒后头一次可能要一两秒；系统的抓屏服务卡住时
/// 会一直不返回 —— 不设上限的话"截图中"一直占着，之后每次热键都被当成重复按下忽略掉，截图彻底失灵
const GRAB_TIMEOUT: Duration = Duration::from_secs(8);

/// "截图中"占着、却没有会话（也不在抓屏）超过这么久，就是上一次没收干净（抓屏线程异常退出之类）
const STUCK_BUSY_AFTER: Duration = Duration::from_secs(15);

/// 会话还在、遮罩却一块都不在屏幕上超过这么久，就是上一次没收干净（遮罩页面被系统回收、前端异常之类）
const ORPHAN_SESSION_AFTER: Duration = Duration::from_secs(5);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CaptureIntent {
    Normal,
    Ocr,
    Longshot,
    Translate,
}

impl CaptureIntent {
    fn as_str(self) -> &'static str {
        match self {
            Self::Normal => "normal",
            Self::Ocr => "ocr",
            Self::Longshot => "longshot",
            Self::Translate => "translate",
        }
    }
}

pub struct MonitorShot {
    pub info: MonitorInfo,
    pub image: Arc<RgbaImage>,
}

pub struct Session {
    pub id: u64,
    pub(crate) intent: Mutex<CaptureIntent>,
    pub monitors: Vec<MonitorShot>,
    pub windows: Vec<WindowInfo>,
    pub previous: Option<WindowHandle>,
    pub source_app: Option<String>,
    pub cursor: Option<(i32, i32)>,
    pub started: Instant,
    shown: Mutex<HashSet<u64>>,
    /// 原生 D2D 选区完成后交接给 WebView2 编辑态的初始选区（显示器、本屏局部物理矩形、可选自由选区轮廓、交接时刻）
    handoff_selection: Mutex<Option<(MonitorId, PhysicalRect, Option<Vec<[f64; 2]>>, Instant)>>,
    /// 截图 / 录制中途用户自己打开了别的窗口（比如录制栏的"打开文件夹"）：结束时别把焦点还给
    /// 截图前的窗口，不然刚打开的访达窗口被压到后面，看着像被关掉了
    focus_moved: AtomicBool,
}

impl Session {
    /// 结束时要不要把焦点还给截图前的窗口
    fn restores_focus(&self) -> bool {
        !self.focus_moved.load(Ordering::SeqCst)
    }
    pub fn monitor(&self, id: MonitorId) -> Option<&MonitorShot> {
        self.monitors.iter().find(|m| m.info.id == id)
    }

    /// 键盘焦点给鼠标所在的屏；取不到鼠标就给主屏。
    fn focus_monitor(&self) -> Option<MonitorId> {
        self.cursor
            .and_then(|(x, y)| {
                self.monitors
                    .iter()
                    .find(|m| m.info.bounds.contains_point(x, y))
            })
            .or_else(|| self.monitors.iter().find(|m| m.info.is_primary))
            .or_else(|| self.monitors.first())
            .map(|m| m.info.id)
    }
}

#[derive(Default)]
pub struct CaptureState {
    current: Mutex<Option<Arc<Session>>>,
    /// 录制中又开的一次截图（录 DATO 自己的操作）：录制那个会话先放在这里，截图结束再放回 `current`
    outer: Mutex<Option<Arc<Session>>>,
    /// 截图/长截图进行中。热键再按一次直接忽略（规格 02 §3.9.1）
    busy: AtomicBool,
    /// `busy` 从什么时候开始占着（自愈判断用）
    busy_since: Mutex<Option<Instant>>,
    next_id: AtomicU64,
    /// 从主窗口按钮开始的截图：主窗口被收起来了（见 `stash_main`），截图结束（含录完 GIF / 长截图、
    /// 取消、失败）要放回来
    main_stashed: AtomicBool,
}

impl CaptureState {
    pub fn current(&self) -> Option<Arc<Session>> {
        self.current.lock().clone()
    }

    /// 截图 / 长截图进行中
    pub fn is_busy(&self) -> bool {
        self.busy.load(Ordering::SeqCst)
    }

    pub(crate) fn release_busy(&self) {
        *self.busy_since.lock() = None;
        self.busy.store(false, Ordering::SeqCst);
    }

    /// 占上"截图中"；已经占着就返回 false
    fn acquire_busy(&self) -> bool {
        if self.busy.swap(true, Ordering::SeqCst) {
            return false;
        }
        *self.busy_since.lock() = Some(Instant::now());
        true
    }

    /// 现在这次截图是录制中开的
    pub fn is_nested(&self) -> bool {
        self.outer.lock().is_some()
    }

    /// 用户在截图 / 录制中途打开了别的窗口：这次（连同录制中开的截图外面那次录制）结束时不抢焦点
    pub fn focus_moved_elsewhere(&self) {
        // 一把一把地拿，别同时握着两把锁（`end_session` 里是先 outer 后 current）
        let current = self.current.lock().clone();
        let outer = self.outer.lock().clone();
        for s in [current, outer].into_iter().flatten() {
            s.focus_moved.store(true, Ordering::SeqCst);
        }
    }

    fn take_main_stashed(&self) -> bool {
        self.main_stashed.swap(false, Ordering::SeqCst)
    }
}

/// 从主窗口的按钮开始截图：主窗口不能被拍进冻结的画面里。截图结束时 `restore_main` 放回来。
///
/// Windows 上不藏它，只是排除出抓屏：窗口原地不动，截完撤掉排除就行。藏起来再显示的话，碰上
/// 识字 / AI 窗口第一次建出来，主窗口的 Mica 会被画成浅色（侧边栏一片发白，属性却都对），
/// 要等别的事情触发重绘才恢复。macOS 上还是藏起来（新系统的抓屏不一定认"排除"）。
pub fn stash_main(app: &AppHandle) {
    let st = state(app);
    let Some(main) = tauri::Manager::get_webview_window(app, wm::MAIN) else {
        return;
    };
    if st.capture.is_busy() || !main.is_visible().unwrap_or(false) {
        return;
    }
    if cfg!(windows) {
        platform::set_exclude_from_capture(&main, true);
        // 排除在 DWM 下一帧合成时才生效
        std::thread::sleep(Duration::from_millis(50));
    } else {
        let _ = main.hide();
        // 等系统的收起动画走完
        std::thread::sleep(Duration::from_millis(220));
    }
    st.capture.main_stashed.store(true, Ordering::SeqCst);
}

/// 把 `stash_main` 收起的主窗口放回来。只能在 UI 线程调用。
/// macOS 上是重新显示：`focus` 时让它拿焦点（取消、复制、保存这类回到原处的结束方式），
/// 否则焦点还给这时的前台窗口（刚弹出来的贴图之类）。
fn restore_main(app: &AppHandle, focus: bool) {
    if !state(app).capture.take_main_stashed() {
        return;
    }
    if cfg!(windows) {
        if let Some(main) = tauri::Manager::get_webview_window(app, wm::MAIN) {
            platform::set_exclude_from_capture(&main, false);
        }
        return;
    }
    // 这期间用户把主窗口收进了程序坞：别给它还原出来
    if tauri::Manager::get_webview_window(app, wm::MAIN)
        .is_some_and(|w| w.is_minimized().unwrap_or(false))
    {
        return;
    }
    let mut front = (!focus).then(platform::foreground_window).flatten();
    // 前台还是刚藏起来的遮罩（识字、翻译这些，新窗口稍后才弹出来）：不还，焦点给一个看不见的窗口键盘就没地方去了
    overlay::for_each(app, |w| {
        if front.is_some_and(|f| platform::native_handle(w).is_ok_and(|h| h == f.0)) {
            front = None;
        }
    });
    wm::show_main(app, None);
    if let Some(front) = front {
        let _ = platform::focus_window(front);
    }
}

/// 统计当前活跃截图会话持有的原始屏幕冻结像素总字节数；无活跃会话时返回 0。
pub fn session_memory_bytes(app: &AppHandle) -> u64 {
    state(app).capture.current().map_or(0, |session| {
        session
            .monitors
            .iter()
            .map(|mon| mon.image.as_raw().len() as u64)
            .sum()
    })
}

pub fn image_id(session: u64, monitor: MonitorId) -> String {
    format!("cap-{session}-{}", monitor.0)
}

/// 热键 / 托盘入口。抓屏是重活，放工作线程。
pub fn trigger(app: &AppHandle, intent: CaptureIntent) {
    let st = state(app);
    recover_if_stuck(app);
    if st.capture.busy.load(Ordering::SeqCst) {
        // 录制中按截图热键：照常开一次截图，录制不停 —— 用 DATO 截图的过程也录进去。
        // 录制的控制条先让位，截完再回来（见 `end_session`）
        if crate::gif_record::is_active() && !st.capture.is_nested() {
            let app = app.clone();
            std::thread::spawn(move || {
                if let Err(err) = start(&app, intent, false, true) {
                    tracing::error!("录制中截图没开起来：{err}");
                    wm::toast(&app, "error", format!("截图失败：{err}"));
                }
            });
            return;
        }
        if let Some(session) = st.capture.current() {
            let handed_off = session.handoff_selection.lock().is_some();
            if !handed_off && platform::native_capture::is_active() {
                {
                    let mut active_intent = session.intent.lock();
                    if *active_intent != intent {
                        *active_intent = intent;
                    }
                }
                platform::native_capture::handle_hotkey(intent.as_str());
            } else {
                let _ = app.emit(events::CAPTURE_HOTKEY, intent);
            }
        }
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        if let Err(err) = start(&app, intent, false, false) {
            report_start_failure(&app, &err);
        }
    });
}

/// 截图没能开始。缺系统权限时光弹个提示不够：提示又小又短，而从主窗口点的截图，主窗口这时
/// 已经藏起来了，用户看到的就是"点了没反应"。把主窗口叫回来，停在设置页的"系统权限"上。
fn report_start_failure(app: &AppHandle, err: &AppError) {
    tracing::error!("启动截图失败：{err}");
    let ui_app = app.clone();
    let _ = app.run_on_main_thread(move || restore_main(&ui_app, true));
    if platform::permissions().screen_capture == Some(false) {
        wm::show_main(app, Some("settings:permissions"));
        wm::toast(
            app,
            "error",
            "还没有「屏幕录制」权限，请按设置页里的说明授权",
        );
    } else {
        wm::toast(app, "error", format!("截图失败：{err}"));
    }
}

/// 瞬间截屏：按下热键就抓整个桌面（带鼠标指针），让一碰就消失的弹窗、悬停提示来不及反应。
/// 抓完按设置：照常框选 / 直接复制整屏 / 直接保存整屏。
pub fn trigger_instant(app: &AppHandle) {
    recover_if_stuck(app);
    if state(app).capture.busy.load(Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        if let Err(err) = start(&app, CaptureIntent::Normal, true, false) {
            report_start_failure(&app, &err);
        }
    });
}

/// `nested`：录制中开的截图（录制占着截图的"忙"，不再抢；录制的会话先收到 `outer`）
fn start(app: &AppHandle, intent: CaptureIntent, instant: bool, nested: bool) -> AppResult<()> {
    let st = state(app);
    if !nested && !st.capture.acquire_busy() {
        tracing::debug!("已在截图中，忽略这次热键");
        return Ok(());
    }
    let started = Instant::now();
    // 提示条、划词按钮平时能被抓屏看到（给远程控制的对面看），抓屏之前先排除
    wm::conceal_all_floating(app);
    let previous = platform::foreground_window();
    let cursor = platform::cursor_position();
    let settings = st.settings.read().capture.clone();

    // 开着毛玻璃的面板先换成页面画的实心底（Windows 抓屏里系统背板的圆角裁剪不起作用），抓完换回来
    let glass = wm::GlassSnapshot::begin(app);
    // 边缘便签牌组不挂常驻 WDA_EXCLUDEFROMCAPTURE（Win10 HDR DXGI 下会把整块矩形截成黑条），
    // 抓屏瞬间藏一下、抓完立刻恢复
    let notes_guard = crate::notes::CaptureHideGuard::begin(app);
    let island_guard = crate::island::CaptureHideGuard::begin(app);
    let focus_guard = crate::focus::widget::CaptureHideGuard::begin(app);
    // 窗口和子控件跟抓屏并行枚举，而且必须赶在遮罩出现之前：Chromium 系浏览器发现自己
    // 被完全遮住会把网页内容区那个子窗口藏起来，遮罩一盖上就枚举不到了
    let grabbed = grab_with_timeout(&settings);
    drop(notes_guard);
    drop(island_guard);
    drop(focus_guard);
    drop(glass);
    let (shots, windows, grab_ms, enum_ms) = match grabbed {
        Some(grabbed) => grabbed,
        None => {
            tracing::error!(
                timeout_ms = GRAB_TIMEOUT.as_millis() as u64,
                "系统抓屏迟迟没有返回，放弃这次截图"
            );
            (
                Err(AppError::Capture(
                    "系统抓屏没有响应，请稍后再试；一直这样的话重启一下 DATO OCR".into(),
                )),
                Vec::new(),
                GRAB_TIMEOUT.as_millis() as u64,
                0,
            )
        }
    };
    let mut shots = match shots {
        Ok(shots) => shots,
        Err(err) => {
            if !nested {
                st.capture.release_busy();
                overlay::schedule_idle_cleanup_if_hidden(app);
            }
            return Err(err);
        }
    };
    if instant && settings.instant_cursor {
        for (info, image) in &mut shots {
            platform::draw_cursor(image, (info.bounds.x, info.bounds.y));
        }
    }
    if instant && settings.instant_action != "select" {
        // 不进遮罩：鼠标所在那块屏的整屏图直接复制 / 保存
        st.capture.release_busy();
        overlay::schedule_idle_cleanup_if_hidden(app);
        let (cx, cy) = cursor.unwrap_or((0, 0));
        let pick = shots
            .iter()
            .position(|(info, _)| info.bounds.contains_point(cx, cy))
            .unwrap_or(0);
        if pick >= shots.len() {
            return Err(AppError::msg("没有抓到屏幕"));
        }
        let (info, image) = shots.swap_remove(pick);
        let action = if settings.instant_action == "save" {
            FinishAction::Save
        } else {
            FinishAction::Copy
        };
        let source_app = previous.and_then(platform::app_info_of).map(|a| a.name);
        tracing::info!(action = %settings.instant_action, "瞬间截屏（整屏）");
        return perform(
            app,
            action,
            Arc::new(image),
            info.bounds,
            info.scale_factor,
            source_app,
            false,
        );
    }
    let capture_ms = started.elapsed().as_millis() as u64;
    if capture_ms > 100 * shots.len() as u64 {
        // 正常热态单屏 ~50ms。显著变慢通常是 GPU 状态丢了（驱动重置之类），留个痕迹
        // 抓屏和枚举窗口是并行的，分开记，看是哪个慢
        tracing::warn!(capture_ms, grab_ms, enum_ms, windows = windows.len(), "抓屏明显变慢");
    }

    let source_app = previous.and_then(platform::app_info_of).map(|a| a.name);

    let id = st.capture.next_id.fetch_add(1, Ordering::SeqCst) + 1;
    let monitors: Vec<MonitorShot> = shots
        .into_iter()
        .map(|(info, image)| {
            let image = Arc::new(image);
            st.images.put(image_id(id, info.id), image.clone());
            MonitorShot { info, image }
        })
        .collect();
    let session = Arc::new(Session {
        id,
        intent: Mutex::new(intent),
        monitors,
        windows,
        previous,
        source_app,
        cursor,
        started,
        shown: Mutex::new(HashSet::new()),
        handoff_selection: Mutex::new(None),
        focus_moved: AtomicBool::new(false),
    });
    {
        let mut current = st.capture.current.lock();
        if nested {
            *st.capture.outer.lock() = current.take();
            crate::gif_record::suspend_ui();
        }
        *current = Some(session.clone());
    }
    tracing::info!(session = id, ?intent, capture_ms, nested, "截图会话开始");

    let focus_monitor = session.focus_monitor();
    let use_native = !nested
        && platform::uses_native_capture()
        && focus_monitor.is_some_and(|fm| overlay::should_use_native_selection(app, fm));

    let ui_app = app.clone();
    let ui_session = session.clone();
    let ui_settings = settings.clone();
    app.run_on_main_thread(move || {
        let ids: Vec<MonitorId> = ui_session.monitors.iter().map(|m| m.info.id).collect();
        if use_native {
            if let Some(fm) = focus_monitor {
                platform::backdrop::retain(&ids);
                for m in &ui_session.monitors {
                    if let Err(err) = platform::backdrop::load(m.info.id, &m.image, m.info.bounds) {
                        tracing::error!(monitor = %m.info.id, "装载底图失败：{err}");
                    }
                }
                let current_intent = *ui_session.intent.lock();
                let frame = if matches!(current_intent, CaptureIntent::Ocr | CaptureIntent::Translate)
                {
                    ui_settings.ocr_frame.clone()
                } else {
                    ui_settings.frame.clone()
                };
                let cfg = platform::NativeCaptureConfig {
                    session_id: ui_session.id,
                    focus_monitor: fm,
                    intent: current_intent.as_str().to_string(),
                    ocr_instant: ui_settings.ocr_instant,
                    smart_detect: ui_settings.detect_windows,
                    element_detect: ui_settings.detect_child_windows,
                    show_magnifier: ui_settings.show_magnifier,
                    show_size: true,
                    snap_threshold: ui_settings.snap_threshold as i32,
                    mask_opacity: ui_settings.mask_opacity as f32,
                    ocr_mask_opacity: ui_settings.ocr_mask_opacity as f32,
                    right_click_action: ui_settings.right_click.clone(),
                    color_format: ui_settings.color_format.clone(),
                    frame,
                    windows: ui_session.windows.clone(),
                    monitors: ui_session
                        .monitors
                        .iter()
                        .map(|m| platform::NativeCaptureMonitorInput {
                            info: m.info.clone(),
                            image: m.image.clone(),
                            backdrop_hwnd: platform::backdrop::hwnd_u64(m.info.id),
                        })
                        .collect(),
                };
                let cb_app = ui_app.clone();
                let on_outcome: Arc<
                    dyn Fn(u64, platform::NativeCaptureOutcome) + Send + Sync,
                > = Arc::new(move |sid, outcome| {
                    handle_native_outcome(&cb_app, sid, outcome);
                });
                match platform::native_capture::start(cfg, on_outcome) {
                    Ok(()) => return,
                    Err(err) => {
                        tracing::warn!("启动原生 D2D 截图选区失败，回退 WebView2：{err}");
                        if launch_webview_overlays(&ui_app, &ui_session, nested, true) {
                            spawn_reemit_and_watchdog(&ui_app, ui_session.id, ids);
                        }
                        return;
                    }
                }
            }
        }
        if launch_webview_overlays(&ui_app, &ui_session, nested, false) {
            spawn_reemit_and_watchdog(&ui_app, ui_session.id, ids);
        }
    })?;
    Ok(())
}

fn launch_webview_overlays(
    ui_app: &AppHandle,
    ui_session: &Session,
    nested: bool,
    backdrop_loaded: bool,
) -> bool {
    if nested {
        // 录制时遮罩是鼠标穿透的，截图要收鼠标
        overlay::for_each(ui_app, |w| {
            let _ = w.set_ignore_cursor_events(false);
        });
    }
    let infos: Vec<MonitorInfo> = ui_session.monitors.iter().map(|m| m.info.clone()).collect();
    let focus_mon = ui_session.focus_monitor();
    if let Err(err) = overlay::arrange(ui_app, &infos, focus_mon) {
        tracing::error!("摆放遮罩失败：{err}");
        end_session(ui_app, ui_session.id, true);
        return false;
    }
    // 优先装载并通知鼠标所在屏，再处理其余副屏
    let mut ordered_shots: Vec<&MonitorShot> = ui_session.monitors.iter().collect();
    if let Some(fm) = focus_mon {
        ordered_shots.sort_by_key(|m| if m.info.id == fm { 0u8 } else { 1u8 });
    }
    for m in ordered_shots {
        if !backdrop_loaded {
            if let Err(err) = platform::backdrop::load(m.info.id, &m.image, m.info.bounds) {
                tracing::error!(monitor = %m.info.id, "装载底图失败：{err}");
            }
        }
        let label = overlay::label_for(m.info.id);
        let _ = ui_app.emit_to(
            label.as_str(),
            events::CAPTURE_SESSION_START,
            SessionStart {
                session_id: ui_session.id,
            },
        );
    }
    true
}

fn spawn_reemit_and_watchdog(app: &AppHandle, id: u64, expected: Vec<MonitorId>) {
    // 对刚从 TrySuspend 唤醒或按需新建的遮罩做有界重发，避免首帧事件在页面挂载/Resume 瞬间丢失
    let retry_app = app.clone();
    let retry_expected = expected.clone();
    std::thread::Builder::new()
        .name("capture-start-reemit".into())
        .spawn(move || {
            for delay_ms in [120u64, 320u64] {
                std::thread::sleep(Duration::from_millis(delay_ms));
                let st = state(&retry_app);
                let Some(session) = st.capture.current().filter(|s| s.id == id) else {
                    return;
                };
                let pending: Vec<MonitorId> = {
                    let shown = session.shown.lock();
                    retry_expected
                        .iter()
                        .copied()
                        .filter(|m| !shown.contains(&m.0))
                        .collect()
                };
                if pending.is_empty() {
                    return;
                }
                for m in pending {
                    let label = overlay::label_for(m);
                    let _ = retry_app.emit_to(
                        label.as_str(),
                        events::CAPTURE_SESSION_START,
                        SessionStart { session_id: id },
                    );
                }
            }
        })
        .ok();

    // 看门狗：遮罩迟迟不报到（页面没加载、网页进程没了、前端异常）就收回会话，
    // 否则之后每次热键都会被"已在截图中"挡掉，用户看到的是截图彻底失灵。
    // 只看"有没有一块报到"不够：多屏时别的屏好了、鼠标所在那块没好，用户眼前什么都没有，
    // 会话却一直挂着（远程桌面只看得到主屏时尤其如此）。所以鼠标所在那块没好就收回；
    // 没报到的遮罩页面重新加载，免得下次还是它
    let wd_app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(3000));
        let st = state(&wd_app);
        let Some(session) = st.capture.current().filter(|s| s.id == id) else {
            return;
        };
        let missing: Vec<MonitorId> = {
            let shown = session.shown.lock();
            expected
                .iter()
                .copied()
                .filter(|m| !shown.contains(&m.0))
                .collect()
        };
        if missing.is_empty() {
            return;
        }
        let handoff_mon = session
            .handoff_selection
            .lock()
            .as_ref()
            .map(|(m, _, _, _)| *m);
        let target_focus = handoff_mon.or_else(|| session.focus_monitor());
        let focus_missing = target_focus.is_none_or(|m| missing.contains(&m));
        let all_missing = missing.len() == expected.len();
        drop(session);
        tracing::error!(
            session = id,
            missing = ?missing.iter().map(|m| m.0).collect::<Vec<_>>(),
            focus_missing,
            "遮罩 3 秒内未就绪"
        );
        if focus_missing || all_missing {
            tracing::error!(session = id, "鼠标所在屏的遮罩没出来，取消本次截图");
            end_session(&wd_app, id, true);
            wm::toast(&wd_app, "error", "截图界面没准备好，已重新加载，请再截一次");
        }
        for monitor in missing {
            if let Some(window) = wd_app.get_webview_window(&overlay::label_for(monitor)) {
                crate::web_watch::restart(&window);
            }
        }
    });
}

fn handle_native_outcome(
    app: &AppHandle,
    session_id: u64,
    outcome: platform::NativeCaptureOutcome,
) {
    let Some(session) = state(app).capture.current().filter(|s| s.id == session_id) else {
        return;
    };
    match outcome {
        platform::NativeCaptureOutcome::Cancel => {
            end_session(app, session_id, true);
        }
        platform::NativeCaptureOutcome::CopyColor { text } => {
            match platform::clipboard_write(&ClipboardPayload::Text {
                text: text.clone(),
                html: None,
                rtf: None,
            }) {
                Ok(()) => wm::toast(app, "success", text),
                Err(err) => {
                    tracing::warn!("原生取色写入剪贴板失败：{err}");
                    wm::toast(app, "error", err.to_string());
                }
            }
        }
        platform::NativeCaptureOutcome::PinColor {
            monitor_id,
            x,
            y,
            rgb,
        } => {
            let Some(shot) = session.monitor(monitor_id) else {
                return;
            };
            match pin::create_color(app, rgb, (x, y), shot.info.scale_factor) {
                Ok(_) => end_session(app, session_id, true),
                Err(err) => {
                    tracing::error!("原生颜色贴图失败：{err}");
                    wm::toast(app, "error", err.to_string());
                }
            }
        }
        platform::NativeCaptureOutcome::Finish {
            monitor_id,
            rect,
            shape,
            action,
        } => {
            let mapped = match action {
                platform::NativeCaptureFinishAction::Copy => FinishAction::Copy,
                platform::NativeCaptureFinishAction::Save => FinishAction::Save,
                platform::NativeCaptureFinishAction::Pin => FinishAction::Pin,
                platform::NativeCaptureFinishAction::Ocr => FinishAction::Ocr,
                platform::NativeCaptureFinishAction::Longshot => FinishAction::Longshot,
            };
            let finish_app = app.clone();
            let meta = FinishMeta {
                session_id,
                monitor_id,
                rect,
                action: mapped,
                annotation_at: None,
                shape,
            };
            std::thread::spawn(move || {
                if let Err(err) = finish(&finish_app, meta, Vec::new()) {
                    tracing::error!("原生截图完成动作失败：{err}");
                    wm::toast(&finish_app, "error", err.to_string());
                }
            });
        }
        platform::NativeCaptureOutcome::RefocusActive => {
            let active_mon = session
                .handoff_selection
                .lock()
                .as_ref()
                .map(|(m, _, _, _)| *m);
            if let Some(mon) = active_mon {
                let ui_app = app.clone();
                let _ = app.run_on_main_thread(move || {
                    overlay::refocus(&ui_app, mon);
                });
            }
        }
        platform::NativeCaptureOutcome::HandoffEdit {
            monitor_id,
            rect,
            shape,
        } => {
            handoff_to_webview(app, session_id, monitor_id, rect, shape);
        }
    }
}

fn handoff_to_webview(
    app: &AppHandle,
    session_id: u64,
    monitor_id: MonitorId,
    rect: PhysicalRect,
    shape: Option<Vec<[f64; 2]>>,
) {
    let Some(session) = state(app).capture.current().filter(|s| s.id == session_id) else {
        return;
    };
    let Some(shot) = session.monitor(monitor_id) else {
        return;
    };
    *session.handoff_selection.lock() = Some((monitor_id, rect, shape, Instant::now()));
    let mon_info = shot.info.clone();
    let ui_app = app.clone();
    let _ = app.run_on_main_thread(move || {
        if !state(&ui_app)
            .capture
            .current()
            .is_some_and(|s| s.id == session_id)
        {
            return;
        }
        if let Err(err) = overlay::arrange_single(&ui_app, &mon_info) {
            tracing::error!(monitor = %monitor_id, "交接 WebView2 遮罩失败：{err}");
            end_session(&ui_app, session_id, true);
            wm::toast(&ui_app, "error", format!("截图编辑界面启动失败：{err}"));
            return;
        }
        let label = overlay::label_for(monitor_id);
        let _ = ui_app.emit_to(
            label.as_str(),
            events::CAPTURE_SESSION_START,
            SessionStart { session_id },
        );
        spawn_reemit_and_watchdog(&ui_app, session_id, vec![monitor_id]);
    });
}

type Grabbed = (
    AppResult<Vec<(MonitorInfo, RgbaImage)>>,
    Vec<WindowInfo>,
    u64,
    u64,
);

/// 抓全部显示器，同时枚举窗口和子控件（必须赶在遮罩出现之前，见 `start`）。放到单独的线程里做、
/// 最多等 `GRAB_TIMEOUT`：系统的抓屏服务卡住时这里会一直不返回，等不到就放弃（那个线程留着，
/// 哪天回来了结果直接丢掉），让上层收回"截图中"，下次热键还能再试。
fn grab_with_timeout(settings: &CaptureSettings) -> Option<Grabbed> {
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    let settings = settings.clone();
    std::thread::Builder::new()
        .name("capture-grab".into())
        .spawn(move || {
            #[cfg(debug_assertions)]
            {
                let hang = TEST_GRAB_HANG_MS.swap(0, Ordering::SeqCst);
                if hang > 0 {
                    tracing::info!(hang, "测试：这次抓屏故意卡住");
                    std::thread::sleep(Duration::from_millis(hang));
                }
            }
            let grabbed = std::thread::scope(|scope| {
                let windows = scope.spawn(|| {
                    let t = Instant::now();
                    let w = enumerate_for_detection(&settings);
                    (w, t.elapsed().as_millis() as u64)
                });
                let t = Instant::now();
                let shots = platform::capture_all();
                let grab_ms = t.elapsed().as_millis() as u64;
                let (windows, enum_ms) = windows.join().unwrap_or_default();
                (shots, windows, grab_ms, enum_ms)
            });
            let _ = tx.send(grabbed);
        })
        .ok()?;
    rx.recv_timeout(GRAB_TIMEOUT).ok()
}

/// 调试版：下一次抓屏故意卡这么多毫秒（模拟系统抓屏服务不响应，见 `watchdog::run_demo`）
#[cfg(debug_assertions)]
pub static TEST_GRAB_HANG_MS: AtomicU64 = AtomicU64::new(0);

/// 调试版：造出"没收干净"的状态（见 `watchdog::run_demo`）。
/// `busy`：占着"截图中"却没有会话（像抓屏线程异常退出那样）；
/// `shown`：把当前会话标成遮罩已上屏（实际并没有），像遮罩显示过、后来没报结束就没了那样
#[cfg(debug_assertions)]
pub fn test_simulate(app: &AppHandle, what: &str) {
    let st = state(app);
    match what {
        "busy" => {
            let _ = st.capture.acquire_busy();
        }
        "shown" => {
            if let Some(session) = st.capture.current() {
                let mut shown = session.shown.lock();
                for m in &session.monitors {
                    shown.insert(m.info.id.0);
                }
            }
        }
        _ => {}
    }
}

/// 上一次截图没收干净时把它收回来，免得之后每次热键都被"已在截图中"挡掉、截图彻底失灵。
/// 两种情况：
/// - "截图中"占着，却既没有会话、也过了抓屏能用的时间（抓屏线程异常退出之类）；
/// - 会话还在，遮罩却一块都不在屏幕上（遮罩页面被系统回收、前端出错没报结束之类）。
///
/// 长截图、录制、录制准备期间遮罩本来就可能不在前面，不动。热键 / 托盘入口调，在 UI 线程上。
fn recover_if_stuck(app: &AppHandle) {
    let st = state(app);
    if !st.capture.is_busy() || st.longshot.is_active() || crate::gif_record::is_active() {
        return;
    }
    let since = *st.capture.busy_since.lock();
    match st.capture.current() {
        None => {
            let stuck = since.is_some_and(|t| t.elapsed() >= STUCK_BUSY_AFTER);
            if stuck {
                tracing::warn!(
                    busy_ms = since.map_or(0, |t| t.elapsed().as_millis() as u64),
                    "上一次截图没收干净（没有会话却一直占着），收回"
                );
                st.capture.release_busy();
                overlay::schedule_idle_cleanup_if_hidden(app);
            }
        }
        Some(session) => {
            if st.capture.is_nested()
                || record_prep::is_active()
                || session.started.elapsed() < ORPHAN_SESSION_AFTER
            {
                return;
            }
            let handoff = session
                .handoff_selection
                .lock()
                .as_ref()
                .map(|(m, _, _, since)| (*m, *since));
            if let Some((_, since)) = handoff {
                if since.elapsed() < ORPHAN_SESSION_AFTER {
                    return;
                }
            }
            let visible = if let Some((handoff_mon, _)) = handoff {
                app.get_webview_window(&overlay::label_for(handoff_mon))
                    .is_some_and(|w| w.is_visible().unwrap_or(true))
            } else {
                let mut any_visible = platform::native_capture::is_active();
                overlay::for_each(app, |w| {
                    any_visible |= w.is_visible().unwrap_or(true);
                });
                any_visible
            };
            if !visible {
                tracing::warn!(
                    session = session.id,
                    age_ms = session.started.elapsed().as_millis() as u64,
                    "上一次截图的会话还在，遮罩却都不在屏幕上，收回"
                );
                // 直接在这里收：`end_session` 把藏遮罩、放回"截图中"排到 UI 线程上，
                // 这次热键紧接着就要用，等不到那一轮
                if let Some(s) = st.capture.current.lock().take_if(|s| s.id == session.id) {
                    st.images.remove_prefix(&format!("cap-{}-", s.id));
                }
                record_prep::leave(app, false);
                platform::native_capture::hide_all();
                overlay::hide_all(app);
                let _ = app.emit(events::CAPTURE_SESSION_END, ());
                restore_main(app, false);
                st.capture.release_busy();
            }
        }
    }
}

/// 自动框选用的窗口列表（按 Z 序）及各自的子控件。
fn enumerate_for_detection(settings: &CaptureSettings) -> Vec<WindowInfo> {
    if !settings.detect_windows {
        return Vec::new();
    }
    let mut windows = platform::enumerate_windows().unwrap_or_else(|err| {
        tracing::warn!("枚举窗口失败：{err}");
        Vec::new()
    });
    if settings.detect_child_windows {
        for w in &mut windows {
            let mut children = platform::enumerate_children(w.handle).unwrap_or_default();
            // 和窗口一样大（或更大）的子窗口没有区分意义，比如 Chromium 的 D3D 中间层
            children.retain(|c| c.area() < w.bounds.area());
            children.truncate(MAX_CHILDREN_PER_WINDOW);
            w.children = children;
        }
    }
    windows
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionStart {
    session_id: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    pub session_id: u64,
    pub intent: CaptureIntent,
    pub monitor: MonitorInfo,
    pub image_url_id: String,
    pub windows: Vec<WindowInfo>,
    /// 鼠标位置（本屏局部物理坐标）；不在本屏为 None
    pub cursor: Option<(i32, i32)>,
    pub has_focus: bool,
    /// 录制中开的截图：工具条上不放录制、长截图
    pub recording: bool,
    pub settings: CaptureSettings,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub initial_selection: Option<PhysicalRect>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub initial_shape: Option<Vec<[f64; 2]>>,
}

pub fn session_info(app: &AppHandle, monitor: MonitorId) -> AppResult<Option<SessionInfo>> {
    let st = state(app);
    let Some(session) = st.capture.current() else {
        return Ok(None);
    };
    let Some(shot) = session.monitor(monitor) else {
        return Ok(None);
    };
    let b = shot.info.bounds;
    let windows = session
        .windows
        .iter()
        .filter(|w| w.bounds.intersect(&b).is_some())
        .cloned()
        .collect();
    let settings = st.settings.read().capture.clone();
    let (handoff_mon, initial_selection, initial_shape) = {
        let handoff = session.handoff_selection.lock();
        match handoff.as_ref() {
            Some((m, rect, shape, _)) if *m == monitor => (Some(*m), Some(*rect), shape.clone()),
            Some((m, _, _, _)) => (Some(*m), None, None),
            None => (None, None, None),
        }
    };
    let intent = *session.intent.lock();
    Ok(Some(SessionInfo {
        session_id: session.id,
        intent,
        monitor: shot.info.clone(),
        image_url_id: image_id(session.id, monitor),
        windows,
        cursor: session
            .cursor
            .filter(|(x, y)| b.contains_point(*x, *y))
            .map(|(x, y)| (x - b.x, y - b.y)),
        has_focus: handoff_mon.or_else(|| session.focus_monitor()) == Some(monitor),
        recording: st.capture.is_nested(),
        settings,
        initial_selection,
        initial_shape,
    }))
}

/// 遮罩已画好压暗层 → 和底图一起上屏（仅在 `show_with_backdrop` 真正成功后登记 `shown`，避免失败被看门狗误判为已显示）。
pub fn overlay_ready(app: &AppHandle, session_id: u64, monitor: MonitorId) -> AppResult<()> {
    let st = state(app);
    let Some(session) = st.capture.current().filter(|s| s.id == session_id) else {
        return Ok(());
    };
    if session.shown.lock().contains(&monitor.0) {
        return Ok(());
    }
    let focus_monitor = session
        .handoff_selection
        .lock()
        .as_ref()
        .map(|(m, _, _, _)| *m)
        .or_else(|| session.focus_monitor());
    let focus = focus_monitor == Some(monitor);
    let elapsed = session.started.elapsed().as_millis() as u64;
    let ui_app = app.clone();
    app.run_on_main_thread(move || {
        // 回到 UI 线程复核会话仍是同一 session 且尚未上屏
        let st_ui = state(&ui_app);
        let Some(live_session) = st_ui.capture.current().filter(|s| s.id == session_id) else {
            return;
        };
        if live_session.shown.lock().contains(&monitor.0) {
            return;
        }
        match overlay::show_with_backdrop(&ui_app, monitor, focus) {
            Ok(()) => {
                // 同一 UI 线程帧内隐藏本屏原生选区窗口，实现零闪烁原子交接
                platform::native_capture::hide_monitor(monitor);
                let focused_shown = {
                    let mut shown = live_session.shown.lock();
                    shown.insert(monitor.0);
                    focus_monitor.filter(|m| !focus && shown.contains(&m.0))
                };
                // 多块屏：别的屏的遮罩后显示时会把键盘焦点带走，鼠标所在那块的遮罩把焦点还回去
                if let Some(m) = focused_shown {
                    overlay::refocus(&ui_app, m);
                }
                tracing::info!(session = session_id, %monitor, hotkey_to_visible_ms = elapsed, "遮罩可见");
            }
            Err(err) => {
                tracing::error!(%monitor, "遮罩上屏失败：{err}");
            }
        }
    })?;
    Ok(())
}

/// 结束会话：藏遮罩、释放像素、可选地把焦点还给截图前的窗口。
pub fn end_session(app: &AppHandle, session_id: u64, restore_focus: bool) {
    let st = state(app);
    // 录制中开的截图还没结束，录制先结束了：录制的会话收掉就行，遮罩还归这次截图用
    {
        let mut outer = st.capture.outer.lock();
        if outer.as_ref().is_some_and(|s| s.id == session_id) {
            *outer = None;
            st.images.remove_prefix(&format!("cap-{session_id}-"));
            return;
        }
    }
    let session = {
        let mut current = st.capture.current.lock();
        match current.as_ref() {
            Some(s) if s.id == session_id => current.take(),
            _ => None,
        }
    };
    let Some(session) = session else { return };
    let restore_focus = restore_focus && session.restores_focus();
    record_prep::leave(app, false);
    st.images.remove_prefix(&format!("cap-{session_id}-"));
    // 录制中开的截图结束了：会话、遮罩都还给录制，录制的控制条回来
    if let Some(outer) = st.capture.outer.lock().take() {
        if crate::gif_record::is_active() {
            *st.capture.current.lock() = Some(outer);
            let ui_app = app.clone();
            let previous = session.previous;
            let _ = app.run_on_main_thread(move || {
                let _ = ui_app.emit(events::CAPTURE_SESSION_END, ());
                crate::gif_record::resume_ui(&ui_app);
                if restore_focus {
                    if let Some(prev) = previous {
                        let _ = platform::focus_window(prev);
                    }
                }
            });
            return;
        }
    }
    let ui_app = app.clone();
    let previous = session.previous;
    let _ = app.run_on_main_thread(move || {
        platform::native_capture::hide_all();
        overlay::hide_all(&ui_app);
        let _ = ui_app.emit(events::CAPTURE_SESSION_END, ());
        if restore_focus {
            if let Some(prev) = previous {
                let _ = platform::focus_window(prev);
            }
        }
        restore_main(&ui_app, restore_focus);
        state(&ui_app).capture.release_busy();
    });
}

/// 取消正在进行的截图 / 长截图（命令行 `--action=cancel`，脚本和自动化测试用）。
pub fn cancel_current(app: &AppHandle) {
    if state(app).longshot.is_active() {
        longshot::abort(app);
    } else if let Some(session) = state(app).capture.current() {
        end_session(app, session.id, true);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FinishAction {
    Copy,
    Save,
    Pin,
    Ocr,
    Translate,
    Longshot,
    /// 带着截图问 AI
    Ai,
    /// 录制选区为 GIF
    Gif,
    /// 录制选区为视频（MP4）
    Video,
    /// 录制选区，格式按设置（录制栏里选的 MP4 / GIF / APNG）
    Record,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FinishMeta {
    pub session_id: u64,
    pub monitor_id: MonitorId,
    /// 本屏局部物理坐标
    pub rect: PhysicalRect,
    pub action: FinishAction,
    /// 标注层 PNG 左上角（本屏局部物理坐标）；没有标注时为 None
    pub annotation_at: Option<(i32, i32)>,
    /// 自由选区的轮廓（本屏局部物理坐标）；`rect` 是它的外接矩形。轮廓以外截出来是透明的
    #[serde(default)]
    pub shape: Option<Vec<[f64; 2]>>,
}

pub fn finish(app: &AppHandle, meta: FinishMeta, annotation_png: Vec<u8>) -> AppResult<()> {
    let st = state(app);
    let session = st
        .capture
        .current()
        .filter(|s| s.id == meta.session_id)
        .ok_or_else(|| AppError::msg("截图会话已结束"))?;
    let shot = session
        .monitor(meta.monitor_id)
        .ok_or_else(|| AppError::msg("显示器不存在"))?;
    if meta.rect.is_empty() {
        return Err(AppError::msg("选区为空"));
    }
    let monitor = shot.info.clone();
    let global = PhysicalRect::new(
        monitor.bounds.x + meta.rect.x,
        monitor.bounds.y + meta.rect.y,
        meta.rect.width,
        meta.rect.height,
    );

    // 录制中开的截图：不能再开长截图、再录一段（遮罩、抓屏都占着）
    if st.capture.is_nested()
        && matches!(
            meta.action,
            FinishAction::Longshot | FinishAction::Gif | FinishAction::Video | FinishAction::Record
        )
    {
        return Err(AppError::msg("正在录制，先停下录制再用这个"));
    }
    if meta.action == FinishAction::Longshot {
        return longshot::start(app, session.clone(), monitor, global);
    }
    if matches!(
        meta.action,
        FinishAction::Gif | FinishAction::Video | FinishAction::Record
    ) {
        let format = match meta.action {
            FinishAction::Gif => crate::gif_record::RecordFormat::Gif,
            FinishAction::Video => crate::gif_record::RecordFormat::Mp4,
            _ => crate::gif_record::RecordFormat::parse(&st.settings.read().record.format),
        };
        return crate::gif_record::start(app, session.clone(), monitor, global, format);
    }

    let mut image = imaging::crop_opaque(&shot.image, meta.rect)?;
    let annotated = meta.annotation_at.is_some() && !annotation_png.is_empty();
    if let Some((ax, ay)) = meta.annotation_at.filter(|_| annotated) {
        imaging::composite_png(
            &mut image,
            &annotation_png,
            i64::from(ax - meta.rect.x),
            i64::from(ay - meta.rect.y),
        )?;
    }
    if let Some(shape) = meta.shape.as_ref().filter(|s| s.len() >= 3) {
        let (ox, oy) = (f64::from(meta.rect.x), f64::from(meta.rect.y));
        let local: Vec<[f64; 2]> = shape.iter().map(|[x, y]| [x - ox, y - oy]).collect();
        imaging::mask_polygon(&mut image, &local);
    }
    let source_app = session.source_app.clone();
    if meta.action == FinishAction::Pin {
        // 贴图：遮罩先留着，等贴图窗口把图画出来再收（见 `pin::create`）。先收的话选区那块画面
        // 会消失两三百毫秒再冒出来，看着像跳了一下
        let image = Arc::new(image);
        let (end_app, session_id) = (app.clone(), session.id);
        pin::create(
            app,
            image.clone(),
            (global.x, global.y),
            monitor.scale_factor,
            Some(Box::new(move || end_session(&end_app, session_id, false))),
        )?;
        if st.settings.read().capture.save_to_library {
            let app = app.clone();
            std::thread::spawn(move || {
                if let Err(err) = library::add(&app, &image, "normal", source_app, annotated) {
                    tracing::warn!("写入截图库失败：{err}");
                }
            });
        }
        return Ok(());
    }
    let restore = matches!(meta.action, FinishAction::Copy | FinishAction::Save);
    end_session(app, session.id, restore);

    let image = Arc::new(image);
    let app = app.clone();
    std::thread::spawn(move || {
        if let Err(err) = perform(
            &app,
            meta.action,
            image,
            global,
            monitor.scale_factor,
            source_app,
            annotated,
        ) {
            tracing::error!("截图完成动作失败：{err}");
            wm::toast(&app, "error", err.to_string());
        }
    });
    Ok(())
}

pub(crate) fn perform(
    app: &AppHandle,
    action: FinishAction,
    image: Arc<RgbaImage>,
    at: PhysicalRect,
    scale: f64,
    source_app: Option<String>,
    annotated: bool,
) -> AppResult<()> {
    let st = state(app);
    let settings = st.settings.read().capture.clone();
    // 截图库写入（PNG 编码 + 缩略图）放在用户可感知的动作之后，别拖慢"复制"
    let add_to_library = || -> Option<i64> {
        if !settings.save_to_library {
            return None;
        }
        library::add(app, &image, "normal", source_app.clone(), annotated)
            .map_err(|err| tracing::warn!("写入截图库失败：{err}"))
            .ok()
    };
    match action {
        FinishAction::Copy => {
            // 自由选区有透明的部分：另外写一份 PNG，粘贴到支持透明的程序里还是那个形状
            let png = if imaging::has_alpha(&image) {
                Some(imaging::encode_png(&image)?)
            } else {
                None
            };
            platform::clipboard_write(&ClipboardPayload::Image {
                image: (*image).clone(),
                png,
            })?;
            if settings.finish_action == "copyAndSave" {
                let path = auto_save_path(&settings, &st.paths)?;
                write_image_file(&image, &path, &settings)?;
                wm::toast(app, "success", "已复制并保存");
            } else {
                wm::toast(app, "success", "已复制到剪贴板");
            }
            add_to_library();
        }
        FinishAction::Save => {
            add_to_library();
            if let Some(path) = ask_save_path(app, &settings)? {
                write_image_file(&image, &path, &settings)?;
                wm::toast(app, "success", "已保存");
            }
        }
        FinishAction::Pin => {
            pin::create(app, image.clone(), (at.x, at.y), scale, None)?;
            add_to_library();
        }
        FinishAction::Ocr | FinishAction::Translate => {
            let shot_id = add_to_library();
            ocr::open_job(
                app,
                (*image).clone(),
                shot_id,
                action == FinishAction::Translate,
            )?;
        }
        FinishAction::Ai => {
            let attached = ai::store_image(app, image.clone());
            ai::open_window(
                app,
                ai::AiContext {
                    images: vec![attached],
                    source: "capture".into(),
                    ..Default::default()
                },
            );
            add_to_library();
        }
        FinishAction::Longshot | FinishAction::Gif | FinishAction::Video | FinishAction::Record => {
        }
    }
    Ok(())
}

pub fn save_directory(
    settings: &CaptureSettings,
    paths: &crate::paths::AppPaths,
) -> std::path::PathBuf {
    if let Some(custom) = settings
        .save_directory
        .as_ref()
        .map(|d| d.trim())
        .filter(|d| !d.is_empty())
    {
        return std::path::PathBuf::from(custom);
    }
    if crate::paths::portable_dir().is_some() {
        return paths.root().join("exports");
    }
    platform::pictures_dir()
        .map(|p| p.join(SAVE_DIR_NAME))
        .unwrap_or_else(|| std::env::temp_dir().join(SAVE_DIR_NAME))
}

/// 默认保存位置：图片\ClipFlow
const SAVE_DIR_NAME: &str = "ClipFlow";
/// 旧品牌名保存文件夹，新的在前
const LEGACY_SAVE_DIR_NAMES: &[&str] = &["DATO OCR", "DATO COR"];

/// 品牌改名后，安装版且使用默认保存位置的用户：把旧的"图片\DATO OCR"或"图片\DATO COR"文件夹改名成"图片\ClipFlow"。
/// 便携版绝不触碰系统图片目录。改不了名（文件被占用之类）就算了，新截图存到新文件夹，旧的不动。启动时调一次。
pub fn migrate_save_directory(settings: &CaptureSettings) {
    if settings
        .save_directory
        .as_ref()
        .is_some_and(|d| !d.trim().is_empty())
        || crate::paths::portable_dir().is_some()
    {
        return;
    }
    let Some(pictures) = platform::pictures_dir() else {
        return;
    };
    let new = pictures.join(SAVE_DIR_NAME);
    if new.exists() {
        return;
    }
    let Some(old) = LEGACY_SAVE_DIR_NAMES
        .iter()
        .map(|name| pictures.join(name))
        .find(|p| p.is_dir())
    else {
        return;
    };
    match std::fs::rename(&old, &new) {
        Ok(()) => {
            tracing::info!(from = %old.display(), to = %new.display(), "默认保存文件夹跟着品牌改名")
        }
        Err(err) => tracing::warn!("默认保存文件夹改名失败，旧截图留在原处：{err}"),
    }
}

pub fn file_name(settings: &CaptureSettings) -> String {
    let now = chrono::Local::now();
    let name = settings
        .file_name_template
        .replace("{yyyy}", &now.format("%Y").to_string())
        .replace("{MM}", &now.format("%m").to_string())
        .replace("{dd}", &now.format("%d").to_string())
        .replace("{HH}", &now.format("%H").to_string())
        .replace("{mm}", &now.format("%M").to_string())
        .replace("{ss}", &now.format("%S").to_string());
    let clean: String = name
        .chars()
        .map(|c| if "\\/:*?\"<>|".contains(c) { '_' } else { c })
        .collect();
    let ext = if settings.image_format == "jpg" {
        "jpg"
    } else {
        "png"
    };
    format!("{clean}.{ext}")
}

fn auto_save_path(
    settings: &CaptureSettings,
    paths: &crate::paths::AppPaths,
) -> AppResult<std::path::PathBuf> {
    let dir = save_directory(settings, paths);
    std::fs::create_dir_all(&dir)?;
    let mut path = dir.join(file_name(settings));
    let mut n = 1;
    while path.exists() {
        let stem = path
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default();
        let ext = path
            .extension()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default();
        path = dir.join(format!(
            "{}_{n}.{ext}",
            stem.trim_end_matches(|c: char| c.is_ascii_digit() || c == '_')
        ));
        n += 1;
    }
    Ok(path)
}

pub fn ask_save_path(
    app: &AppHandle,
    settings: &CaptureSettings,
) -> AppResult<Option<std::path::PathBuf>> {
    let dir = save_directory(settings, &state(app).paths);
    let _ = std::fs::create_dir_all(&dir);
    let picked = app
        .dialog()
        .file()
        .set_title("保存截图")
        .set_directory(&dir)
        .set_file_name(file_name(settings))
        .add_filter("PNG 图片", &["png"])
        .add_filter("JPEG 图片", &["jpg", "jpeg"])
        .blocking_save_file();
    Ok(picked.and_then(|p| p.into_path().ok()))
}

pub fn write_image_file(
    image: &RgbaImage,
    path: &std::path::Path,
    settings: &CaptureSettings,
) -> AppResult<()> {
    let ext = path
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let bytes = if ext == "jpg" || ext == "jpeg" {
        imaging::encode_jpeg(image, settings.jpg_quality)?
    } else {
        imaging::encode_png(image)?
    };
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, bytes)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_name_template_and_sanitizing() {
        let mut s = CaptureSettings {
            file_name_template: "shot:{yyyy}".into(),
            ..Default::default()
        };
        let name = file_name(&s);
        assert!(name.starts_with("shot_20"));
        assert!(name.ends_with(".png"));
        s.image_format = "jpg".into();
        assert!(file_name(&s).ends_with(".jpg"));
    }
}
