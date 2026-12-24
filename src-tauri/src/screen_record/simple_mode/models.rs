use std::collections::{HashMap, HashSet};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::error::AppResult;
use crate::platform::PhysicalRect;
use crate::storage::screen_record::SrFrameItem;

use super::*;

/// 帧内单行 OCR 归一化坐标块（`[x, y, w, h]` 位于 `0.0..=1.0`，已过滤敏感凭证文本）。
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct FrameOcrBox {
    pub t: String,
    pub b: [f32; 4],
}

/// 写入 `sr_frames.ocr_blocks_json` 的零迁移扩展元数据：前台窗口归一化裁剪框 + OCR 行坐标。
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct FrameMetaJson {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub crop: Option<[f32; 4]>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub blocks: Vec<FrameOcrBox>,
}

/// 计算前台窗口相对当前抓拍显示器的归一化裁剪框（对齐 Screencap `ScreenRect.isWorthCropping`：
/// 过滤过小浮窗与近全屏最大化窗口，只在真正有裁剪意义时写入）。
pub fn compute_window_crop(
    win_rect: Option<PhysicalRect>,
    monitor_bounds: PhysicalRect,
) -> Option<[f32; 4]> {
    let win = win_rect?;
    let mw = monitor_bounds.width as f32;
    let mh = monitor_bounds.height as f32;
    if mw <= 1.0 || mh <= 1.0 {
        return None;
    }
    let m_left = monitor_bounds.x as f32;
    let m_top = monitor_bounds.y as f32;
    let m_right = m_left + mw;
    let m_bottom = m_top + mh;

    let w_left = (win.x as f32).max(m_left);
    let w_top = (win.y as f32).max(m_top);
    let w_right = (win.x as f32 + win.width as f32).min(m_right);
    let w_bottom = (win.y as f32 + win.height as f32).min(m_bottom);
    if w_right <= w_left || w_bottom <= w_top {
        return None;
    }

    let x = ((w_left - m_left) / mw).clamp(0.0, 1.0);
    let y = ((w_top - m_top) / mh).clamp(0.0, 1.0);
    let w = ((w_right - w_left) / mw).clamp(0.0, 1.0 - x);
    let h = ((w_bottom - w_top) / mh).clamp(0.0, 1.0 - y);

    // 过小弹窗/悬浮条（<18%）、极端细长比例（工具条）或几乎全屏（宽高均 >96%）无需裁剪
    let aspect = (w * mw) / (h * mh).max(1.0);
    if w < 0.18 || h < 0.18 || !(0.28..=4.2).contains(&aspect) || (w > 0.96 && h > 0.96) {
        return None;
    }
    Some([
        (x * 10000.0).round() / 10000.0,
        (y * 10000.0).round() / 10000.0,
        (w * 10000.0).round() / 10000.0,
        (h * 10000.0).round() / 10000.0,
    ])
}

pub fn serialize_frame_meta(crop: Option<[f32; 4]>, blocks: &[FrameOcrBox]) -> Option<String> {
    if crop.is_none() && blocks.is_empty() {
        return None;
    }
    let meta = FrameMetaJson {
        crop,
        blocks: blocks.to_vec(),
    };
    serde_json::to_string(&meta).ok()
}

pub fn parse_frame_meta(raw: &str) -> FrameMetaJson {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return FrameMetaJson::default();
    }
    if let Ok(meta) = serde_json::from_str::<FrameMetaJson>(trimmed) {
        return meta;
    }
    if let Ok(blocks) = serde_json::from_str::<Vec<FrameOcrBox>>(trimmed) {
        return FrameMetaJson { crop: None, blocks };
    }
    FrameMetaJson::default()
}

