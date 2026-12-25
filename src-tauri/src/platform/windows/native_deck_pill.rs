//! 原生边缘便签静息药丸（Windows 专属，零 WebView2、稳态 0Hz 零定时器）。
//!
//! 复刻 `NotesDeckView.tsx` + `notes-deck.css` State 01 视觉与几何（Dots 细胶囊 / Stack 叠层便签栈，
//! 支持右/左/底三边吸附、400ms 收入脉动、倒计时双截进度条与逾期刻点）；
//! - 严格遵循 `Option::take()` + `IN_USE` 租约守卫，绝不跨 Win32 调用持有 `RefCell` 借用；
//! - `WM_NCHITTEST` 对阴影留白区返回 `HTTRANSPARENT`，对药丸本体与 3dp 贴边缝（涂 `alpha = 1/255`
//!   隐形像素）返回 `HTCLIENT`，保证鼠标甩到屏幕最边缘 100% 命中；
//! - 抓屏瞬间通过同步 `SW_HIDE` / `SW_SHOWNOACTIVATE` 隐显，静息态保持 `WDA_NONE` 规避 Win10 HDR 黑条。

use std::cell::{Cell, RefCell};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Instant;

use parking_lot::Mutex;
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM};
use windows::Win32::Graphics::Direct2D::Common::{D2D1_COLOR_F, D2D_RECT_F};
use windows::Win32::Graphics::Direct2D::{
    ID2D1DCRenderTarget, ID2D1StrokeStyle, D2D1_ELLIPSE, D2D1_ROUNDED_RECT,
};
use windows::Win32::UI::WindowsAndMessaging::{
    DefWindowProcW, GetCursorPos, LoadCursorW, PostMessageW, SetCursor, SetWindowPos, ShowWindow,
    HTCLIENT, HTTRANSPARENT, HWND_TOPMOST, IDC_HAND, MA_NOACTIVATE, SWP_NOACTIVATE, SWP_NOMOVE,
    SWP_NOSIZE, SWP_SHOWWINDOW, SW_HIDE, SW_SHOWNOACTIVATE, WM_APP, WM_LBUTTONDOWN,
    WM_MOUSEACTIVATE, WM_MOUSEMOVE, WM_NCDESTROY, WM_NCHITTEST, WM_RBUTTONUP, WM_SETCURSOR,
};
use windows_numerics::{Matrix3x2, Vector2};

use super::native_hud::{d2d_color, draw_soft_shadow_rrect, with_d2d, LayeredSurface};
use super::util::hwnd as to_hwnd;
use crate::error::AppResult;
use crate::platform::{DeckPillEvent, NativeDeckPillSpec};

const PULSE_TIMER_ID: usize = 1;
const FRAME_MS: u32 = 16;
const PULSE_MS: f32 = 400.0;
const HOVER_THROTTLE_MS: u64 = 180;
const PAD_DP: f32 = 18.0;
const EDGE_GAP_DP: f32 = 3.0;
const PILL_THICK_DP: f32 = 12.0;
const STACK_THICK_DP: f32 = 20.0;
const STACK_LEN_DP: f32 = 48.0;

const WM_APP_HIDE: u32 = WM_APP + 1;
const WM_APP_UPDATE: u32 = WM_APP + 2;
const WM_APP_PULSE: u32 = WM_APP + 3;
const WM_APP_CAPTURE_HIDE: u32 = WM_APP + 4;

type EventCallback = Arc<dyn Fn(DeckPillEvent) + Send + Sync>;

#[derive(Clone, Copy, Debug, Default)]
struct ScreenRect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

impl ScreenRect {
    #[inline]
    fn contains(self, x: i32, y: i32) -> bool {
        x >= self.left && x < self.right && y >= self.top && y < self.bottom
    }
}

static SURFACE_HWND: AtomicU64 = AtomicU64::new(0);
static LIVE_BYTES: AtomicU64 = AtomicU64::new(0);
static VISIBLE: AtomicBool = AtomicBool::new(false);
static HIDDEN_FOR_CAPTURE: AtomicBool = AtomicBool::new(false);
static SHOW_GEN: AtomicU64 = AtomicU64::new(0);
static PENDING_HIDE_GEN: AtomicU64 = AtomicU64::new(0);
static LAST_HOVER_MS: AtomicU64 = AtomicU64::new(0);

static EPOCH: OnceLock<Instant> = OnceLock::new();
static HIT_SCREEN_RECT: Mutex<ScreenRect> = Mutex::new(ScreenRect { left: 0, top: 0, right: 0, bottom: 0 });
static EVENT_CB: OnceLock<Mutex<Option<EventCallback>>> = OnceLock::new();
static PENDING_SPEC: OnceLock<Mutex<Option<NativeDeckPillSpec>>> = OnceLock::new();
static PENDING_PULSE: OnceLock<Mutex<Option<(u8, u8, u8)>>> = OnceLock::new();

