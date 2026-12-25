//! 原生顶部灵动岛静息药丸（Windows 专属，零 WebView2、稳态零高频轮询）。
//!
//! 贴边态（10×10dp 二次贝塞尔凹形肩部）与悬浮态（全圆角 + 柔影 + 1px 高光描边）双外观；
//! 经典模式（左右可选 34dp 伴随圆泡 + 20×20 预乘 BGRA 圆形封面）与循环缺口条（滚轮零唤醒切槽 + 2.5dp 进度条）；
//! 原生 1.2s 紧凑音量条（单次 `WM_TIMER` 零 WebView2 唤醒）与最小 `IDropTarget` 文件拖入唤醒。

use std::cell::{Cell, RefCell};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Instant;

use chrono::{Datelike, Timelike};
use parking_lot::Mutex;
use windows::core::{implement, Ref};
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, POINTL, WPARAM};
use windows::Win32::Graphics::Direct2D::Common::{D2D1_COLOR_F, D2D1_FIGURE_BEGIN_FILLED, D2D1_FIGURE_END_CLOSED, D2D_RECT_F, D2D_SIZE_F};
use windows::Win32::Graphics::Direct2D::{
    ID2D1Brush, ID2D1DCRenderTarget, ID2D1StrokeStyle, D2D1_ARC_SEGMENT, D2D1_ARC_SIZE_SMALL,
    D2D1_BITMAP_INTERPOLATION_MODE_LINEAR, D2D1_CAP_STYLE_ROUND, D2D1_DASH_STYLE_SOLID,
    D2D1_DRAW_TEXT_OPTIONS_CLIP, D2D1_ELLIPSE, D2D1_LINE_JOIN_ROUND, D2D1_QUADRATIC_BEZIER_SEGMENT,
    D2D1_ROUNDED_RECT, D2D1_STROKE_STYLE_PROPERTIES, D2D1_SWEEP_DIRECTION_CLOCKWISE,
};
use windows::Win32::Graphics::DirectWrite::{
    IDWriteFactory, DWRITE_FONT_FEATURE, DWRITE_FONT_FEATURE_TAG_TABULAR_FIGURES, DWRITE_FONT_WEIGHT_SEMI_BOLD,
    DWRITE_PARAGRAPH_ALIGNMENT_CENTER, DWRITE_TEXT_ALIGNMENT, DWRITE_TEXT_ALIGNMENT_CENTER,
    DWRITE_TEXT_ALIGNMENT_LEADING, DWRITE_TEXT_ALIGNMENT_TRAILING, DWRITE_TEXT_RANGE,
    DWRITE_TRIMMING, DWRITE_TRIMMING_GRANULARITY_CHARACTER, DWRITE_WORD_WRAPPING_NO_WRAP,
};
use windows::Win32::System::Com::IDataObject;
use windows::Win32::System::Ole::{IDropTarget, IDropTarget_Impl, OleInitialize, RegisterDragDrop, RevokeDragDrop, DROPEFFECT, DROPEFFECT_COPY, DROPEFFECT_NONE};
use windows::Win32::System::SystemServices::MODIFIERKEYS_FLAGS;
use windows::Win32::UI::Input::KeyboardAndMouse::{TrackMouseEvent, TME_LEAVE, TRACKMOUSEEVENT};
use windows::Win32::UI::WindowsAndMessaging::{
    DefWindowProcW, GetCursorPos, KillTimer, LoadCursorW, PostMessageW, SetCursor, SetTimer,
    SetWindowPos, ShowWindow, HTCLIENT, HTTRANSPARENT, HWND_TOPMOST, IDC_HAND, MA_NOACTIVATE,
    SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW, SW_HIDE, SW_SHOWNOACTIVATE, WM_APP,
    WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEACTIVATE, WM_MOUSEMOVE, WM_MOUSEWHEEL, WM_NCDESTROY,
    WM_NCHITTEST, WM_RBUTTONUP, WM_SETCURSOR,
};
use windows_numerics::Vector2;

use super::native_hud::{create_bgra_bitmap, create_text_format_weight, d2d_color, draw_soft_shadow_circle, draw_soft_shadow_rrect, with_d2d, LayeredSurface};
use super::util::hwnd as to_hwnd;
use crate::error::AppResult;
use crate::platform::{IslandPillEvent, NativeIslandOrbit, NativeIslandPillSpec, NativeIslandVolumeSpec};

const CLOCK_TIMER_ID: usize = 1;
const TICKER_TIMER_ID: usize = 2;
const VOLUME_TIMER_ID: usize = 3;
const HOVER_TIMER_ID: usize = 4;
const PULSE_TIMER_ID: usize = 5;
const VOLUME_DURATION_MS: u32 = 1200;
const PULSE_MS: f32 = 400.0;
const HOVER_INTENT_MS: u32 = 140;
const WHEEL_HOVER_DEFER_MS: u32 = 450;
const WHEEL_THROTTLE_MS: u64 = 180;
const DRAG_THROTTLE_MS: u64 = 400;
const WM_MOUSELEAVE: u32 = 0x02A3;
const SHOULDER_DP: f32 = 10.0;
const ATTACHED_BOTTOM_R_DP: f32 = 12.0;
const ORBIT_SIZE_DP: f32 = 34.0;
const ORBIT_GAP_DP: f32 = 10.0;
const PAD_X_DP: f32 = 18.0;
const PAD_BOTTOM_DP: f32 = 16.0;
const WM_APP_HIDE: u32 = WM_APP + 11;
const WM_APP_UPDATE: u32 = WM_APP + 12;
const WM_APP_VOLUME: u32 = WM_APP + 13;
const WM_APP_CAPTURE_HIDE: u32 = WM_APP + 14;
const WM_APP_PULSE: u32 = WM_APP + 15;
type EventCallback = Arc<dyn Fn(IslandPillEvent) + Send + Sync>;

#[derive(Clone, Copy, Debug, Default)]
struct ScreenRect { left: i32, top: i32, right: i32, bottom: i32 }
impl ScreenRect {
    #[inline] fn contains(self, x: i32, y: i32) -> bool { self.right > self.left && self.bottom > self.top && x >= self.left && x < self.right && y >= self.top && y < self.bottom }
}
#[derive(Clone, Copy, Debug, Default)]
struct HitRects { pill: ScreenRect, left_orbit: Option<ScreenRect>, right_orbit: Option<ScreenRect> }
impl HitRects {
    #[inline] fn contains(self, x: i32, y: i32) -> bool { self.pill.contains(x, y) || self.left_orbit.is_some_and(|r| r.contains(x, y)) || self.right_orbit.is_some_and(|r| r.contains(x, y)) }
}

