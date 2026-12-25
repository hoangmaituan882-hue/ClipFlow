//! 原生 Direct2D 专注浮窗小组件几何、磁吸与绘制实现（Windows 专属）。
//!
//! 从 `native_focus_widget.rs` 拆分胶囊布局、多屏锚定与 16dp 磁吸、圆角命中测试，
//! 以及 Direct2D / DirectWrite 渲染（进度环、标题截断、等宽计时与固定宽悬停操作胶囊）。

use std::borrow::Cow;
use std::f32::consts::{FRAC_PI_2, PI, TAU};
use std::sync::OnceLock;

use windows::Win32::Graphics::Direct2D::Common::{
    D2D1_COLOR_F, D2D1_FIGURE_BEGIN_FILLED, D2D1_FIGURE_BEGIN_HOLLOW, D2D1_FIGURE_END_CLOSED,
    D2D1_FIGURE_END_OPEN, D2D_RECT_F, D2D_SIZE_F,
};
use windows::Win32::Graphics::Direct2D::{
    ID2D1Brush, ID2D1DCRenderTarget, ID2D1StrokeStyle, D2D1_ARC_SEGMENT, D2D1_ARC_SIZE_LARGE,
    D2D1_ARC_SIZE_SMALL, D2D1_CAP_STYLE_ROUND, D2D1_DASH_STYLE_DASH, D2D1_DASH_STYLE_SOLID,
    D2D1_DRAW_TEXT_OPTIONS_CLIP, D2D1_ELLIPSE, D2D1_LINE_JOIN_ROUND, D2D1_ROUNDED_RECT,
    D2D1_STROKE_STYLE_PROPERTIES, D2D1_SWEEP_DIRECTION_CLOCKWISE,
};
use windows::Win32::Graphics::DirectWrite::{
    IDWriteFactory, DWRITE_FONT_FEATURE, DWRITE_FONT_FEATURE_TAG_TABULAR_FIGURES,
    DWRITE_FONT_WEIGHT_SEMI_BOLD, DWRITE_PARAGRAPH_ALIGNMENT_CENTER, DWRITE_TEXT_ALIGNMENT,
    DWRITE_TEXT_ALIGNMENT_LEADING, DWRITE_TEXT_ALIGNMENT_TRAILING, DWRITE_TEXT_RANGE,
    DWRITE_TRIMMING, DWRITE_TRIMMING_GRANULARITY_CHARACTER, DWRITE_WORD_WRAPPING_NO_WRAP,
};
use windows_numerics::Vector2;

use super::native_focus_widget::epoch_now_ms;
use super::native_hud::{create_text_format_weight, d2d_color, draw_soft_shadow_rrect};
use crate::platform::{MonitorInfo, NativeFocusWidgetSpec, PhysicalRect};

const PILL_W_DP: f32 = 212.0;
const PILL_H_DP: f32 = 38.0;
const PAD_DP: f32 = 14.0;
const EDGE_MARGIN_DP: f32 = 12.0;
const SNAP_DIST_DP: f32 = 16.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum HoverBtn {
    PausePlay,
    Finish,
}

#[derive(Clone, Copy, Debug)]
pub(super) struct WidgetLayout {
    pub(super) scale: f32,
    pub(super) pad_px: i32,
    pub(super) pill_x: i32,
    pub(super) pill_y: i32,
    pub(super) pill_w: i32,
    pub(super) pill_h: i32,
    pub(super) win_x: i32,
    pub(super) win_y: i32,
    pub(super) win_w: u32,
    pub(super) win_h: u32,
    pub(super) pill_rect: D2D_RECT_F,
}

// ───────────────────────── 几何、多屏锚定与磁吸 ─────────────────────────

fn work_bounds(wa: PhysicalRect, pill_w: i32, pill_h: i32, s: f32) -> (i32, i32, i32, i32) {
    let m = (EDGE_MARGIN_DP * s).round() as i32;
    let mx = m.min(((wa.width as i32 - pill_w) / 2).max(0));
    let my = m.min(((wa.height as i32 - pill_h) / 2).max(0));
    let (min_x, min_y) = (wa.x + mx, wa.y + my);
    (min_x, (wa.right() - pill_w - mx).max(min_x), min_y, (wa.bottom() - pill_h - my).max(min_y))
}

