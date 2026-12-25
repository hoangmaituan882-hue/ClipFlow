//! 原生顶部灵动岛静息药丸 Direct2D / DirectWrite 绘制实现（Windows 专属）。
//!
//! 从 `native_island_pill.rs` 拆分外壳、伴随圆泡、音量条、专注计时槽位与循环缺口条渲染，
//! 保持窗口消息循环与绘制逻辑职责清晰且单文件精炼。

use windows::Win32::Graphics::Direct2D::Common::{
    D2D1_COLOR_F, D2D1_FIGURE_BEGIN_FILLED, D2D1_FIGURE_END_CLOSED, D2D_RECT_F, D2D_SIZE_F,
};
use windows::Win32::Graphics::Direct2D::{
    ID2D1Brush, ID2D1DCRenderTarget, ID2D1StrokeStyle, D2D1_ARC_SEGMENT, D2D1_ARC_SIZE_SMALL,
    D2D1_BITMAP_INTERPOLATION_MODE_LINEAR, D2D1_CAP_STYLE_ROUND, D2D1_DASH_STYLE_SOLID,
    D2D1_DRAW_TEXT_OPTIONS_CLIP, D2D1_ELLIPSE, D2D1_LINE_JOIN_ROUND,
    D2D1_QUADRATIC_BEZIER_SEGMENT, D2D1_ROUNDED_RECT, D2D1_STROKE_STYLE_PROPERTIES,
    D2D1_SWEEP_DIRECTION_CLOCKWISE,
};
use windows::Win32::Graphics::DirectWrite::{
    IDWriteFactory, DWRITE_FONT_FEATURE, DWRITE_FONT_FEATURE_TAG_TABULAR_FIGURES,
    DWRITE_FONT_WEIGHT_SEMI_BOLD, DWRITE_PARAGRAPH_ALIGNMENT_CENTER, DWRITE_TEXT_ALIGNMENT,
    DWRITE_TEXT_ALIGNMENT_CENTER, DWRITE_TEXT_ALIGNMENT_LEADING, DWRITE_TEXT_ALIGNMENT_TRAILING,
    DWRITE_TEXT_RANGE, DWRITE_TRIMMING, DWRITE_TRIMMING_GRANULARITY_CHARACTER,
    DWRITE_WORD_WRAPPING_NO_WRAP,
};
use windows_numerics::Vector2;

use super::native_hud::{
    create_bgra_bitmap, create_text_format_weight, d2d_color, draw_soft_shadow_circle,
    draw_soft_shadow_rrect,
};
use super::native_island_pill::{
    epoch_now_ms, PillLayout, ATTACHED_BOTTOM_R_DP, SHOULDER_DP,
};
use crate::platform::{
    NativeIslandFocusSlot, NativeIslandOrbit, NativeIslandPillSpec, NativeIslandVolumeSpec,
};

#[inline]
fn v2(x: f32, y: f32) -> Vector2 {
    Vector2 { X: x, Y: y }
}

fn fill_dot(
    rt: &ID2D1DCRenderTarget,
    cx: f32,
    cy: f32,
    r: f32,
    c: D2D1_COLOR_F,
) -> windows::core::Result<()> {
    // SAFETY: rt 处于 BeginDraw。
    unsafe {
        let b = rt.CreateSolidColorBrush(&c, None)?;
        rt.FillEllipse(
            &D2D1_ELLIPSE { point: v2(cx, cy), radiusX: r, radiusY: r },
            &b,
        );
    }
    Ok(())
}

fn fill_rrect(
    rt: &ID2D1DCRenderTarget,
    rect: D2D_RECT_F,
    r: f32,
    c: D2D1_COLOR_F,
) -> windows::core::Result<()> {
    // SAFETY: rt 处于 BeginDraw。
    unsafe {
        let b = rt.CreateSolidColorBrush(&c, None)?;
        rt.FillRoundedRectangle(&D2D1_ROUNDED_RECT { rect, radiusX: r, radiusY: r }, &b);
    }
    Ok(())
}

fn stroke_rrect(
    rt: &ID2D1DCRenderTarget,
    rect: D2D_RECT_F,
    r: f32,
    w: f32,
    c: D2D1_COLOR_F,
) -> windows::core::Result<()> {
    // SAFETY: rt 处于 BeginDraw。
    unsafe {
        let b = rt.CreateSolidColorBrush(&c, None)?;
        rt.DrawRoundedRectangle(
            &D2D1_ROUNDED_RECT { rect, radiusX: r, radiusY: r },
            &b,
            w,
            None::<&ID2D1StrokeStyle>,
        );
    }
    Ok(())
}