static SURFACE_HWND: AtomicU64 = AtomicU64::new(0);
static LIVE_BYTES: AtomicU64 = AtomicU64::new(0);
static VISIBLE: AtomicBool = AtomicBool::new(false);
static PENDING_PULSE: AtomicBool = AtomicBool::new(false);
static HIDDEN_FOR_CAPTURE: AtomicBool = AtomicBool::new(false);
static SHOW_GEN: AtomicU64 = AtomicU64::new(0);
static PENDING_HIDE_GEN: AtomicU64 = AtomicU64::new(0);
static TRACKING_LEAVE: AtomicBool = AtomicBool::new(false);
static HOVER_ARMED: AtomicBool = AtomicBool::new(false);
static HOVER_CURSOR: Mutex<(i32, i32)> = Mutex::new((0, 0));
static LAST_WHEEL_MS: AtomicU64 = AtomicU64::new(0);
static LAST_DRAG_MS: AtomicU64 = AtomicU64::new(0);
static EPOCH: OnceLock<Instant> = OnceLock::new();
static HIT_RECTS: Mutex<HitRects> = Mutex::new(HitRects { pill: ScreenRect { left: 0, top: 0, right: 0, bottom: 0 }, left_orbit: None, right_orbit: None });
static EVENT_CB: OnceLock<Mutex<Option<EventCallback>>> = OnceLock::new();
static PENDING_SPEC: OnceLock<Mutex<Option<NativeIslandPillSpec>>> = OnceLock::new();
static PENDING_VOLUME: OnceLock<Mutex<Option<NativeIslandVolumeSpec>>> = OnceLock::new();

fn event_cb_slot() -> &'static Mutex<Option<EventCallback>> { EVENT_CB.get_or_init(|| Mutex::new(None)) }
fn pending_spec_slot() -> &'static Mutex<Option<NativeIslandPillSpec>> { PENDING_SPEC.get_or_init(|| Mutex::new(None)) }
fn pending_volume_slot() -> &'static Mutex<Option<NativeIslandVolumeSpec>> { PENDING_VOLUME.get_or_init(|| Mutex::new(None)) }
fn now_ms() -> u64 { EPOCH.get_or_init(Instant::now).elapsed().as_millis() as u64 + 1 }

thread_local! {
    static STATE: RefCell<Option<IslandPillState>> = const { RefCell::new(None) };
    static IN_USE: Cell<bool> = const { Cell::new(false) };
}
fn take_state() -> Option<IslandPillState> { STATE.try_with(|s| s.try_borrow_mut().ok()?.take()).ok().flatten() }
fn put_state(st: IslandPillState) { let _ = STATE.try_with(|s| { if let Ok(mut slot) = s.try_borrow_mut() { *slot = Some(st); } }); }

/// 将 `IslandPillState` 移出 `thread_local!` 到栈上独占操作，确保 Win32 调用期间零 `RefCell` 借用。
struct CheckoutGuard { state: Option<IslandPillState> }
impl CheckoutGuard {
    fn enter() -> Option<Self> { if IN_USE.try_with(|f| f.replace(true)).unwrap_or(true) { return None; } Some(Self { state: take_state() }) }
    fn run<R>(&mut self, f: impl FnOnce(&mut IslandPillState) -> R) -> Option<R> { let st = self.state.as_mut()?; let out = f(st); reconcile(st); Some(out) }
}
impl Drop for CheckoutGuard {
    fn drop(&mut self) { if let Some(st) = self.state.take() { put_state(st); } let _ = IN_USE.try_with(|f| f.set(false)); }
}

fn reconcile(st: &mut IslandPillState) {
    for _ in 0..4 {
        let cur_gen = SHOW_GEN.load(Ordering::SeqCst);
        if cur_gen != 0 && PENDING_HIDE_GEN.compare_exchange(cur_gen, 0, Ordering::SeqCst, Ordering::SeqCst).is_ok() { st.hide_inner(); continue; }
        if let Some(spec) = pending_spec_slot().lock().take() { if st.logical_visible { let _ = st.apply_spec(spec, false); continue; } }
        if let Some(vol) = pending_volume_slot().lock().take() { if st.logical_visible { st.show_volume_inner(vol); continue; } }
        if PENDING_PULSE.swap(false, Ordering::SeqCst) && st.logical_visible { st.start_pulse(); continue; }
        let want_cap = HIDDEN_FOR_CAPTURE.load(Ordering::SeqCst);
        if st.capture_hidden != want_cap { st.apply_capture_hidden(want_cap); continue; }
        break;
    }
}

#[implement(IDropTarget)]
struct PillDropTarget;
impl IDropTarget_Impl for PillDropTarget_Impl {
    fn DragEnter(&self, _: Ref<IDataObject>, _: MODIFIERKEYS_FLAGS, _: &POINTL, eff: *mut DROPEFFECT) -> windows::core::Result<()> {
        if !eff.is_null() { unsafe { *eff = DROPEFFECT_COPY; } } // SAFETY: OLE 输出指针有效。
        if VISIBLE.load(Ordering::SeqCst) {
            let (t, prev) = (now_ms(), LAST_DRAG_MS.load(Ordering::Relaxed));
            if prev == 0 || t.saturating_sub(prev) >= DRAG_THROTTLE_MS { LAST_DRAG_MS.store(t, Ordering::Relaxed); emit_event(IslandPillEvent::DragOver); }
        }
        Ok(())
    }
    fn DragOver(&self, _: MODIFIERKEYS_FLAGS, _: &POINTL, eff: *mut DROPEFFECT) -> windows::core::Result<()> { if !eff.is_null() { unsafe { *eff = DROPEFFECT_COPY; } } Ok(()) } // SAFETY: OLE 输出指针有效。
    fn DragLeave(&self) -> windows::core::Result<()> { Ok(()) }
    fn Drop(&self, _: Ref<IDataObject>, _: MODIFIERKEYS_FLAGS, _: &POINTL, eff: *mut DROPEFFECT) -> windows::core::Result<()> { if !eff.is_null() { unsafe { *eff = DROPEFFECT_NONE; } } Ok(()) } // SAFETY: OLE 输出指针有效。
}

#[derive(Clone, Copy, Debug)]
struct PillLayout {
    win_x: i32, win_y: i32, win_w: u32, win_h: u32,
    pill_rect: D2D_RECT_F, pill_hit_local: D2D_RECT_F,
    left_orbit: Option<D2D_RECT_F>, right_orbit: Option<D2D_RECT_F>,
    hit_rects: HitRects,
}

fn local_to_screen(wx: i32, wy: i32, r: D2D_RECT_F) -> ScreenRect {
    ScreenRect { left: wx + r.left.floor() as i32, top: wy + r.top.floor() as i32, right: wx + r.right.ceil() as i32, bottom: wy + r.bottom.ceil() as i32 }
}

