//! 原生划词悬浮按钮（Windows 专属，零 WebView2）。
//!
//! 基于 [`super::native_hud`] 分层表面与 Direct2D 渲染全部 5 种样式（`dot` / `solid` / `frosted` /
//! `liquid` / `custom`），忠实移植 `liquidLens.ts::drawLens` 凸透镜色散折射与 `BrandMark.tsx`
//! 三行矢量几何；支持入场淡入与悬停缩放，稳态立即 `KillTimer`，隐藏释放 DIB 与像素缓存。

use std::cell::{Cell, RefCell};
use std::mem::ManuallyDrop;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Instant;

use image::RgbaImage;
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::Graphics::Direct2D::Common::{D2D1_COLOR_F, D2D1_GRADIENT_STOP, D2D_RECT_F};
use windows::Win32::Graphics::Direct2D::{
    ID2D1DCRenderTarget, ID2D1Geometry, ID2D1StrokeStyle, D2D1_ANTIALIAS_MODE_PER_PRIMITIVE,
    D2D1_BITMAP_INTERPOLATION_MODE_LINEAR, D2D1_CAP_STYLE_ROUND, D2D1_ELLIPSE,
    D2D1_EXTEND_MODE_CLAMP, D2D1_GAMMA_2_2, D2D1_LAYER_OPTIONS_NONE, D2D1_LAYER_PARAMETERS,
    D2D1_RADIAL_GRADIENT_BRUSH_PROPERTIES, D2D1_STROKE_STYLE_PROPERTIES,
};
use windows::Win32::UI::WindowsAndMessaging::{
    DefWindowProcW, PostMessageW, SetWindowDisplayAffinity, WDA_EXCLUDEFROMCAPTURE, WM_APP,
    WM_NCDESTROY,
};
use windows_numerics::{Matrix3x2, Vector2};

use super::native_hud::{
    box_blur_rgba, create_bgra_bitmap, d2d_color, draw_soft_shadow_circle, parse_hex_rgb,
    rgba_to_premul_bgra, system_accent_rgb, with_d2d, LayeredSurface,
};
use super::util::hwnd as to_hwnd;
use crate::platform::{NativeSelBtnSpec, PhysicalRect};
use crate::settings::GlassTuning;

const TIMER_ID: usize = 1;
const FRAME_MS: u32 = 16;
const ENTER_MS: f32 = 120.0;
const HOVER_MS: f32 = 160.0;
const WM_APP_HOVER: u32 = WM_APP + 1;
const WM_APP_HIDE: u32 = WM_APP + 2;
/// 与 `src/ui/BrandMark.tsx` 一致的三行几何（`viewBox="192 192 640 640"`）。
const BRAND_ROWS: [(f32, usize, f32); 3] = [(352.0, 1, 760.0), (512.0, 3, 664.0), (672.0, 2, 728.0)];

static SURFACE_HWND: AtomicU64 = AtomicU64::new(0);
static LIVE_BYTES: AtomicU64 = AtomicU64::new(0);
static VISIBLE: AtomicBool = AtomicBool::new(false);
static TARGET_HOVER: AtomicBool = AtomicBool::new(false);
static SHOW_GEN: AtomicU64 = AtomicU64::new(0);
static PENDING_HIDE_GEN: AtomicU64 = AtomicU64::new(0);

thread_local! {
    static STATE: RefCell<Option<SelBtnState>> = const { RefCell::new(None) };
    static IN_USE: Cell<bool> = const { Cell::new(false) };
}

fn take_state() -> Option<SelBtnState> {
    STATE.try_with(|s| s.try_borrow_mut().ok()?.take()).ok().flatten()
}

fn put_state(st: SelBtnState) {
    let _ = STATE.try_with(|s| {
        if let Ok(mut slot) = s.try_borrow_mut() {
            *slot = Some(st);
        }
    });
}

struct CheckoutGuard {
    state: Option<SelBtnState>,
}

impl CheckoutGuard {
    fn enter() -> Option<Self> {
        if IN_USE.try_with(|flag| flag.replace(true)).unwrap_or(true) {
            return None;
        }
        Some(Self { state: take_state() })
    }

    fn run<R>(&mut self, f: impl FnOnce(&mut SelBtnState) -> R) -> Option<R> {
        let st = self.state.as_mut()?;
        let out = f(st);
        reconcile(st);
        Some(out)
    }
}

impl Drop for CheckoutGuard {
    fn drop(&mut self) {
        if let Some(st) = self.state.take() {
            put_state(st);
        }
        let _ = IN_USE.try_with(|flag| flag.set(false));
    }
}

