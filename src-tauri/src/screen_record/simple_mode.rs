//! 屏幕时间「简洁模式（Screencap 风格）」共享后端聚合与主题纠偏服务。
//!
//! 设计原则：
//! - 100% 复用现有 `sr_sessions`、`sr_frames`、`sr_frames_fts`、`sr_apps`、`sr_projects` SQLite 数据，
//!   零额外后台常驻线程、零重复存图、零 schema 破坏；
//! - 用户的主题重命名 / 合并 / 分类 / 时刻改派保存在 `kv` 表的 `sr_simple_threads_v1` 中，
//!   而拆分时段、删除时刻直接作用于共享的 `sr_sessions` / `sr_frames`，与完整模式实时一致。

use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap, HashSet};

use chrono::{Datelike, Duration, Local, NaiveDate, TimeZone};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use super::rules;
use crate::error::{AppError, AppResult};
use crate::platform::{self, PhysicalRect};
use crate::storage::screen_record::{self as repo, SrFrameItem, SrSessionItem};

const KV_KEY: &str = "sr_simple_threads_v1";
const HEADLINE_KV_KEY: &str = "sr_simple_headlines_v1";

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
struct SimplePrefs {
    #[serde(default)]
    renames: HashMap<String, String>,
    #[serde(default)]
    merges: HashMap<String, String>,
    #[serde(default)]
    categories: HashMap<String, String>,
    #[serde(default)]
    session_overrides: HashMap<i64, String>,
    /// 用户显式拆分后的新会话 ID，禁止在 `build_day_moments` 中再次与前一段同主题会话自动合回
    #[serde(default)]
    split_breaks: HashSet<i64>,
    /// 轻量纠偏记忆：把带有明确子窗口/页面或仓库特征的时刻移动到目标主题后，后续同特征新会话自动归入该主题
    #[serde(default)]
    learned_signatures: HashMap<String, String>,
    /// 用户标记「不属于此主题」的特征排除项（signature -> 被排除的 canonical thread_key 列表）
    #[serde(default)]
    excluded_signatures: HashMap<String, Vec<String>>,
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
    fn from_frame(f: &SrFrameItem, ocr_limit: Option<usize>) -> Self {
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
    has_manual_note: bool,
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

// ───────────────────────── Prefs 读写 ─────────────────────────

fn load_prefs(conn: &Connection) -> SimplePrefs {
    let raw: Option<String> = conn
        .query_row("SELECT value FROM kv WHERE key = ?1", [KV_KEY], |r| r.get(0))
        .optional()
        .ok()
        .flatten();
    raw.and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn load_ai_headlines(conn: &Connection) -> HashMap<String, String> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM kv WHERE key = ?1",
            [HEADLINE_KV_KEY],
            |r| r.get(0),
        )
        .optional()
        .ok()
        .flatten();
    raw.and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_ai_headline(conn: &Connection, day_key: &str, headline: &str) -> AppResult<()> {
    let mut map = load_ai_headlines(conn);
    map.insert(day_key.to_string(), headline.to_string());
    // 最多保留最近 60 天的 AI 润色标题，防止 kv 无限增长
    if map.len() > 60 {
        let mut keys: Vec<String> = map.keys().cloned().collect();
        keys.sort();
        for old_key in keys.into_iter().take(map.len() - 60) {
            map.remove(&old_key);
        }
    }
    let raw = serde_json::to_string(&map)
        .map_err(|e| AppError::msg(format!("保存大标题缓存失败：{e}")))?;
    conn.execute(
        "INSERT INTO kv(key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![HEADLINE_KV_KEY, raw],
    )?;
    Ok(())
}

/// 批量加载一组帧的 `ocr_blocks_json`（零侵入现有 `SrFrameItem` SQL，单次 IN 查询极速完成）。
fn load_frame_meta_map(conn: &Connection, frame_ids: &[i64]) -> HashMap<i64, FrameMetaJson> {
    let mut map = HashMap::new();
    if frame_ids.is_empty() {
        return map;
    }
    let mut unique: Vec<i64> = frame_ids.to_vec();
    unique.sort_unstable();
    unique.dedup();
    for chunk in unique.chunks(200) {
        let placeholders = vec!["?"; chunk.len()].join(",");
        let sql = format!(
            "SELECT id, ocr_blocks_json FROM sr_frames
             WHERE id IN ({placeholders}) AND ocr_blocks_json IS NOT NULL"
        );
        let Ok(mut stmt) = conn.prepare(&sql) else {
            continue;
        };
        let params_vec: Vec<rusqlite::types::Value> =
            chunk.iter().map(|&id| rusqlite::types::Value::Integer(id)).collect();
        if let Ok(rows) = stmt.query_map(rusqlite::params_from_iter(params_vec), |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
        }) {
            for (id, raw) in rows.flatten() {
                map.insert(id, parse_frame_meta(&raw));
            }
        };
    }
    map
}

fn find_match_rects(blocks: &[FrameOcrBox], query: &str) -> Vec<[f32; 4]> {
    if blocks.is_empty() {
        return Vec::new();
    }
    let lower = query.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return Vec::new();
    }
    let mut exact: Vec<[f32; 4]> = blocks
        .iter()
        .filter(|b| b.t.to_ascii_lowercase().contains(&lower))
        .take(4)
        .map(|b| b.b)
        .collect();
    if !exact.is_empty() {
        return exact;
    }
    let tokens: Vec<&str> = lower
        .split(|c: char| c.is_whitespace() || c == ',' || c == '，' || c == ';' || c == '；')
        .filter(|tok| tok.chars().count() >= 2)
        .collect();
    if tokens.is_empty() {
        return Vec::new();
    }
    for b in blocks {
        let bt = b.t.to_ascii_lowercase();
        if tokens.iter().any(|tok| bt.contains(tok)) {
            exact.push(b.b);
            if exact.len() >= 4 {
                break;
            }
        }
    }
    exact
}

fn save_prefs(conn: &Connection, prefs: &SimplePrefs) -> AppResult<()> {
    let raw = serde_json::to_string(prefs)
        .map_err(|e| AppError::msg(format!("序列化简洁模式主题配置失败：{e}")))?;
    conn.execute(
        "INSERT INTO kv(key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![KV_KEY, raw],
    )?;
    Ok(())
}

// ───────────────────────── Thread 聚类与配色 ─────────────────────────

fn fnv1a_u64(key: &str) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in key.as_bytes() {
        h ^= u64::from(*b);
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

fn stable_hash_index(key: &str) -> usize {
    // FNV-1a 64-bit 稳定映射到 10 组 Screencap 身份色
    (fnv1a_u64(key) as usize) % 10
}

fn clean_host(raw: &str) -> String {
    let s = raw.trim().to_ascii_lowercase();
    s.strip_prefix("www.").unwrap_or(&s).to_string()
}

fn friendly_site_name(host: &str) -> String {
    match host {
        "github.com" => "GitHub".into(),
        "gitlab.com" => "GitLab".into(),
        "news.ycombinator.com" => "Hacker News".into(),
        "wikipedia.org" | "en.wikipedia.org" | "zh.wikipedia.org" => "Wikipedia".into(),
        "bilibili.com" => "哔哩哔哩".into(),
        "douyu.com" => "斗鱼".into(),
        "huya.com" => "虎牙".into(),
        "youtube.com" => "YouTube".into(),
        "x.com" | "twitter.com" => "X".into(),
        "bsky.app" => "Bluesky".into(),
        "zhihu.com" => "知乎".into(),
        "xiaohongshu.com" => "小红书".into(),
        "weibo.com" => "微博".into(),
        "douyin.com" => "抖音".into(),
        "juejin.cn" => "掘金".into(),
        "douban.com" => "豆瓣".into(),
        "reddit.com" => "Reddit".into(),
        "notion.so" => "Notion".into(),
        "figma.com" => "Figma".into(),
        "linear.app" => "Linear".into(),
        "chat.openai.com" | "chatgpt.com" => "ChatGPT".into(),
        "claude.ai" => "Claude".into(),
        "gemini.google.com" => "Gemini".into(),
        "aistudio.google.com" => "Google AI Studio".into(),
        "chat.deepseek.com" => "DeepSeek".into(),
        "perplexity.ai" => "Perplexity".into(),
        "developer.apple.com" => "Apple Developer".into(),
        "developer.mozilla.org" => "MDN".into(),
        "learn.microsoft.com" => "Microsoft Learn".into(),
        "stackoverflow.com" => "Stack Overflow".into(),
        _ => host
            .split('.')
            .next()
            .filter(|s| !s.is_empty())
            .map(|s| {
                let mut ch = s.chars();
                match ch.next() {
                    Some(c) => c.to_uppercase().collect::<String>() + ch.as_str(),
                    None => host.to_string(),
                }
            })
            .unwrap_or_else(|| host.to_string()),
    }
}

fn stage_to_category(stage: &str) -> &'static str {
    match stage {
        "flow" | "create" => "work",
        "browse" => "study",
        "distract" => "leisure",
        _ => "chores",
    }
}

fn resolve_merged_key(key: &str, merges: &HashMap<String, String>) -> String {
    let mut cur = key.to_string();
    let mut visited = HashSet::new();
    while let Some(next) = merges.get(&cur) {
        if !visited.insert(cur.clone()) || next == &cur {
            break;
        }
        cur = next.clone();
    }
    cur
}

#[derive(Clone, Debug, Default)]
struct CatalogMeta {
    exe_paths: HashMap<i64, String>,
    app_names_by_exe: HashMap<String, String>,
    project_names: HashMap<String, String>,
}

fn load_catalog_meta(conn: &Connection) -> CatalogMeta {
    let mut meta = CatalogMeta::default();
    if let Ok(mut stmt) =
        conn.prepare("SELECT id, exe_key, display_name, exe_path FROM sr_apps")
    {
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
            ))
        }) {
            for (id, exe_key, display_name, exe_path) in rows.flatten() {
                let lower = exe_key.trim().to_ascii_lowercase();
                if !lower.is_empty() && !display_name.trim().is_empty() {
                    meta.app_names_by_exe.insert(lower, display_name);
                }
                if let Some(p) = exe_path.filter(|s| !s.trim().is_empty()) {
                    meta.exe_paths.insert(id, p);
                }
            }
        }
    }
    if let Ok(mut stmt) = conn.prepare("SELECT id, name FROM sr_projects") {
        if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
            for (id, name) in rows.flatten() {
                if !id.trim().is_empty() && !name.trim().is_empty() {
                    meta.project_names.insert(id, name);
                }
            }
        }
    }
    meta
}

fn strip_leading_unread_badge(s: &str) -> &str {
    let trimmed = s.trim_start();
    for (open, close) in [('(', ')'), ('[', ']')] {
        if let Some(rest) = trimmed.strip_prefix(open) {
            if let Some(end_idx) = rest.find(close) {
                let inside = &rest[..end_idx];
                if !inside.is_empty()
                    && inside.len() <= 4
                    && inside.chars().all(|c| c.is_ascii_digit() || c == '+')
                {
                    let after = rest[end_idx + close.len_utf8()..].trim_start();
                    if !after.is_empty() {
                        return after;
                    }
                }
            }
        }
    }
    for bullet in ["● ", "• "] {
        if let Some(after) = trimmed.strip_prefix(bullet) {
            let after = after.trim_start();
            if !after.is_empty() {
                return after;
            }
        }
    }
    trimmed
}

fn strip_edge_tab_count_tail(s: &str) -> &str {
    let trimmed = s.trim_end();
    if let Some(without_suffix) = trimmed.strip_suffix("个页面") {
        if let Some(pos) = without_suffix.rfind("和另外") {
            let mid = without_suffix[pos + "和另外".len()..].trim();
            if !mid.is_empty() && mid.chars().all(|c| c.is_ascii_digit()) {
                let head = without_suffix[..pos].trim_end();
                if !head.is_empty() {
                    return head;
                }
            }
        }
    }
    if let Some(without_suffix) = trimmed.strip_suffix("ページ") {
        if let Some(pos) = without_suffix.rfind("および他") {
            let mid = without_suffix[pos + "および他".len()..].trim();
            if !mid.is_empty() && mid.chars().all(|c| c.is_ascii_digit()) {
                let head = without_suffix[..pos].trim_end();
                if !head.is_empty() {
                    return head;
                }
            }
        }
    }
    for tail_kw in [" more pages", " more page"] {
        if let Some(without_suffix) = trimmed.strip_suffix(tail_kw) {
            if let Some(pos) = without_suffix.rfind(" and ") {
                let mid = without_suffix[pos + " and ".len()..].trim();
                if !mid.is_empty() && mid.chars().all(|c| c.is_ascii_digit()) {
                    let head = without_suffix[..pos].trim_end();
                    if !head.is_empty() {
                        return head;
                    }
                }
            }
        }
    }
    trimmed
}

fn is_host_app_or_profile_suffix(tail: &str, app_name: &str, stripped_host_once: bool) -> bool {
    let t = tail.trim();
    if t.is_empty() {
        return false;
    }
    let app_trim = app_name.trim();
    if !app_trim.is_empty() && t.eq_ignore_ascii_case(app_trim) {
        return true;
    }
    for suffix in [" Browser", " Dev", " (Beta)", ".exe"] {
        if let Some(base) = app_trim.strip_suffix(suffix) {
            let base = base.trim();
            if base.chars().count() >= 3 && t.eq_ignore_ascii_case(base) {
                return true;
            }
        }
    }
    let lower = t.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "tabbit"
            | "tabbit browser"
            | "google chrome"
            | "chrome"
            | "microsoft edge"
            | "edge"
            | "mozilla firefox"
            | "firefox"
            | "brave"
            | "brave browser"
            | "arc"
            | "safari"
            | "opera"
            | "vivaldi"
            | "visual studio code"
            | "vs code"
            | "vscode"
            | "cursor"
            | "windsurf"
            | "antigravity"
            | "zed"
            | "intellij idea"
            | "pycharm"
            | "webstorm"
            | "clion"
            | "rustrover"
            | "goland"
            | "jetbrains rider"
            | "file explorer"
    ) || t == "文件资源管理器"
    {
        return true;
    }
    if stripped_host_once
        && (matches!(lower.as_str(), "personal" | "work" | "inprivate" | "incognito")
            || matches!(
                t,
                "个人" | "工作" | "配置 1" | "用户配置 1" | "個人" | "職場" | "ゲスト"
            ))
    {
        return true;
    }
    // 兼容桌面应用自身把窗口标题截短成 "... - Antigrav..." / "... - An..." / "... - A..."
    if let Some(prefix) = t
        .strip_suffix("...")
        .or_else(|| t.strip_suffix('…'))
        .map(str::trim)
        .filter(|p| !p.is_empty())
    {
        let p_lower = prefix.to_ascii_lowercase();
        let app_lower = app_trim.to_ascii_lowercase();
        if !app_lower.is_empty() && app_lower.starts_with(&p_lower) {
            return true;
        }
        if p_lower.len() >= 4 {
            const KNOWN_TRUNC_HOSTS: &[&str] = &[
                "antigravity",
                "visual studio code",
                "google chrome",
                "microsoft edge",
                "mozilla firefox",
                "tabbit browser",
                "cursor",
                "windsurf",
            ];
            if KNOWN_TRUNC_HOSTS.iter().any(|h| h.starts_with(&p_lower)) {
                return true;
            }
        }
    }
    false
}

/// 清洗原始窗口标题中的浏览器/IDE 宿主尾巴、零宽字符、Edge 多标签计数与未读数字角标，保留真正有信息量的事件标题。
fn clean_window_title_text(raw: &str, app_name: &str) -> String {
    let mut normalized = String::with_capacity(raw.len());
    let mut last_space = true;
    for ch in raw.chars() {
        if matches!(ch, '\u{200b}' | '\u{200c}' | '\u{200d}' | '\u{feff}') {
            continue;
        }
        if ch.is_whitespace() {
            if !last_space {
                normalized.push(' ');
                last_space = true;
            }
        } else {
            normalized.push(ch);
            last_space = false;
        }
    }
    let mut cur: &str = strip_leading_unread_badge(normalized.trim());
    let mut stripped_host = false;
    for _ in 0..3 {
        cur = strip_edge_tab_count_tail(cur);
        let mut best_split: Option<(usize, usize)> = None;
        for sep in [" - ", " — ", " – ", " | "] {
            if let Some(pos) = cur.rfind(sep) {
                if best_split.is_none_or(|(bp, _)| pos > bp) {
                    best_split = Some((pos, sep.len()));
                }
            }
        }
        let Some((pos, sep_len)) = best_split else {
            break;
        };
        let left = cur[..pos].trim_end();
        let right = cur[pos + sep_len..].trim();
        if !left.is_empty() && is_host_app_or_profile_suffix(right, app_name, stripped_host) {
            cur = strip_edge_tab_count_tail(left);
            stripped_host = true;
        } else {
            break;
        }
    }
    cur.trim().to_string()
}

fn is_transient_window_title(s: &str) -> bool {
    let t = s.trim();
    if t.is_empty() {
        return true;
    }
    let lower = t.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "new tab"
            | "about:blank"
            | "blank page"
            | "loading"
            | "loading..."
            | "untitled"
    ) || matches!(
        t,
        "新标签页"
            | "新建标签页"
            | "空白页"
            | "加载中"
            | "加载中..."
            | "无标题"
            | "無題"
            | "新しいタブ"
    )
}

fn valid_repo_name_for_session<'a>(s: &'a SrSessionItem) -> Option<Cow<'a, str>> {
    if let Some(raw_repo) = s.git_repo.as_deref().map(str::trim) {
        if raw_repo.chars().count() >= 2
            && !raw_repo.ends_with("...")
            && !raw_repo.ends_with('…')
            && !raw_repo.contains("://")
            && !raw_repo.contains('/')
            && !raw_repo.contains('\\')
        {
            let lower = raw_repo.to_ascii_lowercase();
            let app_lower = s.app_name.trim().to_ascii_lowercase();
            let exe_lower = s.exe_key.trim().to_ascii_lowercase();
            let exe_stem = exe_lower.strip_suffix(".exe").unwrap_or(&exe_lower);
            if (app_lower.is_empty() || lower != app_lower)
                && (exe_stem.is_empty() || lower != exe_stem)
            {
                return Some(Cow::Borrowed(raw_repo));
            }
        }
    }
    // 兼容历史库里 git_repo 为空的斜杠工作区标题（如 T3 Code：`ue5biji / ...`、`fushi gemini / ...`），零迁移自愈
    rules::extract_slash_workspace(&s.exe_key, &s.raw_title)
        .or_else(|| rules::extract_slash_workspace(&s.exe_key, &s.subwindow_name))
        .map(Cow::Owned)
}

