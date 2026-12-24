//! 屏幕时间与视觉回溯数据传输模型（DTO）与本地日界工具。

use chrono::{Duration, Local, NaiveDate, TimeZone};
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};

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