fn reconcile(st: &mut SelBtnState) {
    for _ in 0..4 {
        let cur_gen = SHOW_GEN.load(Ordering::SeqCst);
        if cur_gen != 0
            && PENDING_HIDE_GEN
                .compare_exchange(cur_gen, 0, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
        {
            st.hide_inner();
            continue;
        }
        if st.surface.is_visible() {
            let desired = TARGET_HOVER.load(Ordering::SeqCst);
            if st.hovered != desired {
                st.apply_hover(desired);
                continue;
            }
        }
        break;
    }
}

#[derive(Clone, Copy, Debug)]
struct LensParams { flat: f32, bend: f32, curve: f32, magnify: f32, dispersion: f32, veil: f32, veil_reach: f32 }

const DEFAULT_LENS: LensParams = LensParams {
    flat: 0.4, bend: 0.48, curve: 1.9, magnify: 1.1, dispersion: 0.07, veil: 0.88, veil_reach: 0.8,
};

fn lens_from_tuning(t: &GlassTuning) -> LensParams {
    LensParams {
        bend: t.refraction.min(100) as f32 / 100.0,
        magnify: 1.0 + t.magnify.min(100) as f32 / 200.0,
        dispersion: t.dispersion.min(100) as f32 / 500.0,
        veil: t.veil.min(100) as f32 / 100.0,
        ..DEFAULT_LENS
    }
}

struct BackdropPixels { w: u32, h: u32, premul_bgra: Vec<u8>, frosted_zoom: bool }

enum VisualStyle {
    Dot { color: (u8, u8, u8), border: bool },
    Solid { bg: (u8, u8, u8), icon: (u8, u8, u8), border: D2D1_COLOR_F, border_w: f32, drop: f32 },
    Glass { tint: D2D1_COLOR_F, hi: f32, glow: f32, rim: f32, edge: D2D1_COLOR_F, drop: f32, liquid: bool },
}

struct RenderSnapshot {
    rect: PhysicalRect, scale: f32, dot_px: f32, icon_px: f32, hover_max: f32,
    dark_tone: bool, reduced_motion: bool, visual: VisualStyle, backdrop: Option<BackdropPixels>,
}

struct SelBtnState {
    surface: LayeredSurface,
    snapshot: Option<RenderSnapshot>,
    enter_started: Option<Instant>,
    hover_from: f32, hover_to: f32, hover_cur: f32,
    hover_started: Option<Instant>,
    hovered: bool,
}

impl SelBtnState {
    fn new() -> crate::error::AppResult<Self> {
        let surface = LayeredSurface::new_with_proc("DatoSelBtn", false, Some(selbtn_wndproc), Some(on_timer))?;
        SURFACE_HWND.store(surface.hwnd_u64(), Ordering::SeqCst);
        Ok(Self {
            surface, snapshot: None, enter_started: None,
            hover_from: 1.0, hover_to: 1.0, hover_cur: 1.0, hover_started: None, hovered: false,
        })
    }

    fn show(&mut self, spec: NativeSelBtnSpec<'_>) -> Option<u64> {
        if spec.rect.width == 0 || spec.rect.height == 0 { return None; }
        self.surface.kill_timer(TIMER_ID);
        if self.surface.resize_dib(spec.rect.width, spec.rect.height).is_err() {
            LIVE_BYTES.store(0, Ordering::Relaxed);
            return None;
        }
        LIVE_BYTES.store(u64::from(spec.rect.width) * u64::from(spec.rect.height) * 4, Ordering::Relaxed);
        let snapshot = build_snapshot(&spec);
        let reduced = snapshot.reduced_motion;
        self.snapshot = Some(snapshot);
        (self.hovered, self.hover_from, self.hover_to, self.hover_cur) = (false, 1.0, 1.0, 1.0);
        self.hover_started = None;
        TARGET_HOVER.store(false, Ordering::SeqCst);
        let now = Instant::now();
        self.enter_started = (!reduced).then_some(now);
        self.surface.set_capturable(spec.capturable);
        let (alpha, scale_mul, dy) = self.eval_frame(now);
        if self.render_and_present(alpha, scale_mul, dy).is_err() {
            self.hide_inner();
            return None;
        }
        self.surface.show_no_activate();
        VISIBLE.store(true, Ordering::SeqCst);
        if self.enter_started.is_some() { self.surface.set_timer(TIMER_ID, FRAME_MS); }
        Some(self.surface.hwnd_u64())
    }

    fn apply_hover(&mut self, hovered: bool) {
        if !self.surface.is_visible() || self.hovered == hovered { return; }
        let Some((reduced, hover_max)) = self.snapshot.as_ref().map(|s| (s.reduced_motion, s.hover_max)) else { return };
        let now = Instant::now();
        let cur = self.eval_hover(now);
        self.hovered = hovered;
        let target = if hovered { hover_max } else { 1.0 };
        (self.hover_from, self.hover_to, self.hover_cur, self.hover_started) = if reduced {
            (target, target, target, None)
        } else {
            (cur, target, cur, Some(now))
        };
        let (alpha, scale_mul, dy) = self.eval_frame(now);
        let _ = self.render_and_present(alpha, scale_mul, dy);
        if self.enter_started.is_some() || self.hover_started.is_some() {
            self.surface.set_timer(TIMER_ID, FRAME_MS);
        } else {
            self.surface.kill_timer(TIMER_ID);
        }
    }

    fn tick(&mut self) {
        if !self.surface.is_visible() { self.surface.kill_timer(TIMER_ID); return; }
        let (alpha, scale_mul, dy) = self.eval_frame(Instant::now());
        let _ = self.render_and_present(alpha, scale_mul, dy);
        if self.enter_started.is_none() && self.hover_started.is_none() { self.surface.kill_timer(TIMER_ID); }
    }

    fn eval_hover(&mut self, now: Instant) -> f32 {
        let Some(started) = self.hover_started else { return self.hover_cur };
        let t = (now.saturating_duration_since(started).as_secs_f32() * 1000.0 / HOVER_MS).clamp(0.0, 1.0);
        let val = self.hover_from + (self.hover_to - self.hover_from) * ease_out_cubic(t);
        if t >= 1.0 || (self.hover_to - val).abs() < 0.001 {
            (self.hover_cur, self.hover_started) = (self.hover_to, None);
            self.hover_to
        } else {
            self.hover_cur = val;
            val
        }
    }

    fn eval_frame(&mut self, now: Instant) -> (u8, f32, f32) {
        let hover_s = self.eval_hover(now);
        let Some(started) = self.enter_started else { return (255, hover_s, 0.0) };
        let t = (now.saturating_duration_since(started).as_secs_f32() * 1000.0 / ENTER_MS).clamp(0.0, 1.0);
        if t >= 1.0 { self.enter_started = None; return (255, hover_s, 0.0); }
        let e = ease_out_cubic(t);
        let sp = self.snapshot.as_ref().map(|s| s.scale).unwrap_or(1.0);
        ((255.0 * (0.15 + 0.85 * e)).round().clamp(1.0, 255.0) as u8, (0.92 + 0.08 * e) * hover_s, -3.0 * sp * (1.0 - e))
    }

    fn render_and_present(&self, alpha: u8, scale_mul: f32, dy: f32) -> crate::error::AppResult<()> {
        let Some(snap) = &self.snapshot else { return Ok(()) };
        with_d2d(&self.surface, |rt, _| draw_button(rt, snap, self.hovered, scale_mul, dy))?;
        self.surface.present(snap.rect.x, snap.rect.y, alpha)
    }

    fn hide_inner(&mut self) -> bool {
        let was = self.surface.is_visible();
        self.surface.kill_timer(TIMER_ID);
        self.surface.set_capturable(false);
        self.surface.hide();
        LIVE_BYTES.store(0, Ordering::Relaxed);
        (self.snapshot, self.enter_started, self.hover_started) = (None, None, None);
        (self.hovered, self.hover_cur) = (false, 1.0);
        VISIBLE.store(false, Ordering::SeqCst);
        TARGET_HOVER.store(false, Ordering::SeqCst);
        was
    }
}

/// 在 UI 线程显示原生划词悬浮按钮；成功返回原生窗口句柄（供 `screen_patch` 排除旧按钮）。
pub fn show(spec: NativeSelBtnSpec<'_>) -> Option<u64> {
    if spec.rect.width == 0 || spec.rect.height == 0 { return None; }
    let mut guard = CheckoutGuard::enter()?;
    let _ = SHOW_GEN.fetch_add(1, Ordering::SeqCst);
    if guard.state.is_none() {
        match SelBtnState::new() {
            Ok(st) => guard.state = Some(st),
            Err(err) => { tracing::warn!("创建原生划词按钮失败：{err}"); return None; }
        }
    }
    let res = guard.run(|st| st.show(spec)).flatten();
    res.filter(|_| guard.state.as_ref().is_some_and(|st| st.surface.is_visible()))
}

/// 更新悬停状态（线程安全：可由后台轮询线程或 UI 线程调用）。
pub fn set_hover(hovered: bool) {
    TARGET_HOVER.store(hovered, Ordering::SeqCst);
    let Some(mut guard) = CheckoutGuard::enter() else { return };
    if guard.run(|st| st.apply_hover(hovered)).is_some() { return; }
    drop(guard);
    let h = SURFACE_HWND.load(Ordering::SeqCst);
    if h != 0 {
        // SAFETY: 跨线程异步投递自定义消息至本进程原生分层窗口。
        let _ = unsafe { PostMessageW(Some(to_hwnd(h)), WM_APP_HOVER, WPARAM(usize::from(hovered)), LPARAM(0)) };
    }
}

/// 隐藏原生划词按钮并释放 DIB 缓冲；返回此前是否处于可见状态。
pub fn hide() -> bool {
    let Some(mut guard) = CheckoutGuard::enter() else {
        let show_gen = SHOW_GEN.load(Ordering::SeqCst);
        let was = VISIBLE.swap(false, Ordering::SeqCst);
        TARGET_HOVER.store(false, Ordering::SeqCst);
        if show_gen != 0 { PENDING_HIDE_GEN.store(show_gen, Ordering::SeqCst); }
        return was;
    };
    if let Some(was) = guard.run(SelBtnState::hide_inner) { return was; }
    drop(guard);
    let show_gen = SHOW_GEN.load(Ordering::SeqCst);
    let was = VISIBLE.swap(false, Ordering::SeqCst);
    TARGET_HOVER.store(false, Ordering::SeqCst);
    let h = SURFACE_HWND.load(Ordering::SeqCst);
    if was && h != 0 {
        // SAFETY: 跨线程通知 UI 线程隐藏窗口并释放 DIB，附带显示代数防止误藏新按钮。
        let _ = unsafe { PostMessageW(Some(to_hwnd(h)), WM_APP_HIDE, WPARAM(show_gen as usize), LPARAM(0)) };
    }
    was
}

/// 当前原生划词按钮是否可见（任意线程可安全读取）。
pub fn is_visible() -> bool { VISIBLE.load(Ordering::SeqCst) }
/// 原生划词按钮当前活跃 DIB 像素字节数（任意线程可读，隐藏为 0）。
pub fn memory_bytes() -> u64 { LIVE_BYTES.load(Ordering::Relaxed) }

/// 抓屏前立即将原生按钮排除在捕获之外（任意线程可安全调用）。
pub fn conceal_from_capture() {
    let h = SURFACE_HWND.load(Ordering::SeqCst);
    if h != 0 {
        // SAFETY: 句柄归属本进程原生分层窗口，WDA_EXCLUDEFROMCAPTURE 排除抓屏。
        let _ = unsafe { SetWindowDisplayAffinity(to_hwnd(h), WDA_EXCLUDEFROMCAPTURE) };
    }
}

fn on_timer(_hwnd: HWND, id: usize) {
    if id != TIMER_ID { return; }
    if let Some(mut guard) = CheckoutGuard::enter() {
        let _ = guard.run(SelBtnState::tick);
    }
}

unsafe extern "system" fn selbtn_wndproc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match msg {
        WM_APP_HOVER => {
            if let Some(mut guard) = CheckoutGuard::enter() {
                let _ = guard.run(|st| st.apply_hover(TARGET_HOVER.load(Ordering::SeqCst)));
            }
            LRESULT(0)
        }
        WM_APP_HIDE => {
            let cur_gen = SHOW_GEN.load(Ordering::SeqCst);
            if (cur_gen as usize) == wparam.0 {
                if let Some(mut guard) = CheckoutGuard::enter() {
                    let _ = guard.run(SelBtnState::hide_inner);
                } else if cur_gen != 0 {
                    PENDING_HIDE_GEN.store(cur_gen, Ordering::SeqCst);
                }
            }
            LRESULT(0)
        }
        WM_NCDESTROY => {
            SURFACE_HWND.store(0, Ordering::SeqCst);
            LIVE_BYTES.store(0, Ordering::Relaxed);
            VISIBLE.store(false, Ordering::SeqCst);
            // SAFETY: 转发默认窗口过程。
            unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
        }
        // SAFETY: 转发默认窗口过程。
        _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
    }
}

