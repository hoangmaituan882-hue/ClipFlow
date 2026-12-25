//! 原生 Direct2D 专注浮窗小组件（Windows 专属，零 WebView2、稳态 0Hz / 运行期整秒 1Hz）。
//!
//! 固定宽度 Apple HIG 胶囊（`212 × 38dp` + `14dp` 柔和阴影留白，悬停绝不跳宽）：
//! - 严格遵循 `Option::take()` + `IN_USE` 租约守卫与 4 趟 `reconcile`，绝不跨 Win32 调用持 `RefCell`；
//! - `WM_NCHITTEST` 对阴影留白与穿透态返回 `HTTRANSPARENT`，`WM_MOUSEACTIVATE` 返回 `MA_NOACTIVATE`；
//! - 支持 1:1 零重绘拖拽（`present_pos_alpha`）、`16dp` 磁吸贴边、自动暂停一键恢复与深色同步右键菜单。

use std::cell::{Cell, RefCell};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetCapture, ReleaseCapture, SetCapture, TrackMouseEvent, TME_LEAVE, TRACKMOUSEEVENT,
};
use windows::Win32::UI::WindowsAndMessaging::{
    AppendMenuW, CreatePopupMenu, DefWindowProcW, DestroyMenu, EndMenu, GetCursorPos,
    GetForegroundWindow, IsWindow, LoadCursorW, PostMessageW, SetCursor, SetForegroundWindow,
    SetWindowPos, ShowWindow, TrackPopupMenuEx, HTCLIENT, HTTRANSPARENT, HWND_TOPMOST, IDC_ARROW,
    IDC_HAND, MA_NOACTIVATE, MF_SEPARATOR, MF_STRING, SWP_ASYNCWINDOWPOS, SWP_NOACTIVATE,
    SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW, SW_HIDE, SW_SHOWNOACTIVATE, TPM_NONOTIFY,
    TPM_RETURNCMD, TPM_RIGHTBUTTON, WM_APP, WM_CAPTURECHANGED, WM_LBUTTONDOWN, WM_LBUTTONUP,
    WM_MOUSEACTIVATE, WM_MOUSEMOVE, WM_NCDESTROY, WM_NCHITTEST, WM_NULL, WM_RBUTTONUP,
    WM_SETCURSOR,
};

use super::native_focus_widget_draw::{
    draw_widget, find_monitor_by_name, find_monitor_for_point, hit_hover_btn, layout_on_monitor,
    point_in_capsule, snap_to_monitor, HoverBtn, WidgetLayout,
};
use super::native_hud::{with_d2d, LayeredSurface};
use super::util::{handle_of, hwnd as to_hwnd, pcwstr, wide};
use crate::error::AppResult;
use crate::platform::{FocusWidgetEvent, NativeFocusWidgetSpec, WindowHandle};

const TICK_TIMER_ID: usize = 1;
const PULSE_TIMER_ID: usize = 2;
const PULSE_MS: f32 = 400.0;
const DRAG_THRESHOLD_PX: i32 = 4;
const WM_MOUSELEAVE: u32 = 0x02A3;
const WM_APP_HIDE: u32 = WM_APP + 21;
const WM_APP_UPDATE: u32 = WM_APP + 22;
const WM_APP_CAPTURE_HIDE: u32 = WM_APP + 23;
const WM_APP_PULSE: u32 = WM_APP + 24;
const WM_APP_REPOSITION: u32 = WM_APP + 25;
const CMD_TOGGLE_PAUSE: u32 = 1001;
const CMD_FINISH: u32 = 1002;
const CMD_OPEN_REVIEW: u32 = 1003;
const CMD_DOCK_ISLAND: u32 = 1004;
const CMD_HIDE_WIDGET: u32 = 1006;

type EventCallback = Arc<dyn Fn(FocusWidgetEvent) + Send + Sync>;
type Anchor = (Option<String>, Option<f64>, Option<f64>);

#[derive(Clone, Copy, Debug)]
struct DragState { start_cursor: (i32, i32), start_pill: (i32, i32), moved: bool }

