//! 原生 Direct2D 截图选区层（Windows 专属，零 WebView2 首帧冷启动）。
//!
//! 每块显示器一枚不透明 `WS_POPUP` 顶层窗口 + 硬件 `ID2D1HwndRenderTarget`（96 DPI 1:1 物理像素），
//! 承载悬停智能框选（窗口 / 子控件 / 异步节流 UIA）、滚轮切层级、6× 放大镜取色/贴色、
//! 矩形吸附拖选与 `Alt + 拖动` 自由套索；确认编辑后无缝移交 `capture-{M}` WebView2。
//!
//! 安全铁律：`CheckoutGuard`（`Option::take()` + `IN_USE` + `reconcile`）确保零 `RefCell` 借用跨
//! Win32/D2D/回调；`hide_monitor()`/`hide_all()` 立即释放 `ID2D1Bitmap` 与 `ID2D1HwndRenderTarget`（0 VRAM）。

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant};

use image::RgbaImage;
use parking_lot::Mutex;
use windows::core::{w, Error as WinError, PCWSTR};
use windows::Win32::Foundation::{D2DERR_RECREATE_TARGET, HINSTANCE, HWND, LPARAM, LRESULT, POINT, WPARAM};
use windows::Win32::Graphics::Direct2D::{D2D1CreateFactory, ID2D1Bitmap, ID2D1Factory, ID2D1HwndRenderTarget, D2D1_FACTORY_TYPE_SINGLE_THREADED};
use windows::Win32::Graphics::DirectWrite::IDWriteFactory;
use windows::Win32::Graphics::Gdi::{BeginPaint, EndPaint, InvalidateRect, ValidateRect, PAINTSTRUCT};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetCapture, GetKeyState, ReleaseCapture, SetCapture, VIRTUAL_KEY, VK_A, VK_C, VK_CONTROL,
    VK_ESCAPE, VK_F4, VK_MENU, VK_P, VK_RETURN, VK_S, VK_SHIFT,
};
use windows::Win32::UI::WindowsAndMessaging::{
    BeginDeferWindowPos, CreateWindowExW, DefWindowProcW, DeferWindowPos, DestroyWindow,
    EndDeferWindowPos, GetCursorPos, IsWindow, LoadCursorW, PostMessageW, RegisterClassExW,
    SetCursor, SetWindowDisplayAffinity, SetWindowPos, ShowWindow, CS_DBLCLKS, HTCLIENT,
    HWND_TOPMOST, IDC_ARROW, IDC_CROSS, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER,
    SWP_SHOWWINDOW, SW_HIDE, WDA_EXCLUDEFROMCAPTURE, WDA_NONE, WM_APP, WM_CAPTURECHANGED,
    WM_CLOSE, WM_ERASEBKGND, WM_KEYDOWN, WM_LBUTTONDBLCLK, WM_LBUTTONDOWN, WM_LBUTTONUP,
    WM_MOUSEMOVE, WM_MOUSEWHEEL, WM_NCDESTROY, WM_PAINT, WM_RBUTTONUP, WM_SETCURSOR,
    WM_SYSKEYDOWN, WM_SYSKEYUP, WNDCLASSEXW, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_POPUP,
};
use windows_numerics::Matrix3x2;

use super::native_capture_draw::{
    bounds_of_points, build_snap_lines, clamp_rect, create_hwnd_target, draw_capture_frame,
    format_color, hit_test_window_stack, hit_test_with_uia, is_text_intent, rect_from_points,
    sample_rgb, snap_rect, upload_frozen_bitmap, DrawMonitorView, DrawStyleCfg, SnapEdges,
    SnapLines, UiaWindowCache,
};
use super::native_hud::ensure_dwrite;
use super::util::{handle_of, hwnd as to_hwnd};
use crate::error::{AppError, AppResult};
use crate::platform::{MonitorId, MonitorInfo, NativeCaptureConfig, NativeCaptureFinishAction, NativeCaptureOutcome, PhysicalRect, UiElement, WindowHandle};

const CLASS_NAME: PCWSTR = w!("DatoNativeCapture");
const WM_APP_UIA_RESULT: u32 = WM_APP + 31;
const WM_APP_HIDE_MONITOR: u32 = WM_APP + 32;
const WM_APP_HIDE_ALL: u32 = WM_APP + 33;
const WM_APP_HOTKEY: u32 = WM_APP + 34;
const DRAG_THRESHOLD_DP: f32 = 4.0;
const UIA_THROTTLE: Duration = Duration::from_millis(40);
const UIA_CACHE_LIMIT: usize = 2048;
const WHEEL_STEP: i32 = 60;
type OutcomeCallback = Arc<dyn Fn(u64, NativeCaptureOutcome) + Send + Sync>;
type PendingDispatch = (u64, OutcomeCallback, NativeCaptureOutcome);
#[derive(Default)]
struct PendingQueue { hide_monitors: Vec<MonitorId>, hotkey: Option<String>, uia: Vec<UiaResult> }

static ACTIVE: AtomicBool = AtomicBool::new(false);
static LIVE_BYTES: AtomicU64 = AtomicU64::new(0);
static SESSION_GEN: AtomicU64 = AtomicU64::new(0);
static PENDING_HIDE_ALL_GEN: AtomicU64 = AtomicU64::new(0);
static WAKE_HWND: AtomicU64 = AtomicU64::new(0);
static OWNER_TID: AtomicU32 = AtomicU32::new(0);
static PENDING: OnceLock<Mutex<PendingQueue>> = OnceLock::new();
fn pending() -> &'static Mutex<PendingQueue> { PENDING.get_or_init(|| Mutex::new(PendingQueue::default())) }

thread_local! {
    static RUNTIME: RefCell<Option<CaptureRuntime>> = const { RefCell::new(None) };
    static IN_USE: Cell<bool> = const { Cell::new(false) };
}

struct CheckoutGuard { rt: Option<CaptureRuntime>, dispatches: Vec<PendingDispatch> }

impl CheckoutGuard {
    fn enter() -> Option<Self> {
        if IN_USE.try_with(|f| f.replace(true)).unwrap_or(true) { return None; }
        let rt = RUNTIME.try_with(|s| s.try_borrow_mut().ok()?.take()).ok().flatten();
        Some(Self { rt, dispatches: Vec::new() })
    }
    fn ensure_runtime(&mut self) -> AppResult<&mut CaptureRuntime> {
        if self.rt.is_none() { self.rt = Some(CaptureRuntime::new()?); }
        self.rt.as_mut().ok_or_else(|| AppError::msg("原生截图运行时初始化失败"))
    }
    fn reconcile(&mut self) {
        let Some(rt) = self.rt.as_mut() else { return };
        for _ in 0..8 {
            let pg = PENDING_HIDE_ALL_GEN.load(Ordering::SeqCst);
            if pg != 0 && rt.session.as_ref().is_none_or(|s| pg >= s.gen) {
                if PENDING_HIDE_ALL_GEN.compare_exchange(pg, 0, Ordering::SeqCst, Ordering::SeqCst).is_ok() { rt.hide_all_inner(); }
                continue;
            }
            let (monitors, uia, hotkey) = {
                let mut q = pending().lock();
                (std::mem::take(&mut q.hide_monitors), std::mem::take(&mut q.uia), q.hotkey.take())
            };
            let mut progressed = false;
            if !monitors.is_empty() { for id in monitors { rt.hide_monitor_inner(id); } progressed = true; }
            if !uia.is_empty() { rt.apply_uia_results(uia); progressed = true; }
            if let Some(intent) = hotkey {
                if let Some(d) = rt.handle_hotkey_inner(&intent) { self.dispatches.push(d); }
                progressed = true;
            }
            if !progressed { break; }
        }
    }
}

