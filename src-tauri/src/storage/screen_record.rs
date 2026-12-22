//! 屏幕时间 · 视觉回溯 · 规则引擎 SQLite 存储仓库。
//!
//! 设计原则：
//! - 所有跨午夜（`00:00:00.000` 本地时间）会话在入库时自动拆分为逐日切片，保证每日总时长永不超过 24h；
//! - 严禁出现负时长或倒拨时长（单调差保护）；
//! - 窗口标题走 Patina 风格的 `sr_title_dict` 归一化字典去重；
//! - 所有查询全部命中复合索引，持锁时间控制在毫秒级，绝不在锁内做图像/IO 操作。

use std::collections::{BTreeMap, HashMap};

use chrono::{Datelike, Duration, Local, NaiveDate, TimeZone, Timelike};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
#[cfg(test)]
use crate::storage::fts_delete;
use crate::storage::{fts_upsert, now_ms, tokenize};

pub const BRIEF_GLANCE_MS: i64 = 45_000;
const MERGE_GAP_MS: i64 = 2_500;
const COMPANION_MERGE_GAP_MS: i64 = 16_000;

// ───────────────────────── 数据传输模型 ─────────────────────────

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SrApp {
    pub id: i64,
    pub exe_key: String,
    pub display_name: String,
    pub exe_path: Option<String>,
    pub icon_rel_path: Option<String>,
    pub dominant_color: Option<String>,
    pub default_stage: String,
    pub privacy_mode: String,
    pub custom_enabled: bool,
    pub custom_interval_s: Option<i64>,
    pub custom_target_kb: Option<i64>,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SrProject {
    pub id: String,
    pub group_name: String,
    pub name: String,
    pub color: String,
    pub repo_patterns: Vec<String>,
    pub sort_order: i64,
    pub archived: bool,
    pub created_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SrRule {
    pub id: i64,
    pub match_kind: String,
    pub pattern: String,
    pub app_id: Option<i64>,
    pub target_stage: Option<String>,
    pub target_project_id: Option<String>,
    pub priority: i64,
    pub hits_total: i64,
    pub hits_week: i64,
    pub enabled: bool,
    pub origin: String,
    pub created_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SrSessionItem {
    pub id: i64,
    pub start_ms: i64,
    pub end_ms: i64,
    pub duration_ms: i64,
    pub app_id: Option<i64>,
    pub exe_key: String,
    pub app_name: String,
    pub app_icon: Option<String>,
    pub app_color: Option<String>,
    pub title_id: Option<i64>,
    pub raw_title: String,
    pub subwindow_name: String,
    pub domain: Option<String>,
    pub file_path: Option<String>,
    pub git_repo: Option<String>,
    pub stage: String,
    pub project_id: Option<String>,
    pub project_name: Option<String>,
    pub project_color: Option<String>,
    pub rule_id: Option<i64>,
    pub source: String,
    pub manual_note: Option<String>,
    /// 手动补充的活动分类标签（如 sleep | rest | phone | meeting | study | exercise 或自定义新分类）
    #[serde(default)]
    pub manual_tag: Option<String>,
    pub keystrokes: i64,
    pub brief_glance: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SrCompanionSpan {
    pub id: i64,
    pub start_ms: i64,
    pub end_ms: i64,
    pub kind: String,
    pub label: String,
    pub app_id: Option<i64>,
    pub app_name: Option<String>,
    pub app_icon: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SrCalendarEvent {
    pub id: String,
    pub calendar_name: String,
    pub title: String,
    pub start_ms: i64,
    pub end_ms: i64,
    pub color: Option<String>,
    /// `"note"`（自动映射自 ClipFlow 便签定时提醒）| `"manual"`（屏幕时间独立新建的计划日程）
    #[serde(default)]
    pub source: String,
    /// 若来自 ClipFlow 便签，则保存对应便签 ID，点击可直接打开该便签编辑
    #[serde(default)]
    pub note_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertCalendarEventInput {
    pub id: Option<String>,
    pub title: String,
    pub start_ms: i64,
    pub end_ms: i64,
    pub calendar_name: Option<String>,
    pub color: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StageTotals {
    pub flow_ms: i64,
    pub create_ms: i64,
    pub browse_ms: i64,
    pub distract_ms: i64,
    pub away_ms: i64,
    pub active_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HourStageBucket {
    pub hour: u32,
    pub flow_ms: i64,
    pub create_ms: i64,
    pub browse_ms: i64,
    pub distract_ms: i64,
    pub away_ms: i64,
    pub switches: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopAppEntry {
    pub app_id: i64,
    pub exe_key: String,
    pub display_name: String,
    pub icon_rel_path: Option<String>,
    pub dominant_color: Option<String>,
    pub stage: String,
    pub duration_ms: i64,
    pub share_pct: f64,
    pub keystrokes: i64,
    pub frame_count: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectShare {
    pub project_id: String,
    pub name: String,
    pub group_name: String,
    pub color: String,
    pub duration_ms: i64,
    pub share_pct: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriftTriggerPair {
    pub from_app: String,
    pub to_app: String,
    pub count: i64,
    pub total_distract_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DayOverview {
    pub day_key: String,
    pub day_start_ms: i64,
    pub day_end_ms: i64,
    pub totals: StageTotals,
    pub focus_pct: f64,
    pub deep_streak_ms: i64,
    pub total_keystrokes: i64,
    pub switch_count: i64,
    pub switches_per_hour: f64,
    pub brief_glance_count: i64,
    pub peak_hour: Option<u32>,
    pub frame_count: i64,
    pub frame_bytes: i64,
    pub prev_day_active_ms: i64,
    pub prev_day_focus_pct: f64,
    pub hourly: Vec<HourStageBucket>,
    pub top_apps: Vec<TopAppEntry>,
    pub projects: Vec<ProjectShare>,
    pub drift_triggers: Vec<DriftTriggerPair>,
    pub sessions: Vec<SrSessionItem>,
    pub companions: Vec<SrCompanionSpan>,
    pub calendar_events: Vec<SrCalendarEvent>,
}

// ── 周视图（Dayflow 5 卡每周回顾） ──

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WeekHeatCell {
    pub day_key: String,
    pub day_label: String,
    pub hour: u32,
    /// -1.0（纯分心）.. 0.0（无/中性）.. +1.0（纯专注）
    pub balance: f64,
    pub active_ms: i64,
    pub focus_ms: i64,
    pub distract_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WeekDayStrip {
    pub day_key: String,
    pub weekday: u32,
    pub totals: StageTotals,
    pub focus_pct: f64,
    pub top_app_name: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WeekCategoryApp {
    pub app_id: i64,
    pub display_name: String,
    pub icon_rel_path: Option<String>,
    pub dominant_color: Option<String>,
    pub duration_ms: i64,
    pub delta_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WeekCategoryGroup {
    pub stage: String,
    pub total_ms: i64,
    pub delta_ms: i64,
    pub apps: Vec<WeekCategoryApp>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppNetworkNode {
    pub app_id: i64,
    pub display_name: String,
    pub icon_rel_path: Option<String>,
    pub dominant_color: Option<String>,
    pub stage: String,
    pub duration_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppNetworkEdge {
    pub source_id: i64,
    pub target_id: i64,
    pub count: i64,
    pub is_drift: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SankeyLink {
    pub stage: String,
    pub app_id: i64,
    pub app_name: String,
    pub app_icon: Option<String>,
    pub app_color: Option<String>,
    pub duration_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WeekTopApp {
    pub app_id: i64,
    pub display_name: String,
    pub icon_rel_path: Option<String>,
    pub dominant_color: Option<String>,
    pub stage: String,
    pub duration_ms: i64,
    pub delta_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WeekOverview {
    pub start_day: String,
    pub end_day: String,
    pub totals: StageTotals,
    pub prev_active_ms: i64,
    pub focus_pct: f64,
    pub prev_focus_pct: f64,
    pub switch_count: i64,
    pub active_days: u32,
    pub heatmap: Vec<WeekHeatCell>,
    pub days: Vec<WeekDayStrip>,
    pub treemap: Vec<WeekCategoryGroup>,
    /// 基于截断前本期/上期全量应用累计的周榜（跨分期合并时长与真实同比，B8 / P3-01）
    #[serde(default)]
    pub top_apps: Vec<WeekTopApp>,
    pub network_nodes: Vec<AppNetworkNode>,
    pub network_edges: Vec<AppNetworkEdge>,
    pub sankey_links: Vec<SankeyLink>,
    /// 桑基图全量未截断链路总时长（与 sankey_links 同口径，供覆盖率精确复算，B8 / P3-01）
    #[serde(default)]
    pub sankey_total_ms: i64,
}

// ── 月视图（三环 / 热力双模月历） ──

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MonthDayCell {
    pub day_key: String,
    pub day: u32,
    pub weekday: u32,
    pub totals: StageTotals,
    pub focus_pct: f64,
    pub top_app_name: Option<String>,
    pub frame_count: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MonthOverview {
    pub year: i32,
    pub month: u32,
    pub totals: StageTotals,
    pub focus_pct: f64,
    pub active_days: u32,
    pub daily_avg_ms: i64,
    pub best_day_key: Option<String>,
    pub best_day_ms: i64,
    pub days: Vec<MonthDayCell>,
    pub top_apps: Vec<TopAppEntry>,
}

// ── 侧栏常驻摘要（Trace TODAY 占比条 + 项目树） ──

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidebarProjectRow {
    pub id: String,
    pub group_name: String,
    pub name: String,
    pub color: String,
    pub today_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidebarSummary {
    pub day_key: String,
    pub totals: StageTotals,
    pub focus_pct: f64,
    pub unassigned_count: i64,
    pub current_app: Option<String>,
    pub current_stage: Option<String>,
    pub tracking_enabled: bool,
    pub capture_paused: bool,
    pub privacy_blur: bool,
    pub frame_bytes: i64,
    pub projects: Vec<SidebarProjectRow>,
}

// ── 应用墙卡片汇总 ──

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppCardSummary {
    pub app: SrApp,
    pub today_ms: i64,
    pub today_frames: i64,
    pub week_ms: i64,
    pub week_frames: i64,
    pub month_ms: i64,
    pub month_frames: i64,
    /// 该应用历史总截帧数（供列表视图与顶栏总帧数统计）
    pub total_frames: i64,
    /// 该应用全部截帧累计磁盘占用字节数
    pub total_bytes: i64,
    /// 该应用最近一次活跃或截帧的时间戳（毫秒）
    pub last_seen_ms: i64,
    /// 最近一帧截图相对路径（用于列表视图「最近画面」缩略图）
    pub latest_frame_rel_path: Option<String>,
    /// 最近一帧截图 ID 与版本号（走 `srthumb:` 420px 缩略图协议）
    #[serde(default)]
    pub latest_frame_id: Option<i64>,
    #[serde(default = "default_file_rev")]
    pub latest_frame_rev: i64,
    pub active_days_30: i64,
    pub peak_window: Option<String>,
    /// 近 30 日每日活跃毫秒数（最旧 → 最新），用于 ScreenMemo 风格 30 日热力微条
    pub sparkline_30d: Vec<i64>,
}

// ── 写入入参 ──

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManualSessionInput {
    pub start_ms: i64,
    pub end_ms: i64,
    pub stage: String,
    pub project_id: Option<String>,
    pub note: String,
    #[serde(default)]
    pub manual_tag: Option<String>,
    /// 与已有自动记录重叠时的策略：`fill_gaps_only`（默认：仅填充空白与离开段）| `keep_both`
    #[serde(default)]
    pub conflict_policy: Option<String>,
}

/// 当日空白/未说明离开区间（供手动补充芯片与自然语言解析对齐使用）。
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DayGapItem {
    pub start_ms: i64,
    pub end_ms: i64,
    pub duration_ms: i64,
    /// `blank`（无任何记录空窗）| `away`（自动离开电脑段）| `mixed`
    pub kind: String,
}

/// 三态 PATCH 反序列化器（P1-08）：
/// - JSON 省略字段 → `#[serde(default)]` 返回 `None`（不修改）
/// - JSON 显式 `null` → 返回 `Some(None)`（显式清空为 NULL）
/// - JSON 有值 → 返回 `Some(Some(v))`（设置为新值）
fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateManualSessionInput {
    pub session_id: i64,
    pub start_ms: Option<i64>,
    pub end_ms: Option<i64>,
    pub stage: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub project_id: Option<Option<String>>,
    pub note: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub manual_tag: Option<Option<String>>,
    #[serde(default)]
    pub conflict_policy: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertProjectInput {
    pub id: Option<String>,
    pub group_name: String,
    pub name: String,
    pub color: String,
    pub repo_patterns: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertRuleInput {
    pub match_kind: String,
    pub pattern: String,
    pub app_id: Option<i64>,
    pub target_stage: Option<String>,
    pub target_project_id: Option<String>,
    pub priority: Option<i64>,
    pub origin: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateAppConfigInput {
    pub app_id: i64,
    pub default_stage: Option<String>,
    pub privacy_mode: Option<String>,
    pub custom_enabled: Option<bool>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub custom_interval_s: Option<Option<i64>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub custom_target_kb: Option<Option<i64>>,
}

// ───────────────────────── 日期与跨零点辅助 ─────────────────────────

pub fn today_day_key() -> String {
    Local::now().format("%Y-%m-%d").to_string()
}

pub fn parse_day_key(day_key: &str) -> AppResult<NaiveDate> {
    NaiveDate::parse_from_str(day_key.trim(), "%Y-%m-%d")
        .map_err(|_| AppError::msg(format!("无效日期格式：{day_key}")))
}

/// 本地日历日 `[00:00:00.000, 次日 00:00:00.000)` 对应的 UTC Unix 毫秒边界（安全处理夏令时）。
pub fn local_day_bounds(day_key: &str) -> AppResult<(i64, i64)> {
    let date = parse_day_key(day_key)?;
    let next_date = date + Duration::days(1);
    let start_naive = date
        .and_hms_opt(0, 0, 0)
        .ok_or_else(|| AppError::msg("构造日期起点失败"))?;
    let end_naive = next_date
        .and_hms_opt(0, 0, 0)
        .ok_or_else(|| AppError::msg("构造日期终点失败"))?;
    let start_dt = Local
        .from_local_datetime(&start_naive)
        .earliest()
        .or_else(|| Local.from_local_datetime(&start_naive).latest())
        .ok_or_else(|| AppError::msg("解析本地日期起点失败"))?;
    let end_dt = Local
        .from_local_datetime(&end_naive)
        .earliest()
        .or_else(|| Local.from_local_datetime(&end_naive).latest())
        .ok_or_else(|| AppError::msg("解析本地日期终点失败"))?;
    Ok((start_dt.timestamp_millis(), end_dt.timestamp_millis()))
}

/// 单次手动/采集写入允许的最大跨度（26 小时，完整覆盖 25 小时夏令时回拨日，P2-10 / B7）。
pub(crate) const MAX_SINGLE_WRITE_SPAN_MS: i64 = 26 * 3_600_000;

/// 将任意 `[start_ms, end_ms]` 按本地午夜 `00:00:00.000` 切分为若干不跨日的片段（无 26h 上限，供周/月跨日并集聚合读取使用，B7）。
pub(crate) fn split_across_local_midnights_unbounded(start_ms: i64, end_ms: i64) -> Vec<(i64, i64)> {
    if end_ms <= start_ms {
        return Vec::new();
    }
    let mut slices = Vec::new();
    let mut cur = start_ms;

    // 上限 400 天防异常输入死循环，完整覆盖周/月乃至全年聚合窗口
    for _ in 0..400 {
        if cur >= end_ms {
            break;
        }
        let Some(local_dt) = Local.timestamp_millis_opt(cur).earliest() else {
            slices.push((cur, end_ms));
            break;
        };
        let next_date = local_dt.date_naive() + Duration::days(1);
        let next_midnight = next_date
            .and_hms_opt(0, 0, 0)
            .and_then(|n| {
                Local
                    .from_local_datetime(&n)
                    .earliest()
                    .or_else(|| Local.from_local_datetime(&n).latest())
            })
            .map(|dt| dt.timestamp_millis())
            .unwrap_or(end_ms);

        let seg_end = end_ms.min(next_midnight);
        if seg_end > cur {
            slices.push((cur, seg_end));
        }
        if seg_end >= end_ms || next_midnight <= cur {
            break;
        }
        cur = next_midnight;
    }

    slices
}

/// 将任意 `[start_ms, end_ms]` 按本地午夜 `00:00:00.000` 切分为若干不跨日的片段。
/// 拒绝 `end_ms <= start_ms` 或超长脏数据（单次写入上限 26 小时，完整容纳 25 小时夏令时回拨日，P2-10）。
pub fn split_across_local_midnights(start_ms: i64, end_ms: i64) -> Vec<(i64, i64)> {
    if end_ms <= start_ms {
        return Vec::new();
    }
    let capped_end = end_ms.min(start_ms.saturating_add(MAX_SINGLE_WRITE_SPAN_MS));
    split_across_local_midnights_unbounded(start_ms, capped_end)
}

pub fn normalize_stage(stage: &str) -> &'static str {
    match stage.trim().to_ascii_lowercase().as_str() {
        "flow" => "flow",
        "create" => "create",
        "distract" => "distract",
        "away" => "away",
        _ => "browse",
    }
}

// ───────────────────────── 应用 / 标题字典 / 会话写入 ─────────────────────────

pub struct UpsertAppParams<'a> {
    pub exe_key: &'a str,
    pub display_name: &'a str,
    pub exe_path: Option<&'a str>,
    pub icon_rel_path: Option<&'a str>,
    pub dominant_color: Option<&'a str>,
    pub default_stage: &'a str,
}

pub fn upsert_app(conn: &Connection, p: &UpsertAppParams<'_>) -> AppResult<SrApp> {
    let key = p.exe_key.trim().to_ascii_lowercase();
    if key.is_empty() {
        return Err(AppError::msg("应用标识不能为空"));
    }
    let name = if p.display_name.trim().is_empty() {
        key.as_str()
    } else {
        p.display_name.trim()
    };
    let stage = normalize_stage(p.default_stage);
    let now = now_ms();

    let mut stmt = conn.prepare_cached(
        "INSERT INTO sr_apps (
           exe_key, display_name, exe_path, icon_rel_path, dominant_color, default_stage, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(exe_key) DO UPDATE SET
           display_name = CASE WHEN excluded.display_name != '' THEN excluded.display_name ELSE sr_apps.display_name END,
           exe_path = COALESCE(excluded.exe_path, sr_apps.exe_path),
           icon_rel_path = COALESCE(excluded.icon_rel_path, sr_apps.icon_rel_path),
           dominant_color = COALESCE(excluded.dominant_color, sr_apps.dominant_color),
           updated_at = excluded.updated_at",
    )?;
    stmt.execute(params![
        key,
        name,
        p.exe_path,
        p.icon_rel_path,
        p.dominant_color,
        stage,
        now
    ])?;

    get_app_by_key(conn, &key)?
        .ok_or_else(|| AppError::msg("写入应用档案后读取失败"))
}

pub fn get_app_by_key(conn: &Connection, exe_key: &str) -> AppResult<Option<SrApp>> {
    let key = exe_key.trim().to_ascii_lowercase();
    let mut stmt = conn.prepare_cached(
        "SELECT id, exe_key, display_name, exe_path, icon_rel_path, dominant_color,
                default_stage, privacy_mode, custom_enabled, custom_interval_s,
                custom_target_kb, updated_at
         FROM sr_apps WHERE exe_key = ?1",
    )?;
    Ok(stmt.query_row([key], row_to_app).optional()?)
}

fn row_to_app(r: &rusqlite::Row<'_>) -> rusqlite::Result<SrApp> {
    Ok(SrApp {
        id: r.get(0)?,
        exe_key: r.get(1)?,
        display_name: r.get(2)?,
        exe_path: r.get(3)?,
        icon_rel_path: r.get(4)?,
        dominant_color: r.get(5)?,
        default_stage: r.get(6)?,
        privacy_mode: r.get(7)?,
        custom_enabled: r.get::<_, i64>(8)? != 0,
        custom_interval_s: r.get(9)?,
        custom_target_kb: r.get(10)?,
        updated_at: r.get(11)?,
    })
}

pub struct TitleDictParams<'a> {
    pub app_id: i64,
    pub raw_title: &'a str,
    pub subwindow_name: &'a str,
    pub domain: Option<&'a str>,
    pub file_path: Option<&'a str>,
    pub git_repo: Option<&'a str>,
}

/// Patina 风格标题字典去重入库：同一 `(app_id, raw_title)` 只占一行。
pub fn upsert_title(conn: &Connection, p: &TitleDictParams<'_>) -> AppResult<i64> {
    let raw: String = p.raw_title.trim().chars().take(512).collect();
    let sub: String = if p.subwindow_name.trim().is_empty() {
        raw.clone()
    } else {
        p.subwindow_name.trim().chars().take(256).collect()
    };

    {
        let mut stmt = conn.prepare_cached(
            "INSERT INTO sr_title_dict (app_id, raw_title, subwindow_name, domain, file_path, git_repo)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(app_id, raw_title) DO UPDATE SET
               subwindow_name = excluded.subwindow_name,
               domain = COALESCE(excluded.domain, sr_title_dict.domain),
               file_path = COALESCE(excluded.file_path, sr_title_dict.file_path),
               git_repo = COALESCE(excluded.git_repo, sr_title_dict.git_repo)",
        )?;
        stmt.execute(params![p.app_id, raw, sub, p.domain, p.file_path, p.git_repo])?;
    }

    let mut select_stmt = conn.prepare_cached(
        "SELECT id FROM sr_title_dict WHERE app_id = ?1 AND raw_title = ?2",
    )?;
    let id: i64 = select_stmt.query_row(params![p.app_id, raw], |r| r.get(0))?;
    Ok(id)
}

pub struct SessionSliceInput<'a> {
    pub start_ms: i64,
    pub end_ms: i64,
    pub app_id: Option<i64>,
    pub title_id: Option<i64>,
    pub stage: &'a str,
    pub project_id: Option<&'a str>,
    pub rule_id: Option<i64>,
    pub source: &'a str,
    pub manual_note: Option<&'a str>,
    pub keystrokes_delta: i64,
}

/// 写入或合并前台活动切片（自动跨午夜拆分 + 同上下文短间隔合并 + brief_glance 维护）。
/// 返回最新一条会话 ID（若区间无效返回 None）。
pub fn record_session_slice(
    conn: &Connection,
    input: &SessionSliceInput<'_>,
) -> AppResult<Option<i64>> {
    record_session_slice_with_merge(conn, input, true)
}

/// 与 `record_session_slice` 相同，但允许调用方显式禁止与上一条会话跨空缺合并（例如中间经过隐私窗口/忽略应用时，I2）。
pub fn record_session_slice_with_merge(
    conn: &Connection,
    input: &SessionSliceInput<'_>,
    allow_merge: bool,
) -> AppResult<Option<i64>> {
    let slices = split_across_local_midnights(input.start_ms, input.end_ms);
    if slices.is_empty() {
        return Ok(None);
    }
    let stage = normalize_stage(input.stage);
    let source = match input.source {
        "manual" => "manual",
        "away" => "away",
        _ => "auto",
    };
    let total_span = (input.end_ms - input.start_ms).max(1);
    let mut last_id = None;

    for (seg_start, seg_end) in slices {
        let seg_ms = seg_end - seg_start;
        let seg_keys = if input.keystrokes_delta > 0 {
            ((input.keystrokes_delta as f64) * (seg_ms as f64 / total_span as f64)).round() as i64
        } else {
            0
        };

        // 检查同一日内最后一条会话是否可以直接无缝延展（避免产生高频碎片）
        let merged = if allow_merge && source != "manual" {
            struct MergeCandidate {
                id: i64,
                start_ms: i64,
                end_ms: i64,
                app_id: Option<i64>,
                title_id: Option<i64>,
                stage: String,
                project_id: Option<String>,
                source: String,
            }
            let candidate = {
                let mut stmt = conn.prepare_cached(
                    "SELECT id, start_ms, end_ms, app_id, title_id, stage, project_id, source
                     FROM sr_sessions
                     WHERE end_ms <= ?1 AND end_ms >= ?2
                       AND manual_override = 0
                     ORDER BY end_ms DESC LIMIT 1",
                )?;
                stmt.query_row(
                    params![seg_start + 500, seg_start - MERGE_GAP_MS],
                    |r| {
                        Ok(MergeCandidate {
                            id: r.get(0)?,
                            start_ms: r.get(1)?,
                            end_ms: r.get(2)?,
                            app_id: r.get(3)?,
                            title_id: r.get(4)?,
                            stage: r.get(5)?,
                            project_id: r.get(6)?,
                            source: r.get(7)?,
                        })
                    },
                )
                .optional()?
            };

            if let Some(c) = candidate {
                let same_day = same_local_day(c.start_ms, seg_start);
                if same_day
                    && c.app_id == input.app_id
                    && c.title_id == input.title_id
                    && c.stage == stage
                    && c.project_id.as_deref() == input.project_id
                    && c.source == source
                {
                    let next_end = c.end_ms.max(seg_end);
                    let brief = if source == "auto" && stage != "away" && (next_end - c.start_ms) < BRIEF_GLANCE_MS {
                        1
                    } else {
                        0
                    };
                    let mut upd = conn.prepare_cached(
                        "UPDATE sr_sessions
                         SET end_ms = ?1, keystrokes = keystrokes + ?2, brief_glance = ?3
                         WHERE id = ?4",
                    )?;
                    upd.execute(params![next_end, seg_keys.max(0), brief, c.id])?;
                    last_id = Some(c.id);
                    true
                } else {
                    false
                }
            } else {
                false
            }
        } else {
            false
        };

        if !merged {
            let brief = if source == "auto" && stage != "away" && seg_ms < BRIEF_GLANCE_MS {
                1
            } else {
                0
            };
            let mut ins = conn.prepare_cached(
                "INSERT INTO sr_sessions (
                   start_ms, end_ms, app_id, title_id, stage, project_id, rule_id,
                   source, manual_note, keystrokes, brief_glance
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            )?;
            ins.execute(params![
                seg_start,
                seg_end,
                input.app_id,
                input.title_id,
                stage,
                input.project_id,
                input.rule_id,
                source,
                input.manual_note,
                seg_keys.max(0),
                brief
            ])?;
            last_id = Some(conn.last_insert_rowid());
        }
    }

    Ok(last_id)
}

/// 原子裁剪 `[cut_start, cut_end)` 内重叠的未备注自动离开段（`source = 'away'`），
/// 防止手动补录后同一时段出现重复记录或总时长超 24 小时。
fn carve_away_sessions_in_range(
    conn: &Connection,
    cut_start: i64,
    cut_end: i64,
) -> AppResult<()> {
    if cut_end <= cut_start {
        return Ok(());
    }
    let mut stmt = conn.prepare(
        "SELECT id, start_ms, end_ms, stage, project_id, rule_id, device_id
         FROM sr_sessions
         WHERE source = 'away' AND end_ms > ?1 AND start_ms < ?2",
    )?;
    let rows: Vec<(i64, i64, i64, String, Option<String>, Option<i64>, String)> = stmt
        .query_map(params![cut_start, cut_end], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get(6)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;

    for (id, s0, s1, stage, project_id, rule_id, device_id) in rows {
        let keep_left = s0 < cut_start;
        let keep_right = s1 > cut_end;
        match (keep_left, keep_right) {
            (false, false) => {
                conn.execute("DELETE FROM sr_sessions WHERE id = ?1", [id])?;
            }
            (true, false) => {
                conn.execute(
                    "UPDATE sr_sessions SET end_ms = ?1 WHERE id = ?2",
                    params![cut_start, id],
                )?;
            }
            (false, true) => {
                conn.execute(
                    "UPDATE sr_sessions SET start_ms = ?1 WHERE id = ?2",
                    params![cut_end, id],
                )?;
            }
            (true, true) => {
                // 左右两侧均剩余：原行缩为左残段，另插右残段
                conn.execute(
                    "UPDATE sr_sessions SET end_ms = ?1 WHERE id = ?2",
                    params![cut_start, id],
                )?;
                conn.execute(
                    "INSERT INTO sr_sessions (
                       start_ms, end_ms, app_id, title_id, stage, project_id, rule_id,
                       source, manual_note, manual_tag, keystrokes, brief_glance, device_id
                     ) VALUES (?1, ?2, NULL, NULL, ?3, ?4, ?5, 'away', NULL, NULL, 0, 0, ?6)",
                    params![cut_end, s1, stage, project_id, rule_id, device_id],
                )?;
            }
        }
    }
    Ok(())
}

struct SavepointGuard<'a> {
    conn: &'a Connection,
    name: &'static str,
    committed: bool,
}

impl<'a> SavepointGuard<'a> {
    fn begin(conn: &'a Connection, name: &'static str) -> AppResult<Self> {
        conn.execute_batch(&format!("SAVEPOINT {name};"))?;
        Ok(Self {
            conn,
            name,
            committed: false,
        })
    }

    fn commit(mut self) -> AppResult<()> {
        self.conn
            .execute_batch(&format!("RELEASE SAVEPOINT {};", self.name))?;
        self.committed = true;
        Ok(())
    }
}

impl Drop for SavepointGuard<'_> {
    fn drop(&mut self) {
        if !self.committed {
            let _ = self.conn.execute_batch(&format!(
                "ROLLBACK TO SAVEPOINT {0}; RELEASE SAVEPOINT {0};",
                self.name
            ));
        }
    }
}

/// 从 `[start_ms, end_ms)` 中剔除所有已占用区间（自动活跃段与已有手动补录段，不含未说明自动离开段），
/// 支持排除指定会话 ID（用于编辑已有手动记录时避让其他记录而不自冲突，P1-07 / D4）。
pub fn subtract_occupied_overlaps(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
    exclude_session_id: Option<i64>,
) -> AppResult<Vec<(i64, i64)>> {
    if end_ms <= start_ms {
        return Ok(Vec::new());
    }
    let busy: Vec<(i64, i64)> = if let Some(excl) = exclude_session_id {
        let mut stmt = conn.prepare(
            "SELECT start_ms, end_ms FROM sr_sessions
             WHERE (source = 'manual' OR stage <> 'away')
               AND id <> ?3
               AND end_ms > ?1 AND start_ms < ?2
             ORDER BY start_ms ASC",
        )?;
        let rows = stmt
            .query_map(params![start_ms, end_ms, excl], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    } else {
        let mut stmt = conn.prepare(
            "SELECT start_ms, end_ms FROM sr_sessions
             WHERE (source = 'manual' OR stage <> 'away')
               AND end_ms > ?1 AND start_ms < ?2
             ORDER BY start_ms ASC",
        )?;
        let rows = stmt
            .query_map(params![start_ms, end_ms], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };

    let mut free = Vec::new();
    let mut cursor = start_ms;
    for (b0, b1) in busy {
        let lo = b0.max(start_ms);
        let hi = b1.min(end_ms);
        if lo > cursor {
            free.push((cursor, lo));
        }
        cursor = cursor.max(hi);
    }
    if cursor < end_ms {
        free.push((cursor, end_ms));
    }
    Ok(free)
}

/// 从 `[start_ms, end_ms)` 中剔除已有已占用时段（含自动前台活跃段与已有手动补录段），
/// 返回可用于填充的空白/离开子区间，确保同段补录两次不会覆盖或双算时长（P1-07）。
pub fn subtract_auto_overlaps(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
) -> AppResult<Vec<(i64, i64)>> {
    subtract_occupied_overlaps(conn, start_ms, end_ms, None)
}

/// 统计某区间与已有活跃/补录会话的重叠毫秒数（用于 AI 补录草稿冲突提示）。
pub fn overlap_with_auto_ms(conn: &Connection, start_ms: i64, end_ms: i64) -> AppResult<i64> {
    if end_ms <= start_ms {
        return Ok(0);
    }
    let free = subtract_auto_overlaps(conn, start_ms, end_ms)?;
    let free_ms: i64 = free.iter().map(|(a, b)| (b - a).max(0)).sum();
    Ok(((end_ms - start_ms) - free_ms).max(0))
}

fn clean_manual_tag(tag: Option<&str>) -> Option<String> {
    tag.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(32).collect())
}

/// 写入一条手动补充时段：在 SAVEPOINT 事务内自动裁剪重叠的 `source = 'away'` 段，并按策略避让已有自动/手动记录（P1-07）。
pub fn insert_manual_session_multi(
    conn: &Connection,
    input: &ManualSessionInput,
) -> AppResult<Vec<i64>> {
    if input.end_ms <= input.start_ms {
        return Err(AppError::msg("结束时间必须晚于开始时间"));
    }
    if input.end_ms - input.start_ms > MAX_SINGLE_WRITE_SPAN_MS {
        return Err(AppError::msg("单次手动补录时长不能超过 26 小时"));
    }
    let note = input.note.trim();
    if note.is_empty() {
        return Err(AppError::msg("请填写活动说明"));
    }
    let fill_gaps_only = input
        .conflict_policy
        .as_deref()
        .map(|s| s != "keep_both")
        .unwrap_or(true);
    let sp = SavepointGuard::begin(conn, "sr_manual_insert")?;
    let segments = if fill_gaps_only {
        let free = subtract_occupied_overlaps(conn, input.start_ms, input.end_ms, None)?;
        if free.is_empty() {
            return Err(AppError::msg("该时段全部已有记录，如需强制叠加请取消「仅填空白」"));
        }
        // 过滤极小 15 秒缝隙
        let kept: Vec<(i64, i64)> = free.into_iter().filter(|(a, b)| (b - a) >= 15_000).collect();
        if kept.is_empty() {
            return Err(AppError::msg("该时段无足够空白区间可补充"));
        }
        kept
    } else {
        vec![(input.start_ms, input.end_ms)]
    };

    let stage = normalize_stage(&input.stage);
    let tag = clean_manual_tag(input.manual_tag.as_deref());
    let mut created_ids = Vec::new();

    for (seg_lo, seg_hi) in segments {
        carve_away_sessions_in_range(conn, seg_lo, seg_hi)?;
        for (day_lo, day_hi) in split_across_local_midnights(seg_lo, seg_hi) {
            conn.execute(
                "INSERT INTO sr_sessions (
                   start_ms, end_ms, app_id, title_id, stage, project_id, rule_id,
                   source, manual_note, manual_tag, keystrokes, brief_glance
                 ) VALUES (?1, ?2, NULL, NULL, ?3, ?4, NULL, 'manual', ?5, ?6, 0, 0)",
                params![
                    day_lo,
                    day_hi,
                    stage,
                    input.project_id.as_deref(),
                    note,
                    tag.as_deref()
                ],
            )?;
            created_ids.push(conn.last_insert_rowid());
        }
    }
    if created_ids.is_empty() {
        return Err(AppError::msg("写入手动补录失败"));
    }
    sp.commit()?;
    Ok(created_ids)
}

pub fn insert_manual_session(conn: &Connection, input: &ManualSessionInput) -> AppResult<i64> {
    let ids = insert_manual_session_multi(conn, input)?;
    Ok(*ids.last().unwrap())
}

/// 修改一条已有的手动补充记录（仅允许修改 `source = 'manual'`），在 SAVEPOINT 内复用冲突避让、away 裁剪与跨午夜分片规则（P1-07）。
pub fn update_manual_session(
    conn: &Connection,
    input: &UpdateManualSessionInput,
) -> AppResult<bool> {
    let sp = SavepointGuard::begin(conn, "sr_manual_update")?;
    let existing: Option<(i64, i64, String, Option<String>, Option<String>, Option<String>)> = conn
        .query_row(
            "SELECT start_ms, end_ms, stage, project_id, manual_note, manual_tag
             FROM sr_sessions WHERE id = ?1 AND source = 'manual'",
            [input.session_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        )
        .optional()?;
    let Some((old_start, old_end, old_stage, old_proj, old_note, old_tag)) = existing else {
        return Ok(false);
    };
    let next_start = input.start_ms.unwrap_or(old_start);
    let next_end = input.end_ms.unwrap_or(old_end);
    if next_end <= next_start {
        return Err(AppError::msg("结束时间必须晚于开始时间"));
    }
    if next_end - next_start > MAX_SINGLE_WRITE_SPAN_MS {
        return Err(AppError::msg("单次手动补录时长不能超过 26 小时"));
    }
    let next_stage = input
        .stage
        .as_deref()
        .map(normalize_stage)
        .unwrap_or_else(|| normalize_stage(&old_stage));
    let next_proj = match &input.project_id {
        Some(p) => p.clone(),
        None => old_proj,
    };
    let next_note = match &input.note {
        Some(n) => {
            let t = n.trim();
            if t.is_empty() {
                return Err(AppError::msg("活动说明不能为空"));
            }
            Some(t.to_string())
        }
        None => old_note,
    };
    let next_tag = match &input.manual_tag {
        Some(t) => clean_manual_tag(t.as_deref()),
        None => old_tag,
    };

    let time_changed = next_start != old_start || next_end != old_end;
    let fill_gaps_only = input
        .conflict_policy
        .as_deref()
        .map(|s| s != "keep_both")
        .unwrap_or(true);
    let segments = if fill_gaps_only && (time_changed || input.conflict_policy.is_some()) {
        let free = subtract_occupied_overlaps(conn, next_start, next_end, Some(input.session_id))?;
        if free.is_empty() {
            return Err(AppError::msg("该时段全部已有记录，如需强制叠加请取消「仅填空白」"));
        }
        let kept: Vec<(i64, i64)> = free.into_iter().filter(|(a, b)| (b - a) >= 15_000).collect();
        if kept.is_empty() {
            return Err(AppError::msg("该时段无足够空白区间可补充"));
        }
        kept
    } else {
        vec![(next_start, next_end)]
    };

    let mut slices: Vec<(i64, i64)> = Vec::new();
    for (seg_lo, seg_hi) in segments {
        carve_away_sessions_in_range(conn, seg_lo, seg_hi)?;
        slices.extend(split_across_local_midnights(seg_lo, seg_hi));
    }
    if slices.is_empty() {
        return Err(AppError::msg("修改手动补录失败：未产生有效时段"));
    }

    let (first_lo, first_hi) = slices[0];
    let changed = conn.execute(
        "UPDATE sr_sessions
         SET start_ms = ?1, end_ms = ?2, stage = ?3, project_id = ?4, manual_note = ?5, manual_tag = ?6
         WHERE id = ?7 AND source = 'manual'",
        params![
            first_lo,
            first_hi,
            next_stage,
            next_proj.as_deref(),
            next_note.as_deref(),
            next_tag.as_deref(),
            input.session_id
        ],
    )?;
    for &(day_lo, day_hi) in &slices[1..] {
        conn.execute(
            "INSERT INTO sr_sessions (
               start_ms, end_ms, app_id, title_id, stage, project_id, rule_id,
               source, manual_note, manual_tag, keystrokes, brief_glance
             ) VALUES (?1, ?2, NULL, NULL, ?3, ?4, NULL, 'manual', ?5, ?6, 0, 0)",
            params![
                day_lo,
                day_hi,
                next_stage,
                next_proj.as_deref(),
                next_note.as_deref(),
                next_tag.as_deref()
            ],
        )?;
    }
    sp.commit()?;
    Ok(changed > 0)
}

/// 删除一条或多条手动补充记录（严格限制仅删 `source = 'manual'`，绝不伤及自动记录）。
pub fn delete_manual_sessions(conn: &Connection, session_ids: &[i64]) -> AppResult<usize> {
    let mut deleted = 0usize;
    for &id in session_ids {
        deleted += conn.execute(
            "DELETE FROM sr_sessions WHERE id = ?1 AND source = 'manual'",
            [id],
        )?;
    }
    Ok(deleted)
}

/// 检测指定日期所有真实空白与未说明离开区间（供手动补录芯片与自然语言解析对齐）。
/// 规则：仅扫描 `[day_start, min(day_end, now)]`，合入无记录空窗与 `source = 'away'` 段，过滤短于 `min_gap_mins` 的缝隙。
pub fn detect_day_gaps(
    conn: &Connection,
    day_key: &str,
    min_gap_mins: u32,
) -> AppResult<Vec<DayGapItem>> {
    let (day_start, day_end) = local_day_bounds(day_key)?;
    let upper = day_end.min(now_ms());
    if upper <= day_start {
        return Ok(Vec::new());
    }
    let min_gap_ms = i64::from(min_gap_mins.clamp(1, 240)) * 60_000;

    // 所有已占用（非未说明离开）的时间段：包含 auto 活跃段 + 已手动补充的 manual 段
    let mut stmt = conn.prepare(
        "SELECT start_ms, end_ms, source FROM sr_sessions
         WHERE end_ms > ?1 AND start_ms < ?2
         ORDER BY start_ms ASC",
    )?;
    let mut occupied: Vec<(i64, i64)> = Vec::new();
    let mut away_spans: Vec<(i64, i64)> = Vec::new();
    let rows = stmt.query_map(params![day_start, upper], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, i64>(1)?,
            r.get::<_, String>(2)?,
        ))
    })?;
    for row in rows {
        let (s0, s1, src) = row?;
        let lo = s0.max(day_start);
        let hi = s1.min(upper);
        if hi <= lo {
            continue;
        }
        if src == "away" {
            away_spans.push((lo, hi));
        } else {
            occupied.push((lo, hi));
        }
    }

    // 合并重叠的已占用段
    let mut merged_occ: Vec<(i64, i64)> = Vec::new();
    for (lo, hi) in occupied {
        if let Some(last) = merged_occ.last_mut() {
            if lo <= last.1 + 30_000 {
                last.1 = last.1.max(hi);
                continue;
            }
        }
        merged_occ.push((lo, hi));
    }

    // 取补集得到全部空白/离开区间（若全天尚无任何活跃记录，从当天 00:00 到 upper 作为单段空白）
    let mut raw_gaps: Vec<(i64, i64)> = Vec::new();
    let mut cursor = day_start;
    for (lo, hi) in merged_occ {
        if lo > cursor {
            raw_gaps.push((cursor, lo));
        }
        cursor = cursor.max(hi);
    }
    if cursor < upper {
        raw_gaps.push((cursor, upper));
    }

    let mut out = Vec::new();
    for (g0, g1) in raw_gaps {
        let dur = g1 - g0;
        if dur < min_gap_ms {
            continue;
        }
        let away_ms: i64 = away_spans
            .iter()
            .map(|(a0, a1)| (a1.min(&g1) - a0.max(&g0)).max(0))
            .sum();
        let kind = if away_ms == 0 {
            "blank"
        } else if away_ms * 10 >= dur * 8 {
            "away"
        } else {
            "mixed"
        };
        out.push(DayGapItem {
            start_ms: g0,
            end_ms: g1,
            duration_ms: dur,
            kind: kind.into(),
        });
    }
    Ok(out)
}

/// 写入或合并伴随轨片段（后台音乐 / 语音通话，绝不计入前台时长）。
/// 生产伴随音轨合并查询 SQL（与阶段 3 `EXPLAIN QUERY PLAN` 回归测试共享同一语句常量，Item 4）。
pub(crate) const COMPANION_MERGE_SQL: &str =
    "SELECT id, start_ms, end_ms FROM sr_companion_spans
     WHERE kind = ?1 AND label = ?2 AND end_ms >= ?3 AND end_ms <= ?4
     ORDER BY end_ms DESC LIMIT 1";

pub fn record_companion_slice_with_min_end(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
    kind: &str,
    label: &str,
    app_id: Option<i64>,
    min_merge_end_ms: i64,
) -> AppResult<()> {
    let slices = split_across_local_midnights(start_ms, end_ms);
    if slices.is_empty() {
        return Ok(());
    }
    let kind = match kind {
        "call" => "call",
        "alongside" => "alongside",
        _ => "music",
    };
    let clean_label: String = label.trim().chars().take(128).collect();
    if clean_label.is_empty() {
        return Ok(());
    }

    for (seg_start, seg_end) in slices {
        let lower_bound = (seg_start - COMPANION_MERGE_GAP_MS).max(min_merge_end_ms);
        let existing: Option<(i64, i64, i64)> = if seg_start >= min_merge_end_ms {
            conn.query_row(
                COMPANION_MERGE_SQL,
                params![kind, clean_label, lower_bound, seg_start + 500],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?
        } else {
            None
        };

        if let Some((id, old_start, old_end)) = existing {
            if same_local_day(old_start, seg_start) {
                conn.execute(
                    "UPDATE sr_companion_spans SET end_ms = ?1 WHERE id = ?2",
                    params![old_end.max(seg_end), id],
                )?;
                continue;
            }
        }

        conn.execute(
            "INSERT INTO sr_companion_spans (start_ms, end_ms, kind, label, app_id)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![seg_start, seg_end, kind, clean_label, app_id],
        )?;
    }

    Ok(())
}

fn same_local_day(a_ms: i64, b_ms: i64) -> bool {
    match (
        Local.timestamp_millis_opt(a_ms).earliest(),
        Local.timestamp_millis_opt(b_ms).earliest(),
    ) {
        (Some(a), Some(b)) => a.date_naive() == b.date_naive(),
        _ => false,
    }
}

// ───────────────────────── 项目与规则管理 ─────────────────────────

pub fn list_projects(conn: &Connection) -> AppResult<Vec<SrProject>> {
    let mut stmt = conn.prepare_cached(
        "SELECT id, group_name, name, color, repo_patterns, sort_order, archived, created_at
         FROM sr_projects WHERE archived = 0 ORDER BY sort_order ASC, created_at ASC",
    )?;
    let rows = stmt.query_map([], |r| {
        let raw_patterns: String = r.get(4)?;
        let patterns: Vec<String> = serde_json::from_str(&raw_patterns).unwrap_or_default();
        Ok(SrProject {
            id: r.get(0)?,
            group_name: r.get(1)?,
            name: r.get(2)?,
            color: r.get(3)?,
            repo_patterns: patterns,
            sort_order: r.get(5)?,
            archived: r.get::<_, i64>(6)? != 0,
            created_at: r.get(7)?,
        })
    })?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub fn upsert_project(conn: &Connection, input: &UpsertProjectInput) -> AppResult<SrProject> {
    let id = input
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("proj-{}", uuid::Uuid::new_v4().simple()));
    let name = input.name.trim();
    if name.is_empty() {
        return Err(AppError::msg("项目名称不能为空"));
    }
    let group_name = if input.group_name.trim().is_empty() {
        "工作"
    } else {
        input.group_name.trim()
    };
    let color = if input.color.trim().starts_with('#') && input.color.trim().len() == 7 {
        input.color.trim().to_string()
    } else {
        "#5856d6".to_string()
    };
    let patterns_json = serde_json::to_string(&input.repo_patterns).unwrap_or_else(|_| "[]".into());
    let now = now_ms();

    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO sr_projects (id, group_name, name, color, repo_patterns, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(id) DO UPDATE SET
           group_name = excluded.group_name,
           name = excluded.name,
           color = excluded.color,
           repo_patterns = excluded.repo_patterns",
        params![id, group_name, name, color, patterns_json, now],
    )?;

    let project = list_projects(&tx)?
        .into_iter()
        .find(|p| p.id == id)
        .ok_or_else(|| AppError::msg("读取项目失败"))?;
    tx.commit()?;
    Ok(project)
}

pub fn delete_project(conn: &Connection, id: &str) -> AppResult<bool> {
    let n = conn.execute("DELETE FROM sr_projects WHERE id = ?1", [id])?;
    Ok(n > 0)
}

pub fn list_rules(conn: &Connection) -> AppResult<Vec<SrRule>> {
    let mut stmt = conn.prepare_cached(
        "SELECT id, match_kind, pattern, app_id, target_stage, target_project_id,
                priority, hits_total, hits_week, enabled, origin, created_at
         FROM sr_rules
         ORDER BY priority ASC, id DESC",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok(SrRule {
            id: r.get(0)?,
            match_kind: r.get(1)?,
            pattern: r.get(2)?,
            app_id: r.get(3)?,
            target_stage: r.get(4)?,
            target_project_id: r.get(5)?,
            priority: r.get(6)?,
            hits_total: r.get(7)?,
            hits_week: r.get(8)?,
            enabled: r.get::<_, i64>(9)? != 0,
            origin: r.get(10)?,
            created_at: r.get(11)?,
        })
    })?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub fn create_rule(conn: &Connection, input: &UpsertRuleInput) -> AppResult<SrRule> {
    let match_kind = match input.match_kind.trim().to_ascii_lowercase().as_str() {
        "app" => "app",
        "domain" => "domain",
        "title" => "title",
        "path" => "path",
        _ => "keyword",
    };
    let pattern = input.pattern.trim();
    if pattern.is_empty() {
        return Err(AppError::msg("匹配模式不能为空"));
    }
    let stage = input.target_stage.as_deref().map(normalize_stage);
    let priority = input.priority.unwrap_or(50).clamp(1, 999);
    let origin = input.origin.as_deref().unwrap_or("user");
    let now = now_ms();

    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO sr_rules (
           match_kind, pattern, app_id, target_stage, target_project_id, priority, origin, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            match_kind,
            pattern,
            input.app_id,
            stage,
            input.target_project_id,
            priority,
            origin,
            now
        ],
    )?;
    let id = tx.last_insert_rowid();
    let rule = list_rules(&tx)?
        .into_iter()
        .find(|r| r.id == id)
        .ok_or_else(|| AppError::msg("创建规则后读取失败"))?;
    tx.commit()?;
    Ok(rule)
}

pub fn toggle_rule(conn: &Connection, id: i64, enabled: bool) -> AppResult<bool> {
    let n = conn.execute(
        "UPDATE sr_rules SET enabled = ?1 WHERE id = ?2",
        params![if enabled { 1 } else { 0 }, id],
    )?;
    Ok(n > 0)
}

pub fn delete_rule(conn: &Connection, id: i64) -> AppResult<bool> {
    let n = conn.execute("DELETE FROM sr_rules WHERE id = ?1", [id])?;
    Ok(n > 0)
}

/// 用当前生效的规则、应用默认分期与项目关键词重算最近 `days` 天（默认 7 天）的所有自动前台会话，
/// 并同步刷新每条规则的 `hits_week` 统计，消除规则创建后当日/本周视图不刷新的滞后感。
pub fn reclassify_recent_sessions(conn: &Connection, days: i64) -> AppResult<usize> {
    let span_days = days.clamp(1, 30);
    let cutoff_ms = now_ms().saturating_sub(span_days * 86_400_000);
    let rules = list_rules(conn)?;
    let projects = list_projects(conn)?;

    let candidates: Vec<(
        i64,
        i64,
        String,
        String,
        String,
        String,
        Option<String>,
        Option<i64>,
    )> = {
        let mut stmt = conn.prepare(
            "SELECT s.id, a.id, a.exe_key, a.default_stage,
                    COALESCE(t.raw_title, t.subwindow_name, ''),
                    s.stage, s.project_id, s.rule_id
             FROM sr_sessions s
             JOIN sr_apps a ON a.id = s.app_id
             LEFT JOIN sr_title_dict t ON t.id = s.title_id
             WHERE s.source = 'auto'
               AND s.stage <> 'away'
               AND s.manual_override = 0
               AND s.end_ms >= ?1",
        )?;
        let rows = stmt.query_map([cutoff_ms], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get(6)?,
                r.get(7)?,
            ))
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };

    let mut updates: Vec<(i64, String, Option<String>, Option<i64>)> = Vec::new();
    let mut week_hits: HashMap<i64, i64> = HashMap::new();

    for (sid, app_id, exe_key, default_stage, raw_title, old_stage, old_proj, old_rule) in candidates
    {
        let parsed = crate::screen_record::rules::parse_window_title(&exe_key, &raw_title);
        let outcome = crate::screen_record::rules::classify(
            &exe_key,
            Some(app_id),
            &default_stage,
            &raw_title,
            &parsed,
            &rules,
            &projects,
        );
        for rid in &outcome.matched_rule_ids {
            *week_hits.entry(*rid).or_insert(0) += 1;
        }
        if outcome.stage != old_stage
            || outcome.project_id != old_proj
            || outcome.rule_id != old_rule
        {
            updates.push((sid, outcome.stage, outcome.project_id, outcome.rule_id));
        }
    }

    let updated_count = updates.len();
    let tx = conn.unchecked_transaction()?;
    for (sid, stage, proj_id, rule_id) in updates {
        tx.execute(
            "UPDATE sr_sessions SET stage = ?1, project_id = ?2, rule_id = ?3 WHERE id = ?4",
            params![stage, proj_id, rule_id, sid],
        )?;
    }
    tx.execute("UPDATE sr_rules SET hits_week = 0", [])?;
    for (rid, count) in week_hits {
        tx.execute(
            "UPDATE sr_rules SET hits_week = ?1, hits_total = MAX(hits_total, ?1) WHERE id = ?2",
            params![count, rid],
        )?;
    }
    tx.commit()?;
    Ok(updated_count)
}

pub fn upsert_calendar_event(
    conn: &Connection,
    input: &UpsertCalendarEventInput,
) -> AppResult<SrCalendarEvent> {
    let title = input.title.trim();
    if title.is_empty() {
        return Err(AppError::msg("日程标题不能为空"));
    }
    if input.end_ms <= input.start_ms {
        return Err(AppError::msg("结束时间必须晚于开始时间"));
    }
    if input.end_ms - input.start_ms > MAX_SINGLE_WRITE_SPAN_MS {
        return Err(AppError::msg("单次手动补录时长不能超过 26 小时"));
    }
    let id = input
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.starts_with("note:"))
        .map(str::to_string)
        .unwrap_or_else(|| format!("plan-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]));
    let cal_name = input
        .calendar_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("我的计划")
        .to_string();
    let color = input
        .color
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| Some("#2f6fe4".into()));
    let now = now_ms();

    conn.execute(
        "INSERT INTO sr_calendar_events (id, calendar_name, title, start_ms, end_ms, color, synced_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(id) DO UPDATE SET
           calendar_name = excluded.calendar_name,
           title = excluded.title,
           start_ms = excluded.start_ms,
           end_ms = excluded.end_ms,
           color = excluded.color,
           synced_at = excluded.synced_at",
        params![id, cal_name, title, input.start_ms, input.end_ms, color, now],
    )?;

    Ok(SrCalendarEvent {
        id,
        calendar_name: cal_name,
        title: title.to_string(),
        start_ms: input.start_ms,
        end_ms: input.end_ms,
        color,
        source: "manual".into(),
        note_id: None,
    })
}

pub fn delete_calendar_event(conn: &Connection, id: &str) -> AppResult<bool> {
    if id.starts_with("note:") {
        return Err(AppError::msg("便签自动同步的日程请在对应便签中修改或勾选完成"));
    }
    let n = conn.execute("DELETE FROM sr_calendar_events WHERE id = ?1", [id])?;
    Ok(n > 0)
}

pub fn increment_rule_hit(conn: &Connection, id: i64) -> AppResult<()> {
    conn.execute(
        "UPDATE sr_rules SET hits_total = hits_total + 1, hits_week = hits_week + 1 WHERE id = ?1",
        [id],
    )?;
    Ok(())
}

pub fn update_app_config(conn: &Connection, input: &UpdateAppConfigInput) -> AppResult<SrApp> {
    if let Some(stage) = &input.default_stage {
        conn.execute(
            "UPDATE sr_apps SET default_stage = ?1, updated_at = ?2 WHERE id = ?3",
            params![normalize_stage(stage), now_ms(), input.app_id],
        )?;
    }
    if let Some(mode) = &input.privacy_mode {
        let clean = match mode.as_str() {
            "track_only" => "track_only",
            "ignore" => "ignore",
            _ => "capture",
        };
        conn.execute(
            "UPDATE sr_apps SET privacy_mode = ?1, updated_at = ?2 WHERE id = ?3",
            params![clean, now_ms(), input.app_id],
        )?;
    }
    if let Some(custom_enabled) = input.custom_enabled {
        conn.execute(
            "UPDATE sr_apps SET custom_enabled = ?1, updated_at = ?2 WHERE id = ?3",
            params![if custom_enabled { 1 } else { 0 }, now_ms(), input.app_id],
        )?;
    }
    if let Some(interval_opt) = input.custom_interval_s {
        let clamped = interval_opt.map(|v| v.clamp(2, 600));
        conn.execute(
            "UPDATE sr_apps SET custom_interval_s = ?1, updated_at = ?2 WHERE id = ?3",
            params![clamped, now_ms(), input.app_id],
        )?;
    }
    if let Some(target_kb_opt) = input.custom_target_kb {
        let clamped = target_kb_opt.map(|v| v.clamp(0, 2048));
        conn.execute(
            "UPDATE sr_apps SET custom_target_kb = ?1, updated_at = ?2 WHERE id = ?3",
            params![clamped, now_ms(), input.app_id],
        )?;
    }
    conn.query_row(
        "SELECT id, exe_key, display_name, exe_path, icon_rel_path, dominant_color,
                default_stage, privacy_mode, custom_enabled, custom_interval_s,
                custom_target_kb, updated_at
         FROM sr_apps WHERE id = ?1",
        [input.app_id],
        row_to_app,
    )
    .map_err(Into::into)
}

pub fn reclassify_session(
    conn: &Connection,
    session_id: i64,
    stage: Option<&str>,
    project_id: Option<Option<&str>>,
) -> AppResult<bool> {
    let mut updated = 0usize;
    if let Some(s) = stage {
        updated += conn.execute(
            "UPDATE sr_sessions SET stage = ?1, manual_override = 1, rule_id = NULL WHERE id = ?2",
            params![normalize_stage(s), session_id],
        )?;
    }
    if let Some(proj) = project_id {
        updated += conn.execute(
            "UPDATE sr_sessions SET project_id = ?1, manual_override = 1 WHERE id = ?2",
            params![proj, session_id],
        )?;
    }
    Ok(updated > 0)
}

// ───────────────────────── 日 / 周 / 月 / 侧栏 / 应用墙查询 ─────────────────────────

pub(crate) fn load_sessions_in_range(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
) -> AppResult<Vec<SrSessionItem>> {
    load_sessions_in_range_inner(conn, start_ms, end_ms, false)
}

fn load_sessions_in_range_inner(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
    capture_only: bool,
) -> AppResult<Vec<SrSessionItem>> {
    let cap_clause = if capture_only {
        "AND (s.app_id IS NULL OR COALESCE(a.privacy_mode, 'ignore') = 'capture')"
    } else {
        ""
    };
    let sql = format!(
        "SELECT s.id, s.start_ms, s.end_ms, s.app_id,
                COALESCE(a.exe_key, ''), COALESCE(a.display_name, ''), a.icon_rel_path, a.dominant_color,
                s.title_id, COALESCE(t.raw_title, ''), COALESCE(t.subwindow_name, ''),
                t.domain, t.file_path, t.git_repo,
                s.stage, s.project_id, p.name, p.color,
                s.rule_id, s.source, s.manual_note, s.keystrokes, s.brief_glance, s.manual_tag
         FROM sr_sessions s
         LEFT JOIN sr_apps a ON a.id = s.app_id
         LEFT JOIN sr_title_dict t ON t.id = s.title_id
         LEFT JOIN sr_projects p ON p.id = s.project_id
         WHERE s.end_ms > ?1 AND s.start_ms < ?2
           {cap_clause}
         ORDER BY s.start_ms ASC"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![start_ms, end_ms], |r| {
        let raw_start: i64 = r.get(1)?;
        let raw_end: i64 = r.get(2)?;
        let clamped_start = raw_start.max(start_ms);
        let clamped_end = raw_end.min(end_ms);
        let dur = (clamped_end - clamped_start).max(0);
        let source: String = r.get(19)?;
        let manual_note: Option<String> = r.get(20)?;
        let manual_tag: Option<String> = r.get(23).unwrap_or(None);
        let app_name: String = r.get(5)?;
        let display_app = if !app_name.is_empty() {
            app_name
        } else if source == "manual" {
            manual_note.clone().unwrap_or_else(|| "离线活动".into())
        } else {
            "离开电脑".into()
        };

        Ok(SrSessionItem {
            id: r.get(0)?,
            start_ms: clamped_start,
            end_ms: clamped_end,
            duration_ms: dur,
            app_id: r.get(3)?,
            exe_key: r.get(4)?,
            app_name: display_app,
            app_icon: r.get(6)?,
            app_color: r.get(7)?,
            title_id: r.get(8)?,
            raw_title: r.get(9)?,
            subwindow_name: r.get(10)?,
            domain: r.get(11)?,
            file_path: r.get(12)?,
            git_repo: r.get(13)?,
            stage: r.get(14)?,
            project_id: r.get(15)?,
            project_name: r.get(16)?,
            project_color: r.get(17)?,
            rule_id: r.get(18)?,
            source,
            manual_note,
            manual_tag,
            keystrokes: r.get(21)?,
            brief_glance: r.get::<_, i64>(22)? != 0,
        })
    })?;
    let mut out = Vec::new();
    for r in rows {
        let item = r?;
        if item.duration_ms > 0 {
            out.push(item);
        }
    }
    Ok(out)
}

fn add_to_totals(totals: &mut StageTotals, stage: &str, dur_ms: i64) {
    if dur_ms <= 0 {
        return;
    }
    match stage {
        "flow" => {
            totals.flow_ms += dur_ms;
            totals.active_ms += dur_ms;
        }
        "create" => {
            totals.create_ms += dur_ms;
            totals.active_ms += dur_ms;
        }
        "browse" => {
            totals.browse_ms += dur_ms;
            totals.active_ms += dur_ms;
        }
        "distract" => {
            totals.distract_ms += dur_ms;
            totals.active_ms += dur_ms;
        }
        "away" => {
            totals.away_ms += dur_ms;
        }
        _ => {
            totals.browse_ms += dur_ms;
            totals.active_ms += dur_ms;
        }
    }
}

fn stage_priority_idx(stage: &str) -> usize {
    match stage {
        "flow" => 0,
        "create" => 1,
        "browse" => 2,
        "distract" => 3,
        "away" => 4,
        _ => 2,
    }
}

fn idx_to_stage_str(idx: usize) -> &'static str {
    match idx {
        0 => "flow",
        1 => "create",
        2 => "browse",
        3 => "distract",
        _ => "away",
    }
}

/// 对可能重叠的区间做 O(N log N) 扫描线并集消解（P1-07 / D4）：
/// 活跃阶段优先于 `away`；重叠活跃阶段按确定优先级 `flow > create > browse > distract` 归属，
/// 保证 `active_ms == flow + create + browse + distract == union(非 away)`，绝不重复累计。
pub(crate) fn resolve_stage_union_segments<'a, I>(intervals: I) -> Vec<(i64, i64, &'static str)>
where
    I: IntoIterator<Item = (i64, i64, &'a str)>,
{
    let mut events: Vec<(i64, i32, usize)> = Vec::new();
    for (s, e, stage) in intervals {
        if e <= s {
            continue;
        }
        let idx = stage_priority_idx(stage);
        events.push((s, 1, idx));
        events.push((e, -1, idx));
    }
    if events.is_empty() {
        return Vec::new();
    }
    events.sort_unstable_by_key(|&(ts, delta, idx)| (ts, delta, idx));

    let mut counts = [0i32; 5];
    let mut out: Vec<(i64, i64, &'static str)> = Vec::new();
    let mut prev_ts: Option<i64> = None;
    let mut i = 0;

    while i < events.len() {
        let ts = events[i].0;
        if let Some(p) = prev_ts {
            if ts > p {
                if let Some(win_idx) = (0..5).find(|&k| counts[k] > 0) {
                    let st = idx_to_stage_str(win_idx);
                    if let Some(last) = out.last_mut() {
                        if last.1 == p && last.2 == st {
                            last.1 = ts;
                        } else {
                            out.push((p, ts, st));
                        }
                    } else {
                        out.push((p, ts, st));
                    }
                }
            }
        }
        while i < events.len() && events[i].0 == ts {
            counts[events[i].2] += events[i].1;
            i += 1;
        }
        prev_ts = Some(ts);
    }
    out
}

pub(crate) fn compute_stage_totals_union<'a, I>(intervals: I) -> StageTotals
where
    I: IntoIterator<Item = (i64, i64, &'a str)>,
{
    let mut totals = StageTotals::default();
    for (s, e, st) in resolve_stage_union_segments(intervals) {
        add_to_totals(&mut totals, st, (e - s).max(0));
    }
    totals
}

fn dominant_stage_from_map(stage_ms: &HashMap<String, i64>, fallback: &str) -> String {
    stage_ms
        .iter()
        .max_by(|(st_a, ms_a), (st_b, ms_b)| {
            ms_a.cmp(ms_b)
                .then_with(|| stage_priority_idx(st_b).cmp(&stage_priority_idx(st_a)))
        })
        .map(|(st, _)| st.clone())
        .unwrap_or_else(|| fallback.to_string())
}

fn calc_focus_pct(totals: &StageTotals) -> f64 {
    if totals.active_ms <= 0 {
        return 0.0;
    }
    let focused = totals.flow_ms + totals.create_ms;
    ((focused as f64 / totals.active_ms as f64) * 100.0).clamp(0.0, 100.0)
}

fn stage_totals_in_range(conn: &Connection, start_ms: i64, end_ms: i64) -> AppResult<StageTotals> {
    let mut stmt = conn.prepare_cached(
        "SELECT stage, start_ms, end_ms FROM sr_sessions
         WHERE end_ms > ?1 AND start_ms < ?2",
    )?;
    let rows = stmt.query_map(params![start_ms, end_ms], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?))
    })?;
    let mut raw: Vec<(i64, i64, String)> = Vec::new();
    for r in rows {
        let (stage, s, e) = r?;
        let lo = s.max(start_ms);
        let hi = e.min(end_ms);
        if hi > lo {
            raw.push((lo, hi, stage));
        }
    }
    Ok(compute_stage_totals_union(
        raw.iter().map(|(s, e, st)| (*s, *e, st.as_str())),
    ))
}

pub fn query_day_overview(conn: &Connection, day_key: &str) -> AppResult<DayOverview> {
    query_day_overview_inner(conn, day_key, false)
}

/// 仅供 MCP 与 AI 外部/模型上下文使用：排除已设为 `ignore` 或 `track_only` 的应用（B2 / B3）。
pub fn query_day_overview_capture_only(conn: &Connection, day_key: &str) -> AppResult<DayOverview> {
    query_day_overview_inner(conn, day_key, true)
}

fn query_day_overview_inner(
    conn: &Connection,
    day_key: &str,
    capture_only: bool,
) -> AppResult<DayOverview> {
    let (day_start_ms, day_end_ms) = local_day_bounds(day_key)?;
    let sessions = load_sessions_in_range_inner(conn, day_start_ms, day_end_ms, capture_only)?;

    let mut totals = StageTotals::default();
    let mut total_keystrokes = 0i64;
    let mut switch_count = 0i64;
    let mut brief_glance_count = 0i64;
    let mut deep_streak_ms = 0i64;
    let mut cur_streak_ms = 0i64;
    let mut prev_app_id: Option<i64> = None;
    let mut prev_focus_app: Option<String> = None;

    let mut hourly: Vec<HourStageBucket> = (0..24)
        .map(|h| HourStageBucket {
            hour: h,
            flow_ms: 0,
            create_ms: 0,
            browse_ms: 0,
            distract_ms: 0,
            away_ms: 0,
            switches: 0,
        })
        .collect();

    // 应用与项目汇总
    let mut app_map: HashMap<i64, TopAppEntry> = HashMap::new();
    let mut app_stage_ms: HashMap<i64, HashMap<String, i64>> = HashMap::new();
    let mut proj_map: HashMap<String, ProjectShare> = HashMap::new();
    let mut drift_map: HashMap<(String, String), (i64, i64)> = HashMap::new();

    // 帧计数按应用分布
    let mut app_frames: HashMap<i64, i64> = HashMap::new();
    let mut frame_count = 0i64;
    let mut frame_bytes = 0i64;
    {
        let sql = if capture_only {
            "SELECT f.app_id, COUNT(*), COALESCE(SUM(f.bytes), 0)
             FROM sr_frames f
             JOIN sr_apps a ON a.id = f.app_id
             WHERE f.ts_ms >= ?1 AND f.ts_ms < ?2
               AND a.privacy_mode = 'capture'
             GROUP BY f.app_id"
        } else {
            "SELECT app_id, COUNT(*), COALESCE(SUM(bytes), 0)
             FROM sr_frames
             WHERE ts_ms >= ?1 AND ts_ms < ?2
             GROUP BY app_id"
        };
        let mut stmt = conn.prepare(sql)?;
        let rows = stmt.query_map(params![day_start_ms, day_end_ms], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?))
        })?;
        for r in rows {
            let (aid, cnt, bytes) = r?;
            app_frames.insert(aid, cnt);
            frame_count += cnt;
            frame_bytes += bytes;
        }
    }

    // 总时长与小时桶按并集区间计算，避免重叠会话重复累计（P1-07 / D4）
    let union_segs = resolve_stage_union_segments(
        sessions.iter().map(|s| (s.start_ms, s.end_ms, s.stage.as_str())),
    );
    for (u_lo, u_hi, u_stage) in union_segs {
        add_to_totals(&mut totals, u_stage, (u_hi - u_lo).max(0));
        distribute_session_to_hours(u_lo, u_hi, u_stage, &mut hourly);
    }

    for s in &sessions {
        total_keystrokes += s.keystrokes;
        if s.brief_glance {
            brief_glance_count += 1;
        }

        // 深度心流连续段（允许短暂切屏不中断，遇到分心或离开清零）
        if matches!(s.stage.as_str(), "flow" | "create") {
            cur_streak_ms += s.duration_ms;
            if cur_streak_ms > deep_streak_ms {
                deep_streak_ms = cur_streak_ms;
            }
            if !s.app_name.is_empty() {
                prev_focus_app = Some(s.app_name.clone());
            }
        } else if s.stage == "distract" {
            cur_streak_ms = 0;
            if let Some(from) = &prev_focus_app {
                let entry = drift_map
                    .entry((from.clone(), s.app_name.clone()))
                    .or_insert((0, 0));
                entry.0 += 1;
                entry.1 += s.duration_ms;
            }
        } else if s.stage == "away" && s.duration_ms >= 180_000 {
            cur_streak_ms = 0;
        }

        // 切屏统计
        if s.stage != "away" {
            if let Some(aid) = s.app_id {
                if let Some(prev) = prev_app_id {
                    if prev != aid {
                        switch_count += 1;
                        if let Some(dt) = Local.timestamp_millis_opt(s.start_ms).earliest() {
                            let h = dt.hour() as usize;
                            if h < 24 {
                                hourly[h].switches += 1;
                            }
                        }
                    }
                }
                prev_app_id = Some(aid);
            }
        }

        if let Some(aid) = s.app_id {
            if s.stage != "away" {
                let entry = app_map.entry(aid).or_insert_with(|| TopAppEntry {
                    app_id: aid,
                    exe_key: s.exe_key.clone(),
                    display_name: s.app_name.clone(),
                    icon_rel_path: s.app_icon.clone(),
                    dominant_color: s.app_color.clone(),
                    stage: s.stage.clone(),
                    duration_ms: 0,
                    share_pct: 0.0,
                    keystrokes: 0,
                    frame_count: *app_frames.get(&aid).unwrap_or(&0),
                });
                entry.duration_ms += s.duration_ms;
                entry.keystrokes += s.keystrokes;
                *app_stage_ms
                    .entry(aid)
                    .or_default()
                    .entry(s.stage.clone())
                    .or_insert(0) += s.duration_ms;
            }
        }

        if let Some(pid) = &s.project_id {
            if s.stage != "away" {
                let entry = proj_map.entry(pid.clone()).or_insert_with(|| ProjectShare {
                    project_id: pid.clone(),
                    name: s.project_name.clone().unwrap_or_else(|| pid.clone()),
                    group_name: String::new(),
                    color: s.project_color.clone().unwrap_or_else(|| "#5856d6".into()),
                    duration_ms: 0,
                    share_pct: 0.0,
                });
                entry.duration_ms += s.duration_ms;
            }
        }
    }

    let denom = totals.active_ms.max(1) as f64;
    let mut top_apps: Vec<TopAppEntry> = app_map
        .into_values()
        .map(|mut a| {
            if let Some(sm) = app_stage_ms.get(&a.app_id) {
                a.stage = dominant_stage_from_map(sm, &a.stage);
            }
            a.share_pct = ((a.duration_ms as f64 / denom) * 100.0).clamp(0.0, 100.0);
            a
        })
        .collect();
    top_apps.sort_by(|a, b| b.duration_ms.cmp(&a.duration_ms));

    let mut projects: Vec<ProjectShare> = proj_map
        .into_values()
        .map(|mut p| {
            p.share_pct = ((p.duration_ms as f64 / denom) * 100.0).clamp(0.0, 100.0);
            p
        })
        .collect();
    projects.sort_by(|a, b| b.duration_ms.cmp(&a.duration_ms));

    let mut drift_triggers: Vec<DriftTriggerPair> = drift_map
        .into_iter()
        .map(|((from_app, to_app), (count, total_distract_ms))| DriftTriggerPair {
            from_app,
            to_app,
            count,
            total_distract_ms,
        })
        .collect();
    drift_triggers.sort_by(|a, b| b.total_distract_ms.cmp(&a.total_distract_ms));
    drift_triggers.truncate(8);

    let peak_hour = hourly
        .iter()
        .filter(|h| (h.flow_ms + h.create_ms + h.browse_ms + h.distract_ms) > 0)
        .max_by_key(|h| h.flow_ms + h.create_ms)
        .map(|h| h.hour);

    let active_hours = (totals.active_ms as f64 / 3_600_000.0).max(0.25);
    let switches_per_hour = if totals.active_ms > 0 {
        (switch_count as f64 / active_hours).min(999.0)
    } else {
        0.0
    };

    // 昨日对照基准
    let prev_date = parse_day_key(day_key)? - Duration::days(1);
    let prev_key = prev_date.format("%Y-%m-%d").to_string();
    let (prev_s, prev_e) = local_day_bounds(&prev_key)?;
    let prev_totals = stage_totals_in_range(conn, prev_s, prev_e)?;

    // 伴随轨
    let companions = load_companions_in_range(conn, day_start_ms, day_end_ms)?;
    // 日历事件
    let calendar_events = load_calendar_in_range(conn, day_start_ms, day_end_ms)?;

    Ok(DayOverview {
        day_key: day_key.to_string(),
        day_start_ms,
        day_end_ms,
        focus_pct: calc_focus_pct(&totals),
        totals,
        deep_streak_ms,
        total_keystrokes,
        switch_count,
        switches_per_hour,
        brief_glance_count,
        peak_hour,
        frame_count,
        frame_bytes,
        prev_day_active_ms: prev_totals.active_ms,
        prev_day_focus_pct: calc_focus_pct(&prev_totals),
        hourly,
        top_apps,
        projects,
        drift_triggers,
        sessions,
        companions,
        calendar_events,
    })
}

fn distribute_session_to_hours(
    start_ms: i64,
    end_ms: i64,
    stage: &str,
    hourly: &mut [HourStageBucket],
) {
    let mut cur = start_ms;
    while cur < end_ms {
        let Some(dt) = Local.timestamp_millis_opt(cur).earliest() else {
            break;
        };
        let hour = dt.hour() as usize;
        let next_hour_ms = cur - (dt.minute() as i64 * 60_000 + dt.second() as i64 * 1000 + dt.timestamp_subsec_millis() as i64) + 3_600_000;
        let seg_end = end_ms.min(next_hour_ms.max(cur + 1));
        let dur = (seg_end - cur).max(0);
        if hour < hourly.len() {
            match stage {
                "flow" => hourly[hour].flow_ms += dur,
                "create" => hourly[hour].create_ms += dur,
                "distract" => hourly[hour].distract_ms += dur,
                "away" => hourly[hour].away_ms += dur,
                _ => hourly[hour].browse_ms += dur,
            }
        }
        cur = seg_end;
    }
}

fn load_companions_in_range(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
) -> AppResult<Vec<SrCompanionSpan>> {
    let mut stmt = conn.prepare(
        "SELECT c.id, c.start_ms, c.end_ms, c.kind, c.label, c.app_id, a.display_name, a.icon_rel_path
         FROM sr_companion_spans c
         LEFT JOIN sr_apps a ON a.id = c.app_id
         WHERE c.end_ms > ?1 AND c.start_ms < ?2
         ORDER BY c.start_ms ASC",
    )?;
    let rows = stmt.query_map(params![start_ms, end_ms], |r| {
        Ok(SrCompanionSpan {
            id: r.get(0)?,
            start_ms: r.get::<_, i64>(1)?.max(start_ms),
            end_ms: r.get::<_, i64>(2)?.min(end_ms),
            kind: r.get(3)?,
            label: r.get(4)?,
            app_id: r.get(5)?,
            app_name: r.get(6)?,
            app_icon: r.get(7)?,
        })
    })?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

fn note_color_hex(color: &str) -> String {
    match color.trim().to_ascii_lowercase().as_str() {
        "coral" => "#e86850".into(),
        "green" => "#27995c".into(),
        "blue" => "#2f6fe4".into(),
        "purple" => "#7c5ce6".into(),
        c if c.starts_with('#') && c.len() == 7 => c.to_string(),
        _ => "#e09f1f".into(),
    }
}

/// 加载指定时间范围的计划日程：
/// 1) 优先实时映射 ClipFlow 活跃便签的定时/番茄/倒计时提醒（零配置即用）；
/// 2) 合并屏幕时间自身在 `sr_calendar_events` 维护的独立计划日程。
pub fn load_calendar_in_range(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
) -> AppResult<Vec<SrCalendarEvent>> {
    let mut out = Vec::new();

    // 1. 独立计划日程（sr_calendar_events）
    {
        let mut stmt = conn.prepare(
            "SELECT id, calendar_name, title, start_ms, end_ms, color
             FROM sr_calendar_events
             WHERE end_ms > ?1 AND start_ms < ?2
             ORDER BY start_ms ASC",
        )?;
        let rows = stmt.query_map(params![start_ms, end_ms], |r| {
            Ok(SrCalendarEvent {
                id: r.get(0)?,
                calendar_name: r.get(1)?,
                title: r.get(2)?,
                start_ms: r.get(3)?,
                end_ms: r.get(4)?,
                color: r.get(5)?,
                source: "manual".into(),
                note_id: None,
            })
        })?;
        for r in rows {
            out.push(r?);
        }
    }

    // 2. 自动映射 ClipFlow 现有便签的定时/番茄/倒计时提醒（零延迟、免重复落盘）
    if let Ok(mut stmt) = conn.prepare(
        "SELECT t.id, t.note_id, t.kind, t.raw_token, t.line_preview,
                t.fire_at_ms, t.duration_ms, n.title, n.color
         FROM note_triggers t
         JOIN notes n ON n.id = t.note_id
         WHERE n.status = 'active'
           AND t.kind IN ('clock', 'countdown', 'pomodoro')
           AND t.fire_at_ms IS NOT NULL
           AND t.status <> 'dismissed'",
    ) {
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, i64>(5)?,
                r.get::<_, Option<i64>>(6)?,
                r.get::<_, String>(7)?,
                r.get::<_, String>(8)?,
            ))
        }) {
            for row in rows.flatten() {
                let (tid, note_id, kind, raw_token, preview, fire_at, dur_opt, note_title, note_color) =
                    row;
                let default_dur = if kind == "pomodoro" { 25 * 60_000 } else { 30 * 60_000 };
                let dur = dur_opt.unwrap_or(default_dur).clamp(15 * 60_000, 4 * 3_600_000);
                let (ev_start, ev_end) = match kind.as_str() {
                    "pomodoro" => (fire_at.saturating_sub(dur), fire_at),
                    _ => (fire_at, fire_at.saturating_add(dur)),
                };
                if ev_end <= start_ms || ev_start >= end_ms {
                    continue;
                }
                let clean_preview = preview.trim();
                let clean_note_title = note_title.trim();
                let title = if !clean_preview.is_empty() {
                    clean_preview.to_string()
                } else if !clean_note_title.is_empty() {
                    format!("{clean_note_title} · {raw_token}")
                } else {
                    raw_token
                };
                out.push(SrCalendarEvent {
                    id: format!("note:{tid}"),
                    calendar_name: "便签提醒".into(),
                    title,
                    start_ms: ev_start,
                    end_ms: ev_end,
                    color: Some(note_color_hex(&note_color)),
                    source: "note".into(),
                    note_id: Some(note_id),
                });
            }
        }
    }

    out.sort_by_key(|e| (e.start_ms, e.end_ms));
    Ok(out)
}

/// 周视图（支撑 Dayflow 5 卡每周回顾：双极热力图 / 每日分布 / 嵌套树状图 / 应用交互网络 / 3 级桑基图）。
pub fn query_week_overview(conn: &Connection, end_day_key: &str) -> AppResult<WeekOverview> {
    let end_date = parse_day_key(end_day_key)?;
    let start_date = end_date - Duration::days(6);
    let start_key = start_date.format("%Y-%m-%d").to_string();

    let (week_start_ms, _) = local_day_bounds(&start_key)?;
    let (_, week_end_ms) = local_day_bounds(end_day_key)?;

    // 上一周对照（WoW Delta）
    let prev_start_key = (start_date - Duration::days(7)).format("%Y-%m-%d").to_string();
    let prev_end_key = (start_date - Duration::days(1)).format("%Y-%m-%d").to_string();
    let (prev_start_ms, _) = local_day_bounds(&prev_start_key)?;
    let (_, prev_end_ms) = local_day_bounds(&prev_end_key)?;

    let prev_totals = stage_totals_in_range(conn, prev_start_ms, prev_end_ms)?;
    let mut prev_stage_app_ms: HashMap<(String, i64), i64> = HashMap::new();
    let mut prev_app_ms: HashMap<i64, i64> = HashMap::new();
    {
        let prev_sessions = load_sessions_in_range(conn, prev_start_ms, prev_end_ms)?;
        for s in prev_sessions {
            if let Some(aid) = s.app_id {
                if s.stage != "away" {
                    *prev_stage_app_ms.entry((s.stage, aid)).or_insert(0) += s.duration_ms;
                    *prev_app_ms.entry(aid).or_insert(0) += s.duration_ms;
                }
            }
        }
    }

    let sessions = load_sessions_in_range(conn, week_start_ms, week_end_ms)?;

    let mut totals = StageTotals::default();
    let mut switch_count = 0i64;
    struct WeekDayAcc {
        weekday: u32,
        totals: StageTotals,
        apps: HashMap<String, i64>,
        hours: Vec<HourStageBucket>,
    }
    let mut day_buckets: BTreeMap<String, WeekDayAcc> = BTreeMap::new();

    for i in 0..7 {
        let d = start_date + Duration::days(i);
        let dk = d.format("%Y-%m-%d").to_string();
        let wd = d.weekday().num_days_from_monday();
        let hours = (0..24)
            .map(|h| HourStageBucket {
                hour: h,
                flow_ms: 0,
                create_ms: 0,
                browse_ms: 0,
                distract_ms: 0,
                away_ms: 0,
                switches: 0,
            })
            .collect();
        day_buckets.insert(
            dk,
            WeekDayAcc {
                weekday: wd,
                totals: StageTotals::default(),
                apps: HashMap::new(),
                hours,
            },
        );
    }

    // 树状图 / 网络图 / 桑基图累计器
    #[derive(Clone)]
    struct AppMeta {
        display_name: String,
        icon: Option<String>,
        color: Option<String>,
        stage: String,
        duration_ms: i64,
    }
    let mut app_meta: HashMap<i64, AppMeta> = HashMap::new();
    let mut app_stage_ms: HashMap<i64, HashMap<String, i64>> = HashMap::new();
    let mut stage_app_ms: HashMap<(String, i64), i64> = HashMap::new();
    let mut edge_counts: HashMap<(i64, i64), (i64, bool)> = HashMap::new();
    let mut last_active_app: Option<(i64, String)> = None;

    // 并集消解周总计与每日分期/小时桶（P1-07 / P2-10）
    let week_union_segs = resolve_stage_union_segments(
        sessions.iter().map(|s| (s.start_ms, s.end_ms, s.stage.as_str())),
    );
    for (u_lo, u_hi, u_stage) in week_union_segs {
        add_to_totals(&mut totals, u_stage, (u_hi - u_lo).max(0));
        for (d_lo, d_hi) in split_across_local_midnights_unbounded(u_lo, u_hi) {
            if let Some(dt) = Local.timestamp_millis_opt(d_lo).earliest() {
                let dk = dt.format("%Y-%m-%d").to_string();
                if let Some(acc) = day_buckets.get_mut(&dk) {
                    add_to_totals(&mut acc.totals, u_stage, (d_hi - d_lo).max(0));
                    distribute_session_to_hours(d_lo, d_hi, u_stage, &mut acc.hours);
                }
            }
        }
    }

    for s in &sessions {
        if s.stage != "away" {
            for (d_lo, d_hi) in split_across_local_midnights_unbounded(s.start_ms, s.end_ms) {
                if let Some(dt) = Local.timestamp_millis_opt(d_lo).earliest() {
                    let dk = dt.format("%Y-%m-%d").to_string();
                    if let Some(acc) = day_buckets.get_mut(&dk) {
                        *acc.apps.entry(s.app_name.clone()).or_insert(0) += (d_hi - d_lo).max(0);
                    }
                }
            }
        }

        if s.stage != "away" {
            if let Some(aid) = s.app_id {
                let m = app_meta.entry(aid).or_insert_with(|| AppMeta {
                    display_name: s.app_name.clone(),
                    icon: s.app_icon.clone(),
                    color: s.app_color.clone(),
                    stage: s.stage.clone(),
                    duration_ms: 0,
                });
                m.duration_ms += s.duration_ms;
                *app_stage_ms
                    .entry(aid)
                    .or_default()
                    .entry(s.stage.clone())
                    .or_insert(0) += s.duration_ms;
                *stage_app_ms.entry((s.stage.clone(), aid)).or_insert(0) += s.duration_ms;

                if let Some((prev_id, prev_stage)) = &last_active_app {
                    if *prev_id != aid {
                        switch_count += 1;
                        let key = if *prev_id < aid {
                            (*prev_id, aid)
                        } else {
                            (aid, *prev_id)
                        };
                        let is_drift = matches!(prev_stage.as_str(), "flow" | "create")
                            && s.stage == "distract";
                        let e = edge_counts.entry(key).or_insert((0, false));
                        e.0 += 1;
                        if is_drift {
                            e.1 = true;
                        }
                    }
                }
                last_active_app = Some((aid, s.stage.clone()));
            }
        }
    }
    for (aid, m) in app_meta.iter_mut() {
        if let Some(sm) = app_stage_ms.get(aid) {
            m.stage = dominant_stage_from_map(sm, &m.stage);
        }
    }

    let mut heatmap = Vec::with_capacity(7 * 24);
    let mut days = Vec::with_capacity(7);
    let mut active_days = 0u32;

    for (dk, acc) in day_buckets {
        let (wd, d_tot, d_apps, d_hours) = (acc.weekday, acc.totals, acc.apps, acc.hours);
        if d_tot.active_ms > 0 {
            active_days += 1;
        }
        let top_app_name = d_apps
            .into_iter()
            .max_by_key(|(_, ms)| *ms)
            .map(|(n, _)| n);
        let day_label = match wd {
            0 => "Mon",
            1 => "Tue",
            2 => "Wed",
            3 => "Thu",
            4 => "Fri",
            5 => "Sat",
            _ => "Sun",
        }
        .to_string();

        for hb in d_hours {
            let active = hb.flow_ms + hb.create_ms + hb.browse_ms + hb.distract_ms;
            let focus = hb.flow_ms + hb.create_ms;
            let balance = if active > 0 {
                ((focus - hb.distract_ms) as f64 / active as f64).clamp(-1.0, 1.0)
            } else {
                0.0
            };
            heatmap.push(WeekHeatCell {
                day_key: dk.clone(),
                day_label: day_label.clone(),
                hour: hb.hour,
                balance,
                active_ms: active,
                focus_ms: focus,
                distract_ms: hb.distract_ms,
            });
        }

        days.push(WeekDayStrip {
            day_key: dk,
            weekday: wd,
            focus_pct: calc_focus_pct(&d_tot),
            totals: d_tot,
            top_app_name,
        });
    }

    // Card 3: Category Treemap
    let mut treemap = Vec::new();
    for stage in ["flow", "create", "browse", "distract"] {
        let mut apps: Vec<WeekCategoryApp> = stage_app_ms
            .iter()
            .filter(|((st, _), _)| st == stage)
            .filter_map(|((_, aid), ms)| {
                let m = app_meta.get(aid)?;
                let prev = *prev_stage_app_ms.get(&(stage.to_string(), *aid)).unwrap_or(&0);
                Some(WeekCategoryApp {
                    app_id: *aid,
                    display_name: m.display_name.clone(),
                    icon_rel_path: m.icon.clone(),
                    dominant_color: m.color.clone(),
                    duration_ms: *ms,
                    delta_ms: *ms - prev,
                })
            })
            .collect();
        apps.sort_by(|a, b| b.duration_ms.cmp(&a.duration_ms));
        let total_ms: i64 = apps.iter().map(|a| a.duration_ms).sum();
        let prev_stage_total = match stage {
            "flow" => prev_totals.flow_ms,
            "create" => prev_totals.create_ms,
            "distract" => prev_totals.distract_ms,
            _ => prev_totals.browse_ms,
        };
        apps.truncate(6);
        if total_ms > 0 {
            treemap.push(WeekCategoryGroup {
                stage: stage.to_string(),
                total_ms,
                delta_ms: total_ms - prev_stage_total,
                apps,
            });
        }
    }

    // 周榜 Top 应用（基于截断前的本期/上期全量应用累计，跨分期转移时长相同则 delta_ms == 0，B8 / P3-01）
    let mut top_apps: Vec<WeekTopApp> = app_meta
        .iter()
        .filter(|(_, m)| m.duration_ms > 0)
        .map(|(aid, m)| {
            let prev = *prev_app_ms.get(aid).unwrap_or(&0);
            WeekTopApp {
                app_id: *aid,
                display_name: m.display_name.clone(),
                icon_rel_path: m.icon.clone(),
                dominant_color: m.color.clone(),
                stage: m.stage.clone(),
                duration_ms: m.duration_ms,
                delta_ms: m.duration_ms - prev,
            }
        })
        .collect();
    top_apps.sort_by(|a, b| {
        b.duration_ms
            .cmp(&a.duration_ms)
            .then_with(|| a.app_id.cmp(&b.app_id))
    });
    top_apps.truncate(10);

    // Card 4: App Interaction Network (Top 10 apps + edges between them)
    let mut network_nodes: Vec<AppNetworkNode> = app_meta
        .iter()
        .map(|(aid, m)| AppNetworkNode {
            app_id: *aid,
            display_name: m.display_name.clone(),
            icon_rel_path: m.icon.clone(),
            dominant_color: m.color.clone(),
            stage: m.stage.clone(),
            duration_ms: m.duration_ms,
        })
        .collect();
    network_nodes.sort_by(|a, b| b.duration_ms.cmp(&a.duration_ms));
    network_nodes.truncate(10);
    let kept_ids: std::collections::HashSet<i64> = network_nodes.iter().map(|n| n.app_id).collect();
    let mut network_edges: Vec<AppNetworkEdge> = edge_counts
        .into_iter()
        .filter(|((a, b), _)| kept_ids.contains(a) && kept_ids.contains(b))
        .map(|((source_id, target_id), (count, is_drift))| AppNetworkEdge {
            source_id,
            target_id,
            count,
            is_drift,
        })
        .collect();
    network_edges.sort_by(|a, b| b.count.cmp(&a.count));
    network_edges.truncate(24);

    // Card 5: 3-Tier Sankey (Total -> Stage -> Top Apps)
    let sankey_total_ms: i64 = stage_app_ms.values().copied().sum();
    let mut sankey_links: Vec<SankeyLink> = stage_app_ms
        .into_iter()
        .filter_map(|((stage, aid), ms)| {
            let m = app_meta.get(&aid)?;
            Some(SankeyLink {
                stage,
                app_id: aid,
                app_name: m.display_name.clone(),
                app_icon: m.icon.clone(),
                app_color: m.color.clone(),
                duration_ms: ms,
            })
        })
        .collect();
    sankey_links.sort_by(|a, b| b.duration_ms.cmp(&a.duration_ms));
    sankey_links.truncate(14);

    Ok(WeekOverview {
        start_day: start_key,
        end_day: end_day_key.to_string(),
        focus_pct: calc_focus_pct(&totals),
        prev_active_ms: prev_totals.active_ms,
        prev_focus_pct: calc_focus_pct(&prev_totals),
        totals,
        switch_count,
        active_days,
        heatmap,
        days,
        treemap,
        top_apps,
        network_nodes,
        network_edges,
        sankey_links,
        sankey_total_ms,
    })
}

/// 月视图（全月每日三环/热力单元 + 月度汇总）。
pub fn query_month_overview(conn: &Connection, year: i32, month: u32) -> AppResult<MonthOverview> {
    let first = NaiveDate::from_ymd_opt(year, month, 1)
        .ok_or_else(|| AppError::msg(format!("无效年月：{year}-{month}")))?;
    let next_month = if month == 12 {
        NaiveDate::from_ymd_opt(year + 1, 1, 1)
    } else {
        NaiveDate::from_ymd_opt(year, month + 1, 1)
    }
    .ok_or_else(|| AppError::msg("计算下月首日失败"))?;

    let num_days = (next_month - first).num_days().max(1) as u32;
    let first_key = first.format("%Y-%m-%d").to_string();
    let last_date = first + Duration::days(num_days as i64 - 1);
    let last_key = last_date.format("%Y-%m-%d").to_string();
    let (m_start_ms, _) = local_day_bounds(&first_key)?;
    let (_, m_end_ms) = local_day_bounds(&last_key)?;

    let sessions = load_sessions_in_range(conn, m_start_ms, m_end_ms)?;
    let mut day_totals: HashMap<String, (StageTotals, HashMap<String, i64>)> = HashMap::new();
    let mut month_totals = StageTotals::default();

    // 并集消解月总计与每日分期（P1-07 / P2-10）
    let month_union_segs = resolve_stage_union_segments(
        sessions.iter().map(|s| (s.start_ms, s.end_ms, s.stage.as_str())),
    );
    for (u_lo, u_hi, u_stage) in month_union_segs {
        add_to_totals(&mut month_totals, u_stage, (u_hi - u_lo).max(0));
        for (d_lo, d_hi) in split_across_local_midnights_unbounded(u_lo, u_hi) {
            if let Some(dt) = Local.timestamp_millis_opt(d_lo).earliest() {
                let dk = dt.format("%Y-%m-%d").to_string();
                let entry = day_totals
                    .entry(dk)
                    .or_insert_with(|| (StageTotals::default(), HashMap::new()));
                add_to_totals(&mut entry.0, u_stage, (d_hi - d_lo).max(0));
            }
        }
    }

    // 自然月按本地日期与按应用汇总帧数（P2-10：月报应用严格统计当前自然月，不再混用滚动 30 天）
    let mut day_frames: HashMap<String, i64> = HashMap::new();
    let mut app_frames: HashMap<i64, i64> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT ts_ms, app_id FROM sr_frames WHERE ts_ms >= ?1 AND ts_ms < ?2",
        )?;
        let rows = stmt.query_map(params![m_start_ms, m_end_ms], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
        })?;
        for r in rows {
            let (ts, aid) = r?;
            *app_frames.entry(aid).or_insert(0) += 1;
            if let Some(dt) = Local.timestamp_millis_opt(ts).earliest() {
                *day_frames.entry(dt.format("%Y-%m-%d").to_string()).or_insert(0) += 1;
            }
        }
    }

    let mut app_map: HashMap<i64, TopAppEntry> = HashMap::new();
    let mut app_stage_ms: HashMap<i64, HashMap<String, i64>> = HashMap::new();
    for s in &sessions {
        if s.stage != "away" {
            for (d_lo, d_hi) in split_across_local_midnights_unbounded(s.start_ms, s.end_ms) {
                if let Some(dt) = Local.timestamp_millis_opt(d_lo).earliest() {
                    let dk = dt.format("%Y-%m-%d").to_string();
                    let entry = day_totals
                        .entry(dk)
                        .or_insert_with(|| (StageTotals::default(), HashMap::new()));
                    *entry.1.entry(s.app_name.clone()).or_insert(0) += (d_hi - d_lo).max(0);
                }
            }
            if let Some(aid) = s.app_id {
                let entry = app_map.entry(aid).or_insert_with(|| TopAppEntry {
                    app_id: aid,
                    exe_key: s.exe_key.clone(),
                    display_name: s.app_name.clone(),
                    icon_rel_path: s.app_icon.clone(),
                    dominant_color: s.app_color.clone(),
                    stage: s.stage.clone(),
                    duration_ms: 0,
                    share_pct: 0.0,
                    keystrokes: 0,
                    frame_count: *app_frames.get(&aid).unwrap_or(&0),
                });
                entry.duration_ms += s.duration_ms;
                entry.keystrokes += s.keystrokes;
                *app_stage_ms
                    .entry(aid)
                    .or_default()
                    .entry(s.stage.clone())
                    .or_insert(0) += s.duration_ms;
            }
        }
    }

    let denom = month_totals.active_ms.max(1) as f64;
    let mut top_apps: Vec<TopAppEntry> = app_map
        .into_values()
        .map(|mut a| {
            if let Some(sm) = app_stage_ms.get(&a.app_id) {
                a.stage = dominant_stage_from_map(sm, &a.stage);
            }
            a.share_pct = ((a.duration_ms as f64 / denom) * 100.0).clamp(0.0, 100.0);
            a
        })
        .collect();
    top_apps.sort_by(|a, b| b.duration_ms.cmp(&a.duration_ms));

    let mut days = Vec::with_capacity(num_days as usize);
    let mut active_days = 0u32;
    let mut best_day_key: Option<String> = None;
    let mut best_day_ms = 0i64;

    for idx in 0..num_days {
        let d = first + Duration::days(idx as i64);
        let dk = d.format("%Y-%m-%d").to_string();
        let (tot, apps) = day_totals
            .remove(&dk)
            .unwrap_or_else(|| (StageTotals::default(), HashMap::new()));
        if tot.active_ms > 0 {
            active_days += 1;
            if tot.active_ms > best_day_ms {
                best_day_ms = tot.active_ms;
                best_day_key = Some(dk.clone());
            }
        }
        let top_app_name = apps
            .into_iter()
            .max_by_key(|(_, ms)| *ms)
            .map(|(n, _)| n);
        let fc = *day_frames.get(&dk).unwrap_or(&0);
        days.push(MonthDayCell {
            day_key: dk,
            day: d.day(),
            weekday: d.weekday().num_days_from_monday(),
            focus_pct: calc_focus_pct(&tot),
            totals: tot,
            top_app_name,
            frame_count: fc,
        });
    }

    let daily_avg_ms = if active_days > 0 {
        month_totals.active_ms / active_days as i64
    } else {
        0
    };

    Ok(MonthOverview {
        year,
        month,
        focus_pct: calc_focus_pct(&month_totals),
        totals: month_totals,
        active_days,
        daily_avg_ms,
        best_day_key,
        best_day_ms,
        days,
        top_apps,
    })
}

/// 轻量单日分期总计（仅供 `tracker_loop` 与 `live_tick` 使用，不扫描 `sr_frames` 全表体积，也不查询项目列表，P2-01）。
pub fn query_day_stage_totals(conn: &Connection, day_key: &str) -> AppResult<(StageTotals, f64)> {
    let (day_start_ms, day_end_ms) = local_day_bounds(day_key)?;
    let totals = stage_totals_in_range(conn, day_start_ms, day_end_ms)?;
    let focus_pct = calc_focus_pct(&totals);
    Ok((totals, focus_pct))
}

/// 侧栏常驻摘要（Trace 风格 TODAY 占比条 + 项目树今日时长 + 待归类池计数）。
#[cfg(test)]
pub fn query_sidebar_summary(
    conn: &Connection,
    day_key: &str,
    current_app: Option<String>,
    current_stage: Option<String>,
    tracking_enabled: bool,
    capture_paused: bool,
    privacy_blur: bool,
) -> AppResult<SidebarSummary> {
    query_sidebar_summary_with_frame_bytes(
        conn,
        day_key,
        current_app,
        current_stage,
        tracking_enabled,
        capture_paused,
        privacy_blur,
        None,
    )
}

/// 单遍扫描 `sr_sessions` 计算分期总计、项目时长与待归类计数，并支持由调用方传入已缓存的 `frame_bytes`
/// 以跳过高帧数时的全表 `SUM(bytes)` 扫描。
#[allow(clippy::too_many_arguments)]
pub fn query_sidebar_summary_with_frame_bytes(
    conn: &Connection,
    day_key: &str,
    current_app: Option<String>,
    current_stage: Option<String>,
    tracking_enabled: bool,
    capture_paused: bool,
    privacy_blur: bool,
    precomputed_frame_bytes: Option<i64>,
) -> AppResult<SidebarSummary> {
    let (day_start_ms, day_end_ms) = local_day_bounds(day_key)?;

    let mut raw_stage_intervals: Vec<(i64, i64, String)> = Vec::new();
    let mut proj_ms: HashMap<String, i64> = HashMap::new();
    let mut unassigned_count = 0i64;
    {
        let mut stmt = conn.prepare_cached(
            "SELECT stage, project_id, start_ms, end_ms FROM sr_sessions
             WHERE end_ms > ?1 AND start_ms < ?2",
        )?;
        let rows = stmt.query_map(params![day_start_ms, day_end_ms], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, i64>(3)?,
            ))
        })?;
        for r in rows {
            let (stage, pid, s, e) = r?;
            let lo = s.max(day_start_ms);
            let hi = e.min(day_end_ms);
            if stage != "away" {
                let dur = (hi - lo).max(0);
                if let Some(pid) = pid {
                    *proj_ms.entry(pid).or_insert(0) += dur;
                } else if dur >= BRIEF_GLANCE_MS {
                    unassigned_count += 1;
                }
            }
            if hi > lo {
                raw_stage_intervals.push((lo, hi, stage));
            }
        }
    }

    let totals = compute_stage_totals_union(
        raw_stage_intervals
            .iter()
            .map(|(s, e, st)| (*s, *e, st.as_str())),
    );

    let frame_bytes: i64 = match precomputed_frame_bytes {
        Some(bytes) => bytes,
        None => {
            let mut stmt = conn.prepare_cached("SELECT COALESCE(SUM(bytes), 0) FROM sr_frames")?;
            stmt.query_row([], |r| r.get(0))?
        }
    };

    let projects = list_projects(conn)?
        .into_iter()
        .map(|p| {
            let today_ms = *proj_ms.get(&p.id).unwrap_or(&0);
            SidebarProjectRow {
                id: p.id,
                group_name: p.group_name,
                name: p.name,
                color: p.color,
                today_ms,
            }
        })
        .collect();

    Ok(SidebarSummary {
        day_key: day_key.to_string(),
        focus_pct: calc_focus_pct(&totals),
        totals,
        unassigned_count,
        current_app,
        current_stage,
        tracking_enabled,
        capture_paused,
        privacy_blur,
        frame_bytes,
        projects,
    })
}

