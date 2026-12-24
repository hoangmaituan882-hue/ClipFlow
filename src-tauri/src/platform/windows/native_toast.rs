//! 原生 Windows Direct2D / DirectWrite 轻提示（Toast）。
//!
//! 复用 [`LayeredSurface`] 与 Direct2D/DirectWrite 在 UI 线程直接渲染：
//! - 零 WebView2 进程、零额外后台线程、空闲时 0% CPU 与 0 字节 DIB；
//! - 锚定 `monitor.work_area` 右下角（16dp 内边距），最多堆叠 4 条（最新在下、右对齐、8dp 间距）；
//! - 进场 180ms / 退场 150ms 走 16ms `WM_TIMER`，停留期切单次定时唤醒，清空即 `KillTimer` + `hide()`。

use std::cell::RefCell;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::Graphics::Direct2D::Common::D2D_RECT_F;
use windows::Win32::Graphics::Direct2D::{
    ID2D1DCRenderTarget, ID2D1SolidColorBrush, ID2D1StrokeStyle, D2D1_CAP_STYLE_ROUND,
    D2D1_DASH_STYLE_SOLID, D2D1_DRAW_TEXT_OPTIONS_CLIP, D2D1_ELLIPSE, D2D1_LINE_JOIN_ROUND,
    D2D1_ROUNDED_RECT, D2D1_STROKE_STYLE_PROPERTIES,
};
use windows::Win32::Graphics::DirectWrite::{
    DWriteCreateFactory, IDWriteFactory, IDWriteTextLayout, DWRITE_FACTORY_TYPE_SHARED,
    DWRITE_LINE_METRICS, DWRITE_TEXT_METRICS, DWRITE_TRIMMING,
    DWRITE_TRIMMING_GRANULARITY_CHARACTER, DWRITE_WORD_WRAPPING_EMERGENCY_BREAK,
};
use windows::Win32::UI::WindowsAndMessaging::{
    DefWindowProcW, PostMessageW, SetWindowDisplayAffinity, WDA_EXCLUDEFROMCAPTURE, WM_APP,
};
use windows_numerics::Vector2;

use super::native_hud::{create_text_format, d2d_color, draw_soft_shadow_rrect, with_d2d, LayeredSurface};
use super::util;
use crate::platform::{MonitorInfo, PhysicalRect};

const TIMER_ID: usize = 0x5453_5431; // "TST1"
const WM_HIDE_TOAST: u32 = WM_APP + 1;
const MAX_PILLS: usize = 4;
const ENTER_MS: u64 = 180;
const EXIT_MS: u64 = 150;
const FRAME_MS: u32 = 16;

// 逻辑像素几何常量（与 ToastView.tsx / 规格 06 §4.7 对齐）
const ANCHOR_INSET_DP: f32 = 16.0;
const STACK_GAP_DP: f32 = 8.0;
const PILL_MIN_W_DP: f32 = 200.0;
const PILL_MAX_W_DP: f32 = 400.0;
const PILL_MIN_H_DP: f32 = 40.0;
const PAD_DP: (f32, f32, f32, f32) = (8.0, 16.0, 8.0, 12.0); // top, right, bottom, left
const PILL_RADIUS_DP: f32 = 12.0;
const ICON_SIZE_DP: f32 = 16.0;
const ICON_GAP_DP: f32 = 8.0;
const FONT_SIZE_DP: f32 = 13.0;
const BORDER_W_DP: f32 = 0.75;
const SHADOW_BLUR_DP: f32 = 14.0;
const SHADOW_OFFSET_Y_DP: f32 = 4.0;
const CANVAS_PAD_DP: (f32, f32, f32) = (18.0, 18.0, 22.0); // side, top, bottom
const ENTER_SLIDE_DP: f32 = 10.0;
const EXIT_SLIDE_DP: f32 = 6.0;

/// 原生 Toast 句柄（跨线程只读，供抓屏线程同步设 `WDA_EXCLUDEFROMCAPTURE` 或投递隐藏消息）。
static TOAST_HWND: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ToastKind { Success, Error, Info, Warn }

impl ToastKind {
    fn parse(kind: &str) -> Self {
        match kind {
            "error" => Self::Error,
            "info" => Self::Info,
            "warn" | "warning" => Self::Warn,
            _ => Self::Success,
        }
    }