impl Drop for CheckoutGuard {
    fn drop(&mut self) {
        if let Some(rt) = self.rt.take() {
            let _ = RUNTIME.try_with(|s| { if let Ok(mut slot) = s.try_borrow_mut() { *slot = Some(rt); } });
        }
        let _ = IN_USE.try_with(|f| f.set(false));
    }
}

fn dispatch_all(items: Vec<PendingDispatch>) { for (sid, cb, out) in items { cb(sid, out); } }

// ───────────────────────── 异步节流 UIA 后台派发器 ─────────────────────────

struct UiaRequest { gen: u64, session_id: u64, monitor_id: MonitorId, hwnd_u64: u64, window: WindowHandle, gx: i32, gy: i32, want_near: bool }
struct UiaResult { gen: u64, session_id: u64, monitor_id: MonitorId, window: WindowHandle, elements: Vec<UiElement> }
struct UiaDispatcher { latest: StdMutex<Option<UiaRequest>>, cv: Condvar }

fn enqueue_uia(mut req: UiaRequest) {
    static WORKER: OnceLock<Arc<UiaDispatcher>> = OnceLock::new();
    let q = WORKER.get_or_init(|| {
        let q = Arc::new(UiaDispatcher { latest: StdMutex::new(None), cv: Condvar::new() });
        let wq = Arc::clone(&q);
        let _ = std::thread::Builder::new().name("native-capture-uia".into()).spawn(move || loop {
            let req = {
                let Ok(mut g) = wq.latest.lock() else { return };
                loop {
                    if let Some(r) = g.take() { break r; }
                    match wq.cv.wait(g) { Ok(ng) => g = ng, Err(_) => return }
                }
            };
            if SESSION_GEN.load(Ordering::SeqCst) != req.gen { continue; }
            if let Ok(list) = super::elements::elements_at(req.window, req.gx, req.gy) {
                if SESSION_GEN.load(Ordering::SeqCst) == req.gen && !list.is_empty() { push_uia(&req, list); }
            }
            if req.want_near && SESSION_GEN.load(Ordering::SeqCst) == req.gen {
                if let Ok(near) = super::elements::elements_near(req.window, req.gx, req.gy) {
                    if SESSION_GEN.load(Ordering::SeqCst) == req.gen && !near.is_empty() { push_uia(&req, near); }
                }
            }
        });
        q
    });
    if let Ok(mut slot) = q.latest.lock() {
        if let Some(prev) = slot.as_ref().filter(|p| p.gen == req.gen && p.window == req.window) { req.want_near |= prev.want_near; }
        *slot = Some(req); q.cv.notify_one();
    }
}

fn push_uia(req: &UiaRequest, elements: Vec<UiElement>) {
    pending().lock().uia.push(UiaResult { gen: req.gen, session_id: req.session_id, monitor_id: req.monitor_id, window: req.window, elements });
    // SAFETY: 跨线程安全投递自定义消息唤醒 UI 线程刷新 UIA 候选框。
    if req.hwnd_u64 != 0 { unsafe { let _ = PostMessageW(Some(to_hwnd(req.hwnd_u64)), WM_APP_UIA_RESULT, WPARAM(0), LPARAM(0)); } }
}

// ───────────────────────── 会话与显示器状态机 ─────────────────────────

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum MonitorPhase { Detect, Pressing, Selecting, HandoffPending, Passive }
struct PressState { start: (i32, i32), hover: Option<PhysicalRect>, lasso: bool, points: Vec<[f64; 2]> }

struct MonitorSurface {
    info: MonitorInfo, hwnd: HWND, image: Arc<RgbaImage>,
    rt: Option<ID2D1HwndRenderTarget>, frozen_bmp: Option<ID2D1Bitmap>,
    visible: bool, phase: MonitorPhase, snap_lines: SnapLines,
    cursor: Option<(i32, i32)>, hover: Option<PhysicalRect>, hover_stack: Vec<PhysicalRect>,
    wheel_level: usize, wheel_accum: i32, inner_hover_key: Option<PhysicalRect>,
    press: Option<PressState>, selection: Option<PhysicalRect>, shape: Option<Vec<[f64; 2]>>,
}

impl MonitorSurface {
    fn screen_local(&self) -> PhysicalRect { PhysicalRect::new(0, 0, self.info.bounds.width, self.info.bounds.height) }
    fn scale_f32(&self) -> f32 { (self.info.scale_factor as f32).max(0.5) }
    fn clamp_pt(&self, lx: i32, ly: i32) -> (i32, i32) {
        (lx.clamp(0, (self.info.bounds.width as i32 - 1).max(0)), ly.clamp(0, (self.info.bounds.height as i32 - 1).max(0)))
    }
    fn drop_gpu(&mut self) { self.frozen_bmp = None; self.rt = None; }
    fn invalidate(&self) {
        if self.visible && is_valid_hwnd(self.hwnd) { unsafe { let _ = InvalidateRect(Some(self.hwnd), None, false); } } // SAFETY: hwnd 有效。
    }
    fn reset_drag(&mut self) { (self.press, self.selection, self.shape, self.phase) = (None, None, None, MonitorPhase::Detect); }
    fn update_drag(&mut self, lx: i32, ly: i32, thresh: i32) {
        let (scale, alt, scr) = (self.scale_f32(), key_down(VK_MENU), self.screen_local());
        let Some(p) = self.press.as_mut() else { return };
        if p.lasso {
            if p.points.last().map_or(true, |&[px, py]| (f64::from(lx) - px).hypot(f64::from(ly) - py) >= f64::from(2.0 * scale)) {
                p.points.push([f64::from(lx), f64::from(ly)]);
            }
            self.selection = Some(clamp_rect(bounds_of_points(&p.points), scr));
            self.shape = Some(p.points.clone());
        } else {
            let raw = rect_from_points(p.start, (lx, ly));
            let edges = SnapEdges { left: lx <= p.start.0, right: lx > p.start.0, top: ly <= p.start.1, bottom: ly > p.start.1 };
            self.selection = Some(clamp_rect(snap_rect(raw, edges, &self.snap_lines, thresh, alt), scr));
            self.shape = None;
        }
    }
}

