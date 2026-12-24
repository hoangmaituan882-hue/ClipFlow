//! 剪贴板面板里鼠标停在卡片上、按住 Shift：卡片正上方浮出一张大一点的预览（松开 Shift、鼠标移开就收）。
//!
//! 面板窗口只有卡片那么高，放不下，所以单开一个小窗口：不抢焦点（面板失焦会收起）、不挡鼠标。
//! 第一次用时才建，之后藏起来复用；页面加载完自己来取当前看哪一条（`current`）。

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::error::{AppError, AppResult};
use crate::platform::{self, FloatingKind, PhysicalRect};
use crate::state::state;
use crate::storage::clipboard as repo;
use crate::wm;

pub const LABEL: &str = "clip-peek";
/// 预览最大多大（逻辑像素）。图片按比例缩进去，文字、文件用固定大小
const MAX: (f64, f64) = (520.0, 380.0);
const TEXT: (f64, f64) = (440.0, 280.0);
/// yabbistir 侧边预览固定宽度与间距（1:1 对齐 PreviewPlacement.swift）
const YAB_PREVIEW_W: f64 = 400.0;
const YAB_PREVIEW_GAP: f64 = 12.0;
const YAB_PREVIEW_MARGIN: f64 = 12.0;
const YAB_PREVIEW_RADIUS: f64 = 16.0;
/// 小图预览最多放大到原图的几倍
const UPSCALE: f64 = 3.0;
/// 和卡片之间留多少（逻辑像素）
const GAP: f64 = 10.0;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YabPeekCommand {
    pub title: String,
    pub extension_name: String,
    pub output: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YabPeekState {
    pub id: Option<i64>,
    pub command: Option<YabPeekCommand>,
    pub shows_hints: bool,
    /// 相对预览通道顶部的内容对齐 Y（逻辑像素），驱动卡片丝滑纵向移动
    pub anchor_y: f64,
    /// 预览通道可用总高（逻辑像素）
    pub lane_height: f64,
    /// 预览相对主面板的方位："right" | "left" | "above" | "below" | "over"
    pub side: String,
    /// 窗口四周透明投影边（逻辑像素，毛玻璃为 0）
    pub pad: f64,
}

static CURRENT: Mutex<Option<i64>> = Mutex::new(None);
static CURRENT_YAB: Mutex<Option<YabPeekState>> = Mutex::new(None);
/// 记录当前 yabbistir 预览窗口所占的固定通道矩形：滑过同侧不同条目时不再 resize 原生 HWND，避免闪屏与跳动
static LAST_YAB_LANE: Mutex<Option<PhysicalRect>> = Mutex::new(None);

pub fn current() -> Option<i64> {
    *CURRENT.lock()
}

pub fn current_yab() -> Option<YabPeekState> {
    CURRENT_YAB.lock().clone()
}

pub fn is_active() -> bool {
    CURRENT.lock().is_some() || CURRENT_YAB.lock().is_some()
}

/// 卡片在面板页面里的位置（CSS 像素，相对页面左上角）
#[derive(Clone, Copy, Deserialize)]
pub struct CardRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

fn window(app: &AppHandle) -> AppResult<tauri::WebviewWindow> {
    if let Some(w) = app.get_webview_window(LABEL) {
        return Ok(w);
    }
    let w = crate::webview_env::build_with_retry(|| {
        let builder = wm::builder(app, LABEL)
            .transparent(true)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .shadow(false)
            .focused(false)
            .inner_size(TEXT.0, TEXT.1);
        platform::build_floating(builder, FloatingKind::Panel)
    })?;
    let _ = w.set_ignore_cursor_events(true);
    wm::track_glass(&w);
    Ok(w)
}

/// 在面板里那张卡片的正上方显示第 `id` 条（`item`，调用方先在后台读好）的预览。主线程上调用
pub fn show(app: &AppHandle, id: i64, item: repo::ClipItem, card: CardRect) -> AppResult<()> {
    let panel = app
        .get_webview_window(super::panel::LABEL)
        .ok_or_else(|| AppError::msg("剪贴板面板不在"))?;
    let origin = panel.inner_position()?;
    let ps = panel.scale_factor().unwrap_or(1.0);
    // 卡片在屏幕上的位置（物理像素）
    let cx = f64::from(origin.x) + card.x * ps;
    let cy = f64::from(origin.y) + card.y * ps;
    let (cw, ch) = (card.width * ps, card.height * ps);
    let monitor = wm::monitor_at((cx + cw / 2.0) as i32, (cy + ch / 2.0) as i32)
        .ok_or_else(|| AppError::msg("显示器不存在"))?;
    let s = monitor.scale_factor.max(0.5);
    let wa = monitor.work_area;
    // 设置里的大小：小 = 原来那么大，中、大依次放大；再大也不超过屏幕可用区域的八成五
    let zoom = match state(app).settings.read().clipboard.peek_size.as_str() {
        "small" => 1.0,
        "large" => 2.0,
        _ => 1.45,
    };
    let room = (f64::from(wa.width) / s * 0.85, (cy - f64::from(wa.y)) / s - GAP * 2.0);
    let fit = |w: f64, h: f64| {
        let k = (room.0 / w).min(room.1.max(f64::from(wa.height) / s * 0.5) / h).min(1.0);
        (w * k, h * k)
    };
    let (max, text) = ((MAX.0 * zoom, MAX.1 * zoom), (TEXT.0 * zoom, TEXT.1 * zoom));
    // 窗口大小：图片按比例放进 max 里，别的固定大小。小图也放大到 max 那么大（不放大的话 240×319 这种小图
    // 预览出来和卡片里一样大，按 Shift 等于白看），只是最多放大到原图的 UPSCALE 倍，再大就糊了
    let (lw, lh) = match (item.kind.as_str(), item.width, item.height) {
        ("image", Some(w), Some(h)) if w > 0 && h > 0 => {
            let (w, h) = (w as f64 / s, h as f64 / s);
            let k = (max.0 / w).min(max.1 / h).min(UPSCALE);
            fit((w * k).max(160.0), (h * k).max(120.0))
        }
        ("image", ..) => fit(max.0, max.1),
        _ => fit(text.0, text.1),
    };
    // 卡片上方放不下（竖版面板在屏幕上沿）就放到旁边
    let (pw, ph) = (lw * s, lh * s);
    let gap = GAP * s;
    let above = cy - gap - ph >= f64::from(wa.y);
    let (x, y) = if above {
        (cx + cw / 2.0 - pw / 2.0, cy - gap - ph)
    } else if cx + cw + gap + pw <= f64::from(wa.right()) {
        (cx + cw + gap, cy)
    } else {
        (cx - gap - pw, cy)
    };
    let x = (x.round() as i32).clamp(wa.x, (wa.right() - pw as i32).max(wa.x));
    let y = (y.round() as i32).clamp(wa.y, (wa.bottom() - ph as i32).max(wa.y));
    let rect = PhysicalRect::new(x, y, pw.round() as u32, ph.round() as u32);

    *CURRENT_YAB.lock() = None;
    *LAST_YAB_LANE.lock() = None;
    let _ = app.emit_to(LABEL, crate::events::CLIP_PEEK_YAB, None::<YabPeekState>);
    *CURRENT.lock() = Some(id);
    let w = window(app)?;
    let _ = w.set_ignore_cursor_events(true);
    platform::set_rect_region(&w, None);
    platform::set_backdrop_rect(&w, None, 0);
    wm::set_glass(&w, false, 0.0, 0.0);
    platform::place_window(&w, rect.x, rect.y, rect.width, rect.height)?;
    let _ = app.emit_to(LABEL, crate::events::CLIP_PEEK, id);
    platform::show_without_activate(&w)?;
    Ok(())
}

/// 1:1 复刻 yabbistir `PreviewPlacement.place`（Windows 向下坐标系），
/// 使用「固定透明垂直通道 + 内部卡片丝滑宽高/位置形变」架构：
/// 滑过不同历史条目时原生 HWND 保持静止，仅通知前端用 240ms cubic-bezier 同步过渡卡片高度、位置与毛玻璃背板。
#[allow(clippy::too_many_arguments)]
pub fn show_yab(
    app: &AppHandle,
    id: Option<i64>,
    command: Option<YabPeekCommand>,
    row_top: f64,
    _row_height: f64,
    column_index: u32,
    visible_columns: u32,
    shows_hints: bool,
) -> AppResult<()> {
    if id.is_none() && command.is_none() {
        hide(app);
        return Ok(());
    }
    let anchor = super::panel::yab_anchor()
        .ok_or_else(|| AppError::msg("剪贴板面板未处于光标模式"))?;
    let s = anchor.scale.max(0.5);
    let blur = state(app).settings.read().clipboard.panel_blur;
    let pad = if blur { 0.0 } else { super::panel::YAB_SHADOW_PAD };

    let panel_top = f64::from(anchor.panel_rect.y) / s;
    let row_screen_top = panel_top + row_top;
    let (lane, side, anchor_y, lane_height) = place_yab_preview_lane(
        anchor.panel_rect,
        anchor.caret,
        anchor.work_area,
        row_screen_top,
        column_index,
        visible_columns,
        YAB_PREVIEW_W,
        s,
    );
    let pad_px = (pad * s).round() as i32;
    let win = PhysicalRect::new(
        lane.x - pad_px,
        lane.y - pad_px,
        (lane.width as i32 + pad_px * 2).max(1) as u32,
        (lane.height as i32 + pad_px * 2).max(1) as u32,
    );

    let payload = YabPeekState {
        id,
        command,
        shows_hints,
        anchor_y,
        lane_height,
        side,
        pad,
    };
    let was_visible = CURRENT_YAB.lock().is_some();
    let lane_changed = *LAST_YAB_LANE.lock() != Some(win);
    *CURRENT.lock() = None;
    *CURRENT_YAB.lock() = Some(payload.clone());

    let w = window(app)?;
    // 允许鼠标移入 400px 侧边预览窗滚动长内容和划词复制（窗口带 WS_EX_NOACTIVATE 不抢主面板焦点，
    // 透明空白区域由前端通过 set_rect_region 裁剪放行点击穿透）
    let _ = w.set_ignore_cursor_events(false);
    if !was_visible || lane_changed {
        *LAST_YAB_LANE.lock() = Some(win);
        wm::set_glass(&w, blur, YAB_PREVIEW_RADIUS, 0.0);
        platform::place_window(&w, win.x, win.y, win.width, win.height)?;
        if blur && !was_visible {
            // 首次打开时先收拢毛玻璃背板到透明，待前端精确量好卡片高度后连同卡片一起丝滑淡入，不闪整条背景
            platform::fade_backdrop(&w, false, 0);
        }
    }
    let _ = app.emit_to(LABEL, crate::events::CLIP_PEEK, None::<i64>);
    let _ = app.emit_to(LABEL, crate::events::CLIP_PEEK_YAB, Some(payload));
    if !was_visible {
        platform::show_without_activate(&w)?;
    }
    Ok(())
}

/// 1:1 复刻 yabbistir `PreviewPlacement.place` 的通道计算（Windows 向下坐标系）。
/// 返回 `(通道物理矩形, 方位字符串, 目标对齐 anchor_y 逻辑像素, 通道可用高度 逻辑像素)`。
#[allow(clippy::too_many_arguments)]
pub fn place_yab_preview_lane(
    panel_phys: PhysicalRect,
    caret_phys: PhysicalRect,
    work_area_phys: PhysicalRect,
    row_top_log: f64,
    column_index: u32,
    visible_columns: u32,
    want_w: f64,
    scale: f64,
) -> (PhysicalRect, String, f64, f64) {
    let s = scale.max(0.5);
    let p_l = f64::from(panel_phys.x) / s;
    let p_t = f64::from(panel_phys.y) / s;
    let p_r = f64::from(panel_phys.right()) / s;
    let p_b = f64::from(panel_phys.bottom()) / s;
    let p_h = p_b - p_t;

    let c_t = f64::from(caret_phys.y) / s;
    let c_b = f64::from(caret_phys.bottom()) / s;
    let g_t = p_t.min(c_t);
    let g_b = p_b.max(c_b);

    let wa_l = f64::from(work_area_phys.x) / s;
    let wa_t = f64::from(work_area_phys.y) / s;
    let wa_r = f64::from(work_area_phys.right()) / s;
    let wa_b = f64::from(work_area_phys.bottom()) / s;
    let wa_h = wa_b - wa_t;

    let gap = YAB_PREVIEW_GAP;
    let margin = YAB_PREVIEW_MARGIN;

    let room_left = p_l - gap - (wa_l + margin);
    let room_right = (wa_r - margin) - (p_r + gap);
    let room_above = (g_t - gap) - (wa_t + margin);
    let room_below = (wa_b - margin) - (g_b + gap);

    #[derive(Clone, Copy)]
    enum Side {
        Left,
        Right,
        Above,
        Below,
        Over,
    }
    let order: [Side; 4] = if visible_columns <= 1 {
        [Side::Right, Side::Left, Side::Above, Side::Below]
    } else if column_index == 0 {
        [Side::Left, Side::Above, Side::Below, Side::Right]
    } else if column_index + 1 >= visible_columns {
        [Side::Right, Side::Above, Side::Below, Side::Left]
    } else {
        [Side::Above, Side::Below, Side::Left, Side::Right]
    };

    let side = order
        .into_iter()
        .find(|side| match side {
            Side::Left => room_left >= want_w,
            Side::Right => room_right >= want_w,
            Side::Above => room_above >= 200.0,
            Side::Below => room_below >= 200.0,
            Side::Over => true,
        })
        .unwrap_or(Side::Over);

    let col_w = super::panel::YAB_COL_WIDTH;
    let col_mid_x = p_l + (f64::from(column_index) + 0.5) * col_w;

    let (x, y, w, h, anchor_y, side_name) = match side {
        Side::Left | Side::Right => {
            let lane_h = (wa_h - 2.0 * margin).max(160.0);
            let lane_top = wa_t + margin;
            let x = if matches!(side, Side::Left) {
                p_l - gap - want_w
            } else {
                p_r + gap
            };
            // 卡片顶部对齐选中行上方 8pt（相对通道顶部），前端再按真实卡片高度自动夹紧不越底边
            let ay = (row_top_log - 8.0 - lane_top).max(0.0);
            (
                x,
                lane_top,
                want_w,
                lane_h,
                ay,
                if matches!(side, Side::Left) { "left" } else { "right" },
            )
        }
        Side::Above => {
            let lane_h = room_above.min(480.0).max(160.0);
            let min_x = wa_l + margin;
            let max_x = (wa_r - margin - want_w).max(min_x);
            let x = (col_mid_x - want_w / 2.0).clamp(min_x, max_x);
            (x, g_t - gap - lane_h, want_w, lane_h, lane_h, "above")
        }
        Side::Below => {
            let lane_h = room_below.min(480.0).max(160.0);
            let min_x = wa_l + margin;
            let max_x = (wa_r - margin - want_w).max(min_x);
            let x = (col_mid_x - want_w / 2.0).clamp(min_x, max_x);
            (x, g_b + gap, want_w, lane_h, 0.0, "below")
        }
        Side::Over => {
            let lane_h = (p_h - 16.0).max(160.0);
            let x = if column_index == 0 {
                p_r - want_w - 8.0
            } else {
                p_l + 8.0
            };
            (x, p_t + 8.0, want_w, lane_h, 0.0, "over")
        }
    };

    (
        PhysicalRect::new(
            (x * s).round() as i32,
            (y * s).round() as i32,
            (w * s).round().max(1.0) as u32,
            (h * s).round().max(1.0) as u32,
        ),
        side_name.to_string(),
        anchor_y,
        h,
    )
}

pub fn hide(app: &AppHandle) {
    let had_classic = CURRENT.lock().take().is_some();
    let had_yab = CURRENT_YAB.lock().take().is_some();
    *LAST_YAB_LANE.lock() = None;
    let Some(w) = app.get_webview_window(LABEL) else {
        return;
    };
    let still_visible = platform::is_window_visible(&w);
    if !had_classic && !had_yab && !still_visible {
        return;
    }
    // 关键：show_yab 关闭了鼠标穿透并用原生 SW_SHOWNOACTIVATE 显示（绕过 tao 缓存），
    // 收起时必须先恢复穿透 + 走原生 hide_window，否则会在屏幕上留下 400px×整屏高的隐形吞点幽灵窗！
    let _ = w.set_ignore_cursor_events(true);
    platform::set_rect_region(&w, None);
    platform::set_backdrop_rect(&w, None, 0);
    let _ = app.emit_to(LABEL, crate::events::CLIP_PEEK, None::<i64>);
    let _ = app.emit_to(LABEL, crate::events::CLIP_PEEK_YAB, None::<YabPeekState>);
    platform::hide_window(&w);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn yab_preview_opens_to_right_of_single_column_panel() {
        let wa = PhysicalRect::new(0, 0, 1920, 1040);
        let panel = PhysicalRect::new(300, 200, 360, 476);
        let caret = PhysicalRect::new(324, 172, 2, 20);
        let (lane, side, anchor_y, lane_h) = place_yab_preview_lane(panel, caret, wa, 260.0, 0, 1, 400.0, 1.0);
        assert_eq!(side, "right");
        assert_eq!(lane.x, 300 + 360 + 12);
        assert_eq!(lane.width, 400);
        assert_eq!(lane_h, 1040.0 - 24.0);
        assert_eq!(anchor_y, 260.0 - 8.0 - 12.0);
    }

    #[test]
    fn yab_preview_opens_left_when_left_column_focused_in_multi_column() {
        let wa = PhysicalRect::new(0, 0, 1920, 1040);
        let panel = PhysicalRect::new(500, 200, 720, 476);
        let caret = PhysicalRect::new(524, 172, 2, 20);
        let (lane, side, _, _) = place_yab_preview_lane(panel, caret, wa, 260.0, 0, 2, 400.0, 1.0);
        assert_eq!(side, "left");
        assert_eq!(lane.right(), 500 - 12);
    }
}