fn build_layout(scale: f32, pad_px: i32, pill_x: i32, pill_y: i32, pill_w: i32, pill_h: i32) -> WidgetLayout {
    WidgetLayout {
        scale, pad_px, pill_x, pill_y, pill_w, pill_h,
        win_x: pill_x - pad_px, win_y: pill_y - pad_px,
        win_w: (pill_w + pad_px * 2) as u32, win_h: (pill_h + pad_px * 2) as u32,
        pill_rect: D2D_RECT_F {
            left: pad_px as f32, top: pad_px as f32,
            right: (pad_px + pill_w) as f32, bottom: (pad_px + pill_h) as f32,
        },
    }
}

fn metrics_for(mon: &MonitorInfo) -> (f32, i32, i32, i32, (i32, i32, i32, i32)) {
    let s = (mon.scale_factor as f32).max(0.5);
    let pad_px = (PAD_DP * s).round() as i32;
    let pill_w = (PILL_W_DP * s).round().max(1.0) as i32;
    let pill_h = (PILL_H_DP * s).round().max(1.0) as i32;
    (s, pad_px, pill_w, pill_h, work_bounds(mon.work_area, pill_w, pill_h, s))
}

pub(super) fn layout_on_monitor(mon: &MonitorInfo, ax: Option<f64>, ay: Option<f64>) -> Option<WidgetLayout> {
    if mon.work_area.width == 0 || mon.work_area.height == 0 { return None; }
    let (s, pad_px, pill_w, pill_h, (min_x, max_x, min_y, max_y)) = metrics_for(mon);
    let px = min_x + (f64::from(max_x - min_x) * ax.unwrap_or(1.0).clamp(0.0, 1.0)).round() as i32;
    let py = min_y + (f64::from(max_y - min_y) * ay.unwrap_or(0.0).clamp(0.0, 1.0)).round() as i32;
    Some(build_layout(s, pad_px, px, py, pill_w, pill_h))
}

pub(super) fn snap_to_monitor(mon: &MonitorInfo, raw_x: i32, raw_y: i32) -> (WidgetLayout, f64, f64) {
    let (s, pad_px, pill_w, pill_h, (min_x, max_x, min_y, max_y)) = metrics_for(mon);
    let snap_px = (SNAP_DIST_DP * s).round() as i32;
    let (mut px, mut py) = (raw_x.clamp(min_x, max_x), raw_y.clamp(min_y, max_y));
    if px - min_x <= snap_px { px = min_x; } else if max_x - px <= snap_px { px = max_x; }
    if py - min_y <= snap_px { py = min_y; } else if max_y - py <= snap_px { py = max_y; }
    let nx = if max_x > min_x { f64::from(px - min_x) / f64::from(max_x - min_x) } else { 0.0 };
    let ny = if max_y > min_y { f64::from(py - min_y) / f64::from(max_y - min_y) } else { 0.0 };
    (build_layout(s, pad_px, px, py, pill_w, pill_h), nx.clamp(0.0, 1.0), ny.clamp(0.0, 1.0))
}

pub(super) fn find_monitor_by_name<'a>(monitors: &'a [MonitorInfo], name: Option<&str>) -> Option<&'a MonitorInfo> {
    name.and_then(|n| monitors.iter().find(|m| m.name == n))
        .or_else(|| monitors.iter().find(|m| m.is_primary))
        .or_else(|| monitors.first())
}