struct ActiveSession {
    cfg: NativeCaptureConfig, gen: u64, on_outcome: OutcomeCallback,
    monitors: HashMap<u64, MonitorSurface>, hwnd_to_monitor: HashMap<isize, u64>,
    active_monitor: Option<MonitorId>, handoff_locked: bool, finishing: bool,
    uia_cache: HashMap<u64, UiaWindowCache>, uia_near_claimed: HashSet<u64>, uia_last_query: Option<Instant>,
}

impl ActiveSession {
    fn dispatch(&self, outcome: NativeCaptureOutcome) -> PendingDispatch { (self.cfg.session_id, Arc::clone(&self.on_outcome), outcome) }
    fn mon_id_of(&self, hwnd: HWND) -> Option<u64> { self.hwnd_to_monitor.get(&(hwnd.0 as isize)).copied() }
    fn sync_live_bytes(&self) {
        let total: u64 = self.monitors.values().filter(|m| m.visible && m.frozen_bmp.is_some())
            .map(|m| u64::from(m.info.bounds.width) * u64::from(m.info.bounds.height) * 4).sum();
        LIVE_BYTES.store(total, Ordering::Relaxed);
    }
}

struct CaptureRuntime {
    d2d_factory: ID2D1Factory, dw_factory: IDWriteFactory,
    hwnd_pool: HashMap<u64, HWND>, session: Option<ActiveSession>,
}