fn event_cb_slot() -> &'static Mutex<Option<EventCallback>> { EVENT_CB.get_or_init(|| Mutex::new(None)) }
fn pending_spec_slot() -> &'static Mutex<Option<NativeDeckPillSpec>> { PENDING_SPEC.get_or_init(|| Mutex::new(None)) }
fn pending_pulse_slot() -> &'static Mutex<Option<(u8, u8, u8)>> { PENDING_PULSE.get_or_init(|| Mutex::new(None)) }
fn now_ms() -> u64 { EPOCH.get_or_init(Instant::now).elapsed().as_millis() as u64 + 1 }

thread_local! {
    static STATE: RefCell<Option<DeckPillState>> = const { RefCell::new(None) };
    static IN_USE: Cell<bool> = const { Cell::new(false) };
}

fn take_state() -> Option<DeckPillState> {
    STATE.try_with(|s| s.try_borrow_mut().ok()?.take()).ok().flatten()
}

fn put_state(st: DeckPillState) {
    let _ = STATE.try_with(|s| {
        if let Ok(mut slot) = s.try_borrow_mut() { *slot = Some(st); }
    });
}

/// 将 `DeckPillState` 移出 `thread_local!` 到栈上独占操作，确保 Win32 调用期间零 `RefCell` 借用。
struct CheckoutGuard {
    state: Option<DeckPillState>,
}

impl CheckoutGuard {
    fn enter() -> Option<Self> {
        if IN_USE.try_with(|flag| flag.replace(true)).unwrap_or(true) { return None; }
        Some(Self { state: take_state() })
    }

    fn run<R>(&mut self, f: impl FnOnce(&mut DeckPillState) -> R) -> Option<R> {
        let st = self.state.as_mut()?;
        let out = f(st);
        reconcile(st);
        Some(out)
    }
}

impl Drop for CheckoutGuard {
    fn drop(&mut self) {
        if let Some(st) = self.state.take() { put_state(st); }
        let _ = IN_USE.try_with(|flag| flag.set(false));
    }
}

fn reconcile(st: &mut DeckPillState) {
    for _ in 0..4 {
        let cur_gen = SHOW_GEN.load(Ordering::SeqCst);
        if cur_gen != 0 && PENDING_HIDE_GEN.compare_exchange(cur_gen, 0, Ordering::SeqCst, Ordering::SeqCst).is_ok() {
            st.hide_inner();
            continue;
        }
        if let Some(spec) = pending_spec_slot().lock().take() {
            if st.logical_visible { let _ = st.apply_spec(spec, false); continue; }
        }
        if let Some(rgb) = pending_pulse_slot().lock().take() {
            if st.logical_visible { st.start_pulse(rgb); continue; }
        }
        let want_cap = HIDDEN_FOR_CAPTURE.load(Ordering::SeqCst);
        if st.capture_hidden != want_cap { st.apply_capture_hidden(want_cap); continue; }
        break;
    }
}

#[derive(Clone, Copy, Debug)]
struct PillLayout {
    win_x: i32,
    win_y: i32,
    win_w: u32,
    win_h: u32,
    pill_rect: D2D_RECT_F,
    hit_local: D2D_RECT_F,
    hit_screen: ScreenRect,
}