static SURFACE_HWND: AtomicU64 = AtomicU64::new(0);
static LIVE_BYTES: AtomicU64 = AtomicU64::new(0);
static VISIBLE: AtomicBool = AtomicBool::new(false);
static HIDDEN_FOR_CAPTURE: AtomicBool = AtomicBool::new(false);
static CLICK_THROUGH: AtomicBool = AtomicBool::new(false);
static HAND_CURSOR: AtomicBool = AtomicBool::new(false);
static TRACKING_LEAVE: AtomicBool = AtomicBool::new(false);
static PENDING_PULSE: AtomicBool = AtomicBool::new(false);
static PENDING_REPOSITION: AtomicBool = AtomicBool::new(false);
static SHOW_GEN: AtomicU64 = AtomicU64::new(0);
static PENDING_HIDE_GEN: AtomicU64 = AtomicU64::new(0);
static LAST_RECT: Mutex<Option<(i32, i32, i32, i32)>> = Mutex::new(None);
static EVENT_CB: OnceLock<Mutex<Option<EventCallback>>> = OnceLock::new();
static PENDING_SPEC: OnceLock<Mutex<Option<NativeFocusWidgetSpec>>> = OnceLock::new();

fn event_cb_slot() -> &'static Mutex<Option<EventCallback>> { EVENT_CB.get_or_init(|| Mutex::new(None)) }
fn pending_spec_slot() -> &'static Mutex<Option<NativeFocusWidgetSpec>> { PENDING_SPEC.get_or_init(|| Mutex::new(None)) }
pub(super) fn epoch_now_ms() -> i64 { SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64) }
fn emit_event(ev: FocusWidgetEvent) { if let Some(f) = event_cb_slot().lock().clone() { f(ev); } }

fn post_app(msg: u32, wparam: usize) {
    let h = SURFACE_HWND.load(Ordering::SeqCst);
    // SAFETY: 跨线程投递自定义消息至本进程原生专注小组件窗口。
    if h != 0 { let _ = unsafe { PostMessageW(Some(to_hwnd(h)), msg, WPARAM(wparam), LPARAM(0)) }; }
}

fn cursor_screen_pos() -> (i32, i32) {
    let mut pt = POINT::default();
    // SAFETY: pt 在栈上有效。
    if unsafe { GetCursorPos(&mut pt) }.is_ok() { (pt.x, pt.y) } else { (0, 0) }
}

#[inline]
fn signed_xy(lparam: LPARAM) -> (i32, i32) { ((lparam.0 as i32) as i16 as i32, ((lparam.0 as i32) >> 16) as i16 as i32) }

fn anchor_differs(a: &Anchor, spec: &NativeFocusWidgetSpec) -> bool {
    let fdiff = |x: Option<f64>, y: Option<f64>| match (x, y) {
        (Some(u), Some(v)) => (u - v).abs() > 1e-4, (None, None) => false, _ => true,
    };
    a.0 != spec.monitor_name || fdiff(a.1, spec.anchor_x) || fdiff(a.2, spec.anchor_y)
}

thread_local! {
    static STATE: RefCell<Option<FocusWidgetState>> = const { RefCell::new(None) };
    static IN_USE: Cell<bool> = const { Cell::new(false) };
}
fn take_state() -> Option<FocusWidgetState> { STATE.try_with(|s| s.try_borrow_mut().ok()?.take()).ok().flatten() }
fn put_state(st: FocusWidgetState) { let _ = STATE.try_with(|s| { if let Ok(mut slot) = s.try_borrow_mut() { *slot = Some(st); } }); }

/// 将 `FocusWidgetState` 移出 `thread_local!` 到栈上独占操作，确保 Win32 调用期间零 `RefCell` 借用。
struct CheckoutGuard { state: Option<FocusWidgetState> }
impl CheckoutGuard {
    fn enter() -> Option<Self> {
        if IN_USE.try_with(|f| f.replace(true)).unwrap_or(true) { return None; }
        Some(Self { state: take_state() })
    }
    fn run<R>(&mut self, f: impl FnOnce(&mut FocusWidgetState) -> R) -> Option<R> {
        let st = self.state.as_mut()?;
        let out = f(st);
        reconcile(st);
        Some(out)
    }
}
impl Drop for CheckoutGuard {
    fn drop(&mut self) {
        if let Some(st) = self.state.take() { put_state(st); }
        let _ = IN_USE.try_with(|f| f.set(false));
    }
}

fn reconcile(st: &mut FocusWidgetState) {
    for _ in 0..4 {
        let cur_gen = SHOW_GEN.load(Ordering::SeqCst);
        if cur_gen != 0 && PENDING_HIDE_GEN.compare_exchange(cur_gen, 0, Ordering::SeqCst, Ordering::SeqCst).is_ok() { st.hide_inner(); continue; }
        if let Some(spec) = pending_spec_slot().lock().take() { if st.logical_visible { let _ = st.apply_spec(spec, false); continue; } }
        if PENDING_REPOSITION.swap(false, Ordering::SeqCst) && st.logical_visible { st.reposition_inner(); continue; }
        if PENDING_PULSE.swap(false, Ordering::SeqCst) && st.logical_visible { st.start_pulse(); continue; }
        let want_cap = HIDDEN_FOR_CAPTURE.load(Ordering::SeqCst);
        if st.capture_hidden != want_cap { st.apply_capture_hidden(want_cap); continue; }
        break;
    }
}