impl CaptureRuntime {
    fn new() -> AppResult<Self> {
        register_class()?;
        // SAFETY: UI 线程创建单线程 Direct2D 工厂，DirectWrite 工厂与 native_hud 共享。
        let d2d_factory: ID2D1Factory = unsafe { D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, None)? };
        Ok(Self { d2d_factory, dw_factory: ensure_dwrite()?, hwnd_pool: HashMap::new(), session: None })
    }

    fn ensure_hwnd(&mut self, monitor_id: MonitorId, b: PhysicalRect) -> AppResult<HWND> {
        if let Some(&h) = self.hwnd_pool.get(&monitor_id.0) {
            if is_valid_hwnd(h) { return Ok(h); }
            self.hwnd_pool.remove(&monitor_id.0);
        }
        // SAFETY: 窗口类已注册，WS_POPUP + TOPMOST + TOOLWINDOW 可接收键盘焦点且不进任务栏。
        let hwnd = unsafe {
            CreateWindowExW(WS_EX_TOPMOST | WS_EX_TOOLWINDOW, CLASS_NAME, w!("DATO Native Capture"), WS_POPUP, b.x, b.y, b.width as i32, b.height as i32, None, None, None, None)?
        };
        let _ = unsafe { SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE) };
        self.hwnd_pool.insert(monitor_id.0, hwnd);
        Ok(hwnd)
    }

    fn start_inner(&mut self, mut cfg: NativeCaptureConfig, on_outcome: OutcomeCallback) -> AppResult<()> {
        self.hide_all_inner();
        let active_ids: HashSet<u64> = cfg.monitors.iter().filter(|m| !m.info.bounds.is_empty()).map(|m| m.info.id.0).collect();
        let stale: Vec<HWND> = self.hwnd_pool.iter().filter_map(|(&id, &h)| (!active_ids.contains(&id)).then_some(h)).collect();
        self.hwnd_pool.retain(|id, _| active_ids.contains(id));
        for h in stale {
            repoint_wake(&self.hwnd_pool, h);
            if is_valid_hwnd(h) { unsafe { let _ = DestroyWindow(h); } } // SAFETY: 清理已断开显示器的废弃窗口。
        }
        let gen = SESSION_GEN.fetch_add(1, Ordering::SeqCst) + 1;
        let pending_gen = PENDING_HIDE_ALL_GEN.load(Ordering::SeqCst);
        if pending_gen != 0 && pending_gen < gen { let _ = PENDING_HIDE_ALL_GEN.compare_exchange(pending_gen, 0, Ordering::SeqCst, Ordering::SeqCst); }
        *pending().lock() = PendingQueue::default();
        OWNER_TID.store(unsafe { GetCurrentThreadId() }, Ordering::SeqCst); // SAFETY: 无参数。

        let cur_global = cursor_global_pos();
        let inputs = std::mem::take(&mut cfg.monitors);
        let (mut monitors, mut hwnd_to_monitor, mut show_list) = (HashMap::with_capacity(inputs.len()), HashMap::with_capacity(inputs.len()), Vec::with_capacity(inputs.len()));
        for input in inputs {
            let b = input.info.bounds;
            if b.is_empty() { continue; }
            let hwnd = self.ensure_hwnd(input.info.id, b)?;
            // SAFETY: 按精确物理坐标定位并允许截屏可见（兼容远程协助）。
            unsafe {
                let _ = SetWindowPos(hwnd, None, b.x, b.y, b.width as i32, b.height as i32, SWP_NOACTIVATE | SWP_NOZORDER);
                let _ = SetWindowDisplayAffinity(hwnd, WDA_NONE);
            }
            let rt = create_hwnd_target(&self.d2d_factory, hwnd, b.width, b.height)?;
            let frozen_bmp = upload_frozen_bitmap(&rt, &input.image)?;
            let local_wins: Vec<PhysicalRect> = cfg.windows.iter().filter_map(|w| w.bounds.intersect(&b).map(|c| PhysicalRect::new(c.x - b.x, c.y - b.y, c.width, c.height))).collect();
            let snap_lines = build_snap_lines(&local_wins, PhysicalRect::new(0, 0, b.width, b.height));
            let cursor = cur_global.filter(|&(gx, gy)| b.contains_point(gx, gy)).map(|(gx, gy)| (gx - b.x, gy - b.y));
            let mut surface = MonitorSurface {
                info: input.info, hwnd, image: input.image, rt: Some(rt), frozen_bmp: Some(frozen_bmp),
                visible: true, phase: MonitorPhase::Detect, snap_lines, cursor, hover: None, hover_stack: Vec::new(),
                wheel_level: 0, wheel_accum: 0, inner_hover_key: None, press: None, selection: None, shape: None,
            };
            if let Some((lx, ly)) = cursor { refresh_hover(&mut surface, &cfg, None, lx, ly); }
            let id = surface.info.id.0;
            hwnd_to_monitor.insert(hwnd.0 as isize, id);
            monitors.insert(id, surface);
            show_list.push((id, hwnd, b, input.backdrop_hwnd));
        }
        if monitors.is_empty() { return Err(AppError::msg("没有可用于原生截图的显示器")); }
        let focus_hwnd = monitors.get(&cfg.focus_monitor.0).or_else(|| monitors.values().next())
            .map(|m| m.hwnd).ok_or_else(|| AppError::msg("未找到焦点显示器窗口"))?;
        WAKE_HWND.store(handle_of(focus_hwnd), Ordering::SeqCst);

        self.session = Some(ActiveSession {
            cfg, gen, on_outcome, monitors, hwnd_to_monitor, active_monitor: None, handoff_locked: false, finishing: false,
            uia_cache: HashMap::new(), uia_near_claimed: HashSet::new(), uia_last_query: None,
        });
        if let Some(s) = self.session.as_ref() { s.sync_live_bytes(); }
        ACTIVE.store(true, Ordering::SeqCst);
        for &(mon_id, hwnd, b, backdrop) in &show_list {
            let _ = self.paint_monitor_id(mon_id);
            show_paired_window(hwnd, b, backdrop);
            let _ = self.paint_monitor_id(mon_id);
            unsafe { let _ = ValidateRect(Some(hwnd), None); } // SAFETY: 首帧已提交，防二次冗余 WM_PAINT。
        }
        let _ = super::input::focus_window(WindowHandle(handle_of(focus_hwnd)));
        Ok(())
    }
    fn hide_monitor_inner(&mut self, monitor_id: MonitorId) {
        let Some(session) = self.session.as_mut() else { return };
        if let Some(mon) = session.monitors.get_mut(&monitor_id.0) {
            release_capture_if_owned(mon.hwnd); hide_hwnd_safely(mon.hwnd); mon.visible = false; mon.drop_gpu();
        }
        if session.monitors.values().all(|m| !m.visible) { self.session = None; ACTIVE.store(false, Ordering::SeqCst); LIVE_BYTES.store(0, Ordering::Relaxed); }
        else { session.sync_live_bytes(); }
    }
    fn hide_all_inner(&mut self) {
        ACTIVE.store(false, Ordering::SeqCst);
        LIVE_BYTES.store(0, Ordering::Relaxed);
        if let Some(mut session) = self.session.take() {
            for mon in session.monitors.values_mut() { release_capture_if_owned(mon.hwnd); hide_hwnd_safely(mon.hwnd); mon.drop_gpu(); }
        }
        for &hwnd in self.hwnd_pool.values() { hide_hwnd_safely(hwnd); }
        *pending().lock() = PendingQueue::default();
    }
    fn paint_hwnd(&mut self, hwnd: HWND) {
        if let Some(id) = self.session.as_ref().and_then(|s| s.mon_id_of(hwnd)) { let _ = self.paint_monitor_id(id); }
    }

    fn paint_monitor_id(&mut self, mon_id: u64) -> windows::core::Result<()> {
        let Some(session) = self.session.as_mut() else { return Ok(()) };
        let Some(mon) = session.monitors.get_mut(&mon_id) else { return Ok(()) };
        if !mon.visible || !is_valid_hwnd(mon.hwnd) { return Ok(()); }
        let style = DrawStyleCfg {
            intent: &session.cfg.intent, show_magnifier: session.cfg.show_magnifier, show_size: session.cfg.show_size,
            mask_opacity: session.cfg.mask_opacity, ocr_mask_opacity: session.cfg.ocr_mask_opacity, frame: &session.cfg.frame,
        };
        for attempt in 0..2 {
            if mon.rt.is_none() || mon.frozen_bmp.is_none() {
                let b = mon.info.bounds;
                let rt = create_hwnd_target(&self.d2d_factory, mon.hwnd, b.width, b.height)?;
                let bmp = upload_frozen_bitmap(&rt, &mon.image)?;
                (mon.rt, mon.frozen_bmp) = (Some(rt), Some(bmp));
            }
            let (Some(rt), Some(bmp)) = (mon.rt.as_ref(), mon.frozen_bmp.as_ref()) else { return Ok(()) };
            let selecting = matches!(mon.phase, MonitorPhase::Selecting | MonitorPhase::HandoffPending);
            let view = DrawMonitorView {
                width: mon.info.bounds.width, height: mon.info.bounds.height, origin_x: mon.info.bounds.x,
                origin_y: mon.info.bounds.y, scale: mon.scale_f32(), passive: mon.phase == MonitorPhase::Passive,
                handoff_pending: mon.phase == MonitorPhase::HandoffPending, selecting,
                active_rect: if selecting { mon.selection } else { mon.hover }, lasso: mon.shape.as_deref(),
                cursor: mon.cursor, cursor_rgb: mon.cursor.and_then(|(lx, ly)| sample_rgb(&mon.image, lx, ly)),
                level_hint: mon.phase == MonitorPhase::Detect && mon.hover_stack.len() > 1, color_format: &session.cfg.color_format,
            };
            let identity = Matrix3x2::identity();
            // SAFETY: BeginDraw 与 EndDraw 严格配对；遇 D2DERR_RECREATE_TARGET 重建并重试一次。
            unsafe { rt.BeginDraw(); rt.SetTransform(&identity); }
            let draw_res = draw_capture_frame(rt, &self.dw_factory, bmp, &view, &style);
            let end_res = unsafe { rt.EndDraw(None, None) };
            if matches!(&end_res, Err(e) if e.code() == D2DERR_RECREATE_TARGET) {
                mon.drop_gpu();
                if attempt == 0 { continue; }
            }
            draw_res?; end_res?;
            return Ok(());
        }
        Ok(())
    }

    fn apply_uia_results(&mut self, batch: Vec<UiaResult>) {
        let Some(session) = self.session.as_mut() else { return };
        let mut dirty = HashSet::new();
        for res in batch {
            if res.gen != session.gen || res.session_id != session.cfg.session_id { continue; }
            let entry = session.uia_cache.entry(res.window.0).or_default();
            for el in res.elements {
                if matches!(el.role.as_str(), "Text" | "ScrollBar" | "Thumb" | "Separator" | "ToolTip") || el.rect.width < 10 || el.rect.height < 10 { continue; }
                entry.insert(el.rect, UIA_CACHE_LIMIT);
            }
            dirty.insert(res.monitor_id.0);
        }
        for mon_id in dirty {
            if let Some(mon) = session.monitors.get_mut(&mon_id) {
                if let (MonitorPhase::Detect, Some((lx, ly))) = (mon.phase, mon.cursor) {
                    let prev = mon.hover;
                    refresh_hover(mon, &session.cfg, Some(&session.uia_cache), lx, ly);
                    if mon.hover != prev { mon.invalidate(); }
                }
            }
        }
    }

    fn on_mouse_move(&mut self, hwnd: HWND, lx_raw: i32, ly_raw: i32) {
        let Some(session) = self.session.as_mut() else { return };
        let Some(mon_id) = session.mon_id_of(hwnd) else { return };
        for (&oid, other) in session.monitors.iter_mut() {
            if oid != mon_id && other.cursor.take().is_some() {
                if other.phase == MonitorPhase::Detect { other.hover = None; other.hover_stack.clear(); }
                other.invalidate();
            }
        }
        let Some(mon) = session.monitors.get_mut(&mon_id) else { return };
        let (lx, ly) = mon.clamp_pt(lx_raw, ly_raw);
        mon.cursor = Some((lx, ly));
        match mon.phase {
            MonitorPhase::Detect => {
                refresh_hover(mon, &session.cfg, Some(&session.uia_cache), lx, ly);
                let (gx, gy) = (mon.info.bounds.x + lx, mon.info.bounds.y + ly);
                if session.cfg.smart_detect && session.cfg.element_detect && !is_text_intent(&session.cfg.intent)
                    && session.uia_last_query.map_or(true, |t| t.elapsed() >= UIA_THROTTLE)
                {
                    if let Some(w) = session.cfg.windows.iter().find(|w| w.bounds.contains_point(gx, gy)) {
                        session.uia_last_query = Some(Instant::now());
                        let want_near = session.uia_near_claimed.insert(w.handle.0);
                        enqueue_uia(UiaRequest {
                            gen: session.gen, session_id: session.cfg.session_id, monitor_id: mon.info.id,
                            hwnd_u64: handle_of(mon.hwnd), window: w.handle, gx, gy, want_near,
                        });
                    }
                }
                mon.invalidate();
            }
            MonitorPhase::Pressing => {
                let moved = mon.press.as_ref().is_some_and(|p| (((lx - p.start.0) as f32).hypot((ly - p.start.1) as f32)) / mon.scale_f32() >= DRAG_THRESHOLD_DP);
                if moved { mon.phase = MonitorPhase::Selecting; mon.update_drag(lx, ly, session.cfg.snap_threshold); }
                mon.invalidate();
            }
            MonitorPhase::Selecting => { mon.update_drag(lx, ly, session.cfg.snap_threshold); mon.invalidate(); }
            MonitorPhase::HandoffPending | MonitorPhase::Passive => {}
        }
    }

    fn on_lbutton_down(&mut self, hwnd: HWND, lx_raw: i32, ly_raw: i32) -> Option<PendingDispatch> {
        let session = self.session.as_mut()?;
        let mon_id = session.mon_id_of(hwnd)?;
        let mon = session.monitors.get_mut(&mon_id)?;
        if session.finishing { return None; }
        if mon.phase == MonitorPhase::Passive && session.handoff_locked { return Some(session.dispatch(NativeCaptureOutcome::RefocusActive)); }
        if mon.phase != MonitorPhase::Detect { return None; }
        let (lx, ly) = mon.clamp_pt(lx_raw, ly_raw);
        mon.cursor = Some((lx, ly));
        refresh_hover(mon, &session.cfg, Some(&session.uia_cache), lx, ly);
        mon.press = Some(PressState { start: (lx, ly), hover: mon.hover, lasso: key_down(VK_MENU), points: vec![[f64::from(lx), f64::from(ly)]] });
        mon.phase = MonitorPhase::Pressing;
        session.active_monitor = Some(mon.info.id);
        unsafe { let _ = SetCapture(hwnd); } // SAFETY: 捕获鼠标确保拖出边缘后仍收到 WM_LBUTTONUP。
        None
    }

    fn on_lbutton_up(&mut self, hwnd: HWND) -> Option<PendingDispatch> {
        release_capture_if_owned(hwnd);
        let session = self.session.as_mut()?;
        let mon_id = session.mon_id_of(hwnd)?;
        let (text_mode, smart) = (is_text_intent(&session.cfg.intent), session.cfg.smart_detect);
        let mon = session.monitors.get_mut(&mon_id)?;
        let chosen = match mon.phase {
            MonitorPhase::Pressing => mon.press.take().and_then(|p| p.hover)
                .or_else(|| (!text_mode && !smart).then(|| mon.screen_local()))
                .filter(|r| r.width >= 4 && r.height >= 4).map(|r| (r, None)),
            MonitorPhase::Selecting => {
                let shape = if mon.press.take().is_some_and(|p| p.lasso) { mon.shape.clone() } else { None };
                match (mon.selection, shape) {
                    (Some(r), Some(pts)) if pts.len() >= 3 && r.width >= 8 && r.height >= 8 => Some((r, Some(pts))),
                    (Some(r), None) if r.width >= 4 && r.height >= 4 => Some((r, None)),
                    _ => None,
                }
            }
            _ => return None,
        };
        let Some((rect, shape)) = chosen else {
            mon.reset_drag(); mon.invalidate();
            if !session.handoff_locked { session.active_monitor = None; }
            return None;
        };
        complete_selection(session, MonitorId(mon_id), rect, shape)
    }

    fn on_lbutton_dblclk(&mut self, hwnd: HWND) -> Option<PendingDispatch> {
        let session = self.session.as_mut()?;
        let mon_id = session.mon_id_of(hwnd)?;
        let rect = session.monitors.get(&mon_id).filter(|m| m.phase == MonitorPhase::Detect)
            .and_then(|m| m.hover.filter(|r| r.width >= 4 && r.height >= 4))?;
        complete_selection(session, MonitorId(mon_id), rect, None)
    }

    fn on_rbutton_up(&mut self, hwnd: HWND) -> Option<PendingDispatch> {
        let session = self.session.as_mut()?;
        if session.handoff_locked && session.mon_id_of(hwnd).and_then(|id| session.monitors.get(&id)).is_some_and(|m| m.phase == MonitorPhase::Passive) {
            return Some(session.dispatch(NativeCaptureOutcome::RefocusActive));
        }
        let action = session.cfg.right_click_action.as_str();
        if action.eq_ignore_ascii_case("none") { return None; }
        if matches!(action, "reselect" | "cancelSelection") {
            if let Some(mon) = session.mon_id_of(hwnd).and_then(|id| session.monitors.get_mut(&id)) {
                if matches!(mon.phase, MonitorPhase::Pressing | MonitorPhase::Selecting) {
                    release_capture_if_owned(mon.hwnd);
                    mon.reset_drag();
                    if let Some((lx, ly)) = mon.cursor { refresh_hover(mon, &session.cfg, Some(&session.uia_cache), lx, ly); }
                    mon.invalidate();
                    if !session.handoff_locked { session.active_monitor = None; }
                    return None;
                }
            }
        }
        Some(session.dispatch(NativeCaptureOutcome::Cancel))
    }

    fn on_mouse_wheel(&mut self, hwnd: HWND, gx: i32, gy: i32, delta: i32) {
        let Some(session) = self.session.as_mut() else { return };
        let target_id = session.monitors.iter().find(|(_, m)| m.visible && m.info.bounds.contains_point(gx, gy)).map(|(&id, _)| id)
            .or_else(|| session.monitors.iter().find(|(_, m)| m.visible && m.cursor.is_some()).map(|(&id, _)| id))
            .or_else(|| session.mon_id_of(hwnd));
        let Some(mon) = target_id.and_then(|id| session.monitors.get_mut(&id)) else { return };
        if mon.phase != MonitorPhase::Detect || mon.hover_stack.len() <= 1 { return; }
        mon.wheel_accum += delta;
        if mon.wheel_accum.abs() < WHEEL_STEP { return; }
        let dir: isize = if mon.wheel_accum > 0 { 1 } else { -1 };
        mon.wheel_accum = 0;
        let next = (mon.wheel_level as isize + dir).clamp(0, mon.hover_stack.len().saturating_sub(1) as isize) as usize;
        if next != mon.wheel_level { (mon.wheel_level, mon.hover) = (next, mon.hover_stack.get(next).copied()); mon.invalidate(); }
    }

    fn on_capture_changed(&mut self, hwnd: HWND) {
        let Some(session) = self.session.as_mut() else { return };
        if let Some(mon) = session.mon_id_of(hwnd).and_then(|id| session.monitors.get_mut(&id)) {
            if matches!(mon.phase, MonitorPhase::Pressing | MonitorPhase::Selecting) {
                mon.reset_drag(); mon.invalidate();
                if !session.handoff_locked { session.active_monitor = None; }
            }
        }
    }

    fn on_key_down(&mut self, vk: u16) -> Option<PendingDispatch> {
        let session = self.session.as_mut()?;
        if vk == VK_ESCAPE.0 { return Some(session.dispatch(NativeCaptureOutcome::Cancel)); }
        if session.finishing { return None; }
        if session.handoff_locked { return Some(session.dispatch(NativeCaptureOutcome::RefocusActive)); }
        let (ctrl, shift, tid) = (key_down(VK_CONTROL), key_down(VK_SHIFT), resolve_keyboard_monitor(session)?);
        if ctrl && vk == VK_A.0 {
            let (hwnd, rect) = { let m = session.monitors.get(&tid.0)?; (m.hwnd, m.screen_local()) };
            release_capture_if_owned(hwnd);
            return complete_selection(session, tid, rect, None);
        }
        if !ctrl && vk == VK_C.0 {
            if shift {
                let f = session.cfg.color_format.as_str();
                session.cfg.color_format = if f.eq_ignore_ascii_case("hex") { "rgb" } else if f.eq_ignore_ascii_case("rgb") { "hsl" } else { "hex" }.into();
                for m in session.monitors.values() { m.invalidate(); }
                return None;
            }
            let mon = session.monitors.get(&tid.0)?;
            let (lx, ly) = mon.cursor?;
            let text = format_color(sample_rgb(&mon.image, lx, ly)?, &session.cfg.color_format);
            release_capture_if_owned(mon.hwnd);
            return Some(session.dispatch(NativeCaptureOutcome::CopyColor { text }));
        }
        if !ctrl && vk == VK_P.0 {
            let mon = session.monitors.get(&tid.0)?;
            let ((lx, ly), b) = (mon.cursor?, mon.info.bounds);
            let rgb = sample_rgb(&mon.image, lx, ly)?;
            release_capture_if_owned(mon.hwnd);
            session.finishing = true;
            return Some(session.dispatch(NativeCaptureOutcome::PinColor { monitor_id: tid, x: b.x + lx, y: b.y + ly, rgb }));
        }
        let rect_shape = session.monitors.get(&tid.0).and_then(|m| Some((m.hwnd, m.selection.or(m.hover).filter(|r| !r.is_empty())?, m.shape.clone())));
        if vk == VK_RETURN.0 && session.cfg.intent == "translate" {
            let (hwnd, rect, shape) = rect_shape?;
            release_capture_if_owned(hwnd);
            return complete_selection(session, tid, rect, shape);
        }
        let action = if vk == VK_RETURN.0 {
            Some(match session.cfg.intent.as_str() { "ocr" => NativeCaptureFinishAction::Ocr, "longshot" => NativeCaptureFinishAction::Longshot, _ => NativeCaptureFinishAction::Copy })
        }
            else if ctrl && vk == VK_C.0 { Some(NativeCaptureFinishAction::Copy) }
            else if ctrl && vk == VK_S.0 { Some(NativeCaptureFinishAction::Save) }
            else if ctrl && vk == VK_P.0 { Some(NativeCaptureFinishAction::Pin) }
            else { None }?;
        let (hwnd, rect, shape) = rect_shape?;
        release_capture_if_owned(hwnd);
        session.finishing = true;
        Some(session.dispatch(NativeCaptureOutcome::Finish { monitor_id: tid, rect, shape, action }))
    }

    fn handle_hotkey_inner(&mut self, intent: &str) -> Option<PendingDispatch> {
        let session = self.session.as_mut()?;
        let (incoming, current) = (normalize_intent(intent), normalize_intent(&session.cfg.intent));
        if incoming == current { return Some(session.dispatch(NativeCaptureOutcome::Cancel)); }
        if incoming == "ocr" {
            if let Some((tid, rect, shape)) = resolve_keyboard_monitor(session).and_then(|t| {
                let m = session.monitors.get(&t.0)?;
                Some((t, m.selection.or(m.hover).filter(|r| !r.is_empty())?, m.shape.clone()))
            }) {
                return Some(session.dispatch(NativeCaptureOutcome::Finish { monitor_id: tid, rect, shape, action: NativeCaptureFinishAction::Ocr }));
            }
        }
        session.cfg.intent = incoming.to_string();
        for mon in session.monitors.values_mut() {
            if mon.phase == MonitorPhase::Detect {
                if let Some((lx, ly)) = mon.cursor { refresh_hover(mon, &session.cfg, Some(&session.uia_cache), lx, ly); }
                else if is_text_intent(incoming) { mon.hover = None; mon.hover_stack.clear(); }
            }
            mon.invalidate();
        }
        None
    }

    fn cursor_is_arrow(&self, hwnd: HWND) -> bool {
        self.session.as_ref().and_then(|s| s.mon_id_of(hwnd).and_then(|id| s.monitors.get(&id)))
            .is_some_and(|m| matches!(m.phase, MonitorPhase::Passive | MonitorPhase::HandoffPending))
    }

    fn on_ncdestroy(&mut self, hwnd: HWND) {
        self.hwnd_pool.retain(|_, h| *h != hwnd);
        if let Some(session) = self.session.as_mut() {
            if let Some(id) = session.hwnd_to_monitor.remove(&(hwnd.0 as isize)) {
                if let Some(mon) = session.monitors.get_mut(&id) { mon.drop_gpu(); mon.visible = false; }
            }
            if session.monitors.values().all(|m| !m.visible) { self.session = None; ACTIVE.store(false, Ordering::SeqCst); LIVE_BYTES.store(0, Ordering::Relaxed); }
            else { session.sync_live_bytes(); }
        }
        repoint_wake(&self.hwnd_pool, hwnd);
    }
}