/// 应用墙汇总（今日 / 7日 / 30日 时长、帧数与 30 日热力微条）。
pub fn query_apps_summary(conn: &Connection, day_key: &str) -> AppResult<Vec<AppCardSummary>> {
    query_apps_summary_filtered(conn, day_key, None)
}

/// 可选按单个 `app_id` 窄化的应用汇总（供单应用详情复用，避免每次查看单应用详情触发全库 `GROUP BY app_id` 聚合，Item 3）。
fn query_apps_summary_filtered(
    conn: &Connection,
    day_key: &str,
    only_app_id: Option<i64>,
) -> AppResult<Vec<AppCardSummary>> {
    let target_date = parse_day_key(day_key)?;
    let start_30 = target_date - Duration::days(29);
    let start_7 = target_date - Duration::days(6);

    let (t_start, t_end) = local_day_bounds(day_key)?;
    let (w_start, _) = local_day_bounds(&start_7.format("%Y-%m-%d").to_string())?;
    let (m_start, _) = local_day_bounds(&start_30.format("%Y-%m-%d").to_string())?;

    let apps: Vec<SrApp> = if let Some(aid) = only_app_id {
        let mut apps_stmt = conn.prepare(
            "SELECT id, exe_key, display_name, exe_path, icon_rel_path, dominant_color,
                    default_stage, privacy_mode, custom_enabled, custom_interval_s,
                    custom_target_kb, updated_at
             FROM sr_apps WHERE id = ?1",
        )?;
        let out = apps_stmt
            .query_map([aid], row_to_app)?
            .filter_map(Result::ok)
            .collect();
        out
    } else {
        let mut apps_stmt = conn.prepare(
            "SELECT id, exe_key, display_name, exe_path, icon_rel_path, dominant_color,
                    default_stage, privacy_mode, custom_enabled, custom_interval_s,
                    custom_target_kb, updated_at
             FROM sr_apps ORDER BY updated_at DESC",
        )?;
        let out = apps_stmt
            .query_map([], row_to_app)?
            .filter_map(Result::ok)
            .collect();
        out
    };

    if apps.is_empty() {
        return Ok(Vec::new());
    }

    let mut day_index: HashMap<String, usize> = HashMap::new();
    for i in 0..30 {
        let dk = (start_30 + Duration::days(i as i64)).format("%Y-%m-%d").to_string();
        day_index.insert(dk, i);
    }

    let mut per_app_spark: HashMap<i64, Vec<i64>> = HashMap::new();
    let mut per_app_today: HashMap<i64, i64> = HashMap::new();
    let mut per_app_week: HashMap<i64, i64> = HashMap::new();
    let mut per_app_month: HashMap<i64, i64> = HashMap::new();
    let mut per_app_hours: HashMap<i64, [i64; 12]> = HashMap::new(); // 每 2 小时一档

    {
        let mut accum_session = |aid: i64, s: i64, e: i64| {
            let cs = s.max(m_start);
            let ce = e.min(t_end);
            let dur = (ce - cs).max(0);
            if dur <= 0 {
                return;
            }
            *per_app_month.entry(aid).or_insert(0) += dur;
            if ce > w_start {
                *per_app_week.entry(aid).or_insert(0) += (ce - cs.max(w_start)).max(0);
            }
            if ce > t_start {
                *per_app_today.entry(aid).or_insert(0) += (ce - cs.max(t_start)).max(0);
            }
            if let Some(dt) = Local.timestamp_millis_opt(cs).earliest() {
                let dk = dt.format("%Y-%m-%d").to_string();
                if let Some(&idx) = day_index.get(&dk) {
                    let spark = per_app_spark.entry(aid).or_insert_with(|| vec![0; 30]);
                    spark[idx] += dur;
                }
                let slot = (dt.hour() as usize / 2).min(11);
                let arr = per_app_hours.entry(aid).or_insert([0; 12]);
                arr[slot] += dur;
            }
        };
        if let Some(aid) = only_app_id {
            let mut stmt = conn.prepare(
                "SELECT app_id, start_ms, end_ms FROM sr_sessions
                 WHERE app_id = ?1 AND stage != 'away' AND end_ms > ?2 AND start_ms < ?3",
            )?;
            let rows = stmt.query_map(params![aid, m_start, t_end], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?))
            })?;
            for r in rows {
                let (a, s, e) = r?;
                accum_session(a, s, e);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT app_id, start_ms, end_ms FROM sr_sessions
                 WHERE app_id IS NOT NULL AND stage != 'away' AND end_ms > ?1 AND start_ms < ?2",
            )?;
            let rows = stmt.query_map(params![m_start, t_end], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?))
            })?;
            for r in rows {
                let (a, s, e) = r?;
                accum_session(a, s, e);
            }
        }
    }

    let mut f_today: HashMap<i64, i64> = HashMap::new();
    let mut f_week: HashMap<i64, i64> = HashMap::new();
    let mut f_month: HashMap<i64, i64> = HashMap::new();
    {
        let mut accum_frame = |aid: i64, ts: i64| {
            *f_month.entry(aid).or_insert(0) += 1;
            if ts >= w_start {
                *f_week.entry(aid).or_insert(0) += 1;
            }
            if ts >= t_start {
                *f_today.entry(aid).or_insert(0) += 1;
            }
            if let Some(dt) = Local.timestamp_millis_opt(ts).earliest() {
                let dk = dt.format("%Y-%m-%d").to_string();
                if let Some(&idx) = day_index.get(&dk) {
                    let spark = per_app_spark.entry(aid).or_insert_with(|| vec![0; 30]);
                    if spark[idx] == 0 {
                        spark[idx] = 1_000;
                    }
                }
            }
        };
        if let Some(aid) = only_app_id {
            let mut stmt = conn.prepare(
                "SELECT app_id, ts_ms FROM sr_frames WHERE app_id = ?1 AND ts_ms >= ?2 AND ts_ms < ?3",
            )?;
            let rows = stmt.query_map(params![aid, m_start, t_end], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
            })?;
            for r in rows {
                let (a, ts) = r?;
                accum_frame(a, ts);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT app_id, ts_ms FROM sr_frames WHERE ts_ms >= ?1 AND ts_ms < ?2",
            )?;
            let rows = stmt.query_map(params![m_start, t_end], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
            })?;
            for r in rows {
                let (a, ts) = r?;
                accum_frame(a, ts);
            }
        }
    }

    // 帧数、磁盘占用与最近一帧缩略图（单应用详情时走 `idx_sr_frames_app_ts` 仅扫该应用，绝不扫全库，Item 3）
    let mut f_total: HashMap<i64, i64> = HashMap::new();
    let mut f_bytes: HashMap<i64, i64> = HashMap::new();
    let mut f_latest_ts: HashMap<i64, i64> = HashMap::new();
    let mut f_latest_path: HashMap<i64, String> = HashMap::new();
    let mut f_latest_id: HashMap<i64, i64> = HashMap::new();
    let mut f_latest_rev: HashMap<i64, i64> = HashMap::new();
    {
        let mut record_frame_agg =
            |aid: i64,
             cnt: i64,
             bytes: i64,
             max_ts: i64,
             rel_path: Option<String>,
             frame_id: Option<i64>,
             file_rev: i64| {
                if cnt <= 0 {
                    return;
                }
                f_total.insert(aid, cnt);
                f_bytes.insert(aid, bytes);
                f_latest_ts.insert(aid, max_ts);
                if let Some(p) = rel_path {
                    if !p.is_empty() {
                        f_latest_path.insert(aid, p);
                    }
                }
                if let Some(fid) = frame_id {
                    f_latest_id.insert(aid, fid);
                    f_latest_rev.insert(aid, file_rev.max(1));
                }
            };
        if let Some(aid) = only_app_id {
            let mut stmt = conn.prepare(
                "SELECT app_id, COUNT(*), COALESCE(SUM(bytes), 0), COALESCE(MAX(ts_ms), 0),
                        rel_path, id, COALESCE(file_rev, 1)
                 FROM sr_frames
                 WHERE app_id = ?1",
            )?;
            let rows = stmt.query_map([aid], |r| {
                Ok((
                    r.get::<_, Option<i64>>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, i64>(3)?,
                    r.get::<_, Option<String>>(4)?,
                    r.get::<_, Option<i64>>(5)?,
                    r.get::<_, Option<i64>>(6)?.unwrap_or(1),
                ))
            })?;
            for r in rows {
                let (opt_aid, cnt, bytes, max_ts, rel_path, frame_id, file_rev) = r?;
                if let Some(a) = opt_aid {
                    record_frame_agg(a, cnt, bytes, max_ts, rel_path, frame_id, file_rev);
                }
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT app_id, COUNT(*), COALESCE(SUM(bytes), 0), MAX(ts_ms),
                        rel_path, id, COALESCE(file_rev, 1)
                 FROM sr_frames
                 GROUP BY app_id",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, i64>(3)?,
                    r.get::<_, Option<String>>(4)?,
                    r.get::<_, Option<i64>>(5)?,
                    r.get::<_, Option<i64>>(6)?.unwrap_or(1),
                ))
            })?;
            for r in rows {
                let (a, cnt, bytes, max_ts, rel_path, frame_id, file_rev) = r?;
                record_frame_agg(a, cnt, bytes, max_ts, rel_path, frame_id, file_rev);
            }
        }
    }

    // 最近一次真实会话结束时间（与最新截帧时间取较大值，避免编辑设置误改「最近」排序）
    let mut per_app_last_session: HashMap<i64, i64> = HashMap::new();
    {
        if let Some(aid) = only_app_id {
            let max_end: Option<i64> = conn
                .query_row(
                    "SELECT MAX(end_ms) FROM sr_sessions WHERE app_id = ?1 AND stage != 'away'",
                    [aid],
                    |r| r.get(0),
                )
                .optional()?
                .flatten();
            if let Some(ts) = max_end {
                per_app_last_session.insert(aid, ts);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT app_id, MAX(end_ms)
                 FROM sr_sessions
                 WHERE app_id IS NOT NULL AND stage != 'away'
                 GROUP BY app_id",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, Option<i64>>(1)?))
            })?;
            for r in rows {
                let (aid, max_end) = r?;
                if let Some(ts) = max_end {
                    per_app_last_session.insert(aid, ts);
                }
            }
        }
    }

    let mut out: Vec<AppCardSummary> = apps
        .into_iter()
        .map(|app| {
            let aid = app.id;
            let spark = per_app_spark.remove(&aid).unwrap_or_else(|| vec![0; 30]);
            let active_days_30 = spark.iter().filter(|&&v| v > 0).count() as i64;
            let peak_window = per_app_hours.get(&aid).and_then(|arr| {
                let (slot, &val) = arr.iter().enumerate().max_by_key(|(_, &v)| v)?;
                if val <= 0 {
                    return None;
                }
                let h0 = slot * 2;
                let h1 = h0 + 2;
                Some(format!("{h0:02}:00–{h1:02}:00"))
            });
            let activity_last = (*per_app_last_session.get(&aid).unwrap_or(&0))
                .max(*f_latest_ts.get(&aid).unwrap_or(&0));
            let last_seen_ms = if activity_last > 0 {
                activity_last
            } else {
                app.updated_at
            };
            AppCardSummary {
                app,
                today_ms: *per_app_today.get(&aid).unwrap_or(&0),
                today_frames: *f_today.get(&aid).unwrap_or(&0),
                week_ms: *per_app_week.get(&aid).unwrap_or(&0),
                week_frames: *f_week.get(&aid).unwrap_or(&0),
                month_ms: *per_app_month.get(&aid).unwrap_or(&0),
                month_frames: *f_month.get(&aid).unwrap_or(&0),
                total_frames: *f_total.get(&aid).unwrap_or(&0),
                total_bytes: *f_bytes.get(&aid).unwrap_or(&0),
                last_seen_ms,
                latest_frame_rel_path: f_latest_path.remove(&aid),
                latest_frame_id: f_latest_id.remove(&aid),
                latest_frame_rev: f_latest_rev.remove(&aid).unwrap_or(1),
                active_days_30,
                peak_window,
                sparkline_30d: spark,
            }
        })
        .collect();

    out.sort_by(|a, b| {
        b.today_ms
            .cmp(&a.today_ms)
            .then_with(|| b.month_ms.cmp(&a.month_ms))
    });
    Ok(out)
}