fn compute_layout(spec: &NativeIslandPillSpec) -> Option<PillLayout> {
    let (s, mb) = (spec.scale.max(0.5), spec.monitor_bounds);
    if mb.width == 0 || mb.height == 0 { return None; }
    let (w_dp, h_dp) = (spec.width_dp.clamp(120.0, 480.0), spec.height_dp.clamp(24.0, 56.0));
    let top_dp = if spec.floating { spec.top_offset_dp.max(2.0) } else { 0.0 };
    let wing_dp = if !spec.is_ticker && (spec.left_orbit.is_some() || spec.right_orbit.is_some()) { ORBIT_GAP_DP + ORBIT_SIZE_DP } else { 0.0 };
    let (cw_dp, ch_dp) = (w_dp + 2.0 * (wing_dp + PAD_X_DP), top_dp + h_dp + PAD_BOTTOM_DP);
    let (win_w, win_h) = ((cw_dp * s).ceil().max(1.0) as u32, (ch_dp * s).ceil().max(1.0) as u32);
    let (win_x, win_y) = (mb.x + (mb.width as i32 - win_w as i32) / 2, mb.y);
    let (pl, pt) = ((cw_dp - w_dp) * 0.5 * s, top_dp * s);
    let pill_rect = D2D_RECT_F { left: pl, top: pt, right: pl + w_dp * s, bottom: pt + h_dp * s };
    let sh = if spec.floating { 2.0 * s } else { SHOULDER_DP * s };
    let pill_hit_local = D2D_RECT_F {
        left: (pill_rect.left - sh).max(0.0), top: 0.0,
        right: (pill_rect.right + sh).min(win_w as f32), bottom: (pill_rect.bottom + 2.0 * s).min(win_h as f32),
    };
    let (ocy, or) = ((pill_rect.top + pill_rect.bottom) * 0.5, ORBIT_SIZE_DP * 0.5 * s);
    let left_orbit = (!spec.is_ticker && spec.left_orbit.is_some()).then(|| {
        let cx = pill_rect.left - (ORBIT_GAP_DP + ORBIT_SIZE_DP * 0.5) * s;
        D2D_RECT_F { left: cx - or, top: ocy - or, right: cx + or, bottom: ocy + or }
    });
    let right_orbit = (!spec.is_ticker && spec.right_orbit.is_some()).then(|| {
        let cx = pill_rect.right + (ORBIT_GAP_DP + ORBIT_SIZE_DP * 0.5) * s;
        D2D_RECT_F { left: cx - or, top: ocy - or, right: cx + or, bottom: ocy + or }
    });
    let hit_rects = HitRects {
        pill: local_to_screen(win_x, win_y, pill_hit_local),
        left_orbit: left_orbit.map(|r| local_to_screen(win_x, win_y, r)),
        right_orbit: right_orbit.map(|r| local_to_screen(win_x, win_y, r)),
    };
    Some(PillLayout { win_x, win_y, win_w, win_h, pill_rect, pill_hit_local, left_orbit, right_orbit, hit_rects })
}

fn current_hhmm() -> String { chrono::Local::now().format("%H:%M").to_string() }
fn live_clock_parts() -> (String, String, f32) {
    let now = chrono::Local::now();
    let wd = match now.weekday() {
        chrono::Weekday::Mon => "周一", chrono::Weekday::Tue => "周二", chrono::Weekday::Wed => "周三",
        chrono::Weekday::Thu => "周四", chrono::Weekday::Fri => "周五", chrono::Weekday::Sat => "周六",
        chrono::Weekday::Sun => "周日",
    };
    let hhmm = format!("{:02}:{:02}", now.hour(), now.minute());
    let label = format!("{}月{}日 {wd}\t{hhmm}", now.month(), now.day());
    let prog = ((now.hour() * 60 + now.minute()) as f32 / 1440.0).clamp(0.04, 1.0);
    (hhmm, label, prog)
}
fn ms_until_next_minute() -> u32 {
    let now = chrono::Local::now();
    (60u32.saturating_sub(now.second().min(59)) * 1000 - now.timestamp_subsec_millis().min(999)).clamp(250, 61_000) + 60
}

struct IslandPillState {
    surface: LayeredSurface, drop_registered: bool, drop_retry_done: bool,
    spec: Option<NativeIslandPillSpec>, layout: Option<PillLayout>,
    active_ticker_idx: usize, live_clock: String, volume_overlay: Option<NativeIslandVolumeSpec>,
    pulse_started: Option<Instant>, logical_visible: bool, capture_hidden: bool,
}

impl Drop for IslandPillState {
    fn drop(&mut self) {
        if self.drop_registered && !self.surface.hwnd().is_invalid() {
            // SAFETY: 必须在 LayeredSurface::drop 调用 DestroyWindow 前注销 OLE 拖放目标。
            unsafe { let _ = RevokeDragDrop(self.surface.hwnd()); }
            self.drop_registered = false;
        }
    }
}

impl IslandPillState {
    fn new() -> AppResult<Self> {
        let surface = LayeredSurface::new_with_proc("DatoIslandPill", true, Some(island_pill_wndproc), Some(on_timer))?;
        SURFACE_HWND.store(surface.hwnd_u64(), Ordering::SeqCst);
        let mut st = Self {
            surface, drop_registered: false, drop_retry_done: false, spec: None, layout: None,
            active_ticker_idx: 0, live_clock: current_hhmm(), volume_overlay: None,
            pulse_started: None, logical_visible: false, capture_hidden: false,
        };
        st.ensure_drop_target();
        Ok(st)
    }

    fn ensure_drop_target(&mut self) {
        if self.drop_registered || self.surface.hwnd().is_invalid() { return; }
        let target: IDropTarget = PillDropTarget.into();
        // SAFETY: 先确保当前 UI 线程已初始化 OLE（忽略 S_FALSE），再注册拖放目标。
        unsafe { let _ = OleInitialize(None); self.drop_registered = RegisterDragDrop(self.surface.hwnd(), &target).is_ok(); }
    }

    fn apply_spec(&mut self, spec: NativeIslandPillSpec, force_show: bool) -> Option<u64> {
        if !self.drop_registered && !self.drop_retry_done { self.drop_retry_done = true; self.ensure_drop_target(); }
        let layout = compute_layout(&spec)?;
        if self.surface.resize_dib(layout.win_w, layout.win_h).is_err() {
            LIVE_BYTES.store(0, Ordering::Relaxed);
            return None;
        }
        LIVE_BYTES.store(u64::from(layout.win_w) * u64::from(layout.win_h) * 4, Ordering::Relaxed);
        self.surface.set_capturable(spec.capturable);
        self.live_clock = if spec.clock_text.is_empty() { current_hhmm() } else { spec.clock_text.clone() };
        self.active_ticker_idx = spec.active_ticker_key.as_deref()
            .and_then(|k| spec.ticker_slots.iter().position(|s| s.key == k)).unwrap_or(0);
        (self.spec, self.layout) = (Some(spec), Some(layout));
        *HIT_RECTS.lock() = layout.hit_rects;

        if self.render_and_present().is_err() { self.hide_inner(); return None; }
        self.logical_visible = true;
        self.capture_hidden = HIDDEN_FOR_CAPTURE.load(Ordering::SeqCst);
        if self.capture_hidden { unsafe { let _ = ShowWindow(self.surface.hwnd(), SW_HIDE); } } // SAFETY: hwnd 归本实例所有。
        else if force_show || !self.surface.is_visible() { self.surface.show_no_activate(); }
        VISIBLE.store(!self.capture_hidden, Ordering::SeqCst);
        self.sync_timers();
        Some(self.surface.hwnd_u64())
    }

    fn sync_timers(&self) {
        self.surface.kill_timer(CLOCK_TIMER_ID);
        self.surface.kill_timer(TICKER_TIMER_ID);
        let (Some(spec), true) = (self.spec.as_ref(), self.logical_visible) else { return };
        let need_clock = if spec.is_ticker {
            spec.ticker_slots.is_empty() || spec.ticker_slots.iter().any(|s| s.key == "clock" || s.key.starts_with("calendar"))
        } else {
            spec.ticker_slots.first().is_none_or(|s| s.key == "clock")
        };
        if need_clock { self.surface.set_timer(CLOCK_TIMER_ID, ms_until_next_minute()); }
        if spec.is_ticker && spec.ticker_slots.len() > 1 && spec.ticker_interval_sec > 0 {
            self.surface.set_timer(TICKER_TIMER_ID, spec.ticker_interval_sec.clamp(1, 60).saturating_mul(1000));
        }
    }