// ───────────────────────── 样式快照、折射与模糊预处理 ─────────────────────────

fn build_snapshot(spec: &NativeSelBtnSpec<'_>) -> RenderSnapshot {
    let s = spec.scale.max(0.5) as f32;
    let style_str = spec.settings.button_style.as_str();
    let is_dot = style_str == "dot";
    let size_pt = if is_dot { spec.settings.plain_dot.size.max(4) } else { spec.settings.button_size.max(12) };
    let dot_px = (size_pt as f32 * s).round().clamp(1.0, spec.rect.width.min(spec.rect.height).max(1) as f32);
    let accent = system_accent_rgb();

    let (backdrop, dark_tone) = match (style_str, spec.patch) {
        ("frosted", Some(patch)) => (build_frosted_backdrop(patch, s), spec.dark),
        ("liquid" | "custom", Some(patch)) => {
            let is_custom = style_str == "custom";
            let params = if is_custom { lens_from_tuning(&spec.settings.glass) } else { DEFAULT_LENS };
            let blur_px = if is_custom {
                ((spec.settings.glass.blur.min(100) as f32 / 100.0) * 6.0 * (size_pt as f32 / 28.0) * s).round().max(0.0) as u32
            } else { 0 };
            render_lens(patch, dot_px.round().max(1.0) as u32, params, blur_px).map_or((None, spec.dark), |(p, d)| (Some(p), d))
        }
        _ => (None, spec.dark),
    };

    let visual = match style_str {
        "dot" => VisualStyle::Dot {
            color: parse_hex_rgb(&spec.settings.plain_dot.color).unwrap_or(accent),
            border: spec.settings.plain_dot.border,
        },
        "solid" => {
            let sd = &spec.settings.solid;
            VisualStyle::Solid {
                bg: parse_hex_rgb(&sd.background).unwrap_or(if dark_tone { (44, 44, 46) } else { (255, 255, 255) }),
                icon: parse_hex_rgb(&sd.icon).unwrap_or(accent),
                border: parse_hex_rgb(&sd.border)
                    .map_or_else(|| d2d_color(0, 0, 0, if dark_tone { 0.50 } else { 0.14 }), |(r, g, b)| d2d_color(r, g, b, 1.0)),
                border_w: (sd.border_width as f32).clamp(0.0, 4.0) * s,
                drop: (sd.shadow.min(100) as f32 / 100.0) * 0.36,
            }
        }
        other => build_glass_style(other, &spec.settings.glass, backdrop.is_some(), dark_tone),
    };

    RenderSnapshot {
        rect: spec.rect, scale: s, dot_px, icon_px: (size_pt as f32 * 0.6).round() * s,
        hover_max: if is_dot { 1.2 } else { 1.08 },
        dark_tone, reduced_motion: spec.reduced_motion, visual, backdrop,
    }
}

