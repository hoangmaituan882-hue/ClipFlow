//! 原生剪贴板拖拽影子（替代 `clip-ghost` WebView2 窗口）。
//!
//! 复用 [`LayeredSurface`] 与 Direct2D / DirectWrite 在 UI 线程直接绘制拖拽卡片与多选叠放（Pile），
//! 拖拽跟随期间零 WebView2 进程、零 IPC 往返，悬停目标输入框时经 UI 线程 16ms `WM_TIMER` 平滑缩放。

use std::borrow::Cow;
use std::cell::{Cell, RefCell};
use std::fs;
use std::mem::ManuallyDrop;
use std::num::NonZeroU64;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Instant;

use serde_json::Value;
use windows::core::Interface;
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::Graphics::Direct2D::Common::{D2D1_COLOR_F, D2D_RECT_F};
use windows::Win32::Graphics::Direct2D::{
    ID2D1DCRenderTarget, ID2D1Geometry, ID2D1SolidColorBrush, ID2D1StrokeStyle,
    D2D1_ANTIALIAS_MODE_PER_PRIMITIVE, D2D1_BITMAP_INTERPOLATION_MODE_LINEAR,
    D2D1_DRAW_TEXT_OPTIONS_CLIP, D2D1_LAYER_OPTIONS_NONE, D2D1_LAYER_PARAMETERS, D2D1_ROUNDED_RECT,
};
use windows::Win32::Graphics::DirectWrite::{
    IDWriteFactory, DWRITE_FONT_WEIGHT, DWRITE_FONT_WEIGHT_BOLD, DWRITE_FONT_WEIGHT_NORMAL,
    DWRITE_FONT_WEIGHT_SEMI_BOLD, DWRITE_LINE_SPACING_METHOD_UNIFORM,
    DWRITE_PARAGRAPH_ALIGNMENT_CENTER, DWRITE_PARAGRAPH_ALIGNMENT_NEAR, DWRITE_TEXT_ALIGNMENT,
    DWRITE_TEXT_ALIGNMENT_CENTER, DWRITE_TEXT_ALIGNMENT_LEADING, DWRITE_TEXT_ALIGNMENT_TRAILING,
    DWRITE_TEXT_METRICS, DWRITE_TRIMMING, DWRITE_TRIMMING_GRANULARITY_CHARACTER,
    DWRITE_WORD_WRAPPING_EMERGENCY_BREAK, DWRITE_WORD_WRAPPING_NO_WRAP,
};
use windows::Win32::UI::WindowsAndMessaging::{DefWindowProcW, PostMessageW, WM_APP, WM_NCDESTROY};
use windows_numerics::{Matrix3x2, Vector2};

use super::native_hud::{
    create_bgra_bitmap, create_text_format, create_text_format_weight, d2d_color,
    draw_soft_shadow_rrect, parse_hex_rgb, rgba_to_premul_bgra, system_accent_rgb, with_d2d,
    LayeredSurface,
};
use super::util::hwnd as to_hwnd;
use crate::error::AppResult;

const CANVAS_W: f32 = 332.0;
const CANVAS_H: f32 = 336.0;
const PAD: f32 = 40.0;
const CARD_SIZE: f32 = 232.0;
const CARD_RADIUS: f32 = 16.0;
const HEADER_H: f32 = 34.0;
const PILE_SCALE: f32 = 0.55;
const MAX_PILE_CARDS: usize = 4;
const SCALE_NORMAL: f32 = 1.0;
const SCALE_OVER: f32 = 0.42;
const ANIM_DURATION_MS: f32 = 200.0;
const ANIM_TIMER_ID: usize = 1;
const ANIM_INTERVAL_MS: u32 = 16;
const WM_APP_END: u32 = WM_APP + 1;
const MAX_IMAGE_BYTES: u64 = 15 * 1024 * 1024;
const MAX_GIF_DECODE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_GIF_DIM: u32 = 16384;
const MAX_IMAGE_DIM: u32 = 420;
const MAX_PREVIEW_LINES: usize = 7;
const MAX_PREVIEW_CHARS: usize = 280;
const BODY_LINE_HEIGHT: f32 = 19.0;
const CARD_RECT: D2D_RECT_F = rect(0.0, 0.0, CARD_SIZE, CARD_SIZE);
const BODY_RECT: D2D_RECT_F = rect(0.0, HEADER_H, CARD_SIZE, CARD_SIZE);
const CARD_CENTER: Vector2 = Vector2 { X: CARD_SIZE * 0.5, Y: CARD_SIZE * 0.5 };
const CHAR_TRIM: DWRITE_TRIMMING = DWRITE_TRIMMING { granularity: DWRITE_TRIMMING_GRANULARITY_CHARACTER, delimiter: 0, delimiterCount: 0 };

static VISIBLE: AtomicBool = AtomicBool::new(false);
static GHOST_HWND: AtomicU64 = AtomicU64::new(0);
static LIVE_BYTES: AtomicU64 = AtomicU64::new(0);
static GHOST_GEN: AtomicU64 = AtomicU64::new(0);

const fn rect(left: f32, top: f32, right: f32, bottom: f32) -> D2D_RECT_F { D2D_RECT_F { left, top, right, bottom } }
const fn rrect(r: D2D_RECT_F, radius: f32) -> D2D1_ROUNDED_RECT { D2D1_ROUNDED_RECT { rect: r, radiusX: radius, radiusY: radius } }