    fn step_ticker(&mut self, step: isize) -> Option<String> {
        let spec = self.spec.as_ref()?;
        let len = spec.ticker_slots.len();
        if !spec.is_ticker || len <= 1 { return None; }
        self.active_ticker_idx = ((self.active_ticker_idx as isize + step).rem_euclid(len as isize)) as usize;
        let key = spec.ticker_slots[self.active_ticker_idx].key.clone();
        let _ = self.render_and_present();
        self.sync_timers();
        Some(key)
    }

    fn on_clock_tick(&mut self) {
        if !self.logical_visible { self.surface.kill_timer(CLOCK_TIMER_ID); return; }
        let (hhmm, label, prog) = live_clock_parts();
        self.live_clock = hhmm;
        if let Some(spec) = self.spec.as_mut() {
            for sl in &mut spec.ticker_slots {
                if sl.key == "clock" { (sl.label, sl.progress) = (label.clone(), Some(prog)); }
            }
        }
        let _ = self.render_and_present();
        self.surface.set_timer(CLOCK_TIMER_ID, ms_until_next_minute());
    }

    fn show_volume_inner(&mut self, vol: NativeIslandVolumeSpec) {
        if !self.logical_visible || self.spec.is_none() { return; }
        self.volume_overlay = Some(vol);
        let _ = self.render_and_present();
        self.surface.set_timer(VOLUME_TIMER_ID, VOLUME_DURATION_MS);
    }

    fn clear_volume_inner(&mut self) {
        self.surface.kill_timer(VOLUME_TIMER_ID);
        if self.volume_overlay.take().is_some() && self.logical_visible { let _ = self.render_and_present(); }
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
        if !self.logical_visible || self.pulse_started.is_none_or(|s| s.elapsed().as_secs_f32() * 1000.0 >= PULSE_MS) { self.pulse_started = None; self.surface.kill_timer(PULSE_TIMER_ID); }
        if self.logical_visible { let _ = self.render_and_present(); }
    }

    fn render_and_present(&self) -> AppResult<()> {
        let (Some(spec), Some(layout)) = (&self.spec, &self.layout) else { return Ok(()) };
        let (idx, clk, vol, pulse) = (self.active_ticker_idx, self.live_clock.as_str(), self.volume_overlay, self.pulse_intensity());
        with_d2d(&self.surface, |rt, dw| draw_island(rt, dw, spec, layout, idx, clk, vol, pulse))?;
        self.surface.present(layout.win_x, layout.win_y, 255)
    }