// ───────────────────────── 公共跨平台适配入口 ─────────────────────────

pub fn start(cfg: NativeCaptureConfig, on_outcome: OutcomeCallback) -> AppResult<()> {
    let (res, dispatches) = {
        let mut guard = CheckoutGuard::enter().ok_or_else(|| AppError::msg("原生截图层正在重入中"))?;
        let r = guard.ensure_runtime().and_then(|rt| rt.start_inner(cfg, on_outcome));
        guard.reconcile();
        (r, std::mem::take(&mut guard.dispatches))
    };
    dispatch_all(dispatches);
    res
}
pub fn hide_monitor(monitor_id: MonitorId) {
    if is_owner_thread() && try_run_guarded(|rt| { rt.hide_monitor_inner(monitor_id); None }) { return; }
    pending().lock().hide_monitors.push(monitor_id);
    post_wake(WM_APP_HIDE_MONITOR, 0);
}
pub fn hide_all() {
    let gen = SESSION_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    ACTIVE.store(false, Ordering::SeqCst);
    PENDING_HIDE_ALL_GEN.fetch_max(gen, Ordering::SeqCst);
    if is_owner_thread() && try_run_guarded(|rt| { let _ = PENDING_HIDE_ALL_GEN.compare_exchange(gen, 0, Ordering::SeqCst, Ordering::SeqCst); rt.hide_all_inner(); None }) { return; }
    post_wake(WM_APP_HIDE_ALL, gen as usize);
}
pub fn is_active() -> bool { ACTIVE.load(Ordering::SeqCst) }
pub fn memory_bytes() -> u64 { LIVE_BYTES.load(Ordering::Relaxed) }
pub fn handle_hotkey(intent: &str) {
    if !is_active() { return; }
    if is_owner_thread() && try_run_guarded(|rt| rt.handle_hotkey_inner(intent)) { return; }
    pending().lock().hotkey = Some(intent.to_string());
    post_wake(WM_APP_HOTKEY, 0);
}