// ───────────────────────── 状态机与生命周期 ─────────────────────────

struct FocusWidgetState {
    surface: LayeredSurface,
    spec: Option<NativeFocusWidgetSpec>,
    layout: Option<WidgetLayout>,
    anchor: Anchor,
    hovered: bool,
    hover_btn: Option<HoverBtn>,
    pressed_btn: Option<HoverBtn>,
    drag: Option<DragState>,
    pulse_started: Option<Instant>,
    logical_visible: bool,
    capture_hidden: bool,
}

impl FocusWidgetState {
    fn new() -> AppResult<Self> {
        let surface = LayeredSurface::new_with_proc("DatoFocusWidget", true, Some(focus_widget_wndproc), Some(on_timer))?;
        // Win11+ 排除抓屏避免录屏自身小组件；Win10 保留 WDA_NONE 规避 HDR 黑条（抓屏走 set_capture_hidden）
        surface.set_capturable(!super::system_info::is_win11());
        SURFACE_HWND.store(surface.hwnd_u64(), Ordering::SeqCst);
        Ok(Self {
            surface, spec: None, layout: None, anchor: (None, None, None), hovered: false,
            hover_btn: None, pressed_btn: None, drag: None, pulse_started: None,
            logical_visible: false, capture_hidden: false,
        })
    }

    fn ensure_dib(&mut self, w: u32, h: u32) -> bool {
        if self.surface.resize_dib(w, h).is_err() { LIVE_BYTES.store(0, Ordering::Relaxed); return false; }
        LIVE_BYTES.store(u64::from(w) * u64::from(h) * 4, Ordering::Relaxed);
        true
    }

    fn apply_spec(&mut self, spec: NativeFocusWidgetSpec, force_show: bool) -> Option<u64> {
        let has_anchor = spec.monitor_name.is_some() || spec.anchor_x.is_some() || spec.anchor_y.is_some();
        let need_layout = self.layout.is_none() || (self.drag.is_none() && (force_show || has_anchor) && anchor_differs(&self.anchor, &spec));
        if need_layout {
            let monitors = super::capture::list_monitors().ok()?;
            let mon = find_monitor_by_name(&monitors, spec.monitor_name.as_deref())?;
            self.layout = Some(layout_on_monitor(mon, spec.anchor_x, spec.anchor_y)?);
            self.anchor = (spec.monitor_name.clone(), spec.anchor_x, spec.anchor_y);
        }
        let layout = self.layout?;
        if !self.ensure_dib(layout.win_w, layout.win_h) { self.hide_inner(); return None; }
        self.surface.set_capturable(!super::system_info::is_win11());
        self.surface.set_click_through(spec.click_through);
        CLICK_THROUGH.store(spec.click_through, Ordering::SeqCst);
        if spec.click_through { (self.hovered, self.hover_btn, self.pressed_btn) = (false, None, None); }
        self.spec = Some(spec);
        self.sync_rect_and_cursor();
        if self.render_and_present().is_err() { self.hide_inner(); return None; }
        self.logical_visible = true;
        self.capture_hidden = HIDDEN_FOR_CAPTURE.load(Ordering::SeqCst);
        if self.capture_hidden { unsafe { let _ = ShowWindow(self.surface.hwnd(), SW_HIDE); } } // SAFETY: hwnd 归本实例所有。
        else if force_show || !self.surface.is_visible() { self.surface.show_no_activate(); }
        VISIBLE.store(!self.capture_hidden, Ordering::SeqCst);
        self.sync_tick_timer();
        Some(self.surface.hwnd_u64())
    }

    fn reposition_inner(&mut self) {
        if !self.logical_visible || self.drag.is_some() { return; }
        let Ok(monitors) = super::capture::list_monitors() else { return };
        let name = self.anchor.0.as_deref().or_else(|| self.spec.as_ref().and_then(|s| s.monitor_name.as_deref()));
        let Some(layout) = find_monitor_by_name(&monitors, name).and_then(|m| layout_on_monitor(m, self.anchor.1, self.anchor.2)) else { return };
        if !self.ensure_dib(layout.win_w, layout.win_h) { self.hide_inner(); return; }
        self.layout = Some(layout);
        self.sync_rect_and_cursor();
        let _ = self.render_and_present();
    }