fn compute_layout(spec: &NativeDeckPillSpec) -> Option<PillLayout> {
    let (s, wa) = (spec.scale.max(0.5), spec.work_area);
    if wa.width == 0 || wa.height == 0 { return None; }
    let ratio = (spec.dock_ratio as f32).clamp(0.12, 0.88);
    let edge = spec.edge;
    let axis_span_dp = if edge == 2 { wa.width as f32 / s } else { wa.height as f32 / s };
    let n = spec.dashes.len().min(10);
    let pill_len_dp = if spec.stack_style {
        STACK_LEN_DP
    } else if n == 0 {
        34.0
    } else {
        n as f32 * 14.0 + (n as f32 - 1.0) * 4.0 + 10.0
    };
    let pill_offset_dp = (axis_span_dp * ratio - pill_len_dp * 0.5)
        .clamp(18.0, (axis_span_dp - pill_len_dp - 18.0).max(18.0));

    let body_thick_dp = if spec.stack_style { STACK_THICK_DP } else { PILL_THICK_DP };
    let gap_dp = if spec.stack_style { 0.0 } else { EDGE_GAP_DP };
    let (cross_dp, along_dp) = (PAD_DP + body_thick_dp + gap_dp, pill_len_dp + PAD_DP * 2.0);
    let (cross_px, along_px) = ((cross_dp * s).ceil().max(1.0) as u32, (along_dp * s).ceil().max(1.0) as u32);
    let offset_px = ((pill_offset_dp - PAD_DP) * s).round() as i32;

    let (win_w, win_h, win_x, win_y, pill_rect, hit_local) = match edge {
        1 => {
            let pr = D2D_RECT_F { left: gap_dp * s, top: PAD_DP * s, right: (gap_dp + body_thick_dp) * s, bottom: (PAD_DP + pill_len_dp) * s };
            let hr = D2D_RECT_F { left: 0.0, top: (pr.top - 4.0 * s).max(0.0), right: (pr.right + 3.0 * s).min(cross_px as f32), bottom: (pr.bottom + 4.0 * s).min(along_px as f32) };
            (cross_px, along_px, wa.x, wa.y + offset_px, pr, hr)
        }
        2 => {
            let pr = D2D_RECT_F { left: PAD_DP * s, top: PAD_DP * s, right: (PAD_DP + pill_len_dp) * s, bottom: (PAD_DP + body_thick_dp) * s };
            let hr = D2D_RECT_F { left: (pr.left - 4.0 * s).max(0.0), top: (pr.top - 3.0 * s).max(0.0), right: (pr.right + 4.0 * s).min(along_px as f32), bottom: cross_px as f32 };
            (along_px, cross_px, wa.x + offset_px, wa.bottom() - cross_px as i32, pr, hr)
        }
        _ => {
            let pr = D2D_RECT_F { left: PAD_DP * s, top: PAD_DP * s, right: (PAD_DP + body_thick_dp) * s, bottom: (PAD_DP + pill_len_dp) * s };
            let hr = D2D_RECT_F { left: (pr.left - 3.0 * s).max(0.0), top: (pr.top - 4.0 * s).max(0.0), right: cross_px as f32, bottom: (pr.bottom + 4.0 * s).min(along_px as f32) };
            (cross_px, along_px, wa.right() - cross_px as i32, wa.y + offset_px, pr, hr)
        }
    };

    let hit_screen = ScreenRect {
        left: win_x + hit_local.left.floor() as i32,
        top: win_y + hit_local.top.floor() as i32,
        right: win_x + hit_local.right.ceil() as i32,
        bottom: win_y + hit_local.bottom.ceil() as i32,
    };
    Some(PillLayout { win_x, win_y, win_w, win_h, pill_rect, hit_local, hit_screen })
}

struct PulseAnim { started: Instant, rgb: (u8, u8, u8) }

struct DeckPillState {
    surface: LayeredSurface,
    spec: Option<NativeDeckPillSpec>,
    layout: Option<PillLayout>,
    pulse: Option<PulseAnim>,
    logical_visible: bool,
    capture_hidden: bool,
}

impl DeckPillState {
    fn new() -> AppResult<Self> {
        let surface = LayeredSurface::new_with_proc("DatoNotesDeckPill", true, Some(deck_pill_wndproc), Some(on_timer))?;
        SURFACE_HWND.store(surface.hwnd_u64(), Ordering::SeqCst);
        Ok(Self { surface, spec: None, layout: None, pulse: None, logical_visible: false, capture_hidden: false })
    }

    fn apply_spec(&mut self, spec: NativeDeckPillSpec, force_show: bool) -> Option<u64> {
        let layout = compute_layout(&spec)?;
        if self.surface.resize_dib(layout.win_w, layout.win_h).is_err() {
            LIVE_BYTES.store(0, Ordering::Relaxed);
            return None;
        }
        LIVE_BYTES.store(u64::from(layout.win_w) * u64::from(layout.win_h) * 4, Ordering::Relaxed);
        self.surface.set_capturable(spec.capturable);
        (self.spec, self.layout) = (Some(spec), Some(layout));
        *HIT_SCREEN_RECT.lock() = layout.hit_screen;

        let pulse_frame = self.eval_pulse(Instant::now());
        if self.render_and_present(pulse_frame).is_err() {
            self.hide_inner();
            return None;
        }
        self.logical_visible = true;
        self.capture_hidden = HIDDEN_FOR_CAPTURE.load(Ordering::SeqCst);
        if self.capture_hidden {
            // SAFETY: hwnd 归本实例所有，抓屏隐藏期间保持隐藏不闪烁。
            unsafe { let _ = ShowWindow(self.surface.hwnd(), SW_HIDE); }
        } else if force_show || !self.surface.is_visible() {
            self.surface.show_no_activate();
        }
        VISIBLE.store(!self.capture_hidden, Ordering::SeqCst);
        Some(self.surface.hwnd_u64())
    }