fn build_glass_style(style: &str, g: &GlassTuning, has_bg: bool, dark: bool) -> VisualStyle {
    let (rim, edge, drop) = (
        if dark { 0.30 } else { 0.90 },
        d2d_color(0, 0, 0, if dark { 0.50 } else { 0.16 }),
        if dark { 0.36 } else { 0.18 },
    );
    let (tint, hi, glow, liquid) = match style {
        "frosted" => match (has_bg, dark) {
            (true, false) => (d2d_color(255, 255, 255, 0.58), 0.70, 0.35, false),
            (true, true) => (d2d_color(40, 40, 46, 0.60), 0.28, 0.16, false),
            (false, false) => (d2d_color(246, 246, 248, 0.94), 0.70, 0.35, false),
            (false, true) => (d2d_color(52, 52, 58, 0.95), 0.28, 0.16, false),
        },
        "custom" => {
            let a = g.tint.min(100) as f32 / 100.0;
            let tint = match (has_bg, dark) {
                (true, false) => d2d_color(255, 255, 255, a),
                (true, true) => d2d_color(20, 20, 26, (a * 1.6).min(1.0)),
                (false, false) => d2d_color(246, 246, 248, a.max(0.82)),
                (false, true) => d2d_color(52, 52, 58, (a * 1.6).clamp(0.86, 1.0)),
            };
            let hl = g.highlight.min(100) as f32;
            (tint, (hl / 100.0) * if dark { 0.45 } else { 1.0 }, (hl / 200.0) * if dark { 0.40 } else { 1.0 }, true)
        }
        _ => match (has_bg, dark) {
            (true, false) => (d2d_color(255, 255, 255, 0.10), 0.70, 0.35, true),
            (true, true) => (d2d_color(20, 20, 26, 0.16), 0.30, 0.12, true),
            (false, false) => (d2d_color(246, 246, 248, 0.82), 0.95, 0.60, true),
            (false, true) => (d2d_color(52, 52, 58, 0.86), 0.40, 0.16, true),
        },
    };
    VisualStyle::Glass { tint, hi, glow, rim, edge, drop, liquid }
}

