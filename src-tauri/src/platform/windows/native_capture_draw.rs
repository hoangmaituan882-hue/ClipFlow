//! 原生 Direct2D 截图选区层渲染与纯几何模块（Windows 专属）。
//!
//! 在硬件 `ID2D1HwndRenderTarget`（96 DPI、1:1 物理像素）上完成单帧绘制：
//! 1. 冻结桌面位图（一次性上传，4K 单帧 < 0.8ms）；
//! 2. 压暗遮罩（直角 4 块直绘，圆角 / 自由套索走 `D2D1_FILL_MODE_ALTERNATE` 反转填充）；
//! 3. `FrameStyle` 选区框（`solid` / `dashed` / `dotted` / `corners` + 暗边光晕 + 8 枚拖柄）；
//! 4. `W × H` 等宽数字尺寸胶囊与 6× 最近邻放大镜（21×21 像素、防边缘拉伸裁剪、HEX/RGB/HSL）。

use std::collections::{HashMap, HashSet, VecDeque};

use image::RgbaImage;
use windows::core::Error as WinError;
use windows::Win32::Foundation::{E_INVALIDARG, HWND};
use windows::Win32::Graphics::Direct2D::Common::{
    D2D1_ALPHA_MODE_IGNORE, D2D1_COLOR_F, D2D1_FIGURE_BEGIN_FILLED, D2D1_FIGURE_BEGIN_HOLLOW,
    D2D1_FIGURE_END_CLOSED, D2D1_FIGURE_END_OPEN, D2D1_FILL_MODE_ALTERNATE, D2D1_PIXEL_FORMAT,
    D2D_RECT_F, D2D_SIZE_F, D2D_SIZE_U,
};
use windows::Win32::Graphics::Direct2D::{
    ID2D1Bitmap, ID2D1Brush, ID2D1Factory, ID2D1HwndRenderTarget, ID2D1SolidColorBrush,
    ID2D1StrokeStyle, D2D1_ARC_SEGMENT, D2D1_ARC_SIZE_SMALL,
    D2D1_BITMAP_INTERPOLATION_MODE_NEAREST_NEIGHBOR, D2D1_BITMAP_PROPERTIES, D2D1_CAP_STYLE_FLAT,
    D2D1_CAP_STYLE_ROUND, D2D1_DASH_STYLE_DASH, D2D1_DASH_STYLE_DOT, D2D1_DASH_STYLE_SOLID,
    D2D1_DRAW_TEXT_OPTIONS_CLIP, D2D1_ELLIPSE, D2D1_FEATURE_LEVEL_DEFAULT,
    D2D1_HWND_RENDER_TARGET_PROPERTIES, D2D1_LINE_JOIN_ROUND, D2D1_PRESENT_OPTIONS_IMMEDIATELY,
    D2D1_RENDER_TARGET_PROPERTIES, D2D1_RENDER_TARGET_TYPE_DEFAULT, D2D1_RENDER_TARGET_USAGE_NONE,
    D2D1_ROUNDED_RECT, D2D1_STROKE_STYLE_PROPERTIES, D2D1_SWEEP_DIRECTION_CLOCKWISE,
    D2D1_TEXT_ANTIALIAS_MODE_GRAYSCALE,
};
use windows::Win32::Graphics::DirectWrite::{
    IDWriteFactory, IDWriteTextLayout, DWRITE_FONT_FEATURE,
    DWRITE_FONT_FEATURE_TAG_TABULAR_FIGURES, DWRITE_FONT_WEIGHT, DWRITE_FONT_WEIGHT_MEDIUM,
    DWRITE_FONT_WEIGHT_NORMAL, DWRITE_FONT_WEIGHT_SEMI_BOLD, DWRITE_PARAGRAPH_ALIGNMENT_CENTER,
    DWRITE_TEXT_ALIGNMENT, DWRITE_TEXT_ALIGNMENT_CENTER, DWRITE_TEXT_ALIGNMENT_LEADING,
    DWRITE_TEXT_METRICS, DWRITE_TEXT_RANGE, DWRITE_WORD_WRAPPING_NO_WRAP,
};
use windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM;
use windows_numerics::Vector2;

use super::native_hud::{create_text_format_weight, d2d_color, parse_hex_rgb, system_accent_rgb};
use crate::platform::{PhysicalRect, WindowInfo};
use crate::settings::FrameStyle;

const LOUPE_SAMPLE: i32 = 21;
const LOUPE_HALF: i32 = LOUPE_SAMPLE / 2;
const LOUPE_VIEW_DP: f32 = LOUPE_SAMPLE as f32 * 6.0;

pub(super) struct DrawMonitorView<'a> {
    pub width: u32,
    pub height: u32,
    pub origin_x: i32,
    pub origin_y: i32,
    pub scale: f32,
    pub passive: bool,
    pub handoff_pending: bool,
    pub selecting: bool,
    pub active_rect: Option<PhysicalRect>,
    pub lasso: Option<&'a [[f64; 2]]>,
    pub cursor: Option<(i32, i32)>,
    pub cursor_rgb: Option<[u8; 3]>,
    pub level_hint: bool,
    pub color_format: &'a str,
}

pub(super) struct DrawStyleCfg<'a> {
    pub intent: &'a str,
    pub show_magnifier: bool,
    pub show_size: bool,
    pub mask_opacity: f32,
    pub ocr_mask_opacity: f32,
    pub frame: &'a FrameStyle,
}

#[inline]
pub(super) fn is_text_intent(intent: &str) -> bool { matches!(intent, "ocr" | "translate") }
#[inline]
fn v2(x: f32, y: f32) -> Vector2 { Vector2 { X: x, Y: y } }
#[inline]
fn rf(left: f32, top: f32, right: f32, bottom: f32) -> D2D_RECT_F { D2D_RECT_F { left, top, right, bottom } }

/// 为指定窗口创建 96 DPI 硬件 `ID2D1HwndRenderTarget`（零等待立即提交，拖动零延迟）。
pub(super) fn create_hwnd_target(factory: &ID2D1Factory, hwnd: HWND, width: u32, height: u32) -> windows::core::Result<ID2D1HwndRenderTarget> {
    let rt_props = D2D1_RENDER_TARGET_PROPERTIES {
        r#type: D2D1_RENDER_TARGET_TYPE_DEFAULT,
        pixelFormat: D2D1_PIXEL_FORMAT { format: DXGI_FORMAT_B8G8R8A8_UNORM, alphaMode: D2D1_ALPHA_MODE_IGNORE },
        dpiX: 96.0, dpiY: 96.0, usage: D2D1_RENDER_TARGET_USAGE_NONE, minLevel: D2D1_FEATURE_LEVEL_DEFAULT,
    };
    let hwnd_props = D2D1_HWND_RENDER_TARGET_PROPERTIES { hwnd, pixelSize: D2D_SIZE_U { width, height }, presentOptions: D2D1_PRESENT_OPTIONS_IMMEDIATELY };
    // SAFETY: hwnd 存活且归当前 UI 线程所有。
    let rt = unsafe { factory.CreateHwndRenderTarget(&rt_props, &hwnd_props)? };
    unsafe { rt.SetDpi(96.0, 96.0); rt.SetTextAntialiasMode(D2D1_TEXT_ANTIALIAS_MODE_GRAYSCALE); }
    Ok(rt)
}