pub(super) fn find_monitor_for_point<'a>(monitors: &'a [MonitorInfo], cx: i32, cy: i32) -> Option<&'a MonitorInfo> {
    monitors.iter().find(|m| m.bounds.contains_point(cx, cy)).or_else(|| {
        monitors.iter().min_by_key(|m| {
            let dx = if cx < m.bounds.x { m.bounds.x - cx } else if cx >= m.bounds.right() { cx - m.bounds.right() } else { 0 };
            let dy = if cy < m.bounds.y { m.bounds.y - cy } else if cy >= m.bounds.bottom() { cy - m.bounds.bottom() } else { 0 };
            i64::from(dx) * i64::from(dx) + i64::from(dy) * i64::from(dy)
        })
    })
}

pub(super) fn point_in_capsule(sx: i32, sy: i32, (px, py, pw, ph): (i32, i32, i32, i32)) -> bool {
    if pw <= 0 || ph <= 0 || sx < px || sx >= px + pw || sy < py || sy >= py + ph { return false; }
    let (lx, ly, r, w) = ((sx - px) as f32 + 0.5, (sy - py) as f32 + 0.5, ph as f32 * 0.5, pw as f32);
    let dx = if lx < r { r - lx } else if lx > w - r { lx - (w - r) } else { return true; };
    let dy = ly - r;
    dx * dx + dy * dy <= r * r
}

pub(super) fn action_button_centers(layout: &WidgetLayout) -> ((f32, f32), (f32, f32), f32) {
    let (s, pr) = (layout.scale, layout.pill_rect);
    let cy = (pr.top + pr.bottom) * 0.5;
    ((pr.right - 48.0 * s, cy), (pr.right - 20.0 * s, cy), 12.0 * s)
}

pub(super) fn hit_hover_btn(layout: &WidgetLayout, lx: f32, ly: f32) -> Option<HoverBtn> {
    let ((px, py), (fx, fy), r) = action_button_centers(layout);
    let r2 = (r + 1.5 * layout.scale).powi(2);
    if (lx - px).powi(2) + (ly - py).powi(2) <= r2 { Some(HoverBtn::PausePlay) }
    else if (lx - fx).powi(2) + (ly - fy).powi(2) <= r2 { Some(HoverBtn::Finish) }
    else { None }
}

// ───────────────────────── Direct2D / DirectWrite 渲染 ─────────────────────────

#[inline]
fn v2(x: f32, y: f32) -> Vector2 { Vector2 { X: x, Y: y } }

fn fill_rrect(rt: &ID2D1DCRenderTarget, rect: D2D_RECT_F, r: f32, c: D2D1_COLOR_F) -> windows::core::Result<()> {
    // SAFETY: rt 处于 BeginDraw。
    unsafe { let b = rt.CreateSolidColorBrush(&c, None)?; rt.FillRoundedRectangle(&D2D1_ROUNDED_RECT { rect, radiusX: r, radiusY: r }, &b); }
    Ok(())
}

fn stroke_rrect(rt: &ID2D1DCRenderTarget, rect: D2D_RECT_F, r: f32, w: f32, c: D2D1_COLOR_F) -> windows::core::Result<()> {
    // SAFETY: rt 处于 BeginDraw。
    unsafe { let b = rt.CreateSolidColorBrush(&c, None)?; rt.DrawRoundedRectangle(&D2D1_ROUNDED_RECT { rect, radiusX: r, radiusY: r }, &b, w, None::<&ID2D1StrokeStyle>); }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn draw_text(
    rt: &ID2D1DCRenderTarget, dw: &IDWriteFactory, text: &str, rect: D2D_RECT_F,
    size_px: f32, align: DWRITE_TEXT_ALIGNMENT, color: D2D1_COLOR_F, tabular: bool,
) -> windows::core::Result<()> {
    let fmt = create_text_format_weight(dw, "Segoe UI", size_px, DWRITE_FONT_WEIGHT_SEMI_BOLD)?;
    let utf16: Vec<u16> = text.encode_utf16().collect();
    // SAFETY: dw 与 rt 均在当前 UI 线程绘制周期内有效。
    unsafe {
        fmt.SetWordWrapping(DWRITE_WORD_WRAPPING_NO_WRAP)?;
        fmt.SetTextAlignment(align)?;
        fmt.SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_CENTER)?;
        let ellipsis = dw.CreateEllipsisTrimmingSign(&fmt)?;
        fmt.SetTrimming(&DWRITE_TRIMMING { granularity: DWRITE_TRIMMING_GRANULARITY_CHARACTER, delimiter: 0, delimiterCount: 0 }, &ellipsis)?;
        let layout = dw.CreateTextLayout(&utf16, &fmt, (rect.right - rect.left).max(1.0), (rect.bottom - rect.top).max(1.0))?;
        if tabular && !utf16.is_empty() {
            let typo = dw.CreateTypography()?;
            typo.AddFontFeature(DWRITE_FONT_FEATURE { nameTag: DWRITE_FONT_FEATURE_TAG_TABULAR_FIGURES, parameter: 1 })?;
            let _ = layout.SetTypography(&typo, DWRITE_TEXT_RANGE { startPosition: 0, length: utf16.len() as u32 });
        }
        let b = rt.CreateSolidColorBrush(&color, None)?;
        rt.DrawTextLayout(v2(rect.left, rect.top), &layout, &b, D2D1_DRAW_TEXT_OPTIONS_CLIP);
    }
    Ok(())
}