    fn start_pulse(&mut self, rgb: (u8, u8, u8)) {
        if !self.logical_visible || self.spec.is_none() { return; }
        self.pulse = Some(PulseAnim { started: Instant::now(), rgb });
        let frame = self.eval_pulse(Instant::now());
        let _ = self.render_and_present(frame);
        self.surface.set_timer(PULSE_TIMER_ID, FRAME_MS);
    }

    fn tick(&mut self) {
        if !self.logical_visible || self.pulse.is_none() { self.surface.kill_timer(PULSE_TIMER_ID); return; }
        let frame = self.eval_pulse(Instant::now());
        let _ = self.render_and_present(frame);
        if self.pulse.is_none() { self.surface.kill_timer(PULSE_TIMER_ID); }
    }

    fn eval_pulse(&mut self, now: Instant) -> Option<(f32, (u8, u8, u8))> {
        let p = self.pulse.as_ref()?;
        let t = (now.saturating_duration_since(p.started).as_secs_f32() * 1000.0 / PULSE_MS).clamp(0.0, 1.0);
        if t >= 1.0 { self.pulse = None; return None; }
        let intensity = if t < 0.26 { ease_out_cubic(t / 0.26) } else { 1.0 - ease_out_cubic((t - 0.26) / 0.74) };
        Some((intensity.clamp(0.0, 1.0), p.rgb))
    }

    fn render_and_present(&self, pulse: Option<(f32, (u8, u8, u8))>) -> AppResult<()> {
        let (Some(spec), Some(layout)) = (&self.spec, &self.layout) else { return Ok(()) };
        with_d2d(&self.surface, |rt, _| draw_pill(rt, spec, layout, pulse))?;
        self.surface.present(layout.win_x, layout.win_y, 255)
    }

    fn apply_capture_hidden(&mut self, hidden: bool) {
        self.capture_hidden = hidden;
        if !self.logical_visible { return; }
        let hwnd = self.surface.hwnd();
        if hidden {
            // SAFETY: 抓屏期间同步隐藏窗口（不释放 DIB，恢复时零重绘）。
            unsafe { let _ = ShowWindow(hwnd, SW_HIDE); }
            VISIBLE.store(false, Ordering::SeqCst);
        } else {
            // SAFETY: 抓屏结束恢复置顶无焦点显示。
            unsafe {
                let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                let _ = SetWindowPos(hwnd, Some(HWND_TOPMOST), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW);
            }
            VISIBLE.store(true, Ordering::SeqCst);
        }
    }

    fn hide_inner(&mut self) {
        self.surface.kill_timer(PULSE_TIMER_ID);
        self.surface.hide();
        LIVE_BYTES.store(0, Ordering::Relaxed);
        (self.pulse, self.spec, self.layout) = (None, None, None);
        (self.logical_visible, self.capture_hidden) = (false, false);
        let _ = pending_pulse_slot().lock().take();
        *HIT_SCREEN_RECT.lock() = ScreenRect::default();
        VISIBLE.store(false, Ordering::SeqCst);
        LAST_HOVER_MS.store(0, Ordering::SeqCst);
    }
}

/// 在 UI 线程显示或刷新原生边缘便签静息药丸；成功返回原生 HWND。
pub fn show(spec: NativeDeckPillSpec, on_event: EventCallback) -> Option<u64> {
    let mut guard = CheckoutGuard::enter()?;
    *event_cb_slot().lock() = Some(on_event);
    let _ = SHOW_GEN.fetch_add(1, Ordering::SeqCst);
    PENDING_HIDE_GEN.store(0, Ordering::SeqCst);
    let _ = pending_spec_slot().lock().take();
    let _ = pending_pulse_slot().lock().take();
    LAST_HOVER_MS.store(0, Ordering::SeqCst);

    if SURFACE_HWND.load(Ordering::SeqCst) == 0 {
        guard.state = None;
    }
    if guard.state.is_none() {
        match DeckPillState::new() {
            Ok(st) => guard.state = Some(st),
            Err(err) => { tracing::warn!("创建原生边缘便签药丸失败：{err}"); return None; }
        }
    }
    guard.run(|st| st.apply_spec(spec, true)).flatten()
}

/// 更新已显示的原生边缘便签药丸（任意线程可调用）。
pub fn update(spec: NativeDeckPillSpec) {
    if let Some(mut guard) = CheckoutGuard::enter() {
        if guard.run(|st| { if st.logical_visible { let _ = st.apply_spec(spec.clone(), false); } }).is_some() {
            return;
        }
    }
    *pending_spec_slot().lock() = Some(spec);
    let h = SURFACE_HWND.load(Ordering::SeqCst);
    if h != 0 {
        // SAFETY: 跨线程投递刷新消息至本进程原生药丸窗口。
        let _ = unsafe { PostMessageW(Some(to_hwnd(h)), WM_APP_UPDATE, WPARAM(0), LPARAM(0)) };
    }
}