    fn icon_rgb(self, dark: bool) -> (u8, u8, u8) {
        match (self, dark) {
            (Self::Success, true) => (0x30, 0xD1, 0x58),
            (Self::Success, false) => (0x28, 0xA7, 0x45),
            (Self::Error, true) => (0xFF, 0x45, 0x3A),
            (Self::Error, false) => (0xDC, 0x35, 0x45),
            (Self::Info, true) => (0x0A, 0x84, 0xFF),
            (Self::Info, false) => (0x00, 0x7A, 0xFF),
            (Self::Warn, _) => (0xFF, 0x9F, 0x0A),
        }
    }
}

struct MeasuredText { layout: IDWriteTextLayout, pill_w: f32, pill_h: f32, text_h: f32 }

struct ToastItem {
    kind: ToastKind,
    message: String,
    created: Instant,
    enter_end: Instant,
    exit_at: Instant,
    remove_at: Instant,
    enter_ms: u64,
    exit_ms: u64,
    measured: MeasuredText,
}

struct ToastManager {
    surface: LayeredSurface,
    items: Vec<ToastItem>,
    dark: bool,
    scale: f32,
    work_area: PhysicalRect,
}

struct DrawCtx<'a> {
    rt: &'a ID2D1DCRenderTarget,
    brush: &'a ID2D1SolidColorBrush,
    stroke: &'a ID2D1StrokeStyle,
    dark: bool,
    scale: f32,
}

thread_local! {
    static MANAGER: RefCell<Option<ToastManager>> = const { RefCell::new(None) };
    static DW_FACTORY: RefCell<Option<IDWriteFactory>> = const { RefCell::new(None) };
}

/// 提示停留时长（毫秒）：错误按字符长度 3–6 秒，其余 1.5 秒。
pub(crate) fn toast_ttl_ms(kind: &str, message: &str) -> u64 {
    if kind == "error" {
        1500u64.saturating_add((message.chars().count() as u64).saturating_mul(80)).clamp(3000, 6000)
    } else {
        1500
    }
}

/// 在 UI 线程弹出或追加一条原生轻提示；成功返回 `true`，失败返回 `false` 供上层回退 WebView2。
pub fn show(kind: &str, message: &str, dark: bool, reduced_motion: bool, capturable: bool, monitor: &MonitorInfo) -> bool {
    let scale = monitor.scale_factor.max(0.5) as f32;
    let Ok(dw) = ensure_dw_factory() else { return false };
    let Ok(measured) = measure_pill(&dw, message, scale) else { return false };

    let now = Instant::now();
    let (enter_ms, exit_ms) = if reduced_motion { (0, 0) } else { (ENTER_MS, EXIT_MS) };
    let exit_at = now + Duration::from_millis(toast_ttl_ms(kind, message));
    let item = ToastItem {
        kind: ToastKind::parse(kind), message: message.to_string(), created: now,
        enter_end: now + Duration::from_millis(enter_ms), exit_at,
        remove_at: exit_at + Duration::from_millis(exit_ms), enter_ms, exit_ms, measured,
    };

    MANAGER.with(|cell| {
        let Ok(mut slot) = cell.try_borrow_mut() else { return false };
        if slot.is_none() {
            let Ok(surface) = LayeredSurface::new_with_proc("DATO OCR Toast", false, Some(toast_wnd_proc), Some(on_timer)) else { return false };
            TOAST_HWND.store(surface.hwnd_u64(), Ordering::Release);
            *slot = Some(ToastManager { surface, items: Vec::with_capacity(MAX_PILLS), dark, scale, work_area: monitor.work_area });
        }
        let Some(mgr) = slot.as_mut() else { return false };
        mgr.dark = dark;
        mgr.work_area = monitor.work_area;
        mgr.surface.set_capturable(capturable);
        mgr.items.retain(|i| now < i.exit_at);
        if (mgr.scale - scale).abs() > 0.001 {
            mgr.scale = scale;
            for existing in &mut mgr.items {
                if let Ok(re) = measure_pill(&dw, &existing.message, scale) { existing.measured = re; }
            }
        }
        if mgr.items.len() >= MAX_PILLS {
            let drop_n = mgr.items.len() - (MAX_PILLS - 1);
            mgr.items.drain(0..drop_n);
        }
        mgr.items.push(item);
        render_and_schedule(mgr, now)
    })
}