// ───────────────────────── Win32 窗口过程与辅助函数 ─────────────────────────

#[inline]
fn lparam_xy(lp: LPARAM) -> (i32, i32) { ((lp.0 as i32) as i16 as i32, ((lp.0 as i32) >> 16) as i16 as i32) }

unsafe extern "system" fn capture_wnd_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match msg {
        WM_ERASEBKGND => return LRESULT(1),
        WM_PAINT => {
            let mut ps = PAINTSTRUCT::default();
            // SAFETY: BeginPaint 与 EndPaint 严格配对，且期间零 RefCell 借用；重入未绘则重标脏。
            unsafe { let _ = BeginPaint(hwnd, &mut ps); }
            let (mut painted, mut dispatches) = (false, Vec::new());
            if let Some(mut g) = CheckoutGuard::enter() {
                if let Some(rt) = g.rt.as_mut() { rt.paint_hwnd(hwnd); }
                g.reconcile(); painted = true; dispatches = std::mem::take(&mut g.dispatches);
            }
            unsafe { let _ = EndPaint(hwnd, &ps); if !painted { let _ = InvalidateRect(Some(hwnd), None, false); } }
            dispatch_all(dispatches);
            return LRESULT(0);
        }
        WM_CLOSE => { let _ = try_run_guarded(|rt| rt.session.as_ref().map(|s| s.dispatch(NativeCaptureOutcome::Cancel))); return LRESULT(0); }
        WM_SETCURSOR if ((lparam.0 as u32) & 0xFFFF) == HTCLIENT => {
            let arrow = CheckoutGuard::enter().and_then(|g| g.rt.as_ref().map(|rt| rt.cursor_is_arrow(hwnd))).unwrap_or(false);
            if let Ok(cur) = unsafe { LoadCursorW(None, if arrow { IDC_ARROW } else { IDC_CROSS }) } {
                unsafe { let _ = SetCursor(Some(cur)); }
                return LRESULT(1);
            }
        }
        WM_MOUSEMOVE => { let (lx, ly) = lparam_xy(lparam); let _ = try_run_guarded(|rt| { rt.on_mouse_move(hwnd, lx, ly); None }); return LRESULT(0); }
        WM_LBUTTONDOWN => { let (lx, ly) = lparam_xy(lparam); let _ = try_run_guarded(|rt| rt.on_lbutton_down(hwnd, lx, ly)); return LRESULT(0); }
        WM_LBUTTONUP => { let _ = try_run_guarded(|rt| rt.on_lbutton_up(hwnd)); return LRESULT(0); }
        WM_LBUTTONDBLCLK => { let _ = try_run_guarded(|rt| rt.on_lbutton_dblclk(hwnd)); return LRESULT(0); }
        WM_RBUTTONUP => { let _ = try_run_guarded(|rt| rt.on_rbutton_up(hwnd)); return LRESULT(0); }
        WM_MOUSEWHEEL => { let (d, (gx, gy)) = (((wparam.0 as u32) >> 16) as i16 as i32, lparam_xy(lparam)); let _ = try_run_guarded(|rt| { rt.on_mouse_wheel(hwnd, gx, gy, d); None }); return LRESULT(0); }
        WM_KEYDOWN => { let _ = try_run_guarded(|rt| rt.on_key_down((wparam.0 & 0xFFFF) as u16)); return LRESULT(0); }
        WM_SYSKEYDOWN => {
            let vk = (wparam.0 & 0xFFFF) as u16;
            if vk == VK_ESCAPE.0 { let _ = try_run_guarded(|rt| rt.on_key_down(vk)); return LRESULT(0); }
            if vk == VK_F4.0 { let _ = try_run_guarded(|rt| rt.session.as_ref().map(|s| s.dispatch(NativeCaptureOutcome::Cancel))); return LRESULT(0); }
            if vk == VK_MENU.0 { return LRESULT(0); }
        }
        WM_SYSKEYUP if (wparam.0 & 0xFFFF) as u16 == VK_MENU.0 => return LRESULT(0),
        WM_CAPTURECHANGED => { let _ = try_run_guarded(|rt| { rt.on_capture_changed(hwnd); None }); return LRESULT(0); }
        WM_APP_UIA_RESULT | WM_APP_HIDE_MONITOR | WM_APP_HIDE_ALL | WM_APP_HOTKEY => { let _ = try_run_guarded(|_| None); return LRESULT(0); }
        WM_NCDESTROY => { let _ = try_run_guarded(|rt| { rt.on_ncdestroy(hwnd); None }); }
        _ => {}
    }
    unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) } // SAFETY: 转发默认窗口过程。
}