    fn on_mouse_move(&mut self, hwnd: HWND, lx: i32, ly: i32, cur: (i32, i32)) {
        let Some(mut layout) = self.layout else { return };
        if let Some(mut drag) = self.drag {
            let (dx, dy) = (cur.0 - drag.start_cursor.0, cur.1 - drag.start_cursor.1);
            let just_started = !drag.moved && (dx.abs() >= DRAG_THRESHOLD_PX || dy.abs() >= DRAG_THRESHOLD_PX);
            if just_started { drag.moved = true; }
            self.drag = Some(drag);
            if just_started && (self.hovered || self.hover_btn.is_some()) {
                (self.hovered, self.hover_btn) = (false, None);
                self.sync_rect_and_cursor();
                let _ = self.render_and_present();
            }
            if drag.moved {
                (layout.pill_x, layout.pill_y) = (drag.start_pill.0 + dx, drag.start_pill.1 + dy);
                (layout.win_x, layout.win_y) = (layout.pill_x - layout.pad_px, layout.pill_y - layout.pad_px);
                self.layout = Some(layout);
                *LAST_RECT.lock() = Some((layout.pill_x, layout.pill_y, layout.pill_w, layout.pill_h));
                let _ = self.surface.present_pos_alpha(layout.win_x, layout.win_y, 255);
            }
            return;
        }
        if self.spec.as_ref().is_none_or(|s| s.click_through) { return; }
        if !TRACKING_LEAVE.swap(true, Ordering::SeqCst) {
            let mut tme = TRACKMOUSEEVENT { cbSize: std::mem::size_of::<TRACKMOUSEEVENT>() as u32, dwFlags: TME_LEAVE, hwndTrack: hwnd, dwHoverTime: 0 };
            if unsafe { TrackMouseEvent(&mut tme) }.is_err() { TRACKING_LEAVE.store(false, Ordering::SeqCst); } // SAFETY: tme 在栈上有效。
        }
        let btn = hit_hover_btn(&layout, lx as f32, ly as f32);
        if !self.hovered || self.hover_btn != btn {
            (self.hovered, self.hover_btn) = (true, btn);
            self.sync_rect_and_cursor();
            let _ = self.render_and_present();
        }
    }

    fn finish_drag(&mut self) -> Option<FocusWidgetEvent> {
        let drag = self.drag.take()?;
        if !drag.moved { return self.spec.as_ref().is_some_and(|s| s.auto_paused).then_some(FocusWidgetEvent::TogglePause); }
        let cur = self.layout?;
        let monitors = super::capture::list_monitors().ok()?;
        let mon = find_monitor_for_point(&monitors, cur.pill_x + cur.pill_w / 2, cur.pill_y + cur.pill_h / 2)?;
        let (snapped, norm_x, norm_y) = snap_to_monitor(mon, cur.pill_x, cur.pill_y);
        let scale_changed = (snapped.scale - cur.scale).abs() > 1e-3 || snapped.win_w != cur.win_w || snapped.win_h != cur.win_h;
        self.layout = Some(snapped);
        self.anchor = (Some(mon.name.clone()), Some(norm_x), Some(norm_y));
        if let Some(sp) = self.spec.as_mut() { (sp.monitor_name, sp.anchor_x, sp.anchor_y) = (Some(mon.name.clone()), Some(norm_x), Some(norm_y)); }
        self.sync_rect_and_cursor();
        if scale_changed {
            if !self.ensure_dib(snapped.win_w, snapped.win_h) { self.hide_inner(); return None; }
            let _ = self.render_and_present();
        } else {
            let _ = self.surface.present_pos_alpha(snapped.win_x, snapped.win_y, 255);
        }
        Some(FocusWidgetEvent::Moved { monitor_name: mon.name.clone(), norm_x, norm_y })
    }

    fn sync_rect_and_cursor(&self) {
        *LAST_RECT.lock() = self.layout.map(|l| (l.pill_x, l.pill_y, l.pill_w, l.pill_h));
        let hand = self.hover_btn.is_some() || (self.drag.is_none() && self.spec.as_ref().is_some_and(|s| s.auto_paused && !s.click_through));
        HAND_CURSOR.store(hand, Ordering::Relaxed);
    }

    fn sync_tick_timer(&self) {
        self.surface.kill_timer(TICK_TIMER_ID);
        if let Some(spec) = self.spec.as_ref().filter(|s| self.logical_visible && s.running && !s.paused) {
            self.surface.set_timer(TICK_TIMER_ID, spec.ms_until_next_second(epoch_now_ms()));
        }
    }