// ───────────────────────── Phase 2–4：帧库 / FTS5 / 应用详情 / 动态事件 / 日报 / 问记忆 ─────────────────────────

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SrFrameItem {
    pub id: i64,
    pub ts_ms: i64,
    pub session_id: Option<i64>,
    pub app_id: i64,
    pub exe_key: String,
    pub app_name: String,
    pub app_icon: Option<String>,
    pub app_color: Option<String>,
    pub subwindow_name: String,
    pub domain: Option<String>,
    pub rel_path: String,
    pub width: i64,
    pub height: i64,
    pub bytes: i64,
    pub ocr_text: String,
    pub redactions_json: Option<String>,
    pub kpm: i64,
    #[serde(default)]
    pub starred: bool,
    #[serde(default)]
    pub note: String,
    #[serde(default = "default_ocr_engine")]
    pub ocr_engine: String,
    #[serde(default)]
    pub ocr_confidence: Option<f64>,
    #[serde(default)]
    pub ocr_degraded: bool,
    #[serde(default)]
    pub ocr_upgraded_at: Option<i64>,
    #[serde(default = "default_ocr_status")]
    pub ocr_status: String,
    #[serde(default)]
    pub ocr_error: Option<String>,
    #[serde(default = "default_file_rev")]
    pub file_rev: i64,
}