/// 立即清空并隐藏原生轻提示（支持任意线程调用）。
pub fn hide() {
    let handled = MANAGER.with(|cell| {
        let Ok(mut slot) = cell.try_borrow_mut() else { return false };
        let Some(mgr) = slot.as_mut() else { return false };
        hide_manager(mgr);
        true
    });
    if !handled {
        let raw = TOAST_HWND.load(Ordering::Acquire);
        if raw != 0 {
            // SAFETY: 向本进程原生 Toast 窗口异步投递自定义隐藏消息，线程安全。
            let _ = unsafe { PostMessageW(Some(util::hwnd(raw)), WM_HIDE_TOAST, WPARAM(0), LPARAM(0)) };
        }
    }
}

/// 抓屏前同步排除原生轻提示（线程安全：可直接在抓屏工作线程调用）。
pub fn conceal_from_capture() {
    let raw = TOAST_HWND.load(Ordering::Acquire);
    if raw != 0 {
        // SAFETY: 句柄归本进程所有；Win10 2004 以下不支持时静默忽略。
        let _ = unsafe { SetWindowDisplayAffinity(util::hwnd(raw), WDA_EXCLUDEFROMCAPTURE) };
    }
}

fn hide_manager(mgr: &mut ToastManager) {
    mgr.items.clear();
    mgr.surface.kill_timer(TIMER_ID);
    mgr.surface.set_capturable(false);
    mgr.surface.hide();
}

unsafe extern "system" fn toast_wnd_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if msg == WM_HIDE_TOAST {
        MANAGER.with(|c| { if let Ok(mut s) = c.try_borrow_mut() { if let Some(m) = s.as_mut() { hide_manager(m); } } });
        return LRESULT(0);
    }
    // SAFETY: 其他消息按默认窗口过程处理。
    unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
}

fn on_timer(_hwnd: HWND, id: usize) {
    if id != TIMER_ID { return; }
    MANAGER.with(|cell| {
        let Ok(mut slot) = cell.try_borrow_mut() else { return };
        let Some(mgr) = slot.as_mut() else { return };
        let now = Instant::now();
        mgr.items.retain(|i| now < i.remove_at);
        if mgr.items.is_empty() { hide_manager(mgr); } else { let _ = render_and_schedule(mgr, now); }
    });
}

fn ensure_dw_factory() -> windows::core::Result<IDWriteFactory> {
    DW_FACTORY.with(|cell| {
        let mut slot = cell.borrow_mut();
        if let Some(dw) = slot.as_ref() {
            return Ok(dw.clone());
        }
        // SAFETY: 共享 DirectWrite 工厂在当前 UI 线程惰性初始化并复用。
        let dw: IDWriteFactory = unsafe { DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED)? };
        *slot = Some(dw.clone());
        Ok(dw)
    })
}

fn measure_pill(dw: &IDWriteFactory, message: &str, scale: f32) -> windows::core::Result<MeasuredText> {
    let (pad_t, pad_r, pad_b, pad_l) = (PAD_DP.0 * scale, PAD_DP.1 * scale, PAD_DP.2 * scale, PAD_DP.3 * scale);
    let (icon_sz, icon_gap) = (ICON_SIZE_DP * scale, ICON_GAP_DP * scale);
    let (min_w, max_w, min_h) = (PILL_MIN_W_DP * scale, PILL_MAX_W_DP * scale, PILL_MIN_H_DP * scale);
    let max_text_w = (max_w - pad_l - icon_sz - icon_gap - pad_r).max(40.0 * scale);

    let fmt = create_text_format(dw, "Segoe UI", FONT_SIZE_DP * scale, false)?;
    // SAFETY: DirectWrite 文本格式、省略号裁剪对象与布局均在有效工厂上创建。
    let (layout, metrics) = unsafe {
        fmt.SetWordWrapping(DWRITE_WORD_WRAPPING_EMERGENCY_BREAK)?;
        let ellipsis = dw.CreateEllipsisTrimmingSign(&fmt)?;
        let trim = DWRITE_TRIMMING { granularity: DWRITE_TRIMMING_GRANULARITY_CHARACTER, delimiter: 0, delimiterCount: 0 };
        fmt.SetTrimming(&trim, &ellipsis)?;

        let utf16: Vec<u16> = message.encode_utf16().collect();
        let mut layout = dw.CreateTextLayout(&utf16, &fmt, max_text_w, 10_000.0)?;
        let mut metrics = DWRITE_TEXT_METRICS::default();
        layout.GetMetrics(&mut metrics)?;

        // 超过 2 行时按第 2 行末尾精准截断并附带省略号，保证严格 ≤ 2 行
        if metrics.lineCount > 2 {
            let mut lines = vec![DWRITE_LINE_METRICS::default(); metrics.lineCount as usize];
            let mut actual = 0u32;
            if layout.GetLineMetrics(Some(&mut lines), &mut actual).is_ok() && actual >= 2 {
                let raw_end = (lines[0].length + lines[1].length) as usize;
                let trailing = (lines[1].newlineLength + lines[1].trailingWhitespaceLength) as usize;
                let mut cut = avoid_split_surrogate(&utf16, raw_end.saturating_sub(trailing).min(utf16.len()));
                let mut buf = Vec::with_capacity(cut + 1);
                for _ in 0..8 {
                    buf.clear();
                    buf.extend_from_slice(&utf16[..cut]);
                    buf.push(0x2026); // '…'
                    let next = dw.CreateTextLayout(&buf, &fmt, max_text_w, 10_000.0)?;
                    let mut next_m = DWRITE_TEXT_METRICS::default();
                    next.GetMetrics(&mut next_m)?;
                    (layout, metrics) = (next, next_m);
                    if metrics.lineCount <= 2 || cut == 0 { break; }
                    cut = avoid_split_surrogate(&utf16, cut.saturating_sub(1));
                }
            }
        }

        let text_w = metrics.width.min(max_text_w).max(1.0);
        let text_h = metrics.height.max(1.0);
        layout.SetMaxWidth((text_w + 2.0).ceil().min(max_text_w))?;
        layout.SetMaxHeight((text_h + 2.0).ceil())?;
        (layout, metrics)
    };

    let text_w = metrics.width.min(max_text_w).max(1.0);
    let text_h = metrics.height.max(1.0);
    let pill_w = (pad_l + icon_sz + icon_gap + text_w.ceil() + pad_r).clamp(min_w, max_w);
    let pill_h = (pad_t + text_h.ceil().max(icon_sz) + pad_b).max(min_h);
    Ok(MeasuredText { layout, pill_w, pill_h, text_h })
}