struct CardBitmap { width: u32, height: u32, bgra: Vec<u8> }
struct Anim { over: bool, cur: f32, from: f32, to: f32, started: Option<Instant> }
impl Default for Anim {
    fn default() -> Self { Self { over: false, cur: SCALE_NORMAL, from: SCALE_NORMAL, to: SCALE_NORMAL, started: None } }
}
struct GhostCard {
    kind: String, is_gif: bool, preview: String, files: Vec<String>, source_app: Option<String>,
    char_count: Option<i64>, width: Option<i64>, height: Option<i64>, tint: (u8, u8, u8), bitmap: Option<CardBitmap>,
}
struct GhostState {
    surface: LayeredSurface, cards: Vec<GhostCard>, total_count: usize, grab: (f32, f32),
    scale: f32, dark: bool, anim: Anim, accent_rgb: (u8, u8, u8),
}
struct LineStyle<'a> { family: &'a str, size: f32, weight: DWRITE_FONT_WEIGHT, align: DWRITE_TEXT_ALIGNMENT, color: D2D1_COLOR_F }

thread_local! {
    static GHOST: RefCell<Option<GhostState>> = const { RefCell::new(None) };
    static IN_USE: Cell<bool> = const { Cell::new(false) };
}

/// 独占取出 `GHOST` 槽位的 RAII 守卫：在 Win32 调用期间不持有 `RefCell` 借用，退出或 unwind 时自动归还。
struct GhostSlotGuard {
    state: Option<GhostState>,
}

impl Drop for GhostSlotGuard {
    fn drop(&mut self) {
        let state = self.state.take();
        let _ = GHOST.try_with(|slot| {
            if let Ok(mut g) = slot.try_borrow_mut() {
                *g = state;
            }
        });
        let _ = IN_USE.try_with(|flag| flag.set(false));
    }
}

fn take_ghost_slot() -> Option<GhostSlotGuard> {
    if IN_USE.with(Cell::get) {
        return None;
    }
    let state = GHOST.with(|slot| slot.try_borrow_mut().ok().map(|mut g| g.take()))?;
    IN_USE.with(|flag| flag.set(true));
    Some(GhostSlotGuard { state })
}

fn hide_state(st: &mut GhostState) -> bool {
    let was_visible = st.surface.is_visible();
    st.cards.clear();
    st.total_count = 0;
    st.anim = Anim::default();
    st.surface.kill_timer(ANIM_TIMER_ID);
    st.surface.set_capturable(false);
    st.surface.hide();
    LIVE_BYTES.store(0, Ordering::Relaxed);
    VISIBLE.store(false, Ordering::Release);
    was_visible
}

/// 启动原生拖拽影子：解析卡片、绘制首帧并按物理坐标 `pos` 置顶无焦点显示，返回分层 HWND 句柄。须在 UI 线程调用。
pub fn start(items: &Value, grab: (f64, f64), pos: (i32, i32), scale: f64, dark: bool, data_dir: &Path) -> Option<u64> {
    let arr = items.as_array()?;
    if arr.is_empty() {
        let _ = end();
        return None;
    }
    let total_count = arr.len();
    let cards: Vec<GhostCard> = arr.iter().take(MAX_PILE_CARDS).map(|v| parse_card(v, data_dir)).collect();
    let dpi = if scale.is_finite() { (scale as f32).clamp(0.5, 4.0) } else { 1.0 };
    let grab_f = (if grab.0.is_finite() { grab.0 as f32 } else { 0.0 }, if grab.1.is_finite() { grab.1 as f32 } else { 0.0 });
    let (phys_w, phys_h) = ((CANVAS_W * dpi).round().max(1.0) as u32, (CANVAS_H * dpi).round().max(1.0) as u32);
    let accent = system_accent_rgb();

    let mut guard = take_ghost_slot()?;
    GHOST_GEN.fetch_add(1, Ordering::SeqCst);
    if guard.state.is_none() {
        let surface = LayeredSurface::new_with_proc("clip-ghost", false, Some(ghost_wnd_proc), Some(on_timer))
            .map_err(|e| tracing::warn!("创建原生拖拽影子表面失败：{e}"))
            .ok()?;
        GHOST_HWND.store(surface.hwnd_u64(), Ordering::Release);
        guard.state = Some(GhostState {
            surface, cards: Vec::new(), total_count: 0, grab: (0.0, 0.0),
            scale: dpi, dark, anim: Anim::default(), accent_rgb: accent,
        });
    }
    let st = guard.state.as_mut()?;
    st.surface.kill_timer(ANIM_TIMER_ID);
    if let Err(e) = st.surface.resize_dib(phys_w, phys_h) {
        tracing::warn!("分配原生拖拽影子 DIB 失败：{e}");
        hide_state(st);
        return None;
    }
    LIVE_BYTES.store(u64::from(phys_w) * u64::from(phys_h) * 4, Ordering::Relaxed);
    (st.cards, st.total_count, st.grab, st.scale, st.dark, st.anim, st.accent_rgb) =
        (cards, total_count, grab_f, dpi, dark, Anim::default(), accent);
    if let Err(e) = render_state(st) {
        tracing::warn!("绘制原生拖拽影子失败：{e}");
        hide_state(st);
        return None;
    }
    if let Err(e) = st.surface.present(pos.0, pos.1, 255) {
        tracing::warn!("提交原生拖拽影子失败：{e}");
        hide_state(st);
        return None;
    }
    st.surface.set_capturable(true);
    st.surface.show_no_activate();
    VISIBLE.store(true, Ordering::Release);
    Some(st.surface.hwnd_u64())
}