/// 在原生边缘便签药丸上播放 400ms 收入脉动（任意线程可调用）。
pub fn pulse(rgb: (u8, u8, u8)) {
    if let Some(mut guard) = CheckoutGuard::enter() {
        if guard.run(|st| { if st.logical_visible { st.start_pulse(rgb); } }).is_some() {
            return;
        }
    }
    *pending_pulse_slot().lock() = Some(rgb);
    let h = SURFACE_HWND.load(Ordering::SeqCst);
    if h != 0 {
        // SAFETY: 跨线程投递脉动消息至本进程原生药丸窗口。
        let _ = unsafe { PostMessageW(Some(to_hwnd(h)), WM_APP_PULSE, WPARAM(0), LPARAM(0)) };
    }
}

/// 隐藏原生边缘便签药丸并释放 DIB 像素内存（任意线程可调用）。
pub fn hide() {
    let show_gen = SHOW_GEN.load(Ordering::SeqCst);
    if let Some(mut guard) = CheckoutGuard::enter() {
        if guard.run(DeckPillState::hide_inner).is_some() { return; }
        drop(guard);
        let h = SURFACE_HWND.load(Ordering::SeqCst);
        if h != 0 {
            // SAFETY: 跨线程投递带代际号的隐藏消息，防误伤新显示。
            let _ = unsafe { PostMessageW(Some(to_hwnd(h)), WM_APP_HIDE, WPARAM(show_gen as usize), LPARAM(0)) };
        }
        return;
    }
    if show_gen != 0 { PENDING_HIDE_GEN.store(show_gen, Ordering::SeqCst); }
}

/// 抓屏瞬间同步隐藏/恢复原生药丸（保留 `WDA_NONE` 避免 Win10 HDR 黑条）。
pub fn set_hidden_for_capture(hidden: bool) {
    HIDDEN_FOR_CAPTURE.store(hidden, Ordering::SeqCst);
    if let Some(mut guard) = CheckoutGuard::enter() {
        if guard.run(|st| st.apply_capture_hidden(hidden)).is_some() { return; }
        drop(guard);
    }
    let h = SURFACE_HWND.load(Ordering::SeqCst);
    if h != 0 {
        // SAFETY: 跨线程投递抓屏隐显切换消息。
        let _ = unsafe { PostMessageW(Some(to_hwnd(h)), WM_APP_CAPTURE_HIDE, WPARAM(usize::from(hidden)), LPARAM(0)) };
    }
}

/// 原生边缘便签药丸当前是否可见（任意线程可读）。
pub fn is_visible() -> bool { VISIBLE.load(Ordering::SeqCst) }
/// 原生边缘便签药丸当前活跃 DIB 像素字节数（任意线程可读，隐藏为 0）。
pub fn memory_bytes() -> u64 { LIVE_BYTES.load(Ordering::Relaxed) }

fn emit_event(ev: DeckPillEvent) {
    if let Some(f) = event_cb_slot().lock().clone() { f(ev); }
}

fn cursor_screen_pos() -> (i32, i32) {
    let mut pt = POINT::default();
    // SAFETY: pt 在栈上有效。
    if unsafe { GetCursorPos(&mut pt) }.is_ok() { (pt.x, pt.y) } else { (0, 0) }
}

fn on_timer(_hwnd: HWND, id: usize) {
    if id != PULSE_TIMER_ID { return; }
    if let Some(mut guard) = CheckoutGuard::enter() { let _ = guard.run(DeckPillState::tick); }
}