fn avoid_split_surrogate(utf16: &[u16], cut: usize) -> usize {
    if cut > 0 && cut <= utf16.len() && (0xD800..=0xDBFF).contains(&utf16[cut - 1]) { cut - 1 } else { cut }
}

fn item_anim(item: &ToastItem, now: Instant, scale: f32) -> (f32, f32, bool) {
    if now < item.enter_end && item.enter_ms > 0 {
        let t = (now.saturating_duration_since(item.created).as_secs_f32() * 1000.0 / item.enter_ms as f32).clamp(0.0, 1.0);
        let ease = 1.0 - (1.0 - t).powi(3);
        return (ease, (1.0 - ease) * ENTER_SLIDE_DP * scale, true);
    }
    if now >= item.exit_at && item.exit_ms > 0 {
        let t = (now.saturating_duration_since(item.exit_at).as_secs_f32() * 1000.0 / item.exit_ms as f32).clamp(0.0, 1.0);
        let ease = t * t;
        return ((1.0 - ease).max(0.0), ease * EXIT_SLIDE_DP * scale, true);
    }
    (1.0, 0.0, false)
}

fn compute_window_rect(wa: PhysicalRect, content_w: f32, content_h: f32, scale: f32) -> (i32, i32, u32, u32, f32, f32) {
    let (pad_side, pad_top, pad_bottom) = (
        (CANVAS_PAD_DP.0 * scale).ceil(),
        (CANVAS_PAD_DP.1 * scale).ceil(),
        (CANVAS_PAD_DP.2 * scale).ceil(),
    );
    let surf_w = (content_w.ceil() + pad_side * 2.0).max(1.0) as u32;
    let surf_h = (content_h.ceil() + pad_top + pad_bottom).max(1.0) as u32;
    let inset = (ANCHOR_INSET_DP * scale).round() as i32;
    let win_x = wa.right() - inset - (surf_w as i32 - pad_side as i32);
    let win_y = wa.bottom() - inset - (surf_h as i32 - pad_bottom as i32);
    (win_x, win_y, surf_w, surf_h, pad_side, pad_top)
}