    fn on_tick(&mut self) {
        let Some(spec) = self.spec.as_ref().filter(|s| self.logical_visible && s.running && !s.paused) else {
            self.surface.kill_timer(TICK_TIMER_ID); return;
        };
        let next_ms = spec.ms_until_next_second(epoch_now_ms());
        let _ = self.render_and_present();
        self.surface.set_timer(TICK_TIMER_ID, next_ms);
    }

    fn pulse_intensity(&self) -> f32 {
        let Some(s) = self.pulse_started else { return 0.0 };
        let t = (s.elapsed().as_secs_f32() * 1000.0 / PULSE_MS).clamp(0.0, 1.0);
        if t >= 1.0 { 0.0 } else if t < 0.25 { t / 0.25 } else { 1.0 - (t - 0.25) / 0.75 }
    }

    fn start_pulse(&mut self) {
        if self.logical_visible && self.spec.is_some() { self.pulse_started = Some(Instant::now()); let _ = self.render_and_present(); self.surface.set_timer(PULSE_TIMER_ID, 16); }
    }

    fn tick_pulse(&mut self) {
        if !self.logical_visible || self.pulse_started.is_none_or(|s| s.elapsed().as_secs_f32() * 1000.0 >= PULSE_MS) {
            self.pulse_started = None; self.surface.kill_timer(PULSE_TIMER_ID);
        }
        if self.logical_visible { let _ = self.render_and_present(); }
    }

    fn render_and_present(&self) -> AppResult<()> {
        let (Some(spec), Some(layout)) = (&self.spec, &self.layout) else { return Ok(()) };
        let show_actions = self.hovered && self.drag.as_ref().is_none_or(|d| !d.moved) && !spec.click_through;
        let (hover_btn, pulse) = (if show_actions { self.hover_btn } else { None }, self.pulse_intensity());
        with_d2d(&self.surface, |rt, dw| draw_widget(rt, dw, spec, layout, show_actions, hover_btn, pulse))?;
        self.surface.present(layout.win_x, layout.win_y, 255)
    }

    fn apply_capture_hidden(&mut self, hidden: bool) {
        self.capture_hidden = hidden;
        if !self.logical_visible { return; }
        let hwnd = self.surface.hwnd();
        if hidden {
            unsafe { let _ = ShowWindow(hwnd, SW_HIDE); } // SAFETY: 抓屏期间同步隐藏（保留 DIB）。
        } else {
            // SAFETY: 抓屏结束恢复置顶无焦点显示。
            unsafe {
                let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                let _ = SetWindowPos(hwnd, Some(HWND_TOPMOST), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW);
            }
        }
        VISIBLE.store(!hidden, Ordering::SeqCst);
    }

    fn hide_inner(&mut self) {
        for id in [TICK_TIMER_ID, PULSE_TIMER_ID] { self.surface.kill_timer(id); }
        for f in [&VISIBLE, &TRACKING_LEAVE, &PENDING_PULSE, &PENDING_REPOSITION, &CLICK_THROUGH, &HAND_CURSOR] { f.store(false, Ordering::SeqCst); }
        // SAFETY: 若隐藏时右键菜单仍处于模态循环，立即关闭菜单并释放捕获。
        unsafe {
            let _ = EndMenu();
            if GetCapture() == self.surface.hwnd() { let _ = ReleaseCapture(); }
        }
        self.surface.hide();
        LIVE_BYTES.store(0, Ordering::Relaxed);
        *LAST_RECT.lock() = None;
        (self.spec, self.layout, self.hovered, self.hover_btn, self.pressed_btn, self.drag, self.pulse_started) = (None, None, false, None, None, None, None);
        (self.logical_visible, self.capture_hidden) = (false, false);
    }
}

// ───────────────────────── 公开 API ─────────────────────────

pub fn show(spec: NativeFocusWidgetSpec, cb: EventCallback) -> Option<u64> {
    let mut guard = CheckoutGuard::enter()?;
    *event_cb_slot().lock() = Some(cb);
    let _ = SHOW_GEN.fetch_add(1, Ordering::SeqCst);
    PENDING_HIDE_GEN.store(0, Ordering::SeqCst);
    for f in [&PENDING_PULSE, &PENDING_REPOSITION, &TRACKING_LEAVE] { f.store(false, Ordering::SeqCst); }
    let _ = pending_spec_slot().lock().take();
    if SURFACE_HWND.load(Ordering::SeqCst) == 0 { guard.state = None; }
    if guard.state.is_none() {
        match FocusWidgetState::new() {
            Ok(st) => guard.state = Some(st),
            Err(err) => { tracing::warn!("创建原生专注小组件失败：{err}"); return None; }
        }
    }
    guard.run(|st| { (st.hovered, st.hover_btn, st.pressed_btn, st.drag) = (false, None, None, None); st.apply_spec(spec, true) }).flatten()
}