/// 当卡片已归入 `<workspace> / <task>` 主题时，剥离标题前重复的工作区前缀（`raw_title` 仍完整保留供 Inspector 溯源）。
fn strip_slash_workspace_prefix<'a>(title: &'a str, ws: &str) -> &'a str {
    let trimmed = title.trim();
    if let Some((left, right)) = trimmed.split_once(" / ") {
        let l = left.trim().trim_start_matches(['●', '•', '*']).trim();
        let r = right.trim();
        if !r.is_empty() && l.eq_ignore_ascii_case(ws.trim()) {
            return r;
        }
    }
    trimmed
}

/// 会话有效站点域名：优先使用库内解析结果，历史库中 `domain IS NULL` 的浏览器会话（如 Tabbit Browser）零迁移即时补推。
fn effective_domain_for_session(s: &SrSessionItem) -> Option<String> {
    if let Some(ref dom) = s.domain {
        let h = clean_host(dom);
        if !h.is_empty() {
            return Some(h);
        }
    }
    rules::infer_browser_domain(&s.exe_key, &s.raw_title, &s.subwindow_name)
        .map(|d| clean_host(&d))
        .filter(|h| !h.is_empty())
}

/// 缺帧兜底回退时确保候选帧与当前主题同域/同工作区，杜绝同一浏览器不同站点或同一 IDE 不同项目串图。
fn frame_matches_thread_scope(
    thread_key: &str,
    moment_domain: Option<&str>,
    f_exe_key: &str,
    f_domain: Option<&str>,
    f_subwindow: &str,
) -> bool {
    let target_dom = thread_key
        .strip_prefix("site:")
        .map(clean_host)
        .filter(|d| !d.is_empty())
        .or_else(|| moment_domain.map(clean_host).filter(|d| !d.is_empty()));
    if let Some(ref dom) = target_dom {
        let f_dom = f_domain
            .map(clean_host)
            .filter(|d| !d.is_empty())
            .or_else(|| {
                rules::infer_browser_domain(f_exe_key, f_subwindow, f_subwindow)
                    .map(|d| clean_host(&d))
                    .filter(|d| !d.is_empty())
            });
        return f_dom.as_deref() == Some(dom.as_str());
    }
    if let Some(repo) = thread_key.strip_prefix("repo:") {
        let repo_lower = repo.trim().to_ascii_lowercase();
        if !repo_lower.is_empty() {
            if let Some(ws) = rules::extract_slash_workspace(f_exe_key, f_subwindow) {
                return ws.to_ascii_lowercase() == repo_lower;
            }
            return f_subwindow.to_ascii_lowercase().contains(&repo_lower);
        }
    }
    true
}

fn session_learning_signature(s: &SrSessionItem) -> Option<String> {
    if let Some(r) = valid_repo_name_for_session(s) {
        return Some(format!("repo:{}", r.to_ascii_lowercase()));
    }
    let cleaned = if !s.subwindow_name.trim().is_empty() {
        clean_window_title_text(&s.subwindow_name, &s.app_name)
    } else {
        clean_window_title_text(&s.raw_title, &s.app_name)
    };
    if cleaned.chars().count() < 3
        || cleaned.eq_ignore_ascii_case(&s.app_name)
        || is_transient_window_title(&cleaned)
    {
        return None;
    }
    let sig_body = truncate_chars(&cleaned.to_ascii_lowercase(), 64);
    if let Some(h) = effective_domain_for_session(s) {
        return Some(format!("site:{h}::{sig_body}"));
    }
    let exe = s.exe_key.trim().to_ascii_lowercase();
    let scope = if exe.is_empty() {
        s.app_name.trim().to_ascii_lowercase()
    } else {
        exe
    };
    if scope.is_empty() {
        return None;
    }
    Some(format!("app:{scope}::{sig_body}"))
}

fn default_thread_title_from_key(
    resolved: &str,
    fallback_session: Option<&SrSessionItem>,
    prefs: &SimplePrefs,
    catalog: &CatalogMeta,
) -> String {
    if let Some(renamed) = prefs.renames.get(resolved) {
        return renamed.clone();
    }
    if let Some(rest) = resolved.strip_prefix("custom:") {
        return rest.to_string();
    }
    if resolved.starts_with("detached") {
        if let Some(s) = fallback_session {
            return moment_title_for(s);
        }
        return "独立主题".into();
    }
    if let Some(host) = resolved.strip_prefix("site:") {
        return friendly_site_name(host);
    }
    if let Some(repo_name) = resolved.strip_prefix("repo:") {
        if let Some(ws) = fallback_session
            .and_then(valid_repo_name_for_session)
            .filter(|r| r.eq_ignore_ascii_case(repo_name))
        {
            return ws.into_owned();
        }
        return repo_name.to_string();
    }
    if let Some(pid) = resolved.strip_prefix("proj:") {
        if let Some(pname) = catalog.project_names.get(pid) {
            return pname.clone();
        }
        if let Some(pname) = fallback_session
            .and_then(|s| s.project_name.as_ref())
            .filter(|n| !n.trim().is_empty())
        {
            return pname.clone();
        }
        return pid.to_string();
    }
    if let Some(exe) = resolved.strip_prefix("app:") {
        if let Some(dname) = catalog.app_names_by_exe.get(&exe.to_ascii_lowercase()) {
            return dname.clone();
        }
        if let Some(s) = fallback_session.filter(|s| s.exe_key.eq_ignore_ascii_case(exe)) {
            return s.app_name.clone();
        }
        return exe.to_string();
    }
    resolved
        .split_once(':')
        .map(|(_, tail)| tail.to_string())
        .or_else(|| fallback_session.map(|s| s.app_name.clone()))
        .unwrap_or_else(|| resolved.to_string())
}

fn base_thread_key_and_name(
    s: &SrSessionItem,
    prefs: &SimplePrefs,
    catalog: &CatalogMeta,
) -> (String, String) {
    if let Some(ov) = prefs.session_overrides.get(&s.id) {
        let resolved = resolve_merged_key(ov, &prefs.merges);
        let name = default_thread_title_from_key(&resolved, Some(s), prefs, catalog);
        return (resolved, name);
    }

    let sig = session_learning_signature(s);
    if let Some(ref sig_key) = sig {
        if let Some(learned_target) = prefs.learned_signatures.get(sig_key) {
            let resolved = resolve_merged_key(learned_target, &prefs.merges);
            let name = default_thread_title_from_key(&resolved, Some(s), prefs, catalog);
            return (resolved, name);
        }
    }

    let (raw_key, default_name) = if let Some(ref pid) = s.project_id {
        if !pid.trim().is_empty() {
            (
                format!("proj:{pid}"),
                s.project_name
                    .clone()
                    .filter(|n| !n.trim().is_empty())
                    .or_else(|| catalog.project_names.get(pid).cloned())
                    .unwrap_or_else(|| s.app_name.clone()),
            )
        } else {
            infer_non_project_key(s)
        }
    } else {
        infer_non_project_key(s)
    };

    let mut resolved = resolve_merged_key(&raw_key, &prefs.merges);
    let mut fallback_name = default_name;

    if let Some(ref sig_key) = sig {
        if let Some(excluded_list) = prefs.excluded_signatures.get(sig_key) {
            let is_excluded = excluded_list
                .iter()
                .any(|ex| resolve_merged_key(ex, &prefs.merges) == resolved);
            if is_excluded {
                let detached_raw = format!("detached_sig:{:016x}", fnv1a_u64(sig_key));
                resolved = resolve_merged_key(&detached_raw, &prefs.merges);
                fallback_name = default_thread_title_from_key(&resolved, Some(s), prefs, catalog);
            }
        }
    }

    let name = prefs
        .renames
        .get(&resolved)
        .cloned()
        .unwrap_or(fallback_name);
    (resolved, name)
}

fn infer_non_project_key(s: &SrSessionItem) -> (String, String) {
    if let Some(h) = effective_domain_for_session(s) {
        return (format!("site:{h}"), friendly_site_name(&h));
    }
    if let Some(r) = valid_repo_name_for_session(s) {
        return (format!("repo:{}", r.to_ascii_lowercase()), r.into_owned());
    }
    let exe = s.exe_key.trim().to_ascii_lowercase();
    let key = if exe.is_empty() {
        format!("app:{}", s.app_name.to_ascii_lowercase())
    } else {
        format!("app:{exe}")
    };
    (key, s.app_name.clone())
}

fn moment_title_for(s: &SrSessionItem) -> String {
    if let Some(ref note) = s.manual_note {
        let n = note.trim();
        if !n.is_empty() {
            return truncate_chars(n, 48);
        }
    }
    let ws = valid_repo_name_for_session(s);
    let clean_sub = clean_window_title_text(&s.subwindow_name, &s.app_name);
    let display_sub = ws
        .as_deref()
        .map(|w| strip_slash_workspace_prefix(&clean_sub, w))
        .unwrap_or(clean_sub.as_str());
    if !display_sub.is_empty() && !display_sub.eq_ignore_ascii_case(&s.app_name) {
        return truncate_chars(display_sub, 48);
    }
    let clean_raw = clean_window_title_text(&s.raw_title, &s.app_name);
    let display_raw = ws
        .as_deref()
        .map(|w| strip_slash_workspace_prefix(&clean_raw, w))
        .unwrap_or(clean_raw.as_str());
    if !display_raw.is_empty() && !display_raw.eq_ignore_ascii_case(&s.app_name) {
        return truncate_chars(display_raw, 48);
    }
    if let Some(h) = effective_domain_for_session(s) {
        return h;
    }
    s.app_name.clone()
}

fn moment_caption_for(s: &SrSessionItem, clean_title: &str) -> String {
    if let Some(ref note) = s.manual_note {
        let n = note.trim();
        if !n.is_empty() {
            return truncate_chars(n, 140);
        }
    }
    let ws = valid_repo_name_for_session(s);
    let clean_raw = clean_window_title_text(&s.raw_title, &s.app_name);
    let display_raw = ws
        .as_deref()
        .map(|w| strip_slash_workspace_prefix(&clean_raw, w))
        .unwrap_or(clean_raw.as_str());
    if !display_raw.is_empty() && !display_raw.eq_ignore_ascii_case(&s.app_name) {
        return truncate_chars(display_raw, 140);
    }
    clean_title.to_string()
}

fn truncate_chars(s: &str, max: usize) -> String {
    let mut out = String::new();
    for (idx, ch) in s.chars().enumerate() {
        if idx >= max {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

fn query_day_frames_all(conn: &Connection, day_key: &str) -> AppResult<Vec<SrFrameItem>> {
    let page = repo::query_day_frames_page(conn, day_key, None, "all", false, 3000, 0)?;
    Ok(page.frames)
}

/// 基于排序帧列表 + `session_id` 倒排索引的 $O(\log F + k)$ 匹配助手，彻底消除旧版 $O(M \times F)$ 全扫瓶颈。
struct FrameIndex<'a> {
    sorted: Vec<&'a SrFrameItem>,
    by_session: HashMap<i64, Vec<usize>>,
}

impl<'a> FrameIndex<'a> {
    fn build(frames: &'a [SrFrameItem]) -> Self {
        let mut sorted: Vec<&'a SrFrameItem> = frames.iter().collect();
        sorted.sort_by_key(|f| (f.ts_ms, f.id));
        let mut by_session: HashMap<i64, Vec<usize>> = HashMap::new();
        for (idx, f) in sorted.iter().enumerate() {
            if let Some(sid) = f.session_id {
                by_session.entry(sid).or_default().push(idx);
            }
        }
        Self { sorted, by_session }
    }

    fn match_moment(
        &self,
        session_ids: &[i64],
        start_ms: i64,
        end_ms: i64,
        exe_key: &str,
    ) -> Vec<&'a SrFrameItem> {
        let mut indices: Vec<usize> = Vec::new();
        for &sid in session_ids {
            if let Some(list) = self.by_session.get(&sid) {
                indices.extend_from_slice(list);
            }
        }
        // 时间窗口兜底仅收容未绑定 session_id 且同应用的孤立旧帧，避免短途切屏折叠或 ±5s 边界互相串帧
        let lo_ts = start_ms.saturating_sub(5_000);
        let hi_ts = end_ms.saturating_add(5_000);
        let lo = self.sorted.partition_point(|f| f.ts_ms < lo_ts);
        let hi = self.sorted.partition_point(|f| f.ts_ms <= hi_ts);
        for idx in lo..hi {
            let f = self.sorted[idx];
            if f.session_id.is_none()
                && (exe_key.is_empty() || f.exe_key.eq_ignore_ascii_case(exe_key))
            {
                indices.push(idx);
            }
        }
        indices.sort_unstable();
        indices.dedup();
        indices.into_iter().map(|i| self.sorted[i]).collect()
    }
}

/// 1:1 对齐 Screencap `Moments.representative`：
/// 在该活动主导应用/站点中，优先挑出画面停留最久（去重静止跨越时长最大）、非空白过渡标签页的帧，平手时收敛到时间中点。
fn pick_representative_frame<'a>(
    matched: &[&'a SrFrameItem],
    moment_end_ms: i64,
    session_ends: &HashMap<i64, i64>,
) -> Option<&'a SrFrameItem> {
    if matched.is_empty() {
        return None;
    }
    if matched.len() == 1 {
        return Some(matched[0]);
    }
    let n = matched.len();
    let mut dwells: Vec<i64> = Vec::with_capacity(n);
    for i in 0..n {
        let raw_dwell = if i + 1 < n {
            if matched[i + 1].session_id != matched[i].session_id {
                // 跨会话短途切屏桥接时，用当前帧所属会话的真实结束时间计算驻留：
                // 既不把切走期间的空白误算进停留，也不丢失画面静止在本会话内持续的真实驻留
                let sess_end = matched[i]
                    .session_id
                    .and_then(|sid| session_ends.get(&sid).copied())
                    .unwrap_or_else(|| matched[i].ts_ms + 15_000);
                sess_end
                    .min(matched[i + 1].ts_ms)
                    .saturating_sub(matched[i].ts_ms)
            } else {
                matched[i + 1].ts_ms - matched[i].ts_ms
            }
        } else {
            let tail_end = matched[i]
                .session_id
                .and_then(|sid| session_ends.get(&sid).copied())
                .unwrap_or(moment_end_ms);
            (tail_end.max(matched[i].ts_ms + 3_000) - matched[i].ts_ms).min(45_000)
        };
        dwells.push(raw_dwell.clamp(1_000, 180_000));
    }

    let mut place_dwell: HashMap<String, i64> = HashMap::new();
    let place_keys: Vec<String> = matched
        .iter()
        .map(|f| {
            f.domain
                .as_deref()
                .map(clean_host)
                .filter(|d| !d.is_empty())
                .unwrap_or_else(|| f.exe_key.trim().to_ascii_lowercase())
        })
        .collect();
    for (pk, &dw) in place_keys.iter().zip(dwells.iter()) {
        *place_dwell.entry(pk.clone()).or_insert(0) += dw;
    }
    let main_place = place_dwell
        .into_iter()
        .max_by_key(|(_, total)| *total)
        .map(|(k, _)| k);

    let mid = (n - 1) as f64 / 2.0;
    let mut best_idx = n / 2;
    let mut best_score = f64::NEG_INFINITY;
    for i in 0..n {
        if let Some(ref mp) = main_place {
            if &place_keys[i] != mp {
                continue;
            }
        }
        let f = matched[i];
        let mut score = dwells[i] as f64;
        let clean_sub = clean_window_title_text(&f.subwindow_name, &f.app_name);
        if is_transient_window_title(&clean_sub) {
            score *= 0.42;
        } else if !clean_sub.is_empty() {
            score *= 1.12;
        }
        if !f.ocr_text.trim().is_empty() {
            score *= 1.06;
        }
        let dist_ratio = (i as f64 - mid).abs() / (n as f64).max(1.0);
        score *= 1.0 - 0.14 * dist_ratio;
        if score > best_score {
            best_score = score;
            best_idx = i;
        }
    }
    Some(matched[best_idx])
}

#[derive(Clone, Debug)]
struct CompletedSegmentHint {
    start_ms: i64,
    end_ms: i64,
    exe_keys: Vec<String>,
    title: String,
    summary: String,
}

/// 轻量读取时间区间内已完成的 `sr_segments` 根段（5/15/30m 动态归纳），零额外 Token 为简洁模式注入干净事件标题与摘要。
fn load_completed_segments_in_range(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
) -> Vec<CompletedSegmentHint> {
    let Ok(mut stmt) = conn.prepare(
        "SELECT start_ms, end_ms, apps_json, structured_json, output_text
         FROM sr_segments
         WHERE status = 'completed'
           AND merged_into_id IS NULL
           AND end_ms > ?1 AND start_ms < ?2
         ORDER BY start_ms ASC",
    ) else {
        return Vec::new();
    };
    let Ok(rows) = stmt.query_map(params![start_ms, end_ms], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, i64>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, Option<String>>(3)?,
            r.get::<_, Option<String>>(4)?,
        ))
    }) else {
        return Vec::new();
    };

    let mut out = Vec::new();
    for (seg_start, seg_end, apps_json, structured_json, output_text) in rows.flatten() {
        let json_src = structured_json
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| output_text.as_deref().filter(|s| s.trim_start().starts_with('{')));
        let Some(raw_json) = json_src else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<serde_json::Value>(raw_json) else {
            continue;
        };
        let title = val
            .get("title")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        let summary = val
            .get("overall_summary")
            .or_else(|| val.get("summary"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        if title.is_empty() && summary.is_empty() {
            continue;
        }
        let mut exe_keys = Vec::new();
        if let Ok(apps_val) = serde_json::from_str::<Vec<serde_json::Value>>(&apps_json) {
            for item in apps_val {
                if let Some(ek) = item
                    .get("exeKey")
                    .or_else(|| item.get("exe_key"))
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_ascii_lowercase())
                    .filter(|s| !s.is_empty())
                {
                    exe_keys.push(ek);
                }
            }
        }
        out.push(CompletedSegmentHint {
            start_ms: seg_start,
            end_ms: seg_end,
            exe_keys,
            title,
            summary,
        });
    }
    out
}