struct TextStyle {
    size_px: f32,
    align: DWRITE_TEXT_ALIGNMENT,
    color: D2D1_COLOR_F,
    tabular: bool,
}

fn draw_text(
    rt: &ID2D1DCRenderTarget,
    dw: &IDWriteFactory,
    text: &str,
    rect: D2D_RECT_F,
    st: TextStyle,
) -> windows::core::Result<()> {
    let fmt = create_text_format_weight(dw, "Segoe UI", st.size_px, DWRITE_FONT_WEIGHT_SEMI_BOLD)?;
    let utf16: Vec<u16> = text.encode_utf16().collect();
    // SAFETY: dw 与 rt 均在当前 UI 线程绘制周期内有效。
    unsafe {
        fmt.SetWordWrapping(DWRITE_WORD_WRAPPING_NO_WRAP)?;
        fmt.SetTextAlignment(st.align)?;
        fmt.SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_CENTER)?;
        let ellipsis = dw.CreateEllipsisTrimmingSign(&fmt)?;
        let trim = DWRITE_TRIMMING {
            granularity: DWRITE_TRIMMING_GRANULARITY_CHARACTER,
            delimiter: 0,
            delimiterCount: 0,
        };
        fmt.SetTrimming(&trim, &ellipsis)?;
        let layout = dw.CreateTextLayout(
            &utf16,
            &fmt,
            (rect.right - rect.left).max(1.0),
            (rect.bottom - rect.top).max(1.0),
        )?;
        if st.tabular && !utf16.is_empty() {
            let typo = dw.CreateTypography()?;
            typo.AddFontFeature(DWRITE_FONT_FEATURE {
                nameTag: DWRITE_FONT_FEATURE_TAG_TABULAR_FIGURES,
                parameter: 1,
            })?;
            let _ = layout.SetTypography(
                &typo,
                DWRITE_TEXT_RANGE { startPosition: 0, length: utf16.len() as u32 },
            );
        }
        let brush = rt.CreateSolidColorBrush(&st.color, None)?;
        rt.DrawTextLayout(v2(rect.left, rect.top), &layout, &brush, D2D1_DRAW_TEXT_OPTIONS_CLIP);
    }
    Ok(())
}

pub(super) fn draw_attached_shell(
    rt: &ID2D1DCRenderTarget,
    pr: D2D_RECT_F,
    s: f32,
    glass: bool,
    pulse: f32,
) -> windows::core::Result<()> {
    let (sh, br) = (SHOULDER_DP * s, (ATTACHED_BOTTOM_R_DP * s).min((pr.bottom - pr.top) * 0.5));
    let arc = |x: f32, y: f32| D2D1_ARC_SEGMENT {
        point: v2(x, y),
        size: D2D_SIZE_F { width: br, height: br },
        rotationAngle: 0.0,
        sweepDirection: D2D1_SWEEP_DIRECTION_CLOCKWISE,
        arcSize: D2D1_ARC_SIZE_SMALL,
    };
    // SAFETY: rt 处于 BeginDraw，构造带 10×10dp 二次贝塞尔凹形肩部的连续闭环路径。
    unsafe {
        let path = rt.GetFactory()?.CreatePathGeometry()?;
        let sink = path.Open()?;
        sink.BeginFigure(v2(pr.left - sh, 0.0), D2D1_FIGURE_BEGIN_FILLED);
        sink.AddLine(v2(pr.right + sh, 0.0));
        sink.AddQuadraticBezier(&D2D1_QUADRATIC_BEZIER_SEGMENT {
            point1: v2(pr.right, 0.0),
            point2: v2(pr.right, sh),
        });
        sink.AddLine(v2(pr.right, pr.bottom - br));
        sink.AddArc(&arc(pr.right - br, pr.bottom));
        sink.AddLine(v2(pr.left + br, pr.bottom));
        sink.AddArc(&arc(pr.left, pr.bottom - br));
        sink.AddLine(v2(pr.left, sh));
        sink.AddQuadraticBezier(&D2D1_QUADRATIC_BEZIER_SEGMENT {
            point1: v2(pr.left, 0.0),
            point2: v2(pr.left - sh, 0.0),
        });
        sink.EndFigure(D2D1_FIGURE_END_CLOSED);
        sink.Close()?;
        let fill = if glass { d2d_color(12, 14, 22, 0.80) } else { d2d_color(11, 11, 13, 1.0) };
        let brush = rt.CreateSolidColorBrush(&fill, None)?;
        rt.FillGeometry(&path, &brush, None::<&ID2D1Brush>);
        let rim = rt.CreateSolidColorBrush(&d2d_color(255, 255, 255, if glass { 0.14 } else { 0.08 }), None)?;
        rt.DrawLine(
            v2(pr.left + br, pr.bottom - 0.5 * s),
            v2(pr.right - br, pr.bottom - 0.5 * s),
            &rim,
            0.75 * s,
            None::<&ID2D1StrokeStyle>,
        );
        if pulse > 0.01 {
            let pb = rt.CreateSolidColorBrush(&d2d_color(120, 210, 255, 0.65 * pulse), None)?;
            rt.DrawGeometry(&path, &pb, 1.5 * s, None::<&ID2D1StrokeStyle>);
        }
    }
    Ok(())
}