pub fn update(spec: NativeFocusWidgetSpec) {
    if let Some(mut g) = CheckoutGuard::enter() { if g.run(|st| { if st.logical_visible { let _ = st.apply_spec(spec.clone(), false); } }).is_some() { return; } }
    *pending_spec_slot().lock() = Some(spec);
    post_app(WM_APP_UPDATE, 0);
}

pub fn hide() {
    let show_gen = SHOW_GEN.load(Ordering::SeqCst);
    if let Some(mut g) = CheckoutGuard::enter() {
        if g.run(FocusWidgetState::hide_inner).is_some() { return; }
        drop(g);
        post_app(WM_APP_HIDE, show_gen as usize);
        return;
    }
    if show_gen != 0 { PENDING_HIDE_GEN.store(show_gen, Ordering::SeqCst); }
}

pub fn set_capture_hidden(hidden: bool) {
    HIDDEN_FOR_CAPTURE.store(hidden, Ordering::SeqCst);
    if let Some(mut g) = CheckoutGuard::enter() { if g.run(|st| st.apply_capture_hidden(hidden)).is_some() { return; } drop(g); }
    post_app(WM_APP_CAPTURE_HIDE, usize::from(hidden));
}

pub fn pulse() -> bool {
    if !is_visible() { return false; }
    if let Some(mut g) = CheckoutGuard::enter() { if g.run(|st| { if st.logical_visible { st.start_pulse(); } }).is_some() { return true; } }
    PENDING_PULSE.store(true, Ordering::SeqCst);
    post_app(WM_APP_PULSE, 0);
    true
}

pub fn is_visible() -> bool { VISIBLE.load(Ordering::SeqCst) }
pub fn current_screen_rect() -> Option<(i32, i32, i32, i32)> { *LAST_RECT.lock() }
pub fn memory_bytes() -> u64 { LIVE_BYTES.load(Ordering::Relaxed) }

pub fn reassert_topmost() {
    if !VISIBLE.load(Ordering::SeqCst) || HIDDEN_FOR_CAPTURE.load(Ordering::SeqCst) { return; }
    let h = SURFACE_HWND.load(Ordering::SeqCst);
    // SAFETY: 异步置顶已可见的本进程窗口，绝不抢焦点也不触发显示。
    if h != 0 { unsafe { let _ = SetWindowPos(to_hwnd(h), Some(HWND_TOPMOST), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS); } }
}

pub fn reposition() {
    if let Some(mut g) = CheckoutGuard::enter() { if g.run(FocusWidgetState::reposition_inner).is_some() { return; } }
    PENDING_REPOSITION.store(true, Ordering::SeqCst);
    post_app(WM_APP_REPOSITION, 0);
}

// ───────────────────────── 原生右键菜单与消息循环 ─────────────────────────

fn show_context_menu(hwnd: HWND) {
    let info = CheckoutGuard::enter().and_then(|mut g| g.run(|st| st.spec.as_ref().map(|s| (s.paused, s.can_dock_island, s.dark))).flatten());
    let Some((paused, can_dock_island, dark)) = info else { return };
    super::effects::sync_native_menu_theme(Some(dark));
    let (sx, sy) = cursor_screen_pos();
    // SAFETY: 菜单在 CheckoutGuard 释放后运行模态循环，退出前销毁菜单句柄并按需归还前台焦点。
    let cmd = unsafe {
        let Ok(menu) = CreatePopupMenu() else { return };
        let add = |flags, id: u32, text: &str| {
            let loc = crate::i18n::localize(text);
            let w = wide(&loc);
            let _ = AppendMenuW(menu, flags, id as usize, pcwstr(&w));
        };
        add(MF_STRING, CMD_TOGGLE_PAUSE, if paused { "继续" } else { "暂停" });
        add(MF_STRING, CMD_FINISH, "完成并复盘");
        add(MF_STRING, CMD_OPEN_REVIEW, "查看复盘");
        let _ = AppendMenuW(menu, MF_SEPARATOR, 0, None);
        if can_dock_island { add(MF_STRING, CMD_DOCK_ISLAND, "收回灵动岛"); }
        add(MF_STRING, CMD_HIDE_WIDGET, "隐藏小组件");
        let prev_fg = GetForegroundWindow();
        if !SetForegroundWindow(hwnd).as_bool() {
            let _ = super::input::focus_window(WindowHandle(handle_of(hwnd)));
        }
        let picked = TrackPopupMenuEx(menu, (TPM_RETURNCMD | TPM_RIGHTBUTTON | TPM_NONOTIFY).0, sx, sy, hwnd, None);
        let _ = PostMessageW(Some(hwnd), WM_NULL, WPARAM(0), LPARAM(0));
        let _ = DestroyMenu(menu);
        let cmd = picked.0 as u32;
        if cmd != CMD_OPEN_REVIEW && !prev_fg.0.is_null() && prev_fg != hwnd && IsWindow(Some(prev_fg)).as_bool() {
            let _ = SetForegroundWindow(prev_fg);
        }
        cmd
    };
    if !VISIBLE.load(Ordering::Acquire) { return; }
    let (cx, cy) = cursor_screen_pos();
    if !LAST_RECT.lock().is_some_and(|r| point_in_capsule(cx, cy, r)) {
        if let Some(mut g) = CheckoutGuard::enter() {
            let _ = g.run(|st| { if st.hovered || st.hover_btn.is_some() { (st.hovered, st.hover_btn) = (false, None); st.sync_rect_and_cursor(); let _ = st.render_and_present(); } });
        }
    }
    if !VISIBLE.load(Ordering::Acquire) { return; }
    let ev = match cmd {
        CMD_TOGGLE_PAUSE => Some(FocusWidgetEvent::TogglePause),
        CMD_FINISH => Some(FocusWidgetEvent::Finish),
        CMD_OPEN_REVIEW => Some(FocusWidgetEvent::OpenReview),
        CMD_DOCK_ISLAND => Some(FocusWidgetEvent::DockToIsland),
        CMD_HIDE_WIDGET => Some(FocusWidgetEvent::HideWidget),
        _ => None,
    };
    if let Some(ev) = ev { emit_event(ev); }
}