fn render_and_schedule(mgr: &mut ToastManager, now: Instant) -> bool {
    let s = mgr.scale;
    let gap = STACK_GAP_DP * s;
    let content_w = mgr.items.iter().map(|i| i.measured.pill_w).fold(0.0f32, f32::max);
    let content_h = mgr.items.iter().map(|i| i.measured.pill_h).sum::<f32>()
        + gap * (mgr.items.len().saturating_sub(1) as f32);
    let (win_x, win_y, surf_w, surf_h, pad_side, pad_top) = compute_window_rect(mgr.work_area, content_w, content_h, s);
    if mgr.surface.resize_dib(surf_w, surf_h).is_err() { return false; }

    let dark = mgr.dark;
    let content_right = surf_w as f32 - pad_side;
    let animating = mgr.items.iter().any(|item| item_anim(item, now, s).2);

    let draw_ok = with_d2d(&mgr.surface, |rt, _dw| {
        let init = d2d_color(0, 0, 0, 0.0);
        // SAFETY: 在 BeginDraw 内创建复用画刷与圆角描边样式。
        let brush = unsafe { rt.CreateSolidColorBrush(&init, None)? };
        let props = D2D1_STROKE_STYLE_PROPERTIES {
            startCap: D2D1_CAP_STYLE_ROUND, endCap: D2D1_CAP_STYLE_ROUND, dashCap: D2D1_CAP_STYLE_ROUND,
            lineJoin: D2D1_LINE_JOIN_ROUND, miterLimit: 10.0, dashStyle: D2D1_DASH_STYLE_SOLID, dashOffset: 0.0,
        };
        let stroke = unsafe { rt.GetFactory()?.CreateStrokeStyle(&props, None)? };
        let ctx = DrawCtx { rt, brush: &brush, stroke: &stroke, dark, scale: s };

        let mut cursor_y = pad_top;
        for item in &mgr.items {
            let (alpha, dy, _) = item_anim(item, now, s);
            if alpha > 0.005 {
                draw_pill(&ctx, item, content_right - item.measured.pill_w, cursor_y + dy, alpha)?;
            }
            cursor_y += item.measured.pill_h + gap;
        }
        Ok(())
    });
    if draw_ok.is_err() || mgr.surface.present(win_x, win_y, 255).is_err() { return false; }
    if !mgr.surface.is_visible() { mgr.surface.show_no_activate(); }

    // 仅在入场/退场动画期跑 16ms 帧定时；稳定停留期切单次定时唤醒（0 轮询）
    let next_ms = if animating {
        FRAME_MS
    } else {
        mgr.items.iter().map(|i| i.exit_at).min()
            .map(|t| t.saturating_duration_since(now).as_millis().clamp(16, 60_000) as u32)
            .unwrap_or(FRAME_MS)
    };
    mgr.surface.set_timer(TIMER_ID, next_ms);
    true
}

fn draw_pill(ctx: &DrawCtx<'_>, item: &ToastItem, left: f32, top: f32, alpha: f32) -> windows::core::Result<()> {
    let s = ctx.scale;
    let rect = D2D_RECT_F { left, top, right: left + item.measured.pill_w, bottom: top + item.measured.pill_h };
    let radius = PILL_RADIUS_DP * s;
    let shadow_a = if ctx.dark { 0.36 * alpha } else { 0.16 * alpha };
    draw_soft_shadow_rrect(ctx.rt, rect, radius, SHADOW_OFFSET_Y_DP * s, SHADOW_BLUR_DP * s, shadow_a)?;

    let fill = if ctx.dark { d2d_color(38, 38, 42, 0.90 * alpha) } else { d2d_color(252, 252, 254, 0.92 * alpha) };
    let border = if ctx.dark { d2d_color(255, 255, 255, 0.14 * alpha) } else { d2d_color(0, 0, 0, 0.10 * alpha) };
    let bw = (BORDER_W_DP * s).max(0.75);
    let half = bw * 0.5;
    let rr = D2D1_ROUNDED_RECT { rect, radiusX: radius, radiusY: radius };
    let border_rr = D2D1_ROUNDED_RECT {
        rect: D2D_RECT_F { left: rect.left + half, top: rect.top + half, right: rect.right - half, bottom: rect.bottom - half },
        radiusX: (radius - half).max(0.0), radiusY: (radius - half).max(0.0),
    };
    // SAFETY: brush 由当前 rt 创建，几何结构体在栈上有效。
    unsafe {
        ctx.brush.SetColor(&fill);
        ctx.rt.FillRoundedRectangle(&rr, ctx.brush);
        ctx.brush.SetColor(&border);
        ctx.rt.DrawRoundedRectangle(&border_rr, ctx.brush, bw, None::<&ID2D1StrokeStyle>);
    }

    let icon_sz = ICON_SIZE_DP * s;
    let ix = left + PAD_DP.3 * s;
    let iy = top + (item.measured.pill_h - icon_sz) * 0.5;
    draw_status_icon(ctx, item.kind, ix, iy, icon_sz, alpha);

    let text_color = if ctx.dark { d2d_color(245, 245, 247, 0.96 * alpha) } else { d2d_color(29, 29, 31, 0.92 * alpha) };
    let (tx, ty) = (ix + icon_sz + ICON_GAP_DP * s, top + (item.measured.pill_h - item.measured.text_h) * 0.5);
    // SAFETY: layout 与 brush 均有效。
    unsafe {
        ctx.brush.SetColor(&text_color);
        ctx.rt.DrawTextLayout(Vector2 { X: tx, Y: ty }, &item.measured.layout, ctx.brush, D2D1_DRAW_TEXT_OPTIONS_CLIP);
    }
    Ok(())
}