fn apply_segment_hints(moments: &mut [SimpleMoment], segments: &[CompletedSegmentHint]) {
    if moments.is_empty() || segments.is_empty() {
        return;
    }
    let mut used_title_seg_indices: HashSet<usize> = HashSet::new();
    for m in moments.iter_mut() {
        if m.has_manual_note {
            continue;
        }
        let m_span = (m.end_ms - m.start_ms).max(1);
        let exe_lower = m.exe_key.trim().to_ascii_lowercase();
        let mut best: Option<(usize, i64)> = None;
        for (idx, seg) in segments.iter().enumerate() {
            if seg.end_ms <= m.start_ms {
                continue;
            }
            if seg.start_ms >= m.end_ms {
                break;
            }
            let overlap = (m.end_ms.min(seg.end_ms) - m.start_ms.max(seg.start_ms)).max(0);
            if overlap <= 0 {
                continue;
            }
            let seg_span = (seg.end_ms - seg.start_ms).max(1);
            let app_ok = seg.exe_keys.is_empty()
                || exe_lower.is_empty()
                || seg.exe_keys.iter().any(|k| k == &exe_lower);
            // 兼容 5 分钟 AI 动态段与 5～25 分钟连续工作动态：满足任一侧覆盖 ≥50% 即视为命中，取重叠最大段
            let covers_enough = overlap * 2 >= m_span || overlap * 2 >= seg_span;
            if app_ok && covers_enough && best.is_none_or(|(_, bo)| overlap > bo) {
                best = Some((idx, overlap));
            }
        }
        if let Some((idx, overlap)) = best {
            let seg = &segments[idx];
            let seg_span = (seg.end_ms - seg.start_ms).max(1);
            if !seg.title.is_empty()
                && m_span * 3 >= seg_span
                && used_title_seg_indices.insert(idx)
            {
                m.title = truncate_chars(&seg.title, 48);
            }
            if !seg.summary.is_empty() && (m_span * 4 >= seg_span || overlap >= 90_000) {
                m.caption = truncate_chars(&seg.summary, 180);
            }
        }
    }
}

// 仿照 Screencap（UnderstandingConfig.hardGap = 10m、DayTimeline.detourMinutes = 4.5m、DayChapters.shortMinutes = 6m）
// 将同一意图的连续工作自然收敛为 5～25 分钟一条完整动态，消除高频切窗导致的数十秒碎卡刷屏。
const DIRECT_MERGE_GAP_MS: i64 = 10 * 60_000;
const DETOUR_BRIDGE_GAP_MS: i64 = 6 * 60_000;
const EPISODE_SOFT_SPAN_MS: i64 = 25 * 60_000;
const EPISODE_HARD_SPAN_MS: i64 = 30 * 60_000;
const EPISODE_MIN_ACTIVE_BEFORE_SPLIT_MS: i64 = 5 * 60_000;
const EPISODE_TITLE_SPLIT_MIN_SPAN_MS: i64 = 8 * 60_000;
const EPISODE_TITLE_SPLIT_MIN_SESSION_MS: i64 = 45_000;
const EPHEMERAL_GLANCE_MS: i64 = 5_000;

fn is_ephemeral_glance(m: &SimpleMoment) -> bool {
    m.duration_ms < EPHEMERAL_GLANCE_MS && !m.has_manual_note
}

/// 判断两个已去噪窗口标题是否属于同主题下的同一子任务意图（空白/裸应用名/前缀包含视为同一意图）。
fn is_same_intent_title(prev_title: &str, next_title: &str, app_name: &str) -> bool {
    let a = prev_title.trim();
    let b = next_title.trim();
    if a.is_empty() || b.is_empty() {
        return true;
    }
    if a.eq_ignore_ascii_case(b) {
        return true;
    }
    let app = app_name.trim();
    if !app.is_empty() && (a.eq_ignore_ascii_case(app) || b.eq_ignore_ascii_case(app)) {
        return true;
    }
    let al = a.to_ascii_lowercase();
    let bl = b.to_ascii_lowercase();
    al.contains(&bl) || bl.contains(&al)
}

fn build_day_moments(
    sessions: &[SrSessionItem],
    frame_index: &FrameIndex<'_>,
    catalog: &CatalogMeta,
    prefs: &SimplePrefs,
) -> (Vec<SimpleMoment>, Vec<SimpleAwayGap>) {
    let mut away_gaps = Vec::new();
    let mut active_sessions: Vec<&SrSessionItem> = Vec::new();

    for s in sessions {
        if s.stage == "away" || s.source == "away" {
            if s.duration_ms >= 5 * 60_000 {
                away_gaps.push(SimpleAwayGap {
                    start_ms: s.start_ms,
                    end_ms: s.end_ms,
                    duration_ms: s.duration_ms,
                });
            }
            continue;
        }
        if s.duration_ms <= 0 {
            continue;
        }
        active_sessions.push(s);
    }
    active_sessions.sort_by_key(|s| s.start_ms);

    // Screencap 同款连续意图动态合并：
    // - 同主题紧邻会话允许 ≤10m（hardGap）接续；
    // - 中途切去其他主题/窗口 ≤6m（detour bridge）再回到同一主题时自动续接（不吞并切屏时间与帧）；
    // - 单条动态跨度满 25m（且已累积 ≥5m 活跃）或硬上限 30m、或在 ≥5m 活跃后持续切到同主题另一子任务时自动开新动态，
    //   严守手动拆分断点（split_breaks）与离开断点（away_gaps）。
    let mut moments: Vec<SimpleMoment> = Vec::new();
    let mut longest_session_ms: Vec<i64> = Vec::new();
    let mut last_episode_by_thread: HashMap<String, usize> = HashMap::new();
    let mut last_active_thread_key: Option<String> = None;

    for s in active_sessions {
        let (tkey, tname) = base_thread_key_and_name(s, prefs, catalog);
        let color_index = stable_hash_index(&tkey);
        let title = moment_title_for(s);
        let caption = moment_caption_for(s, &title);
        let eff_domain = effective_domain_for_session(s);
        let has_manual = s
            .manual_note
            .as_deref()
            .is_some_and(|n| !n.trim().is_empty());
        let raw_title_opt = {
            let rt = s.raw_title.trim();
            if !rt.is_empty() && !rt.eq_ignore_ascii_case(&s.app_name) {
                Some(truncate_chars(rt, 140))
            } else {
                None
            }
        };
        let exe_path = s.app_id.and_then(|id| catalog.exe_paths.get(&id).cloned());

        let mut merge_target_idx: Option<usize> = None;
        if !prefs.split_breaks.contains(&s.id) {
            if let Some(&prev_idx) = last_episode_by_thread.get(&tkey) {
                let prev = &moments[prev_idx];
                let gap = s.start_ms - prev.end_ms;
                let is_direct_adjacent = last_active_thread_key.as_deref() == Some(tkey.as_str());
                let max_gap = if is_direct_adjacent {
                    DIRECT_MERGE_GAP_MS
                } else {
                    DETOUR_BRIDGE_GAP_MS
                };
                // 区间相交检测：离开记录与间隙哪怕边界轻微重叠也绝不跨离开合并
                let crossed_away = away_gaps
                    .iter()
                    .any(|g| g.end_ms > prev.end_ms && g.start_ms < s.start_ms);
                let merged_span = s.end_ms.max(prev.end_ms) - prev.start_ms;
                let hit_hard_cap = merged_span > EPISODE_HARD_SPAN_MS;
                let hit_soft_cap = merged_span > EPISODE_SOFT_SPAN_MS
                    && prev.duration_ms >= EPISODE_MIN_ACTIVE_BEFORE_SPLIT_MS;
                let hit_intent_switch = !has_manual
                    && prev.duration_ms >= EPISODE_MIN_ACTIVE_BEFORE_SPLIT_MS
                    && merged_span > EPISODE_TITLE_SPLIT_MIN_SPAN_MS
                    && s.duration_ms >= EPISODE_TITLE_SPLIT_MIN_SESSION_MS
                    && !is_same_intent_title(&prev.title, &title, &s.app_name);

                if !crossed_away
                    && (-5_000..=max_gap).contains(&gap)
                    && !hit_hard_cap
                    && !hit_soft_cap
                    && !hit_intent_switch
                {
                    merge_target_idx = Some(prev_idx);
                }
            }
        }

        if let Some(idx) = merge_target_idx {
            let target = &mut moments[idx];
            let non_overlap_dur = (s.end_ms - s.start_ms.max(target.end_ms)).max(0);
            target.session_ids.push(s.id);
            target.end_ms = target.end_ms.max(s.end_ms);
            target.duration_ms += non_overlap_dur;
            if has_manual {
                target.has_manual_note = true;
            }
            if (has_manual || s.duration_ms > longest_session_ms[idx]) && !title.is_empty() {
                longest_session_ms[idx] = longest_session_ms[idx].max(s.duration_ms);
                target.title = title;
                target.caption = caption;
                if raw_title_opt.is_some() {
                    target.raw_title = raw_title_opt;
                }
            }
            if target.app_icon.is_none() && s.app_icon.is_some() {
                target.app_icon = s.app_icon.clone();
            }
            if target.domain.is_none() && eff_domain.is_some() {
                target.domain = eff_domain;
            }
            last_active_thread_key = Some(tkey);
            continue;
        }

        let new_idx = moments.len();
        longest_session_ms.push(s.duration_ms);
        last_episode_by_thread.insert(tkey.clone(), new_idx);
        last_active_thread_key = Some(tkey.clone());
        moments.push(SimpleMoment {
            id: s.id,
            session_ids: vec![s.id],
            thread_key: tkey,
            thread_name: tname,
            color_index,
            start_ms: s.start_ms,
            end_ms: s.end_ms,
            duration_ms: s.duration_ms,
            title,
            caption,
            raw_title: raw_title_opt,
            app_name: s.app_name.clone(),
            app_icon: s.app_icon.clone(),
            exe_key: s.exe_key.clone(),
            exe_path,
            domain: eff_domain,
            frame_count: 0,
            cover: None,
            has_manual_note: has_manual,
        });
    }

    // $O(M \log F)$ 关联时间区间抓帧 + Screencap 同款「最长驻留代表帧」选图
    let session_ends: HashMap<i64, i64> = sessions.iter().map(|s| (s.id, s.end_ms)).collect();
    for m in &mut moments {
        let matched = frame_index.match_moment(&m.session_ids, m.start_ms, m.end_ms, &m.exe_key);
        m.frame_count = matched.len();
        if let Some(pick) = pick_representative_frame(&matched, m.end_ms, &session_ends) {
            m.cover = Some(SimpleFrameRef::from_frame(pick, Some(0)));
        }
    }

    (moments, away_gaps)
}

fn day_key_shifted(day_key: &str, delta_days: i64) -> Option<String> {
    let dt = NaiveDate::parse_from_str(day_key, "%Y-%m-%d").ok()?;
    let shifted = dt + Duration::days(delta_days);
    Some(shifted.format("%Y-%m-%d").to_string())
}

fn ms_to_day_key(ts_ms: i64) -> String {
    Local
        .timestamp_millis_opt(ts_ms)
        .single()
        .map(|dt| dt.format("%Y-%m-%d").to_string())
        .unwrap_or_else(|| Local::now().format("%Y-%m-%d").to_string())
}

fn query_active_days_in_month(conn: &Connection, day_key: &str) -> Vec<String> {
    let Ok(dt) = NaiveDate::parse_from_str(day_key, "%Y-%m-%d") else {
        return Vec::new();
    };
    // 覆盖前后相邻月份（共 3 个月窗口），日历弹出层翻月时无需额外 IPC 即可持续显示有记录圆点
    let prev_month_start = if dt.month() == 1 {
        NaiveDate::from_ymd_opt(dt.year() - 1, 12, 1)
    } else {
        NaiveDate::from_ymd_opt(dt.year(), dt.month() - 1, 1)
    }
    .unwrap_or(dt - Duration::days(31));
    let after_next_month = match dt.month() {
        11 => NaiveDate::from_ymd_opt(dt.year() + 1, 1, 1),
        12 => NaiveDate::from_ymd_opt(dt.year() + 1, 2, 1),
        m => NaiveDate::from_ymd_opt(dt.year(), m + 2, 1),
    }
    .unwrap_or(dt + Duration::days(62));

    let Some(start_dt) = prev_month_start.and_hms_opt(0, 0, 0) else {
        return Vec::new();
    };
    let Some(end_dt) = after_next_month.and_hms_opt(0, 0, 0) else {
        return Vec::new();
    };
    let start_ms = Local
        .from_local_datetime(&start_dt)
        .earliest()
        .map(|d| d.timestamp_millis())
        .unwrap_or(0);
    let end_ms = Local
        .from_local_datetime(&end_dt)
        .earliest()
        .map(|d| d.timestamp_millis())
        .unwrap_or(i64::MAX);

    let mut out = BTreeMap::<String, ()>::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT start_ms FROM sr_sessions
         WHERE start_ms >= ?1 AND start_ms < ?2 AND stage != 'away' AND source != 'away'",
    ) {
        if let Ok(rows) = stmt.query_map(params![start_ms, end_ms], |r| r.get::<_, i64>(0)) {
            for ts in rows.flatten() {
                out.insert(ms_to_day_key(ts), ());
            }
        }
    }
    out.into_keys().collect()
}

fn build_headline(threads: &[SimpleDayThread], is_today: bool, has_frames: bool) -> String {
    if threads.is_empty() {
        return if is_today && has_frames {
            "今日记录进行中".into()
        } else {
            "平静的一天".into()
        };
    }
    let names: Vec<&str> = threads.iter().take(3).map(|t| t.name.as_str()).collect();
    match names.len() {
        1 => format!("专注于 {}", names[0]),
        2 => format!("{} 与 {}", names[0], names[1]),
        _ => format!("{}、{} 与 {}", names[0], names[1], names[2]),
    }
}

// ───────────────────────── 对外查询接口 ─────────────────────────

fn apply_deduped_cover_fallback(all_moments: &mut [SimpleMoment], frames: &[SrFrameItem]) {
    if frames.is_empty() || !all_moments.iter().any(|m| m.cover.is_none()) {
        return;
    }
    for m in all_moments.iter_mut() {
        if m.cover.is_some() {
            continue;
        }
        let mid_ts = (m.start_ms + m.end_ms) / 2;
        let exe_lower = m.exe_key.trim().to_ascii_lowercase();
        let title_lower = m.title.trim().to_ascii_lowercase();
        let mut best_same_sub: Option<(i64, &SrFrameItem)> = None;
        let mut best_same_app: Option<(i64, &SrFrameItem)> = None;
        for f in frames {
            if !f.exe_key.eq_ignore_ascii_case(&exe_lower) {
                continue;
            }
            if !frame_matches_thread_scope(
                &m.thread_key,
                m.domain.as_deref(),
                &f.exe_key,
                f.domain.as_deref(),
                &f.subwindow_name,
            ) {
                continue;
            }
            let dist = (f.ts_ms - mid_ts).abs();
            if dist <= 120_000 && best_same_app.is_none_or(|(bd, _)| dist < bd) {
                best_same_app = Some((dist, f));
            }
            if !title_lower.is_empty() && dist <= 600_000 {
                let f_sub_clean = clean_window_title_text(&f.subwindow_name, &f.app_name)
                    .to_ascii_lowercase();
                if (f_sub_clean == title_lower
                    || f.subwindow_name.trim().to_ascii_lowercase() == title_lower)
                    && best_same_sub.is_none_or(|(bd, _)| dist < bd)
                {
                    best_same_sub = Some((dist, f));
                }
            }
        }
        if let Some((_, pick)) = best_same_sub.or(best_same_app) {
            m.cover = Some(SimpleFrameRef::from_frame(pick, Some(0)));
        }
    }
}