/// 切换鼠标是否悬停在可输入目标上：平滑在 `1.0 ↔ 0.42` 之间缩放并切换强调色描边。须在 UI 线程调用。
pub fn set_target(over: bool) {
    let Some(mut guard) = take_ghost_slot() else { return };
    let Some(st) = guard.state.as_mut() else { return };
    if !st.surface.is_visible() || st.anim.over == over { return; }
    st.anim = Anim {
        over,
        cur: st.anim.cur,
        from: st.anim.cur,
        to: if over { SCALE_OVER } else { SCALE_NORMAL },
        started: Some(Instant::now()),
    };
    if render_state(st).is_ok() {
        let _ = LayeredSurface::present_in_place(&st.surface, 255);
    }
    st.surface.set_timer(ANIM_TIMER_ID, ANIM_INTERVAL_MS);
}

/// 隐藏原生拖拽影子并释放 DIB 与解码图像缓冲（支持跨线程或重入时经 `WM_APP_END` 安全回退）。
pub fn end() -> bool {
    if let Some(mut guard) = take_ghost_slot() {
        if let Some(st) = guard.state.as_mut() {
            return hide_state(st);
        }
        drop(guard);
    }
    let gen = GHOST_GEN.load(Ordering::SeqCst) as usize;
    let was = VISIBLE.swap(false, Ordering::SeqCst);
    let raw = GHOST_HWND.load(Ordering::Acquire);
    if raw != 0 {
        // SAFETY: 向本进程原生拖拽影子窗口异步投递自定义隐藏消息，携带代际防误关新会话。
        let _ = unsafe { PostMessageW(Some(to_hwnd(raw)), WM_APP_END, WPARAM(gen), LPARAM(0)) };
    }
    was
}

/// 原生拖拽影子当前是否可见（跨线程安全查询）。
pub fn is_visible() -> bool { VISIBLE.load(Ordering::Acquire) }
/// 原生拖拽影子当前活跃 DIB 像素字节数（任意线程可读，隐藏为 0）。
pub fn memory_bytes() -> u64 { LIVE_BYTES.load(Ordering::Relaxed) }

unsafe extern "system" fn ghost_wnd_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match msg {
        WM_APP_END => {
            if (GHOST_GEN.load(Ordering::SeqCst) as usize) == wparam.0 {
                if let Some(mut guard) = take_ghost_slot() {
                    if let Some(st) = guard.state.as_mut() {
                        hide_state(st);
                    }
                } else {
                    // SAFETY: 当前 UI 线程正持有状态槽，重投 WM_APP_END 待当前调用退出后隐藏。
                    let _ = unsafe { PostMessageW(Some(hwnd), WM_APP_END, wparam, LPARAM(0)) };
                }
            }
            LRESULT(0)
        }
        WM_NCDESTROY => {
            GHOST_HWND.store(0, Ordering::Release);
            LIVE_BYTES.store(0, Ordering::Relaxed);
            VISIBLE.store(false, Ordering::Release);
            // SAFETY: 转发至默认窗口过程。
            unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
        }
        // SAFETY: 转发至默认窗口过程。
        _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
    }
}

fn on_timer(_hwnd: HWND, id: usize) {
    if id != ANIM_TIMER_ID { return; }
    let Some(mut guard) = take_ghost_slot() else { return };
    let Some(st) = guard.state.as_mut() else { return };
    let (Some(started), true) = (st.anim.started, st.surface.is_visible()) else {
        st.surface.kill_timer(ANIM_TIMER_ID);
        st.anim.started = None;
        return;
    };
    let t = (started.elapsed().as_secs_f32() * 1000.0 / ANIM_DURATION_MS).clamp(0.0, 1.0);
    let ease = 1.0 - (1.0 - t).powi(3);
    let next = st.anim.from + (st.anim.to - st.anim.from) * ease;
    let settled = t >= 1.0 || (next - st.anim.to).abs() < 0.001;
    st.anim.cur = if settled { st.anim.to } else { next };
    if settled {
        st.anim.started = None;
        st.surface.kill_timer(ANIM_TIMER_ID);
    }
    if render_state(st).is_ok() {
        let _ = LayeredSurface::present_in_place(&st.surface, 255);
    }
}

// ───────────────────────── 数据解析与安全读图 ─────────────────────────

fn str_field(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(ToOwned::to_owned)
}