    fn apply_capture_hidden(&mut self, hidden: bool) {
        self.capture_hidden = hidden;
        if !self.logical_visible { return; }
        let hwnd = self.surface.hwnd();
        if hidden {
            unsafe { let _ = ShowWindow(hwnd, SW_HIDE); } // SAFETY: 抓屏期间同步隐藏窗口（保留 DIB）。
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
        for id in [CLOCK_TIMER_ID, TICKER_TIMER_ID, VOLUME_TIMER_ID, HOVER_TIMER_ID, PULSE_TIMER_ID] { self.surface.kill_timer(id); }
        for f in [&HOVER_ARMED, &TRACKING_LEAVE, &PENDING_PULSE, &VISIBLE] { f.store(false, Ordering::SeqCst); }
        self.surface.hide();
        LIVE_BYTES.store(0, Ordering::Relaxed);
        (self.spec, self.layout, self.volume_overlay, self.pulse_started) = (None, None, None, None);
        (self.logical_visible, self.capture_hidden) = (false, false);
        let _ = pending_volume_slot().lock().take();
        *HIT_RECTS.lock() = HitRects::default();
        LAST_DRAG_MS.store(0, Ordering::SeqCst);
    }
}

/// 在 UI 线程显示或原位刷新原生灵动岛静息药丸；成功返回原生 HWND。
pub fn show(spec: NativeIslandPillSpec, on_event: EventCallback) -> Option<u64> {
    let mut guard = CheckoutGuard::enter()?;
    *event_cb_slot().lock() = Some(on_event);
    let _ = SHOW_GEN.fetch_add(1, Ordering::SeqCst);
    PENDING_HIDE_GEN.store(0, Ordering::SeqCst);
    for f in [&PENDING_PULSE, &HOVER_ARMED, &TRACKING_LEAVE] { f.store(false, Ordering::SeqCst); }
    let _ = (pending_spec_slot().lock().take(), pending_volume_slot().lock().take());
    LAST_DRAG_MS.store(0, Ordering::SeqCst);

    if SURFACE_HWND.load(Ordering::SeqCst) == 0 { guard.state = None; }
    if guard.state.is_none() {
        match IslandPillState::new() {
            Ok(st) => guard.state = Some(st),
            Err(err) => { tracing::warn!("创建原生灵动岛药丸失败：{err}"); return None; }
        }
    }
    guard.run(|st| st.apply_spec(spec, true)).flatten()
}

fn post_app(msg: u32, wparam: usize) {
    let h = SURFACE_HWND.load(Ordering::SeqCst);
    // SAFETY: 跨线程投递自定义消息至本进程原生灵动岛窗口。
    if h != 0 { let _ = unsafe { PostMessageW(Some(to_hwnd(h)), msg, WPARAM(wparam), LPARAM(0)) }; }
}

/// 更新已显示的原生灵动岛药丸（任意线程可调用）。
pub fn update(spec: NativeIslandPillSpec) {
    if let Some(mut guard) = CheckoutGuard::enter() {
        if guard.run(|st| { if st.logical_visible { let _ = st.apply_spec(spec.clone(), false); } }).is_some() { return; }
    }
    *pending_spec_slot().lock() = Some(spec);
    post_app(WM_APP_UPDATE, 0);
}

/// 在原生灵动岛药丸内显示 1.2s 紧凑音量条（任意线程可调用，零 WebView2 唤醒）。
pub fn show_volume(vol: NativeIslandVolumeSpec) {
    if let Some(mut guard) = CheckoutGuard::enter() {
        if guard.run(|st| { if st.logical_visible { st.show_volume_inner(vol); } }).is_some() { return; }
    }
    *pending_volume_slot().lock() = Some(vol);
    post_app(WM_APP_VOLUME, 0);
}

/// 隐藏原生灵动岛药丸并释放 DIB 像素内存（任意线程可调用）。
pub fn hide() {
    let show_gen = SHOW_GEN.load(Ordering::SeqCst);
    if let Some(mut guard) = CheckoutGuard::enter() {
        if guard.run(IslandPillState::hide_inner).is_some() { return; }
        drop(guard);
        post_app(WM_APP_HIDE, show_gen as usize);
        return;
    }
    if show_gen != 0 { PENDING_HIDE_GEN.store(show_gen, Ordering::SeqCst); }
}

/// 抓屏瞬间同步隐藏/恢复原生灵动岛药丸。
pub fn set_hidden_for_capture(hidden: bool) {
    HIDDEN_FOR_CAPTURE.store(hidden, Ordering::SeqCst);
    if let Some(mut guard) = CheckoutGuard::enter() {
        if guard.run(|st| st.apply_capture_hidden(hidden)).is_some() { return; }
        drop(guard);
    }
    post_app(WM_APP_CAPTURE_HIDE, usize::from(hidden));
}

/// 原生灵动岛药丸当前是否可见（任意线程可读）。
pub fn is_visible() -> bool { VISIBLE.load(Ordering::SeqCst) }
/// 原生灵动岛药丸当前活跃 DIB 像素字节数（任意线程可读，隐藏为 0）。
pub fn memory_bytes() -> u64 { LIVE_BYTES.load(Ordering::Relaxed) }
/// 在已显示的原生灵动岛药丸上触发 400ms 高光描边脉动（任意线程可调，零 WebView2 唤醒）。
pub fn pulse() -> bool {
    if !is_visible() { return false; }
    if let Some(mut g) = CheckoutGuard::enter() { if g.run(|st| { if st.logical_visible { st.start_pulse(); } }).is_some() { return true; } }
    PENDING_PULSE.store(true, Ordering::SeqCst); post_app(WM_APP_PULSE, 0); true
}

fn emit_event(ev: IslandPillEvent) { if let Some(f) = event_cb_slot().lock().clone() { f(ev); } }

fn cursor_screen_pos() -> (i32, i32) {
    let mut pt = POINT::default();
    // SAFETY: pt 在栈上有效。
    if unsafe { GetCursorPos(&mut pt) }.is_ok() { (pt.x, pt.y) } else { (0, 0) }
}

fn cancel_hover_timer(hwnd: HWND) {
    HOVER_ARMED.store(false, Ordering::SeqCst);
    // SAFETY: hwnd 归本窗口所有，KillTimer 对未武装定时器无副作用。
    unsafe { let _ = KillTimer(Some(hwnd), HOVER_TIMER_ID); }
}

fn on_timer(hwnd: HWND, id: usize) {
    if id == HOVER_TIMER_ID {
        cancel_hover_timer(hwnd);
        if VISIBLE.load(Ordering::SeqCst) {
            let (cx, cy) = cursor_screen_pos();
            let (hx, hy) = *HOVER_CURSOR.lock();
            let hit = *HIT_RECTS.lock();
            let pos = if hit.contains(cx, cy) { Some((cx, cy)) } else if cx == 0 && cy == 0 && hit.contains(hx, hy) { Some((hx, hy)) } else { None };
            if let Some((x, y)) = pos { emit_event(IslandPillEvent::Hover { x, y }); }
        }
        return;
    }
    let stepped = CheckoutGuard::enter().and_then(|mut guard| match id {
        CLOCK_TIMER_ID => { let _ = guard.run(IslandPillState::on_clock_tick); None }
        TICKER_TIMER_ID => guard.run(|st| st.step_ticker(1)).flatten(),
        VOLUME_TIMER_ID => { let _ = guard.run(IslandPillState::clear_volume_inner); None }
        PULSE_TIMER_ID => { let _ = guard.run(IslandPillState::tick_pulse); None }
        _ => None,
    });
    if let Some(key) = stepped { emit_event(IslandPillEvent::TickerStepped { key }); }
}

unsafe extern "system" fn island_pill_wndproc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match msg {
        WM_NCHITTEST => {
            let (sx, sy) = ((lparam.0 as i32) as i16 as i32, ((lparam.0 as i32) >> 16) as i16 as i32);
            return LRESULT(if HIT_RECTS.lock().contains(sx, sy) { HTCLIENT as isize } else { HTTRANSPARENT as isize });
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
                if !TRACKING_LEAVE.swap(true, Ordering::SeqCst) {
                    let mut tme = TRACKMOUSEEVENT { cbSize: std::mem::size_of::<TRACKMOUSEEVENT>() as u32, dwFlags: TME_LEAVE, hwndTrack: hwnd, dwHoverTime: 0 };
                    // SAFETY: tme 结构体在栈上初始化完毕且 hwnd 归本窗口所有。
                    if unsafe { TrackMouseEvent(&mut tme) }.is_err() { TRACKING_LEAVE.store(false, Ordering::SeqCst); }
                }
                *HOVER_CURSOR.lock() = cursor_screen_pos();
                if !HOVER_ARMED.swap(true, Ordering::SeqCst) {
                    // SAFETY: 140ms 悬停意图定时，过滤鼠标扫过顶边误唤醒。
                    if unsafe { SetTimer(Some(hwnd), HOVER_TIMER_ID, HOVER_INTENT_MS, None) } == 0 { HOVER_ARMED.store(false, Ordering::SeqCst); }
                }
            }
            return LRESULT(0);
        }
        WM_MOUSELEAVE => { TRACKING_LEAVE.store(false, Ordering::SeqCst); cancel_hover_timer(hwnd); return LRESULT(0); }
        WM_LBUTTONDOWN => { cancel_hover_timer(hwnd); if VISIBLE.load(Ordering::SeqCst) { emit_event(IslandPillEvent::Click); } return LRESULT(0); }
        WM_LBUTTONUP => { cancel_hover_timer(hwnd); return LRESULT(0); }
        WM_RBUTTONUP => { cancel_hover_timer(hwnd); if VISIBLE.load(Ordering::SeqCst) { emit_event(IslandPillEvent::RightClick); } return LRESULT(0); }
        WM_MOUSEWHEEL => {
            if VISIBLE.load(Ordering::SeqCst) {
                cancel_hover_timer(hwnd);
                *HOVER_CURSOR.lock() = cursor_screen_pos();
                HOVER_ARMED.store(true, Ordering::SeqCst);
                // SAFETY: 滚轮切槽期间将悬停意图推迟 450ms，避免切槽时误唤醒 WebView2。
                if unsafe { SetTimer(Some(hwnd), HOVER_TIMER_ID, WHEEL_HOVER_DEFER_MS, None) } == 0 { HOVER_ARMED.store(false, Ordering::SeqCst); }
                let (t, prev) = (now_ms(), LAST_WHEEL_MS.load(Ordering::Relaxed));
                if prev == 0 || t.saturating_sub(prev) >= WHEEL_THROTTLE_MS {
                    LAST_WHEEL_MS.store(t, Ordering::Relaxed);
                    let step = if (((wparam.0 as u32) >> 16) as i16) < 0 { 1 } else { -1 };
                    let stepped = CheckoutGuard::enter().and_then(|mut g| g.run(|st| st.step_ticker(step)).flatten());
                    if let Some(key) = stepped { emit_event(IslandPillEvent::TickerStepped { key }); }
                }
            }
            return LRESULT(0);
        }
        WM_APP_HIDE => {
            let cur_gen = SHOW_GEN.load(Ordering::SeqCst);
            if (cur_gen as usize) == wparam.0 {
                if let Some(mut guard) = CheckoutGuard::enter() { let _ = guard.run(IslandPillState::hide_inner); }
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
        WM_APP_VOLUME => {
            if let Some(vol) = pending_volume_slot().lock().take() {
                if let Some(mut g) = CheckoutGuard::enter() { let _ = g.run(|st| { if st.logical_visible { st.show_volume_inner(vol); } }); }
                else { *pending_volume_slot().lock() = Some(vol); }
            }
            return LRESULT(0);
        }
        WM_APP_CAPTURE_HIDE => { let h = HIDDEN_FOR_CAPTURE.load(Ordering::SeqCst); if let Some(mut g) = CheckoutGuard::enter() { let _ = g.run(|st| st.apply_capture_hidden(h)); } return LRESULT(0); }
        WM_APP_PULSE => {
            PENDING_PULSE.store(false, Ordering::SeqCst);
            if let Some(mut g) = CheckoutGuard::enter() { let _ = g.run(|st| { if st.logical_visible { st.start_pulse(); } }); } else { PENDING_PULSE.store(true, Ordering::SeqCst); }
            return LRESULT(0);
        }
        WM_NCDESTROY => {
            cancel_hover_timer(hwnd);
            unsafe { let _ = RevokeDragDrop(hwnd); } // SAFETY: 销毁前兜底注销 OLE 拖放目标。
            SURFACE_HWND.store(0, Ordering::SeqCst); LIVE_BYTES.store(0, Ordering::Relaxed);
            for f in [&TRACKING_LEAVE, &VISIBLE, &PENDING_PULSE, &HIDDEN_FOR_CAPTURE] { f.store(false, Ordering::SeqCst); }
            *HIT_RECTS.lock() = HitRects::default();
            return unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }; // SAFETY: 转发默认窗口过程。
        }
        _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }, // SAFETY: 转发默认窗口过程。
    }
}