fn build_frosted_backdrop(patch: &RgbaImage, scale: f32) -> Option<BackdropPixels> {
    let (w, h) = (patch.width(), patch.height());
    if w == 0 || h == 0 { return None; }
    let mut blurred = box_blur_rgba(patch.as_raw(), w, h, (7.0 * scale).round().max(1.0) as u32);
    for px in blurred.chunks_exact_mut(4) {
        let (r, g, b) = adjust_rgb(f32::from(px[0]), f32::from(px[1]), f32::from(px[2]), 1.7, 1.0);
        px.copy_from_slice(&[r, g, b, 255]);
    }
    let mut bgra = vec![0u8; blurred.len()];
    rgba_to_premul_bgra(&blurred, &mut bgra);
    Some(BackdropPixels { w, h, premul_bgra: bgra, frosted_zoom: true })
}

/// 1:1 移植 `src/views/translate/liquidLens.ts::drawLens`：双线性采样 + RGB 色散 + 中心雾化 + 明暗判定。
fn render_lens(patch: &RgbaImage, size: u32, params: LensParams, blur_px: u32) -> Option<(BackdropPixels, bool)> {
    let (sw, sh, out_sz) = (patch.width() as usize, patch.height() as usize, size as usize);
    let src = patch.as_raw();
    if sw == 0 || sh == 0 || out_sz == 0 || src.len() < sw.checked_mul(sh)?.checked_mul(4)? { return None; }
    let (radius, scx, scy) = (out_sz as f32 * 0.5, sw as f32 * 0.5, sh as f32 * 0.5);
    let (reach, cx_i, cy_i) = (((radius * 0.5).round() as i32).max(2), scx.round() as i32, scy.round() as i32);
    let (mut mean, mut count) = ([0.0f32; 3], 0u32);
    for yy in ((cy_i - reach)..=(cy_i + reach)).step_by(2) {
        for xx in ((cx_i - reach)..=(cx_i + reach)).step_by(2) {
            for (ch, slot) in mean.iter_mut().enumerate() { *slot += sample_bilinear(src, sw, sh, xx as f32, yy as f32, ch); }
            count += 1;
        }
    }
    let inv = 1.0 / (count.max(1) as f32);
    for slot in &mut mean { *slot *= inv; }
    let dark = 0.2126 * mean[0] + 0.7152 * mean[1] + 0.0722 * mean[2] < 128.0;
    let push = if dark { 18.0f32 } else { 255.0f32 };
    let veil_rgb = [mean[0] * 0.5 + push * 0.5, mean[1] * 0.5 + push * 0.5, mean[2] * 0.5 + push * 0.5];

    let (flat_span, magnify) = ((1.0 - params.flat).max(f32::EPSILON), params.magnify.max(0.01));
    let mut rgba = vec![0u8; out_sz.checked_mul(out_sz)?.checked_mul(4)?];
    for y in 0..out_sz {
        for x in 0..out_sz {
            let (dx, dy) = (x as f32 + 0.5 - radius, y as f32 + 0.5 - radius);
            let dist = dx.hypot(dy);
            let d = dist / radius;
            let k = if d <= params.flat { 0.0 } else { ((d - params.flat) / flat_span).min(1.0) };
            let bend = k.powf(params.curve) * params.bend * radius;
            let (ux, uy) = if dist > 0.0 { (dx / dist, dy / dist) } else { (0.0, 0.0) };
            let fog = if params.veil_reach <= 0.0 || d >= params.veil_reach { 0.0 } else { params.veil * (1.0 - d / params.veil_reach).powf(0.55) };
            let mut rgb = [0.0f32; 3];
            for (ch, slot) in rgb.iter_mut().enumerate() {
                let r = dist / magnify - bend * (1.0 + (ch as f32 - 1.0) * params.dispersion);
                let refracted = sample_bilinear(src, sw, sh, scx + ux * r, scy + uy * r, ch);
                *slot = refracted + (veil_rgb[ch] - refracted) * fog;
            }
            let (r8, g8, b8) = adjust_rgb(rgb[0], rgb[1], rgb[2], 1.25, 1.03);
            let at = (y * out_sz + x) * 4;
            rgba[at..at + 4].copy_from_slice(&[r8, g8, b8, 255]);
        }
    }
    if blur_px > 0 { rgba = box_blur_rgba(&rgba, size, size, blur_px); }
    let mut bgra = vec![0u8; rgba.len()];
    rgba_to_premul_bgra(&rgba, &mut bgra);
    Some((BackdropPixels { w: size, h: size, premul_bgra: bgra, frosted_zoom: false }, dark))
}