fn parse_card(v: &Value, data_dir: &Path) -> GhostCard {
    let kind = str_field(v, "type").unwrap_or_else(|| "text".into());
    let preview = v.get("preview").and_then(Value::as_str).unwrap_or_default().to_string();
    let files: Vec<String> = v
        .get("files")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(ToOwned::to_owned).collect())
        .unwrap_or_default();
    let is_gif = kind == "files" && files.len() == 1 && files.first().is_some_and(|p| p.to_ascii_lowercase().ends_with(".gif"));
    let tint = str_field(v, "ghostTint").and_then(|s| parse_hex_rgb(&s)).unwrap_or_else(|| default_tint(&kind, is_gif));
    let bitmap = (kind == "image" || is_gif).then(|| {
        str_field(v, "thumbPath").as_deref().and_then(|rel| load_card_bitmap(data_dir, rel))
            .or_else(|| str_field(v, "filePath").as_deref().and_then(|rel| load_card_bitmap(data_dir, rel)))
    }).flatten();
    GhostCard {
        kind, is_gif, preview, files, tint, bitmap,
        source_app: str_field(v, "sourceApp"),
        char_count: v.get("charCount").and_then(Value::as_i64),
        width: v.get("width").and_then(Value::as_i64),
        height: v.get("height").and_then(Value::as_i64),
    }
}

fn default_tint(kind: &str, is_gif: bool) -> (u8, u8, u8) {
    if is_gif { return (0, 165, 181); }
    match kind {
        "image" => (255, 45, 85),
        "link" => (0, 122, 255),
        "files" => (175, 82, 222),
        "otp" => (52, 199, 89),
        _ => (255, 149, 0),
    }
}