unsafe extern "system" fn deck_pill_wndproc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match msg {
        WM_NCHITTEST => {
            let (sx, sy) = ((lparam.0 as i32) as i16 as i32, ((lparam.0 as i32) >> 16) as i16 as i32);
            return LRESULT(if HIT_SCREEN_RECT.lock().contains(sx, sy) {
                HTCLIENT as isize
            } else {
                HTTRANSPARENT as isize
            });
        }
        WM_MOUSEACTIVATE => return LRESULT(MA_NOACTIVATE as isize),
        WM_SETCURSOR => {
            if ((lparam.0 as u32) & 0xFFFF) == HTCLIENT {
                // SAFETY: 加载系统标准手型光标。
                if let Ok(cur) = unsafe { LoadCursorW(None, IDC_HAND) } {
                    unsafe { let _ = SetCursor(Some(cur)); }
                    return LRESULT(1);
                }
            }
            // SAFETY: 转发默认窗口过程。
            return unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) };
        }
        WM_MOUSEMOVE => {
            if VISIBLE.load(Ordering::SeqCst) {
                let (t, prev) = (now_ms(), LAST_HOVER_MS.load(Ordering::Relaxed));
                if prev == 0 || t.saturating_sub(prev) >= HOVER_THROTTLE_MS {
                    LAST_HOVER_MS.store(t, Ordering::Relaxed);
                    let (x, y) = cursor_screen_pos();
                    emit_event(DeckPillEvent::Hover { x, y });
                }
            }
            return LRESULT(0);
        }
        WM_LBUTTONDOWN => {
            if VISIBLE.load(Ordering::SeqCst) {
                let (x, y) = cursor_screen_pos();
                emit_event(DeckPillEvent::Click { x, y });
            }
            return LRESULT(0);
        }
        WM_RBUTTONUP => {
            if VISIBLE.load(Ordering::SeqCst) { emit_event(DeckPillEvent::RightClick); }
            return LRESULT(0);
        }
        WM_APP_HIDE => {
            let cur_gen = SHOW_GEN.load(Ordering::SeqCst);
            if (cur_gen as usize) == wparam.0 {
                if let Some(mut guard) = CheckoutGuard::enter() {
                    let _ = guard.run(DeckPillState::hide_inner);
                } else if cur_gen != 0 {
                    PENDING_HIDE_GEN.store(cur_gen, Ordering::SeqCst);
                }
            }
            return LRESULT(0);
        }
        WM_APP_UPDATE => {
            if let Some(spec) = pending_spec_slot().lock().take() {
                if let Some(mut guard) = CheckoutGuard::enter() {
                    let _ = guard.run(|st| { if st.logical_visible { let _ = st.apply_spec(spec, false); } });
                } else {
                    *pending_spec_slot().lock() = Some(spec);
                }
            }
            return LRESULT(0);
        }
        WM_APP_PULSE => {
            if let Some(rgb) = pending_pulse_slot().lock().take() {
                if let Some(mut guard) = CheckoutGuard::enter() {
                    let _ = guard.run(|st| { if st.logical_visible { st.start_pulse(rgb); } });
                } else {
                    *pending_pulse_slot().lock() = Some(rgb);
                }
            }
            return LRESULT(0);
        }
        WM_APP_CAPTURE_HIDE => {
            let hidden = HIDDEN_FOR_CAPTURE.load(Ordering::SeqCst);
            if let Some(mut guard) = CheckoutGuard::enter() {
                let _ = guard.run(|st| st.apply_capture_hidden(hidden));
            }
            return LRESULT(0);
        }
        WM_NCDESTROY => {
            SURFACE_HWND.store(0, Ordering::SeqCst);
            LIVE_BYTES.store(0, Ordering::Relaxed);
            VISIBLE.store(false, Ordering::SeqCst);
            HIDDEN_FOR_CAPTURE.store(false, Ordering::SeqCst);
            *HIT_SCREEN_RECT.lock() = ScreenRect::default();
            // SAFETY: 转发默认窗口过程。
            return unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) };
        }
        // SAFETY: 转发默认窗口过程。
        _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
    }
}

// ───────────────────────── Direct2D 绘制（State 01：Dots / Stack） ─────────────────────────

#[inline]
fn ease_out_cubic(t: f32) -> f32 { let u = 1.0 - t.clamp(0.0, 1.0); 1.0 - u * u * u }

fn fill_rrect(rt: &ID2D1DCRenderTarget, rect: D2D_RECT_F, radius: f32, color: D2D1_COLOR_F) -> windows::core::Result<()> {
    let rr = D2D1_ROUNDED_RECT { rect, radiusX: radius, radiusY: radius };
    // SAFETY: rt 处于 BeginDraw。
    unsafe { let b = rt.CreateSolidColorBrush(&color, None)?; rt.FillRoundedRectangle(&rr, &b); }
    Ok(())
}

fn stroke_rrect(rt: &ID2D1DCRenderTarget, rect: D2D_RECT_F, radius: f32, width: f32, color: D2D1_COLOR_F) -> windows::core::Result<()> {
    let rr = D2D1_ROUNDED_RECT { rect, radiusX: radius, radiusY: radius };
    // SAFETY: rt 处于 BeginDraw。
    unsafe { let b = rt.CreateSolidColorBrush(&color, None)?; rt.DrawRoundedRectangle(&rr, &b, width, None::<&ID2D1StrokeStyle>); }
    Ok(())
}