/// 将 RGBA8 转换为不透明 BGRA8（alpha = 255）；长度匹配时走 SSSE3 向量化快路径。
pub(super) fn rgba_to_opaque_bgra(rgba: &[u8], out: &mut [u8]) {
    if rgba.len() == out.len() && rgba.len() % 4 == 0 {
        crate::imaging::swap_rb_opaque(rgba, out);
        return;
    }
    for (src, dst) in rgba.chunks_exact(4).zip(out.chunks_exact_mut(4)) {
        dst.copy_from_slice(&[src[2], src[1], src[0], 255]);
    }
}

/// 将冻结屏幕图像一次性上传为 96 DPI 不透明 BGRA `ID2D1Bitmap`。
pub(super) fn upload_frozen_bitmap(rt: &ID2D1HwndRenderTarget, img: &RgbaImage) -> windows::core::Result<ID2D1Bitmap> {
    let (w, h) = (img.width(), img.height());
    let pitch = w.checked_mul(4).ok_or_else(|| WinError::from(E_INVALIDARG))?;
    let expected = (w as usize).checked_mul(h as usize).and_then(|n| n.checked_mul(4)).ok_or_else(|| WinError::from(E_INVALIDARG))?;
    if w == 0 || h == 0 || img.as_raw().len() < expected { return Err(WinError::from(E_INVALIDARG)); }
    let mut bgra = vec![0u8; expected];
    rgba_to_opaque_bgra(&img.as_raw()[..expected], &mut bgra);
    let props = D2D1_BITMAP_PROPERTIES {
        pixelFormat: D2D1_PIXEL_FORMAT { format: DXGI_FORMAT_B8G8R8A8_UNORM, alphaMode: D2D1_ALPHA_MODE_IGNORE },
        dpiX: 96.0, dpiY: 96.0,
    };
    // SAFETY: bgra 长度严格等于 w * h * 4，pitch = w * 4，rt 归当前 UI 线程所有。
    unsafe { rt.CreateBitmap(D2D_SIZE_U { width: w, height: h }, Some(bgra.as_ptr().cast()), pitch, &props) }
}

/// 在 `rt.BeginDraw()` 与 `rt.EndDraw()` 之间绘制一整帧原生截图覆盖层。
pub(super) fn draw_capture_frame(
    rt: &ID2D1HwndRenderTarget, dw: &IDWriteFactory, frozen_bmp: &ID2D1Bitmap,
    view: &DrawMonitorView<'_>, cfg: &DrawStyleCfg<'_>,
) -> windows::core::Result<()> {
    let (fw, fh, s) = (view.width as f32, view.height as f32, view.scale.max(0.5));
    let full = rf(0.0, 0.0, fw, fh);
    // SAFETY: frozen_bmp 由当前 rt 创建，覆盖整屏 1:1 物理像素。
    unsafe { rt.DrawBitmap(frozen_bmp, Some(&full), 1.0, D2D1_BITMAP_INTERPOLATION_MODE_NEAREST_NEIGHBOR, None); }

    let mask_alpha = if is_text_intent(cfg.intent) { cfg.ocr_mask_opacity } else { cfg.mask_opacity }.clamp(0.0, 0.95);
    let active = (!view.passive).then_some(view.active_rect).flatten();
    if mask_alpha > 0.001 {
        draw_dim_mask(rt, fw, fh, mask_alpha, active, view.lasso, cfg.frame.radius as f32 * s)?;
    }

    let accent = if cfg.frame.color.eq_ignore_ascii_case("accent") {
        system_accent_rgb()
    } else {
        parse_hex_rgb(&cfg.frame.color).unwrap_or_else(system_accent_rgb)
    };
    if !view.passive {
        if let Some(pts) = view.lasso.filter(|p| p.len() >= 2) {
            draw_lasso_stroke(rt, pts, accent, (cfg.frame.width as f32).clamp(1.0, 6.0) * s, view.handoff_pending)?;
        } else if let Some(rect) = active {
            draw_frame_box(rt, rect, cfg.frame, accent, s, !view.selecting)?;
            if view.selecting && cfg.frame.style != "corners" { draw_handles(rt, rect, cfg.frame, accent, s)?; }
        }
        if cfg.show_size {
            if let Some(rect) = active { draw_size_pill(rt, dw, rect, fw, fh, s)?; }
        }
    }
    if cfg.show_magnifier && !view.passive && !view.handoff_pending {
        if let Some((cx, cy)) = view.cursor { draw_magnifier(rt, dw, frozen_bmp, view, cx, cy, accent, s)?; }
    }
    Ok(())
}

fn draw_dim_mask(
    rt: &ID2D1HwndRenderTarget, fw: f32, fh: f32, alpha: f32,
    hole: Option<PhysicalRect>, lasso: Option<&[[f64; 2]]>, radius_px: f32,
) -> windows::core::Result<()> {
    // SAFETY: rt 处于 BeginDraw 状态。
    let brush = unsafe { rt.CreateSolidColorBrush(&d2d_color(0, 0, 0, alpha), None)? };
    let Some(r) = hole.filter(|h| !h.is_empty()) else {
        unsafe { rt.FillRectangle(&rf(0.0, 0.0, fw, fh), &brush); }
        return Ok(());
    };
    if let Some(pts) = lasso.filter(|p| p.len() >= 3) { return fill_inverse_lasso(rt, &brush, fw, fh, pts); }
    let (x1, y1, x2, y2) = (r.x as f32, r.y as f32, r.right() as f32, r.bottom() as f32);
    let cr = radius_px.min((x2 - x1) * 0.5).min((y2 - y1) * 0.5);
    if cr > 0.5 { return fill_inverse_rrect(rt, &brush, fw, fh, rf(x1, y1, x2, y2), cr); }
    // SAFETY: 4 块外围矩形精确拼合，零路径构建开销。
    unsafe {
        if y1 > 0.0 { rt.FillRectangle(&rf(0.0, 0.0, fw, y1), &brush); }
        if y2 < fh { rt.FillRectangle(&rf(0.0, y2, fw, fh), &brush); }
        if x1 > 0.0 { rt.FillRectangle(&rf(0.0, y1, x1, y2), &brush); }
        if x2 < fw { rt.FillRectangle(&rf(x2, y1, fw, y2), &brush); }
    }
    Ok(())
}