fn safe_join(data_dir: &Path, rel: &str) -> Option<PathBuf> {
    let mut clean = PathBuf::new();
    for comp in Path::new(rel).components() {
        match comp {
            Component::Normal(part) => clean.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    (!clean.as_os_str().is_empty()).then(|| data_dir.join(clean))
}

fn load_card_bitmap(data_dir: &Path, rel: &str) -> Option<CardBitmap> {
    let path = safe_join(data_dir, rel)?;
    let canon_root = fs::canonicalize(data_dir).ok()?;
    let canon_path = fs::canonicalize(&path).ok()?;
    if !canon_path.starts_with(&canon_root) { return None; }
    let meta = fs::metadata(&canon_path).ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_IMAGE_BYTES { return None; }
    let is_gif_file = canon_path.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("gif"));
    let img = if is_gif_file { decode_gif_first_frame(&canon_path)? } else { image::open(&canon_path).ok()? };
    if img.width() == 0 || img.height() == 0 { return None; }
    let resized = if img.width() > MAX_IMAGE_DIM || img.height() > MAX_IMAGE_DIM {
        img.thumbnail(MAX_IMAGE_DIM, MAX_IMAGE_DIM)
    } else {
        img
    };
    let rgba = resized.to_rgba8();
    let (w, h) = (rgba.width(), rgba.height());
    let mut bgra = vec![0u8; (w as usize).checked_mul(h as usize)?.checked_mul(4)?];
    rgba_to_premul_bgra(rgba.as_raw(), &mut bgra);
    Some(CardBitmap { width: w, height: h, bgra })
}

fn decode_gif_first_frame(path: &Path) -> Option<image::DynamicImage> {
    let file = fs::File::open(path).ok()?;
    let mut opts = gif::DecodeOptions::new();
    opts.set_color_output(gif::ColorOutput::RGBA);
    if let Some(limit) = NonZeroU64::new(MAX_GIF_DECODE_BYTES) {
        opts.set_memory_limit(gif::MemoryLimit::Bytes(limit));
    }
    let mut decoder = opts.read_info(file).ok()?;
    let (screen_w, screen_h) = (u32::from(decoder.width()), u32::from(decoder.height()));
    if screen_w == 0 || screen_h == 0 || screen_w > MAX_GIF_DIM || screen_h > MAX_GIF_DIM { return None; }
    let canvas_bytes = (screen_w as usize).checked_mul(screen_h as usize)?.checked_mul(4)?;
    if canvas_bytes as u64 > MAX_GIF_DECODE_BYTES { return None; }
    let frame = decoder.read_next_frame().ok()??;
    let (fw, fh) = (u32::from(frame.width), u32::from(frame.height));
    if fw == 0 || fh == 0 || fw > MAX_GIF_DIM || fh > MAX_GIF_DIM { return None; }
    let expected_src = (fw as usize).checked_mul(fh as usize)?.checked_mul(4)?;
    if frame.buffer.len() < expected_src { return None; }
    let (left, top) = (u32::from(frame.left), u32::from(frame.top));
    let rgba = if left == 0 && top == 0 && fw == screen_w && fh == screen_h {
        frame.buffer[..expected_src].to_vec()
    } else {
        composite_gif_frame((screen_w, screen_h), (left, top), (fw, fh), &frame.buffer[..expected_src])?
    };
    Some(image::DynamicImage::ImageRgba8(image::RgbaImage::from_raw(screen_w, screen_h, rgba)?))
}

fn composite_gif_frame(screen: (u32, u32), offset: (u32, u32), frame_size: (u32, u32), src: &[u8]) -> Option<Vec<u8>> {
    let ((screen_w, screen_h), (left, top), (fw, fh)) = (screen, offset, frame_size);
    let canvas_bytes = (screen_w as usize).checked_mul(screen_h as usize)?.checked_mul(4)?;
    let mut canvas = vec![0u8; canvas_bytes];
    if left < screen_w && top < screen_h {
        let copy_w = fw.min(screen_w - left) as usize;
        let copy_h = fh.min(screen_h - top) as usize;
        let (sw, fwu, lx, ty) = (screen_w as usize, fw as usize, left as usize, top as usize);
        let row_bytes = copy_w.checked_mul(4)?;
        for row in 0..copy_h {
            let src_off = row * fwu * 4;
            let dst_off = ((ty + row) * sw + lx) * 4;
            canvas[dst_off..dst_off + row_bytes].copy_from_slice(&src[src_off..src_off + row_bytes]);
        }
    }
    Some(canvas)
}

// ───────────────────────── Direct2D / DirectWrite 绘制 ─────────────────────────

fn solid(rt: &ID2D1DCRenderTarget, color: D2D1_COLOR_F) -> windows::core::Result<ID2D1SolidColorBrush> {
    // SAFETY: 仅在 with_d2d BeginDraw 内调用。
    unsafe { rt.CreateSolidColorBrush(&color, None) }
}

fn render_state(st: &GhostState) -> AppResult<()> {
    with_d2d(&st.surface, |rt, dw| {
        let pivot = Vector2 { X: PAD + st.grab.0, Y: PAD + st.grab.1 };
        let base_xf = Matrix3x2::scale_around(st.anim.cur, st.anim.cur, pivot) * Matrix3x2::scale(st.scale, st.scale);

        if st.total_count > 1 {
            // 多选叠放：0.55× 缩放锚定 (PAD, PAD)，由底到顶绘制后方 3 张（+9° / -7° / +5°）与顶卡（-2°）
            let pile_xf = |deg: f32| Matrix3x2::rotation_around(deg, CARD_CENTER) * Matrix3x2::scale(PILE_SCALE, PILE_SCALE) * Matrix3x2::translation(PAD, PAD);
            for &(idx, deg) in &[(3usize, 9.0f32), (2, -7.0), (1, 5.0)] {
                if let Some(card) = st.cards.get(idx) {
                    draw_card(rt, dw, card, pile_xf(deg) * base_xf, st, true)?;
                }
            }
            if let Some(top) = st.cards.first() {
                draw_card(rt, dw, top, pile_xf(-2.0) * base_xf, st, true)?;
            }
            draw_count_badge(rt, dw, st.total_count, base_xf)?;
        } else if let Some(top) = st.cards.first() {
            let xf = Matrix3x2::rotation_around(-2.0, CARD_CENTER) * Matrix3x2::translation(PAD, PAD) * base_xf;
            draw_card(rt, dw, top, xf, st, false)?;
        }
        Ok(())
    })
}

fn draw_card(rt: &ID2D1DCRenderTarget, dw: &IDWriteFactory, card: &GhostCard, xf: Matrix3x2, st: &GhostState, pile: bool) -> windows::core::Result<()> {
    // SAFETY: rt 在 BeginDraw 内。
    unsafe { rt.SetTransform(&xf); }
    let (sh_y, sh_blur, sh_alpha) = if st.anim.over { (4.0, 10.0, 0.28) } else if pile { (10.0, 22.0, 0.28) } else { (10.0, 18.0, 0.26) };
    draw_soft_shadow_rrect(rt, CARD_RECT, CARD_RADIUS, sh_y, sh_blur, sh_alpha)?;

    let card_rr = rrect(CARD_RECT, CARD_RADIUS);
    // SAFETY: 圆角几何遮罩层裁剪卡片内部内容；PopLayer 后手动释放 ManuallyDrop 防止 COM 泄漏。
    let factory = unsafe { rt.GetFactory()? };
    let mask_geom: ID2D1Geometry = unsafe { factory.CreateRoundedRectangleGeometry(&card_rr)? }.cast()?;
    let layer = unsafe { rt.CreateLayer(None)? };
    let layer_params = D2D1_LAYER_PARAMETERS {
        contentBounds: CARD_RECT,
        geometricMask: ManuallyDrop::new(Some(mask_geom)),
        maskAntialiasMode: D2D1_ANTIALIAS_MODE_PER_PRIMITIVE,
        maskTransform: Matrix3x2::identity(),
        opacity: 1.0,
        opacityBrush: ManuallyDrop::new(None),
        layerOptions: D2D1_LAYER_OPTIONS_NONE,
    };
    unsafe { rt.PushLayer(&layer_params, &layer); }
    let inner_res = draw_card_interior(rt, dw, card, st.dark);
    unsafe { rt.PopLayer(); }
    let _ = ManuallyDrop::into_inner(layer_params.geometricMask);
    let _ = ManuallyDrop::into_inner(layer_params.opacityBrush);
    inner_res?;

    let (stroke_c, stroke_w) = if st.anim.over {
        let (r, g, b) = st.accent_rgb;
        (d2d_color(r, g, b, 1.0), 2.0)
    } else if st.dark {
        (d2d_color(255, 255, 255, 0.14), 0.75)
    } else {
        (d2d_color(0, 0, 0, 0.12), 0.75)
    };
    let border = solid(rt, stroke_c)?;
    // SAFETY: rt 在 BeginDraw 内。
    unsafe { rt.DrawRoundedRectangle(&card_rr, &border, stroke_w, None::<&ID2D1StrokeStyle>); }
    Ok(())
}

fn draw_card_interior(rt: &ID2D1DCRenderTarget, dw: &IDWriteFactory, card: &GhostCard, dark: bool) -> windows::core::Result<()> {
    let swatch = (card.kind == "color").then(|| parse_hex_rgb(&card.preview)).flatten();
    let bg_c = match swatch {
        Some((r, g, b)) => d2d_color(r, g, b, 1.0),
        None if dark => d2d_color(0x23, 0x23, 0x27, 1.0),
        None => d2d_color(0xFF, 0xFF, 0xFF, 1.0),
    };
    let bg = solid(rt, bg_c)?;
    // SAFETY: rt 在 BeginDraw 内。
    unsafe { rt.FillRectangle(&CARD_RECT, &bg); }

    let (hdr_bg, hdr_fg, hdr_sub) = match swatch {
        Some((r, g, b)) if is_light_rgb(r, g, b) => (d2d_color(0, 0, 0, 0.10), d2d_color(0, 0, 0, 0.85), d2d_color(0, 0, 0, 0.65)),
        Some(_) => (d2d_color(0, 0, 0, 0.14), d2d_color(255, 255, 255, 0.95), d2d_color(255, 255, 255, 0.78)),
        None => {
            let (r, g, b) = card.tint;
            (d2d_color(r, g, b, 1.0), d2d_color(255, 255, 255, 0.98), d2d_color(255, 255, 255, 0.84))
        }
    };
    let hdr_brush = solid(rt, hdr_bg)?;
    // SAFETY: rt 在 BeginDraw 内。
    unsafe { rt.FillRectangle(&rect(0.0, 0.0, CARD_SIZE, HEADER_H), &hdr_brush); }

    let type_st = LineStyle { family: "Segoe UI", size: 12.5, weight: DWRITE_FONT_WEIGHT_SEMI_BOLD, align: DWRITE_TEXT_ALIGNMENT_LEADING, color: hdr_fg };
    let label = type_display_label(&card.kind, card.is_gif);
    draw_single_line(rt, dw, &label, &type_st, rect(12.0, 0.0, 74.0, HEADER_H))?;
    if let Some(app) = card.source_app.as_deref() {
        let app_st = LineStyle { family: "Segoe UI", size: 11.0, weight: DWRITE_FONT_WEIGHT_NORMAL, align: DWRITE_TEXT_ALIGNMENT_TRAILING, color: hdr_sub };
        draw_single_line(rt, dw, app, &app_st, rect(78.0, 0.0, CARD_SIZE - 12.0, HEADER_H))?;
    }

    if let Some((r, g, b)) = swatch {
        let fg = if is_light_rgb(r, g, b) { d2d_color(0, 0, 0, 0.86) } else { d2d_color(255, 255, 255, 0.96) };
        let st = LineStyle { family: "Consolas", size: 20.0, weight: DWRITE_FONT_WEIGHT_BOLD, align: DWRITE_TEXT_ALIGNMENT_CENTER, color: fg };
        return draw_single_line(rt, dw, card.preview.trim(), &st, BODY_RECT);
    }
    if let Some(bmp_data) = card.bitmap.as_ref() {
        return draw_image_body(rt, dw, bmp_data, card, dark);
    }
    draw_text_body(rt, dw, card, dark)
}

fn draw_image_body(rt: &ID2D1DCRenderTarget, dw: &IDWriteFactory, bmp_data: &CardBitmap, card: &GhostCard, dark: bool) -> windows::core::Result<()> {
    let bg = solid(rt, if dark { d2d_color(0x1D, 0x1D, 0x1D, 1.0) } else { d2d_color(0xF2, 0xF2, 0xF5, 1.0) })?;
    let bmp = create_bgra_bitmap(rt, bmp_data.width, bmp_data.height, &bmp_data.bgra)?;
    let src = cover_src_rect(bmp_data.width as f32, bmp_data.height as f32, CARD_SIZE, CARD_SIZE - HEADER_H);
    // SAFETY: bmp 由当前 rt 创建，src/dst 均合法。
    unsafe {
        rt.FillRectangle(&BODY_RECT, &bg);
        rt.DrawBitmap(&bmp, Some(&BODY_RECT), 1.0, D2D1_BITMAP_INTERPOLATION_MODE_LINEAR, Some(&src));
    }
    if let (Some(w), Some(h)) = (card.width, card.height) {
        if w > 0 && h > 0 {
            let pill = rrect(rect(70.0, CARD_SIZE - 28.0, CARD_SIZE - 70.0, CARD_SIZE - 10.0), 9.0);
            let pb = solid(rt, d2d_color(0, 0, 0, 0.56))?;
            // SAFETY: rt 在 BeginDraw 内。
            unsafe { rt.FillRoundedRectangle(&pill, &pb); }
            let st = LineStyle { family: "Segoe UI", size: 11.0, weight: DWRITE_FONT_WEIGHT_SEMI_BOLD, align: DWRITE_TEXT_ALIGNMENT_CENTER, color: d2d_color(255, 255, 255, 0.90) };
            draw_single_line(rt, dw, &format!("{w} × {h}"), &st, pill.rect)?;
        }
    }
    Ok(())
}

fn draw_text_body(rt: &ID2D1DCRenderTarget, dw: &IDWriteFactory, card: &GhostCard, dark: bool) -> windows::core::Result<()> {
    let text_c = if dark { d2d_color(0xEC, 0xEC, 0xEF, 1.0) } else { d2d_color(0x1D, 0x1D, 0x1F, 1.0) };
    let muted_c = if dark { d2d_color(255, 255, 255, 0.48) } else { d2d_color(0, 0, 0, 0.45) };

    let body_text = format_body_text(card);
    if !body_text.is_empty() {
        if card.kind == "otp" && body_text.chars().count() <= 12 {
            let st = LineStyle { family: "Consolas", size: 26.0, weight: DWRITE_FONT_WEIGHT_BOLD, align: DWRITE_TEXT_ALIGNMENT_CENTER, color: text_c };
            draw_single_line(rt, dw, &body_text, &st, BODY_RECT)?;
        } else {
            let fmt = create_text_format_weight(dw, "Segoe UI", 13.0, DWRITE_FONT_WEIGHT_NORMAL)?;
            let wide: Vec<u16> = clamp_preview_text(&body_text).encode_utf16().collect();
            let brush = solid(rt, text_c)?;
            // SAFETY: fmt / dw / rt 均在当前 UI 线程 BeginDraw 内有效。
            unsafe {
                fmt.SetWordWrapping(DWRITE_WORD_WRAPPING_EMERGENCY_BREAK)?;
                fmt.SetTextAlignment(DWRITE_TEXT_ALIGNMENT_LEADING)?;
                fmt.SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_NEAR)?;
                fmt.SetLineSpacing(DWRITE_LINE_SPACING_METHOD_UNIFORM, BODY_LINE_HEIGHT, 14.5)?;
                let ellipsis = dw.CreateEllipsisTrimmingSign(&fmt)?;
                fmt.SetTrimming(&CHAR_TRIM, &ellipsis)?;
                let layout = dw.CreateTextLayout(&wide, &fmt, CARD_SIZE - 28.0, BODY_LINE_HEIGHT * MAX_PREVIEW_LINES as f32)?;
                rt.DrawTextLayout(Vector2 { X: 14.0, Y: HEADER_H + 12.0 }, &layout, &brush, D2D1_DRAW_TEXT_OPTIONS_CLIP);
            }
        }
    }
    if let Some(footer) = footer_detail(card) {
        let st = LineStyle { family: "Segoe UI", size: 11.0, weight: DWRITE_FONT_WEIGHT_NORMAL, align: DWRITE_TEXT_ALIGNMENT_CENTER, color: muted_c };
        draw_single_line(rt, dw, &footer, &st, rect(12.0, CARD_SIZE - 28.0, CARD_SIZE - 12.0, CARD_SIZE - 8.0))?;
    }
    Ok(())
}