/// 内部共享日查询核心：跨日聚合（时光机、唤回浮层、单时刻详情）复用同份 `prefs` 与 `catalog`，
/// 跳过重复的 3 个月活跃日全扫与 AI 标题查询，并在无会话日直接跳过帧扫描。
fn query_day_core(
    conn: &Connection,
    day_key: &str,
    prefs: &SimplePrefs,
    catalog: &CatalogMeta,
    ai_headlines: Option<&HashMap<String, String>>,
    include_calendar_and_recent: bool,
) -> AppResult<(SimpleDayPayload, Vec<SrSessionItem>, Vec<SrFrameItem>)> {
    let overview = repo::query_day_overview(conn, day_key)?;
    let frames = if overview.sessions.is_empty() && !include_calendar_and_recent {
        Vec::new()
    } else {
        query_day_frames_all(conn, day_key)?
    };
    let frame_index = FrameIndex::build(&frames);

    let (mut all_moments, away_gaps) =
        build_day_moments(&overview.sessions, &frame_index, catalog, prefs);
    let active_ms: i64 = all_moments.iter().map(|m| m.duration_ms).sum();

    // 静态画面去重或短暂停留可能导致部分同应用时刻缺少专属新帧：仅在同日同应用就近回退封面
    apply_deduped_cover_fallback(&mut all_moments, &frames);

    // 零额外 Token 融合已完成的 sr_segments（5/15/30m 动态归纳短标题与详细摘要）
    if !all_moments.is_empty() {
        let segments =
            load_completed_segments_in_range(conn, overview.day_start_ms, overview.day_end_ms);
        apply_segment_hints(&mut all_moments, &segments);
    }

    let mut recent_frames: Vec<SimpleFrameRef> = if include_calendar_and_recent {
        frames
            .iter()
            .rev()
            .take(6)
            .map(|f| SimpleFrameRef::from_frame(f, Some(0)))
            .collect()
    } else {
        Vec::new()
    };

    // 仅在单日查询时收集每时刻均匀抽样帧（用于时间轴滑块与 DayStrip 实时随位置变画面预览），跨日聚合跳过保持零额外开销
    let mut moment_frames: HashMap<i64, Vec<SimpleFrameRef>> = HashMap::new();
    if include_calendar_and_recent {
        let per_moment_cap = if all_moments.len() <= 30 {
            24usize
        } else if all_moments.len() <= 80 {
            12usize
        } else {
            6usize
        };
        for m in &all_moments {
            let matched =
                frame_index.match_moment(&m.session_ids, m.start_ms, m.end_ms, &m.exe_key);
            if matched.is_empty() {
                continue;
            }
            let sampled: Vec<SimpleFrameRef> = if matched.len() <= per_moment_cap {
                matched
                    .iter()
                    .map(|f| SimpleFrameRef::from_frame(f, Some(0)))
                    .collect()
            } else {
                let last = matched.len() - 1;
                (0..per_moment_cap)
                    .map(|i| {
                        let idx = (i * last) / (per_moment_cap - 1);
                        SimpleFrameRef::from_frame(matched[idx], Some(0))
                    })
                    .collect()
            };
            moment_frames.insert(m.id, sampled);
        }
    }

    // 为封面帧、抽样预览帧与近期预览帧批量注入前台窗口归一化裁剪框（老帧无记录保持 None 自动回退全屏）
    let mut need_meta_ids: Vec<i64> = all_moments
        .iter()
        .filter_map(|m| m.cover.as_ref().map(|c| c.id))
        .collect();
    for list in moment_frames.values() {
        need_meta_ids.extend(list.iter().map(|f| f.id));
    }
    need_meta_ids.extend(recent_frames.iter().map(|f| f.id));
    let meta_map = load_frame_meta_map(conn, &need_meta_ids);
    for m in &mut all_moments {
        if let Some(ref mut c) = m.cover {
            c.window_crop = meta_map.get(&c.id).and_then(|meta| meta.crop);
        }
    }
    for list in moment_frames.values_mut() {
        for f in list {
            f.window_crop = meta_map.get(&f.id).and_then(|meta| meta.crop);
        }
    }
    for f in &mut recent_frames {
        f.window_crop = meta_map.get(&f.id).and_then(|meta| meta.crop);
    }

    let (span_start_ms, span_end_ms) = if let Some(first) = all_moments.first() {
        let start = first.start_ms;
        let max_end = all_moments.iter().map(|m| m.end_ms).max().unwrap_or(start);
        (start, max_end.max(start + 60_000))
    } else {
        (0, 0)
    };

    // 按 Thread 分组并计算累计时长与阶段分布
    let mut thread_map: HashMap<String, SimpleDayThread> = HashMap::new();
    let mut stage_votes: HashMap<String, HashMap<&'static str, i64>> = HashMap::new();

    for s in &overview.sessions {
        if s.stage == "away" || s.source == "away" || s.duration_ms <= 0 {
            continue;
        }
        let (tkey, _) = base_thread_key_and_name(s, prefs, catalog);
        *stage_votes
            .entry(tkey)
            .or_default()
            .entry(stage_to_category(&s.stage))
            .or_insert(0) += s.duration_ms;
    }

    for m in &all_moments {
        let entry = thread_map
            .entry(m.thread_key.clone())
            .or_insert_with(|| SimpleDayThread {
                key: m.thread_key.clone(),
                name: m.thread_name.clone(),
                color_index: m.color_index,
                category: "work".into(),
                icon_rel_path: m.app_icon.clone(),
                domain: m.domain.clone(),
                duration_ms: 0,
                segments: Vec::new(),
                moments: Vec::new(),
            });
        entry.duration_ms += m.duration_ms;
        if entry.icon_rel_path.is_none() && m.app_icon.is_some() {
            entry.icon_rel_path = m.app_icon.clone();
        }
        entry.moments.push(m.clone());
    }

    let mut threads: Vec<SimpleDayThread> = thread_map
        .into_values()
        .map(|mut t| {
            t.category = prefs
                .categories
                .get(&t.key)
                .cloned()
                .unwrap_or_else(|| {
                    stage_votes
                        .get(&t.key)
                        .and_then(|v| v.iter().max_by_key(|(_, ms)| *ms).map(|(k, _)| (*k).into()))
                        .unwrap_or_else(|| "work".into())
                });
            // 每个 Thread 区块在今日页优先展示最多 3 张有实拍封面的代表截图，绝不用无图空白卡片凑数；
            // 仅当整条主题全天无截屏（例如本软件自身或仅计时应用）时保留最多 3 条供前端以紧凑胶囊行展示
            t.moments.sort_by_key(|m| std::cmp::Reverse(m.duration_ms));
            let mut key_moments: Vec<SimpleMoment> = t
                .moments
                .iter()
                .filter(|m| m.cover.is_some())
                .take(3)
                .cloned()
                .collect();
            if key_moments.is_empty() {
                key_moments = t.moments.iter().take(3).cloned().collect();
            }
            key_moments.sort_by_key(|m| m.start_ms);
            t.moments = key_moments;
            t
        })
        .collect();

    threads.sort_by(|a, b| b.duration_ms.cmp(&a.duration_ms));
    // 过滤全天累计 <5s 且无手动记录的偶发 Alt-Tab 幽灵主题（仅当当天已有 ≥5s 正式主题时生效；active_ms 与 all_moments 完整保留）
    if threads.iter().any(|t| t.duration_ms >= EPHEMERAL_GLANCE_MS) {
        threads.retain(|t| {
            t.duration_ms >= EPHEMERAL_GLANCE_MS
                || t.moments.iter().any(|m| m.has_manual_note)
        });
    }

    // 基于真实不重叠会话构建 DayStrip 与各主题火花线（即便两个主题跨短途切屏交替推进，也绝不互相遮盖），
    // 每段彩条仍指向它所属的 5～25 分钟父级 Moment，悬停/点击无缝打开对应动态与精确时刻画面。
    let shown_keys: HashSet<String> = threads.iter().take(8).map(|t| t.key.clone()).collect();
    let mut session_to_moment: HashMap<i64, usize> = HashMap::new();
    for (m_idx, m) in all_moments.iter().enumerate() {
        for &sid in &m.session_ids {
            session_to_moment.insert(sid, m_idx);
        }
    }
    let mut ordered_sessions: Vec<&SrSessionItem> = overview
        .sessions
        .iter()
        .filter(|s| s.stage != "away" && s.source != "away" && s.duration_ms > 0)
        .collect();
    ordered_sessions.sort_by_key(|s| s.start_ms);

    let mut strip: Vec<SimpleStripSegment> = Vec::new();
    let mut thread_segments: HashMap<String, Vec<[i64; 2]>> = HashMap::new();
    for s in ordered_sessions {
        let Some(&m_idx) = session_to_moment.get(&s.id) else {
            continue;
        };
        let parent = &all_moments[m_idx];
        let is_top = shown_keys.contains(&parent.thread_key);
        if let Some(last) = strip.last_mut() {
            if last.thread_key == parent.thread_key
                && last.moment_id == parent.id
                && s.start_ms - last.end_ms <= 90_000
                && s.start_ms >= last.start_ms
            {
                last.end_ms = last.end_ms.max(s.end_ms);
                if let Some(segs) = thread_segments.get_mut(&parent.thread_key) {
                    if let Some(last_seg) = segs.last_mut() {
                        last_seg[1] = last_seg[1].max(s.end_ms);
                    }
                }
                continue;
            }
        }
        strip.push(SimpleStripSegment {
            moment_id: parent.id,
            thread_key: parent.thread_key.clone(),
            color_index: parent.color_index,
            start_ms: s.start_ms,
            end_ms: s.end_ms,
            is_top_thread: is_top,
        });
        thread_segments
            .entry(parent.thread_key.clone())
            .or_default()
            .push([s.start_ms, s.end_ms]);
    }
    for t in &mut threads {
        if let Some(segs) = thread_segments.remove(&t.key) {
            t.segments = segs;
        }
    }

    let headline = if include_calendar_and_recent {
        let today_key = Local::now().format("%Y-%m-%d").to_string();
        ai_headlines
            .and_then(|m| m.get(day_key))
            .filter(|h| !h.trim().is_empty())
            .cloned()
            .unwrap_or_else(|| build_headline(&threads, day_key == today_key, !frames.is_empty()))
    } else {
        String::new()
    };

    let active_days_in_month = if include_calendar_and_recent {
        query_active_days_in_month(conn, day_key)
    } else {
        Vec::new()
    };

    Ok((
        SimpleDayPayload {
            day_key: day_key.to_string(),
            headline,
            active_ms,
            span_start_ms,
            span_end_ms,
            threads,
            strip,
            away_gaps,
            all_moments,
            moment_frames,
            recent_frames,
            active_days_in_month,
        },
        overview.sessions,
        frames,
    ))
}

pub fn query_day(conn: &Connection, day_key: &str) -> AppResult<SimpleDayPayload> {
    let prefs = load_prefs(conn);
    let catalog = load_catalog_meta(conn);
    let ai_headlines = load_ai_headlines(conn);
    let (payload, _, _) =
        query_day_core(conn, day_key, &prefs, &catalog, Some(&ai_headlines), true)?;
    Ok(payload)
}

fn resolve_scope_bounds_ms(end_day_key: &str, days: i64) -> AppResult<(i64, i64)> {
    if days <= 0 {
        // 全历史模式：覆盖所有历史直至最新记录（即使顶栏日期曾翻到某一天也不漏掉最新动态）
        return Ok((0, i64::MAX));
    }
    let span = days.clamp(1, 3650);
    let (_, end_bound) = repo::local_day_bounds(end_day_key)?;
    let start_dk = day_key_shifted(end_day_key, -(span - 1))
        .unwrap_or_else(|| end_day_key.to_string());
    let (start_bound, _) = repo::local_day_bounds(&start_dk)?;
    Ok((start_bound, end_bound))
}

struct LiteCoverCandidate {
    frame: SimpleFrameRef,
    session_id: Option<i64>,
    exe_key: String,
}

fn load_lite_cover_candidates(
    conn: &Connection,
    lo_ts: i64,
    hi_ts: i64,
    limit: i64,
) -> Vec<LiteCoverCandidate> {
    let Ok(mut stmt) = conn.prepare(
        "SELECT f.id, f.ts_ms, f.session_id, f.rel_path, COALESCE(f.file_rev, 1),
                f.width, f.height, a.exe_key, a.display_name, a.icon_rel_path,
                t.domain, COALESCE(t.subwindow_name, ''), f.ocr_blocks_json
         FROM sr_frames f
         JOIN sr_apps a ON a.id = f.app_id
         LEFT JOIN sr_title_dict t ON t.id = f.title_id
         WHERE f.ts_ms >= ?1 AND f.ts_ms <= ?2
         ORDER BY f.ts_ms ASC, f.id ASC
         LIMIT ?3",
    ) else {
        return Vec::new();
    };
    let Ok(rows) = stmt.query_map(params![lo_ts, hi_ts, limit], |r| {
        let raw_meta: Option<String> = r.get(12)?;
        let window_crop = raw_meta.as_deref().and_then(|m| parse_frame_meta(m).crop);
        Ok(LiteCoverCandidate {
            session_id: r.get(2)?,
            exe_key: r.get(7)?,
            frame: SimpleFrameRef {
                id: r.get(0)?,
                ts_ms: r.get(1)?,
                rel_path: r.get(3)?,
                file_rev: r.get(4)?,
                width: r.get(5)?,
                height: r.get(6)?,
                app_name: r.get(8)?,
                app_icon: r.get(9)?,
                domain: r.get(10)?,
                subwindow_name: r.get(11)?,
                ocr_text: String::new(),
                window_crop,
                moment_id: None,
            },
        })
    }) else {
        return Vec::new();
    };
    rows.flatten().collect()
}

fn pick_cover_for_window(
    conn: &Connection,
    session_ids: &[i64],
    session_ends: &[(i64, i64)],
    start_ms: i64,
    end_ms: i64,
    exe_key: &str,
    thread_key: &str,
    domain: Option<&str>,
) -> Option<SimpleFrameRef> {
    let raw = load_lite_cover_candidates(
        conn,
        start_ms.saturating_sub(5_000),
        end_ms.saturating_add(5_000),
        300,
    );
    let matched: Vec<&LiteCoverCandidate> = raw
        .iter()
        .filter(|c| {
            c.session_id.is_some_and(|sid| session_ids.contains(&sid))
                || (c.session_id.is_none()
                    && (exe_key.is_empty() || c.exe_key.eq_ignore_ascii_case(exe_key)))
        })
        .collect();

    if !matched.is_empty() {
        if matched.len() == 1 {
            return Some(matched[0].frame.clone());
        }
        let n = matched.len();
        let mut dwells: Vec<i64> = Vec::with_capacity(n);
        let find_session_end = |sid: i64| -> Option<i64> {
            session_ends
                .iter()
                .find(|(id, _)| *id == sid)
                .map(|(_, end)| *end)
        };
        for i in 0..n {
            let raw_dwell = if i + 1 < n {
                if matched[i + 1].session_id != matched[i].session_id {
                    let sess_end = matched[i]
                        .session_id
                        .and_then(find_session_end)
                        .unwrap_or_else(|| matched[i].frame.ts_ms + 15_000);
                    sess_end
                        .min(matched[i + 1].frame.ts_ms)
                        .saturating_sub(matched[i].frame.ts_ms)
                } else {
                    matched[i + 1].frame.ts_ms - matched[i].frame.ts_ms
                }
            } else {
                let tail_end = matched[i]
                    .session_id
                    .and_then(find_session_end)
                    .unwrap_or(end_ms);
                (tail_end.max(matched[i].frame.ts_ms + 3_000) - matched[i].frame.ts_ms).min(45_000)
            };
            dwells.push(raw_dwell.clamp(1_000, 180_000));
        }
        let mut place_dwell: HashMap<String, i64> = HashMap::new();
        let place_keys: Vec<String> = matched
            .iter()
            .map(|c| {
                c.frame
                    .domain
                    .as_deref()
                    .map(clean_host)
                    .filter(|d| !d.is_empty())
                    .unwrap_or_else(|| c.exe_key.trim().to_ascii_lowercase())
            })
            .collect();
        for (pk, &dw) in place_keys.iter().zip(dwells.iter()) {
            *place_dwell.entry(pk.clone()).or_insert(0) += dw;
        }
        let main_place = place_dwell
            .into_iter()
            .max_by_key(|(_, total)| *total)
            .map(|(k, _)| k);

        let mid = (n - 1) as f64 / 2.0;
        let mut best_idx = n / 2;
        let mut best_score = f64::NEG_INFINITY;
        for i in 0..n {
            if let Some(ref mp) = main_place {
                if &place_keys[i] != mp {
                    continue;
                }
            }
            let f = &matched[i].frame;
            let mut score = dwells[i] as f64;
            let clean_sub = clean_window_title_text(&f.subwindow_name, &f.app_name);
            if is_transient_window_title(&clean_sub) {
                score *= 0.42;
            } else if !clean_sub.is_empty() {
                score *= 1.12;
            }
            if f.window_crop.is_some() {
                score *= 1.06;
            }
            let dist_ratio = (i as f64 - mid).abs() / (n as f64).max(1.0);
            score *= 1.0 - 0.14 * dist_ratio;
            if score > best_score {
                best_score = score;
                best_idx = i;
            }
        }
        return Some(matched[best_idx].frame.clone());
    }

    if !exe_key.is_empty() {
        let mid_ts = (start_ms + end_ms) / 2;
        let nearby = load_lite_cover_candidates(
            conn,
            start_ms.saturating_sub(120_000),
            end_ms.saturating_add(120_000),
            80,
        );
        return nearby
            .into_iter()
            .filter(|c| {
                c.exe_key.eq_ignore_ascii_case(exe_key)
                    && frame_matches_thread_scope(
                        thread_key,
                        domain,
                        &c.exe_key,
                        c.frame.domain.as_deref(),
                        &c.frame.subwindow_name,
                    )
            })
            .min_by_key(|c| (c.frame.ts_ms - mid_ts).abs())
            .map(|c| c.frame);
    }
    None
}

pub fn query_threads_week(
    conn: &Connection,
    end_day_key: &str,
    days: i64,
) -> AppResult<SimpleThreadsPayload> {
    let prefs = load_prefs(conn);
    let catalog = load_catalog_meta(conn);
    let normalized_days = if days <= 0 { 0 } else { days.clamp(1, 3650) };
    let (range_start_ms, range_end_ms) = resolve_scope_bounds_ms(end_day_key, normalized_days)?;
    let sessions = repo::load_sessions_in_range(conn, range_start_ms, range_end_ms)?;

    let mut by_day: BTreeMap<String, Vec<SrSessionItem>> = BTreeMap::new();
    for s in sessions {
        by_day
            .entry(ms_to_day_key(s.start_ms))
            .or_default()
            .push(s);
    }

    struct CandidateWindow {
        session_ids: Vec<i64>,
        session_ends: Vec<(i64, i64)>,
        start_ms: i64,
        end_ms: i64,
        duration_ms: i64,
        exe_key: String,
    }
    struct ThreadAgg {
        tile: SimpleThreadTile,
        stage_votes: HashMap<&'static str, i64>,
        top_moments: Vec<CandidateWindow>,
    }

    let empty_frames: Vec<SrFrameItem> = Vec::new();
    let empty_index = FrameIndex::build(&empty_frames);
    let mut agg: HashMap<String, ThreadAgg> = HashMap::new();

    for (dk, day_sessions) in by_day {
        let mut day_stage_votes: HashMap<String, HashMap<&'static str, i64>> = HashMap::new();
        for s in &day_sessions {
            if s.stage == "away" || s.source == "away" || s.duration_ms <= 0 {
                continue;
            }
            let (tk, _) = base_thread_key_and_name(s, &prefs, &catalog);
            *day_stage_votes
                .entry(tk)
                .or_default()
                .entry(stage_to_category(&s.stage))
                .or_insert(0) += s.duration_ms;
        }

        let (day_moments, _) = build_day_moments(&day_sessions, &empty_index, &catalog, &prefs);
        if day_moments.is_empty() {
            continue;
        }
        let day_start = day_moments.first().map(|m| m.start_ms).unwrap_or(0);
        let day_end = day_moments
            .iter()
            .map(|m| m.end_ms)
            .max()
            .unwrap_or(day_start)
            .max(day_start + 60_000);
        let day_span = [day_start, day_end];

        let mut per_thread: HashMap<String, Vec<SimpleMoment>> = HashMap::new();
        for m in day_moments {
            per_thread.entry(m.thread_key.clone()).or_default().push(m);
        }

        let day_session_ends: HashMap<i64, i64> =
            day_sessions.iter().map(|s| (s.id, s.end_ms)).collect();
        for (tkey, t_moments) in per_thread {
            let first = &t_moments[0];
            let day_dur: i64 = t_moments.iter().map(|m| m.duration_ms).sum();
            let day_segs: Vec<[i64; 2]> = t_moments.iter().map(|m| [m.start_ms, m.end_ms]).collect();
            let entry = agg.entry(tkey.clone()).or_insert_with(|| ThreadAgg {
                tile: SimpleThreadTile {
                    key: tkey.clone(),
                    name: first.thread_name.clone(),
                    color_index: first.color_index,
                    category: "work".into(),
                    icon_rel_path: first.app_icon.clone(),
                    domain: first.domain.clone(),
                    week_ms: 0,
                    active_days: 0,
                    latest_day_key: dk.clone(),
                    lane_span: day_span,
                    lane_segments: day_segs.clone(),
                    cover: None,
                },
                stage_votes: HashMap::new(),
                top_moments: Vec::new(),
            });

            entry.tile.week_ms += day_dur;
            entry.tile.active_days += 1;
            if let Some(votes) = day_stage_votes.get(&tkey) {
                for (&cat, &ms) in votes {
                    *entry.stage_votes.entry(cat).or_insert(0) += ms;
                }
            }
            if dk >= entry.tile.latest_day_key {
                entry.tile.name = first.thread_name.clone();
                entry.tile.latest_day_key = dk.clone();
                entry.tile.lane_span = day_span;
                entry.tile.lane_segments = day_segs;
            }
            if entry.tile.icon_rel_path.is_none() {
                entry.tile.icon_rel_path = t_moments.iter().find_map(|m| m.app_icon.clone());
            }
            if entry.tile.domain.is_none() {
                entry.tile.domain = t_moments.iter().find_map(|m| m.domain.clone());
            }
            for m in t_moments {
                let sess_ends: Vec<(i64, i64)> = m
                    .session_ids
                    .iter()
                    .filter_map(|sid| day_session_ends.get(sid).map(|&end| (*sid, end)))
                    .collect();
                entry.top_moments.push(CandidateWindow {
                    session_ids: m.session_ids,
                    session_ends: sess_ends,
                    start_ms: m.start_ms,
                    end_ms: m.end_ms,
                    duration_ms: m.duration_ms,
                    exe_key: m.exe_key,
                });
            }
            entry
                .top_moments
                .sort_by(|a, b| b.duration_ms.cmp(&a.duration_ms));
            entry.top_moments.truncate(3);
        }
    }

    let mut ranked: Vec<ThreadAgg> = agg
        .into_values()
        .map(|mut item| {
            item.tile.category = prefs
                .categories
                .get(&item.tile.key)
                .cloned()
                .unwrap_or_else(|| {
                    item.stage_votes
                        .iter()
                        .max_by_key(|(_, ms)| *ms)
                        .map(|(k, _)| (*k).into())
                        .unwrap_or_else(|| "work".into())
                });
            item
        })
        .collect();
    ranked.sort_by(|a, b| b.tile.week_ms.cmp(&a.tile.week_ms));
    // 过滤整个统计窗口累计 <5s 的偶发切窗幽灵主题，避免主题总览底部出现成排 0m 空卡，同时省去无效封面点查
    if ranked.iter().any(|item| item.tile.week_ms >= EPHEMERAL_GLANCE_MS) {
        ranked.retain(|item| item.tile.week_ms >= EPHEMERAL_GLANCE_MS);
    }

    // 从每个主题投入最长的代表性活动窗口中挑选最长驻留封面帧（利用 idx_sr_frames_ts 毫秒级点查，不读 ocr_text）
    let mut tiles: Vec<SimpleThreadTile> = Vec::with_capacity(ranked.len());
    for mut item in ranked {
        for cand in &item.top_moments {
            if let Some(cover) = pick_cover_for_window(
                conn,
                &cand.session_ids,
                &cand.session_ends,
                cand.start_ms,
                cand.end_ms,
                &cand.exe_key,
                &item.tile.key,
                item.tile.domain.as_deref(),
            ) {
                item.tile.cover = Some(cover);
                break;
            }
        }
        tiles.push(item.tile);
    }

    Ok(SimpleThreadsPayload {
        end_day_key: end_day_key.to_string(),
        days: normalized_days,
        tiles,
    })
}