fn try_run_guarded(f: impl FnOnce(&mut CaptureRuntime) -> Option<PendingDispatch>) -> bool {
    let Some(mut guard) = CheckoutGuard::enter() else { return false };
    if let Some(rt) = guard.rt.as_mut() { if let Some(d) = f(rt) { guard.dispatches.push(d); } }
    guard.reconcile();
    let dispatches = std::mem::take(&mut guard.dispatches);
    drop(guard);
    dispatch_all(dispatches);
    true
}

fn complete_selection(session: &mut ActiveSession, monitor_id: MonitorId, rect: PhysicalRect, shape: Option<Vec<[f64; 2]>>) -> Option<PendingDispatch> {
    if session.finishing { return None; }
    if session.cfg.intent == "ocr" && session.cfg.ocr_instant {
        session.finishing = true;
        return Some(session.dispatch(NativeCaptureOutcome::Finish { monitor_id, rect, shape, action: NativeCaptureFinishAction::Ocr }));
    }
    session.active_monitor = Some(monitor_id);
    session.handoff_locked = true;
    for (&id, mon) in session.monitors.iter_mut() {
        if id == monitor_id.0 { (mon.phase, mon.selection, mon.shape, mon.press) = (MonitorPhase::HandoffPending, Some(rect), shape.clone(), None); }
        else { (mon.phase, mon.hover, mon.press, mon.selection, mon.shape) = (MonitorPhase::Passive, None, None, None, None); }
        mon.invalidate();
    }
    Some(session.dispatch(NativeCaptureOutcome::HandoffEdit { monitor_id, rect, shape }))
}