#[inline]
fn sample_bilinear(src: &[u8], sw: usize, sh: usize, x: f32, y: f32, ch: usize) -> f32 {
    let (cx, cy) = (x.clamp(0.0, (sw - 1) as f32), y.clamp(0.0, (sh - 1) as f32));
    let (x0, y0) = (cx.floor() as usize, cy.floor() as usize);
    let (x1, y1, fx, fy) = ((x0 + 1).min(sw - 1), (y0 + 1).min(sh - 1), cx - x0 as f32, cy - y0 as f32);
    let px = |xx: usize, yy: usize| f32::from(src[(yy * sw + xx) * 4 + ch]);
    let top = px(x0, y0) + (px(x1, y0) - px(x0, y0)) * fx;
    top + (px(x0, y1) + (px(x1, y1) - px(x0, y1)) * fx - top) * fy
}

#[inline]
fn adjust_rgb(r: f32, g: f32, b: f32, sat: f32, bright: f32) -> (u8, u8, u8) {
    let luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    let c = |v: f32| ((luma + (v - luma) * sat) * bright).clamp(0.0, 255.0).round() as u8;
    (c(r), c(g), c(b))
}

#[inline]
fn ease_out_cubic(t: f32) -> f32 { let u = 1.0 - t.clamp(0.0, 1.0); 1.0 - u * u * u }

// ───────────────────────── Direct2D 绘制 ─────────────────────────

#[inline]
fn circle(cx: f32, cy: f32, r: f32) -> D2D1_ELLIPSE {
    D2D1_ELLIPSE { point: Vector2 { X: cx, Y: cy }, radiusX: r, radiusY: r }
}

fn fill_circle(rt: &ID2D1DCRenderTarget, cx: f32, cy: f32, r: f32, color: D2D1_COLOR_F) -> windows::core::Result<()> {
    // SAFETY: rt 处于 BeginDraw。
    unsafe { let b = rt.CreateSolidColorBrush(&color, None)?; rt.FillEllipse(&circle(cx, cy, r), &b); }
    Ok(())
}

fn stroke_circle(rt: &ID2D1DCRenderTarget, cx: f32, cy: f32, r: f32, w: f32, color: D2D1_COLOR_F) -> windows::core::Result<()> {
    // SAFETY: rt 处于 BeginDraw。
    unsafe { let b = rt.CreateSolidColorBrush(&color, None)?; rt.DrawEllipse(&circle(cx, cy, r), &b, w, None::<&ID2D1StrokeStyle>); }
    Ok(())
}