fn stroke_style(rt: &ID2D1DCRenderTarget, dashed: bool) -> windows::core::Result<ID2D1StrokeStyle> {
    let props = D2D1_STROKE_STYLE_PROPERTIES {
        startCap: D2D1_CAP_STYLE_ROUND, endCap: D2D1_CAP_STYLE_ROUND, dashCap: D2D1_CAP_STYLE_ROUND,
        lineJoin: D2D1_LINE_JOIN_ROUND, miterLimit: 10.0,
        dashStyle: if dashed { D2D1_DASH_STYLE_DASH } else { D2D1_DASH_STYLE_SOLID }, dashOffset: 0.0,
    };
    // SAFETY: rt 处于 BeginDraw。
    unsafe { rt.GetFactory()?.CreateStrokeStyle(&props, None) }
}

fn draw_ring(
    rt: &ID2D1DCRenderTarget, cx: f32, cy: f32, s: f32, spec: &NativeFocusWidgetSpec,
    progress: Option<f32>, elapsed_ms: i64, accent: (u8, u8, u8),
) -> windows::core::Result<()> {
    let (r, sw, (ar, ag, ab)) = (6.0 * s, 2.0 * s, accent);
    let ellipse = D2D1_ELLIPSE { point: v2(cx, cy), radiusX: r, radiusY: r };
    if spec.auto_paused {
        let dash = stroke_style(rt, true)?;
        // SAFETY: rt 处于 BeginDraw。
        unsafe {
            let b = rt.CreateSolidColorBrush(&d2d_color(ar, ag, ab, 0.88), None)?;
            rt.DrawEllipse(&ellipse, &b, sw, Some(&dash));
        }
        return Ok(());
    }
    let track = if spec.dark { d2d_color(255, 255, 255, 0.14) } else { d2d_color(0, 0, 0, 0.10) };
    let frac = match progress {
        Some(p) => p.clamp(0.02, 1.0),
        None if spec.running && !spec.paused => (((elapsed_ms.max(0) % 60_000) as f32) / 60_000.0).clamp(0.08, 1.0),
        None => 0.0,
    };
    let fg = d2d_color(ar, ag, ab, if spec.paused { 0.68 } else { 0.96 });
    let round = stroke_style(rt, false)?;
    // SAFETY: rt 处于 BeginDraw。
    unsafe {
        let tb = rt.CreateSolidColorBrush(&track, None)?;
        rt.DrawEllipse(&ellipse, &tb, sw, None::<&ID2D1StrokeStyle>);
        let fb = rt.CreateSolidColorBrush(&fg, None)?;
        if frac >= 0.995 {
            rt.DrawEllipse(&ellipse, &fb, sw, Some(&round));
        } else if frac > 0.005 {
            let ang = -FRAC_PI_2 + frac * TAU;
            let path = rt.GetFactory()?.CreatePathGeometry()?;
            let sink = path.Open()?;
            sink.BeginFigure(v2(cx, cy - r), D2D1_FIGURE_BEGIN_HOLLOW);
            sink.AddArc(&D2D1_ARC_SEGMENT {
                point: v2(cx + r * ang.cos(), cy + r * ang.sin()),
                size: D2D_SIZE_F { width: r, height: r }, rotationAngle: 0.0,
                sweepDirection: D2D1_SWEEP_DIRECTION_CLOCKWISE,
                arcSize: if frac > 0.5 { D2D1_ARC_SIZE_LARGE } else { D2D1_ARC_SIZE_SMALL },
            });
            sink.EndFigure(D2D1_FIGURE_END_OPEN);
            sink.Close()?;
            rt.DrawGeometry(&path, &fb, sw, Some(&round));
        }
        if progress.is_none() {
            rt.FillEllipse(&D2D1_ELLIPSE { point: v2(cx, cy), radiusX: 2.1 * s, radiusY: 2.1 * s }, &fb);
        }
    }
    Ok(())
}