/// 查询单个主题的跨日动态流（从最新到最早）：
/// - `days <= 0` 表示查「全部历史」（对齐 Screencap `ThreadDetailView`），`> 0` 表示查对应天数范围；
/// - 单次读取全范围会话计算出精确的 `total_ms` / `active_day_count` / `total_moment_count`，
///   再按活跃日游标（`before_day_key` + `day_limit`）分批水合截图、最长驻留封面、`window_crop` 与 `sr_segments` 标题摘要。
pub fn query_thread_detail(
    conn: &Connection,
    thread_key: &str,
    end_day_key: &str,
    days: i64,
    before_day_key: Option<&str>,
    day_limit: usize,
) -> AppResult<SimpleThreadDetailPayload> {
    let prefs = load_prefs(conn);
    let catalog = load_catalog_meta(conn);
    let canonical = resolve_merged_key(thread_key, &prefs.merges);
    let page_size = day_limit.clamp(1, 60);
    let normalized_days = if days <= 0 { 0 } else { days.clamp(1, 3650) };
    let (range_start_ms, range_end_ms) = resolve_scope_bounds_ms(end_day_key, normalized_days)?;
    let sessions = repo::load_sessions_in_range(conn, range_start_ms, range_end_ms)?;

    let mut by_day: BTreeMap<String, Vec<SrSessionItem>> = BTreeMap::new();
    for s in sessions {
        by_day
            .entry(ms_to_day_key(s.start_ms))
            .or_default()
            .push(s);
    }

    struct DayScanEntry {
        dk: String,
        day_sessions: Vec<SrSessionItem>,
        day_total_ms: i64,
        all_count: usize,
        substantial_count: usize,
    }

    let mut name = default_thread_title_from_key(&canonical, None, &prefs, &catalog);
    let mut name_from_session = false;
    let mut stage_votes: HashMap<&'static str, i64> = HashMap::new();
    let mut icon_rel_path: Option<String> = None;
    let mut total_ms = 0i64;
    let mut scanned_days: Vec<DayScanEntry> = Vec::new();

    let empty_frames: Vec<SrFrameItem> = Vec::new();
    let empty_index = FrameIndex::build(&empty_frames);
    let cursor = before_day_key.map(str::trim).filter(|s| !s.is_empty());

    for (dk, day_sessions) in by_day.into_iter().rev() {
        let mut day_has_target = false;
        for s in &day_sessions {
            if s.stage == "away" || s.source == "away" || s.duration_ms <= 0 {
                continue;
            }
            let (tk, _) = base_thread_key_and_name(s, &prefs, &catalog);
            if tk == canonical {
                day_has_target = true;
                *stage_votes.entry(stage_to_category(&s.stage)).or_insert(0) += s.duration_ms;
            }
        }
        if !day_has_target {
            continue;
        }

        let (day_moments, _) = build_day_moments(&day_sessions, &empty_index, &catalog, &prefs);
        let matching: Vec<&SimpleMoment> = day_moments
            .iter()
            .filter(|m| m.thread_key == canonical)
            .collect();
        if matching.is_empty() {
            continue;
        }

        let day_total_ms: i64 = matching.iter().map(|m| m.duration_ms).sum();
        let substantial_count = matching.iter().filter(|m| !is_ephemeral_glance(m)).count();
        total_ms += day_total_ms;
        if !name_from_session {
            name = matching[0].thread_name.clone();
            name_from_session = true;
        }
        if icon_rel_path.is_none() {
            icon_rel_path = matching.iter().find_map(|m| m.app_icon.clone());
        }

        scanned_days.push(DayScanEntry {
            dk,
            day_sessions,
            day_total_ms,
            all_count: matching.len(),
            substantial_count,
        });
    }

    // 只要该主题存在 ≥5s 正式动态，即过滤偶发的 <5s Alt-Tab / 切标签闪过噪点（总时长仍完整保留）
    let suppress_ephemeral = scanned_days.iter().any(|d| d.substantial_count > 0);
    let mut active_day_count = 0usize;
    let mut total_moment_count = 0usize;
    let mut paged_raw_days: Vec<(String, Vec<SrSessionItem>, i64)> = Vec::new();
    let mut has_more = false;

    for entry in scanned_days {
        let visible_count = if suppress_ephemeral {
            entry.substantial_count
        } else {
            entry.all_count
        };
        if visible_count == 0 {
            continue;
        }
        active_day_count += 1;
        total_moment_count += visible_count;
        if cursor.is_none_or(|cur| entry.dk.as_str() < cur) {
            if paged_raw_days.len() < page_size {
                paged_raw_days.push((entry.dk, entry.day_sessions, entry.day_total_ms));
            } else {
                has_more = true;
            }
        }
    }

    let category = prefs
        .categories
        .get(&canonical)
        .cloned()
        .unwrap_or_else(|| {
            stage_votes
                .into_iter()
                .max_by_key(|(_, ms)| *ms)
                .map(|(k, _)| k.to_string())
                .unwrap_or_else(|| "work".into())
        });

    let mut day_groups: Vec<SimpleThreadDetailDay> = Vec::with_capacity(paged_raw_days.len());
    let mut cover_frame_ids: Vec<i64> = Vec::new();

    for (dk, day_sessions, day_total_ms) in paged_raw_days {
        let frames = query_day_frames_all(conn, &dk)?;
        let frame_index = FrameIndex::build(&frames);
        let (mut hydrated, _) = build_day_moments(&day_sessions, &frame_index, &catalog, &prefs);
        apply_deduped_cover_fallback(&mut hydrated, &frames);
        if let Ok((day_start_ms, day_end_ms)) = repo::local_day_bounds(&dk) {
            let segments = load_completed_segments_in_range(conn, day_start_ms, day_end_ms);
            apply_segment_hints(&mut hydrated, &segments);
        }
        let mut day_moments: Vec<SimpleMoment> = hydrated
            .into_iter()
            .filter(|m| m.thread_key == canonical && (!suppress_ephemeral || !is_ephemeral_glance(m)))
            .collect();
        if day_moments.is_empty() {
            continue;
        }
        day_moments.sort_by(|a, b| b.start_ms.cmp(&a.start_ms));
        for m in &day_moments {
            if let Some(ref c) = m.cover {
                cover_frame_ids.push(c.id);
            }
        }
        day_groups.push(SimpleThreadDetailDay {
            day_key: dk,
            duration_ms: day_total_ms,
            moments: day_moments,
        });
    }

    if !cover_frame_ids.is_empty() {
        let meta_map = load_frame_meta_map(conn, &cover_frame_ids);
        for grp in &mut day_groups {
            for m in &mut grp.moments {
                if let Some(ref mut c) = m.cover {
                    c.window_crop = meta_map.get(&c.id).and_then(|meta| meta.crop);
                }
            }
        }
    }

    let next_before_day_key = if has_more {
        day_groups.last().map(|g| g.day_key.clone())
    } else {
        None
    };

    Ok(SimpleThreadDetailPayload {
        key: canonical.clone(),
        name,
        color_index: stable_hash_index(&canonical),
        category,
        icon_rel_path,
        total_ms,
        active_day_count,
        total_moment_count,
        days: day_groups,
        has_more,
        next_before_day_key,
    })
}

pub fn query_moment_detail(
    conn: &Connection,
    day_key: &str,
    moment_id: i64,
) -> AppResult<SimpleMomentDetailPayload> {
    let prefs = load_prefs(conn);
    let catalog = load_catalog_meta(conn);
    let (day, sessions, frames_all) =
        query_day_core(conn, day_key, &prefs, &catalog, None, false)?;
    let moment = day
        .all_moments
        .iter()
        .find(|m| m.id == moment_id || m.session_ids.contains(&moment_id))
        .cloned()
        .ok_or_else(|| AppError::msg("未找到对应的活动时刻"))?;

    let frame_index = FrameIndex::build(&frames_all);
    let matched = frame_index.match_moment(
        &moment.session_ids,
        moment.start_ms,
        moment.end_ms,
        &moment.exe_key,
    );
    let mut frames: Vec<SimpleFrameRef> = matched
        .into_iter()
        .map(|f| SimpleFrameRef::from_frame(f, Some(800)))
        .collect();
    let fids: Vec<i64> = frames.iter().map(|f| f.id).collect();
    let fmeta = load_frame_meta_map(conn, &fids);
    for f in &mut frames {
        f.window_crop = fmeta.get(&f.id).and_then(|m| m.crop);
    }

    let sids: HashSet<i64> = moment.session_ids.iter().copied().collect();
    let mut place_map: HashMap<String, SimplePlaceBreakdown> = HashMap::new();
    for s in sessions {
        if !sids.contains(&s.id) {
            continue;
        }
        let dom = effective_domain_for_session(&s);
        let key = dom.clone().unwrap_or_else(|| s.exe_key.clone());
        let label = dom.clone().unwrap_or_else(|| s.app_name.clone());
        let entry = place_map.entry(key).or_insert_with(|| SimplePlaceBreakdown {
            label,
            app_name: s.app_name.clone(),
            app_icon: s.app_icon.clone(),
            domain: dom,
            exe_path: s.app_id.and_then(|id| catalog.exe_paths.get(&id).cloned()),
            duration_ms: 0,
        });
        entry.duration_ms += s.duration_ms;
    }
    let mut places: Vec<SimplePlaceBreakdown> = place_map.into_values().collect();
    places.sort_by(|a, b| b.duration_ms.cmp(&a.duration_ms));

    let mut seen_thread_keys: HashSet<String> = HashSet::new();
    let mut available_threads: Vec<SimpleThreadOption> = Vec::new();
    for t in &day.threads {
        if seen_thread_keys.insert(t.key.clone()) {
            available_threads.push(SimpleThreadOption {
                key: t.key.clone(),
                name: t.name.clone(),
                color_index: t.color_index,
            });
        }
    }
    // 合并近 14 天活跃主题（仅轻量读会话表，零帧扫描），使在历史日或主题详情里「移动…」也能直接选到近两周全部常用主题
    if available_threads.len() < 24 {
        let today_dk = Local::now().format("%Y-%m-%d").to_string();
        let anchor_dk = if day_key > today_dk.as_str() {
            day_key
        } else {
            today_dk.as_str()
        };
        if let Ok((lo, hi)) = resolve_scope_bounds_ms(anchor_dk, 14) {
            if let Ok(recent_sessions) = repo::load_sessions_in_range(conn, lo, hi) {
                let mut extra: HashMap<String, (String, usize, i64)> = HashMap::new();
                for s in &recent_sessions {
                    if s.stage == "away" || s.source == "away" || s.duration_ms <= 0 {
                        continue;
                    }
                    let (tk, tn) = base_thread_key_and_name(s, &prefs, &catalog);
                    if seen_thread_keys.contains(&tk) {
                        continue;
                    }
                    let entry = extra
                        .entry(tk.clone())
                        .or_insert_with(|| (tn, stable_hash_index(&tk), 0));
                    entry.2 += s.duration_ms;
                }
                let mut ranked_extra: Vec<(String, String, usize, i64)> = extra
                    .into_iter()
                    .filter(|(_, (_, _, ms))| *ms >= EPHEMERAL_GLANCE_MS)
                    .map(|(k, (n, c, ms))| (k, n, c, ms))
                    .collect();
                ranked_extra.sort_by(|a, b| b.3.cmp(&a.3));
                for (k, n, c, _) in ranked_extra {
                    if available_threads.len() >= 24 {
                        break;
                    }
                    if seen_thread_keys.insert(k.clone()) {
                        available_threads.push(SimpleThreadOption {
                            key: k,
                            name: n,
                            color_index: c,
                        });
                    }
                }
            }
        }
    }

    Ok(SimpleMomentDetailPayload {
        moment,
        frames,
        places,
        available_threads,
    })
}

pub fn query_canvas(conn: &Connection, day_key: &str) -> AppResult<SimpleCanvasPayload> {
    let prefs = load_prefs(conn);
    let catalog = load_catalog_meta(conn);
    let (day, _, frames_all) =
        query_day_core(conn, day_key, &prefs, &catalog, None, false)?;
    let frame_index = FrameIndex::build(&frames_all);

    let mut clusters: Vec<SimpleCanvasCluster> = Vec::new();
    for t in &day.threads {
        let mut place_map: HashMap<String, SimpleCanvasPlace> = HashMap::new();
        for m in day.all_moments.iter().filter(|m| m.thread_key == t.key) {
            let pkey = m
                .domain
                .as_deref()
                .map(clean_host)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| {
                    if !m.title.is_empty() {
                        format!("{}::{}", m.app_name, m.title)
                    } else {
                        m.app_name.clone()
                    }
                });
            let mut m_frames: Vec<SimpleFrameRef> = frame_index
                .match_moment(&m.session_ids, m.start_ms, m.end_ms, &m.exe_key)
                .into_iter()
                .map(|f| {
                    // 画布只需前 200 字 OCR 片段支持页内查找，并携带所属 moment_id 供多访次卡片精准跳转
                    let mut r = SimpleFrameRef::from_frame(f, Some(200));
                    r.moment_id = Some(m.id);
                    r
                })
                .collect();

            let entry = place_map.entry(pkey.clone()).or_insert_with(|| SimpleCanvasPlace {
                place_key: pkey,
                label: m.title.clone(),
                sublabel: m
                    .domain
                    .as_deref()
                    .map(clean_host)
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| m.app_name.clone()),
                app_icon: m.app_icon.clone(),
                domain: m.domain.clone(),
                duration_ms: 0,
                visit_count: 0,
                moment_id: m.id,
                frames: Vec::new(),
            });
            entry.duration_ms += m.duration_ms;
            entry.visit_count += 1;
            entry.frames.append(&mut m_frames);
        }

        let mut places: Vec<SimpleCanvasPlace> = place_map
            .into_values()
            .map(|mut p| {
                p.frames.sort_by_key(|f| f.ts_ms);
                p.frames.dedup_by_key(|f| f.id);
                // 每个可横扫画布卡片最多均匀采样 24 帧，兼顾丝滑与极低内存
                if p.frames.len() > 24 {
                    let step = p.frames.len() as f64 / 24.0;
                    p.frames = (0..24)
                        .map(|i| p.frames[((i as f64) * step).floor() as usize].clone())
                        .collect();
                }
                p
            })
            .collect();
        places.sort_by(|a, b| b.duration_ms.cmp(&a.duration_ms));
        places.truncate(6);

        clusters.push(SimpleCanvasCluster {
            thread_key: t.key.clone(),
            name: t.name.clone(),
            color_index: t.color_index,
            duration_ms: t.duration_ms,
            places,
        });
    }

    // 仅对抽样后真正上屏的画布帧批量加载 window_crop（避免全天 3000 帧大批量读取 ocr_blocks_json）
    let mut sampled_ids: Vec<i64> = Vec::new();
    for c in &clusters {
        for p in &c.places {
            sampled_ids.extend(p.frames.iter().map(|f| f.id));
        }
    }
    if !sampled_ids.is_empty() {
        let meta_map = load_frame_meta_map(conn, &sampled_ids);
        for c in &mut clusters {
            for p in &mut c.places {
                for f in &mut p.frames {
                    f.window_crop = meta_map.get(&f.id).and_then(|meta| meta.crop);
                }
            }
        }
    }

    // Time Machine 历史日栈：仅扫描会话轻量汇总前 4 个活跃日，完全不读取历史帧表
    let mut recent_days = Vec::new();
    for offset in 1..=10 {
        let Some(dk) = day_key_shifted(day_key, -offset) else {
            continue;
        };
        if let Ok(ov) = repo::query_day_overview(conn, &dk) {
            let mut dur_by_thread: HashMap<String, (String, i64)> = HashMap::new();
            let mut day_active = 0i64;
            for s in &ov.sessions {
                if s.stage == "away" || s.source == "away" || s.duration_ms <= 0 {
                    continue;
                }
                day_active += s.duration_ms;
                let (tk, tn) = base_thread_key_and_name(s, &prefs, &catalog);
                let e = dur_by_thread.entry(tk).or_insert((tn, 0));
                e.1 += s.duration_ms;
            }
            if day_active > 0 {
                let mut ranked: Vec<(String, i64)> = dur_by_thread.into_values().collect();
                ranked.sort_by(|a, b| b.1.cmp(&a.1));
                recent_days.push(SimpleCanvasDayStub {
                    day_key: dk,
                    active_ms: day_active,
                    top_threads: ranked.into_iter().take(3).map(|(n, _)| n).collect(),
                });
            }
        }
        if recent_days.len() >= 4 {
            break;
        }
    }

    Ok(SimpleCanvasPayload {
        day_key: day_key.to_string(),
        active_ms: day.active_ms,
        clusters,
        recent_days,
    })
}