fn draw_button(rt: &ID2D1DCRenderTarget, snap: &RenderSnapshot, hovered: bool, scale_mul: f32, dy: f32) -> windows::core::Result<()> {
    let (w, h) = (snap.rect.width as f32, snap.rect.height as f32);
    let (cx, cy, r, s) = (w * 0.5, h * 0.5, snap.dot_px * 0.5, snap.scale);
    let tf = Matrix3x2::scale_around(scale_mul, scale_mul, Vector2 { X: cx, Y: cy }) * Matrix3x2::translation(0.0, dy);
    // SAFETY: rt 处于 BeginDraw。
    unsafe { rt.SetTransform(&tf); }

    match snap.visual {
        VisualStyle::Dot { color: (cr, cg, cb), border } => {
            if border {
                draw_soft_shadow_circle(rt, cx, cy, r + 2.0 * s, 1.0 * s, 4.0 * s, 0.40)?;
                fill_circle(rt, cx, cy, r + 2.0 * s, d2d_color(255, 255, 255, 1.0))?;
            } else {
                draw_soft_shadow_circle(rt, cx, cy, r, 1.0 * s, 3.0 * s, 0.35)?;
            }
            fill_circle(rt, cx, cy, r, d2d_color(cr, cg, cb, 1.0))
        }
        VisualStyle::Solid { bg: (br, bg, bb), icon: (ir, ig, ib), border, border_w, drop } => {
            if drop > 0.0 {
                draw_soft_shadow_circle(rt, cx, cy, r + border_w, 3.0 * s, 8.0 * s, drop)?;
                draw_soft_shadow_circle(rt, cx, cy, r + border_w, 1.0 * s, 2.0 * s, drop * 0.8)?;
            }
            fill_circle(rt, cx, cy, r, d2d_color(br, bg, bb, 1.0))?;
            if border_w > 0.0 { stroke_circle(rt, cx, cy, r + border_w * 0.5, border_w, border)?; }
            draw_brand_mark(rt, cx, cy, snap.icon_px, d2d_color(ir, ig, ib, 1.0), false, snap.dark_tone, s)
        }
        VisualStyle::Glass { tint, hi, glow, rim, edge, drop, liquid } => {
            draw_soft_shadow_circle(rt, cx, cy, r, 3.0 * s, 8.0 * s, drop)?;
            draw_soft_shadow_circle(rt, cx, cy, r, 1.0 * s, 2.0 * s, drop * 0.8)?;
            let ell = circle(cx, cy, r);
            // SAFETY: rt 处于 BeginDraw；PushLayer 与下方 PopLayer 严格成对，PopLayer 后再释放 ManuallyDrop 掩码。
            let factory = unsafe { rt.GetFactory()? };
            let geom: ID2D1Geometry = unsafe { factory.CreateEllipseGeometry(&ell)? }.into();
            let layer = unsafe { rt.CreateLayer(None)? };
            let lp = D2D1_LAYER_PARAMETERS {
                contentBounds: D2D_RECT_F { left: cx - r - 1.0, top: cy - r - 1.0, right: cx + r + 1.0, bottom: cy + r + 1.0 },
                geometricMask: ManuallyDrop::new(Some(geom)),
                maskAntialiasMode: D2D1_ANTIALIAS_MODE_PER_PRIMITIVE,
                maskTransform: Matrix3x2::identity(), opacity: 1.0,
                opacityBrush: ManuallyDrop::new(None), layerOptions: D2D1_LAYER_OPTIONS_NONE,
            };
            unsafe { rt.PushLayer(&lp, &layer); }
            let inner = (|| -> windows::core::Result<()> {
                if let Some(bg) = &snap.backdrop {
                    let bmp = create_bgra_bitmap(rt, bg.w, bg.h, &bg.premul_bgra)?;
                    let dest = if bg.frosted_zoom {
                        D2D_RECT_F { left: cx - w * 0.75, top: cy - h * 0.75, right: cx + w * 0.75, bottom: cy + h * 0.75 }
                    } else {
                        D2D_RECT_F { left: cx - r, top: cy - r, right: cx + r, bottom: cy + r }
                    };
                    // SAFETY: bmp 由当前 rt 创建，dest 在栈上有效。
                    unsafe { rt.DrawBitmap(&bmp, Some(&dest), 1.0, D2D1_BITMAP_INTERPOLATION_MODE_LINEAR, None); }
                }
                fill_circle(rt, cx, cy, r, tint)?;
                draw_radial_highlight(rt, &ell, cx, cy + r * 1.16, r * 1.40, r * 0.80, glow, 0.70)?;
                draw_radial_highlight(rt, &ell, cx, cy - r * 1.08, r * 1.56, r * 0.92, hi, 0.72)?;
                stroke_circle(rt, cx, cy, (r - 0.25 * s).max(0.5), 0.5 * s, d2d_color(255, 255, 255, rim))?;
                stroke_circle(rt, cx, cy + 0.75 * s, r, 0.75 * s, d2d_color(255, 255, 255, rim * 0.7))?;
                stroke_circle(rt, cx, cy - 0.75 * s, r, 1.0 * s, d2d_color(0, 0, 0, 0.12))
            })();
            // SAFETY: 与 PushLayer 严格配对；PopLayer 之后释放几何掩码。
            unsafe { rt.PopLayer(); }
            let _ = ManuallyDrop::into_inner(lp.geometricMask);
            let _ = ManuallyDrop::into_inner(lp.opacityBrush);
            inner?;

            stroke_circle(rt, cx, cy, r + 0.25 * s, 0.5 * s, edge)?;
            let liquid_bg = liquid && snap.backdrop.is_some();
            let icon_color = match (liquid_bg, snap.dark_tone, hovered) {
                (_, true, true) => d2d_color(255, 255, 255, 1.0),
                (true, true, false) => d2d_color(255, 255, 255, 0.96),
                (false, true, false) => d2d_color(240, 240, 248, 0.88),
                (true, false, true) => d2d_color(0, 0, 0, 0.95),
                (true, false, false) => d2d_color(28, 28, 34, 0.92),
                (false, false, true) => d2d_color(0, 0, 0, 0.90),
                (false, false, false) => d2d_color(50, 50, 56, 0.82),
            };
            draw_brand_mark(rt, cx, cy, snap.icon_px, icon_color, liquid_bg, snap.dark_tone, s)
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn draw_radial_highlight(
    rt: &ID2D1DCRenderTarget, ell: &D2D1_ELLIPSE, gx: f32, gy: f32, rx: f32, ry: f32, alpha: f32, fade: f32,
) -> windows::core::Result<()> {
    if alpha <= 0.001 || rx <= 0.0 || ry <= 0.0 { return Ok(()); }
    let stops = [
        D2D1_GRADIENT_STOP { position: 0.0, color: d2d_color(255, 255, 255, alpha) },
        D2D1_GRADIENT_STOP { position: fade, color: d2d_color(255, 255, 255, 0.0) },
        D2D1_GRADIENT_STOP { position: 1.0, color: d2d_color(255, 255, 255, 0.0) },
    ];
    let props = D2D1_RADIAL_GRADIENT_BRUSH_PROPERTIES {
        center: Vector2 { X: gx, Y: gy }, gradientOriginOffset: Vector2 { X: 0.0, Y: 0.0 }, radiusX: rx, radiusY: ry,
    };
    // SAFETY: rt 处于 BeginDraw，stops 与 props 在栈上有效。
    unsafe {
        let coll = rt.CreateGradientStopCollection(&stops, D2D1_GAMMA_2_2, D2D1_EXTEND_MODE_CLAMP)?;
        let brush = rt.CreateRadialGradientBrush(&props, None, &coll)?;
        rt.FillEllipse(ell, &brush);
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn draw_brand_mark(
    rt: &ID2D1DCRenderTarget, cx: f32, cy: f32, icon_px: f32,
    color: D2D1_COLOR_F, halo: bool, dark_tone: bool, scale: f32,
) -> windows::core::Result<()> {
    // SAFETY: rt 处于 BeginDraw。
    let factory = unsafe { rt.GetFactory()? };
    let cap_props = D2D1_STROKE_STYLE_PROPERTIES {
        startCap: D2D1_CAP_STYLE_ROUND, endCap: D2D1_CAP_STYLE_ROUND, miterLimit: 10.0, ..Default::default()
    };
    let cap = unsafe { factory.CreateStrokeStyle(&cap_props, None)? };
    if halo {
        let (r, g, b) = if dark_tone { (0, 0, 0) } else { (255, 255, 255) };
        draw_brand_pass(rt, &cap, cx, cy, icon_px, d2d_color(r, g, b, 0.22), 2.4 * scale)?;
        draw_brand_pass(rt, &cap, cx, cy, icon_px, d2d_color(r, g, b, 0.45), 1.1 * scale)?;
    }
    draw_brand_pass(rt, &cap, cx, cy, icon_px, color, 0.0)
}

fn draw_brand_pass(
    rt: &ID2D1DCRenderTarget, cap: &ID2D1StrokeStyle,
    cx: f32, cy: f32, icon_px: f32, color: D2D1_COLOR_F, expand: f32,
) -> windows::core::Result<()> {
    let (u, ox, oy) = (icon_px / 640.0, cx - icon_px * 0.5, cy - icon_px * 0.5);
    let px = |vx: f32| ox + (vx - 192.0) * u;
    let py = |vy: f32| oy + (vy - 192.0) * u;
    let (dot_r, stroke_w) = (38.0 * u + expand * 0.5, 76.0 * u + expand);
    // SAFETY: rt 处于 BeginDraw，复用单把画刷。
    let brush = unsafe { rt.CreateSolidColorBrush(&color, None)? };
    for &(vy, dots, end_x) in &BRAND_ROWS {
        let y = py(vy);
        for i in 0..dots {
            let mut dc = color;
            dc.a = (color.a * (0.38 + 0.20 * i as f32)).clamp(0.0, 1.0);
            // SAFETY: brush 由当前 rt 创建。
            unsafe { brush.SetColor(&dc); rt.FillEllipse(&circle(px(272.0 + i as f32 * 104.0), y, dot_r), &brush); }
        }
        // SAFETY: brush 与 cap 均有效。
        unsafe {
            brush.SetColor(&color);
            rt.DrawLine(Vector2 { X: px(272.0 + dots as f32 * 104.0), Y: y }, Vector2 { X: px(end_x), Y: y }, &brush, stroke_w, cap);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_glass_tuning_matches_default_lens() {
        let p = lens_from_tuning(&GlassTuning::default());
        assert!((p.flat - DEFAULT_LENS.flat).abs() < 1e-6);
        assert!((p.bend - DEFAULT_LENS.bend).abs() < 1e-6);
        assert!((p.curve - DEFAULT_LENS.curve).abs() < 1e-6);
        assert!((p.magnify - DEFAULT_LENS.magnify).abs() < 1e-6);
        assert!((p.dispersion - DEFAULT_LENS.dispersion).abs() < 1e-6);
        assert!((p.veil - DEFAULT_LENS.veil).abs() < 1e-6);
    }

    #[test]
    fn render_lens_detects_dark_and_light_patches() {
        let dark_img = RgbaImage::from_pixel(40, 40, image::Rgba([20, 20, 24, 255]));
        let (bg_d, is_dark) = render_lens(&dark_img, 28, DEFAULT_LENS, 0).expect("dark lens");
        assert!(is_dark);
        assert_eq!(bg_d.premul_bgra.len(), 28 * 28 * 4);

        let light_img = RgbaImage::from_pixel(40, 40, image::Rgba([235, 235, 240, 255]));
        let (bg_l, is_dark_l) = render_lens(&light_img, 28, DEFAULT_LENS, 2).expect("light lens");
        assert!(!is_dark_l);
        assert_eq!(bg_l.premul_bgra.len(), 28 * 28 * 4);
    }
}
