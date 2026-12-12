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
use crate::storage::{fts_delete, fts_upsert, now_ms, tokenize};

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
    pub network_nodes: Vec<AppNetworkNode>,
    pub network_edges: Vec<AppNetworkEdge>,
    pub sankey_links: Vec<SankeyLink>,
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
    pub custom_interval_s: Option<Option<i64>>,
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

/// 将任意 `[start_ms, end_ms]` 按本地午夜 `00:00:00.000` 切分为若干不跨日的片段。
/// 拒绝 `end_ms <= start_ms` 或超长脏数据（单次写入上限 24 小时）。
pub fn split_across_local_midnights(start_ms: i64, end_ms: i64) -> Vec<(i64, i64)> {
    if end_ms <= start_ms {
        return Vec::new();
    }
    let capped_end = end_ms.min(start_ms.saturating_add(86_400_000));
    let mut slices = Vec::new();
    let mut cur = start_ms;

    // 最多切 3 段即可覆盖 24h + 夏令时边界
    for _ in 0..4 {
        if cur >= capped_end {
            break;
        }
        let Some(local_dt) = Local.timestamp_millis_opt(cur).earliest() else {
            slices.push((cur, capped_end));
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
            .unwrap_or(capped_end);

        let seg_end = capped_end.min(next_midnight);
        if seg_end > cur {
            slices.push((cur, seg_end));
        }
        if seg_end >= capped_end || next_midnight <= cur {
            break;
        }
        cur = next_midnight;
    }

    slices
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

    conn.execute(
        "INSERT INTO sr_apps (
           exe_key, display_name, exe_path, icon_rel_path, dominant_color, default_stage, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(exe_key) DO UPDATE SET
           display_name = CASE WHEN excluded.display_name != '' THEN excluded.display_name ELSE sr_apps.display_name END,
           exe_path = COALESCE(excluded.exe_path, sr_apps.exe_path),
           icon_rel_path = COALESCE(excluded.icon_rel_path, sr_apps.icon_rel_path),
           dominant_color = COALESCE(excluded.dominant_color, sr_apps.dominant_color),
           updated_at = excluded.updated_at",
        params![
            key,
            name,
            p.exe_path,
            p.icon_rel_path,
            p.dominant_color,
            stage,
            now
        ],
    )?;

    get_app_by_key(conn, &key)?
        .ok_or_else(|| AppError::msg("写入应用档案后读取失败"))
}

pub fn get_app_by_key(conn: &Connection, exe_key: &str) -> AppResult<Option<SrApp>> {
    let key = exe_key.trim().to_ascii_lowercase();
    Ok(conn
        .query_row(
            "SELECT id, exe_key, display_name, exe_path, icon_rel_path, dominant_color,
                    default_stage, privacy_mode, custom_enabled, custom_interval_s,
                    custom_target_kb, updated_at
             FROM sr_apps WHERE exe_key = ?1",
            [key],
            row_to_app,
        )
        .optional()?)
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

    conn.execute(
        "INSERT INTO sr_title_dict (app_id, raw_title, subwindow_name, domain, file_path, git_repo)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(app_id, raw_title) DO UPDATE SET
           subwindow_name = excluded.subwindow_name,
           domain = COALESCE(excluded.domain, sr_title_dict.domain),
           file_path = COALESCE(excluded.file_path, sr_title_dict.file_path),
           git_repo = COALESCE(excluded.git_repo, sr_title_dict.git_repo)",
        params![p.app_id, raw, sub, p.domain, p.file_path, p.git_repo],
    )?;

    let id: i64 = conn.query_row(
        "SELECT id FROM sr_title_dict WHERE app_id = ?1 AND raw_title = ?2",
        params![p.app_id, raw],
        |r| r.get(0),
    )?;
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
        let merged = if source != "manual" {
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
            let candidate = conn
                .query_row(
                    "SELECT id, start_ms, end_ms, app_id, title_id, stage, project_id, source
                     FROM sr_sessions
                     WHERE end_ms <= ?1 AND end_ms >= ?2
                     ORDER BY end_ms DESC LIMIT 1",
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
                .optional()?;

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
                    conn.execute(
                        "UPDATE sr_sessions
                         SET end_ms = ?1, keystrokes = keystrokes + ?2, brief_glance = ?3
                         WHERE id = ?4",
                        params![next_end, seg_keys.max(0), brief, c.id],
                    )?;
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
            conn.execute(
                "INSERT INTO sr_sessions (
                   start_ms, end_ms, app_id, title_id, stage, project_id, rule_id,
                   source, manual_note, keystrokes, brief_glance
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                params![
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
                ],
            )?;
            last_id = Some(conn.last_insert_rowid());
        }
    }

    Ok(last_id)
}

pub fn insert_manual_session(conn: &Connection, input: &ManualSessionInput) -> AppResult<i64> {
    if input.end_ms <= input.start_ms {
        return Err(AppError::msg("结束时间必须晚于开始时间"));
    }
    let note = input.note.trim();
    if note.is_empty() {
        return Err(AppError::msg("请填写离线活动说明"));
    }
    let id = record_session_slice(
        conn,
        &SessionSliceInput {
            start_ms: input.start_ms,
            end_ms: input.end_ms,
            app_id: None,
            title_id: None,
            stage: normalize_stage(&input.stage),
            project_id: input.project_id.as_deref(),
            rule_id: None,
            source: "manual",
            manual_note: Some(note),
            keystrokes_delta: 0,
        },
    )?
    .ok_or_else(|| AppError::msg("写入离线补录失败"))?;
    Ok(id)
}

/// 写入或合并伴随轨片段（后台音乐 / 语音通话，绝不计入前台时长）。
pub fn record_companion_slice(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
    kind: &str,
    label: &str,
    app_id: Option<i64>,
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
        let existing: Option<(i64, i64, i64)> = conn
            .query_row(
                "SELECT id, start_ms, end_ms FROM sr_companion_spans
                 WHERE kind = ?1 AND label = ?2 AND end_ms >= ?3 AND end_ms <= ?4
                 ORDER BY end_ms DESC LIMIT 1",
                params![kind, clean_label, seg_start - COMPANION_MERGE_GAP_MS, seg_start + 500],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;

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
    let mut stmt = conn.prepare(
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

    conn.execute(
        "INSERT INTO sr_projects (id, group_name, name, color, repo_patterns, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(id) DO UPDATE SET
           group_name = excluded.group_name,
           name = excluded.name,
           color = excluded.color,
           repo_patterns = excluded.repo_patterns",
        params![id, group_name, name, color, patterns_json, now],
    )?;

    list_projects(conn)?
        .into_iter()
        .find(|p| p.id == id)
        .ok_or_else(|| AppError::msg("读取项目失败"))
}

pub fn delete_project(conn: &Connection, id: &str) -> AppResult<bool> {
    let n = conn.execute("DELETE FROM sr_projects WHERE id = ?1", [id])?;
    Ok(n > 0)
}

pub fn list_rules(conn: &Connection) -> AppResult<Vec<SrRule>> {
    let mut stmt = conn.prepare(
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

    conn.execute(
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
    let id = conn.last_insert_rowid();
    list_rules(conn)?
        .into_iter()
        .find(|r| r.id == id)
        .ok_or_else(|| AppError::msg("创建规则后读取失败"))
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
        if let Some(rid) = outcome.rule_id {
            *week_hits.entry(rid).or_insert(0) += 1;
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
            "UPDATE sr_sessions SET stage = ?1 WHERE id = ?2",
            params![normalize_stage(s), session_id],
        )?;
    }
    if let Some(proj) = project_id {
        updated += conn.execute(
            "UPDATE sr_sessions SET project_id = ?1 WHERE id = ?2",
            params![proj, session_id],
        )?;
    }
    Ok(updated > 0)
}

// ───────────────────────── 日 / 周 / 月 / 侧栏 / 应用墙查询 ─────────────────────────

fn load_sessions_in_range(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
) -> AppResult<Vec<SrSessionItem>> {
    let mut stmt = conn.prepare(
        "SELECT s.id, s.start_ms, s.end_ms, s.app_id,
                COALESCE(a.exe_key, ''), COALESCE(a.display_name, ''), a.icon_rel_path, a.dominant_color,
                s.title_id, COALESCE(t.raw_title, ''), COALESCE(t.subwindow_name, ''),
                t.domain, t.file_path, t.git_repo,
                s.stage, s.project_id, p.name, p.color,
                s.rule_id, s.source, s.manual_note, s.keystrokes, s.brief_glance
         FROM sr_sessions s
         LEFT JOIN sr_apps a ON a.id = s.app_id
         LEFT JOIN sr_title_dict t ON t.id = s.title_id
         LEFT JOIN sr_projects p ON p.id = s.project_id
         WHERE s.end_ms > ?1 AND s.start_ms < ?2
         ORDER BY s.start_ms ASC",
    )?;
    let rows = stmt.query_map(params![start_ms, end_ms], |r| {
        let raw_start: i64 = r.get(1)?;
        let raw_end: i64 = r.get(2)?;
        let clamped_start = raw_start.max(start_ms);
        let clamped_end = raw_end.min(end_ms);
        let dur = (clamped_end - clamped_start).max(0);
        let source: String = r.get(19)?;
        let manual_note: Option<String> = r.get(20)?;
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

fn calc_focus_pct(totals: &StageTotals) -> f64 {
    if totals.active_ms <= 0 {
        return 0.0;
    }
    let focused = totals.flow_ms + totals.create_ms;
    ((focused as f64 / totals.active_ms as f64) * 100.0).clamp(0.0, 100.0)
}

fn stage_totals_in_range(conn: &Connection, start_ms: i64, end_ms: i64) -> AppResult<StageTotals> {
    let mut stmt = conn.prepare(
        "SELECT stage, start_ms, end_ms FROM sr_sessions
         WHERE end_ms > ?1 AND start_ms < ?2",
    )?;
    let mut totals = StageTotals::default();
    let rows = stmt.query_map(params![start_ms, end_ms], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?))
    })?;
    for r in rows {
        let (stage, s, e) = r?;
        let dur = (e.min(end_ms) - s.max(start_ms)).max(0);
        add_to_totals(&mut totals, &stage, dur);
    }
    Ok(totals)
}

pub fn query_day_overview(conn: &Connection, day_key: &str) -> AppResult<DayOverview> {
    let (day_start_ms, day_end_ms) = local_day_bounds(day_key)?;
    let sessions = load_sessions_in_range(conn, day_start_ms, day_end_ms)?;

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
    let mut proj_map: HashMap<String, ProjectShare> = HashMap::new();
    let mut drift_map: HashMap<(String, String), (i64, i64)> = HashMap::new();

    // 帧计数按应用分布
    let mut app_frames: HashMap<i64, i64> = HashMap::new();
    let mut frame_count = 0i64;
    let mut frame_bytes = 0i64;
    {
        let mut stmt = conn.prepare(
            "SELECT app_id, COUNT(*), COALESCE(SUM(bytes), 0)
             FROM sr_frames
             WHERE ts_ms >= ?1 AND ts_ms < ?2
             GROUP BY app_id",
        )?;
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

    for s in &sessions {
        add_to_totals(&mut totals, &s.stage, s.duration_ms);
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

        // 精确按小时桶切分当前会话
        distribute_session_to_hours(s.start_ms, s.end_ms, &s.stage, &mut hourly);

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
    {
        let prev_sessions = load_sessions_in_range(conn, prev_start_ms, prev_end_ms)?;
        for s in prev_sessions {
            if let Some(aid) = s.app_id {
                if s.stage != "away" {
                    *prev_stage_app_ms.entry((s.stage, aid)).or_insert(0) += s.duration_ms;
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
    let mut stage_app_ms: HashMap<(String, i64), i64> = HashMap::new();
    let mut edge_counts: HashMap<(i64, i64), (i64, bool)> = HashMap::new();
    let mut last_active_app: Option<(i64, String)> = None;

    for s in &sessions {
        add_to_totals(&mut totals, &s.stage, s.duration_ms);
        if let Some(dt) = Local.timestamp_millis_opt(s.start_ms).earliest() {
            let dk = dt.format("%Y-%m-%d").to_string();
            if let Some(acc) = day_buckets.get_mut(&dk) {
                add_to_totals(&mut acc.totals, &s.stage, s.duration_ms);
                if s.stage != "away" {
                    *acc.apps.entry(s.app_name.clone()).or_insert(0) += s.duration_ms;
                }
                distribute_session_to_hours(s.start_ms, s.end_ms, &s.stage, &mut acc.hours);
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
        network_nodes,
        network_edges,
        sankey_links,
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

    for s in &sessions {
        add_to_totals(&mut month_totals, &s.stage, s.duration_ms);
        if let Some(dt) = Local.timestamp_millis_opt(s.start_ms).earliest() {
            let dk = dt.format("%Y-%m-%d").to_string();
            let entry = day_totals
                .entry(dk)
                .or_insert_with(|| (StageTotals::default(), HashMap::new()));
            add_to_totals(&mut entry.0, &s.stage, s.duration_ms);
            if s.stage != "away" {
                *entry.1.entry(s.app_name.clone()).or_insert(0) += s.duration_ms;
            }
        }
    }

    // 按本地日期统计当月帧数
    let mut day_frames: HashMap<String, i64> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT ts_ms FROM sr_frames WHERE ts_ms >= ?1 AND ts_ms < ?2",
        )?;
        let rows = stmt.query_map(params![m_start_ms, m_end_ms], |r| r.get::<_, i64>(0))?;
        for r in rows {
            let ts = r?;
            if let Some(dt) = Local.timestamp_millis_opt(ts).earliest() {
                *day_frames.entry(dt.format("%Y-%m-%d").to_string()).or_insert(0) += 1;
            }
        }
    }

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
    })
}

/// 侧栏常驻摘要（Trace 风格 TODAY 占比条 + 项目树今日时长 + 待归类池计数）。
pub fn query_sidebar_summary(
    conn: &Connection,
    day_key: &str,
    current_app: Option<String>,
    current_stage: Option<String>,
    tracking_enabled: bool,
    capture_paused: bool,
    privacy_blur: bool,
) -> AppResult<SidebarSummary> {
    let (day_start_ms, day_end_ms) = local_day_bounds(day_key)?;
    let totals = stage_totals_in_range(conn, day_start_ms, day_end_ms)?;

    let mut proj_ms: HashMap<String, i64> = HashMap::new();
    let mut unassigned_count = 0i64;
    {
        let mut stmt = conn.prepare(
            "SELECT project_id, start_ms, end_ms, stage FROM sr_sessions
             WHERE end_ms > ?1 AND start_ms < ?2 AND stage != 'away'",
        )?;
        let rows = stmt.query_map(params![day_start_ms, day_end_ms], |r| {
            Ok((
                r.get::<_, Option<String>>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, String>(3)?,
            ))
        })?;
        for r in rows {
            let (pid, s, e, _st) = r?;
            let dur = (e.min(day_end_ms) - s.max(day_start_ms)).max(0);
            if let Some(pid) = pid {
                *proj_ms.entry(pid).or_insert(0) += dur;
            } else if dur >= BRIEF_GLANCE_MS {
                unassigned_count += 1;
            }
        }
    }

    let frame_bytes: i64 = conn.query_row(
        "SELECT COALESCE(SUM(bytes), 0) FROM sr_frames",
        [],
        |r| r.get(0),
    )?;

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
    let target_date = parse_day_key(day_key)?;
    let start_30 = target_date - Duration::days(29);
    let start_7 = target_date - Duration::days(6);

    let (t_start, t_end) = local_day_bounds(day_key)?;
    let (w_start, _) = local_day_bounds(&start_7.format("%Y-%m-%d").to_string())?;
    let (m_start, _) = local_day_bounds(&start_30.format("%Y-%m-%d").to_string())?;

    let mut apps_stmt = conn.prepare(
        "SELECT id, exe_key, display_name, exe_path, icon_rel_path, dominant_color,
                default_stage, privacy_mode, custom_enabled, custom_interval_s,
                custom_target_kb, updated_at
         FROM sr_apps ORDER BY updated_at DESC",
    )?;
    let apps: Vec<SrApp> = apps_stmt
        .query_map([], row_to_app)?
        .filter_map(Result::ok)
        .collect();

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
        let mut stmt = conn.prepare(
            "SELECT app_id, start_ms, end_ms FROM sr_sessions
             WHERE app_id IS NOT NULL AND stage != 'away' AND end_ms > ?1 AND start_ms < ?2",
        )?;
        let rows = stmt.query_map(params![m_start, t_end], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?))
        })?;
        for r in rows {
            let (aid, s, e) = r?;
            let cs = s.max(m_start);
            let ce = e.min(t_end);
            let dur = (ce - cs).max(0);
            if dur <= 0 {
                continue;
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
        }
    }

    let mut f_today: HashMap<i64, i64> = HashMap::new();
    let mut f_week: HashMap<i64, i64> = HashMap::new();
    let mut f_month: HashMap<i64, i64> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT app_id, ts_ms FROM sr_frames WHERE ts_ms >= ?1 AND ts_ms < ?2",
        )?;
        let rows = stmt.query_map(params![m_start, t_end], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
        })?;
        for r in rows {
            let (aid, ts) = r?;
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
        }
    }

    // 全量帧数、磁盘占用与最近一帧缩略图（单次聚合扫描，SQLite 保证 MAX(ts_ms) 裸列取对应行 rel_path）
    let mut f_total: HashMap<i64, i64> = HashMap::new();
    let mut f_bytes: HashMap<i64, i64> = HashMap::new();
    let mut f_latest_ts: HashMap<i64, i64> = HashMap::new();
    let mut f_latest_path: HashMap<i64, String> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT app_id, COUNT(*), COALESCE(SUM(bytes), 0), MAX(ts_ms), rel_path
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
            ))
        })?;
        for r in rows {
            let (aid, cnt, bytes, max_ts, rel_path) = r?;
            f_total.insert(aid, cnt);
            f_bytes.insert(aid, bytes);
            f_latest_ts.insert(aid, max_ts);
            if let Some(p) = rel_path {
                if !p.is_empty() {
                    f_latest_path.insert(aid, p);
                }
            }
        }
    }

    // 最近一次真实会话结束时间（与最新截帧时间取较大值，避免编辑设置误改「最近」排序）
    let mut per_app_last_session: HashMap<i64, i64> = HashMap::new();
    {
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

pub fn insert_frame(conn: &Connection, p: &InsertFrameParams<'_>) -> AppResult<i64> {
    conn.execute(
        "INSERT INTO sr_frames (
           ts_ms, session_id, app_id, title_id, rel_path, width, height, bytes,
           dhash_hex, ocr_text, ocr_blocks_json, redactions_json, kpm
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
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
            p.kpm
        ],
    )?;
    let id = conn.last_insert_rowid();
    let index_text = format!("{} {}", p.fts_extra, p.ocr_text);
    fts_upsert(conn, "sr_frames_fts", id, &index_text)?;
    Ok(id)
}