fn refresh_hover(mon: &mut MonitorSurface, cfg: &NativeCaptureConfig, uia_cache: Option<&HashMap<u64, UiaWindowCache>>, lx: i32, ly: i32) {
    if is_text_intent(&cfg.intent) { mon.hover_stack.clear(); mon.hover = None; return; }
    if !cfg.smart_detect { let s = mon.screen_local(); mon.hover_stack = vec![s]; mon.hover = Some(s); return; }
    let b = mon.info.bounds;
    let stack = if let Some(c) = cfg.element_detect.then_some(uia_cache).flatten() {
        hit_test_with_uia(&cfg.windows, Some(c), b.x + lx, b.y + ly, b)
    } else {
        hit_test_window_stack(&cfg.windows, b.x + lx, b.y + ly, b)
    };
    if stack.first().copied() != mon.inner_hover_key { mon.inner_hover_key = stack.first().copied(); mon.wheel_level = 0; }
    mon.hover = stack.get(mon.wheel_level.min(stack.len().saturating_sub(1))).copied();
    mon.hover_stack = stack;
}

fn resolve_keyboard_monitor(session: &ActiveSession) -> Option<MonitorId> {
    session.active_monitor.filter(|m| session.monitors.contains_key(&m.0))
        .or_else(|| session.monitors.iter().find(|(_, m)| m.cursor.is_some()).map(|(&id, _)| MonitorId(id)))
        .or_else(|| session.monitors.contains_key(&session.cfg.focus_monitor.0).then_some(session.cfg.focus_monitor))
        .or_else(|| session.monitors.keys().next().copied().map(MonitorId))
}

fn show_paired_window(hwnd: HWND, b: PhysicalRect, backdrop_hwnd: Option<u64>) {
    if let Some(raw) = backdrop_hwnd.filter(|&h| h != 0) {
        // SAFETY: BeginDeferWindowPos(2) 原子摆放使 backdrop 紧贴 native capture 下方。
        let paired = unsafe {
            BeginDeferWindowPos(2).and_then(|batch| {
                let batch = DeferWindowPos(batch, hwnd, Some(HWND_TOPMOST), b.x, b.y, b.width as i32, b.height as i32, SWP_NOACTIVATE | SWP_SHOWWINDOW)?;
                let batch = DeferWindowPos(batch, to_hwnd(raw), Some(hwnd), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW)?;
                EndDeferWindowPos(batch)
            })
        };
        if paired.is_ok() { super::effects::set_hwnd_capturable(raw, true); return; }
    }
    unsafe { let _ = SetWindowPos(hwnd, Some(HWND_TOPMOST), b.x, b.y, b.width as i32, b.height as i32, SWP_NOACTIVATE | SWP_SHOWWINDOW); } // SAFETY: 置顶显示。
}
fn register_class() -> AppResult<()> {
    static REGISTERED: OnceLock<Result<(), String>> = OnceLock::new();
    REGISTERED.get_or_init(|| {
        // SAFETY: 注册原生截图窗口类（支持双击与十字光标）。
        unsafe {
            let instance: HINSTANCE = GetModuleHandleW(None).map_err(|e| format!("取模块句柄失败：{e}"))?.into();
            let class = WNDCLASSEXW {
                cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32, style: CS_DBLCLKS, lpfnWndProc: Some(capture_wnd_proc),
                hInstance: instance, hCursor: LoadCursorW(None, IDC_CROSS).unwrap_or_default(), lpszClassName: CLASS_NAME, ..Default::default()
            };
            if RegisterClassExW(&class) == 0 { return Err(format!("注册原生截图窗口类失败：{}", WinError::from_thread())); }
        }
        Ok(())
    }).clone().map_err(AppError::Msg)
}
#[inline]
fn is_valid_hwnd(hwnd: HWND) -> bool { !hwnd.is_invalid() && unsafe { IsWindow(Some(hwnd)).as_bool() } } // SAFETY: 只读查询。
fn hide_hwnd_safely(hwnd: HWND) {
    if is_valid_hwnd(hwnd) { unsafe { let _ = SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE); let _ = ShowWindow(hwnd, SW_HIDE); } } // SAFETY: 先排除抓屏再隐藏。
}
fn release_capture_if_owned(hwnd: HWND) { unsafe { if GetCapture() == hwnd { let _ = ReleaseCapture(); } } } // SAFETY: 仅释放本窗捕获。
fn is_owner_thread() -> bool { let o = OWNER_TID.load(Ordering::SeqCst); o != 0 && unsafe { GetCurrentThreadId() } == o } // SAFETY: 无参数。
fn repoint_wake(pool: &HashMap<u64, HWND>, removed: HWND) {
    let next = pool.values().copied().find(|&w| is_valid_hwnd(w)).map_or(0, handle_of);
    let _ = WAKE_HWND.compare_exchange(handle_of(removed), next, Ordering::SeqCst, Ordering::SeqCst);
}
fn post_wake(msg: u32, wparam: usize) {
    let raw = WAKE_HWND.load(Ordering::SeqCst);
    if raw != 0 { unsafe { let _ = PostMessageW(Some(to_hwnd(raw)), msg, WPARAM(wparam), LPARAM(0)); } } // SAFETY: 跨线程投递。
}
fn cursor_global_pos() -> Option<(i32, i32)> { let mut pt = POINT::default(); unsafe { GetCursorPos(&mut pt).ok()? }; Some((pt.x, pt.y)) } // SAFETY: 栈上 POINT。
#[inline]
fn key_down(vk: VIRTUAL_KEY) -> bool { unsafe { (GetKeyState(i32::from(vk.0)) as u16 & 0x8000) != 0 } } // SAFETY: 当前线程按键态。
#[inline]
fn normalize_intent(intent: &str) -> &str { match intent { "normal" | "capture" => "capture", other => other } }