fn draw_pill(
    rt: &ID2D1DCRenderTarget,
    spec: &NativeDeckPillSpec,
    layout: &PillLayout,
    pulse: Option<(f32, (u8, u8, u8))>,
) -> windows::core::Result<()> {
    // 在药丸 + 3dp 贴边缝区域涂 alpha = 1/255 隐形像素，保证 UpdateLayeredWindow 命中测试 100% 接管
    let hit_alpha = d2d_color(0, 0, 0, 1.0 / 255.0);
    // SAFETY: rt 处于 BeginDraw。
    unsafe { let b = rt.CreateSolidColorBrush(&hit_alpha, None)?; rt.FillRectangle(&layout.hit_local, &b); }

    let (s, pr, is_bottom) = (spec.scale.max(0.5), layout.pill_rect, spec.edge == 2);
    if let Some((intensity, _)) = pulse {
        let anchor = match spec.edge {
            1 => Vector2 { X: pr.left, Y: (pr.top + pr.bottom) * 0.5 },
            2 => Vector2 { X: (pr.left + pr.right) * 0.5, Y: pr.bottom },
            _ => Vector2 { X: pr.right, Y: (pr.top + pr.bottom) * 0.5 },
        };
        let (sx, sy) = if is_bottom { (1.0 + 0.08 * intensity, 1.0 + 0.22 * intensity) } else { (1.0 + 0.22 * intensity, 1.0 + 0.08 * intensity) };
        let tf = Matrix3x2::scale_around(sx, sy, anchor);
        // SAFETY: rt 处于 BeginDraw。
        unsafe { rt.SetTransform(&tf); }
    }
    if spec.stack_style { draw_stack_dock(rt, spec, layout, pulse, s) } else { draw_dots_pill(rt, spec, layout, pulse, s) }
}

fn draw_dots_pill(
    rt: &ID2D1DCRenderTarget,
    spec: &NativeDeckPillSpec,
    layout: &PillLayout,
    pulse: Option<(f32, (u8, u8, u8))>,
    s: f32,
) -> windows::core::Result<()> {
    let (pr, is_bottom, radius) = (layout.pill_rect, spec.edge == 2, PILL_THICK_DP * 0.5 * s);
    if let Some((intensity, (r, g, b))) = pulse {
        if intensity > 0.01 {
            let sp = 7.0 * s * intensity;
            let glow = D2D_RECT_F { left: pr.left - sp, top: pr.top - sp, right: pr.right + sp, bottom: pr.bottom + sp };
            fill_rrect(rt, glow, radius + sp, d2d_color(r, g, b, 0.34 * intensity))?;
        }
    }
    draw_soft_shadow_rrect(rt, pr, radius, 2.5 * s, 9.0 * s, 0.22)?;
    draw_soft_shadow_rrect(rt, pr, radius, 1.0 * s, 2.5 * s, 0.14)?;
    fill_rrect(rt, pr, radius, d2d_color(34, 36, 46, 0.72))?;
    stroke_rrect(rt, pr, radius, 0.75 * s, d2d_color(255, 255, 255, 0.24 + pulse.map_or(0.0, |(p, _)| 0.34 * p)))?;

    let dashes = &spec.dashes[..spec.dashes.len().min(10)];
    if dashes.is_empty() {
        let (cx, cy) = ((pr.left + pr.right) * 0.5, (pr.top + pr.bottom) * 0.5);
        let empty = if is_bottom {
            D2D_RECT_F { left: cx - 12.0 * s, top: cy - 2.0 * s, right: cx + 12.0 * s, bottom: cy + 2.0 * s }
        } else {
            D2D_RECT_F { left: cx - 2.25 * s, top: cy - 12.0 * s, right: cx + 2.25 * s, bottom: cy + 12.0 * s }
        };
        return fill_rrect(rt, empty, 2.25 * s, d2d_color(255, 255, 255, 0.58));
    }

    let dash_r = 2.25 * s;
    for (idx, dash) in dashes.iter().enumerate() {
        let (r, g, b) = dash.rgb;
        let rect = if is_bottom {
            let (cy, x0) = ((pr.top + pr.bottom) * 0.5, pr.left + (5.0 + idx as f32 * 18.0) * s);
            D2D_RECT_F { left: x0, top: cy - 2.25 * s, right: x0 + 14.0 * s, bottom: cy + 2.25 * s }
        } else {
            let (cx, y0) = ((pr.left + pr.right) * 0.5, pr.top + (5.0 + idx as f32 * 18.0) * s);
            D2D_RECT_F { left: cx - 2.25 * s, top: y0, right: cx + 2.25 * s, bottom: y0 + 14.0 * s }
        };
        if let Some(prog) = dash.timer_progress {
            let clamped = prog.clamp(0.08, 1.0);
            fill_rrect(rt, rect, dash_r, d2d_color(r, g, b, 0.45))?;
            let prog_rect = if is_bottom {
                D2D_RECT_F { right: rect.left + (rect.right - rect.left) * clamped, ..rect }
            } else {
                D2D_RECT_F { top: rect.bottom - (rect.bottom - rect.top) * clamped, ..rect }
            };
            fill_rrect(rt, prog_rect, dash_r, d2d_color(r, g, b, 1.0))?;
        } else {
            fill_rrect(rt, rect, dash_r, d2d_color(r, g, b, if dash.pinned { 0.72 } else { 1.0 }))?;
        }
        if dash.pinned { stroke_rrect(rt, rect, dash_r, 0.85 * s, d2d_color(255, 255, 255, 0.48))?; }
        if dash.overdue {
            let (ox, oy) = if is_bottom { (rect.right - 0.5 * s, (rect.top + rect.bottom) * 0.5) } else { ((rect.left + rect.right) * 0.5, rect.top + 0.5 * s) };
            let outer = D2D1_ELLIPSE { point: Vector2 { X: ox, Y: oy }, radiusX: 2.5 * s, radiusY: 2.5 * s };
            let inner = D2D1_ELLIPSE { point: Vector2 { X: ox, Y: oy }, radiusX: 1.75 * s, radiusY: 1.75 * s };
            // SAFETY: rt 处于 BeginDraw。
            unsafe {
                let db = rt.CreateSolidColorBrush(&d2d_color(24, 24, 28, 0.55), None)?;
                rt.FillEllipse(&outer, &db);
                let lb = rt.CreateSolidColorBrush(&d2d_color(255, 255, 255, 0.92), None)?;
                rt.FillEllipse(&inner, &lb);
            }
        }
    }
    Ok(())
}