fn fill_inverse_rrect(rt: &ID2D1HwndRenderTarget, brush: &ID2D1SolidColorBrush, fw: f32, fh: f32, h: D2D_RECT_F, r: f32) -> windows::core::Result<()> {
    let arc = |x: f32, y: f32| D2D1_ARC_SEGMENT {
        point: v2(x, y), size: D2D_SIZE_F { width: r, height: r }, rotationAngle: 0.0,
        sweepDirection: D2D1_SWEEP_DIRECTION_CLOCKWISE, arcSize: D2D1_ARC_SIZE_SMALL,
    };
    // SAFETY: 奇偶规则反转填充：外圈为全屏矩形，内圈为圆角洞。
    unsafe {
        let path = rt.GetFactory()?.CreatePathGeometry()?;
        let sink = path.Open()?;
        sink.SetFillMode(D2D1_FILL_MODE_ALTERNATE);
        sink.BeginFigure(v2(0.0, 0.0), D2D1_FIGURE_BEGIN_FILLED);
        for p in [v2(fw, 0.0), v2(fw, fh), v2(0.0, fh)] { sink.AddLine(p); }
        sink.EndFigure(D2D1_FIGURE_END_CLOSED);
        sink.BeginFigure(v2(h.left + r, h.top), D2D1_FIGURE_BEGIN_FILLED);
        sink.AddLine(v2(h.right - r, h.top)); sink.AddArc(&arc(h.right, h.top + r));
        sink.AddLine(v2(h.right, h.bottom - r)); sink.AddArc(&arc(h.right - r, h.bottom));
        sink.AddLine(v2(h.left + r, h.bottom)); sink.AddArc(&arc(h.left, h.bottom - r));
        sink.AddLine(v2(h.left, h.top + r)); sink.AddArc(&arc(h.left + r, h.top));
        sink.EndFigure(D2D1_FIGURE_END_CLOSED);
        sink.Close()?;
        rt.FillGeometry(&path, brush, None::<&ID2D1Brush>);
    }
    Ok(())
}

fn fill_inverse_lasso(rt: &ID2D1HwndRenderTarget, brush: &ID2D1SolidColorBrush, fw: f32, fh: f32, pts: &[[f64; 2]]) -> windows::core::Result<()> {
    let Some(&first) = pts.first() else { return Ok(()); };
    // SAFETY: 奇偶规则反转填充自由套索外部。
    unsafe {
        let path = rt.GetFactory()?.CreatePathGeometry()?;
        let sink = path.Open()?;
        sink.SetFillMode(D2D1_FILL_MODE_ALTERNATE);
        sink.BeginFigure(v2(0.0, 0.0), D2D1_FIGURE_BEGIN_FILLED);
        for p in [v2(fw, 0.0), v2(fw, fh), v2(0.0, fh)] { sink.AddLine(p); }
        sink.EndFigure(D2D1_FIGURE_END_CLOSED);
        sink.BeginFigure(v2(first[0] as f32, first[1] as f32), D2D1_FIGURE_BEGIN_FILLED);
        for p in &pts[1..] { sink.AddLine(v2(p[0] as f32, p[1] as f32)); }
        sink.EndFigure(D2D1_FIGURE_END_CLOSED);
        sink.Close()?;
        rt.FillGeometry(&path, brush, None::<&ID2D1Brush>);
    }
    Ok(())
}

fn round_solid_props() -> D2D1_STROKE_STYLE_PROPERTIES {
    D2D1_STROKE_STYLE_PROPERTIES {
        startCap: D2D1_CAP_STYLE_ROUND, endCap: D2D1_CAP_STYLE_ROUND, dashCap: D2D1_CAP_STYLE_ROUND,
        lineJoin: D2D1_LINE_JOIN_ROUND, miterLimit: 10.0, dashStyle: D2D1_DASH_STYLE_SOLID, dashOffset: 0.0,
    }
}

fn draw_lasso_stroke(rt: &ID2D1HwndRenderTarget, pts: &[[f64; 2]], rgb: (u8, u8, u8), w: f32, closed: bool) -> windows::core::Result<()> {
    let Some(&first) = pts.first() else { return Ok(()); };
    let props = round_solid_props();
    // SAFETY: 绘制套索暗边光晕与强调色主线。
    unsafe {
        let factory = rt.GetFactory()?;
        let path = factory.CreatePathGeometry()?;
        let sink = path.Open()?;
        sink.BeginFigure(v2(first[0] as f32, first[1] as f32), D2D1_FIGURE_BEGIN_HOLLOW);
        for p in &pts[1..] { sink.AddLine(v2(p[0] as f32, p[1] as f32)); }
        sink.EndFigure(if closed { D2D1_FIGURE_END_CLOSED } else { D2D1_FIGURE_END_OPEN });
        sink.Close()?;
        let style = factory.CreateStrokeStyle(&props, None)?;
        let halo = rt.CreateSolidColorBrush(&d2d_color(0, 0, 0, 0.35), None)?;
        let line = rt.CreateSolidColorBrush(&d2d_color(rgb.0, rgb.1, rgb.2, 1.0), None)?;
        rt.DrawGeometry(&path, &halo, w + 1.5, Some(&style));
        rt.DrawGeometry(&path, &line, w, Some(&style));
    }
    Ok(())
}