/// 按空间配额与保留天数 FIFO 淘汰最旧帧（先删 SQLite + FTS5，返回待删磁盘路径列表在锁外清理）。
pub fn prune_frames_by_quota_and_age(
    conn: &Connection,
    quota_bytes: i64,
    retention_days: u32,
) -> AppResult<Vec<String>> {
    let mut to_delete: Vec<(i64, String)> = Vec::new();

    if retention_days > 0 {
        let cutoff = now_ms() - i64::from(retention_days) * 86_400_000;
        let mut stmt = conn.prepare(
            "SELECT id, rel_path FROM sr_frames WHERE ts_ms < ?1 AND starred = 0 ORDER BY ts_ms ASC LIMIT 400",
        )?;
        let rows = stmt.query_map([cutoff], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
        for r in rows {
            to_delete.push(r?);
        }
    }

    if quota_bytes > 0 {
        let total_bytes: i64 =
            conn.query_row("SELECT COALESCE(SUM(bytes), 0) FROM sr_frames", [], |r| r.get(0))?;
        if total_bytes > quota_bytes {
            let mut excess = total_bytes - quota_bytes;
            let mut stmt = conn.prepare(
                "SELECT id, rel_path, bytes FROM sr_frames WHERE starred = 0 ORDER BY ts_ms ASC LIMIT 600",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?))
            })?;
            for r in rows {
                let (id, path, bytes) = r?;
                if excess <= 0 {
                    break;
                }
                if !to_delete.iter().any(|(x, _)| *x == id) {
                    to_delete.push((id, path));
                }
                excess -= bytes.max(1);
            }
        }
    }

    if to_delete.is_empty() {
        return Ok(Vec::new());
    }

    let mut rels = Vec::with_capacity(to_delete.len());
    for (id, rel) in to_delete {
        let _ = fts_delete(conn, "sr_frames_fts", id);
        conn.execute("DELETE FROM sr_frames WHERE id = ?1", [id])?;
        rels.push(rel);
    }
    Ok(rels)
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
    })
}