fn draw_count_badge(rt: &ID2D1DCRenderTarget, dw: &IDWriteFactory, count: usize, base_xf: Matrix3x2) -> windows::core::Result<()> {
    // SAFETY: rt 在 BeginDraw 内。
    unsafe { rt.SetTransform(&base_xf); }
    let wide: Vec<u16> = count.to_string().encode_utf16().collect();
    let fmt = create_text_format(dw, "Segoe UI", 13.0, true)?;
    let mut metrics = DWRITE_TEXT_METRICS::default();
    // SAFETY: fmt / dw 有效。
    unsafe {
        fmt.SetWordWrapping(DWRITE_WORD_WRAPPING_NO_WRAP)?;
        fmt.SetTextAlignment(DWRITE_TEXT_ALIGNMENT_CENTER)?;
        fmt.SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_CENTER)?;
        dw.CreateTextLayout(&wide, &fmt, 120.0, 24.0)?.GetMetrics(&mut metrics)?;
    }
    let pill_w = (metrics.width + 14.0).max(24.0);
    let badge = rect(PAD + 114.0, PAD - 11.0, PAD + 114.0 + pill_w, PAD + 13.0);
    draw_soft_shadow_rrect(rt, badge, 12.0, 2.0, 6.0, 0.30)?;
    let (bg, fg) = (solid(rt, d2d_color(0xFF, 0x3B, 0x30, 1.0))?, solid(rt, d2d_color(0xFF, 0xFF, 0xFF, 1.0))?);
    // SAFETY: rt 在 BeginDraw 内。
    unsafe {
        rt.FillRoundedRectangle(&rrect(badge, 12.0), &bg);
        let centered = dw.CreateTextLayout(&wide, &fmt, pill_w, 24.0)?;
        rt.DrawTextLayout(Vector2 { X: badge.left, Y: badge.top - 0.5 }, &centered, &fg, D2D1_DRAW_TEXT_OPTIONS_CLIP);
    }
    Ok(())
}