fn draw_hover_actions(
    rt: &ID2D1DCRenderTarget, layout: &WidgetLayout, spec: &NativeFocusWidgetSpec, hover_btn: Option<HoverBtn>,
) -> windows::core::Result<()> {
    let (s, pr) = (layout.scale, layout.pill_rect);
    let tray = D2D_RECT_F { left: pr.right - 64.0 * s, top: pr.top + 4.0 * s, right: pr.right - 4.0 * s, bottom: pr.bottom - 4.0 * s };
    let tray_r = (tray.bottom - tray.top) * 0.5;
    fill_rrect(rt, tray, tray_r, if spec.dark { d2d_color(44, 44, 48, 0.96) } else { d2d_color(238, 238, 243, 0.97) })?;
    stroke_rrect(rt, tray, tray_r, 0.8 * s, if spec.dark { d2d_color(255, 255, 255, 0.14) } else { d2d_color(0, 0, 0, 0.08) })?;
    let ((px, py), (fx, fy), r) = action_button_centers(layout);
    let icon_fg = if spec.dark { d2d_color(245, 245, 247, 0.96) } else { d2d_color(28, 28, 30, 0.92) };
    let chip = |active: bool, green: bool| {
        if green && active { d2d_color(52, 199, 89, 0.26) }
        else if spec.dark { d2d_color(255, 255, 255, if active { 0.20 } else { 0.09 }) }
        else { d2d_color(0, 0, 0, if active { 0.13 } else { 0.06 }) }
    };
    let stroke = stroke_style(rt, false)?;
    // SAFETY: rt 处于 BeginDraw。
    unsafe {
        let pb = rt.CreateSolidColorBrush(&chip(hover_btn == Some(HoverBtn::PausePlay), false), None)?;
        rt.FillEllipse(&D2D1_ELLIPSE { point: v2(px, py), radiusX: r, radiusY: r }, &pb);
        let fb = rt.CreateSolidColorBrush(&chip(hover_btn == Some(HoverBtn::Finish), true), None)?;
        rt.FillEllipse(&D2D1_ELLIPSE { point: v2(fx, fy), radiusX: r, radiusY: r }, &fb);
        let ib = rt.CreateSolidColorBrush(&icon_fg, None)?;
        if spec.paused {
            let path = rt.GetFactory()?.CreatePathGeometry()?;
            let sink = path.Open()?;
            sink.BeginFigure(v2(px - 2.6 * s, py - 4.2 * s), D2D1_FIGURE_BEGIN_FILLED);
            sink.AddLine(v2(px + 4.4 * s, py));
            sink.AddLine(v2(px - 2.6 * s, py + 4.2 * s));
            sink.EndFigure(D2D1_FIGURE_END_CLOSED);
            sink.Close()?;
            rt.FillGeometry(&path, &ib, None::<&ID2D1Brush>);
        } else {
            for dx in [-2.5 * s, 2.5 * s] {
                let rr = D2D1_ROUNDED_RECT {
                    rect: D2D_RECT_F { left: px + dx - 1.1 * s, top: py - 4.0 * s, right: px + dx + 1.1 * s, bottom: py + 4.0 * s },
                    radiusX: 1.0 * s, radiusY: 1.0 * s,
                };
                rt.FillRoundedRectangle(&rr, &ib);
            }
        }
        let chk_c = if hover_btn == Some(HoverBtn::Finish) {
            if spec.dark { d2d_color(52, 199, 89, 1.0) } else { d2d_color(30, 150, 62, 1.0) }
        } else { icon_fg };
        let cb = rt.CreateSolidColorBrush(&chk_c, None)?;
        rt.DrawLine(v2(fx - 4.2 * s, fy + 0.2 * s), v2(fx - 1.2 * s, fy + 3.2 * s), &cb, 1.7 * s, Some(&stroke));
        rt.DrawLine(v2(fx - 1.2 * s, fy + 3.2 * s), v2(fx + 4.4 * s, fy - 3.0 * s), &cb, 1.7 * s, Some(&stroke));
    }
    Ok(())
}