fn draw_frame_box(rt: &ID2D1HwndRenderTarget, rect: PhysicalRect, frame: &FrameStyle, rgb: (u8, u8, u8), s: f32, inside: bool) -> windows::core::Result<()> {
    let base_w = (frame.width as f32).clamp(1.0, 6.0);
    let t = (if inside { base_w + 0.5 } else { base_w }) * s;
    let (x, y, w, h) = (rect.x as f32, rect.y as f32, rect.width as f32, rect.height as f32);
    let (r, ht) = ((frame.radius as f32 * s).min(w * 0.5).min(h * 0.5), t * 0.5);
    let rc = if inside { rf(x + ht, y + ht, x + w - ht, y + h - ht) } else { rf(x - ht, y - ht, x + w + ht, y + h + ht) };
    let sr = if r > 0.5 { if inside { (r - ht).max(0.0) } else { r + ht } } else { 0.0 };
    if frame.style == "corners" { return draw_corner_brackets(rt, rc, sr, t, rgb, s); }

    let dash = match frame.style.as_str() { "dashed" => Some(D2D1_DASH_STYLE_DASH), "dotted" => Some(D2D1_DASH_STYLE_DOT), _ => None };
    // SAFETY: 绘制暗边底托与选区主框（支持 solid / dashed / dotted 与圆角）。
    unsafe {
        let halo = rt.CreateSolidColorBrush(&d2d_color(0, 0, 0, 0.30), None)?;
        let main = rt.CreateSolidColorBrush(&d2d_color(rgb.0, rgb.1, rgb.2, 1.0), None)?;
        let stroke: Option<ID2D1StrokeStyle> = match dash {
            Some(ds) => {
                let cap = if ds == D2D1_DASH_STYLE_DOT { D2D1_CAP_STYLE_ROUND } else { D2D1_CAP_STYLE_FLAT };
                let props = D2D1_STROKE_STYLE_PROPERTIES {
                    startCap: cap, endCap: cap, dashCap: cap, lineJoin: D2D1_LINE_JOIN_ROUND,
                    miterLimit: 10.0, dashStyle: ds, dashOffset: 0.0,
                };
                Some(rt.GetFactory()?.CreateStrokeStyle(&props, None)?)
            }
            None => None,
        };
        if sr > 0.5 {
            let rr = D2D1_ROUNDED_RECT { rect: rc, radiusX: sr, radiusY: sr };
            rt.DrawRoundedRectangle(&rr, &halo, t + s, None::<&ID2D1StrokeStyle>);
            rt.DrawRoundedRectangle(&rr, &main, t, stroke.as_ref());
        } else {
            rt.DrawRectangle(&rc, &halo, t + s, None::<&ID2D1StrokeStyle>);
            rt.DrawRectangle(&rc, &main, t, stroke.as_ref());
        }
    }
    Ok(())
}

fn draw_corner_brackets(rt: &ID2D1HwndRenderTarget, rc: D2D_RECT_F, r: f32, t: f32, rgb: (u8, u8, u8), s: f32) -> windows::core::Result<()> {
    let (w, h) = ((rc.right - rc.left).max(1.0), (rc.bottom - rc.top).max(1.0));
    let arm = if r > 0.5 { (r * 0.9).clamp(10.0 * s, 28.0 * s) } else { 16.0 * s };
    let len = (r + arm).min(w * 0.5 - 3.0 * s).min(h * 0.5 - 3.0 * s).max(t);
    let cr = r.min(len);
    let arc = |x: f32, y: f32| D2D1_ARC_SEGMENT {
        point: v2(x, y), size: D2D_SIZE_F { width: cr, height: cr }, rotationAngle: 0.0,
        sweepDirection: D2D1_SWEEP_DIRECTION_CLOCKWISE, arcSize: D2D1_ARC_SIZE_SMALL,
    };
    let props = round_solid_props();
    // SAFETY: 用单条多 figure 路径绘制四个 L 形/圆弧角标。
    unsafe {
        let factory = rt.GetFactory()?;
        let path = factory.CreatePathGeometry()?;
        let sink = path.Open()?;
        for (p0, p1, p2, p3) in [
            (v2(rc.left, rc.top + len), v2(rc.left, rc.top + cr), v2(rc.left + cr, rc.top), v2(rc.left + len, rc.top)),
            (v2(rc.right - len, rc.top), v2(rc.right - cr, rc.top), v2(rc.right, rc.top + cr), v2(rc.right, rc.top + len)),
            (v2(rc.right, rc.bottom - len), v2(rc.right, rc.bottom - cr), v2(rc.right - cr, rc.bottom), v2(rc.right - len, rc.bottom)),
            (v2(rc.left + len, rc.bottom), v2(rc.left + cr, rc.bottom), v2(rc.left, rc.bottom - cr), v2(rc.left, rc.bottom - len)),
        ] {
            sink.BeginFigure(p0, D2D1_FIGURE_BEGIN_HOLLOW);
            sink.AddLine(p1);
            if cr > 0.5 { sink.AddArc(&arc(p2.X, p2.Y)); }
            sink.AddLine(p3);
            sink.EndFigure(D2D1_FIGURE_END_OPEN);
        }
        sink.Close()?;
        let style = factory.CreateStrokeStyle(&props, None)?;
        let halo = rt.CreateSolidColorBrush(&d2d_color(0, 0, 0, 0.32), None)?;
        let main = rt.CreateSolidColorBrush(&d2d_color(rgb.0, rgb.1, rgb.2, 1.0), None)?;
        rt.DrawGeometry(&path, &halo, t + 1.2 * s, Some(&style));
        rt.DrawGeometry(&path, &main, t, Some(&style));
    }
    Ok(())
}

fn draw_handles(rt: &ID2D1HwndRenderTarget, rect: PhysicalRect, frame: &FrameStyle, rgb: (u8, u8, u8), s: f32) -> windows::core::Result<()> {
    let (x, y, w, h) = (rect.x as f32, rect.y as f32, rect.width as f32, rect.height as f32);
    let hfw = (frame.width as f32).clamp(1.0, 6.0) * 0.5 * s;
    let inset = (frame.radius as f32 * s).min(w * 0.5).min(h * 0.5) * (1.0 - std::f32::consts::FRAC_1_SQRT_2);
    let (cx, cy, dot_r, sw) = (x + w * 0.5, y + h * 0.5, 4.5 * s, 1.5 * s);
    let (bar_len, bar_th, is_dot) = (22.0 * s, if frame.handles == "halfBar" { 4.5 * s } else { 6.0 * s }, frame.handles == "dot");
    // SAFETY: 绘制 8 枚控制点（白底 + 框色描边 + 轻阴影）。
    unsafe {
        let shadow = rt.CreateSolidColorBrush(&d2d_color(0, 0, 0, 0.30), None)?;
        let white = rt.CreateSolidColorBrush(&d2d_color(255, 255, 255, 1.0), None)?;
        let accent = rt.CreateSolidColorBrush(&d2d_color(rgb.0, rgb.1, rgb.2, 1.0), None)?;
        let draw_dot = |px: f32, py: f32| {
            rt.FillEllipse(&D2D1_ELLIPSE { point: v2(px, py + 0.8 * s), radiusX: dot_r + s, radiusY: dot_r + s }, &shadow);
            rt.FillEllipse(&D2D1_ELLIPSE { point: v2(px, py), radiusX: dot_r, radiusY: dot_r }, &white);
            rt.DrawEllipse(&D2D1_ELLIPSE { point: v2(px, py), radiusX: dot_r, radiusY: dot_r }, &accent, sw, None::<&ID2D1StrokeStyle>);
        };
        for (px, py) in [(x + inset - hfw, y + inset - hfw), (x + w - inset + hfw, y + inset - hfw), (x + w - inset + hfw, y + h - inset + hfw), (x + inset - hfw, y + h - inset + hfw)] {
            draw_dot(px, py);
        }
        for (px, py, horiz) in [(cx, y - hfw, true), (cx, y + h + hfw, true), (x - hfw, cy, false), (x + w + hfw, cy, false)] {
            if is_dot {
                draw_dot(px, py);
            } else {
                let (hw, hh) = if horiz { (bar_len * 0.5, bar_th * 0.5) } else { (bar_th * 0.5, bar_len * 0.5) };
                let rr_s = D2D1_ROUNDED_RECT { rect: rf(px - hw - s, py - hh - 0.4 * s, px + hw + s, py + hh + 1.6 * s), radiusX: bar_th * 0.5 + s, radiusY: bar_th * 0.5 + s };
                let rr = D2D1_ROUNDED_RECT { rect: rf(px - hw, py - hh, px + hw, py + hh), radiusX: bar_th * 0.5, radiusY: bar_th * 0.5 };
                rt.FillRoundedRectangle(&rr_s, &shadow);
                rt.FillRoundedRectangle(&rr, &white);
                rt.DrawRoundedRectangle(&rr, &accent, sw, None::<&ID2D1StrokeStyle>);
            }
        }
    }
    Ok(())
}