fn draw_single_line(rt: &ID2D1DCRenderTarget, dw: &IDWriteFactory, text: &str, style: &LineStyle<'_>, box_rect: D2D_RECT_F) -> windows::core::Result<()> {
    let (w, h) = ((box_rect.right - box_rect.left).max(1.0), (box_rect.bottom - box_rect.top).max(1.0));
    let fmt = create_text_format_weight(dw, style.family, style.size, style.weight)?;
    let wide: Vec<u16> = text.encode_utf16().collect();
    let brush = solid(rt, style.color)?;
    // SAFETY: fmt / dw / rt 均在当前 UI 线程 BeginDraw 内有效。
    unsafe {
        fmt.SetWordWrapping(DWRITE_WORD_WRAPPING_NO_WRAP)?;
        fmt.SetTextAlignment(style.align)?;
        fmt.SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_CENTER)?;
        let ellipsis = dw.CreateEllipsisTrimmingSign(&fmt)?;
        fmt.SetTrimming(&CHAR_TRIM, &ellipsis)?;
        let layout = dw.CreateTextLayout(&wide, &fmt, w, h)?;
        rt.DrawTextLayout(Vector2 { X: box_rect.left, Y: box_rect.top }, &layout, &brush, D2D1_DRAW_TEXT_OPTIONS_CLIP);
    }
    Ok(())
}