pub(super) fn draw_widget(
    rt: &ID2D1DCRenderTarget, dw: &IDWriteFactory, spec: &NativeFocusWidgetSpec,
    layout: &WidgetLayout, show_actions: bool, hover_btn: Option<HoverBtn>, pulse: f32,
) -> windows::core::Result<()> {
    let (s, pr) = (layout.scale, layout.pill_rect);
    let r = (pr.bottom - pr.top) * 0.5;
    let now = epoch_now_ms();
    let (elapsed, (time_str, progress, overtime)) = (spec.elapsed_ms(now), spec.format_display(now));
    let accent = spec.accent_rgb(overtime);

    draw_soft_shadow_rrect(rt, pr, r, 3.0 * s, 10.0 * s, if spec.dark { 0.30 } else { 0.16 })?;
    draw_soft_shadow_rrect(rt, pr, r, 1.0 * s, 3.0 * s, if spec.dark { 0.16 } else { 0.09 })?;
    fill_rrect(rt, pr, r, if spec.dark { d2d_color(28, 28, 30, 0.90) } else { d2d_color(250, 250, 252, 0.93) })?;
    let inset = D2D_RECT_F { left: pr.left + 0.5, top: pr.top + 0.5, right: pr.right - 0.5, bottom: pr.bottom - 0.5 };
    let border_c = if spec.distracted || spec.auto_paused {
        d2d_color(255, 149, 0, if spec.dark { 0.58 } else { 0.68 })
    } else if overtime {
        d2d_color(52, 199, 89, if spec.dark { 0.55 } else { 0.62 })
    } else if spec.dark {
        d2d_color(255, 255, 255, 0.13)
    } else {
        d2d_color(0, 0, 0, 0.09)
    };
    stroke_rrect(rt, inset, (r - 0.5).max(0.0), 1.0, border_c)?;
    // SAFETY: rt 处于 BeginDraw，绘制胶囊顶部微弱镜面反光带。
    unsafe {
        let rim = rt.CreateSolidColorBrush(&d2d_color(255, 255, 255, if spec.dark { 0.22 } else { 0.72 }), None)?;
        rt.DrawLine(v2(pr.left + r, pr.top + 0.75 * s), v2(pr.right - r, pr.top + 0.75 * s), &rim, 0.8 * s, None::<&ID2D1StrokeStyle>);
    }
    if pulse > 0.01 {
        let pc = if spec.dark { d2d_color(120, 210, 255, 0.72 * pulse) } else { d2d_color(10, 132, 255, 0.68 * pulse) };
        stroke_rrect(rt, inset, (r - 0.5).max(0.0), 1.6 * s, pc)?;
    }

    let cy = (pr.top + pr.bottom) * 0.5;
    draw_ring(rt, pr.left + 20.0 * s, cy, s, spec, progress, elapsed, accent)?;

    let label = if spec.label.trim().is_empty() {
        crate::i18n::localize("专注")
    } else {
        Cow::Borrowed(spec.label.trim())
    };
    let label_c = if spec.dark { d2d_color(245, 245, 247, if spec.paused { 0.56 } else { 0.90 }) }
        else { d2d_color(28, 28, 30, if spec.paused { 0.52 } else { 0.90 }) };
    draw_text(rt, dw, &label, D2D_RECT_F { left: pr.left + 35.0 * s, top: pr.top, right: pr.right - 70.0 * s, bottom: pr.bottom }, 12.0 * s, DWRITE_TEXT_ALIGNMENT_LEADING, label_c, false)?;

    if show_actions {
        return draw_hover_actions(rt, layout, spec, hover_btn);
    }
    let time_c = if spec.distracted || spec.auto_paused {
        if spec.dark { d2d_color(255, 159, 10, 0.98) } else { d2d_color(210, 114, 0, 0.98) }
    } else if overtime {
        if spec.dark { d2d_color(52, 199, 89, 0.98) } else { d2d_color(30, 150, 62, 0.98) }
    } else if spec.paused {
        if spec.dark { d2d_color(245, 245, 247, 0.60) } else { d2d_color(60, 60, 67, 0.60) }
    } else if spec.dark {
        d2d_color(245, 245, 247, 0.96)
    } else {
        d2d_color(28, 28, 30, 0.95)
    };
    draw_text(rt, dw, &time_str, D2D_RECT_F { left: pr.right - 72.0 * s, top: pr.top, right: pr.right - 13.0 * s, bottom: pr.bottom }, 12.5 * s, DWRITE_TEXT_ALIGNMENT_TRAILING, time_c, true)
}