fn draw_status_icon(ctx: &DrawCtx<'_>, kind: ToastKind, ix: f32, iy: f32, icon_sz: f32, alpha: f32) {
    let (r, g, b) = kind.icon_rgb(ctx.dark);
    let color = d2d_color(r, g, b, alpha);
    let u = icon_sz / 24.0;
    let sw = (1.5 * ctx.scale).max(1.25);
    let pt = |x: f32, y: f32| Vector2 { X: ix + x * u, Y: iy + y * u };
    let ring = D2D1_ELLIPSE { point: pt(12.0, 12.0), radiusX: 9.5 * u, radiusY: 9.5 * u };
    // SAFETY: brush 与 stroke 均由当前 rt 关联工厂创建。
    unsafe {
        ctx.brush.SetColor(&color);
        ctx.rt.DrawEllipse(&ring, ctx.brush, sw, ctx.stroke);
        match kind {
            ToastKind::Success => {
                ctx.rt.DrawLine(pt(8.5, 12.2), pt(11.0, 14.7), ctx.brush, sw, ctx.stroke);
                ctx.rt.DrawLine(pt(11.0, 14.7), pt(15.8, 9.6), ctx.brush, sw, ctx.stroke);
            }
            ToastKind::Error => {
                ctx.rt.DrawLine(pt(15.0, 9.0), pt(9.0, 15.0), ctx.brush, sw, ctx.stroke);
                ctx.rt.DrawLine(pt(9.0, 9.0), pt(15.0, 15.0), ctx.brush, sw, ctx.stroke);
            }
            ToastKind::Info => {
                ctx.rt.DrawLine(pt(12.0, 16.0), pt(12.0, 11.8), ctx.brush, sw, ctx.stroke);
                let dot = D2D1_ELLIPSE { point: pt(12.0, 8.2), radiusX: 0.95 * u, radiusY: 0.95 * u };
                ctx.rt.FillEllipse(&dot, ctx.brush);
            }
            ToastKind::Warn => {
                ctx.rt.DrawLine(pt(12.0, 8.0), pt(12.0, 13.0), ctx.brush, sw, ctx.stroke);
                let dot = D2D1_ELLIPSE { point: pt(12.0, 16.2), radiusX: 0.95 * u, radiusY: 0.95 * u };
                ctx.rt.FillEllipse(&dot, ctx.brush);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ttl_matches_spec() {
        assert_eq!(toast_ttl_ms("success", "已复制"), 1500);
        assert_eq!(toast_ttl_ms("info", "很长的一段普通信息提示内容测试"), 1500);
        assert_eq!(toast_ttl_ms("warn", "注意"), 1500);
        assert_eq!(toast_ttl_ms("error", "失败"), 3000);
        assert_eq!(toast_ttl_ms("error", &"错".repeat(30)), 1500 + 30 * 80);
        assert_eq!(toast_ttl_ms("error", &"错".repeat(200)), 6000);
    }

    #[test]
    fn anchor_bottom_right_with_16dp_inset() {
        let wa = PhysicalRect::new(0, 0, 1920, 1040);
        let (x, y, w, h, pad_side, _pad_top) = compute_window_rect(wa, 240.0, 40.0, 1.0);
        assert_eq!(x + w as i32 - pad_side as i32, 1920 - 16);
        assert_eq!(y + h as i32 - CANVAS_PAD_DP.2.ceil() as i32, 1040 - 16);
    }

    #[test]
    fn surrogate_boundary_not_split() {
        let utf16: Vec<u16> = "A🎉B".encode_utf16().collect();
        assert_eq!(utf16.len(), 4);
        assert_eq!(avoid_split_surrogate(&utf16, 2), 1);
        assert_eq!(avoid_split_surrogate(&utf16, 3), 3);
    }
}