/// 在延迟/空闲本地 OCR 补识落库时，保留该帧原有的前台窗口裁剪框并合并最新 OCR 行坐标。
pub fn merge_frame_ocr_blocks(
    conn: &Connection,
    frame_id: i64,
    blocks: &[FrameOcrBox],
) -> AppResult<()> {
    if blocks.is_empty() {
        return Ok(());
    }
    let existing: Option<String> = conn
        .query_row(
            "SELECT ocr_blocks_json FROM sr_frames WHERE id = ?1",
            [frame_id],
            |r| r.get(0),
        )
        .optional()?
        .flatten();
    let mut meta = existing
        .as_deref()
        .map(parse_frame_meta)
        .unwrap_or_default();
    meta.blocks = blocks.to_vec();
    if let Ok(encoded) = serde_json::to_string(&meta) {
        conn.execute(
            "UPDATE sr_frames SET ocr_blocks_json = ?1 WHERE id = ?2",
            params![encoded, frame_id],
        )?;
    }
    Ok(())
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SimplePrefs {
    #[serde(default)]
    pub(super) renames: HashMap<String, String>,
    #[serde(default)]
    pub(super) merges: HashMap<String, String>,
    #[serde(default)]
    pub(super) categories: HashMap<String, String>,
    #[serde(default)]
    pub(super) session_overrides: HashMap<i64, String>,
    /// 用户显式拆分后的新会话 ID，禁止在 `build_day_moments` 中再次与前一段同主题会话自动合回
    #[serde(default)]
    pub(super) split_breaks: HashSet<i64>,
    /// 轻量纠偏记忆：把带有明确子窗口/页面或仓库特征的时刻移动到目标主题后，后续同特征新会话自动归入该主题
    #[serde(default)]
    pub(super) learned_signatures: HashMap<String, String>,
    /// 用户标记「不属于此主题」的特征排除项（signature -> 被排除的 canonical thread_key 列表）
    #[serde(default)]
    pub(super) excluded_signatures: HashMap<String, Vec<String>>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimpleFrameRef {
    pub id: i64,
    pub ts_ms: i64,
    pub rel_path: String,
    pub file_rev: i64,
    pub width: i64,
    pub height: i64,
    pub app_name: String,
    pub app_icon: Option<String>,
    pub domain: Option<String>,
    pub subwindow_name: String,
    pub ocr_text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_crop: Option<[f32; 4]>,
    /// 画布多访次卡片横扫切帧时绑定所属 Moment ID，点击直达对应访次而非总跳第一次
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moment_id: Option<i64>,
}

impl SimpleFrameRef {
    pub(super) fn from_frame(f: &SrFrameItem, ocr_limit: Option<usize>) -> Self {
        let ocr_text = match ocr_limit {
            Some(0) => String::new(),
            Some(max_chars) => truncate_chars(&f.ocr_text, max_chars),
            None => f.ocr_text.clone(),
        };
        Self {
            id: f.id,
            ts_ms: f.ts_ms,
            rel_path: f.rel_path.clone(),
            file_rev: f.file_rev,
            width: f.width,
            height: f.height,
            app_name: f.app_name.clone(),
            app_icon: f.app_icon.clone(),
            domain: f.domain.clone(),
            subwindow_name: f.subwindow_name.clone(),
            ocr_text,
            window_crop: None,
            moment_id: None,
        }
    }
}

impl From<&SrFrameItem> for SimpleFrameRef {
    fn from(f: &SrFrameItem) -> Self {
        Self::from_frame(f, None)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimpleMoment {
    pub id: i64,
    pub session_ids: Vec<i64>,
    pub thread_key: String,
    pub thread_name: String,
    pub color_index: usize,
    pub start_ms: i64,
    pub end_ms: i64,
    pub duration_ms: i64,
    pub title: String,
    pub caption: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_title: Option<String>,
    pub app_name: String,
    pub app_icon: Option<String>,
    pub exe_key: String,
    pub exe_path: Option<String>,
    pub domain: Option<String>,
    pub frame_count: usize,
    pub cover: Option<SimpleFrameRef>,
    #[serde(skip)]
    pub(super) has_manual_note: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimpleDayThread {
    pub key: String,
    pub name: String,
    pub color_index: usize,
    pub category: String,
    pub icon_rel_path: Option<String>,
    pub domain: Option<String>,
    pub duration_ms: i64,
    pub segments: Vec<[i64; 2]>,
    pub moments: Vec<SimpleMoment>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimpleStripSegment {
    pub moment_id: i64,
    pub thread_key: String,
    pub color_index: usize,
    pub start_ms: i64,
    pub end_ms: i64,
    pub is_top_thread: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimpleAwayGap {
    pub start_ms: i64,
    pub end_ms: i64,
    pub duration_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimpleDayPayload {
    pub day_key: String,
    pub headline: String,
    pub active_ms: i64,
    pub span_start_ms: i64,
    pub span_end_ms: i64,
    pub threads: Vec<SimpleDayThread>,
    pub strip: Vec<SimpleStripSegment>,
    pub away_gaps: Vec<SimpleAwayGap>,
    pub all_moments: Vec<SimpleMoment>,
    /// 单日各时刻均匀抽样的轻量帧序列（不含 ocr_text，含 window_crop），供时间轴/DayStrip 0ms 位置联动扫帧预览
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub moment_frames: HashMap<i64, Vec<SimpleFrameRef>>,
    pub recent_frames: Vec<SimpleFrameRef>,
    pub active_days_in_month: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimpleThreadTile {
    pub key: String,
    pub name: String,
    pub color_index: usize,
    pub category: String,
    pub icon_rel_path: Option<String>,
    pub domain: Option<String>,
    pub week_ms: i64,
    #[serde(default)]
    pub active_days: usize,
    pub latest_day_key: String,
    pub lane_span: [i64; 2],
    pub lane_segments: Vec<[i64; 2]>,
    pub cover: Option<SimpleFrameRef>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimpleThreadsPayload {
    pub end_day_key: String,
    #[serde(default)]
    pub days: i64,
    pub tiles: Vec<SimpleThreadTile>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimpleThreadDetailDay {
    pub day_key: String,
    #[serde(default)]
    pub duration_ms: i64,
    pub moments: Vec<SimpleMoment>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimpleThreadDetailPayload {
    pub key: String,
    pub name: String,
    pub color_index: usize,
    pub category: String,
    pub icon_rel_path: Option<String>,
    pub total_ms: i64,
    #[serde(default)]
    pub active_day_count: usize,
    #[serde(default)]
    pub total_moment_count: usize,
    pub days: Vec<SimpleThreadDetailDay>,
    #[serde(default)]
    pub has_more: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_before_day_key: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimplePlaceBreakdown {
    pub label: String,
    pub app_name: String,
    pub app_icon: Option<String>,
    pub domain: Option<String>,
    pub exe_path: Option<String>,
    pub duration_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimpleThreadOption {
    pub key: String,
    pub name: String,
    pub color_index: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimpleMomentDetailPayload {
    pub moment: SimpleMoment,
    pub frames: Vec<SimpleFrameRef>,
    pub places: Vec<SimplePlaceBreakdown>,
    pub available_threads: Vec<SimpleThreadOption>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimpleCanvasPlace {
    pub place_key: String,
    pub label: String,
    pub sublabel: String,
    pub app_icon: Option<String>,
    pub domain: Option<String>,
    pub duration_ms: i64,
    pub visit_count: usize,
    pub moment_id: i64,
    pub frames: Vec<SimpleFrameRef>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimpleCanvasCluster {
    pub thread_key: String,
    pub name: String,
    pub color_index: usize,
    pub duration_ms: i64,
    pub places: Vec<SimpleCanvasPlace>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimpleCanvasDayStub {
    pub day_key: String,
    pub active_ms: i64,
    pub top_threads: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimpleCanvasPayload {
    pub day_key: String,
    pub active_ms: i64,
    pub clusters: Vec<SimpleCanvasCluster>,
    pub recent_days: Vec<SimpleCanvasDayStub>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimpleSearchHit {
    pub frame: SimpleFrameRef,
    pub moment_id: Option<i64>,
    pub day_key: String,
    pub title: String,
    pub thread_name: String,
    pub matched_line: String,
    #[serde(default)]
    pub match_rects: Vec<[f32; 4]>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimpleSearchPayload {
    pub query: String,
    pub total: usize,
    pub hits: Vec<SimpleSearchHit>,
    #[serde(default)]
    pub pending_ocr_count: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimpleResumePlace {
    pub label: String,
    pub kind: String, // "site" | "app"
    pub app_name: String,
    pub app_icon: Option<String>,
    pub domain: Option<String>,
    pub exe_key: String,
    pub exe_path: Option<String>,
    pub duration_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimpleResumeRow {
    pub thread_key: String,
    pub name: String,
    pub color_index: usize,
    pub left_off: String,
    pub last_seen_ms: i64,
    pub icon_rel_path: Option<String>,
    pub is_current: bool,
    pub preview: Option<SimpleFrameRef>,
    pub places: Vec<SimpleResumePlace>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimpleResumePayload {
    pub now_ms: i64,
    pub rows: Vec<SimpleResumeRow>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimpleResumeOutcome {
    pub thread_name: String,
    pub opened: Vec<String>,
    pub failed: Vec<String>,
}