fn on_timer(_hwnd: HWND, id: usize) {
    if let Some(mut g) = CheckoutGuard::enter() {
        match id {
            TICK_TIMER_ID => { let _ = g.run(FocusWidgetState::on_tick); }
            PULSE_TIMER_ID => { let _ = g.run(FocusWidgetState::tick_pulse); }
            _ => {}
        }
    }
}

unsafe extern "system" fn focus_widget_wndproc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match msg {
        WM_NCHITTEST => {
            if CLICK_THROUGH.load(Ordering::SeqCst) { return LRESULT(HTTRANSPARENT as isize); }
            let (sx, sy) = signed_xy(lparam);
            return LRESULT(if LAST_RECT.lock().is_some_and(|r| point_in_capsule(sx, sy, r)) { HTCLIENT as isize } else { HTTRANSPARENT as isize });
        }
        WM_MOUSEACTIVATE => return LRESULT(MA_NOACTIVATE as isize),
        WM_SETCURSOR => {
            if ((lparam.0 as u32) & 0xFFFF) == HTCLIENT {
                let id = if HAND_CURSOR.load(Ordering::Relaxed) { IDC_HAND } else { IDC_ARROW };
                // SAFETY: 加载系统标准光标。
                if let Ok(cur) = unsafe { LoadCursorW(None, id) } { unsafe { let _ = SetCursor(Some(cur)); } return LRESULT(1); }
            }
            return unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }; // SAFETY: 转发默认窗口过程。
        }
        WM_MOUSEMOVE => {
            let ((lx, ly), cur) = (signed_xy(lparam), cursor_screen_pos());
            if let Some(mut g) = CheckoutGuard::enter() { let _ = g.run(|st| st.on_mouse_move(hwnd, lx, ly, cur)); }
            return LRESULT(0);
        }
        WM_MOUSELEAVE => {
            TRACKING_LEAVE.store(false, Ordering::SeqCst);
            if let Some(mut g) = CheckoutGuard::enter() {
                let _ = g.run(|st| { if st.drag.is_none() && (st.hovered || st.hover_btn.is_some()) { (st.hovered, st.hover_btn) = (false, None); st.sync_rect_and_cursor(); let _ = st.render_and_present(); } });
            }
            return LRESULT(0);
        }
        WM_LBUTTONDOWN => {
            let ((lx, ly), cur) = (signed_xy(lparam), cursor_screen_pos());
            let capture = CheckoutGuard::enter().and_then(|mut g| g.run(|st| {
                if !st.logical_visible || st.spec.as_ref().is_none_or(|s| s.click_through) { return false; }
                let Some(layout) = st.layout else { return false };
                if st.hovered { if let Some(btn) = hit_hover_btn(&layout, lx as f32, ly as f32) { st.pressed_btn = Some(btn); return true; } }
                st.drag = Some(DragState { start_cursor: cur, start_pill: (layout.pill_x, layout.pill_y), moved: false });
                true
            })).unwrap_or(false);
            if capture { unsafe { let _ = SetCapture(hwnd); } } // SAFETY: 在 CheckoutGuard 外捕获鼠标。
            return LRESULT(0);
        }
        WM_LBUTTONUP => {
            let (lx, ly) = signed_xy(lparam);
            // SAFETY: 只读查询当前线程鼠标捕获句柄。
            let had_capture = unsafe { GetCapture() == hwnd };
            let ev = CheckoutGuard::enter().and_then(|mut g| g.run(|st| {
                if let Some(btn) = st.pressed_btn.take() {
                    let hit = st.layout.and_then(|l| hit_hover_btn(&l, lx as f32, ly as f32));
                    return (hit == Some(btn)).then_some(match btn { HoverBtn::PausePlay => FocusWidgetEvent::TogglePause, HoverBtn::Finish => FocusWidgetEvent::Finish });
                }
                st.finish_drag()
            }).flatten());
            if had_capture {
                // SAFETY: CheckoutGuard 已释放且 pressed_btn/drag 已消费，释放捕获时同步 WM_CAPTURECHANGED 不会吞掉点击。
                unsafe { if GetCapture() == hwnd { let _ = ReleaseCapture(); } }
            }
            if let Some(ev) = ev { emit_event(ev); }
            return LRESULT(0);
        }
        WM_CAPTURECHANGED => {
            let ev = CheckoutGuard::enter().and_then(|mut g| g.run(|st| {
                st.pressed_btn = None;
                st.drag.is_some_and(|d| d.moved).then(|| st.finish_drag()).flatten().or_else(|| { st.drag = None; None })
            }).flatten());
            if let Some(ev) = ev { emit_event(ev); }
            return LRESULT(0);
        }
        WM_RBUTTONUP => {
            if VISIBLE.load(Ordering::SeqCst) && !CLICK_THROUGH.load(Ordering::SeqCst) {
                let dragging = CheckoutGuard::enter().and_then(|mut g| g.run(|st| st.drag.is_some())).unwrap_or(true);
                if !dragging { show_context_menu(hwnd); }
            }
            return LRESULT(0);
        }
        WM_APP_HIDE => {
            let cur_gen = SHOW_GEN.load(Ordering::SeqCst);
            if (cur_gen as usize) == wparam.0 {
                if let Some(mut g) = CheckoutGuard::enter() { let _ = g.run(FocusWidgetState::hide_inner); }
                else if cur_gen != 0 { PENDING_HIDE_GEN.store(cur_gen, Ordering::SeqCst); }
            }
            return LRESULT(0);
        }
        WM_APP_UPDATE => {
            if let Some(spec) = pending_spec_slot().lock().take() {
                if let Some(mut g) = CheckoutGuard::enter() { let _ = g.run(|st| { if st.logical_visible { let _ = st.apply_spec(spec, false); } }); }
                else { *pending_spec_slot().lock() = Some(spec); }
            }
            return LRESULT(0);
        }
        WM_APP_CAPTURE_HIDE => { let h = HIDDEN_FOR_CAPTURE.load(Ordering::SeqCst); if let Some(mut g) = CheckoutGuard::enter() { let _ = g.run(|st| st.apply_capture_hidden(h)); } return LRESULT(0); }
        WM_APP_PULSE => {
            PENDING_PULSE.store(false, Ordering::SeqCst);
            if let Some(mut g) = CheckoutGuard::enter() { let _ = g.run(|st| { if st.logical_visible { st.start_pulse(); } }); } else { PENDING_PULSE.store(true, Ordering::SeqCst); }
            return LRESULT(0);
        }
        WM_APP_REPOSITION => {
            PENDING_REPOSITION.store(false, Ordering::SeqCst);
            if let Some(mut g) = CheckoutGuard::enter() { let _ = g.run(FocusWidgetState::reposition_inner); } else { PENDING_REPOSITION.store(true, Ordering::SeqCst); }
            return LRESULT(0);
        }
        WM_NCDESTROY => {
            SURFACE_HWND.store(0, Ordering::SeqCst); LIVE_BYTES.store(0, Ordering::Relaxed); *LAST_RECT.lock() = None;
            for f in [&VISIBLE, &HIDDEN_FOR_CAPTURE, &TRACKING_LEAVE, &PENDING_PULSE, &PENDING_REPOSITION, &CLICK_THROUGH, &HAND_CURSOR] { f.store(false, Ordering::SeqCst); }
            return unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }; // SAFETY: 转发默认窗口过程。
        }
        _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }, // SAFETY: 转发默认窗口过程。
    }
}