// ───────────────────────── 原生专注倒计时完成木铃提示音 ─────────────────────────

const CHIME_SAMPLE_RATE: u32 = 22_050;
static FOCUS_CHIME_WAV: OnceLock<Vec<u8>> = OnceLock::new();

/// 合成柔和双音木铃 WAV（22050Hz 16-bit mono PCM，~23 KB，~380ms 平滑指数衰减，峰值 ~0.22）。
fn build_focus_chime_wav() -> Vec<u8> {
    const DURATION_SECS: f32 = 0.52;
    const PEAK_AMP: f32 = 0.22;
    const NOTES: [(f32, f32, f32); 2] = [(0.0, 587.33, 0.92), (0.115, 880.0, 1.0)];
    let sample_count = (CHIME_SAMPLE_RATE as f32 * DURATION_SECS).round() as usize;
    let mut pcm = vec![0.0f32; sample_count];
    let mut peak = 0.0f32;
    for (i, slot) in pcm.iter_mut().enumerate() {
        let t = i as f32 / CHIME_SAMPLE_RATE as f32;
        let mut s = 0.0f32;
        for &(onset, freq, gain) in &NOTES {
            let dt = t - onset;
            if dt < 0.0 {
                continue;
            }
            let attack = 0.5 * (1.0 - (PI * (dt / 0.006).min(1.0)).cos());
            let f1 = (TAU * freq * dt).sin() * (-dt / 0.145).exp();
            let f2 = (TAU * freq * 2.0 * dt).sin() * (-dt / 0.040).exp() * 0.18;
            let f3 = (TAU * freq * 3.0 * dt).sin() * (-dt / 0.018).exp() * 0.05;
            s += gain * attack * (f1 + f2 + f3);
        }
        let tail = DURATION_SECS - t;
        if tail < 0.025 {
            s *= 0.5 * (1.0 - (PI * (tail / 0.025).clamp(0.0, 1.0)).cos());
        }
        peak = peak.max(s.abs());
        *slot = s;
    }
    let scale = if peak > 1e-6 { (PEAK_AMP * f32::from(i16::MAX)) / peak } else { 0.0 };
    let data_bytes = (sample_count * 2) as u32;
    let mut wav = Vec::with_capacity(44 + data_bytes as usize);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + data_bytes).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&CHIME_SAMPLE_RATE.to_le_bytes());
    wav.extend_from_slice(&(CHIME_SAMPLE_RATE * 2).to_le_bytes());
    wav.extend_from_slice(&2u16.to_le_bytes());
    wav.extend_from_slice(&16u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_bytes.to_le_bytes());
    for s in pcm {
        let v = (s * scale).round().clamp(f32::from(i16::MIN), f32::from(i16::MAX)) as i16;
        wav.extend_from_slice(&v.to_le_bytes());
    }
    wav
}