pub fn search(
    conn: &Connection,
    query: &str,
    day_key: Option<&str>,
    limit: i64,
) -> AppResult<SimpleSearchPayload> {
    let trimmed = query.trim();
    let pending_ocr_count: usize = conn
        .query_row(
            "SELECT COUNT(*) FROM sr_frames WHERE ocr_status = 'pending'",
            [],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(0)
        .max(0) as usize;
    if trimmed.is_empty() {
        return Ok(SimpleSearchPayload {
            query: String::new(),
            total: 0,
            hits: Vec::new(),
            pending_ocr_count,
        });
    }

    let frames = repo::search_frames_fts(conn, trimmed, None, day_key, false, limit.clamp(1, 120))?;
    let prefs = load_prefs(conn);
    let hit_ids: Vec<i64> = frames.iter().map(|f| f.id).collect();
    let meta_map = load_frame_meta_map(conn, &hit_ids);
    let lower = trimmed.to_ascii_lowercase();
    let mut hits = Vec::with_capacity(frames.len());
    for f in frames {
        let dk = ms_to_day_key(f.ts_ms);
        let meta = meta_map.get(&f.id);
        let match_rects = meta
            .map(|m| find_match_rects(&m.blocks, trimmed))
            .unwrap_or_default();
        let matched_line = meta
            .and_then(|m| {
                m.blocks
                    .iter()
                    .find(|b| b.t.to_ascii_lowercase().contains(&lower))
                    .map(|b| truncate_chars(b.t.trim(), 96))
            })
            .or_else(|| {
                f.ocr_text
                    .lines()
                    .find(|line| line.to_ascii_lowercase().contains(&lower))
                    .map(|l| truncate_chars(l.trim(), 96))
            })
            .unwrap_or_else(|| truncate_chars(f.subwindow_name.trim(), 96));
        let eff_dom = f
            .domain
            .as_deref()
            .map(clean_host)
            .filter(|d| !d.is_empty())
            .or_else(|| {
                rules::infer_browser_domain(&f.exe_key, &f.subwindow_name, &f.subwindow_name)
                    .map(|d| clean_host(&d))
                    .filter(|d| !d.is_empty())
            });
        let slash_ws = rules::extract_slash_workspace(&f.exe_key, &f.subwindow_name);
        let clean_sub = clean_window_title_text(&f.subwindow_name, &f.app_name);
        let display_sub = slash_ws
            .as_deref()
            .map(|w| strip_slash_workspace_prefix(&clean_sub, w))
            .unwrap_or(clean_sub.as_str());
        let title = if !display_sub.is_empty() {
            truncate_chars(display_sub, 48)
        } else if !f.subwindow_name.trim().is_empty() {
            truncate_chars(f.subwindow_name.trim(), 48)
        } else {
            f.app_name.clone()
        };
        let (raw_tk, default_tn) = if let Some(ref d) = eff_dom {
            (format!("site:{d}"), friendly_site_name(d))
        } else if let Some(ref ws) = slash_ws {
            (format!("repo:{}", ws.to_ascii_lowercase()), ws.clone())
        } else {
            let ek = f.exe_key.trim().to_ascii_lowercase();
            let k = if ek.is_empty() {
                format!("app:{}", f.app_name.to_ascii_lowercase())
            } else {
                format!("app:{ek}")
            };
            (k, f.app_name.clone())
        };
        let resolved_tk = resolve_merged_key(&raw_tk, &prefs.merges);
        let thread_name = prefs
            .renames
            .get(&resolved_tk)
            .cloned()
            .unwrap_or(default_tn);
        let mut frame_ref = SimpleFrameRef::from_frame(&f, Some(0));
        frame_ref.window_crop = meta.and_then(|m| m.crop);
        hits.push(SimpleSearchHit {
            moment_id: f.session_id,
            day_key: dk,
            title,
            thread_name,
            matched_line,
            match_rects,
            frame: frame_ref,
        });
    }
    let total = hits.len();
    Ok(SimpleSearchPayload {
        query: trimmed.to_string(),
        total,
        hits,
        pending_ocr_count,
    })
}

// ───────────────────────── 主题与时刻纠偏（写共享数据库） ─────────────────────────

pub fn rename_thread(conn: &Connection, thread_key: &str, new_name: &str) -> AppResult<()> {
    let trimmed = new_name.trim();
    if trimmed.is_empty() {
        return Err(AppError::msg("主题名称不能为空"));
    }
    let mut prefs = load_prefs(conn);
    let canonical = resolve_merged_key(thread_key, &prefs.merges);
    prefs.renames.insert(canonical, trimmed.to_string());
    save_prefs(conn, &prefs)
}

pub fn merge_thread(conn: &Connection, from_key: &str, into_key: &str) -> AppResult<()> {
    let mut prefs = load_prefs(conn);
    let src = resolve_merged_key(from_key, &prefs.merges);
    let dst = resolve_merged_key(into_key, &prefs.merges);
    if src == dst {
        return Ok(());
    }
    prefs.merges.insert(src, dst);
    save_prefs(conn, &prefs)
}

pub fn set_thread_category(conn: &Connection, thread_key: &str, category: &str) -> AppResult<()> {
    let cat = match category {
        "work" | "study" | "leisure" | "chores" => category,
        _ => return Err(AppError::msg("无效的主题分类")),
    };
    let mut prefs = load_prefs(conn);
    let canonical = resolve_merged_key(thread_key, &prefs.merges);
    prefs.categories.insert(canonical, cat.to_string());
    save_prefs(conn, &prefs)
}

fn load_sessions_by_ids(conn: &Connection, session_ids: &[i64]) -> Vec<SrSessionItem> {
    if session_ids.is_empty() {
        return Vec::new();
    }
    let id_set: HashSet<i64> = session_ids.iter().copied().collect();
    let mut min_start = i64::MAX;
    let mut max_end = i64::MIN;
    for chunk in session_ids.chunks(200) {
        let placeholders = vec!["?"; chunk.len()].join(",");
        let sql = format!(
            "SELECT MIN(start_ms), MAX(end_ms) FROM sr_sessions WHERE id IN ({placeholders})"
        );
        let Ok(mut stmt) = conn.prepare(&sql) else {
            continue;
        };
        let pvec: Vec<rusqlite::types::Value> = chunk
            .iter()
            .map(|&id| rusqlite::types::Value::Integer(id))
            .collect();
        if let Ok((Some(lo), Some(hi))) = stmt.query_row(rusqlite::params_from_iter(pvec), |r| {
            Ok((r.get::<_, Option<i64>>(0)?, r.get::<_, Option<i64>>(1)?))
        }) {
            min_start = min_start.min(lo);
            max_end = max_end.max(hi);
        }
    }
    if min_start > max_end {
        return Vec::new();
    }
    repo::load_sessions_in_range(conn, min_start.saturating_sub(1), max_end.saturating_add(1))
        .unwrap_or_default()
        .into_iter()
        .filter(|s| id_set.contains(&s.id))
        .collect()
}

pub fn move_moment(
    conn: &Connection,
    session_ids: &[i64],
    target_thread_key: Option<&str>,
    new_thread_name: Option<&str>,
) -> AppResult<()> {
    if session_ids.is_empty() {
        return Ok(());
    }
    let mut prefs = load_prefs(conn);
    let target = if let Some(k) = target_thread_key.filter(|s| !s.trim().is_empty()) {
        resolve_merged_key(k, &prefs.merges)
    } else {
        let name = new_thread_name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("新主题");
        let custom_key = format!("custom:{}", uuid::Uuid::new_v4().simple());
        prefs.renames.insert(custom_key.clone(), name.to_string());
        custom_key
    };
    let affected = load_sessions_by_ids(conn, session_ids);
    for s in &affected {
        if let Some(sig) = session_learning_signature(s) {
            let remove_ex = if let Some(ex_list) = prefs.excluded_signatures.get_mut(&sig) {
                ex_list.retain(|k| resolve_merged_key(k, &prefs.merges) != target);
                ex_list.is_empty()
            } else {
                false
            };
            if remove_ex {
                prefs.excluded_signatures.remove(&sig);
            }
            if prefs.learned_signatures.len() >= 500 && !prefs.learned_signatures.contains_key(&sig)
            {
                if let Some(first_key) = prefs.learned_signatures.keys().next().cloned() {
                    prefs.learned_signatures.remove(&first_key);
                }
            }
            prefs.learned_signatures.insert(sig, target.clone());
        }
    }
    for &sid in session_ids {
        prefs.session_overrides.insert(sid, target.clone());
    }
    save_prefs(conn, &prefs)
}

pub fn not_this_thread(conn: &Connection, session_ids: &[i64]) -> AppResult<()> {
    if session_ids.is_empty() {
        return Ok(());
    }
    let mut prefs = load_prefs(conn);
    let catalog = load_catalog_meta(conn);
    let affected = load_sessions_by_ids(conn, session_ids);
    for s in &affected {
        let (prev_thread, _) = base_thread_key_and_name(s, &prefs, &catalog);
        if let Some(sig) = session_learning_signature(s) {
            if prefs
                .learned_signatures
                .get(&sig)
                .is_some_and(|t| resolve_merged_key(t, &prefs.merges) == prev_thread)
            {
                prefs.learned_signatures.remove(&sig);
            }
            let list = prefs.excluded_signatures.entry(sig).or_default();
            if !list.contains(&prev_thread) {
                list.push(prev_thread);
            }
        }
    }
    let detached = format!("detached:{}", session_ids[0]);
    for &sid in session_ids {
        prefs.session_overrides.insert(sid, detached.clone());
    }
    save_prefs(conn, &prefs)
}

/// 在指定帧时间戳处拆分共享的 `sr_sessions` 会话，同步重绑 `sr_frames`（单事务原子提交）。
/// 若该 Moment 由多个相邻会话合并而成、`before_ts_ms` 落在后续会话内，则优先在同应用会话内定位覆盖该时间戳的实际会话再拆分。
pub fn split_moment(conn: &Connection, session_id: i64, before_ts_ms: i64) -> AppResult<i64> {
    let tx = conn.unchecked_transaction()?;
    let anchor_app_id: Option<i64> = tx
        .query_row(
            "SELECT app_id FROM sr_sessions WHERE id = ?1",
            [session_id],
            |r| r.get(0),
        )
        .optional()?
        .flatten();

    let target_session_id: i64 = tx
        .query_row(
            "SELECT id FROM sr_sessions WHERE id = ?1 AND start_ms + 1000 < ?2 AND end_ms - 1000 > ?2",
            params![session_id, before_ts_ms],
            |r| r.get(0),
        )
        .optional()?
        .or_else(|| {
            tx.query_row(
                "SELECT id FROM sr_sessions
                 WHERE start_ms + 1000 < ?1 AND end_ms - 1000 > ?1
                   AND stage != 'away' AND source != 'away'
                 ORDER BY CASE WHEN app_id IS ?2 THEN 0 ELSE 1 END, start_ms ASC LIMIT 1",
                params![before_ts_ms, anchor_app_id],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten()
        })
        .unwrap_or(session_id);

    let row: Option<(
        i64,
        i64,
        Option<i64>,
        Option<i64>,
        String,
        Option<String>,
        Option<i64>,
        String,
        Option<String>,
        Option<String>,
        i64,
        i64,
    )> = tx
        .query_row(
            "SELECT start_ms, end_ms, app_id, title_id, stage, project_id, rule_id, source,
                    manual_note, manual_tag, keystrokes, brief_glance
             FROM sr_sessions WHERE id = ?1",
            [target_session_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                    r.get(8)?,
                    r.get(9)?,
                    r.get(10)?,
                    r.get(11)?,
                ))
            },
        )
        .optional()?;

    let Some((
        start_ms,
        end_ms,
        app_id,
        title_id,
        stage,
        project_id,
        rule_id,
        source,
        manual_note,
        manual_tag,
        keystrokes,
        brief_glance,
    )) = row
    else {
        return Err(AppError::msg("未找到可拆分的活动记录"));
    };

    if before_ts_ms <= start_ms + 1_000 || before_ts_ms >= end_ms - 1_000 {
        // 若拆分点恰好落在已合并的多会话交界处（下一段会话的起始点），优先命中同应用会话并打断自动合并标记
        if let Some(boundary_sid) = tx
            .query_row(
                "SELECT id FROM sr_sessions
                 WHERE id != ?1 AND start_ms >= ?2 - 2000 AND start_ms <= ?2 + 2000
                   AND stage != 'away' AND source != 'away'
                 ORDER BY CASE WHEN app_id IS ?3 THEN 0 ELSE 1 END, ABS(start_ms - ?2) ASC LIMIT 1",
                params![session_id, before_ts_ms, anchor_app_id],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
        {
            let mut prefs = load_prefs(&tx);
            prefs.split_breaks.insert(boundary_sid);
            save_prefs(&tx, &prefs)?;
            tx.commit()?;
            return Ok(boundary_sid);
        }
        return Err(AppError::msg("请选择中间时刻的画面再拆分"));
    }

    let left_ratio = (before_ts_ms - start_ms) as f64 / (end_ms - start_ms).max(1) as f64;
    let left_keys = ((keystrokes as f64) * left_ratio).round() as i64;
    let right_keys = (keystrokes - left_keys).max(0);

    tx.execute(
        "UPDATE sr_sessions SET end_ms = ?1, keystrokes = ?2 WHERE id = ?3",
        params![before_ts_ms, left_keys, target_session_id],
    )?;
    tx.execute(
        "INSERT INTO sr_sessions (
            start_ms, end_ms, app_id, title_id, stage, project_id, rule_id, source,
            manual_note, manual_tag, keystrokes, brief_glance
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        params![
            before_ts_ms,
            end_ms,
            app_id,
            title_id,
            stage,
            project_id,
            rule_id,
            source,
            manual_note,
            manual_tag,
            right_keys,
            brief_glance,
        ],
    )?;
    let new_id = tx.last_insert_rowid();
    tx.execute(
        "UPDATE sr_frames SET session_id = ?1 WHERE session_id = ?2 AND ts_ms >= ?3",
        params![new_id, target_session_id, before_ts_ms],
    )?;
    // 持久化拆分断点（并继承原会话的手动主题改派），防止刷新时因同主题 gap=0 被 build_day_moments 静默重新合回
    let mut prefs = load_prefs(&tx);
    prefs.split_breaks.insert(new_id);
    if let Some(override_key) = prefs.session_overrides.get(&target_session_id).cloned() {
        prefs.session_overrides.insert(new_id, override_key);
    }
    save_prefs(&tx, &prefs)?;
    tx.commit()?;
    Ok(new_id)
}

/// 删除时刻后同步清理该批会话在 `SimplePrefs` 中的覆盖项与拆分断点，防止 KV 残留膨胀。
pub fn cleanup_deleted_sessions(conn: &Connection, session_ids: &[i64]) -> AppResult<()> {
    if session_ids.is_empty() {
        return Ok(());
    }
    let mut prefs = load_prefs(conn);
    let mut changed = false;
    for sid in session_ids {
        if prefs.session_overrides.remove(sid).is_some() {
            changed = true;
        }
        if prefs.split_breaks.remove(sid) {
            changed = true;
        }
    }
    if changed {
        save_prefs(conn, &prefs)?;
    }
    Ok(())
}

pub fn open_place(
    app: &tauri::AppHandle,
    url: Option<&str>,
    exe_path: Option<&str>,
) -> AppResult<()> {
    use tauri_plugin_opener::OpenerExt;
    if let Some(raw_url) = url.map(str::trim).filter(|s| !s.is_empty()) {
        let full = if raw_url.starts_with("http://") || raw_url.starts_with("https://") {
            raw_url.to_string()
        } else {
            format!("https://{raw_url}")
        };
        app.opener()
            .open_url(&full, None::<&str>)
            .map_err(|e| AppError::msg(format!("打开网页失败：{e}")))?;
        return Ok(());
    }
    if let Some(path) = exe_path.map(str::trim).filter(|s| !s.is_empty()) {
        // 优先置前已打开的同名进程窗口，避免重复启动多实例
        if let Some(exe_name) = std::path::Path::new(path)
            .file_name()
            .map(|n| n.to_string_lossy().to_ascii_lowercase())
        {
            if platform::focus_window_by_exe(&exe_name) {
                return Ok(());
            }
        }
        app.opener()
            .open_path(path, None::<&str>)
            .map_err(|e| AppError::msg(format!("打开应用失败：{e}")))?;
        return Ok(());
    }
    Err(AppError::msg("该时刻缺少可打开的网页或应用路径"))
}

// ───────────────────────── Resume 主题现场唤回面板（1:1 Screencap ResumePalette） ─────────────────────────

struct ResumeCoverSeed {
    session_ids: Vec<i64>,
    session_ends: Vec<(i64, i64)>,
    start_ms: i64,
    end_ms: i64,
    exe_key: String,
    domain: Option<String>,
}

/// 轻量扫描近 7 天会话聚合唤回列表（零 `sr_frames` / `ocr_text` 全表扫描），再按需给可见行懒取 1 张封面。
fn collect_resume_rows(
    conn: &Connection,
    end_day_key: &str,
    current_exe_key: Option<&str>,
) -> AppResult<Vec<(SimpleResumeRow, Vec<ResumeCoverSeed>)>> {
    let cur_exe = current_exe_key
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let prefs = load_prefs(conn);
    let catalog = load_catalog_meta(conn);
    let (range_start_ms, range_end_ms) = resolve_scope_bounds_ms(end_day_key, 7)?;
    let sessions = repo::load_sessions_in_range(conn, range_start_ms, range_end_ms)?;

    let mut by_day: BTreeMap<String, Vec<SrSessionItem>> = BTreeMap::new();
    for s in sessions {
        by_day
            .entry(ms_to_day_key(s.start_ms))
            .or_default()
            .push(s);
    }

    let empty_frames: Vec<SrFrameItem> = Vec::new();
    let empty_index = FrameIndex::build(&empty_frames);
    let mut map: HashMap<
        String,
        (
            SimpleResumeRow,
            HashMap<String, SimpleResumePlace>,
            Vec<ResumeCoverSeed>,
        ),
    > = HashMap::new();

    for (_dk, day_sessions) in by_day {
        let day_session_ends: HashMap<i64, i64> =
            day_sessions.iter().map(|s| (s.id, s.end_ms)).collect();
        let (day_moments, _) = build_day_moments(&day_sessions, &empty_index, &catalog, &prefs);
        for m in day_moments {
            let entry = map.entry(m.thread_key.clone()).or_insert_with(|| {
                let left_off = if m.title.eq_ignore_ascii_case(&m.thread_name) {
                    String::new()
                } else {
                    m.title.clone()
                };
                (
                    SimpleResumeRow {
                        thread_key: m.thread_key.clone(),
                        name: m.thread_name.clone(),
                        color_index: m.color_index,
                        left_off,
                        last_seen_ms: m.end_ms,
                        icon_rel_path: m.app_icon.clone(),
                        is_current: false,
                        preview: None,
                        places: Vec::new(),
                    },
                    HashMap::new(),
                    Vec::new(),
                )
            });

            if m.end_ms >= entry.0.last_seen_ms {
                entry.0.last_seen_ms = m.end_ms;
                if !m.title.trim().is_empty() && !m.title.eq_ignore_ascii_case(&entry.0.name) {
                    entry.0.left_off = m.title.clone();
                }
            }
            if entry.0.icon_rel_path.is_none() && m.app_icon.is_some() {
                entry.0.icon_rel_path = m.app_icon.clone();
            }

            let dom = m.domain.as_deref().map(clean_host).filter(|d| !d.is_empty());
            let (pkey, kind, label) = if let Some(ref d) = dom {
                (format!("site:{d}"), "site".to_string(), d.clone())
            } else {
                let ek = m.exe_key.trim().to_ascii_lowercase();
                (format!("app:{ek}"), "app".to_string(), m.app_name.clone())
            };
            let pl = entry.1.entry(pkey).or_insert_with(|| SimpleResumePlace {
                label,
                kind,
                app_name: m.app_name.clone(),
                app_icon: m.app_icon.clone(),
                domain: dom.clone(),
                exe_key: m.exe_key.clone(),
                exe_path: m.exe_path.clone(),
                duration_ms: 0,
            });
            pl.duration_ms += m.duration_ms;
            if pl.app_icon.is_none() && m.app_icon.is_some() {
                pl.app_icon = m.app_icon.clone();
            }
            if pl.exe_path.is_none() && m.exe_path.is_some() {
                pl.exe_path = m.exe_path.clone();
            }

            let sess_ends: Vec<(i64, i64)> = m
                .session_ids
                .iter()
                .filter_map(|sid| day_session_ends.get(sid).map(|&end| (*sid, end)))
                .collect();
            entry.2.push(ResumeCoverSeed {
                session_ids: m.session_ids,
                session_ends: sess_ends,
                start_ms: m.start_ms,
                end_ms: m.end_ms,
                exe_key: m.exe_key,
                domain: dom,
            });
            entry.2.sort_by(|a, b| b.end_ms.cmp(&a.end_ms));
            entry.2.truncate(2);
        }
    }

    let mut rows: Vec<(SimpleResumeRow, Vec<ResumeCoverSeed>)> = map
        .into_values()
        .map(|(mut row, places_map, seeds)| {
            let mut places: Vec<SimpleResumePlace> = places_map.into_values().collect();
            places.sort_by(|a, b| b.duration_ms.cmp(&a.duration_ms));
            places.truncate(8);
            row.places = places;
            (row, seeds)
        })
        .filter(|(r, _)| !r.places.is_empty())
        .collect();

    rows.sort_by(|a, b| b.0.last_seen_ms.cmp(&a.0.last_seen_ms));

    // 对齐 Screencap ResumePalette.swift：把当前正在用的主题放到最底，回车即可一键切回上一项被打断的工作
    if let Some(ref cur) = cur_exe {
        if let Some(idx) = rows.iter().position(|(r, _)| {
            r.places
                .iter()
                .any(|p| p.exe_key.eq_ignore_ascii_case(cur))
        }) {
            let mut active_row = rows.remove(idx);
            active_row.0.is_current = true;
            rows.push(active_row);
        }
    }
    rows.truncate(24);
    Ok(rows)
}

pub fn query_resume_palette(
    conn: &Connection,
    end_day_key: &str,
    current_exe_key: Option<&str>,
) -> AppResult<SimpleResumePayload> {
    let items = collect_resume_rows(conn, end_day_key, current_exe_key)?;
    let mut rows = Vec::with_capacity(items.len());
    for (mut row, seeds) in items {
        for seed in &seeds {
            if let Some(cover) = pick_cover_for_window(
                conn,
                &seed.session_ids,
                &seed.session_ends,
                seed.start_ms,
                seed.end_ms,
                &seed.exe_key,
                &row.thread_key,
                seed.domain.as_deref(),
            ) {
                row.preview = Some(cover);
                break;
            }
        }
        rows.push(row);
    }

    Ok(SimpleResumePayload {
        now_ms: Local::now().timestamp_millis(),
        rows,
    })
}

/// 仅在数据库锁内解析待唤回的目标列表（零截帧读取、零外部进程调用），释放锁后再由 `execute_resume_targets` 唤起应用/网页。
pub fn resolve_resume_targets(
    conn: &Connection,
    end_day_key: &str,
    thread_key: &str,
    single_place_index: Option<usize>,
) -> AppResult<(String, Vec<SimpleResumePlace>)> {
    let items = collect_resume_rows(conn, end_day_key, None)?;
    let (row, _) = items
        .into_iter()
        .find(|(r, _)| r.thread_key == thread_key)
        .ok_or_else(|| AppError::msg("未找到可唤回的工作主题"))?;

    let targets: Vec<SimpleResumePlace> = if let Some(idx) = single_place_index {
        row.places.get(idx).cloned().into_iter().collect()
    } else {
        row.places.into_iter().take(3).collect()
    };
    Ok((row.name, targets))
}

pub fn execute_resume_targets(
    app: &tauri::AppHandle,
    thread_name: String,
    targets: &[SimpleResumePlace],
) -> SimpleResumeOutcome {
    let mut opened = Vec::new();
    let mut failed = Vec::new();
    for pl in targets {
        if let Some(ref dom) = pl.domain {
            match open_place(app, Some(dom), None) {
                Ok(()) => opened.push(pl.label.clone()),
                Err(e) => failed.push(format!("{} ({e})", pl.label)),
            }
            continue;
        }
        let ek = pl.exe_key.trim();
        if !ek.is_empty() && platform::focus_window_by_exe(ek) {
            opened.push(pl.label.clone());
            continue;
        }
        match open_place(app, None, pl.exe_path.as_deref()) {
            Ok(()) => opened.push(pl.label.clone()),
            Err(e) => failed.push(format!("{} ({e})", pl.label)),
        }
    }

    SimpleResumeOutcome {
        thread_name,
        opened,
        failed,
    }
}

/// 可选 AI 一句话今日大标题润色（复用 ClipFlow 已有 AI 通道，成功后写入 `kv` 缓存；无模型或离线时报错提示并保持原规则标题）。
pub async fn polish_day_headline(app: &tauri::AppHandle, day_key: &str) -> AppResult<String> {
    let st = crate::state::state(app);
    let settings = st.settings();
    if settings.general.offline_mode {
        return Err(AppError::msg("当前处于离线模式，无法使用 AI 润色今日标题"));
    }

    let summary_lines: Vec<String> = st.db.with(|c| {
        let day = query_day(c, day_key)?;
        if day.threads.is_empty() {
            return Err(AppError::msg("这一天暂无足够活动可供提炼标题"));
        }
        Ok(day
            .threads
            .iter()
            .take(5)
            .map(|t| {
                let mins = (t.duration_ms / 60_000).max(1);
                let sample_titles: Vec<&str> =
                    t.moments.iter().take(2).map(|m| m.title.as_str()).collect();
                format!("- {} ({}分钟): {}", t.name, mins, sample_titles.join(" / "))
            })
            .collect())
    })?;

    // 优先使用屏幕时间专属模型（动态/对话），未指定时回退主 AI 默认模型或任意已启用模型
    let wanted = [
        settings.screen_record.moments_model.as_str(),
        settings.screen_record.chat_model.as_str(),
        settings.ai.default_model.as_str(),
    ]
    .into_iter()
    .map(str::trim)
    .find(|s| !s.is_empty());
    let (pid, _, mname) = crate::ai::resolve_model_info(app, wanted)
        .or_else(|| crate::ai::resolve_model_info(app, None))
        .ok_or_else(|| AppError::msg("未配置可用的 AI 模型，请在主设置「AI 对话」中添加模型"))?;
    let model_spec = format!("{pid}/{mname}");
    let prepared = crate::ai::prepare_explicit_stream(app, &model_spec)?;
    let english = crate::i18n::english();
    let system = if english {
        "Write one concise editorial headline (max 9 words, no quotes, no trailing period) summarizing the user's day from their top threads, like Screencap (e.g. 'SwiftUI, a Kyoto plan and the Rust book')."
    } else {
        "根据用户今天的主要工作主题，提炼一句像 Screencap 一样克制自然的今日大标题（10~22个汉字，不要引号、不要句号、不要AI腔调，例如「打磨简洁模式、调试时间轴与翻阅白板方案」）。"
    };
    let user_msg = format!(
        "Date: {day_key}\nTop threads:\n{}",
        summary_lines.join("\n")
    );
    let messages = vec![crate::ai::Prepared {
        role: "user".into(),
        text: user_msg,
        images: Vec::new(),
    }];

    let mut raw = String::new();
    let app_gate = app.clone();
    crate::ai::execute_prepared_stream_gated_typed(
        &prepared,
        system,
        &messages,
        crate::ai::CustomStreamOptions {
            temperature: 0.35,
            max_tokens: 160,
            json_object: false,
            effort: Some("low"),
            timeout: Some(std::time::Duration::from_secs(30)),
        },
        move |_| {
            if crate::state::state(&app_gate).settings().general.offline_mode {
                Err(AppError::msg("已切换离线模式"))
            } else {
                Ok(())
            }
        },
        |piece| {
            if let crate::ai::Piece::Text(delta) = piece {
                raw.push_str(delta);
            }
        },
    )
    .await
    .map_err(|e| AppError::msg(format!("AI 润色大标题失败：{}", e.into_app_error())))?;

    let cleaned = raw
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("")
        .trim_matches(|c| matches!(c, '"' | '\'' | '「' | '」' | '《' | '》' | '。' | '.'))
        .trim();
    if cleaned.is_empty() {
        return Err(AppError::msg("AI 未返回有效标题"));
    }
    let final_headline = truncate_chars(cleaned, 36);
    st.db.with(|c| save_ai_headline(c, day_key, &final_headline))?;
    Ok(final_headline)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::Db;

    #[test]
    fn thread_prefs_rename_merge_and_split_roundtrip() {
        let db = Db::open_in_memory().unwrap();
        db.with(|c| {
            c.execute(
                "INSERT INTO sr_apps (id, exe_key, display_name, default_stage, privacy_mode, updated_at)
                 VALUES (1, 'code.exe', 'VS Code', 'flow', 'capture', 1)",
                [],
            )?;
            let t0 = 1_760_000_000_000i64;
            c.execute(
                "INSERT INTO sr_sessions (id, start_ms, end_ms, app_id, stage, source, keystrokes, brief_glance)
                 VALUES (10, ?1, ?2, 1, 'flow', 'auto', 100, 0)",
                params![t0, t0 + 600_000],
            )?;
            let meta = serialize_frame_meta(
                Some([0.1, 0.1, 0.6, 0.7]),
                &[FrameOcrBox {
                    t: "hello world rust".into(),
                    b: [0.2, 0.3, 0.25, 0.04],
                }],
            );
            c.execute(
                "INSERT INTO sr_frames (id, ts_ms, session_id, app_id, rel_path, width, height, bytes, dhash_hex, ocr_text, ocr_blocks_json, kpm)
                 VALUES (101, ?1, 10, 1, 'a.webp', 1280, 720, 1000, '0', 'hello world rust', ?3, 10),
                        (102, ?2, 10, 1, 'b.webp', 1280, 720, 1000, '0', 'world', NULL, 10)",
                params![t0 + 100_000, t0 + 400_000, meta],
            )?;

            rename_thread(c, "app:code.exe", "ClipFlow 开发")?;
            set_thread_category(c, "app:code.exe", "work")?;
            merge_thread(c, "site:github.com", "app:code.exe")?;

            let prefs = load_prefs(c);
            assert_eq!(
                resolve_merged_key("site:github.com", &prefs.merges),
                "app:code.exe"
            );
            assert_eq!(
                prefs.renames.get("app:code.exe").map(String::as_str),
                Some("ClipFlow 开发")
            );

            // 验证窗口裁剪坐标保留 + 延迟补识 OCR 词块合并
            merge_frame_ocr_blocks(
                c,
                101,
                &[FrameOcrBox {
                    t: "ClipFlow MatchMark".into(),
                    b: [0.15, 0.25, 0.3, 0.05],
                }],
            )?;
            let loaded = load_frame_meta_map(c, &[101]);
            let m101 = loaded.get(&101).unwrap();
            assert_eq!(m101.crop, Some([0.1, 0.1, 0.6, 0.7]));
            assert_eq!(find_match_rects(&m101.blocks, "matchmark").len(), 1);

            // 验证窗口归一化裁剪边界（半屏保留，全屏跳过）
            let mon = PhysicalRect::new(0, 0, 1920, 1080);
            assert!(compute_window_crop(Some(PhysicalRect::new(192, 108, 1152, 756)), mon).is_some());
            assert!(compute_window_crop(Some(PhysicalRect::new(0, 0, 1920, 1080)), mon).is_none());

            let new_id = split_moment(c, 10, t0 + 300_000)?;
            let reassigned: i64 = c.query_row(
                "SELECT session_id FROM sr_frames WHERE id = 102",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(reassigned, new_id);

            // 验证拆分后刷新 query_day 不会静默重新合并，且左右两段各自的帧绝不跨界串帧
            let dk = ms_to_day_key(t0);
            let day_after_split = query_day(c, &dk)?;
            assert_eq!(day_after_split.all_moments.len(), 2);
            assert_eq!(day_after_split.all_moments[0].id, 10);
            assert_eq!(day_after_split.all_moments[1].id, new_id);
            assert_eq!(day_after_split.all_moments[0].frame_count, 1);
            assert_eq!(day_after_split.all_moments[1].frame_count, 1);
            // 验证单日抽样预览帧序列完整且携带窗口裁剪坐标
            let left_samples = day_after_split.moment_frames.get(&10).unwrap();
            assert_eq!(left_samples.len(), 1);
            assert_eq!(left_samples[0].id, 101);
            assert_eq!(left_samples[0].window_crop, Some([0.1, 0.1, 0.6, 0.7]));
            assert!(left_samples[0].ocr_text.is_empty());
            // 验证列表页剥离 ocr_text，而详情页保留完整 ocr_text
            assert!(day_after_split.all_moments[0]
                .cover
                .as_ref()
                .unwrap()
                .ocr_text
                .is_empty());
            let detail_left = query_moment_detail(c, &dk, 10)?;
            assert_eq!(detail_left.frames.len(), 1);
            assert_eq!(detail_left.frames[0].id, 101);
            assert!(detail_left.frames[0].ocr_text.contains("hello world"));

            // 模拟多会话合并后的 Moment：传入首会话 ID=10，但拆分时间戳落在后续会话 new_id 中，也应自动定位拆分
            let third_id = split_moment(c, 10, t0 + 450_000)?;
            assert_ne!(third_id, new_id);
            let day_three = query_day(c, &dk)?;
            assert_eq!(day_three.all_moments.len(), 3);

            // 验证 Resume 唤回浮层将当前正在用的应用置底并标记 is_current=true
            c.execute(
                "INSERT INTO sr_apps (id, exe_key, display_name, default_stage, privacy_mode, updated_at)
                 VALUES (2, 'chrome.exe', 'Chrome', 'browse', 'capture', 1)",
                [],
            )?;
            c.execute(
                "INSERT INTO sr_sessions (id, start_ms, end_ms, app_id, stage, source, keystrokes, brief_glance)
                 VALUES (20, ?1, ?2, 2, 'browse', 'auto', 10, 0)",
                params![t0 + 620_000, t0 + 900_000],
            )?;
            let palette = query_resume_palette(c, &dk, Some("chrome.exe"))?;
            assert_eq!(palette.rows.len(), 2);
            assert!(!palette.rows[0].is_current);
            assert!(palette.rows[1].is_current);
            assert!(palette.rows[1]
                .places
                .iter()
                .any(|p| p.exe_key.eq_ignore_ascii_case("chrome.exe")));

            // 验证 search 返回准确的 pending_ocr_count
            c.execute(
                "INSERT INTO sr_frames (id, ts_ms, session_id, app_id, rel_path, width, height, bytes, dhash_hex, ocr_text, ocr_status, kpm)
                 VALUES (103, ?1, 20, 2, 'c.webp', 1280, 720, 1000, '0', '', 'pending', 0)",
                params![t0 + 700_000],
            )?;
            let empty_search = search(c, "nonexistent_term_xyz", None, 20)?;
            assert_eq!(empty_search.total, 0);
            assert_eq!(empty_search.pending_ocr_count, 1);

            // 验证删除清理 KV 残留
            cleanup_deleted_sessions(c, &[new_id, third_id])?;
            let prefs_after = load_prefs(c);
            assert!(!prefs_after.split_breaks.contains(&new_id));
            assert!(!prefs_after.split_breaks.contains(&third_id));

            // 验证同主题连续切换标签页（tracker_loop 产生的 -1ms 微重叠）能正确合并为单个 Moment，不拆成大量 0m 碎卡
            c.execute(
                "INSERT INTO sr_sessions (id, start_ms, end_ms, app_id, stage, source, keystrokes, brief_glance)
                 VALUES (21, ?1, ?2, 2, 'browse', 'auto', 5, 0),
                        (22, ?3, ?4, 2, 'browse', 'auto', 5, 0)",
                params![t0 + 900_000 - 1, t0 + 920_000, t0 + 920_000 - 1, t0 + 980_000],
            )?;
            let day_merged = query_day(c, &dk)?;
            let chrome_moments: Vec<&SimpleMoment> = day_merged
                .all_moments
                .iter()
                .filter(|m| m.exe_key == "chrome.exe")
                .collect();
            assert_eq!(chrome_moments.len(), 1);
            assert_eq!(chrome_moments[0].session_ids, vec![20, 21, 22]);
            assert_eq!(chrome_moments[0].duration_ms, 360_000);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn all_history_pagination_title_denoising_dwell_cover_and_learning() {
        let db = Db::open_in_memory().unwrap();
        db.with(|c| {
            c.execute(
                "INSERT INTO sr_apps (id, exe_key, display_name, default_stage, privacy_mode, updated_at)
                 VALUES (1, 'antigravity.exe', 'Antigravity', 'flow', 'capture', 1),
                        (2, 'msedge.exe', 'Microsoft Edge', 'browse', 'capture', 1),
                        (3, 'wechat.exe', 'WeChat', 'distract', 'capture', 1)",
                [],
            )?;
            c.execute(
                "INSERT INTO sr_title_dict (id, app_id, raw_title, subwindow_name, domain, git_repo)
                 VALUES (1, 1, 'simple_mode.rs - jtieban - Antigravity', 'simple_mode.rs - jtieban - Antigravity', NULL, NULL),
                        (2, 2, '(3) yahorbarkouski/screencap 和另外 8 个页面 - 个人 - Microsoft\u{200b} Edge', '(3) yahorbarkouski/screencap 和另外 8 个页面 - 个人 - Microsoft\u{200b} Edge', 'github.com', NULL),
                        (3, 2, '新标签页 - Microsoft Edge', '新标签页', NULL, NULL)",
                [],
            )?;

            // 1. 验证窗口标题去噪（含桌面端自身截短的 `... - Antigrav...` 后缀）
            assert_eq!(
                clean_window_title_text("simple_mode.rs - jtieban - Antigravity", "Antigravity"),
                "simple_mode.rs - jtieban"
            );
            assert_eq!(
                clean_window_title_text("屏幕时间 - jtieban - Antigrav...", "Antigravity"),
                "屏幕时间 - jtieban"
            );
            assert_eq!(
                clean_window_title_text(
                    "(3) yahorbarkouski/screencap 和另外 8 个页面 - 个人 - Microsoft\u{200b} Edge",
                    "Microsoft Edge"
                ),
                "yahorbarkouski/screencap"
            );

            // 2. 验证 <35s 短途切屏折叠（Detour Folding）+ 最长驻留代表帧选图 + sr_segments 零成本融合
            let day3_ts = 1_765_000_000_000i64;
            let day2_ts = day3_ts - 20 * 86_400_000;
            let day1_ts = day3_ts - 45 * 86_400_000; // 45 天前（突破旧版 14/30 天上限）

            c.execute(
                "INSERT INTO sr_sessions (id, start_ms, end_ms, app_id, title_id, stage, source, keystrokes, brief_glance)
                 VALUES (100, ?1, ?2, 1, 1, 'flow', 'auto', 50, 0),
                        (101, ?3, ?4, 1, 1, 'flow', 'auto', 60, 0),
                        (200, ?5, ?6, 1, 1, 'flow', 'auto', 80, 0),
                        (201, ?7, ?8, 3, NULL, 'distract', 'auto', 2, 1),
                        (202, ?9, ?10, 1, 1, 'flow', 'auto', 90, 0)",
                params![
                    day1_ts,
                    day1_ts + 300_000,
                    day2_ts,
                    day2_ts + 420_000,
                    day3_ts,
                    day3_ts + 300_000,
                    day3_ts + 300_000,
                    day3_ts + 320_000, // 20s WeChat 短暂切屏
                    day3_ts + 320_000,
                    day3_ts + 620_000,
                ],
            )?;

            // 在会话 200..202 中放入短暂「新标签页」帧 (5s) 与长期驻留代码帧 (260s)
            c.execute(
                "INSERT INTO sr_frames (id, ts_ms, session_id, app_id, title_id, rel_path, width, height, bytes, dhash_hex, ocr_text, kpm)
                 VALUES (501, ?1, 200, 1, 3, 'transient.webp', 1280, 720, 1000, '0', '', 0),
                        (502, ?2, 200, 1, 1, 'dwell_main.webp', 1280, 720, 1000, '0', 'fn query_thread_detail', 20),
                        (503, ?3, 202, 1, 1, 'tail.webp', 1280, 720, 1000, '0', 'tail', 10)",
                params![day3_ts + 5_000, day3_ts + 10_000, day3_ts + 600_000],
            )?;

            // 写入一条已完成的 sr_segments 5min 动态归纳，验证自动注入干净标题与详细摘要
            let dk3 = ms_to_day_key(day3_ts);
            c.execute(
                "INSERT INTO sr_segments (day_key, start_ms, end_ms, status, frame_count, apps_json, titles_json, structured_json, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'completed', 3, '[{\"exeKey\":\"antigravity.exe\"}]', '[]',
                         '{\"v\":2,\"title\":\"重构话题全历史分页查询\",\"overall_summary\":\"实现按活跃日游标分页与最长驻留代表帧算法。\"}', 1, 1)",
                params![dk3, day3_ts, day3_ts + 620_000],
            )?;

            let day3 = query_day(c, &dk3)?;
            let ag_moments: Vec<&SimpleMoment> = day3
                .all_moments
                .iter()
                .filter(|m| m.thread_key == "app:antigravity.exe")
                .collect();
            // 200 与 202 跨过 20s WeChat 切屏自然合为 1 个连续工作 Moment，且不重复计入 WeChat 的 20s
            assert_eq!(ag_moments.len(), 1);
            assert_eq!(ag_moments[0].session_ids, vec![200, 202]);
            assert_eq!(ag_moments[0].duration_ms, 600_000);
            assert_eq!(ag_moments[0].cover.as_ref().unwrap().id, 502);
            assert_eq!(ag_moments[0].title, "重构话题全历史分页查询");
            assert!(ag_moments[0].caption.contains("按活跃日游标分页"));

            // 3. 验证跨 45 天全历史话题详情与活跃日游标分页（每页 2 个活跃日）
            let page1 = query_thread_detail(c, "app:antigravity.exe", &dk3, 0, None, 2)?;
            assert_eq!(page1.active_day_count, 3);
            assert_eq!(page1.total_moment_count, 3);
            assert_eq!(page1.total_ms, 300_000 + 420_000 + 600_000);
            assert_eq!(page1.days.len(), 2);
            assert!(page1.has_more);
            let cursor = page1.next_before_day_key.as_deref().unwrap();

            let page2 = query_thread_detail(c, "app:antigravity.exe", &dk3, 0, Some(cursor), 2)?;
            assert_eq!(page2.days.len(), 1);
            assert!(!page2.has_more);
            assert_eq!(page2.days[0].day_key, ms_to_day_key(day1_ts));

            // 4. 验证纠偏特征记忆：把某具体 GitHub 仓库页面移动到 Antigravity 主题后，次日同页面新会话自动归入该主题
            c.execute(
                "INSERT INTO sr_sessions (id, start_ms, end_ms, app_id, title_id, stage, source, keystrokes, brief_glance)
                 VALUES (300, ?1, ?2, 2, 2, 'browse', 'auto', 10, 0)",
                params![day2_ts + 500_000, day2_ts + 620_000],
            )?;
            move_moment(c, &[300], Some("app:antigravity.exe"), None)?;

            c.execute(
                "INSERT INTO sr_sessions (id, start_ms, end_ms, app_id, title_id, stage, source, keystrokes, brief_glance)
                 VALUES (301, ?1, ?2, 2, 2, 'browse', 'auto', 10, 0)",
                params![day3_ts + 900_000, day3_ts + 1_020_000],
            )?;
            let day3_after_learn = query_day(c, &dk3)?;
            let learned_m = day3_after_learn
                .all_moments
                .iter()
                .find(|m| m.session_ids.contains(&301))
                .unwrap();
            assert_eq!(learned_m.thread_key, "app:antigravity.exe");
            assert_eq!(learned_m.thread_name, "Antigravity");

            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn truncated_git_repo_heals_back_to_app_thread_and_clean_title() {
        let db = Db::open_in_memory().unwrap();
        db.with(|c| {
            c.execute(
                "INSERT INTO sr_apps (id, exe_key, display_name, default_stage, privacy_mode, updated_at)
                 VALUES (1, 'antigravity.exe', 'Antigravity', 'flow', 'capture', 1)",
                [],
            )?;
            c.execute(
                "INSERT INTO sr_title_dict (id, app_id, raw_title, subwindow_name, domain, git_repo)
                 VALUES (4, 1, '屏幕时间 - jtieban - Antigrav...', '屏幕时间 - jtieban - Antigrav...', NULL, 'Antigrav...'),
                        (5, 1, 'Pond 仓库本地部署指南 - shyd - An...', 'Pond 仓库本地部署指南 - shyd - An...', NULL, 'An...')",
                [],
            )?;
            let ts = 1_764_000_000_000i64;
            c.execute(
                "INSERT INTO sr_sessions (id, start_ms, end_ms, app_id, title_id, stage, source, keystrokes, brief_glance)
                 VALUES (99, ?1, ?2, 1, 4, 'flow', 'auto', 10, 0),
                        (100, ?3, ?4, 1, 5, 'flow', 'auto', 10, 0)",
                params![ts, ts + 120_000, ts + 900_000, ts + 1_020_000],
            )?;
            let dk = ms_to_day_key(ts);
            let day = query_day(c, &dk)?;
            assert_eq!(day.threads.len(), 1);
            assert_eq!(day.threads[0].key, "app:antigravity.exe");
            assert_eq!(day.threads[0].name, "Antigravity");

            let healed = day.all_moments.iter().find(|m| m.id == 99).unwrap();
            assert_eq!(healed.thread_key, "app:antigravity.exe");
            assert_eq!(healed.thread_name, "Antigravity");
            assert_eq!(healed.title, "屏幕时间 - jtieban");

            let detail = query_thread_detail(c, "app:antigravity.exe", &dk, 0, None, 14)?;
            assert_eq!(detail.name, "Antigravity");
            assert_eq!(detail.total_moment_count, 2);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn screencap_episode_merging_and_slash_workspace_clustering() {
        let db = Db::open_in_memory().unwrap();
        db.with(|c| {
            c.execute(
                "INSERT INTO sr_apps (id, exe_key, display_name, default_stage, privacy_mode, updated_at)
                 VALUES (1, 't3 code (beta).exe', 'T3 Code (Beta)', 'flow', 'capture', 1),
                        (2, 'tabbit browser.exe', 'Tabbit Browser', 'browse', 'capture', 1),
                        (3, 'antigravity.exe', 'Antigravity', 'flow', 'capture', 1)",
                [],
            )?;
            // 故意让历史 sr_title_dict.git_repo = NULL，验证读取时自动识别 `<workspace> / <task>` 并剥离卡片前缀
            c.execute(
                "INSERT INTO sr_title_dict (id, app_id, raw_title, subwindow_name, domain, git_repo)
                 VALUES (1, 1, 'ue5biji / 类似 Spatial 的新一代开源白板软件', 'ue5biji / 类似 Spatial 的新一代开源白板软件', NULL, NULL),
                        (2, 1, 'fushi gemini / 替换 WebView，优化多语言规范排版', 'fushi gemini / 替换 WebView，优化多语言规范排版', NULL, NULL),
                        (3, 2, '主页 / X - Tabbit', '主页 / X - Tabbit', NULL, NULL),
                        (4, 3, '屏幕时间 - jtieban - Antigrav...', '屏幕时间 - jtieban - Antigrav...', NULL, NULL)",
                [],
            )?;

            let t0 = 1_766_000_000_000i64;
            // 模拟真实多窗口穿插：
            // 1) ue5biji 6m -> 切 Tabbit 2m + Antigravity 1.5m（合计 3.5m <= 6m 桥接窗口）-> 回到 ue5biji 8m -> 应合并为 1 条 14m 动态
            // 2) 同一主题跨过 25m 软上限后（t0 + 26m 再次回到 ue5biji 6m），应自然切出第 2 条动态，避免拉成超长单卡
            // 3) 40m 后孤立的 2s Alt-Tab 闪过 ue5biji，在总时长保留的同时不作为详情页噪点卡片刷屏
            c.execute(
                "INSERT INTO sr_sessions (id, start_ms, end_ms, app_id, title_id, stage, source, keystrokes, brief_glance)
                 VALUES (10, ?1, ?2, 1, 1, 'flow', 'auto', 50, 0),
                        (11, ?3, ?4, 2, 3, 'browse', 'auto', 10, 0),
                        (12, ?5, ?6, 3, 4, 'flow', 'auto', 10, 0),
                        (13, ?7, ?8, 1, 1, 'flow', 'auto', 80, 0),
                        (14, ?9, ?10, 1, 2, 'flow', 'auto', 30, 0),
                        (15, ?11, ?12, 1, 1, 'flow', 'auto', 70, 0),
                        (16, ?13, ?14, 1, 1, 'flow', 'auto', 0, 1)",
                params![
                    t0,
                    t0 + 6 * 60_000,
                    t0 + 6 * 60_000,
                    t0 + 8 * 60_000,
                    t0 + 8 * 60_000,
                    t0 + 9 * 60_000 + 30_000,
                    t0 + 9 * 60_000 + 30_000,
                    t0 + 17 * 60_000 + 30_000,
                    t0 + 18 * 60_000,
                    t0 + 21 * 60_000,
                    t0 + 22 * 60_000,
                    t0 + 28 * 60_000,
                    t0 + 48 * 60_000,
                    t0 + 48 * 60_000 + 2_000,
                ],
            )?;

            let dk = ms_to_day_key(t0);
            let day = query_day(c, &dk)?;

            // Tabbit 浏览器与 Edge/Chrome 一致：按站点拆主题并识别域名（`主页 / X` -> `site:x.com`，绝不误拆为 `repo:主页`）
            assert!(day.threads.iter().any(|t| t.key == "site:x.com" && t.name == "X"));
            assert!(!day.threads.iter().any(|t| t.key == "repo:主页"));

            // 验证 >10m 合并动态仍能命中 5m AI 动态总结，且缺帧回退绝不跨工作区串图（即使隔壁工作区帧距中点仅 15s）
            c.execute(
                "INSERT INTO sr_frames (id, ts_ms, session_id, app_id, title_id, rel_path, width, height, bytes, dhash_hex, ocr_text, kpm)
                 VALUES (801, ?1, 14, 1, 2, 'fushi.webp', 1280, 720, 1000, '0', 'fushi', 10)",
                params![t0 + 9 * 60_000],
            )?;
            c.execute(
                "INSERT INTO sr_segments (day_key, start_ms, end_ms, status, frame_count, apps_json, titles_json, structured_json, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'completed', 5, '[{\"exeKey\":\"t3 code (beta).exe\"}]', '[]',
                         '{\"v\":2,\"title\":\"白板核心布局与渲染改造\",\"overall_summary\":\"在 ue5biji 工作区推进白板原型。\"}', 1, 1)",
                params![dk, t0, t0 + 5 * 60_000],
            )?;
            let day_with_seg = query_day(c, &dk)?;
            let ue_seg = day_with_seg
                .all_moments
                .iter()
                .find(|m| m.id == 10)
                .unwrap();
            // 14m 动态跨度 17.5m，命中 5m sr_segments，且绝不借用仅隔 30s 的隔壁工作区 fushi.webp
            assert_eq!(ue_seg.title, "白板核心布局与渲染改造");
            assert!(ue_seg.cover.is_none());

            // T3 Code 拆分为独立工作区 `ue5biji` 与 `fushi gemini`
            let ue_moments: Vec<&SimpleMoment> = day
                .all_moments
                .iter()
                .filter(|m| m.thread_key == "repo:ue5biji")
                .collect();
            // 10 + 13 跨过 2 个应用（3.5m）自然合并为第 1 条（14m），15 因跨度达 28m>25m 切为第 2 条（6m），16 为 20m 后的 2s 闪过
            assert_eq!(ue_moments.len(), 3);
            assert_eq!(ue_moments[0].session_ids, vec![10, 13]);
            assert_eq!(ue_moments[0].duration_ms, 14 * 60_000);
            assert_eq!(ue_moments[0].thread_name, "ue5biji");
            assert_eq!(ue_moments[0].title, "类似 Spatial 的新一代开源白板软件");
            assert_eq!(ue_moments[1].session_ids, vec![15]);
            assert_eq!(ue_moments[1].duration_ms, 6 * 60_000);

            // DayStrip 保持真实不重叠时钟分段（10 与 13 之间仍保留 Tabbit 与 Antigravity 彩条，且都指向父级 moment_id=10）
            let strip_for_ep1: Vec<&SimpleStripSegment> =
                day.strip.iter().filter(|seg| seg.moment_id == 10).collect();
            assert_eq!(strip_for_ep1.len(), 2);

            // 详情页过滤 <5s 的 2s 闪过卡片（仅显示 2 条正式动态），同时 total_ms 完整保留那 2s
            let detail = query_thread_detail(c, "repo:ue5biji", &dk, 0, None, 14)?;
            assert_eq!(detail.name, "ue5biji");
            assert_eq!(detail.total_moment_count, 2);
            assert_eq!(detail.total_ms, 20 * 60_000 + 2_000);
            assert_eq!(detail.days[0].moments.len(), 2);

            let fushi = query_thread_detail(c, "repo:fushi gemini", &dk, 0, None, 14)?;
            assert_eq!(fushi.name, "fushi gemini");
            assert_eq!(fushi.days[0].moments[0].title, "替换 WebView，优化多语言规范排版");
            Ok(())
        })
        .unwrap();
    }
}