fn draw_stack_dock(
    rt: &ID2D1DCRenderTarget,
    spec: &NativeDeckPillSpec,
    layout: &PillLayout,
    pulse: Option<(f32, (u8, u8, u8))>,
    s: f32,
) -> windows::core::Result<()> {
    let (pr, radius) = (layout.pill_rect, 6.0 * s);
    let colors: Vec<(u8, u8, u8)> = if spec.dashes.is_empty() { vec![(245, 226, 122)] } else { spec.dashes.iter().take(4).map(|d| d.rgb).collect() };
    if let Some((intensity, (r, g, b))) = pulse {
        if intensity > 0.01 {
            let sp = 6.0 * s * intensity;
            let glow = D2D_RECT_F { left: pr.left - sp, top: pr.top - sp, right: pr.right + sp, bottom: pr.bottom + sp };
            fill_rrect(rt, glow, radius + sp, d2d_color(r, g, b, 0.30 * intensity))?;
        }
    }
    // 与 CSS z-index: calc(10 - idx) 一致：从底层 sheet 到顶层 sheet 0 依次绘制；贴边侧延出 radius 由 DIB 边界自然裁方
    for idx in (0..colors.len()).rev() {
        let ((r, g, b), depth, offset) = (colors[idx], (16.0 - idx as f32 * 1.4) * s, idx as f32 * 5.0 * s);
        let sheet = match spec.edge {
            1 => D2D_RECT_F { left: -radius, top: pr.top + offset, right: depth, bottom: pr.top + offset + 30.0 * s },
            2 => D2D_RECT_F { left: pr.left + offset, top: pr.bottom - depth, right: pr.left + offset + 30.0 * s, bottom: pr.bottom + radius },
            _ => D2D_RECT_F { left: pr.right - depth, top: pr.top + offset, right: pr.right + radius, bottom: pr.top + offset + 30.0 * s },
        };
        draw_soft_shadow_rrect(rt, sheet, radius, 1.5 * s, 5.0 * s, 0.18)?;
        fill_rrect(rt, sheet, radius, d2d_color(r, g, b, 1.0))?;
        stroke_rrect(rt, sheet, radius, 1.0 * s, d2d_color(0, 0, 0, 0.14))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::{NativeDeckPillDash, PhysicalRect};

    fn sample_spec(edge: u8, stack_style: bool, count: usize) -> NativeDeckPillSpec {
        NativeDeckPillSpec {
            edge, stack_style, dock_ratio: 0.5,
            dashes: (0..count).map(|_| NativeDeckPillDash { rgb: (0xA8, 0xE4, 0xCE), pinned: false, timer_progress: None, overdue: false }).collect(),
            work_area: PhysicalRect::new(0, 0, 1920, 1040), scale: 1.0, capturable: true,
        }
    }

    #[test]
    fn dots_and_stack_layouts_align_to_all_three_edges() {
        let right = compute_layout(&sample_spec(0, false, 3)).expect("right dots");
        assert_eq!(right.win_x + right.win_w as i32, 1920);
        assert_eq!(right.hit_screen.right, 1920);

        let left = compute_layout(&sample_spec(1, false, 0)).expect("left empty");
        assert_eq!(left.win_x, 0);
        assert_eq!(left.hit_screen.left, 0);

        let bottom = compute_layout(&sample_spec(2, true, 4)).expect("bottom stack");
        assert_eq!(bottom.win_y + bottom.win_h as i32, 1040);
        assert_eq!(bottom.hit_screen.bottom, 1040);
    }
}