pub(super) fn draw_orbit(
    rt: &ID2D1DCRenderTarget,
    dw: &IDWriteFactory,
    rect: D2D_RECT_F,
    orbit: &NativeIslandOrbit,
    glass: bool,
    s: f32,
) -> windows::core::Result<()> {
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

pub(super) fn draw_volume_bar(
    rt: &ID2D1DCRenderTarget,
    dw: &IDWriteFactory,
    pr: D2D_RECT_F,
    vol: NativeIslandVolumeSpec,
    s: f32,
) -> windows::core::Result<()> {
    let (cy, pad, sx) = ((pr.top + pr.bottom) * 0.5, 13.0 * s, pr.left + 13.0 * s);
    let accent = if vol.muted || vol.percent == 0 { d2d_color(255, 69, 58, 0.92) } else { d2d_color(56, 189, 248, 0.96) };
    fill_rrect(rt, D2D_RECT_F { left: sx, top: cy - 3.0 * s, right: sx + 4.0 * s, bottom: cy + 3.0 * s }, 1.0 * s, accent)?;
    let props = D2D1_STROKE_STYLE_PROPERTIES {
        startCap: D2D1_CAP_STYLE_ROUND,
        endCap: D2D1_CAP_STYLE_ROUND,
        dashCap: D2D1_CAP_STYLE_ROUND,
        lineJoin: D2D1_LINE_JOIN_ROUND,
        miterLimit: 10.0,
        dashStyle: D2D1_DASH_STYLE_SOLID,
        dashOffset: 0.0,
    };
    let mut segs = vec![
        (v2(sx + 4.0 * s, cy - 3.0 * s), v2(sx + 8.5 * s, cy - 6.0 * s)),
        (v2(sx + 4.0 * s, cy + 3.0 * s), v2(sx + 8.5 * s, cy + 6.0 * s)),
        (v2(sx + 8.5 * s, cy - 6.0 * s), v2(sx + 8.5 * s, cy + 6.0 * s)),
    ];
    if vol.muted {
        segs.extend([
            (v2(sx + 11.5 * s, cy - 3.5 * s), v2(sx + 15.5 * s, cy + 3.5 * s)),
            (v2(sx + 15.5 * s, cy - 3.5 * s), v2(sx + 11.5 * s, cy + 3.5 * s)),
        ]);
    }
    // SAFETY: rt 处于 BeginDraw。
    unsafe {
        let stroke = rt.GetFactory()?.CreateStrokeStyle(&props, None)?;
        let b = rt.CreateSolidColorBrush(&accent, None)?;
        for (p0, p1) in segs {
            rt.DrawLine(p0, p1, &b, 1.5 * s, Some(&stroke));
        }
    }
    let (pct_w, bar_l, bar_h) = (34.0 * s, sx + 21.0 * s, 5.0 * s);
    let bar_r = (pr.right - pad - pct_w - 6.0 * s).max(bar_l + 24.0 * s);
    let track = D2D_RECT_F { left: bar_l, top: cy - bar_h * 0.5, right: bar_r, bottom: cy + bar_h * 0.5 };
    fill_rrect(rt, track, bar_h * 0.5, d2d_color(255, 255, 255, 0.16))?;
    let frac = if vol.muted { 0.0 } else { f32::from(vol.percent.min(100)) / 100.0 };
    if frac > 0.01 {
        fill_rrect(rt, D2D_RECT_F { right: (bar_l + ((bar_r - bar_l) * frac).max(bar_h)).min(bar_r), ..track }, bar_h * 0.5, accent)?;
    }
    let pct_text = if vol.muted { String::from("0%") } else { format!("{}%", vol.percent.min(100)) };
    draw_text(
        rt,
        dw,
        &pct_text,
        D2D_RECT_F { left: pr.right - pad - pct_w, top: pr.top, right: pr.right - pad, bottom: pr.bottom },
        TextStyle { size_px: 11.5 * s, align: DWRITE_TEXT_ALIGNMENT_TRAILING, color: d2d_color(245, 245, 247, 0.92), tabular: true },
    )
}

pub(super) fn draw_focus_slot(
    rt: &ID2D1DCRenderTarget,
    dw: &IDWriteFactory,
    pr: D2D_RECT_F,
    slot: &NativeIslandFocusSlot,
    s: f32,
) -> windows::core::Result<()> {
    let (time_str, progress, overtime) = slot.format_display(epoch_now_ms());
    let (dr, dg, db) = slot.dot_rgb(overtime);
    let (pad_x, tt, tb) = (
        13.0 * s,
        if progress.is_some() { pr.top + 1.0 * s } else { pr.top },
        if progress.is_some() { pr.bottom - 3.0 * s } else { pr.bottom },
    );
    let (bcx, cy) = (pr.left + pad_x + 4.0 * s, (tt + tb) * 0.5);
    if !slot.paused {
        fill_dot(rt, bcx, cy, 5.5 * s, d2d_color(dr, dg, db, 0.22))?;
    }
    fill_dot(rt, bcx, cy, 3.0 * s, d2d_color(dr, dg, db, if slot.paused { 0.72 } else { 0.96 }))?;
    let (tl, tr, rw) = (pr.left + pad_x + 15.0 * s, pr.right - pad_x, if time_str.len() > 5 { 62.0 * s } else { 46.0 * s });
    let label = if slot.label.trim().is_empty() { "专注" } else { slot.label.trim() };
    draw_text(
        rt,
        dw,
        label,
        D2D_RECT_F { left: tl, top: tt, right: (tr - rw - 6.0 * s).max(tl + 12.0), bottom: tb },
        TextStyle { size_px: 11.5 * s, align: DWRITE_TEXT_ALIGNMENT_LEADING, color: d2d_color(245, 245, 247, if slot.paused { 0.60 } else { 0.88 }), tabular: false },
    )?;
    let time_color = if slot.paused {
        d2d_color(245, 245, 247, 0.62)
    } else if slot.distracted || overtime {
        d2d_color(dr, dg, db, 0.98)
    } else {
        d2d_color(245, 245, 247, 0.96)
    };
    draw_text(
        rt,
        dw,
        &time_str,
        D2D_RECT_F { left: tr - rw, top: tt, right: tr, bottom: tb },
        TextStyle { size_px: 12.0 * s, align: DWRITE_TEXT_ALIGNMENT_TRAILING, color: time_color, tabular: true },
    )?;
    if let Some(prog) = progress {
        let (bi, bh) = (14.0 * s, 2.0 * s);
        let track = D2D_RECT_F { left: pr.left + bi, top: pr.bottom - 1.5 * s - bh, right: pr.right - bi, bottom: pr.bottom - 1.5 * s };
        fill_rrect(rt, track, bh * 0.5, d2d_color(255, 255, 255, 0.12))?;
        fill_rrect(
            rt,
            D2D_RECT_F { right: track.left + (track.right - track.left) * prog.clamp(0.02, 1.0), ..track },
            bh * 0.5,
            d2d_color(dr, dg, db, if slot.paused { 0.55 } else { 0.92 }),
        )?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(super) fn draw_island(
    rt: &ID2D1DCRenderTarget,
    dw: &IDWriteFactory,
    spec: &NativeIslandPillSpec,
    layout: &PillLayout,
    active_idx: usize,
    live_clock: &str,
    volume: Option<NativeIslandVolumeSpec>,
    pulse: f32,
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
        stroke_rrect(
            rt,
            D2D_RECT_F { left: pr.left + 0.5, top: pr.top + 0.5, right: pr.right - 0.5, bottom: pr.bottom - 0.5 },
            (r - 0.5).max(0.0),
            1.0,
            d2d_color(255, 255, 255, 0.13),
        )?;
        if pulse > 0.01 {
            stroke_rrect(
                rt,
                D2D_RECT_F { left: pr.left + 0.75, top: pr.top + 0.75, right: pr.right - 0.75, bottom: pr.bottom - 0.75 },
                (r - 0.75).max(0.0),
                1.5 * s,
                d2d_color(120, 210, 255, 0.65 * pulse),
            )?;
        }
    } else {
        draw_attached_shell(rt, pr, s, spec.glass, pulse)?;
    }
    if let (Some(r), Some(o)) = (layout.left_orbit, spec.left_orbit.as_ref()) { draw_orbit(rt, dw, r, o, spec.glass, s)?; }
    if let (Some(r), Some(o)) = (layout.right_orbit, spec.right_orbit.as_ref()) { draw_orbit(rt, dw, r, o, spec.glass, s)?; }
    if let Some(vol) = volume { return draw_volume_bar(rt, dw, pr, vol, s); }
    if let Some(slot) = spec.focus_slot.as_ref() { return draw_focus_slot(rt, dw, pr, slot, s); }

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