fn focus_chime_wav() -> &'static [u8] {
    FOCUS_CHIME_WAV.get_or_init(build_focus_chime_wav).as_slice()
}

#[cfg(not(test))]
pub fn play_focus_chime() {
    const SND_MEMORY_ASYNC_NODEFAULT: u32 = 0x0007;
    #[link(name = "winmm")]
    extern "system" {
        fn PlaySoundW(psz_sound: *const u16, hmod: isize, fdw_sound: u32) -> i32;
    }
    let wav = focus_chime_wav();
    // SAFETY: wav 位于进程期 'static OnceLock<Vec<u8>>，SND_MEMORY | SND_ASYNC 异步播放期间永不释放。
    unsafe {
        let _ = PlaySoundW(wav.as_ptr().cast::<u16>(), 0, SND_MEMORY_ASYNC_NODEFAULT);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::MonitorId;

    fn mon(x: i32, w: u32, h: u32, scale: f64, primary: bool) -> MonitorInfo {
        let r = PhysicalRect::new(x, 0, w, h);
        MonitorInfo { id: MonitorId(1), name: if primary { "M1".into() } else { "M2".into() }, bounds: r, work_area: r, scale_factor: scale, is_primary: primary }
    }

    #[test]
    fn layout_snap_and_hit_tests_work_across_negative_monitors() {
        let m = mon(-1920, 1920, 1040, 1.0, false);
        let l = layout_on_monitor(&m, None, None).expect("default top-right");
        assert_eq!((l.win_w, l.win_h), (240, 66));
        assert_eq!((l.pill_x, l.pill_y), (-1920 + 1920 - 212 - 12, 12));
        let (snapped, nx, ny) = snap_to_monitor(&m, -1910, 20);
        assert_eq!((snapped.pill_x, snapped.pill_y), (-1908, 12));
        assert_eq!((nx, ny), (0.0, 0.0));
        let rect = (l.pill_x, l.pill_y, l.pill_w, l.pill_h);
        assert!(point_in_capsule(l.pill_x + 100, l.pill_y + 19, rect));
        assert!(!point_in_capsule(l.pill_x - 5, l.pill_y + 19, rect));
        assert!(!point_in_capsule(l.pill_x, l.pill_y, rect));
        let ((px, py), (fx, fy), _) = action_button_centers(&l);
        assert_eq!(hit_hover_btn(&l, px, py), Some(HoverBtn::PausePlay));
        assert_eq!(hit_hover_btn(&l, fx, fy), Some(HoverBtn::Finish));
        assert_eq!(hit_hover_btn(&l, l.pill_rect.left + 20.0, py), None);
    }

    #[test]
    fn focus_chime_wav_is_valid_soft_pcm_bell() {
        let wav = focus_chime_wav();
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(&wav[8..12], b"WAVE");
        assert_eq!(&wav[36..40], b"data");
        let sr = u32::from_le_bytes([wav[24], wav[25], wav[26], wav[27]]);
        let data_len = u32::from_le_bytes([wav[40], wav[41], wav[42], wav[43]]) as usize;
        assert_eq!(sr, 22_050);
        assert_eq!(wav.len(), 44 + data_len);
        assert!((20_000..=26_000).contains(&wav.len()));
        let samples: Vec<i16> = wav[44..].chunks_exact(2).map(|c| i16::from_le_bytes([c[0], c[1]])).collect();
        assert_eq!(samples.first().copied(), Some(0));
        assert_eq!(samples.last().copied(), Some(0));
        let peak = samples.iter().map(|s| i32::from(*s).abs()).max().unwrap_or(0);
        assert!((6_800..=7_600).contains(&peak), "unexpected peak {peak}");
    }
}