// ───────────────────────── Direct2D / DirectWrite 绘制 ─────────────────────────

#[inline]
fn v2(x: f32, y: f32) -> Vector2 { Vector2 { X: x, Y: y } }
fn fill_dot(rt: &ID2D1DCRenderTarget, cx: f32, cy: f32, r: f32, c: D2D1_COLOR_F) -> windows::core::Result<()> {
    unsafe { let b = rt.CreateSolidColorBrush(&c, None)?; rt.FillEllipse(&D2D1_ELLIPSE { point: v2(cx, cy), radiusX: r, radiusY: r }, &b); } // SAFETY: rt 处于 BeginDraw。
    Ok(())
}
fn fill_rrect(rt: &ID2D1DCRenderTarget, rect: D2D_RECT_F, r: f32, c: D2D1_COLOR_F) -> windows::core::Result<()> {
    unsafe { let b = rt.CreateSolidColorBrush(&c, None)?; rt.FillRoundedRectangle(&D2D1_ROUNDED_RECT { rect, radiusX: r, radiusY: r }, &b); } // SAFETY: rt 处于 BeginDraw。
    Ok(())
}
fn stroke_rrect(rt: &ID2D1DCRenderTarget, rect: D2D_RECT_F, r: f32, w: f32, c: D2D1_COLOR_F) -> windows::core::Result<()> {
    unsafe { let b = rt.CreateSolidColorBrush(&c, None)?; rt.DrawRoundedRectangle(&D2D1_ROUNDED_RECT { rect, radiusX: r, radiusY: r }, &b, w, None::<&ID2D1StrokeStyle>); } // SAFETY: rt 处于 BeginDraw。
    Ok(())
}

struct TextStyle { size_px: f32, align: DWRITE_TEXT_ALIGNMENT, color: D2D1_COLOR_F, tabular: bool }

fn draw_text(rt: &ID2D1DCRenderTarget, dw: &IDWriteFactory, text: &str, rect: D2D_RECT_F, st: TextStyle) -> windows::core::Result<()> {
    let fmt = create_text_format_weight(dw, "Segoe UI", st.size_px, DWRITE_FONT_WEIGHT_SEMI_BOLD)?;
    let utf16: Vec<u16> = text.encode_utf16().collect();
    // SAFETY: dw 与 rt 均在当前 UI 线程绘制周期内有效。
    unsafe {
        fmt.SetWordWrapping(DWRITE_WORD_WRAPPING_NO_WRAP)?;
        fmt.SetTextAlignment(st.align)?;
        fmt.SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_CENTER)?;
        let ellipsis = dw.CreateEllipsisTrimmingSign(&fmt)?;
        let trim = DWRITE_TRIMMING { granularity: DWRITE_TRIMMING_GRANULARITY_CHARACTER, delimiter: 0, delimiterCount: 0 };
        fmt.SetTrimming(&trim, &ellipsis)?;
        let layout = dw.CreateTextLayout(&utf16, &fmt, (rect.right - rect.left).max(1.0), (rect.bottom - rect.top).max(1.0))?;
        if st.tabular && !utf16.is_empty() {
            let typo = dw.CreateTypography()?;
            typo.AddFontFeature(DWRITE_FONT_FEATURE { nameTag: DWRITE_FONT_FEATURE_TAG_TABULAR_FIGURES, parameter: 1 })?;
            let _ = layout.SetTypography(&typo, DWRITE_TEXT_RANGE { startPosition: 0, length: utf16.len() as u32 });
        }
        let brush = rt.CreateSolidColorBrush(&st.color, None)?;
        rt.DrawTextLayout(v2(rect.left, rect.top), &layout, &brush, D2D1_DRAW_TEXT_OPTIONS_CLIP);
    }
    Ok(())
}

fn draw_attached_shell(rt: &ID2D1DCRenderTarget, pr: D2D_RECT_F, s: f32, glass: bool, pulse: f32) -> windows::core::Result<()> {
    let (sh, br) = (SHOULDER_DP * s, (ATTACHED_BOTTOM_R_DP * s).min((pr.bottom - pr.top) * 0.5));
    let arc = |x: f32, y: f32| D2D1_ARC_SEGMENT {
        point: v2(x, y), size: D2D_SIZE_F { width: br, height: br }, rotationAngle: 0.0,
        sweepDirection: D2D1_SWEEP_DIRECTION_CLOCKWISE, arcSize: D2D1_ARC_SIZE_SMALL,
    };
    // SAFETY: rt 处于 BeginDraw，构造带 10×10dp 二次贝塞尔凹形肩部的连续闭环路径。
    unsafe {
        let path = rt.GetFactory()?.CreatePathGeometry()?;
        let sink = path.Open()?;
        sink.BeginFigure(v2(pr.left - sh, 0.0), D2D1_FIGURE_BEGIN_FILLED);
        sink.AddLine(v2(pr.right + sh, 0.0));
        sink.AddQuadraticBezier(&D2D1_QUADRATIC_BEZIER_SEGMENT { point1: v2(pr.right, 0.0), point2: v2(pr.right, sh) });
        sink.AddLine(v2(pr.right, pr.bottom - br));
        sink.AddArc(&arc(pr.right - br, pr.bottom));
        sink.AddLine(v2(pr.left + br, pr.bottom));
        sink.AddArc(&arc(pr.left, pr.bottom - br));
        sink.AddLine(v2(pr.left, sh));
        sink.AddQuadraticBezier(&D2D1_QUADRATIC_BEZIER_SEGMENT { point1: v2(pr.left, 0.0), point2: v2(pr.left - sh, 0.0) });
        sink.EndFigure(D2D1_FIGURE_END_CLOSED);
        sink.Close()?;
        let fill = if glass { d2d_color(12, 14, 22, 0.80) } else { d2d_color(11, 11, 13, 1.0) };
        let brush = rt.CreateSolidColorBrush(&fill, None)?;
        rt.FillGeometry(&path, &brush, None::<&ID2D1Brush>);
        let rim = rt.CreateSolidColorBrush(&d2d_color(255, 255, 255, if glass { 0.14 } else { 0.08 }), None)?;
        rt.DrawLine(v2(pr.left + br, pr.bottom - 0.5 * s), v2(pr.right - br, pr.bottom - 0.5 * s), &rim, 0.75 * s, None::<&ID2D1StrokeStyle>);
        if pulse > 0.01 { let pb = rt.CreateSolidColorBrush(&d2d_color(120, 210, 255, 0.65 * pulse), None)?; rt.DrawGeometry(&path, &pb, 1.5 * s, None::<&ID2D1StrokeStyle>); }
    }
    Ok(())
}