pub fn get_frame_by_id(conn: &Connection, frame_id: i64) -> AppResult<Option<SrFrameItem>> {
    Ok(conn
        .query_row(
            "SELECT f.id, f.ts_ms, f.session_id, f.app_id,
                    a.exe_key, a.display_name, a.icon_rel_path, a.dominant_color,
                    COALESCE(t.subwindow_name, ''), t.domain,
                    f.rel_path, f.width, f.height, f.bytes, f.ocr_text, f.redactions_json, f.kpm,
                    COALESCE(f.starred, 0)
             FROM sr_frames f
             JOIN sr_apps a ON a.id = f.app_id
             LEFT JOIN sr_title_dict t ON t.id = f.title_id
             WHERE f.id = ?1",
            [frame_id],
            row_to_frame,
        )
        .optional()?)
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
    let lim = limit.clamp(1, 200);
    let star_flag: i64 = if starred_only { 1 } else { 0 };
    let (day_lo, day_hi) = match day_key.map(str::trim).filter(|s| !s.is_empty()) {
        Some(dk) => {
            let (s, e) = local_day_bounds(dk)?;
            (Some(s), Some(e))
        }
        None => (None, None),
    };

    if let Some(fts_expr) = tokenize::match_query(query) {
        let mut stmt = conn.prepare(
            "SELECT f.id, f.ts_ms, f.session_id, f.app_id,
                    a.exe_key, a.display_name, a.icon_rel_path, a.dominant_color,
                    COALESCE(t.subwindow_name, ''), t.domain,
                    f.rel_path, f.width, f.height, f.bytes, f.ocr_text, f.redactions_json, f.kpm,
                    COALESCE(f.starred, 0)
             FROM sr_frames_fts
             JOIN sr_frames f ON f.id = sr_frames_fts.rowid
             JOIN sr_apps a ON a.id = f.app_id
             LEFT JOIN sr_title_dict t ON t.id = f.title_id
             WHERE sr_frames_fts MATCH ?1
               AND (?2 IS NULL OR f.app_id = ?2)
               AND (?3 IS NULL OR f.ts_ms >= ?3)
               AND (?4 IS NULL OR f.ts_ms < ?4)
               AND (?5 = 0 OR COALESCE(f.starred, 0) <> 0)
             ORDER BY f.ts_ms DESC
             LIMIT ?6",
        )?;
        let rows = stmt.query_map(
            params![fts_expr, app_id, day_lo, day_hi, star_flag, lim],
            row_to_frame,
        )?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        return Ok(out);
    }

    let mut stmt = conn.prepare(
        "SELECT f.id, f.ts_ms, f.session_id, f.app_id,
                a.exe_key, a.display_name, a.icon_rel_path, a.dominant_color,
                COALESCE(t.subwindow_name, ''), t.domain,
                f.rel_path, f.width, f.height, f.bytes, f.ocr_text, f.redactions_json, f.kpm,
                COALESCE(f.starred, 0)
         FROM sr_frames f
         JOIN sr_apps a ON a.id = f.app_id
         LEFT JOIN sr_title_dict t ON t.id = f.title_id
         WHERE (?1 IS NULL OR f.app_id = ?1)
           AND (?2 IS NULL OR f.ts_ms >= ?2)
           AND (?3 IS NULL OR f.ts_ms < ?3)
           AND (?4 = 0 OR COALESCE(f.starred, 0) <> 0)
         ORDER BY f.ts_ms DESC
         LIMIT ?5",
    )?;
    let rows = stmt.query_map(params![app_id, day_lo, day_hi, star_flag, lim], row_to_frame)?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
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
    let lim = limit.clamp(1, 2000);
    let mut stmt = conn.prepare(
        "SELECT f.id, f.ts_ms, f.session_id, f.app_id,
                a.exe_key, a.display_name, a.icon_rel_path, a.dominant_color,
                COALESCE(t.subwindow_name, ''), t.domain,
                f.rel_path, f.width, f.height, f.bytes, f.ocr_text, f.redactions_json, f.kpm,
                COALESCE(f.starred, 0)
         FROM sr_frames f
         JOIN sr_apps a ON a.id = f.app_id
         LEFT JOIN sr_title_dict t ON t.id = f.title_id
         WHERE f.ts_ms >= ?1 AND f.ts_ms < ?2
           AND (?3 IS NULL OR f.app_id = ?3)
         ORDER BY f.ts_ms ASC
         LIMIT ?4",
    )?;
    let rows = stmt.query_map(params![start_ms, end_ms, app_id, lim], row_to_frame)?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

/// 删除单个应用的全部截图（事务内同步清理 FTS5；保留 `sr_apps` 继续计时；返回磁盘路径由调用方删除）。
pub fn delete_app_frames(conn: &Connection, app_id: i64) -> AppResult<Vec<String>> {
    let mut stmt = conn.prepare("SELECT id, rel_path FROM sr_frames WHERE app_id = ?1")?;
    let items: Vec<(i64, String)> = stmt
        .query_map([app_id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?
        .filter_map(Result::ok)
        .collect();
    let mut paths = Vec::with_capacity(items.len());
    for (id, rel) in items {
        let _ = fts_delete(conn, "sr_frames_fts", id);
        paths.push(rel);
    }
    conn.execute("DELETE FROM sr_frames WHERE app_id = ?1", [app_id])?;
    Ok(paths)
}

pub fn delete_frame_by_id(conn: &Connection, frame_id: i64) -> AppResult<Option<String>> {
    let rel: Option<String> = conn
        .query_row("SELECT rel_path FROM sr_frames WHERE id = ?1", [frame_id], |r| r.get(0))
        .optional()?;
    if rel.is_some() {
        let _ = fts_delete(conn, "sr_frames_fts", frame_id);
        conn.execute("DELETE FROM sr_frames WHERE id = ?1", [frame_id])?;
    }
    Ok(rel)
}

/// 单个应用的完整详情报告（今日 / 近 7 天 / 近 30 天概况 + 子窗口聚合 + 指定范围时间轴与截图库）。
pub fn query_app_detail(
    conn: &Connection,
    app_id: i64,
    day_key: &str,
    range_days: i64,
) -> AppResult<AppDetailReport> {
    let all = query_apps_summary(conn, day_key)?;
    let card = all
        .into_iter()
        .find(|a| a.app.id == app_id)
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
    let frames = list_frames_in_range(conn, r_start, r_end, Some(app_id), 600)?;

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
        md.push_str(&format!(
            "- **{}**：{}（{:.0}%，{} 次敲击）\n",
            a.display_name,
            fmt_min(a.duration_ms),
            a.share_pct,
            a.keystrokes
        ));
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

/// 对话式问历史（纯本地 FTS5 帧 + 活动片段双路检索，无网络/未配 AI 模型时照样秒答并附溯源缩略图）。
pub fn answer_memory_question(
    conn: &Connection,
    question: &str,
    day_key: Option<&str>,
) -> AppResult<AskMemoryReply> {
    let q = question.trim();
    if q.is_empty() {
        return Ok(AskMemoryReply {
            answer_md: "请输入想回溯的关键词、文件名、网站或应用名。".into(),
            matched_frames: Vec::new(),
            matched_sessions: Vec::new(),
            mode: "local-fts".into(),
        });
    }

    let frames = search_frames_fts(conn, q, None, day_key, false, 12)?;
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
    let sessions: Vec<SrSessionItem> = load_sessions_in_range(conn, lo, hi)?
        .into_iter()
        .filter(|s| {
            s.app_name.to_ascii_lowercase().contains(&q_low)
                || s.subwindow_name.to_ascii_lowercase().contains(&q_low)
                || s.raw_title.to_ascii_lowercase().contains(&q_low)
                || s.domain
                    .as_deref()
                    .is_some_and(|d| d.to_ascii_lowercase().contains(&q_low))
                || s.manual_note
                    .as_deref()
                    .is_some_and(|n| n.to_ascii_lowercase().contains(&q_low))
        })
        .rev()
        .take(12)
        .collect();

    let mut md = String::new();
    if frames.is_empty() && sessions.is_empty() {
        md.push_str(&format!("近 7 天内未检索到与「**{q}**」直接匹配的画面或窗口记录。可以尝试换一个应用名、域名或简短关键词。"));
    } else {
        md.push_str(&format!(
            "为你在本地记忆中检索到 **{}** 帧视觉画面与 **{}** 条相关窗口片段：\n\n",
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
            Ok(())
        })
        .unwrap();
    }
}