fn default_file_rev() -> i64 {
    1
}

fn default_ocr_engine() -> String {
    "system".into()
}

fn default_ocr_status() -> String {
    "legacy".into()
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DayFrameAppSummary {
    pub app_id: i64,
    pub exe_key: String,
    pub display_name: String,
    pub icon_rel_path: Option<String>,
    pub dominant_color: Option<String>,
    pub frame_count: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DayFrameHourSeg {
    pub app_id: i64,
    pub app_name: String,
    pub color: Option<String>,
    pub count: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DayFrameHourBucket {
    pub hour: u32,
    pub count: i64,
    pub segments: Vec<DayFrameHourSeg>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DayFramesSnapshot {
    pub day_key: String,
    pub total_count: i64,
    pub starred_count: i64,
    pub noted_count: i64,
    pub total_bytes: i64,
    pub first_ts_ms: Option<i64>,
    pub last_ts_ms: Option<i64>,
    pub apps: Vec<DayFrameAppSummary>,
    pub hours: Vec<DayFrameHourBucket>,
    pub frames: Vec<SrFrameItem>,
    /// 当前筛选条件（日期 + 应用 + filter）下实际命中的总帧数，供真正分页判断（P2-07）
    #[serde(default)]
    pub matched_count: i64,
    /// 当前页之后是否还有更多帧可翻页加载（P2-07）
    #[serde(default)]
    pub has_more: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSubwindowStat {
    pub title_id: i64,
    pub subwindow_name: String,
    pub domain: Option<String>,
    pub duration_ms: i64,
    pub frame_count: i64,
    pub stage: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppDetailReport {
    pub app: SrApp,
    pub day_key: String,
    pub range_days: i64,
    pub today_ms: i64,
    pub today_frames: i64,
    pub week_ms: i64,
    pub week_frames: i64,
    pub month_ms: i64,
    pub month_frames: i64,
    /// 该应用历史累计总帧数（含 30 天之前，用于避免仅有早期历史帧时误禁用删除按钮，P2-07）
    #[serde(default)]
    pub total_frames: i64,
    /// 当前所选时间范围内的实际总帧数（当大于 frames.len()=600 时供前端明确提示抽样/上限，P2-07）
    #[serde(default)]
    pub range_total_frames: i64,
    pub active_days_30: i64,
    pub daily_avg_ms: i64,
    pub peak_window: Option<String>,
    pub sparkline_30d: Vec<i64>,
    pub subwindows: Vec<AppSubwindowStat>,
    pub sessions: Vec<SrSessionItem>,
    pub frames: Vec<SrFrameItem>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SrEventItem {
    pub id: i64,
    pub day_key: String,
    pub window_mins: i64,
    pub start_ms: i64,
    pub end_ms: i64,
    pub app_id: Option<i64>,
    pub app_name: String,
    pub app_icon: Option<String>,
    pub project_id: Option<String>,
    pub project_name: Option<String>,
    pub project_color: Option<String>,
    pub stage: String,
    pub category: String,
    pub merged_count: i64,
    pub title: String,
    pub summary_md: String,
    pub milestone: Option<String>,
    pub focus_pct: i64,
    pub distract_pct: i64,
    pub notes: Vec<String>,
    pub entities: Vec<String>,
    pub steps: Vec<String>,
    pub call_quote: Option<String>,
    pub frame_ids: Vec<i64>,
    pub frame_paths: Vec<String>,
    pub model_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AskMemoryReply {
    pub answer_md: String,
    pub matched_frames: Vec<SrFrameItem>,
    pub matched_sessions: Vec<SrSessionItem>,
    pub mode: String,
    #[serde(default)]
    pub total_frames: i64,
    #[serde(default)]
    pub ambient_frames: Vec<SrFrameItem>,
}

pub struct InsertFrameParams<'a> {
    pub ts_ms: i64,
    pub session_id: Option<i64>,
    pub app_id: i64,
    pub title_id: Option<i64>,
    pub rel_path: &'a str,
    pub width: i64,
    pub height: i64,
    pub bytes: i64,
    pub dhash_hex: &'a str,
    pub ocr_text: &'a str,
    pub ocr_blocks_json: Option<&'a str>,
    pub redactions_json: Option<&'a str>,
    pub kpm: i64,
    pub fts_extra: &'a str,
}

#[cfg(test)]
pub fn insert_frame(conn: &Connection, p: &InsertFrameParams<'_>) -> AppResult<i64> {
    insert_frame_with_ocr(conn, p, "system", None, false)
}

#[cfg(test)]
pub fn insert_frame_with_ocr(
    conn: &Connection,
    p: &InsertFrameParams<'_>,
    ocr_engine: &str,
    ocr_confidence: Option<f64>,
    ocr_degraded: bool,
) -> AppResult<i64> {
    insert_frame_with_ocr_status(conn, p, ocr_engine, ocr_confidence, ocr_degraded, "done")
}

/// 写入一帧截屏并显式指定 `ocr_status`（`"pending"` | `"done"` | `"failed"` | `"legacy"`）。
pub fn insert_frame_with_ocr_status(
    conn: &Connection,
    p: &InsertFrameParams<'_>,
    ocr_engine: &str,
    ocr_confidence: Option<f64>,
    ocr_degraded: bool,
    ocr_status: &str,
) -> AppResult<i64> {
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO sr_frames (
           ts_ms, session_id, app_id, title_id, rel_path, width, height, bytes,
           dhash_hex, ocr_text, ocr_blocks_json, redactions_json, kpm,
           ocr_engine, ocr_confidence, ocr_degraded, ocr_status, file_rev
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, 1)",
        params![
            p.ts_ms,
            p.session_id,
            p.app_id,
            p.title_id,
            p.rel_path,
            p.width,
            p.height,
            p.bytes,
            p.dhash_hex,
            p.ocr_text,
            p.ocr_blocks_json,
            p.redactions_json,
            p.kpm,
            ocr_engine,
            ocr_confidence,
            if ocr_degraded { 1i64 } else { 0i64 },
            ocr_status
        ],
    )?;
    let id = tx.last_insert_rowid();
    let index_text = format!("{} {}", p.fts_extra, p.ocr_text);
    fts_upsert(&tx, "sr_frames_fts", id, &index_text)?;
    tx.commit()?;
    Ok(id)
}

/// 异步/手动重新识别单帧后回写 OCR 文本、引擎标识、可信度与 FTS5 全文索引（单事务提交，杜绝帧与索引分裂）。
pub fn update_frame_ocr(
    conn: &Connection,
    frame_id: i64,
    ocr_text: &str,
    ocr_engine: &str,
    ocr_confidence: Option<f64>,
    ocr_degraded: bool,
    upgraded_at: Option<i64>,
) -> AppResult<Option<SrFrameItem>> {
    let tx = conn.unchecked_transaction()?;
    let changed = tx.execute(
        "UPDATE sr_frames
         SET ocr_text = ?1,
             ocr_engine = ?2,
             ocr_confidence = ?3,
             ocr_degraded = ?4,
             ocr_upgraded_at = COALESCE(?5, ocr_upgraded_at),
             ocr_status = 'done',
             ocr_error = NULL
         WHERE id = ?6",
        params![
            ocr_text,
            ocr_engine,
            ocr_confidence,
            if ocr_degraded { 1i64 } else { 0i64 },
            upgraded_at,
            frame_id
        ],
    )?;
    if changed == 0 {
        return Ok(None);
    }
    let frame = get_frame_by_id(&tx, frame_id)?;
    if let Some(ref f) = frame {
        let index_text = format!(
            "{} {} {}\n{}\n{}",
            f.app_name,
            f.subwindow_name,
            f.domain.as_deref().unwrap_or(""),
            f.ocr_text,
            f.note,
        );
        fts_upsert(&tx, "sr_frames_fts", frame_id, &index_text)?;
    }
    tx.commit()?;
    Ok(frame)
}

/// 迁移重建 `sr_frames_fts` 后补回存量帧的全文索引（包含 OCR 文字、备注、应用与窗口标题）。
pub fn rebuild_frames_fts(conn: &Connection) -> AppResult<()> {
    let mut stmt = conn.prepare(
        "SELECT f.id, f.ocr_text, COALESCE(f.note, ''), a.display_name,
                COALESCE(t.subwindow_name, ''), COALESCE(t.domain, '')
         FROM sr_frames f
         JOIN sr_apps a ON a.id = f.app_id
         LEFT JOIN sr_title_dict t ON t.id = f.title_id",
    )?;
    let rows: Vec<(i64, String)> = stmt
        .query_map([], |r| {
            let id: i64 = r.get(0)?;
            let ocr: String = r.get(1)?;
            let note: String = r.get(2)?;
            let app: String = r.get(3)?;
            let sub: String = r.get(4)?;
            let dom: String = r.get(5)?;
            Ok((id, format!("{app} {sub} {dom}\n{ocr}\n{note}")))
        })?
        .filter_map(Result::ok)
        .collect();
    for (id, text) in rows {
        fts_upsert(conn, "sr_frames_fts", id, &text)?;
    }
    Ok(())
}

/// 更新单帧个人备注并同步到 FTS5 全文索引（单事务提交，支持在 ⌘K 搜索与时间线「有备注」筛选）。
pub fn update_frame_note(conn: &Connection, frame_id: i64, note: &str) -> AppResult<bool> {
    let tx = conn.unchecked_transaction()?;
    let trimmed = note.trim();
    let changed = tx.execute(
        "UPDATE sr_frames SET note = ?1 WHERE id = ?2",
        params![trimmed, frame_id],
    )?;
    if changed == 0 {
        return Ok(false);
    }
    if let Some(frame) = get_frame_by_id(&tx, frame_id)? {
        let index_text = format!(
            "{} {} {}\n{}\n{}",
            frame.app_name,
            frame.subwindow_name,
            frame.domain.as_deref().unwrap_or(""),
            frame.ocr_text,
            frame.note,
        );
        fts_upsert(&tx, "sr_frames_fts", frame_id, &index_text)?;
    }
    tx.commit()?;
    Ok(true)
}

/// 全屏视觉时间线分页查询（P2-07）：支持任意 `offset` 翻页（如 3001 帧首尾完全可达），使用 `(ts_ms, id)` 确定性排序。
pub fn query_day_frames_page(
    conn: &Connection,
    day_key: &str,
    app_id: Option<i64>,
    filter: &str,
    newest_first: bool,
    limit: i64,
    offset: i64,
) -> AppResult<DayFramesSnapshot> {
    let (day_start, day_end) = local_day_bounds(day_key)?;
    let lim = limit.clamp(1, 3000);
    let off = offset.max(0);
    let order = if newest_first { "DESC" } else { "ASC" };

    // 1. 拉取当日全部帧的轻量元数据（用于准确统计 24h 应用色堆叠柱、应用下拉与三态计数）
    let mut meta_stmt = conn.prepare(
        "SELECT f.ts_ms, f.app_id, a.exe_key, a.display_name, a.icon_rel_path, a.dominant_color,
                f.bytes, COALESCE(f.starred, 0), COALESCE(f.note, '')
         FROM sr_frames f
         JOIN sr_apps a ON a.id = f.app_id
         WHERE f.ts_ms >= ?1 AND f.ts_ms < ?2
         ORDER BY f.ts_ms ASC",
    )?;
    let meta_rows = meta_stmt.query_map(params![day_start, day_end], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, i64>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, Option<String>>(4)?,
            r.get::<_, Option<String>>(5)?,
            r.get::<_, i64>(6)?,
            r.get::<_, i64>(7)? != 0,
            r.get::<_, String>(8)?,
        ))
    })?;

    let mut app_map: HashMap<i64, DayFrameAppSummary> = HashMap::new();
    let mut hour_counts: Vec<HashMap<i64, (String, Option<String>, i64)>> =
        (0..24).map(|_| HashMap::new()).collect();
    let mut total_count = 0i64;
    let mut starred_count = 0i64;
    let mut noted_count = 0i64;
    let mut total_bytes = 0i64;
    let mut first_ts_ms: Option<i64> = None;
    let mut last_ts_ms: Option<i64> = None;

    for r in meta_rows {
        let (ts, aid, exe_key, name, icon, color, bytes, starred, note) = r?;
        let entry = app_map.entry(aid).or_insert_with(|| DayFrameAppSummary {
            app_id: aid,
            exe_key,
            display_name: name.clone(),
            icon_rel_path: icon,
            dominant_color: color.clone(),
            frame_count: 0,
        });
        entry.frame_count += 1;

        let matches_app = app_id.map(|target| target == aid).unwrap_or(true);
        if matches_app {
            total_count += 1;
            if starred {
                starred_count += 1;
            }
            if !note.trim().is_empty() {
                noted_count += 1;
            }
            total_bytes += bytes;
            if first_ts_ms.is_none() {
                first_ts_ms = Some(ts);
            }
            last_ts_ms = Some(ts);

            if let Some(dt) = Local.timestamp_millis_opt(ts).earliest() {
                let h = dt.hour().min(23) as usize;
                let seg = hour_counts[h]
                    .entry(aid)
                    .or_insert_with(|| (name, color, 0));
                seg.2 += 1;
            }
        }
    }

    let mut apps: Vec<DayFrameAppSummary> = app_map.into_values().collect();
    apps.sort_by(|a, b| b.frame_count.cmp(&a.frame_count).then(a.display_name.cmp(&b.display_name)));

    let hours: Vec<DayFrameHourBucket> = hour_counts
        .into_iter()
        .enumerate()
        .map(|(h, map)| {
            let mut segs: Vec<DayFrameHourSeg> = map
                .into_iter()
                .map(|(aid, (name, color, count))| DayFrameHourSeg {
                    app_id: aid,
                    app_name: name,
                    color,
                    count,
                })
                .collect();
            segs.sort_by(|a, b| b.count.cmp(&a.count));
            let count = segs.iter().map(|s| s.count).sum();
            DayFrameHourBucket {
                hour: h as u32,
                count,
                segments: segs,
            }
        })
        .collect();

    // 2. 按筛选条件查询实际帧记录（使用 ts_ms + id 双键稳定排序，支持任意 offset 翻页，P2-07）
    let filter_norm = filter.trim().to_ascii_lowercase();
    let (filter_clause, matched_count) = match filter_norm.as_str() {
        "starred" => ("AND COALESCE(f.starred, 0) <> 0", starred_count),
        "noted" => ("AND TRIM(COALESCE(f.note, '')) <> ''", noted_count),
        _ => ("", total_count),
    };
    let sql = format!(
        "SELECT f.id, f.ts_ms, f.session_id, f.app_id,
                a.exe_key, a.display_name, a.icon_rel_path, a.dominant_color,
                COALESCE(t.subwindow_name, ''), t.domain,
                f.rel_path, f.width, f.height, f.bytes, f.ocr_text, f.redactions_json, f.kpm,
                COALESCE(f.starred, 0), COALESCE(f.note, ''),
                COALESCE(f.ocr_engine, 'system'), f.ocr_confidence, COALESCE(f.ocr_degraded, 0), f.ocr_upgraded_at,
                COALESCE(f.ocr_status, 'legacy'), f.ocr_error, COALESCE(f.file_rev, 1)
         FROM sr_frames f
         JOIN sr_apps a ON a.id = f.app_id
         LEFT JOIN sr_title_dict t ON t.id = f.title_id
         WHERE f.ts_ms >= ?1 AND f.ts_ms < ?2
           AND (?3 IS NULL OR f.app_id = ?3)
           {filter_clause}
         ORDER BY f.ts_ms {order}, f.id {order}
         LIMIT ?4 OFFSET ?5"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![day_start, day_end, app_id, lim, off], row_to_frame)?;
    let mut frames = Vec::new();
    for r in rows {
        frames.push(r?);
    }
    let has_more = off.saturating_add(frames.len() as i64) < matched_count;

    Ok(DayFramesSnapshot {
        day_key: day_key.to_string(),
        total_count,
        starred_count,
        noted_count,
        total_bytes,
        first_ts_ms,
        last_ts_ms,
        apps,
        hours,
        frames,
        matched_count,
        has_more,
    })
}

fn row_to_frame(r: &rusqlite::Row<'_>) -> rusqlite::Result<SrFrameItem> {
    Ok(SrFrameItem {
        id: r.get(0)?,
        ts_ms: r.get(1)?,
        session_id: r.get(2)?,
        app_id: r.get(3)?,
        exe_key: r.get(4)?,
        app_name: r.get(5)?,
        app_icon: r.get(6)?,
        app_color: r.get(7)?,
        subwindow_name: r.get(8)?,
        domain: r.get(9)?,
        rel_path: r.get(10)?,
        width: r.get(11)?,
        height: r.get(12)?,
        bytes: r.get(13)?,
        ocr_text: r.get(14)?,
        redactions_json: r.get(15)?,
        kpm: r.get(16)?,
        starred: r.get::<_, i64>(17).unwrap_or(0) != 0,
        note: r.get::<_, String>(18).unwrap_or_default(),
        ocr_engine: r.get::<_, String>(19).unwrap_or_else(|_| "system".into()),
        ocr_confidence: r.get::<_, Option<f64>>(20).unwrap_or(None),
        ocr_degraded: r.get::<_, i64>(21).unwrap_or(0) != 0,
        ocr_upgraded_at: r.get::<_, Option<i64>>(22).unwrap_or(None),
        ocr_status: r.get::<_, String>(23).unwrap_or_else(|_| "legacy".into()),
        ocr_error: r.get::<_, Option<String>>(24).unwrap_or(None),
        file_rev: r.get::<_, i64>(25).unwrap_or(1).max(1),
    })
}

pub fn get_frame_by_id(conn: &Connection, frame_id: i64) -> AppResult<Option<SrFrameItem>> {
    Ok(conn
        .query_row(
            "SELECT f.id, f.ts_ms, f.session_id, f.app_id,
                    a.exe_key, a.display_name, a.icon_rel_path, a.dominant_color,
                    COALESCE(t.subwindow_name, ''), t.domain,
                    f.rel_path, f.width, f.height, f.bytes, f.ocr_text, f.redactions_json, f.kpm,
                    COALESCE(f.starred, 0), COALESCE(f.note, ''),
                    COALESCE(f.ocr_engine, 'system'), f.ocr_confidence, COALESCE(f.ocr_degraded, 0), f.ocr_upgraded_at,
                    COALESCE(f.ocr_status, 'legacy'), f.ocr_error, COALESCE(f.file_rev, 1)
             FROM sr_frames f
             JOIN sr_apps a ON a.id = f.app_id
             LEFT JOIN sr_title_dict t ON t.id = f.title_id
             WHERE f.id = ?1",
            [frame_id],
            row_to_frame,
        )
        .optional()?)
}

/// 统一外发/文件导出前置核验：必须属于允许截帧的应用（`privacy_mode = 'capture'`）且已完成本地 OCR/脱敏（非 `pending`/`failed`）。
pub fn assert_frame_export_ready(conn: &Connection, frame_id: i64) -> AppResult<SrFrameItem> {
    let row: Option<(String, String)> = conn
        .query_row(
            "SELECT a.privacy_mode, COALESCE(f.ocr_status, 'legacy')
             FROM sr_frames f
             JOIN sr_apps a ON a.id = f.app_id
             WHERE f.id = ?1",
            [frame_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((privacy_mode, ocr_status)) = row else {
        return Err(AppError::msg("未找到对应的回溯截帧"));
    };
    if privacy_mode != "capture" {
        return Err(AppError::msg("该应用已设为隐私排除，禁止导出截帧"));
    }
    if ocr_status == "pending" || ocr_status == "failed" {
        return Err(AppError::msg(
            "该截帧尚未完成本地文字识别与敏感涂黑检查，请先在画面中执行「立即补识」后再导出",
        ));
    }
    get_frame_by_id(conn, frame_id)?.ok_or_else(|| AppError::msg("未找到对应的回溯截帧"))
}

/// 延迟 OCR 调度器短读事务快照：用于在不持锁状态下读盘、本地 OCR 与敏感像素涂黑。
#[derive(Clone, Debug)]
pub struct LocalOcrFrameSnapshot {
    pub id: i64,
    pub ts_ms: i64,
    pub rel_path: String,
    pub app_id: i64,
    pub privacy_mode: String,
    pub ocr_status: String,
    pub file_rev: i64,
    pub custom_enabled: bool,
    pub custom_target_kb: Option<i64>,
}

pub fn load_frame_for_local_ocr(
    conn: &Connection,
    frame_id: i64,
) -> AppResult<Option<LocalOcrFrameSnapshot>> {
    Ok(conn
        .query_row(
            "SELECT f.id, f.ts_ms, f.rel_path, f.app_id, a.privacy_mode,
                    COALESCE(f.ocr_status, 'legacy'),
                    COALESCE(f.file_rev, 1),
                    COALESCE(a.custom_enabled, 0), a.custom_target_kb
             FROM sr_frames f
             JOIN sr_apps a ON a.id = f.app_id
             WHERE f.id = ?1",
            [frame_id],
            |r| {
                Ok(LocalOcrFrameSnapshot {
                    id: r.get(0)?,
                    ts_ms: r.get(1)?,
                    rel_path: r.get(2)?,
                    app_id: r.get(3)?,
                    privacy_mode: r.get(4)?,
                    ocr_status: r.get(5)?,
                    file_rev: r.get(6)?,
                    custom_enabled: r.get::<_, i64>(7)? != 0,
                    custom_target_kb: r.get(8)?,
                })
            },
        )
        .optional()?)
}

/// 统计待本地 OCR 补识（`pending`）与失败（`failed`）的截帧数量（仅计 `privacy_mode = 'capture'`）。
pub fn pending_ocr_counts(conn: &Connection, day_key: Option<&str>) -> AppResult<(i64, i64)> {
    let bounds = match day_key.map(str::trim).filter(|s| !s.is_empty()) {
        Some(dk) => Some(local_day_bounds(dk)?),
        None => None,
    };
    let (lo, hi) = match bounds {
        Some((s, e)) => (Some(s), Some(e)),
        None => (None, None),
    };
    let (pending, failed) = conn.query_row(
        "SELECT
           COALESCE(SUM(CASE WHEN f.ocr_status = 'pending' THEN 1 ELSE 0 END), 0),
           COALESCE(SUM(CASE WHEN f.ocr_status = 'failed' THEN 1 ELSE 0 END), 0)
         FROM sr_frames f
         JOIN sr_apps a ON a.id = f.app_id
         WHERE a.privacy_mode = 'capture'
           AND f.ocr_status IN ('pending', 'failed')
           AND (?1 IS NULL OR f.ts_ms >= ?1)
           AND (?2 IS NULL OR f.ts_ms < ?2)",
        params![lo, hi],
        |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
    )?;
    Ok((pending, failed))
}

/// 按 `(ts_ms DESC, id DESC)` 键集游标分页拉取待补识帧 ID（命中 `idx_sr_frames_ocr_status_ts` 索引）。
pub fn list_pending_ocr_frame_ids_cursor(
    conn: &Connection,
    day_key: Option<&str>,
    include_failed: bool,
    cursor: Option<(i64, i64)>,
    limit: i64,
) -> AppResult<Vec<(i64, i64, i64)>> {
    let lim = limit.clamp(1, 500);
    let (lo, hi) = match day_key.map(str::trim).filter(|s| !s.is_empty()) {
        Some(dk) => {
            let (s, e) = local_day_bounds(dk)?;
            (Some(s), Some(e))
        }
        None => (None, None),
    };
    let status_clause = if include_failed {
        "f.ocr_status IN ('pending', 'failed')"
    } else {
        "f.ocr_status = 'pending'"
    };
    let (c_ts, c_id) = cursor.unwrap_or((i64::MAX, i64::MAX));
    let sql = format!(
        "SELECT f.id, f.ts_ms, COALESCE(f.file_rev, 1)
         FROM sr_frames f
         JOIN sr_apps a ON a.id = f.app_id
         WHERE {status_clause}
           AND a.privacy_mode = 'capture'
           AND (?1 IS NULL OR f.ts_ms >= ?1)
           AND (?2 IS NULL OR f.ts_ms < ?2)
           AND (f.ts_ms < ?3 OR (f.ts_ms = ?3 AND f.id < ?4))
         ORDER BY f.ts_ms DESC, f.id DESC
         LIMIT ?5"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![lo, hi, c_ts, c_id, lim], |r| {
        Ok((r.get(0)?, r.get(1)?, r.get(2)?))
    })?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

/// 标记单帧本地 OCR/脱敏失败并记录原因（条件匹配 `file_rev` 防止覆盖新结果，避免批量补识无限死循环）。
pub fn mark_frame_local_ocr_failed(
    conn: &Connection,
    frame_id: i64,
    expected_file_rev: i64,
    error_reason: &str,
) -> AppResult<bool> {
    let reason: String = error_reason.trim().chars().take(240).collect();
    let changed = conn.execute(
        "UPDATE sr_frames
         SET ocr_status = 'failed', ocr_error = ?1
         WHERE id = ?2 AND COALESCE(file_rev, 1) = ?3",
        params![reason, frame_id, expected_file_rev],
    )?;
    Ok(changed > 0)
}

/// 原子提交本地 OCR 与可选新脱敏文件：
/// - 严格通过 `WHERE id = ? AND COALESCE(file_rev, 1) = ? AND rel_path = ?` 条件更新，绝不覆盖并发修改的 `starred` / `note`；
/// - 在同一事务内更新 `sr_frames_fts`，并在替换了磁盘文件时登记旧文件到 `pending_unlink` 队列（崩溃安全）。
#[allow(clippy::too_many_arguments)]
pub fn commit_local_ocr_redaction_tx(
    conn: &Connection,
    frame_id: i64,
    expected_file_rev: i64,
    expected_rel_path: &str,
    new_rel_path: Option<&str>,
    new_bytes: Option<i64>,
    ocr_text: &str,
    ocr_engine: &str,
    ocr_confidence: Option<f64>,
    ocr_degraded: bool,
    redactions_json: Option<&str>,
    old_abs_to_unlink: Option<&std::path::Path>,
) -> AppResult<Option<(SrFrameItem, Option<String>)>> {
    let tx = conn.unchecked_transaction()?;
    let target_rel = new_rel_path.unwrap_or(expected_rel_path);
    let changed = tx.execute(
        "UPDATE sr_frames
         SET rel_path = ?1,
             bytes = COALESCE(?2, bytes),
             ocr_text = ?3,
             ocr_engine = ?4,
             ocr_confidence = ?5,
             ocr_degraded = ?6,
             redactions_json = ?7,
             ocr_status = 'done',
             ocr_error = NULL,
             file_rev = COALESCE(file_rev, 1) + 1
         WHERE id = ?8
           AND COALESCE(file_rev, 1) = ?9
           AND rel_path = ?10",
        params![
            target_rel,
            new_bytes,
            ocr_text,
            ocr_engine,
            ocr_confidence,
            if ocr_degraded { 1i64 } else { 0i64 },
            redactions_json,
            frame_id,
            expected_file_rev,
            expected_rel_path,
        ],
    )?;
    if changed == 0 {
        return Ok(None);
    }
    let pending_key = if let Some(old_abs) = old_abs_to_unlink {
        Some(crate::screen_record::storage_stats::enqueue_pending_unlink_tx(&tx, old_abs)?)
    } else {
        None
    };
    let Some(frame) = get_frame_by_id(&tx, frame_id)? else {
        return Ok(None);
    };
    let index_text = format!(
        "{} {} {}\n{}\n{}",
        frame.app_name,
        frame.subwindow_name,
        frame.domain.as_deref().unwrap_or(""),
        frame.ocr_text,
        frame.note,
    );
    fts_upsert(&tx, "sr_frames_fts", frame_id, &index_text)?;
    tx.commit()?;
    Ok(Some((frame, pending_key)))
}

/// ⌘K 瞬间搜画面：中英文走 `sr_frames_fts`（bigram），空关键词返回最新帧；支持仅看收藏帧。
pub fn search_frames_fts(
    conn: &Connection,
    query: &str,
    app_id: Option<i64>,
    day_key: Option<&str>,
    starred_only: bool,
    limit: i64,
) -> AppResult<Vec<SrFrameItem>> {
    search_frames_fts_inner(conn, query, app_id, day_key, starred_only, limit, false)
}

/// 仅供 AI 助手与 MCP 外部工具调用：强制过滤已排除/仅计时应用（`privacy_mode = 'capture'`）。
pub fn search_frames_fts_capture_only(
    conn: &Connection,
    query: &str,
    app_id: Option<i64>,
    day_key: Option<&str>,
    starred_only: bool,
    limit: i64,
) -> AppResult<Vec<SrFrameItem>> {
    search_frames_fts_inner(conn, query, app_id, day_key, starred_only, limit, true)
}

/// 仅供 AI 助手使用：严格限定 `[start_ms, end_ms)` 毫秒时间范围执行 FTS5 检索（支持精确 AND 与宽松 OR 降级，P1-13）。
pub fn search_frames_fts_in_range_capture_only(
    conn: &Connection,
    query: &str,
    app_id: Option<i64>,
    start_ms: Option<i64>,
    end_ms: Option<i64>,
    starred_only: bool,
    limit: i64,
) -> AppResult<Vec<SrFrameItem>> {
    let strict = search_frames_fts_bounds(
        conn,
        tokenize::match_query(query),
        app_id,
        start_ms,
        end_ms,
        starred_only,
        limit,
        true,
        false,
    )?;
    if !strict.is_empty() {
        return Ok(strict);
    }
    if let Some(or_expr) = tokenize::match_query_relaxed_or(query) {
        return search_frames_fts_bounds(
            conn,
            Some(or_expr),
            app_id,
            start_ms,
            end_ms,
            starred_only,
            limit,
            true,
            true,
        );
    }
    Ok(Vec::new())
}

fn escape_like_pattern(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 4);
    out.push('%');
    for ch in raw.chars().take(64) {
        match ch {
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(ch);
            }
            _ => out.push(ch),
        }
    }
    out.push('%');
    out
}

#[allow(clippy::too_many_arguments)]
fn search_frames_like_bounds(
    conn: &Connection,
    raw_query: &str,
    app_id: Option<i64>,
    start_ms: Option<i64>,
    end_ms: Option<i64>,
    starred_only: bool,
    limit: i64,
    capture_only: bool,
) -> AppResult<Vec<SrFrameItem>> {
    let lim = limit.clamp(1, 200);
    let star_flag: i64 = if starred_only { 1 } else { 0 };
    let cap_clause = if capture_only {
        "AND a.privacy_mode = 'capture' AND COALESCE(f.ocr_status, 'legacy') IN ('done', 'legacy')"
    } else {
        ""
    };
    let pat = escape_like_pattern(raw_query);
    let sql = format!(
        "SELECT f.id, f.ts_ms, f.session_id, f.app_id,
                a.exe_key, a.display_name, a.icon_rel_path, a.dominant_color,
                COALESCE(t.subwindow_name, ''), t.domain,
                f.rel_path, f.width, f.height, f.bytes, f.ocr_text, f.redactions_json, f.kpm,
                COALESCE(f.starred, 0), COALESCE(f.note, ''),
                COALESCE(f.ocr_engine, 'system'), f.ocr_confidence, COALESCE(f.ocr_degraded, 0), f.ocr_upgraded_at,
                COALESCE(f.ocr_status, 'legacy'), f.ocr_error, COALESCE(f.file_rev, 1)
         FROM sr_frames f
         JOIN sr_apps a ON a.id = f.app_id
         LEFT JOIN sr_title_dict t ON t.id = f.title_id
         WHERE (f.ocr_text LIKE ?1 ESCAPE '\\'
                OR COALESCE(t.subwindow_name, '') LIKE ?1 ESCAPE '\\'
                OR COALESCE(t.domain, '') LIKE ?1 ESCAPE '\\'
                OR a.display_name LIKE ?1 ESCAPE '\\'
                OR COALESCE(f.note, '') LIKE ?1 ESCAPE '\\')
           AND (?2 IS NULL OR f.app_id = ?2)
           AND (?3 IS NULL OR f.ts_ms >= ?3)
           AND (?4 IS NULL OR f.ts_ms < ?4)
           AND (?5 = 0 OR COALESCE(f.starred, 0) <> 0)
           {cap_clause}
         ORDER BY f.ts_ms DESC
         LIMIT ?6"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(
        params![pat, app_id, start_ms, end_ms, star_flag, lim],
        row_to_frame,
    )?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

fn search_frames_fts_inner(
    conn: &Connection,
    query: &str,
    app_id: Option<i64>,
    day_key: Option<&str>,
    starred_only: bool,
    limit: i64,
    capture_only: bool,
) -> AppResult<Vec<SrFrameItem>> {
    let (day_lo, day_hi) = match day_key.map(str::trim).filter(|s| !s.is_empty()) {
        Some(dk) => {
            let (s, e) = local_day_bounds(dk)?;
            (Some(s), Some(e))
        }
        None => (None, None),
    };
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return search_frames_fts_bounds(
            conn,
            None,
            app_id,
            day_lo,
            day_hi,
            starred_only,
            limit,
            capture_only,
            false,
        );
    }
    if let Some(strict_expr) = tokenize::match_query(trimmed) {
        let strict = search_frames_fts_bounds(
            conn,
            Some(strict_expr),
            app_id,
            day_lo,
            day_hi,
            starred_only,
            limit,
            capture_only,
            false,
        )?;
        if !strict.is_empty() {
            return Ok(strict);
        }
        if let Some(or_expr) = tokenize::match_query_relaxed_or(trimmed) {
            let relaxed = search_frames_fts_bounds(
                conn,
                Some(or_expr),
                app_id,
                day_lo,
                day_hi,
                starred_only,
                limit,
                capture_only,
                true,
            )?;
            if !relaxed.is_empty() {
                return Ok(relaxed);
            }
        }
    }
    search_frames_like_bounds(
        conn,
        trimmed,
        app_id,
        day_lo,
        day_hi,
        starred_only,
        limit,
        capture_only,
    )
}

#[allow(clippy::too_many_arguments)]
fn search_frames_fts_bounds(
    conn: &Connection,
    fts_expr_opt: Option<String>,
    app_id: Option<i64>,
    start_ms: Option<i64>,
    end_ms: Option<i64>,
    starred_only: bool,
    limit: i64,
    capture_only: bool,
    rank_by_bm25: bool,
) -> AppResult<Vec<SrFrameItem>> {
    let lim = limit.clamp(1, 200);
    let star_flag: i64 = if starred_only { 1 } else { 0 };
    let cap_clause = if capture_only {
        "AND a.privacy_mode = 'capture' AND COALESCE(f.ocr_status, 'legacy') IN ('done', 'legacy')"
    } else {
        ""
    };
    let order_clause = if rank_by_bm25 {
        "ORDER BY bm25(sr_frames_fts) ASC, f.ts_ms DESC"
    } else {
        "ORDER BY f.ts_ms DESC"
    };

    if let Some(fts_expr) = fts_expr_opt {
        let sql = format!(
            "SELECT f.id, f.ts_ms, f.session_id, f.app_id,
                    a.exe_key, a.display_name, a.icon_rel_path, a.dominant_color,
                    COALESCE(t.subwindow_name, ''), t.domain,
                    f.rel_path, f.width, f.height, f.bytes, f.ocr_text, f.redactions_json, f.kpm,
                    COALESCE(f.starred, 0), COALESCE(f.note, ''),
                    COALESCE(f.ocr_engine, 'system'), f.ocr_confidence, COALESCE(f.ocr_degraded, 0), f.ocr_upgraded_at,
                    COALESCE(f.ocr_status, 'legacy'), f.ocr_error, COALESCE(f.file_rev, 1)
             FROM sr_frames_fts
             JOIN sr_frames f ON f.id = sr_frames_fts.rowid
             JOIN sr_apps a ON a.id = f.app_id
             LEFT JOIN sr_title_dict t ON t.id = f.title_id
             WHERE sr_frames_fts MATCH ?1
               AND (?2 IS NULL OR f.app_id = ?2)
               AND (?3 IS NULL OR f.ts_ms >= ?3)
               AND (?4 IS NULL OR f.ts_ms < ?4)
               AND (?5 = 0 OR COALESCE(f.starred, 0) <> 0)
               {cap_clause}
             {order_clause}
             LIMIT ?6"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(
            params![fts_expr, app_id, start_ms, end_ms, star_flag, lim],
            row_to_frame,
        )?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        return Ok(out);
    }

    let sql = format!(
        "SELECT f.id, f.ts_ms, f.session_id, f.app_id,
                a.exe_key, a.display_name, a.icon_rel_path, a.dominant_color,
                COALESCE(t.subwindow_name, ''), t.domain,
                f.rel_path, f.width, f.height, f.bytes, f.ocr_text, f.redactions_json, f.kpm,
                COALESCE(f.starred, 0), COALESCE(f.note, ''),
                COALESCE(f.ocr_engine, 'system'), f.ocr_confidence, COALESCE(f.ocr_degraded, 0), f.ocr_upgraded_at,
                COALESCE(f.ocr_status, 'legacy'), f.ocr_error, COALESCE(f.file_rev, 1)
         FROM sr_frames f
         JOIN sr_apps a ON a.id = f.app_id
         LEFT JOIN sr_title_dict t ON t.id = f.title_id
         WHERE (?1 IS NULL OR f.app_id = ?1)
           AND (?2 IS NULL OR f.ts_ms >= ?2)
           AND (?3 IS NULL OR f.ts_ms < ?3)
           AND (?4 = 0 OR COALESCE(f.starred, 0) <> 0)
           {cap_clause}
         ORDER BY f.ts_ms DESC
         LIMIT ?5"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![app_id, start_ms, end_ms, star_flag, lim], row_to_frame)?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

/// 在区间 `[0, total)` 上均匀采样最多 `max_count` 个严格递增下标（保证首尾帧必含，P2-07）。
pub fn evenly_sample_indices(total: usize, max_count: usize) -> Vec<usize> {
    if total == 0 || max_count == 0 {
        return Vec::new();
    }
    if total <= max_count {
        return (0..total).collect();
    }
    if max_count == 1 {
        return vec![0];
    }
    let mut out = Vec::with_capacity(max_count);
    for i in 0..max_count {
        let idx = (i * (total - 1)) / (max_count - 1);
        if out.last().copied() != Some(idx) {
            out.push(idx);
        }
    }
    if out.last().copied() != Some(total - 1) {
        out.push(total - 1);
    }
    out
}

/// 按时间范围均匀采样视觉回溯帧（升序，超出 `max_frames` 时覆盖整段首尾而非截断前段，P2-07）。
pub fn list_frames_in_range_sampled(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
    app_id: Option<i64>,
    max_frames: usize,
) -> AppResult<Vec<SrFrameItem>> {
    let cap = max_frames.clamp(1, 2000);
    let mut id_stmt = conn.prepare(
        "SELECT id FROM sr_frames
         WHERE ts_ms >= ?1 AND ts_ms < ?2
           AND (?3 IS NULL OR app_id = ?3)
         ORDER BY ts_ms ASC, id ASC",
    )?;
    let all_ids: Vec<i64> = id_stmt
        .query_map(params![start_ms, end_ms, app_id], |r| r.get(0))?
        .collect::<Result<Vec<_>, _>>()?;
    if all_ids.is_empty() {
        return Ok(Vec::new());
    }
    if all_ids.len() <= cap {
        return list_frames_in_range(conn, start_ms, end_ms, app_id, cap as i64);
    }
    let picked_ids: Vec<i64> = evenly_sample_indices(all_ids.len(), cap)
        .into_iter()
        .map(|i| all_ids[i])
        .collect();
    let mut out = Vec::with_capacity(picked_ids.len());
    for chunk in picked_ids.chunks(200) {
        let placeholders = vec!["?"; chunk.len()].join(",");
        let sql = format!(
            "SELECT f.id, f.ts_ms, f.session_id, f.app_id,
                    a.exe_key, a.display_name, a.icon_rel_path, a.dominant_color,
                    COALESCE(t.subwindow_name, ''), t.domain,
                    f.rel_path, f.width, f.height, f.bytes, f.ocr_text, f.redactions_json, f.kpm,
                    COALESCE(f.starred, 0), COALESCE(f.note, ''),
                    COALESCE(f.ocr_engine, 'system'), f.ocr_confidence, COALESCE(f.ocr_degraded, 0), f.ocr_upgraded_at,
                    COALESCE(f.ocr_status, 'legacy'), f.ocr_error, COALESCE(f.file_rev, 1)
             FROM sr_frames f
             JOIN sr_apps a ON a.id = f.app_id
             LEFT JOIN sr_title_dict t ON t.id = f.title_id
             WHERE f.id IN ({placeholders})
             ORDER BY f.ts_ms ASC, f.id ASC"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(chunk.iter()), row_to_frame)?;
        for r in rows {
            out.push(r?);
        }
    }
    Ok(out)
}

/// 按时间范围列出视觉回溯帧（升序，供今日回放 / 应用多日延时回放使用）。
pub fn list_frames_in_range(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
    app_id: Option<i64>,
    limit: i64,
) -> AppResult<Vec<SrFrameItem>> {
    list_frames_in_range_inner(conn, start_ms, end_ms, app_id, limit, false, false)
}

/// 仅供 AI 上下文使用：仅返回 `privacy_mode = 'capture'` 应用的帧（按时间升序）。
pub fn list_frames_in_range_capture_only(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
    app_id: Option<i64>,
    limit: i64,
) -> AppResult<Vec<SrFrameItem>> {
    list_frames_in_range_inner(conn, start_ms, end_ms, app_id, limit, true, false)
}

/// 仅供 AI 助手回退证据使用：按时间倒序返回范围内最新的允许采集帧（P1-13）。
pub fn list_latest_frames_in_range_capture_only(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
    app_id: Option<i64>,
    limit: i64,
) -> AppResult<Vec<SrFrameItem>> {
    list_frames_in_range_inner(conn, start_ms, end_ms, app_id, limit, true, true)
}

fn list_frames_in_range_inner(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
    app_id: Option<i64>,
    limit: i64,
    capture_only: bool,
    newest_first: bool,
) -> AppResult<Vec<SrFrameItem>> {
    let lim = limit.clamp(1, 2000);
    let cap_clause = if capture_only {
        "AND a.privacy_mode = 'capture' AND COALESCE(f.ocr_status, 'legacy') IN ('done', 'legacy')"
    } else {
        ""
    };
    let order = if newest_first { "DESC" } else { "ASC" };
    let sql = format!(
        "SELECT f.id, f.ts_ms, f.session_id, f.app_id,
                a.exe_key, a.display_name, a.icon_rel_path, a.dominant_color,
                COALESCE(t.subwindow_name, ''), t.domain,
                f.rel_path, f.width, f.height, f.bytes, f.ocr_text, f.redactions_json, f.kpm,
                COALESCE(f.starred, 0), COALESCE(f.note, ''),
                COALESCE(f.ocr_engine, 'system'), f.ocr_confidence, COALESCE(f.ocr_degraded, 0), f.ocr_upgraded_at,
                COALESCE(f.ocr_status, 'legacy'), f.ocr_error, COALESCE(f.file_rev, 1)
         FROM sr_frames f
         JOIN sr_apps a ON a.id = f.app_id
         LEFT JOIN sr_title_dict t ON t.id = f.title_id
         WHERE f.ts_ms >= ?1 AND f.ts_ms < ?2
           AND (?3 IS NULL OR f.app_id = ?3)
           {cap_clause}
         ORDER BY f.ts_ms {order}, f.id {order}
         LIMIT ?4"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![start_ms, end_ms, app_id, lim], row_to_frame)?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

/// 删除单个应用的全部截图（单事务内同步清理 FTS5；保留 `sr_apps` 继续计时；返回磁盘路径由调用方删除）。
#[cfg(test)]
pub fn delete_app_frames(conn: &Connection, app_id: i64) -> AppResult<Vec<String>> {
    let tx = conn.unchecked_transaction()?;
    let items: Vec<(i64, String)> = {
        let mut stmt = tx.prepare("SELECT id, rel_path FROM sr_frames WHERE app_id = ?1")?;
        let rows = stmt.query_map([app_id], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    let mut paths = Vec::with_capacity(items.len());
    for (id, rel) in items {
        fts_delete(&tx, "sr_frames_fts", id)?;
        paths.push(rel);
    }
    tx.execute("DELETE FROM sr_frames WHERE app_id = ?1", [app_id])?;
    tx.commit()?;
    Ok(paths)
}

/// 单个应用的完整详情报告（今日 / 近 7 天 / 近 30 天概况 + 子窗口聚合 + 指定范围时间轴与截图库）。
pub fn query_app_detail(
    conn: &Connection,
    app_id: i64,
    day_key: &str,
    range_days: i64,
) -> AppResult<AppDetailReport> {
    let card = query_apps_summary_filtered(conn, day_key, Some(app_id))?
        .into_iter()
        .next()
        .ok_or_else(|| AppError::msg("未找到指定应用"))?;

    let span_days = range_days.clamp(1, 30);
    let end_date = parse_day_key(day_key)?;
    let start_date = end_date - Duration::days(span_days - 1);
    let (r_start, _) = local_day_bounds(&start_date.format("%Y-%m-%d").to_string())?;
    let (_, r_end) = local_day_bounds(day_key)?;

    let sessions: Vec<SrSessionItem> = load_sessions_in_range(conn, r_start, r_end)?
        .into_iter()
        .filter(|s| s.app_id == Some(app_id) && s.stage != "away")
        .collect();
    let range_total_frames: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sr_frames WHERE app_id = ?1 AND ts_ms >= ?2 AND ts_ms < ?3",
            params![app_id, r_start, r_end],
            |r| r.get(0),
        )
        .unwrap_or(0);
    // B3：详情页展示「最近 600 帧」，按 (ts_ms DESC, id DESC) 取最新 600 帧后反转为升序供时间轴使用
    let mut frames = list_frames_in_range_inner(conn, r_start, r_end, Some(app_id), 600, false, true)?;
    frames.reverse();

    let mut sub_map: HashMap<i64, AppSubwindowStat> = HashMap::new();
    for s in &sessions {
        let tid = s.title_id.unwrap_or(0);
        let entry = sub_map.entry(tid).or_insert_with(|| AppSubwindowStat {
            title_id: tid,
            subwindow_name: if s.subwindow_name.is_empty() {
                card.app.display_name.clone()
            } else {
                s.subwindow_name.clone()
            },
            domain: s.domain.clone(),
            duration_ms: 0,
            frame_count: 0,
            stage: s.stage.clone(),
        });
        entry.duration_ms += s.duration_ms;
    }
    for f in &frames {
        if let Some(entry) = sub_map.values_mut().find(|x| x.subwindow_name == f.subwindow_name) {
            entry.frame_count += 1;
        }
    }
    let mut subwindows: Vec<AppSubwindowStat> = sub_map.into_values().collect();
    subwindows.sort_by(|a, b| b.duration_ms.cmp(&a.duration_ms));
    subwindows.truncate(40);

    let daily_avg_ms = if card.active_days_30 > 0 {
        card.month_ms / card.active_days_30
    } else {
        0
    };

    Ok(AppDetailReport {
        app: card.app,
        day_key: day_key.to_string(),
        range_days: span_days,
        today_ms: card.today_ms,
        today_frames: card.today_frames,
        week_ms: card.week_ms,
        week_frames: card.week_frames,
        month_ms: card.month_ms,
        month_frames: card.month_frames,
        total_frames: card.total_frames,
        range_total_frames,
        active_days_30: card.active_days_30,
        daily_avg_ms,
        peak_window: card.peak_window,
        sparkline_30d: card.sparkline_30d,
        subwindows,
        sessions,
        frames,
    })
}

/// 读取当日动态事件卡片；若尚未生成则按 `window_mins`（5 / 15 / 30）执行本地规则聚合并持久化。
pub fn list_events_for_day(
    conn: &Connection,
    day_key: &str,
    window_mins: i64,
    force_rebuild: bool,
) -> AppResult<Vec<SrEventItem>> {
    let win = if matches!(window_mins, 5 | 15 | 30) {
        window_mins
    } else {
        5
    };
    let existing_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM sr_events WHERE day_key = ?1 AND window_mins = ?2",
        params![day_key, win],
        |r| r.get(0),
    )?;
    if force_rebuild || existing_count == 0 {
        rebuild_deterministic_events_for_day(conn, day_key, win)?;
    }

    let mut stmt = conn.prepare(
        "SELECT e.id, e.day_key, e.window_mins, e.start_ms, e.end_ms, e.app_id,
                COALESCE(a.display_name, ''), a.icon_rel_path,
                e.project_id, p.name, p.color,
                e.stage, e.category, e.merged_count, e.title, e.summary_md, e.milestone,
                e.focus_pct, e.distract_pct, e.notes_json, e.entities_json, e.steps_json,
                e.call_quote, e.frame_ids_json, e.model_id
         FROM sr_events e
         LEFT JOIN sr_apps a ON a.id = e.app_id
         LEFT JOIN sr_projects p ON p.id = e.project_id
         WHERE e.day_key = ?1 AND e.window_mins = ?2
         ORDER BY e.start_ms ASC",
    )?;

    let mut out = Vec::new();
    let rows = stmt.query_map(params![day_key, win], |r| {
        let notes_raw: String = r.get(19)?;
        let ent_raw: String = r.get(20)?;
        let steps_raw: String = r.get(21)?;
        let fids_raw: String = r.get(23)?;
        Ok(SrEventItem {
            id: r.get(0)?,
            day_key: r.get(1)?,
            window_mins: r.get(2)?,
            start_ms: r.get(3)?,
            end_ms: r.get(4)?,
            app_id: r.get(5)?,
            app_name: r.get(6)?,
            app_icon: r.get(7)?,
            project_id: r.get(8)?,
            project_name: r.get(9)?,
            project_color: r.get(10)?,
            stage: r.get(11)?,
            category: r.get(12)?,
            merged_count: r.get(13)?,
            title: r.get(14)?,
            summary_md: r.get(15)?,
            milestone: r.get(16)?,
            focus_pct: r.get(17)?,
            distract_pct: r.get(18)?,
            notes: serde_json::from_str(&notes_raw).unwrap_or_default(),
            entities: serde_json::from_str(&ent_raw).unwrap_or_default(),
            steps: serde_json::from_str(&steps_raw).unwrap_or_default(),
            call_quote: r.get(22)?,
            frame_ids: serde_json::from_str(&fids_raw).unwrap_or_default(),
            frame_paths: Vec::new(),
            model_id: r.get(24)?,
        })
    })?;
    for r in rows {
        let mut ev = r?;
        for fid in ev.frame_ids.iter().take(4) {
            if let Ok(Some(rel)) = conn
                .query_row("SELECT rel_path FROM sr_frames WHERE id = ?1", [fid], |x| {
                    x.get::<_, String>(0)
                })
                .optional()
            {
                ev.frame_paths.push(rel);
            }
        }
        out.push(ev);
    }
    Ok(out)
}

/// 确定性本地事件聚合（离线零配置也能生成 Dayflow/ScreenMemo 风格事件卡片）。
pub fn rebuild_deterministic_events_for_day(
    conn: &Connection,
    day_key: &str,
    window_mins: i64,
) -> AppResult<usize> {
    let (day_start, day_end) = local_day_bounds(day_key)?;
    let sessions = load_sessions_in_range(conn, day_start, day_end)?;
    let frames = list_frames_in_range(conn, day_start, day_end, None, 1200)?;
    let companions = load_companions_in_range(conn, day_start, day_end)?;

    conn.execute(
        "DELETE FROM sr_events WHERE day_key = ?1 AND window_mins = ?2",
        params![day_key, window_mins],
    )?;

    let bucket_ms = window_mins.max(5) * 60_000;
    let mut grouped: BTreeMap<i64, Vec<&SrSessionItem>> = BTreeMap::new();
    for s in &sessions {
        if s.stage == "away" && s.duration_ms < 60_000 {
            continue;
        }
        let slot = (s.start_ms - day_start) / bucket_ms;
        grouped.entry(slot).or_default().push(s);
    }

    let now = now_ms();
    let mut inserted = 0usize;

    for (_slot, list) in grouped {
        let start_ms = list.iter().map(|s| s.start_ms).min().unwrap_or(day_start);
        let end_ms = list.iter().map(|s| s.end_ms).max().unwrap_or(start_ms);
        let mut total_ms = 0i64;
        let mut focus_ms = 0i64;
        let mut distract_ms = 0i64;
        let mut by_app: HashMap<Option<i64>, (i64, &SrSessionItem)> = HashMap::new();
        let mut entities: Vec<String> = Vec::new();
        let mut steps: Vec<String> = Vec::new();

        for s in &list {
            total_ms += s.duration_ms;
            if matches!(s.stage.as_str(), "flow" | "create") {
                focus_ms += s.duration_ms;
            } else if s.stage == "distract" {
                distract_ms += s.duration_ms;
            }
            let entry = by_app.entry(s.app_id).or_insert((0, *s));
            entry.0 += s.duration_ms;
            if !s.app_name.is_empty() && !entities.contains(&s.app_name) {
                entities.push(s.app_name.clone());
            }
            if let Some(dom) = &s.domain {
                if !entities.contains(dom) {
                    entities.push(dom.clone());
                }
            }
            let step_text = if !s.subwindow_name.is_empty() {
                format!("{} · {}", s.app_name, s.subwindow_name)
            } else if let Some(note) = &s.manual_note {
                note.clone()
            } else {
                s.app_name.clone()
            };
            if !steps.contains(&step_text) && steps.len() < 6 {
                steps.push(step_text);
            }
        }

        let Some((_, dominant)) = by_app.into_values().max_by_key(|(ms, _)| *ms) else {
            continue;
        };
        let focus_pct = if total_ms > 0 {
            ((focus_ms as f64 / total_ms as f64) * 100.0).round() as i64
        } else {
            0
        };
        let distract_pct = if total_ms > 0 {
            ((distract_ms as f64 / total_ms as f64) * 100.0).round() as i64
        } else {
            0
        };

        let category = match dominant.stage.as_str() {
            "flow" | "create" => "core",
            "distract" => "distraction",
            "away" => "idle",
            _ => "personal",
        };
        let mins = ((end_ms - start_ms) / 60_000).max(1);
        let title = if !dominant.subwindow_name.is_empty() {
            format!("{} · {}", dominant.app_name, dominant.subwindow_name)
        } else {
            dominant.app_name.clone()
        };
        let summary_md = format!(
            "在 **{}** 等 {} 个窗口活跃约 **{} 分钟**，专注占比 **{}%**。",
            dominant.app_name,
            entities.len().max(1),
            mins,
            focus_pct
        );

        let fids: Vec<i64> = frames
            .iter()
            .filter(|f| f.ts_ms >= start_ms && f.ts_ms <= end_ms)
            .take(6)
            .map(|f| f.id)
            .collect();

        let call_quote = companions
            .iter()
            .find(|c| c.kind == "call" && c.end_ms > start_ms && c.start_ms < end_ms)
            .map(|c| format!("通话中 · {}", c.label));

        let notes: Vec<String> = list
            .iter()
            .filter_map(|s| s.git_repo.as_ref().map(|r| format!("项目线索：{r}")))
            .take(3)
            .collect();

        conn.execute(
            "INSERT INTO sr_events (
               day_key, window_mins, start_ms, end_ms, app_id, project_id, stage, category,
               merged_count, title, summary_md, milestone, focus_pct, distract_pct,
               notes_json, entities_json, steps_json, call_quote, frame_ids_json, model_id, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, NULL, ?12, ?13, ?14, ?15, ?16, ?17, ?18, 'local-rules', ?19)",
            params![
                day_key,
                window_mins,
                start_ms,
                end_ms,
                dominant.app_id,
                dominant.project_id,
                dominant.stage,
                category,
                list.len() as i64,
                title,
                summary_md,
                focus_pct,
                distract_pct,
                serde_json::to_string(&notes).unwrap_or_else(|_| "[]".into()),
                serde_json::to_string(&entities).unwrap_or_else(|_| "[]".into()),
                serde_json::to_string(&steps).unwrap_or_else(|_| "[]".into()),
                call_quote,
                serde_json::to_string(&fids).unwrap_or_else(|_| "[]".into()),
                now
            ],
        )?;
        inserted += 1;
    }

    Ok(inserted)
}

/// 一键生成 Markdown 站会/工作日报。
pub fn generate_markdown_standup(conn: &Connection, day_key: &str) -> AppResult<String> {
    let day = query_day_overview(conn, day_key)?;
    let events = list_events_for_day(conn, day_key, 15, false)?;
    format_markdown_standup(day_key, &day, &events, true)
}

/// 仅供 MCP 外部工具调用：完全从 `privacy_mode = 'capture'` 会话独立聚合日报与时间窗口事件，绝不混入排除应用的时长/窗口/专注贡献（B3）。
pub fn generate_markdown_standup_capture_only(conn: &Connection, day_key: &str) -> AppResult<String> {
    let day = query_day_overview_capture_only(conn, day_key)?;
    let (day_start, day_end) = local_day_bounds(day_key)?;
    let window_ms: i64 = 15 * 60_000;

    // 仅基于 capture_only 过滤后的会话按实际覆盖的全部 15 分钟窗口分配重叠时长，绝不漏掉跨窗口长会话（B3 / I7-1）
    let mut buckets: BTreeMap<i64, Vec<&SrSessionItem>> = BTreeMap::new();
    for s in &day.sessions {
        if s.stage == "away" {
            continue;
        }
        let s_clamped = s.start_ms.max(day_start);
        let e_clamped = s.end_ms.min(day_end);
        if e_clamped <= s_clamped {
            continue;
        }
        let first_bucket = (s_clamped - day_start) / window_ms;
        let last_bucket = ((e_clamped - 1) - day_start) / window_ms;
        for b in first_bucket..=last_bucket {
            buckets.entry(b).or_default().push(s);
        }
    }

    let mut events: Vec<SrEventItem> = Vec::new();
    for (idx, (b, sess_list)) in buckets.into_iter().enumerate() {
        let w_start = day_start + b * window_ms;
        let w_end = (w_start + window_ms).min(day_end);
        let mut total_ms: i64 = 0;
        let mut focus_ms: i64 = 0;
        let mut app_dur: HashMap<(Option<i64>, String), i64> = HashMap::new();
        let mut stage_dur: HashMap<&str, i64> = HashMap::new();
        let mut subs: Vec<String> = Vec::new();
        for s in &sess_list {
            let dur = (s.end_ms.min(w_end) - s.start_ms.max(w_start)).max(0);
            if dur <= 0 {
                continue;
            }
            total_ms += dur;
            if matches!(s.stage.as_str(), "flow" | "create") {
                focus_ms += dur;
            }
            *stage_dur.entry(s.stage.as_str()).or_insert(0) += dur;
            let app_label = if s.app_name.trim().is_empty() {
                "手动记录".to_string()
            } else {
                s.app_name.clone()
            };
            *app_dur.entry((s.app_id, app_label)).or_insert(0) += dur;
            let sub = if !s.subwindow_name.trim().is_empty() {
                s.subwindow_name.trim()
            } else {
                s.manual_note.as_deref().unwrap_or("").trim()
            };
            if !sub.is_empty() && !subs.iter().any(|x| x == sub) && subs.len() < 4 {
                subs.push(sub.to_string());
            }
        }
        if total_ms <= 0 {
            continue;
        }
        let ((primary_app_id, primary_app_name), _) = app_dur
            .into_iter()
            .max_by_key(|(_, d)| *d)
            .unwrap_or(((None, "活动".into()), 0));
        let stage = stage_dur
            .into_iter()
            .max_by_key(|(_, d)| *d)
            .map(|(st, _)| st.to_string())
            .unwrap_or_else(|| "browse".into());
        let title = if let Some(first_sub) = subs.first() {
            format!("{primary_app_name} · {first_sub}")
        } else {
            primary_app_name.clone()
        };
        let summary = if subs.is_empty() {
            format!("{}（{} 分钟）", primary_app_name, (total_ms / 60_000).max(1))
        } else {
            subs.join(" / ")
        };
        let distract_ms: i64 = sess_list
            .iter()
            .filter(|s| s.stage == "distract")
            .map(|s| (s.end_ms.min(w_end) - s.start_ms.max(w_start)).max(0))
            .sum();
        let focus_pct = ((focus_ms as f64 / total_ms as f64) * 100.0)
            .round()
            .clamp(0.0, 100.0) as i64;
        let distract_pct = ((distract_ms as f64 / total_ms as f64) * 100.0)
            .round()
            .clamp(0.0, 100.0) as i64;
        events.push(SrEventItem {
            id: (idx as i64) + 1,
            day_key: day_key.to_string(),
            window_mins: 15,
            start_ms: w_start,
            end_ms: w_end,
            app_id: primary_app_id,
            app_name: primary_app_name,
            app_icon: None,
            project_id: None,
            project_name: None,
            project_color: None,
            stage,
            category: "work".into(),
            merged_count: 1,
            title,
            summary_md: summary,
            milestone: None,
            focus_pct,
            distract_pct,
            notes: Vec::new(),
            entities: Vec::new(),
            steps: subs,
            call_quote: None,
            frame_ids: Vec::new(),
            frame_paths: Vec::new(),
            model_id: "local".into(),
        });
    }

    format_markdown_standup(day_key, &day, &events, false)
}

fn format_markdown_standup(
    day_key: &str,
    day: &DayOverview,
    events: &[SrEventItem],
    include_keystrokes: bool,
) -> AppResult<String> {
    let fmt_min = |ms: i64| -> String {
        let m = (ms / 60_000).max(0);
        if m >= 60 {
            format!("{}h {}m", m / 60, m % 60)
        } else {
            format!("{m}m")
        }
    };

    let mut md = format!("# 每日屏幕时间复盘 · {day_key}\n\n");
    md.push_str(&format!(
        "- **活跃总时长**：{}（专注率 **{}%**，最长连续心流 {}）\n",
        fmt_min(day.totals.active_ms),
        day.focus_pct.round() as i64,
        fmt_min(day.deep_streak_ms)
    ));
    md.push_str(&format!(
        "- **分期分布**：深度心流 {} · 核心创作 {} · 浏览检索 {} · 分心娱乐 {}\n\n",
        fmt_min(day.totals.flow_ms),
        fmt_min(day.totals.create_ms),
        fmt_min(day.totals.browse_ms),
        fmt_min(day.totals.distract_ms)
    ));

    if !day.projects.is_empty() {
        md.push_str("## 项目投入\n");
        for p in day.projects.iter().take(6) {
            md.push_str(&format!(
                "- **{}**：{}（{:.0}%）\n",
                p.name,
                fmt_min(p.duration_ms),
                p.share_pct
            ));
        }
        md.push('\n');
    }

    md.push_str("## 主要应用 Top 5\n");
    for a in day.top_apps.iter().take(5) {
        if include_keystrokes {
            md.push_str(&format!(
                "- **{}**：{}（{:.0}%，{} 次敲击）\n",
                a.display_name,
                fmt_min(a.duration_ms),
                a.share_pct,
                a.keystrokes
            ));
        } else {
            md.push_str(&format!(
                "- **{}**：{}（{:.0}%）\n",
                a.display_name,
                fmt_min(a.duration_ms),
                a.share_pct
            ));
        }
    }
    md.push('\n');

    if !events.is_empty() {
        md.push_str("## 关键事件时间线\n");
        for ev in events.iter().take(12) {
            let t0 = Local
                .timestamp_millis_opt(ev.start_ms)
                .earliest()
                .map(|d| d.format("%H:%M").to_string())
                .unwrap_or_default();
            let t1 = Local
                .timestamp_millis_opt(ev.end_ms)
                .earliest()
                .map(|d| d.format("%H:%M").to_string())
                .unwrap_or_default();
            md.push_str(&format!("- `{t0}–{t1}` **{}** — {}\n", ev.title, ev.summary_md));
        }
        md.push('\n');
    }

    if !day.drift_triggers.is_empty() {
        md.push_str("## 分心诱因观察\n");
        for d in day.drift_triggers.iter().take(4) {
            md.push_str(&format!(
                "- {} → {}（{} 次，共 {}）\n",
                d.from_app,
                d.to_app,
                d.count,
                fmt_min(d.total_distract_ms)
            ));
        }
    }

    Ok(md)
}

/// 本机屏幕记忆总截帧数（供「在 N 帧记忆中找到 M 帧」视觉召回展示真实分母）。
pub fn count_total_frames(conn: &Connection) -> i64 {
    conn.query_row("SELECT COUNT(*) FROM sr_frames", [], |r| r.get::<_, i64>(0))
        .unwrap_or(0)
}

/// 按指定 ID 顺序批量拉取允许采集且 OCR 就绪的截帧（供跨历史分层采样与流式视觉召回共用）。
pub(crate) fn fetch_frames_by_ids_capture_only(
    conn: &Connection,
    ids: &[i64],
) -> AppResult<Vec<SrFrameItem>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut by_id = HashMap::with_capacity(ids.len());
    for chunk in ids.chunks(200) {
        let placeholders = vec!["?"; chunk.len()].join(",");
        let sql = format!(
            "SELECT f.id, f.ts_ms, f.session_id, f.app_id,
                    a.exe_key, a.display_name, a.icon_rel_path, a.dominant_color,
                    COALESCE(t.subwindow_name, ''), t.domain,
                    f.rel_path, f.width, f.height, f.bytes, f.ocr_text, f.redactions_json, f.kpm,
                    COALESCE(f.starred, 0), COALESCE(f.note, ''),
                    COALESCE(f.ocr_engine, 'system'), f.ocr_confidence, COALESCE(f.ocr_degraded, 0), f.ocr_upgraded_at,
                    COALESCE(f.ocr_status, 'legacy'), f.ocr_error, COALESCE(f.file_rev, 1)
             FROM sr_frames f
             JOIN sr_apps a ON a.id = f.app_id
             LEFT JOIN sr_title_dict t ON t.id = f.title_id
             WHERE f.id IN ({placeholders})
               AND a.privacy_mode = 'capture'
               AND COALESCE(f.ocr_status, 'legacy') IN ('done', 'legacy')"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(chunk.iter()), row_to_frame)?;
        for r in rows {
            let item = r?;
            by_id.insert(item.id, item);
        }
    }
    let mut out = Vec::with_capacity(by_id.len());
    for id in ids {
        if let Some(item) = by_id.remove(id) {
            out.push(item);
        }
    }
    Ok(out)
}

/// 跨全量历史分层采样多样化的背景截帧（排除已命中帧 ID），
/// 覆盖从最新到最早的不同日期/时段并主动错开相邻应用，供视觉记忆召回胶片卷动展示真实分布画面。
pub fn sample_ambient_frames(
    conn: &Connection,
    exclude_ids: &[i64],
    limit: usize,
) -> AppResult<Vec<SrFrameItem>> {
    let want = limit.clamp(1, 48);
    let excl: std::collections::HashSet<i64> = exclude_ids.iter().copied().collect();
    let mut stmt = conn.prepare(
        "SELECT f.id, f.ts_ms, f.app_id
         FROM sr_frames f
         JOIN sr_apps a ON a.id = f.app_id
         WHERE a.privacy_mode = 'capture'
           AND COALESCE(f.ocr_status, 'legacy') IN ('done', 'legacy')
         ORDER BY f.ts_ms DESC, f.id DESC",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?))
    })?;
    let mut pool: Vec<(i64, i64, i64)> = Vec::new();
    for r in rows {
        let row = r?;
        if !excl.contains(&row.0) {
            pool.push(row);
        }
    }
    if pool.is_empty() {
        return Ok(Vec::new());
    }
    let picked_ids: Vec<i64> = if pool.len() <= want {
        pool.into_iter().map(|(id, _, _)| id).collect()
    } else {
        let mut picked = Vec::with_capacity(want);
        let mut recent_apps: [Option<i64>; 2] = [None, None];
        let total = pool.len();
        for i in 0..want {
            let lo = (i * total) / want;
            let hi = (((i + 1) * total) / want).max(lo + 1).min(total);
            let slice = &pool[lo..hi];
            let chosen = slice
                .iter()
                .find(|(_, _, aid)| Some(*aid) != recent_apps[0] && Some(*aid) != recent_apps[1])
                .or_else(|| slice.iter().find(|(_, _, aid)| Some(*aid) != recent_apps[0]))
                .unwrap_or(&slice[0]);
            picked.push(chosen.0);
            recent_apps[1] = recent_apps[0];
            recent_apps[0] = Some(chosen.2);
        }
        picked
    };
    fetch_frames_by_ids_capture_only(conn, &picked_ids)
}

pub(crate) fn extract_recall_terms(question: &str) -> Vec<String> {
    const STOP: &[&str] = &[
        "帮我", "找一下", "找找", "查找", "搜索", "看看", "一下", "那个", "这个", "什么", "哪里",
        "在哪", "今天", "昨天", "刚才", "刚刚", "上午", "下午", "晚上", "照片", "图片", "画面",
        "截图", "屏幕", "记忆", "相关", "关于", "记录", "里面", "我的", "我们", "有没有",
        "find", "search", "show", "photos", "photo", "image", "screen", "screenshot", "the",
        "with", "from", "about", "today", "yesterday", "that", "this", "where", "what",
    ];
    let mut cleaned = question.to_string();
    for phrase in STOP {
        if phrase.chars().count() >= 2 && !phrase.is_ascii() {
            cleaned = cleaned.replace(phrase, " ");
        }
    }
    let mut out = Vec::new();
    for raw in cleaned.split(|c: char| {
        c.is_whitespace()
            || matches!(
                c,
                '，' | '。'
                    | '？'
                    | '！'
                    | '、'
                    | '：'
                    | '；'
                    | ','
                    | '.'
                    | '?'
                    | '!'
                    | ':'
                    | ';'
                    | '/'
                    | '"'
                    | '\''
                    | '（'
                    | '）'
                    | '('
                    | ')'
                    | '的'
                    | '了'
                    | '在'
                    | '里'
                    | '中'
                    | '把'
                    | '被'
                    | '给'
                    | '和'
                    | '与'
                    | '是'
                    | '有'
                    | '吗'
                    | '呢'
                    | '吧'
                    | '我'
                    | '你'
            )
    }) {
        let t = raw.trim();
        let low = t.to_ascii_lowercase();
        if t.chars().count() < 2 || STOP.contains(&low.as_str()) {
            continue;
        }
        if !out.iter().any(|x: &String| x.eq_ignore_ascii_case(t)) {
            out.push(t.to_string());
        }
        if out.len() >= 5 {
            break;
        }
    }
    out
}

/// 对话式问历史（纯本地 FTS5 帧 + 活动片段双路检索，无网络/未配 AI 模型时照样秒答并附溯源缩略图）。
pub fn answer_memory_question(
    conn: &Connection,
    question: &str,
    day_key: Option<&str>,
) -> AppResult<AskMemoryReply> {
    let total_frames = count_total_frames(conn);
    let q = question.trim();
    if q.is_empty() {
        return Ok(AskMemoryReply {
            answer_md: "请输入想回溯的关键词、文件名、网站或应用名。".into(),
            matched_frames: Vec::new(),
            matched_sessions: Vec::new(),
            mode: "local-fts".into(),
            total_frames,
            ambient_frames: sample_ambient_frames(conn, &[], 12).unwrap_or_default(),
        });
    }

    let mut frames = search_frames_fts(conn, q, None, None, false, 12)?;
    let terms = extract_recall_terms(q);
    if frames.is_empty() && !terms.is_empty() {
        let mut seen = std::collections::HashSet::new();
        for term in &terms {
            if let Ok(hits) = search_frames_fts(conn, term, None, None, false, 8) {
                for h in hits {
                    if seen.insert(h.id) {
                        frames.push(h);
                    }
                    if frames.len() >= 12 {
                        break;
                    }
                }
            }
            if frames.len() >= 12 {
                break;
            }
        }
    }

    let end_day = day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(today_day_key);
    let end_date = parse_day_key(&end_day)?;
    let start_date = end_date - Duration::days(6);
    let (lo, _) = local_day_bounds(&start_date.format("%Y-%m-%d").to_string())?;
    let (_, hi) = local_day_bounds(&end_day)?;

    let q_low = q.to_ascii_lowercase();
    let lower_terms: Vec<String> = terms.iter().map(|t| t.to_ascii_lowercase()).collect();
    let sessions: Vec<SrSessionItem> = load_sessions_in_range(conn, lo, hi)?
        .into_iter()
        .filter(|s| {
            let matches_one = |needle: &str| {
                s.app_name.to_ascii_lowercase().contains(needle)
                    || s.subwindow_name.to_ascii_lowercase().contains(needle)
                    || s.raw_title.to_ascii_lowercase().contains(needle)
                    || s.domain
                        .as_deref()
                        .is_some_and(|d| d.to_ascii_lowercase().contains(needle))
                    || s.manual_note
                        .as_deref()
                        .is_some_and(|n| n.to_ascii_lowercase().contains(needle))
            };
            matches_one(&q_low) || lower_terms.iter().any(|t| matches_one(t))
        })
        .rev()
        .take(12)
        .collect();

    // 若 FTS 未直接命中但会话窗口已命中，补充对应时间窗内的真实截帧
    if frames.is_empty() && !sessions.is_empty() {
        let mut seen = std::collections::HashSet::new();
        for s in sessions.iter().take(4) {
            if let Ok(sframes) = list_frames_in_range(conn, s.start_ms, s.end_ms, s.app_id, 3) {
                for f in sframes {
                    if seen.insert(f.id) {
                        frames.push(f);
                    }
                    if frames.len() >= 8 {
                        break;
                    }
                }
            }
            if frames.len() >= 8 {
                break;
            }
        }
    }

    let exclude_ids: Vec<i64> = frames.iter().map(|f| f.id).collect();
    let ambient_frames = sample_ambient_frames(conn, &exclude_ids, 24).unwrap_or_default();

    let mut md = String::new();
    if frames.is_empty() && sessions.is_empty() {
        md.push_str(&format!("在 {total_frames} 帧本地记忆中未检索到与「**{q}**」直接匹配的画面或窗口记录。可以尝试换一个应用名、域名或更简短的关键词。"));
    } else {
        md.push_str(&format!(
            "在 **{total_frames}** 帧本机屏幕记忆中检索到 **{}** 帧相关画面与 **{}** 条窗口片段：\n\n",
            frames.len(),
            sessions.len()
        ));
        for s in sessions.iter().take(5) {
            let when = Local
                .timestamp_millis_opt(s.start_ms)
                .earliest()
                .map(|d| d.format("%m-%d %H:%M").to_string())
                .unwrap_or_default();
            let mins = (s.duration_ms / 60_000).max(1);
            md.push_str(&format!(
                "- `{when}` **{}** · {}（约 {} 分钟）\n",
                s.app_name,
                if s.subwindow_name.is_empty() {
                    "—"
                } else {
                    s.subwindow_name.as_str()
                },
                mins
            ));
        }
    }

    Ok(AskMemoryReply {
        answer_md: md,
        matched_frames: frames,
        matched_sessions: sessions,
        mode: "local-fts".into(),
        total_frames,
        ambient_frames,
    })
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrDayQualityStats {
    pub day_key: String,
    pub total_frames: i64,
    pub text_frames: i64,
    pub high_conf_frames: i64,
    pub upgraded_frames: i64,
    pub low_conf_frames: i64,
}

/// 统计指定日期截帧的 OCR 可信度与升级覆盖概况（供设置页「AI 与识别」三环仪表盘使用）。
pub fn query_day_ocr_quality_stats(
    conn: &Connection,
    day_key: &str,
    low_conf_threshold: f64,
) -> AppResult<OcrDayQualityStats> {
    let (day_start_ms, day_end_ms) = local_day_bounds(day_key)?;
    let threshold = low_conf_threshold.clamp(0.4, 0.95);
    let (total_frames, text_frames, high_conf_frames, upgraded_frames, low_conf_frames): (
        i64,
        i64,
        i64,
        i64,
        i64,
    ) = conn.query_row(
        "SELECT
            COUNT(*),
            COALESCE(SUM(CASE WHEN TRIM(COALESCE(ocr_text, '')) <> '' THEN 1 ELSE 0 END), 0),
            COALESCE(SUM(CASE WHEN TRIM(COALESCE(ocr_text, '')) <> '' AND COALESCE(ocr_degraded, 0) = 0 AND COALESCE(ocr_confidence, 0) >= 0.85 THEN 1 ELSE 0 END), 0),
            COALESCE(SUM(CASE WHEN ocr_upgraded_at IS NOT NULL THEN 1 ELSE 0 END), 0),
            COALESCE(SUM(CASE WHEN TRIM(COALESCE(ocr_text, '')) <> '' AND (COALESCE(ocr_degraded, 0) = 1 OR COALESCE(ocr_confidence, 0) < ?3) THEN 1 ELSE 0 END), 0)
         FROM sr_frames
         WHERE ts_ms >= ?1 AND ts_ms < ?2",
        params![day_start_ms, day_end_ms, threshold],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
    )?;
    Ok(OcrDayQualityStats {
        day_key: day_key.to_string(),
        total_frames,
        text_frames,
        high_conf_frames,
        upgraded_frames,
        low_conf_frames,
    })
}

// ───────────────────────── 单元测试 ─────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::Db;

    #[test]
    fn migration_v10_creates_all_screen_record_tables() {
        let db = Db::open_in_memory().unwrap();
        db.with(|c| {
            let count: i64 = c.query_row(
                "SELECT COUNT(*) FROM sqlite_master
                 WHERE type = 'table' AND name LIKE 'sr_%'",
                [],
                |r| r.get(0),
            )?;
            assert!(count >= 10, "expected >= 10 sr_* tables, got {count}");
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn cross_midnight_session_splits_cleanly_at_local_midnight() {
        let db = Db::open_in_memory().unwrap();
        let (day1_start, day1_end) = local_day_bounds("2026-12-10").unwrap();
        let (day2_start, _) = local_day_bounds("2026-12-11").unwrap();
        assert_eq!(day1_end, day2_start);

        let start = day1_end - 20 * 60_000; // 23:40
        let end = day2_start + 25 * 60_000; // 次日 00:25

        db.with(|c| {
            let app = upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: "code.exe",
                    display_name: "VS Code",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: Some("#007acc"),
                    default_stage: "flow",
                },
            )?;
            record_session_slice(
                c,
                &SessionSliceInput {
                    start_ms: start,
                    end_ms: end,
                    app_id: Some(app.id),
                    title_id: None,
                    stage: "flow",
                    project_id: None,
                    rule_id: None,
                    source: "auto",
                    manual_note: None,
                    keystrokes_delta: 900,
                },
            )?;

            let d1 = query_day_overview(c, "2026-12-10")?;
            let d2 = query_day_overview(c, "2026-12-11")?;
            assert_eq!(d1.totals.flow_ms, 20 * 60_000);
            assert_eq!(d2.totals.flow_ms, 25 * 60_000);
            assert_eq!(d1.total_keystrokes + d2.total_keystrokes, 900);
            assert!(day1_start < start);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn negative_or_zero_duration_is_rejected_safely() {
        assert!(split_across_local_midnights(1000, 1000).is_empty());
        assert!(split_across_local_midnights(2000, 1000).is_empty());
    }

    #[test]
    fn title_dictionary_deduplicates_same_app_and_raw_title() {
        let db = Db::open_in_memory().unwrap();
        db.with(|c| {
            let app = upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: "chrome.exe",
                    display_name: "Chrome",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "browse",
                },
            )?;
            let id1 = upsert_title(
                c,
                &TitleDictParams {
                    app_id: app.id,
                    raw_title: "GitHub - DATO-OCR - Google Chrome",
                    subwindow_name: "GitHub - DATO-OCR",
                    domain: Some("github.com"),
                    file_path: None,
                    git_repo: Some("DATO-OCR"),
                },
            )?;
            let id2 = upsert_title(
                c,
                &TitleDictParams {
                    app_id: app.id,
                    raw_title: "GitHub - DATO-OCR - Google Chrome",
                    subwindow_name: "GitHub - DATO-OCR",
                    domain: Some("github.com"),
                    file_path: None,
                    git_repo: Some("DATO-OCR"),
                },
            )?;
            assert_eq!(id1, id2);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn empty_db_day_week_month_queries_never_nan_or_panic() {
        let db = Db::open_in_memory().unwrap();
        db.with(|c| {
            let day = query_day_overview(c, "2026-12-11")?;
            assert_eq!(day.totals.active_ms, 0);
            assert_eq!(day.focus_pct, 0.0);
            assert_eq!(day.hourly.len(), 24);

            let week = query_week_overview(c, "2026-12-11")?;
            assert_eq!(week.days.len(), 7);
            assert_eq!(week.heatmap.len(), 7 * 24);
            assert_eq!(week.focus_pct, 0.0);

            let month = query_month_overview(c, 2026, 12)?;
            assert_eq!(month.days.len(), 31);
            assert_eq!(month.daily_avg_ms, 0);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn fts5_chinese_and_english_frame_search_and_delete_app_frames_work() {
        let db = Db::open_in_memory().unwrap();
        let (day_start, _) = local_day_bounds("2026-12-11").unwrap();
        db.with(|c| {
            let app = upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: "code.exe",
                    display_name: "VS Code",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: Some("#007acc"),
                    default_stage: "flow",
                },
            )?;
            let tid = upsert_title(
                c,
                &TitleDictParams {
                    app_id: app.id,
                    raw_title: "IslandView.tsx - DATO-OCR",
                    subwindow_name: "IslandView.tsx",
                    domain: None,
                    file_path: Some("IslandView.tsx"),
                    git_repo: Some("DATO-OCR"),
                },
            )?;
            insert_frame(
                c,
                &InsertFrameParams {
                    ts_ms: day_start + 3_600_000,
                    session_id: None,
                    app_id: app.id,
                    title_id: Some(tid),
                    rel_path: "screen_record/2026-12-11/f1.jpg",
                    width: 1920,
                    height: 1080,
                    bytes: 42_000,
                    dhash_hex: &"0".repeat(64),
                    ocr_text: "灵动岛物理弹簧与防抖算法配置",
                    ocr_blocks_json: None,
                    redactions_json: None,
                    kpm: 88,
                    fts_extra: "VS Code IslandView.tsx",
                },
            )?;

            let zh_hits = search_frames_fts(c, "物理弹簧", None, Some("2026-12-11"), false, 10)?;
            assert_eq!(zh_hits.len(), 1);
            let en_hits = search_frames_fts(c, "IslandView", None, None, false, 10)?;
            assert_eq!(en_hits.len(), 1);
            // 验证 starred_only 筛选
            assert!(search_frames_fts(c, "物理弹簧", None, None, true, 10)?.is_empty());
            c.execute("UPDATE sr_frames SET starred = 1 WHERE id = ?1", [zh_hits[0].id])?;
            let starred_hits = search_frames_fts(c, "物理弹簧", None, None, true, 10)?;
            assert_eq!(starred_hits.len(), 1);
            assert!(starred_hits[0].starred);

            // 验证当日 OCR 质量统计
            let q0 = query_day_ocr_quality_stats(c, "2026-12-11", 0.78)?;
            assert_eq!(q0.total_frames, 1);
            assert_eq!(q0.text_frames, 1);
            assert_eq!(q0.low_conf_frames, 1);
            update_frame_ocr(
                c,
                zh_hits[0].id,
                "灵动岛物理弹簧与防抖算法配置",
                "siliconflow:deepseek-ai/DeepSeek-OCR",
                Some(0.95),
                false,
                Some(day_start + 3_610_000),
            )?;
            let q1 = query_day_ocr_quality_stats(c, "2026-12-11", 0.78)?;
            assert_eq!(q1.high_conf_frames, 1);
            assert_eq!(q1.upgraded_frames, 1);
            assert_eq!(q1.low_conf_frames, 0);

            // 验证自然语言问记忆（去停用词拆词召回 + 总帧数统计）
            let recall = answer_memory_question(c, "帮我找一下刚才关于物理弹簧的画面", Some("2026-12-11"))?;
            assert_eq!(recall.total_frames, 1);
            assert_eq!(recall.matched_frames.len(), 1);
            assert!(recall.ambient_frames.is_empty());

            let deleted_paths = delete_app_frames(c, app.id)?;
            assert_eq!(deleted_paths, vec!["screen_record/2026-12-11/f1.jpg"]);
            // 删除全部截图后应用档案仍在，且 FTS5 同步清空
            assert!(get_app_by_key(c, "code.exe")?.is_some());
            assert!(search_frames_fts(c, "物理弹簧", None, None, false, 10)?.is_empty());
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn reclassify_recent_and_calendar_note_sync_work() {
        let db = crate::storage::Db::open_in_memory().unwrap();
        let now = now_ms();
        let start = now - 30 * 60_000;
        let end = now - 10 * 60_000;

        db.with(|c| {
            let app = upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: "chrome.exe",
                    display_name: "Chrome",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "browse",
                },
            )?;
            let tid = upsert_title(
                c,
                &TitleDictParams {
                    app_id: app.id,
                    raw_title: "Rust 教程 - Bilibili",
                    subwindow_name: "Rust 教程 - Bilibili",
                    domain: Some("bilibili.com"),
                    file_path: None,
                    git_repo: None,
                },
            )?;
            let sid = record_session_slice(
                c,
                &SessionSliceInput {
                    start_ms: start,
                    end_ms: end,
                    app_id: Some(app.id),
                    title_id: Some(tid),
                    stage: "distract",
                    project_id: None,
                    rule_id: None,
                    source: "auto",
                    manual_note: None,
                    keystrokes_delta: 0,
                },
            )?
            .unwrap();

            // 创建新规则把 Rust 教程归为创作，验证近 7 天重算立刻生效
            create_rule(
                c,
                &UpsertRuleInput {
                    match_kind: "title".into(),
                    pattern: "Rust 教程".into(),
                    app_id: None,
                    target_stage: Some("create".into()),
                    target_project_id: None,
                    priority: Some(10),
                    origin: Some("user".into()),
                },
            )?;
            let changed = reclassify_recent_sessions(c, 7)?;
            assert_eq!(changed, 1);
            let new_stage: String =
                c.query_row("SELECT stage FROM sr_sessions WHERE id = ?1", [sid], |r| r.get(0))?;
            assert_eq!(new_stage, "create");

            // 验证便签定时提醒自动映射 + 独立日程 CRUD
            c.execute(
                "INSERT INTO notes (id, title, body, color, status, sort_order, created_at, updated_at)
                 VALUES ('n1', '评审会', '下午3点评审', 'blue', 'active', 0, ?1, ?1)",
                [now],
            )?;
            c.execute(
                "INSERT INTO note_triggers (id, note_id, token_key, raw_token, line_preview, kind, fire_at_ms, duration_ms, paused, app_armed_after_leave, status, updated_at)
                 VALUES ('t1', 'n1', 'k1', '@15点', '架构评审会议', 'clock', ?1, 1800000, 0, 0, 'armed', ?2)",
                params![start, now],
            )?;
            let standalone = upsert_calendar_event(
                c,
                &UpsertCalendarEventInput {
                    id: None,
                    title: "深度编码时段".into(),
                    start_ms: start + 3_600_000,
                    end_ms: start + 5_400_000,
                    calendar_name: None,
                    color: Some("#5856d6".into()),
                },
            )?;
            let events = load_calendar_in_range(c, start - 60_000, start + 7_200_000)?;
            assert_eq!(events.len(), 2);
            assert!(events.iter().any(|e| e.source == "note" && e.title == "架构评审会议"));
            assert!(events.iter().any(|e| e.source == "manual" && e.id == standalone.id));
            assert!(delete_calendar_event(c, &standalone.id)?);

            // 验证 apps_summary 返回 total_frames / total_bytes / last_seen_ms / latest_frame_rel_path
            insert_frame(
                c,
                &InsertFrameParams {
                    ts_ms: start + 120_000,
                    session_id: Some(sid),
                    app_id: app.id,
                    title_id: Some(tid),
                    rel_path: "screen_record/2026-12-11/f1.jpg",
                    width: 1920,
                    height: 1080,
                    bytes: 120_000,
                    dhash_hex: "aa",
                    ocr_text: "old",
                    fts_extra: "",
                    ocr_blocks_json: None,
                    redactions_json: None,
                    kpm: 0,
                },
            )?;
            insert_frame(
                c,
                &InsertFrameParams {
                    ts_ms: start + 240_000,
                    session_id: Some(sid),
                    app_id: app.id,
                    title_id: Some(tid),
                    rel_path: "screen_record/2026-12-11/f2.jpg",
                    width: 1920,
                    height: 1080,
                    bytes: 80_000,
                    dhash_hex: "bb",
                    ocr_text: "new",
                    fts_extra: "",
                    ocr_blocks_json: None,
                    redactions_json: None,
                    kpm: 0,
                },
            )?;
            let summaries = query_apps_summary(c, &today_day_key())?;
            assert_eq!(summaries.len(), 1);
            assert_eq!(summaries[0].total_frames, 2);
            assert_eq!(summaries[0].total_bytes, 200_000);
            assert_eq!(summaries[0].last_seen_ms, end);
            assert_eq!(
                summaries[0].latest_frame_rel_path.as_deref(),
                Some("screen_record/2026-12-11/f2.jpg")
            );

            // 验证单帧备注、FTS5 同步与全屏视觉时间线聚合
            let today = today_day_key();
            let snap0 = query_day_frames_page(c, &today, None, "all", true, 100, 0)?;
            assert_eq!(snap0.total_count, 2);
            assert_eq!(snap0.noted_count, 0);
            let newest_id = snap0.frames[0].id;
            assert!(update_frame_note(c, newest_id, "复盘关键架构截图")?);
            let snap1 = query_day_frames_page(c, &today, None, "noted", true, 100, 0)?;
            assert_eq!(snap1.total_count, 2);
            assert_eq!(snap1.noted_count, 1);
            assert_eq!(snap1.frames.len(), 1);
            assert_eq!(snap1.frames[0].note, "复盘关键架构截图");
            let note_hits = search_frames_fts(c, "架构截图", None, None, false, 10)?;
            assert_eq!(note_hits.len(), 1);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn stage4_double_backfill_no_doubling_union_totals_and_edit_carves_splits() {
        let db = crate::storage::Db::open_in_memory().unwrap();
        let dk = "2026-12-10";
        let (day_start, day_end) = local_day_bounds(dk).unwrap();
        let t10 = day_start + 10 * 3_600_000;
        let t11 = day_start + 11 * 3_600_000;
        let t10_30 = day_start + 10 * 3_600_000 + 30 * 60_000;

        db.with(|c| {
            // 1. 同一区间用默认 fill_gaps_only 补录两次：第二次被拒且总活跃时长不翻倍（P1-07）
            let first_ids = insert_manual_session_multi(
                c,
                &ManualSessionInput {
                    start_ms: t10,
                    end_ms: t11,
                    stage: "flow".into(),
                    project_id: None,
                    note: "深度阅读".into(),
                    manual_tag: Some("study".into()),
                    conflict_policy: None,
                },
            )?;
            assert_eq!(first_ids.len(), 1);
            let second_res = insert_manual_session_multi(
                c,
                &ManualSessionInput {
                    start_ms: t10,
                    end_ms: t11,
                    stage: "flow".into(),
                    project_id: None,
                    note: "重复补录".into(),
                    manual_tag: None,
                    conflict_policy: Some("fill_gaps_only".into()),
                },
            );
            assert!(second_res.is_err(), "double backfill in fill_gaps_only must not add extra time");
            let ov1 = query_day_overview(c, dk)?;
            assert_eq!(ov1.totals.active_ms, 3_600_000);
            assert_eq!(ov1.totals.flow_ms, 3_600_000);

            // 2. 即使显式 keep_both 产生重叠段，日/周/月统计仍严格按并集计算不翻倍（P1-07 / D4）
            insert_manual_session_multi(
                c,
                &ManualSessionInput {
                    start_ms: t10_30,
                    end_ms: t11 + 30 * 60_000,
                    stage: "distract".into(),
                    project_id: None,
                    note: "叠加测试".into(),
                    manual_tag: None,
                    conflict_policy: Some("keep_both".into()),
                },
            )?;
            let ov2 = query_day_overview(c, dk)?;
            // 并集 [10:00..11:30) = 90 分钟；重叠段 [10:30..11:00) flow 优先于 distract
            assert_eq!(ov2.totals.active_ms, 90 * 60_000);
            assert_eq!(ov2.totals.flow_ms, 60 * 60_000);
            assert_eq!(ov2.totals.distract_ms, 30 * 60_000);
            assert!(ov2.focus_pct <= 100.0);

            let wk = query_week_overview(c, dk)?;
            assert_eq!(wk.totals.active_ms, 90 * 60_000);
            let mo = query_month_overview(c, 2026, 12)?;
            assert_eq!(mo.totals.active_ms, 90 * 60_000);

            // 3. 编辑已有手动记录跨午夜：自动切分为两日切片且在 SAVEPOINT 内原子生效（P1-07）
            let edit_id = insert_manual_session(
                c,
                &ManualSessionInput {
                    start_ms: day_end - 60 * 60_000,
                    end_ms: day_end - 30 * 60_000,
                    stage: "create".into(),
                    project_id: None,
                    note: "夜间写作".into(),
                    manual_tag: None,
                    conflict_policy: Some("fill_gaps_only".into()),
                },
            )?;
            let updated = update_manual_session(
                c,
                &UpdateManualSessionInput {
                    session_id: edit_id,
                    start_ms: Some(day_end - 30 * 60_000),
                    end_ms: Some(day_end + 30 * 60_000),
                    stage: None,
                    project_id: None,
                    note: Some("跨午夜写作".into()),
                    manual_tag: None,
                    conflict_policy: Some("fill_gaps_only".into()),
                },
            )?;
            assert!(updated);
            let count_night: i64 = c.query_row(
                "SELECT COUNT(*) FROM sr_sessions WHERE manual_note = '跨午夜写作'",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(count_night, 2, "cross-midnight manual edit must split into 2 daily slices");
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn stage4_tri_state_patch_deserialization_and_db_roundtrip() {
        // 1. 缺省 vs 显式 null vs 赋值三态反序列化（P1-08）
        let omitted: UpdateAppConfigInput =
            serde_json::from_str(r#"{"appId": 1, "customEnabled": true}"#).unwrap();
        assert_eq!(omitted.custom_interval_s, None);
        assert_eq!(omitted.custom_target_kb, None);

        let cleared: UpdateAppConfigInput =
            serde_json::from_str(r#"{"appId": 1, "customIntervalS": null}"#).unwrap();
        assert_eq!(cleared.custom_interval_s, Some(None));
        assert_eq!(cleared.custom_target_kb, None);

        let assigned: UpdateAppConfigInput =
            serde_json::from_str(r#"{"appId": 1, "customIntervalS": 15, "customTargetKb": 240}"#)
                .unwrap();
        assert_eq!(assigned.custom_interval_s, Some(Some(15)));
        assert_eq!(assigned.custom_target_kb, Some(Some(240)));

        let man_clear: UpdateManualSessionInput =
            serde_json::from_str(r#"{"sessionId": 9, "projectId": null}"#).unwrap();
        assert_eq!(man_clear.project_id, Some(None));
        assert_eq!(man_clear.manual_tag, None);

        // 2. DB 端到端往返：赋值 -> 缺省不覆盖 -> null 清空
        let db = crate::storage::Db::open_in_memory().unwrap();
        db.with(|c| {
            let app = upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: "code.exe",
                    display_name: "VS Code",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "flow",
                },
            )?;
            let a1 = update_app_config(
                c,
                &UpdateAppConfigInput {
                    app_id: app.id,
                    default_stage: None,
                    privacy_mode: None,
                    custom_enabled: Some(true),
                    custom_interval_s: Some(Some(15)),
                    custom_target_kb: Some(Some(240)),
                },
            )?;
            assert_eq!(a1.custom_interval_s, Some(15));
            assert_eq!(a1.custom_target_kb, Some(240));

            // 仅清空 custom_interval_s，缺省的 custom_target_kb 必须保持 240
            let a2 = update_app_config(
                c,
                &UpdateAppConfigInput {
                    app_id: app.id,
                    default_stage: None,
                    privacy_mode: None,
                    custom_enabled: None,
                    custom_interval_s: Some(None),
                    custom_target_kb: None,
                },
            )?;
            assert_eq!(a2.custom_interval_s, None);
            assert_eq!(a2.custom_target_kb, Some(240));

            // reclassify_session 三态：赋值 -> 缺省保留 -> Some(None) 清空
            let proj = upsert_project(
                c,
                &UpsertProjectInput {
                    id: Some("p-alpha".into()),
                    group_name: "Work".into(),
                    name: "Alpha".into(),
                    color: "#2f6fe4".into(),
                    repo_patterns: vec!["alpha".into()],
                },
            )?;
            let (ds, _) = local_day_bounds("2026-12-10")?;
            let sid = record_session_slice(
                c,
                &SessionSliceInput {
                    start_ms: ds + 3_600_000,
                    end_ms: ds + 3_720_000,
                    app_id: Some(app.id),
                    title_id: None,
                    stage: "browse",
                    project_id: None,
                    rule_id: None,
                    source: "auto",
                    manual_note: None,
                    keystrokes_delta: 0,
                },
            )?
            .unwrap();
            assert!(reclassify_session(c, sid, Some("flow"), Some(Some(&proj.id)))?);
            assert!(reclassify_session(c, sid, Some("create"), None)?);
            let (st1, pid1): (String, Option<String>) = c.query_row(
                "SELECT stage, project_id FROM sr_sessions WHERE id = ?1",
                [sid],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            assert_eq!(st1, "create");
            assert_eq!(pid1.as_deref(), Some("p-alpha"));

            assert!(reclassify_session(c, sid, None, Some(None))?);
            let pid2: Option<String> = c.query_row(
                "SELECT project_id FROM sr_sessions WHERE id = ?1",
                [sid],
                |r| r.get(0),
            )?;
            assert_eq!(pid2, None);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn stage4_manual_override_priority_survives_rule_reclassification() {
        let db = crate::storage::Db::open_in_memory().unwrap();
        let now = now_ms();
        db.with(|c| {
            let app = upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: "chrome.exe",
                    display_name: "Chrome",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "browse",
                },
            )?;
            let tid = upsert_title(
                c,
                &TitleDictParams {
                    app_id: app.id,
                    raw_title: "Daily News - Google Chrome",
                    subwindow_name: "Daily News",
                    domain: None,
                    file_path: None,
                    git_repo: None,
                },
            )?;
            let sid_override = record_session_slice_with_merge(
                c,
                &SessionSliceInput {
                    start_ms: now - 600_000,
                    end_ms: now - 480_000,
                    app_id: Some(app.id),
                    title_id: Some(tid),
                    stage: "browse",
                    project_id: None,
                    rule_id: None,
                    source: "auto",
                    manual_note: None,
                    keystrokes_delta: 0,
                },
                false,
            )?
            .unwrap();
            let sid_auto = record_session_slice_with_merge(
                c,
                &SessionSliceInput {
                    start_ms: now - 300_000,
                    end_ms: now - 180_000,
                    app_id: Some(app.id),
                    title_id: Some(tid),
                    stage: "browse",
                    project_id: None,
                    rule_id: None,
                    source: "auto",
                    manual_note: None,
                    keystrokes_delta: 0,
                },
                false,
            )?
            .unwrap();

            // 人工纠偏第一条会话为 flow
            assert!(reclassify_session(c, sid_override, Some("flow"), None)?);

            // 新建规则把 Daily News 归为 distract 并重算近 7 天
            create_rule(
                c,
                &UpsertRuleInput {
                    match_kind: "title".into(),
                    pattern: "daily news".into(),
                    app_id: None,
                    target_stage: Some("distract".into()),
                    target_project_id: None,
                    priority: Some(10),
                    origin: Some("user".into()),
                },
            )?;
            let changed = reclassify_recent_sessions(c, 7)?;
            assert_eq!(changed, 1, "only non-overridden auto session should be updated");

            let st_override: String = c.query_row(
                "SELECT stage FROM sr_sessions WHERE id = ?1",
                [sid_override],
                |r| r.get(0),
            )?;
            let st_auto: String = c.query_row(
                "SELECT stage FROM sr_sessions WHERE id = ?1",
                [sid_auto],
                |r| r.get(0),
            )?;
            assert_eq!(st_override, "flow", "manual_override must survive rule recompute (D4)");
            assert_eq!(st_auto, "distract");
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn stage4_dst_25h_split_dominant_stage_and_natural_month_top_apps() {
        // 1. 25 小时跨度不再被硬截断为 24 小时（P2-10）
        let (ds, _) = local_day_bounds("2026-11-01").unwrap();
        let slices = split_across_local_midnights(ds, ds + 25 * 3_600_000);
        let total_span: i64 = slices.iter().map(|(a, b)| b - a).sum();
        assert_eq!(total_span, 25 * 3_600_000);

        // 2. 日/月主导阶段按累计时长最大者，而非首段；自然月 top_apps 不混入上月（P2-10 / D5）
        let db = crate::storage::Db::open_in_memory().unwrap();
        db.with(|c| {
            let app_dec = upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: "chrome.exe",
                    display_name: "Chrome",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "browse",
                },
            )?;
            let app_nov = upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: "novonly.exe",
                    display_name: "NovOnly",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "flow",
                },
            )?;
            let (nov28, _) = local_day_bounds("2026-11-28")?;
            let (dec01, _) = local_day_bounds("2026-12-01")?;
            // 11 月 28 日的会话（落在近 30 天内，但不在 12 月自然月内）
            record_session_slice_with_merge(
                c,
                &SessionSliceInput {
                    start_ms: nov28 + 3_600_000,
                    end_ms: nov28 + 2 * 3_600_000,
                    app_id: Some(app_nov.id),
                    title_id: None,
                    stage: "flow",
                    project_id: None,
                    rule_id: None,
                    source: "auto",
                    manual_note: None,
                    keystrokes_delta: 0,
                },
                false,
            )?;
            // 12 月 1 日：Chrome 先 5 分钟 browse，再 45 分钟 flow
            record_session_slice_with_merge(
                c,
                &SessionSliceInput {
                    start_ms: dec01 + 9 * 3_600_000,
                    end_ms: dec01 + 9 * 3_600_000 + 5 * 60_000,
                    app_id: Some(app_dec.id),
                    title_id: None,
                    stage: "browse",
                    project_id: None,
                    rule_id: None,
                    source: "auto",
                    manual_note: None,
                    keystrokes_delta: 0,
                },
                false,
            )?;
            record_session_slice_with_merge(
                c,
                &SessionSliceInput {
                    start_ms: dec01 + 10 * 3_600_000,
                    end_ms: dec01 + 10 * 3_600_000 + 45 * 60_000,
                    app_id: Some(app_dec.id),
                    title_id: None,
                    stage: "flow",
                    project_id: None,
                    rule_id: None,
                    source: "auto",
                    manual_note: None,
                    keystrokes_delta: 0,
                },
                false,
            )?;

            let day_ov = query_day_overview(c, "2026-12-01")?;
            assert_eq!(day_ov.top_apps.len(), 1);
            assert_eq!(day_ov.top_apps[0].stage, "flow", "dominant stage must reflect max duration, not first segment");

            let month_ov = query_month_overview(c, 2026, 12)?;
            assert_eq!(month_ov.top_apps.len(), 1, "natural month top_apps must exclude November sessions");
            assert_eq!(month_ov.top_apps[0].exe_key, "chrome.exe");
            assert_eq!(month_ov.top_apps[0].stage, "flow");
            assert_eq!(month_ov.top_apps[0].duration_ms, 50 * 60_000);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn stage4_r2_b7_48h_contiguous_union_week_month_day_parity_and_over26h_reject() {
        let db = crate::storage::Db::open_in_memory().unwrap();
        db.with(|c| {
            let app = upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: "code.exe",
                    display_name: "VS Code",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "flow",
                },
            )?;

            // 1. 连续两整天（24h + 24h = 48h）同阶段会话在周/月并集消解后合并为单段 48h：
            //    无上限切分后必须严格满足 week/month 总计 == 每日之和 == 独立日统计 == 小时桶之和（B7）
            let (d1_s, d1_e) = local_day_bounds("2026-12-10")?;
            let (d2_s, d2_e) = local_day_bounds("2026-12-11")?;
            assert_eq!(d1_e, d2_s);
            let expected_d1 = d1_e - d1_s;
            let expected_d2 = d2_e - d2_s;
            let expected_48h = expected_d1 + expected_d2;

            c.execute(
                "INSERT INTO sr_sessions (start_ms, end_ms, app_id, stage, source, keystrokes, brief_glance)
                 VALUES (?1, ?2, ?3, 'flow', 'auto', 0, 0),
                        (?4, ?5, ?3, 'flow', 'auto', 0, 0)",
                params![d1_s, d1_e, app.id, d2_s, d2_e],
            )?;

            let day1 = query_day_overview(c, "2026-12-10")?;
            let day2 = query_day_overview(c, "2026-12-11")?;
            assert_eq!(day1.totals.active_ms, expected_d1);
            assert_eq!(day2.totals.active_ms, expected_d2);

            let week = query_week_overview(c, "2026-12-11")?;
            assert_eq!(week.totals.active_ms, expected_48h, "week total must be full 48h");
            let week_days_sum: i64 = week.days.iter().map(|d| d.totals.active_ms).sum();
            assert_eq!(week_days_sum, expected_48h, "sum of week.days must equal 48h without 26h truncation");
            let week_heat_sum: i64 = week.heatmap.iter().map(|h| h.active_ms).sum();
            assert_eq!(week_heat_sum, expected_48h, "sum of week hourly heatmap must equal 48h");
            let w_d1 = week.days.iter().find(|d| d.day_key == "2026-12-10").unwrap();
            let w_d2 = week.days.iter().find(|d| d.day_key == "2026-12-11").unwrap();
            assert_eq!(w_d1.totals.active_ms, day1.totals.active_ms);
            assert_eq!(w_d2.totals.active_ms, day2.totals.active_ms);

            let month = query_month_overview(c, 2026, 12)?;
            assert_eq!(month.totals.active_ms, expected_48h, "month total must be full 48h");
            let month_days_sum: i64 = month.days.iter().map(|d| d.totals.active_ms).sum();
            assert_eq!(month_days_sum, expected_48h, "sum of month.days must equal 48h without 26h truncation");
            let m_d1 = month.days.iter().find(|d| d.day_key == "2026-12-10").unwrap();
            let m_d2 = month.days.iter().find(|d| d.day_key == "2026-12-11").unwrap();
            assert_eq!(m_d1.totals.active_ms, day1.totals.active_ms);
            assert_eq!(m_d2.totals.active_ms, day2.totals.active_ms);

            // 2. >26h 手动补录在写入前立即拒绝，绝不先裁剪已有 away 段（B7）
            let (d5_s, _) = local_day_bounds("2026-12-15")?;
            c.execute(
                "INSERT INTO sr_sessions (start_ms, end_ms, stage, source, keystrokes, brief_glance)
                 VALUES (?1, ?2, 'away', 'away', 0, 0)",
                params![d5_s + 3_600_000, d5_s + 3 * 3_600_000],
            )?;
            let away_id = c.last_insert_rowid();

            let err = insert_manual_session_multi(
                c,
                &ManualSessionInput {
                    start_ms: d5_s,
                    end_ms: d5_s + 27 * 3_600_000,
                    stage: "flow".into(),
                    project_id: None,
                    note: "超长补录".into(),
                    manual_tag: None,
                    conflict_policy: Some("keep_both".into()),
                },
            );
            assert!(err.is_err(), ">26h manual insert must be rejected before carving away");
            let away_bounds: (i64, i64) = c.query_row(
                "SELECT start_ms, end_ms FROM sr_sessions WHERE id = ?1",
                [away_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            assert_eq!(
                away_bounds,
                (d5_s + 3_600_000, d5_s + 3 * 3_600_000),
                "existing away session must remain untouched when >26h manual insert fails"
            );

            // 3. >26h 手动编辑同样在裁剪 away 前拒绝，且原手动记录与 away 均保持完整（B7）
            let man_id = insert_manual_session(
                c,
                &ManualSessionInput {
                    start_ms: d5_s + 6 * 3_600_000,
                    end_ms: d5_s + 7 * 3_600_000,
                    stage: "flow".into(),
                    project_id: None,
                    note: "原始补录".into(),
                    manual_tag: None,
                    conflict_policy: Some("keep_both".into()),
                },
            )?;
            let upd_err = update_manual_session(
                c,
                &UpdateManualSessionInput {
                    session_id: man_id,
                    start_ms: Some(d5_s),
                    end_ms: Some(d5_s + 27 * 3_600_000),
                    stage: None,
                    project_id: None,
                    note: None,
                    manual_tag: None,
                    conflict_policy: Some("keep_both".into()),
                },
            );
            assert!(upd_err.is_err(), ">26h manual update must be rejected before carving away");
            let man_bounds: (i64, i64) = c.query_row(
                "SELECT start_ms, end_ms FROM sr_sessions WHERE id = ?1",
                [man_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            assert_eq!(man_bounds, (d5_s + 6 * 3_600_000, d5_s + 7 * 3_600_000));
            let away_after_upd: (i64, i64) = c.query_row(
                "SELECT start_ms, end_ms FROM sr_sessions WHERE id = ?1",
                [away_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            assert_eq!(away_after_upd, (d5_s + 3_600_000, d5_s + 3 * 3_600_000));
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn stage5_p207_3001_frames_pagination_even_sampling_and_old_history_total_frames() {
        let db = Db::open_in_memory().unwrap();
        let day_key = "2026-12-10";
        let (day_start, day_end) = local_day_bounds(day_key).unwrap();
        let old_day_key = "2026-09-01";
        let (old_start, _) = local_day_bounds(old_day_key).unwrap();

        db.with(|c| {
            let app = upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: "code.exe",
                    display_name: "VS Code",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "flow",
                },
            )?;
            let old_app = upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: "legacy.exe",
                    display_name: "Legacy App",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "browse",
                },
            )?;

            // 1. 单日插入 3001 帧（含同毫秒帧），验证分页可达首尾且 0 漏行 0 重复
            let tx = c.unchecked_transaction()?;
            let mut inserted_ids = Vec::with_capacity(3001);
            for i in 0..3001i64 {
                let ts = day_start + 1_000 + (i / 2) * 10_000;
                tx.execute(
                    "INSERT INTO sr_frames (ts_ms, app_id, rel_path, width, height, bytes, dhash_hex, ocr_text)
                     VALUES (?1, ?2, ?3, 100, 100, 1000, '00', '')",
                    params![ts, app.id, format!("f_{i}.webp")],
                )?;
                inserted_ids.push(tx.last_insert_rowid());
            }
            // 仅在 100 天前有一帧的旧应用（month_frames=0, today_frames=0, total_frames=1）
            tx.execute(
                "INSERT INTO sr_frames (ts_ms, app_id, rel_path, width, height, bytes, dhash_hex, ocr_text)
                 VALUES (?1, ?2, 'legacy_old.webp', 100, 100, 500, '00', '')",
                params![old_start + 60_000, old_app.id],
            )?;
            tx.commit()?;

            let mut paged_ids = Vec::new();
            let mut offset = 0i64;
            loop {
                let page = query_day_frames_page(c, day_key, Some(app.id), "all", false, 240, offset)?;
                assert_eq!(page.matched_count, 3001);
                paged_ids.extend(page.frames.iter().map(|f| f.id));
                offset += page.frames.len() as i64;
                if !page.has_more {
                    break;
                }
                assert!(!page.frames.is_empty());
            }
            assert_eq!(paged_ids.len(), 3001, "pagination must visit all 3001 frames");
            assert_eq!(paged_ids.first().copied(), inserted_ids.first().copied());
            assert_eq!(paged_ids.last().copied(), inserted_ids.last().copied());
            let unique: std::collections::HashSet<i64> = paged_ids.iter().copied().collect();
            assert_eq!(unique.len(), 3001, "pagination must produce 0 duplicates");

            // 2. 回放 800 帧均匀采样必须包含首帧与第 3001 帧，且单调递增
            let sampled = list_frames_in_range_sampled(c, day_start, day_end, Some(app.id), 800)?;
            assert_eq!(sampled.len(), 800);
            assert_eq!(sampled.first().map(|f| f.id), inserted_ids.first().copied());
            assert_eq!(sampled.last().map(|f| f.id), inserted_ids.last().copied());
            assert!(sampled.windows(2).all(|w| (w[0].ts_ms, w[0].id) < (w[1].ts_ms, w[1].id)));

            // 3. GIF 180 帧均匀采样工具验证
            let gif_idx = evenly_sample_indices(500, 180);
            assert_eq!(gif_idx.len(), 180);
            assert_eq!(gif_idx.first().copied(), Some(0));
            assert_eq!(gif_idx.last().copied(), Some(499));
            assert!(gif_idx.windows(2).all(|w| w[0] < w[1]));

            // 4. 仅有 30 天之前历史帧的应用：total_frames 必须为 1，避免误禁用全部删除按钮
            let detail = query_app_detail(c, old_app.id, day_key, 30)?;
            assert_eq!(detail.today_frames, 0);
            assert_eq!(detail.month_frames, 0);
            assert_eq!(detail.total_frames, 1);

            // B3：验证 3001 帧详情返回的是「最近 600 帧」（第 2402–3001 帧，下标 2401..=3000）且按升序排列，默认末帧即第 3001 帧
            let active_detail = query_app_detail(c, app.id, day_key, 1)?;
            assert_eq!(active_detail.frames.len(), 600);
            assert_eq!(active_detail.frames.first().map(|f| f.id), Some(inserted_ids[2401]));
            assert_eq!(active_detail.frames.last().map(|f| f.id), Some(inserted_ids[3000]));
            assert!(active_detail
                .frames
                .windows(2)
                .all(|w| (w[0].ts_ms, w[0].id) < (w[1].ts_ms, w[1].id)));
            assert_eq!(active_detail.range_total_frames, 3001);
            assert_eq!(active_detail.total_frames, 3001);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn stage5_r2_b8_week_top_apps_untruncated_cross_stage_delta_and_sankey_total() {
        let db = Db::open_in_memory().unwrap();
        let end_day = "2026-12-14";
        let prev_day = "2026-12-05"; // 上一个 7 日周期（12-01..12-07）内
        let (cur_s, _) = local_day_bounds(end_day).unwrap();
        let (prev_s, _) = local_day_bounds(prev_day).unwrap();

        db.with(|c| {
            let mk_app = |exe: &str, name: &str, stage: &str| -> AppResult<i64> {
                Ok(upsert_app(
                    c,
                    &UpsertAppParams {
                        exe_key: exe,
                        display_name: name,
                        exe_path: None,
                        icon_rel_path: None,
                        dominant_color: None,
                        default_stage: stage,
                    },
                )?
                .id)
            };

            let mut cursor = cur_s + 3_600_000;
            let add_sess = |aid: i64, start: i64, mins: i64, stage: &str| -> AppResult<i64> {
                let end = start + mins * 60_000;
                c.execute(
                    "INSERT INTO sr_sessions (start_ms, end_ms, app_id, stage, source, keystrokes, brief_glance)
                     VALUES (?1, ?2, ?3, ?4, 'auto', 0, 0)",
                    params![start, end, aid, stage],
                )?;
                Ok(end)
            };

            // 6 个 flow 大户（40–45m）与 6 个 browse 大户（40–45m）
            for i in 0..6i64 {
                let f_id = mk_app(&format!("flow_{i}.exe"), &format!("Flow {i}"), "flow")?;
                cursor = add_sess(f_id, cursor, 45 - i, "flow")?;
                let b_id = mk_app(&format!("browse_{i}.exe"), &format!("Browse {i}"), "browse")?;
                cursor = add_sess(b_id, cursor, 45 - i, "browse")?;
            }

            // AppCross：在 flow 排第 7（35m）、在 browse 排第 7（35m），两处均被 treemap truncate(6) 截断，
            // 但合计 70m 应稳居 top_apps 第 1 名！（B8）
            let cross_id = mk_app("cross.exe", "AppCross", "flow")?;
            cursor = add_sess(cross_id, cursor, 35, "flow")?;
            cursor = add_sess(cross_id, cursor, 35, "browse")?;

            // AppShift：上期仅 browse 60m、本期仅 flow 60m，跨分期转移但总时长不变 -> delta_ms 必须为 0（B8）
            let shift_id = mk_app("shift.exe", "AppShift", "flow")?;
            let _ = add_sess(shift_id, prev_s + 3_600_000, 60, "browse")?;
            let _ = add_sess(shift_id, cursor, 60, "flow")?;

            let wk = query_week_overview(c, end_day)?;
            // 确认 AppCross 确实被截断出 treemap 前 6，却在 top_apps 中排名第 1
            let in_treemap = wk
                .treemap
                .iter()
                .flat_map(|g| g.apps.iter())
                .any(|a| a.app_id == cross_id);
            assert!(!in_treemap, "AppCross is 7th in both stages so treemap(6) drops it");
            assert_eq!(wk.top_apps[0].app_id, cross_id);
            assert_eq!(wk.top_apps[0].duration_ms, 70 * 60_000);

            // 确认 AppShift 跨分期转移环比为 0
            let shift_row = wk
                .top_apps
                .iter()
                .find(|a| a.app_id == shift_id)
                .expect("AppShift must be in top_apps");
            assert_eq!(shift_row.duration_ms, 60 * 60_000);
            assert_eq!(shift_row.delta_ms, 0, "cross-stage transfer with identical duration must have 0 delta");

            // 确认 sankey_total_ms 为未截断全量总和（>= 已截断的 sankey_links 之和）
            let expected_total_mins: i64 = (0..6).map(|i| 2 * (45 - i)).sum::<i64>() + 70 + 60;
            assert_eq!(wk.sankey_total_ms, expected_total_mins * 60_000);
            let links_sum: i64 = wk.sankey_links.iter().map(|l| l.duration_ms).sum();
            assert!(wk.sankey_total_ms >= links_sum);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn sidebar_summary_single_pass_matches_stage_totals_and_projects_exactly() {
        let db = Db::open_in_memory().unwrap();
        let day_key = "2026-06-15";
        let (day_s, day_e) = local_day_bounds(day_key).unwrap();

        db.with(|c| {
            let app = upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: "code.exe",
                    display_name: "VS Code",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "flow",
                },
            )?;
            let proj = upsert_project(
                c,
                &UpsertProjectInput {
                    id: Some("proj-alpha".into()),
                    group_name: "工作".into(),
                    name: "Alpha".into(),
                    color: "#5856d6".into(),
                    repo_patterns: vec!["alpha".into()],
                },
            )?;

            // 1) 跨前一日午夜切入的 flow 会话（应裁剪至 day_s）
            c.execute(
                "INSERT INTO sr_sessions (start_ms, end_ms, app_id, stage, project_id, source, keystrokes, brief_glance)
                 VALUES (?1, ?2, ?3, 'flow', ?4, 'auto', 10, 0)",
                params![day_s - 300_000, day_s + 600_000, app.id, proj.id],
            )?;
            // 2) 与 flow 部分重叠的 create 会话（测试并集去重优先级）
            c.execute(
                "INSERT INTO sr_sessions (start_ms, end_ms, app_id, stage, project_id, source, keystrokes, brief_glance)
                 VALUES (?1, ?2, ?3, 'create', NULL, 'auto', 0, 0)",
                params![day_s + 300_000, day_s + 900_000, app.id],
            )?;
            // 3) 短暂一瞥（< BRIEF_GLANCE_MS，未归属项目，不应计入 unassigned_count）
            c.execute(
                "INSERT INTO sr_sessions (start_ms, end_ms, app_id, stage, project_id, source, keystrokes, brief_glance)
                 VALUES (?1, ?2, ?3, 'browse', NULL, 'auto', 0, 1)",
                params![day_s + 1_000_000, day_s + 1_000_000 + BRIEF_GLANCE_MS - 1_000, app.id],
            )?;
            // 4) 离开时段（away 计入 totals.away_ms，但不计入项目或 unassigned_count）
            c.execute(
                "INSERT INTO sr_sessions (start_ms, end_ms, app_id, stage, project_id, source, keystrokes, brief_glance)
                 VALUES (?1, ?2, NULL, 'away', NULL, 'away', 0, 0)",
                params![day_s + 1_500_000, day_s + 2_100_000],
            )?;
            // 5) 跨次日午夜截断的未归类 distract 会话（应计入 unassigned_count）
            c.execute(
                "INSERT INTO sr_sessions (start_ms, end_ms, app_id, stage, project_id, source, keystrokes, brief_glance)
                 VALUES (?1, ?2, ?3, 'distract', NULL, 'auto', 0, 0)",
                params![day_e - 120_000, day_e + 120_000, app.id],
            )?;
            // 6) 插入两帧测试 frame_bytes 汇总与缓存覆写
            c.execute(
                "INSERT INTO sr_frames (ts_ms, app_id, rel_path, width, height, bytes, dhash_hex, ocr_text)
                 VALUES (?1, ?2, 'f1.jpg', 100, 100, 12345, '00', ''), (?3, ?2, 'f2.jpg', 100, 100, 54321, '01', '')",
                params![day_s + 10_000, app.id, day_s + 20_000],
            )?;

            let expected_totals = stage_totals_in_range(c, day_s, day_e)?;
            let uncached = query_sidebar_summary(c, day_key, Some("VS Code".into()), Some("flow".into()), true, false, false)?;
            assert_eq!(uncached.totals.flow_ms, expected_totals.flow_ms);
            assert_eq!(uncached.totals.create_ms, expected_totals.create_ms);
            assert_eq!(uncached.totals.browse_ms, expected_totals.browse_ms);
            assert_eq!(uncached.totals.distract_ms, expected_totals.distract_ms);
            assert_eq!(uncached.totals.away_ms, expected_totals.away_ms);
            assert_eq!(uncached.totals.active_ms, expected_totals.active_ms);
            assert_eq!(uncached.unassigned_count, 2); // #2 (create) + #5 (distract); #3 (< BRIEF_GLANCE_MS) & #4 (away) excluded
            assert_eq!(uncached.frame_bytes, 66_666);
            assert_eq!(uncached.projects.len(), 1);
            assert_eq!(uncached.projects[0].today_ms, 600_000);

            let cached = query_sidebar_summary_with_frame_bytes(
                c,
                day_key,
                Some("VS Code".into()),
                Some("flow".into()),
                true,
                false,
                false,
                Some(66_666),
            )?;
            assert_eq!(cached.frame_bytes, 66_666);
            assert_eq!(cached.totals.active_ms, uncached.totals.active_ms);
            assert_eq!(cached.unassigned_count, uncached.unassigned_count);
            assert_eq!(cached.projects[0].today_ms, uncached.projects[0].today_ms);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn search_frames_relaxed_or_and_symbol_like_fallback() {
        let db = crate::storage::Db::open_in_memory().unwrap();
        let day_key = "2026-12-20";
        let (day_s, _) = local_day_bounds(day_key).unwrap();
        db.with(|c| {
            let app = upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: "code.exe",
                    display_name: "VS Code",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "flow",
                },
            )?;
            let f1 = insert_frame(
                c,
                &InsertFrameParams {
                    ts_ms: day_s + 60_000,
                    session_id: None,
                    app_id: app.id,
                    title_id: None,
                    rel_path: "a.jpg",
                    width: 100,
                    height: 100,
                    bytes: 100,
                    dhash_hex: "01",
                    ocr_text: "灵动岛样式调整 #ff6b00",
                    fts_extra: "",
                    ocr_blocks_json: None,
                    redactions_json: Some("[]"),
                    kpm: 0,
                },
            )?;
            let _f2 = insert_frame(
                c,
                &InsertFrameParams {
                    ts_ms: day_s + 120_000,
                    session_id: None,
                    app_id: app.id,
                    title_id: None,
                    rel_path: "b.jpg",
                    width: 100,
                    height: 100,
                    bytes: 100,
                    dhash_hex: "02",
                    ocr_text: "普通终端输出",
                    fts_extra: "",
                    ocr_blocks_json: None,
                    redactions_json: Some("[]"),
                    kpm: 0,
                },
            )?;

            // 1. 多词口语查询（严格 AND 零命中 → 宽松 OR 命中 f1）
            let or_hits = search_frames_fts(c, "灵动岛 火星词", None, Some(day_key), false, 20)?;
            assert_eq!(or_hits.len(), 1);
            assert_eq!(or_hits[0].id, f1);

            // 2. 纯符号查询（match_query 为 None → LIKE 精确过滤，绝不误返回全部无关帧）
            let sym_hits = search_frames_fts(c, "#", None, Some(day_key), false, 20)?;
            assert_eq!(sym_hits.len(), 1);
            assert_eq!(sym_hits[0].id, f1);

            let miss_sym = search_frames_fts(c, "@@@", None, Some(day_key), false, 20)?;
            assert!(miss_sym.is_empty());

            // 3. 空查询仍按最新倒序返回两帧
            let all_hits = search_frames_fts(c, "   ", None, Some(day_key), false, 20)?;
            assert_eq!(all_hits.len(), 2);
            Ok(())
        })
        .unwrap();
    }
}