fn draw_orbit(rt: &ID2D1DCRenderTarget, dw: &IDWriteFactory, rect: D2D_RECT_F, orbit: &NativeIslandOrbit, glass: bool, s: f32) -> windows::core::Result<()> {
    let (cx, cy, r) = ((rect.left + rect.right) * 0.5, (rect.top + rect.bottom) * 0.5, (rect.right - rect.left) * 0.5);
    draw_soft_shadow_circle(rt, cx, cy, r, 2.0 * s, 6.0 * s, 0.22)?;
    let fill = if glass { d2d_color(12, 14, 22, 0.80) } else { d2d_color(11, 11, 13, 0.98) };
    // SAFETY: rt 处于 BeginDraw。
    unsafe {
        let fb = rt.CreateSolidColorBrush(&fill, None)?;
        rt.FillEllipse(&D2D1_ELLIPSE { point: v2(cx, cy), radiusX: r, radiusY: r }, &fb);
        let rb = rt.CreateSolidColorBrush(&d2d_color(255, 255, 255, 0.13), None)?;
        rt.DrawEllipse(&D2D1_ELLIPSE { point: v2(cx, cy), radiusX: r - 0.5, radiusY: r - 0.5 }, &rb, 1.0, None::<&ID2D1StrokeStyle>);
    }
    if let Some(bgra) = orbit.art_bgra.as_deref().filter(|b| b.len() >= 20 * 20 * 4) {
        if let Ok(bmp) = create_bgra_bitmap(rt, 20, 20, bgra) {
            let half = 10.0 * s;
            let dst = D2D_RECT_F { left: cx - half, top: cy - half, right: cx + half, bottom: cy + half };
            // SAFETY: bmp 由当前 rt 创建且有效。
            unsafe { rt.DrawBitmap(&bmp, Some(&dst), 1.0, D2D1_BITMAP_INTERPOLATION_MODE_LINEAR, None); }
            return Ok(());
        }
    }
    let (ar, ag, ab) = orbit.accent_rgb;
    if !orbit.label.is_empty() {
        draw_text(rt, dw, &orbit.label, rect, TextStyle { size_px: 10.5 * s, align: DWRITE_TEXT_ALIGNMENT_CENTER, color: d2d_color(ar, ag, ab, 0.96), tabular: true })
    } else {
        fill_dot(rt, cx, cy, 4.5 * s, d2d_color(ar, ag, ab, 0.96))
    }
}

fn draw_volume_bar(rt: &ID2D1DCRenderTarget, dw: &IDWriteFactory, pr: D2D_RECT_F, vol: NativeIslandVolumeSpec, s: f32) -> windows::core::Result<()> {
    let (cy, pad, sx) = ((pr.top + pr.bottom) * 0.5, 13.0 * s, pr.left + 13.0 * s);
    let accent = if vol.muted || vol.percent == 0 { d2d_color(255, 69, 58, 0.92) } else { d2d_color(56, 189, 248, 0.96) };
    fill_rrect(rt, D2D_RECT_F { left: sx, top: cy - 3.0 * s, right: sx + 4.0 * s, bottom: cy + 3.0 * s }, 1.0 * s, accent)?;
    let props = D2D1_STROKE_STYLE_PROPERTIES {
        startCap: D2D1_CAP_STYLE_ROUND, endCap: D2D1_CAP_STYLE_ROUND, dashCap: D2D1_CAP_STYLE_ROUND,
        lineJoin: D2D1_LINE_JOIN_ROUND, miterLimit: 10.0, dashStyle: D2D1_DASH_STYLE_SOLID, dashOffset: 0.0,
    };
    let mut segs = vec![(v2(sx + 4.0 * s, cy - 3.0 * s), v2(sx + 8.5 * s, cy - 6.0 * s)), (v2(sx + 4.0 * s, cy + 3.0 * s), v2(sx + 8.5 * s, cy + 6.0 * s)), (v2(sx + 8.5 * s, cy - 6.0 * s), v2(sx + 8.5 * s, cy + 6.0 * s))];
    if vol.muted { segs.extend([(v2(sx + 11.5 * s, cy - 3.5 * s), v2(sx + 15.5 * s, cy + 3.5 * s)), (v2(sx + 15.5 * s, cy - 3.5 * s), v2(sx + 11.5 * s, cy + 3.5 * s))]); }
    // SAFETY: rt 处于 BeginDraw。
    unsafe {
        let stroke = rt.GetFactory()?.CreateStrokeStyle(&props, None)?;
        let b = rt.CreateSolidColorBrush(&accent, None)?;
        for (p0, p1) in segs { rt.DrawLine(p0, p1, &b, 1.5 * s, Some(&stroke)); }
    }
    let (pct_w, bar_l, bar_h) = (34.0 * s, sx + 21.0 * s, 5.0 * s);
    let bar_r = (pr.right - pad - pct_w - 6.0 * s).max(bar_l + 24.0 * s);
    let track = D2D_RECT_F { left: bar_l, top: cy - bar_h * 0.5, right: bar_r, bottom: cy + bar_h * 0.5 };
    fill_rrect(rt, track, bar_h * 0.5, d2d_color(255, 255, 255, 0.16))?;
    let frac = if vol.muted { 0.0 } else { f32::from(vol.percent.min(100)) / 100.0 };
    if frac > 0.01 { fill_rrect(rt, D2D_RECT_F { right: (bar_l + ((bar_r - bar_l) * frac).max(bar_h)).min(bar_r), ..track }, bar_h * 0.5, accent)?; }
    let pct_text = if vol.muted { String::from("0%") } else { format!("{}%", vol.percent.min(100)) };
    draw_text(rt, dw, &pct_text, D2D_RECT_F { left: pr.right - pad - pct_w, top: pr.top, right: pr.right - pad, bottom: pr.bottom }, TextStyle { size_px: 11.5 * s, align: DWRITE_TEXT_ALIGNMENT_TRAILING, color: d2d_color(245, 245, 247, 0.92), tabular: true })
}