fn draw_size_pill(rt: &ID2D1HwndRenderTarget, dw: &IDWriteFactory, rect: PhysicalRect, fw: f32, fh: f32, s: f32) -> windows::core::Result<()> {
    let utf16: Vec<u16> = format!("{} × {}", rect.width, rect.height).encode_utf16().collect();
    let fmt = create_text_format_weight(dw, "Segoe UI", 11.0 * s, DWRITE_FONT_WEIGHT_MEDIUM)?;
    // SAFETY: 测量紧凑文本尺寸后绘制暗色圆角胶囊与等宽数字。
    unsafe {
        fmt.SetWordWrapping(DWRITE_WORD_WRAPPING_NO_WRAP)?;
        fmt.SetTextAlignment(DWRITE_TEXT_ALIGNMENT_CENTER)?;
        fmt.SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_CENTER)?;
        let measure = dw.CreateTextLayout(&utf16, &fmt, 260.0 * s, 32.0 * s)?;
        apply_tabular(dw, &measure, utf16.len() as u32)?;
        let mut metrics = DWRITE_TEXT_METRICS::default();
        measure.GetMetrics(&mut metrics)?;

        let (pw, ph) = ((metrics.width.ceil() + 14.0 * s).max(56.0 * s), (22.0 * s).max(metrics.height.ceil() + 6.0 * s));
        let (rx, ry, above) = (rect.x as f32, rect.y as f32, (rect.y as f32) >= 30.0 * s);
        let px = (rx + if above { 0.0 } else { 6.0 * s }).clamp(0.0, (fw - pw).max(0.0));
        let py = (if above { ry - 6.0 * s - ph } else { ry + 6.0 * s }).clamp(0.0, (fh - ph).max(0.0));
        let rr = D2D1_ROUNDED_RECT { rect: rf(px, py, px + pw, py + ph), radiusX: 6.0 * s, radiusY: 6.0 * s };
        let bg = rt.CreateSolidColorBrush(&d2d_color(18, 18, 22, 0.82), None)?;
        let rim = rt.CreateSolidColorBrush(&d2d_color(255, 255, 255, 0.14), None)?;
        let fg = rt.CreateSolidColorBrush(&d2d_color(245, 245, 247, 0.92), None)?;
        rt.FillRoundedRectangle(&rr, &bg);
        rt.DrawRoundedRectangle(&rr, &rim, 0.75 * s, None::<&ID2D1StrokeStyle>);
        let layout = dw.CreateTextLayout(&utf16, &fmt, pw, ph)?;
        apply_tabular(dw, &layout, utf16.len() as u32)?;
        rt.DrawTextLayout(v2(px, py), &layout, &fg, D2D1_DRAW_TEXT_OPTIONS_CLIP);
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn draw_magnifier(
    rt: &ID2D1HwndRenderTarget, dw: &IDWriteFactory, frozen_bmp: &ID2D1Bitmap,
    view: &DrawMonitorView<'_>, cx: i32, cy: i32, accent: (u8, u8, u8), s: f32,
) -> windows::core::Result<()> {
    let (fw, fh, view_px, inset, pad) = (view.width as f32, view.height as f32, LOUPE_VIEW_DP * s, 4.0 * s, 4.0 * s);
    let (cw, ch, off) = (view_px + inset * 2.0, inset + view_px + (if view.level_hint { 68.0 } else { 54.0 }) * s, 16.0 * s);
    let mut x = cx as f32 + off;
    let mut y = cy as f32 + off;
    if x + cw > fw - pad { x = cx as f32 - off - cw; }
    if y + ch > fh - pad { y = cy as f32 - off - ch; }
    x = x.clamp(pad, (fw - cw - pad).max(pad));
    y = y.clamp(pad, (fh - ch - pad).max(pad));

    let (card, r, cell, lx, ly) = (rf(x, y, x + cw, y + ch), 8.0 * s, view_px / LOUPE_SAMPLE as f32, x + inset, y + inset);
    // SAFETY: 绘制 6× 最近邻放大镜卡片（内缩 4dp 视口避免顶角溢出 8dp 圆角）、十字准星与底栏色值信息。
    unsafe {
        let shadow = rt.CreateSolidColorBrush(&d2d_color(0, 0, 0, 0.34), None)?;
        rt.FillRoundedRectangle(&D2D1_ROUNDED_RECT { rect: rf(x - 2.0 * s, y + 3.0 * s, x + cw + 2.0 * s, y + ch + 6.0 * s), radiusX: r + 2.0 * s, radiusY: r + 2.0 * s }, &shadow);
        let bg = rt.CreateSolidColorBrush(&d2d_color(24, 24, 28, 0.92), None)?;
        rt.FillRoundedRectangle(&D2D1_ROUNDED_RECT { rect: card, radiusX: r, radiusY: r }, &bg);

        let (raw_l, raw_t) = (cx - LOUPE_HALF, cy - LOUPE_HALF);
        let (cl_l, cl_t) = (raw_l.clamp(0, view.width as i32), raw_t.clamp(0, view.height as i32));
        let (cl_r, cl_b) = ((raw_l + LOUPE_SAMPLE).clamp(0, view.width as i32), (raw_t + LOUPE_SAMPLE).clamp(0, view.height as i32));
        if cl_r > cl_l && cl_b > cl_t {
            let src = rf(cl_l as f32, cl_t as f32, cl_r as f32, cl_b as f32);
            let dst = rf(lx + (cl_l - raw_l) as f32 * cell, ly + (cl_t - raw_t) as f32 * cell, lx + (cl_r - raw_l) as f32 * cell, ly + (cl_b - raw_t) as f32 * cell);
            rt.DrawBitmap(frozen_bmp, Some(&dst), 1.0, D2D1_BITMAP_INTERPOLATION_MODE_NEAREST_NEIGHBOR, Some(&src));
        }

        let (cx_l, cy_t) = (lx + LOUPE_HALF as f32 * cell, ly + LOUPE_HALF as f32 * cell);
        let band = rt.CreateSolidColorBrush(&d2d_color(accent.0, accent.1, accent.2, 0.28), None)?;
        rt.FillRectangle(&rf(lx, cy_t, lx + view_px, cy_t + cell), &band);
        rt.FillRectangle(&rf(cx_l, ly, cx_l + cell, ly + view_px), &band);
        let px_b = rt.CreateSolidColorBrush(&d2d_color(accent.0, accent.1, accent.2, 1.0), None)?;
        rt.DrawRectangle(&rf(cx_l, cy_t, cx_l + cell, cy_t + cell), &px_b, 1.4 * s, None::<&ID2D1StrokeStyle>);
        let sep = rt.CreateSolidColorBrush(&d2d_color(255, 255, 255, 0.16), None)?;
        rt.DrawRectangle(&rf(lx, ly, lx + view_px, ly + view_px), &sep, 0.75 * s, None::<&ID2D1StrokeStyle>);
        let rim = rt.CreateSolidColorBrush(&d2d_color(255, 255, 255, 0.20), None)?;
        rt.DrawRoundedRectangle(&D2D1_ROUNDED_RECT { rect: card, radiusX: r, radiusY: r }, &rim, 0.75 * s, None::<&ID2D1StrokeStyle>);

        let (pad_x, info_top) = (7.0 * s, ly + view_px + 4.0 * s);
        let coord = format!("({}, {})", view.origin_x + cx, view.origin_y + cy);
        draw_line_text(rt, dw, &coord, rf(x + pad_x, info_top, x + cw - pad_x, info_top + 15.0 * s), 10.5 * s, DWRITE_FONT_WEIGHT_SEMI_BOLD, DWRITE_TEXT_ALIGNMENT_LEADING, d2d_color(255, 255, 255, 0.92), true)?;

        let (rgb, row2_y, sw) = (view.cursor_rgb.unwrap_or([0, 0, 0]), info_top + 16.0 * s, 10.5 * s);
        let sw_rr = D2D1_ROUNDED_RECT { rect: rf(x + pad_x, row2_y + 2.0 * s, x + pad_x + sw, row2_y + 2.0 * s + sw), radiusX: 2.5 * s, radiusY: 2.5 * s };
        let sw_b = rt.CreateSolidColorBrush(&d2d_color(rgb[0], rgb[1], rgb[2], 1.0), None)?;
        let sw_r = rt.CreateSolidColorBrush(&d2d_color(255, 255, 255, 0.50), None)?;
        rt.FillRoundedRectangle(&sw_rr, &sw_b);
        rt.DrawRoundedRectangle(&sw_rr, &sw_r, 0.75 * s, None::<&ID2D1StrokeStyle>);

        let color_str = format_color(rgb, view.color_format);
        draw_line_text(rt, dw, &color_str, rf(x + pad_x + sw + 5.0 * s, row2_y, x + cw - pad_x, row2_y + 15.0 * s), 10.5 * s, DWRITE_FONT_WEIGHT_MEDIUM, DWRITE_TEXT_ALIGNMENT_LEADING, d2d_color(255, 255, 255, 0.92), true)?;
        let row3_y = row2_y + 16.0 * s;
        draw_line_text(rt, dw, "C / Shift+C / P", rf(x + pad_x, row3_y, x + cw - pad_x, row3_y + 13.0 * s), 9.0 * s, DWRITE_FONT_WEIGHT_NORMAL, DWRITE_TEXT_ALIGNMENT_LEADING, d2d_color(255, 255, 255, 0.60), false)?;
        if view.level_hint {
            draw_line_text(rt, dw, "滚轮 切换层级", rf(x + pad_x, row3_y + 13.0 * s, x + cw - pad_x, row3_y + 26.0 * s), 9.0 * s, DWRITE_FONT_WEIGHT_NORMAL, DWRITE_TEXT_ALIGNMENT_LEADING, d2d_color(255, 255, 255, 0.60), false)?;
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn draw_line_text(
    rt: &ID2D1HwndRenderTarget, dw: &IDWriteFactory, text: &str, rect: D2D_RECT_F,
    size_px: f32, weight: DWRITE_FONT_WEIGHT, align: DWRITE_TEXT_ALIGNMENT, color: D2D1_COLOR_F, tabular: bool,
) -> windows::core::Result<()> {
    let fmt = create_text_format_weight(dw, "Segoe UI", size_px, weight)?;
    let utf16: Vec<u16> = text.encode_utf16().collect();
    // SAFETY: dw 与 rt 在当前 UI 线程绘制周期内有效。
    unsafe {
        fmt.SetWordWrapping(DWRITE_WORD_WRAPPING_NO_WRAP)?;
        fmt.SetTextAlignment(align)?;
        fmt.SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_CENTER)?;
        let layout = dw.CreateTextLayout(&utf16, &fmt, (rect.right - rect.left).max(1.0), (rect.bottom - rect.top).max(1.0))?;
        if tabular && !utf16.is_empty() { apply_tabular(dw, &layout, utf16.len() as u32)?; }
        let brush = rt.CreateSolidColorBrush(&color, None)?;
        rt.DrawTextLayout(v2(rect.left, rect.top), &layout, &brush, D2D1_DRAW_TEXT_OPTIONS_CLIP);
    }
    Ok(())
}

fn apply_tabular(dw: &IDWriteFactory, layout: &IDWriteTextLayout, len: u32) -> windows::core::Result<()> {
    if len == 0 { return Ok(()); }
    // SAFETY: 挂载 DirectWrite 等宽数字 `tnum` 排版特性。
    unsafe {
        let typo = dw.CreateTypography()?;
        typo.AddFontFeature(DWRITE_FONT_FEATURE { nameTag: DWRITE_FONT_FEATURE_TAG_TABULAR_FIGURES, parameter: 1 })?;
        let _ = layout.SetTypography(&typo, DWRITE_TEXT_RANGE { startPosition: 0, length: len });
    }
    Ok(())
}

// ───────────────────────── 纯几何、像素采样与颜色格式化 ─────────────────────────

pub(super) fn sample_rgb(img: &RgbaImage, lx: i32, ly: i32) -> Option<[u8; 3]> {
    if img.width() == 0 || img.height() == 0 { return None; }
    let p = img.get_pixel(lx.clamp(0, img.width() as i32 - 1) as u32, ly.clamp(0, img.height() as i32 - 1) as u32).0;
    Some([p[0], p[1], p[2]])
}

pub(super) fn rect_from_points(a: (i32, i32), b: (i32, i32)) -> PhysicalRect {
    PhysicalRect::new(a.0.min(b.0), a.1.min(b.1), (a.0 - b.0).unsigned_abs() + 1, (a.1 - b.1).unsigned_abs() + 1)
}

pub(super) fn bounds_of_points(pts: &[[f64; 2]]) -> PhysicalRect {
    let Some(&[fx, fy]) = pts.first() else { return PhysicalRect::default() };
    let (mut x0, mut y0, mut x1, mut y1) = (fx, fy, fx, fy);
    for &[x, y] in &pts[1..] { x0 = x0.min(x); y0 = y0.min(y); x1 = x1.max(x); y1 = y1.max(y); }
    let (x, y) = (x0.floor() as i32, y0.floor() as i32);
    PhysicalRect::new(x, y, (x1.ceil() as i32 - x).max(1) as u32, (y1.ceil() as i32 - y).max(1) as u32)
}

pub(super) fn clamp_rect(r: PhysicalRect, bounds: PhysicalRect) -> PhysicalRect {
    r.intersect(&bounds).unwrap_or_else(|| PhysicalRect::new(bounds.x, bounds.y, 1, 1))
}

/// 将 RGB 颜色按 `"hex"` / `"rgb"` / `"hsl"` 格式化（与前端 `format.ts` 一致）。
pub(super) fn format_color(rgb: [u8; 3], fmt: &str) -> String {
    let [r, g, b] = rgb;
    if fmt.eq_ignore_ascii_case("rgb") { return format!("rgb({r}, {g}, {b})"); }
    if fmt.eq_ignore_ascii_case("hsl") {
        let (rn, gn, bn) = (f64::from(r) / 255.0, f64::from(g) / 255.0, f64::from(b) / 255.0);
        let (max, min) = (rn.max(gn).max(bn), rn.min(gn).min(bn));
        let l = (max + min) * 0.5;
        if (max - min).abs() < f64::EPSILON { return format!("hsl(0, 0%, {}%)", (l * 100.0).round() as i32); }
        let d = max - min;
        let s = if l > 0.5 { d / (2.0 - max - min) } else { d / (max + min) };
        let h = if (max - rn).abs() < f64::EPSILON { (gn - bn) / d + if gn < bn { 6.0 } else { 0.0 } }
        else if (max - gn).abs() < f64::EPSILON { (bn - rn) / d + 2.0 }
        else { (rn - gn) / d + 4.0 };
        return format!("hsl({}, {}%, {}%)", ((h * 60.0).round() as i32).rem_euclid(360), (s * 100.0).round() as i32, (l * 100.0).round() as i32);
    }
    format!("#{r:02X}{g:02X}{b:02X}")
}

#[derive(Clone, Copy, Debug, Default)]
pub(super) struct SnapEdges { pub left: bool, pub top: bool, pub right: bool, pub bottom: bool }
#[derive(Clone, Debug, Default)]
pub(super) struct SnapLines { pub xs: Vec<i32>, pub ys: Vec<i32> }

pub(super) fn build_snap_lines(rects: &[PhysicalRect], screen: PhysicalRect) -> SnapLines {
    let (mut xs, mut ys) = (Vec::with_capacity(rects.len() * 2 + 2), Vec::with_capacity(rects.len() * 2 + 2));
    xs.extend([screen.x, screen.right()]);
    ys.extend([screen.y, screen.bottom()]);
    for r in rects { xs.extend([r.x, r.right()]); ys.extend([r.y, r.bottom()]); }
    xs.sort_unstable(); xs.dedup(); ys.sort_unstable(); ys.dedup();
    SnapLines { xs, ys }
}

fn snap_coord(v: i32, lines: &[i32], threshold: i32) -> i32 {
    let (mut best, mut best_dist) = (v, threshold + 1);
    for &l in lines {
        let d = (l - v).abs();
        if d <= threshold && d < best_dist { (best, best_dist) = (l, d); }
    }
    best
}

pub(super) fn snap_rect(raw: PhysicalRect, edges: SnapEdges, lines: &SnapLines, threshold: i32, alt_down: bool) -> PhysicalRect {
    if alt_down || threshold <= 0 { return raw; }
    let (mut x1, mut y1, mut x2, mut y2) = (raw.x, raw.y, raw.right(), raw.bottom());
    if edges.left { x1 = snap_coord(x1, &lines.xs, threshold); }
    if edges.right { x2 = snap_coord(x2, &lines.xs, threshold); }
    if edges.top { y1 = snap_coord(y1, &lines.ys, threshold); }
    if edges.bottom { y2 = snap_coord(y2, &lines.ys, threshold); }
    PhysicalRect::new(x1, y1, (x2 - x1).max(1) as u32, (y2 - y1).max(1) as u32)
}

/// 单窗口 UIA 候选框 FIFO 缓存：`VecDeque` + `HashSet` 实现 O(1) 去重与淘汰。
#[derive(Default)]
pub(super) struct UiaWindowCache {
    order: VecDeque<PhysicalRect>,
    seen: HashSet<(i32, i32, u32, u32)>,
}

impl UiaWindowCache {
    pub(super) fn insert(&mut self, r: PhysicalRect, limit: usize) {
        if limit == 0 || !self.seen.insert((r.x, r.y, r.width, r.height)) { return; }
        if self.order.len() >= limit {
            if let Some(old) = self.order.pop_front() { self.seen.remove(&(old.x, old.y, old.width, old.height)); }
        }
        self.order.push_back(r);
    }
    pub(super) fn iter(&self) -> impl Iterator<Item = &PhysicalRect> { self.order.iter() }
}

/// 命中测试顶层窗口及其子控件（并可选融合缓存 UIA 元素），返回本屏局部物理坐标候选框（由小到大）。
pub(super) fn hit_test_window_stack(windows: &[WindowInfo], gx: i32, gy: i32, monitor_bounds: PhysicalRect) -> Vec<PhysicalRect> {
    hit_test_with_uia(windows, None, gx, gy, monitor_bounds)
}

pub(super) fn hit_test_with_uia(
    windows: &[WindowInfo],
    uia_cache: Option<&HashMap<u64, UiaWindowCache>>,
    gx: i32,
    gy: i32,
    monitor_bounds: PhysicalRect,
) -> Vec<PhysicalRect> {
    let local_screen = PhysicalRect::new(0, 0, monitor_bounds.width, monitor_bounds.height);
    let to_local = |r: &PhysicalRect| -> Option<PhysicalRect> {
        let c = r.intersect(&monitor_bounds)?;
        Some(PhysicalRect::new(c.x - monitor_bounds.x, c.y - monitor_bounds.y, c.width, c.height))
    };
    let (lx, ly) = (gx - monitor_bounds.x, gy - monitor_bounds.y);
    for w in windows {
        let Some(win_local) = to_local(&w.bounds) else { continue };
        if !win_local.contains_point(lx, ly) { continue; }
        let mut stack: Vec<PhysicalRect> = w.children.iter().filter_map(to_local)
            .filter(|c| c.contains_point(lx, ly) && c.width >= 10 && c.height >= 10 && c.area() < win_local.area())
            .collect();
        if let Some(cached) = uia_cache.and_then(|m| m.get(&w.handle.0)) {
            for r in cached.iter() {
                if let Some(local) = to_local(r) {
                    if local.contains_point(lx, ly) && local.width >= 10 && local.height >= 10 && local.area() < win_local.area() {
                        stack.push(local);
                    }
                }
            }
        }
        stack.sort_by_key(|r| (r.area(), r.x, r.y, r.width, r.height));
        stack.dedup();
        if stack.last().copied() != Some(win_local) { stack.push(win_local); }
        return stack;
    }
    if local_screen.contains_point(lx, ly) && !local_screen.is_empty() { vec![local_screen] } else { Vec::new() }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::WindowHandle;

    #[test]
    fn format_color_hex_rgb_hsl() {
        assert_eq!(format_color([255, 0, 128], "hex"), "#FF0080");
        assert_eq!(format_color([0, 122, 255], "rgb"), "rgb(0, 122, 255)");
        assert_eq!(format_color([255, 0, 0], "hsl"), "hsl(0, 100%, 50%)");
        assert_eq!(format_color([255, 0, 1], "hsl"), "hsl(0, 100%, 50%)");
        assert_eq!(format_color([128, 128, 128], "hsl"), "hsl(0, 0%, 50%)");
        assert_eq!(format_color([0, 255, 0], "hsl"), "hsl(120, 100%, 50%)");
        assert_eq!(format_color([10, 20, 30], "unknown"), "#0A141E");
    }

    #[test]
    fn snap_rect_edges_and_alt_bypass() {
        let lines = build_snap_lines(&[PhysicalRect::new(100, 200, 500, 400)], PhysicalRect::new(0, 0, 1920, 1080));
        let raw = PhysicalRect::new(104, 196, 492, 408);
        let all = SnapEdges { left: true, top: true, right: true, bottom: true };
        assert_eq!(snap_rect(raw, all, &lines, 8, false), PhysicalRect::new(100, 200, 500, 400));
        assert_eq!(snap_rect(raw, all, &lines, 8, true), raw);
    }

    #[test]
    fn hit_test_window_stack_z_order_and_children() {
        let mon = PhysicalRect::new(-1920, 0, 1920, 1080);
        let w_top = WindowInfo {
            handle: WindowHandle(1), bounds: PhysicalRect::new(-1820, 100, 800, 600), z_order: 0,
            title: "Top".into(), app_name: "app".into(), process_id: 1,
            children: vec![PhysicalRect::new(-1720, 200, 400, 300), PhysicalRect::new(-1700, 220, 120, 80)],
        };
        let w_bottom = WindowInfo {
            handle: WindowHandle(2), bounds: PhysicalRect::new(-1920, 0, 1920, 1080), z_order: 1,
            title: "Bottom".into(), app_name: "bg".into(), process_id: 2, children: Vec::new(),
        };
        assert_eq!(
            hit_test_window_stack(&[w_top, w_bottom], -1650, 250, mon),
            vec![PhysicalRect::new(220, 220, 120, 80), PhysicalRect::new(200, 200, 400, 300), PhysicalRect::new(100, 100, 800, 600)]
        );
        assert_eq!(hit_test_window_stack(&[], -100, 100, mon), vec![PhysicalRect::new(0, 0, 1920, 1080)]);
    }

    #[test]
    fn rgba_to_opaque_bgra_swaps_channels_and_sets_alpha() {
        let src = [10, 20, 30, 0, 200, 150, 100, 128];
        let mut dst = [0u8; 8];
        rgba_to_opaque_bgra(&src, &mut dst);
        assert_eq!(dst, [30, 20, 10, 255, 100, 150, 200, 255]);
        let mut short = [0u8; 6];
        rgba_to_opaque_bgra(&src, &mut short);
        assert_eq!(&short[..4], &[30, 20, 10, 255]);
    }

    #[test]
    fn uia_cache_eviction_and_post_clip_dedup() {
        let mut cache = UiaWindowCache::default();
        let (a, b, c) = (PhysicalRect::new(0, 0, 20, 20), PhysicalRect::new(0, 0, 40, 10), PhysicalRect::new(5, 5, 20, 20));
        cache.insert(a, 2); cache.insert(a, 2); cache.insert(b, 2); cache.insert(c, 2);
        let items: Vec<_> = cache.iter().copied().collect();
        assert_eq!(items, vec![b, c]);
        let mon = PhysicalRect::new(0, 0, 400, 300);
        let win = WindowInfo {
            handle: WindowHandle(9), bounds: PhysicalRect::new(0, 0, 300, 200), z_order: 0,
            title: "W".into(), app_name: "a".into(), process_id: 1,
            children: vec![PhysicalRect::new(0, 10, 40, 20), PhysicalRect::new(0, 10, 20, 40), PhysicalRect::new(0, 10, 40, 20)],
        };
        let mut map = HashMap::new();
        let mut wc = UiaWindowCache::default();
        wc.insert(PhysicalRect::new(-15, 10, 20, 30), 8); // 裁剪后宽 5px（含光标），须被过滤
        wc.insert(PhysicalRect::new(0, 10, 40, 20), 8);   // 与 child 重复，须合并去重
        map.insert(9, wc);
        let hit = hit_test_with_uia(&[win], Some(&map), 2, 15, mon);
        assert_eq!(hit, vec![PhysicalRect::new(0, 10, 20, 40), PhysicalRect::new(0, 10, 40, 20), PhysicalRect::new(0, 0, 300, 200)]);
    }
}