// ───────────────────────── 文本与几何纯计算工具 ─────────────────────────

fn type_display_label(kind: &str, is_gif: bool) -> Cow<'static, str> {
    if is_gif { return Cow::Borrowed("GIF"); }
    let raw = match kind { "image" => "图片", "link" => "链接", "files" => "文件", "color" => "颜色", "otp" => "验证码", _ => "文本" };
    crate::i18n::localize(raw)
}

fn format_body_text(card: &GhostCard) -> String {
    if card.kind == "files" && !card.files.is_empty() {
        let mut out = card.files.iter().take(6).map(|p| p.rsplit(['/', '\\']).next().unwrap_or(p.as_str())).collect::<Vec<_>>().join("\n");
        if card.files.len() > 6 {
            out.push('\n');
            out.push_str(&crate::i18n::localize(&format!("+{} 项", card.files.len() - 6)));
        }
        return out;
    }
    if (card.kind == "image" || card.is_gif) && card.preview.trim().is_empty() {
        if let (Some(w), Some(h)) = (card.width, card.height) { return format!("{w} × {h}"); }
    }
    card.preview.trim().to_string()
}

fn footer_detail(card: &GhostCard) -> Option<String> {
    match card.kind.as_str() {
        "files" if card.files.len() > 1 => Some(crate::i18n::localize(&format!("{} 个文件", card.files.len())).into_owned()),
        "text" => card.char_count.filter(|&n| n > 0).map(|n| crate::i18n::localize(&format!("{n} 字符")).into_owned()),
        _ => None,
    }
}

fn clamp_preview_text(text: &str) -> String {
    let mut overflow = false;
    let mut lines: Vec<&str> = Vec::with_capacity(MAX_PREVIEW_LINES);
    for raw in text.lines() {
        if lines.len() >= MAX_PREVIEW_LINES { overflow = true; break; }
        lines.push(raw);
    }
    let joined = lines.join("\n");
    let mut out = String::new();
    for (idx, ch) in joined.chars().enumerate() {
        if idx >= MAX_PREVIEW_CHARS { overflow = true; break; }
        out.push(ch);
    }
    if overflow && !out.ends_with('…') { out.push('…'); }
    out
}

fn is_light_rgb(r: u8, g: u8, b: u8) -> bool { u32::from(r) * 299 + u32::from(g) * 587 + u32::from(b) * 114 > 155_000 }

fn cover_src_rect(img_w: f32, img_h: f32, dst_w: f32, dst_h: f32) -> D2D_RECT_F {
    let (img_aspect, dst_aspect) = (img_w / img_h.max(1.0), dst_w / dst_h.max(1.0));
    if img_aspect > dst_aspect {
        let crop_w = img_h * dst_aspect;
        let x = (img_w - crop_w) * 0.5;
        rect(x, 0.0, x + crop_w, img_h)
    } else {
        let crop_h = img_w / dst_aspect;
        let y = (img_h - crop_h) * 0.5;
        rect(0.0, y, img_w, y + crop_h)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn helpers_cover_edge_cases() {
        let root = Path::new("C:/data");
        assert_eq!(safe_join(root, "clipboard/2026/a.png"), Some(PathBuf::from("C:/data/clipboard/2026/a.png")));
        assert_eq!(safe_join(root, "../../etc/passwd"), None);
        assert_eq!(safe_join(root, "/etc/passwd"), None);
        assert_eq!(safe_join(root, "C:/Windows/a.png"), None);
        assert_eq!(safe_join(root, ""), None);
        let comp = composite_gif_frame((4, 4), (2, 1), (3, 2), &[10, 20, 30, 255].repeat(6)).expect("composite");
        assert_eq!(&comp[(4 + 2) * 4..(4 + 2) * 4 + 4], &[10, 20, 30, 255]);
        assert_eq!(&comp[0..4], &[0, 0, 0, 0]);
        let clamped = clamp_preview_text(&(1..=12).map(|i| format!("line {i}")).collect::<Vec<_>>().join("\n"));
        assert!(clamped.lines().count() == MAX_PREVIEW_LINES && clamped.ends_with('…'));
        let wide = cover_src_rect(400.0, 200.0, 200.0, 200.0);
        assert!((wide.left - 100.0).abs() < 0.01 && (wide.right - 300.0).abs() < 0.01);
        assert!(is_light_rgb(255, 255, 255) && !is_light_rgb(20, 20, 24));
        assert_eq!((default_tint("image", false), default_tint("files", true)), ((255, 45, 85), (0, 165, 181)));
    }
}