#[allow(clippy::too_many_arguments)]
fn draw_island(
    rt: &ID2D1DCRenderTarget, dw: &IDWriteFactory, spec: &NativeIslandPillSpec,
    layout: &PillLayout, active_idx: usize, live_clock: &str, volume: Option<NativeIslandVolumeSpec>, pulse: f32,
) -> windows::core::Result<()> {
    // 命中区涂 alpha = 1/255 隐形像素，保证 UpdateLayeredWindow 命中测试与顶边 100% 响应
    // SAFETY: rt 处于 BeginDraw。
    unsafe {
        let hb = rt.CreateSolidColorBrush(&d2d_color(0, 0, 0, 1.0 / 255.0), None)?;
        rt.FillRectangle(&layout.pill_hit_local, &hb);
        if let Some(r) = layout.left_orbit { rt.FillRectangle(&r, &hb); }
        if let Some(r) = layout.right_orbit { rt.FillRectangle(&r, &hb); }
    }
    let (s, pr) = (spec.scale.max(0.5), layout.pill_rect);
    if spec.floating {
        let (r, sa) = ((pr.bottom - pr.top) * 0.5, if spec.dark { 0.24 } else { 0.18 });
        draw_soft_shadow_rrect(rt, pr, r, 2.5 * s, 8.0 * s, sa)?;
        draw_soft_shadow_rrect(rt, pr, r, 1.0 * s, 2.5 * s, 0.14)?;
        fill_rrect(rt, pr, r, if spec.glass { d2d_color(12, 14, 22, 0.80) } else { d2d_color(11, 11, 13, 0.98) })?;
        stroke_rrect(rt, D2D_RECT_F { left: pr.left + 0.5, top: pr.top + 0.5, right: pr.right - 0.5, bottom: pr.bottom - 0.5 }, (r - 0.5).max(0.0), 1.0, d2d_color(255, 255, 255, 0.13))?;
        if pulse > 0.01 { stroke_rrect(rt, D2D_RECT_F { left: pr.left + 0.75, top: pr.top + 0.75, right: pr.right - 0.75, bottom: pr.bottom - 0.75 }, (r - 0.75).max(0.0), 1.5 * s, d2d_color(120, 210, 255, 0.65 * pulse))?; }
    } else {
        draw_attached_shell(rt, pr, s, spec.glass, pulse)?;
    }
    if let (Some(r), Some(o)) = (layout.left_orbit, spec.left_orbit.as_ref()) { draw_orbit(rt, dw, r, o, spec.glass, s)?; }
    if let (Some(r), Some(o)) = (layout.right_orbit, spec.right_orbit.as_ref()) { draw_orbit(rt, dw, r, o, spec.glass, s)?; }
    if let Some(vol) = volume { return draw_volume_bar(rt, dw, pr, vol, s); }

    let (pad_x, cy) = (13.0 * s, (pr.top + pr.bottom) * 0.5);
    if spec.is_ticker {
        let slot = spec.ticker_slots.get(active_idx).or_else(|| spec.ticker_slots.first());
        let (ar, ag, ab) = slot.map_or((0xE5, 0xE5, 0xEA), |sl| sl.accent_rgb);
        let bcx = pr.left + pad_x + 5.0 * s;
        fill_dot(rt, bcx, cy, 6.5 * s, d2d_color(ar, ag, ab, 0.22))?;
        fill_dot(rt, bcx, cy, 3.2 * s, d2d_color(ar, ag, ab, 0.96))?;
        let (tl, tr, tt, tb) = (pr.left + pad_x + 17.0 * s, pr.right - pad_x, pr.top + 1.0 * s, pr.bottom - 3.5 * s);
        let label = match slot {
            Some(sl) if sl.key == "clock" => sl.label.split_once('\t').map_or_else(|| live_clock.to_string(), |(p, _)| format!("{p}\t{live_clock}")),
            Some(sl) => sl.label.clone(),
            None => live_clock.to_string(),
        };
        if let Some((lt, rt_txt)) = label.split_once('\t') {
            let rw = 56.0 * s;
            draw_text(rt, dw, lt, D2D_RECT_F { left: tl, top: tt, right: (tr - rw - 4.0 * s).max(tl + 12.0), bottom: tb }, TextStyle { size_px: 11.5 * s, align: DWRITE_TEXT_ALIGNMENT_LEADING, color: d2d_color(245, 245, 247, 0.86), tabular: false })?;
            draw_text(rt, dw, rt_txt, D2D_RECT_F { left: tr - rw, top: tt, right: tr, bottom: tb }, TextStyle { size_px: 12.0 * s, align: DWRITE_TEXT_ALIGNMENT_TRAILING, color: d2d_color(ar, ag, ab, 0.98), tabular: true })?;
        } else {
            draw_text(rt, dw, &label, D2D_RECT_F { left: tl, top: tt, right: tr, bottom: tb }, TextStyle { size_px: 12.0 * s, align: DWRITE_TEXT_ALIGNMENT_TRAILING, color: d2d_color(245, 245, 247, 0.94), tabular: true })?;
        }
        if let Some(prog) = slot.and_then(|sl| sl.progress) {
            let (bi, bh) = (14.0 * s, 2.5 * s);
            let track = D2D_RECT_F { left: pr.left + bi, top: pr.bottom - 1.5 * s - bh, right: pr.right - bi, bottom: pr.bottom - 1.5 * s };
            fill_rrect(rt, track, bh * 0.5, d2d_color(255, 255, 255, 0.12))?;
            fill_rrect(rt, D2D_RECT_F { right: track.left + (track.right - track.left) * prog.clamp(0.04, 1.0), ..track }, bh * 0.5, d2d_color(ar, ag, ab, 0.92))?;
        }
        return Ok(());
    }
    let primary = spec.ticker_slots.first();
    let (ar, ag, ab) = primary.map_or((0xB8, 0xB8, 0xC2), |sl| sl.accent_rgb);
    fill_dot(rt, pr.left + pad_x + 5.0 * s, cy, 4.0 * s, d2d_color(ar, ag, ab, 0.88))?;
    let text = match primary { Some(sl) if sl.key != "clock" => sl.label.as_str(), _ => live_clock };
    draw_text(rt, dw, text, D2D_RECT_F { left: pr.left + pad_x + 15.0 * s, top: pr.top, right: pr.right - pad_x, bottom: pr.bottom }, TextStyle { size_px: 12.5 * s, align: DWRITE_TEXT_ALIGNMENT_TRAILING, color: d2d_color(245, 245, 247, 0.90), tabular: true })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::PhysicalRect;
    fn sample_spec(floating: bool, with_orbits: bool) -> NativeIslandPillSpec {
        let orbit = with_orbits.then(|| NativeIslandOrbit { icon_kind: 2, accent_rgb: (56, 189, 248), label: "22°".into(), art_bgra: None });
        NativeIslandPillSpec {
            floating, glass: false, dark: true, width_dp: 228.0, height_dp: 34.0,
            top_offset_dp: if floating { 10.0 } else { 0.0 }, is_ticker: !with_orbits,
            clock_text: "12:34".into(), left_orbit: orbit.clone(), right_orbit: orbit,
            ticker_slots: Vec::new(), active_ticker_key: None, ticker_interval_sec: 5,
            monitor_bounds: PhysicalRect::new(-1920, 0, 1920, 1080), scale: 1.0, capturable: true,
        }
    }
    #[test]
    fn attached_and_floating_layouts_center_on_negative_monitor() {
        let att = compute_layout(&sample_spec(false, false)).expect("attached");
        assert_eq!(att.win_y, 0);
        assert_eq!(att.win_x + (att.win_w as i32) / 2, -960);
        assert!(att.hit_rects.contains(-960, 0) && att.hit_rects.contains(-960, 20) && !att.hit_rects.contains(-960, 48));
        let flt = compute_layout(&sample_spec(true, true)).expect("floating orbits");
        assert!(flt.hit_rects.left_orbit.is_some() && flt.hit_rects.right_orbit.is_some());
    }
}
