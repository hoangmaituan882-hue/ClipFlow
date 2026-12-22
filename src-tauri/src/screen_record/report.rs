//! 屏幕时间 × 键鼠印记 周期报告（周报 / 月报 / 年度回响）与周一自动弹窗判定
//! （移植并适配自 Mystic-Stars/echo `echo-core/src/report/{mod,extras}.rs`，GPL-3.0）。
//!
//! 直接复用 ClipFlow 既有 SQLite 表（`sr_sessions` / `sr_apps` / `input_hourly_stats` / `input_key_hourly` / `input_combo_daily`），
//! 并内置「分享脱敏安全摘要」（`anonymous_summary_line`），导出 PNG 时可直接保存或一键写入系统剪贴板。

use std::collections::{BTreeMap, HashMap};

use chrono::{Datelike, Duration, Local, NaiveDate, TimeZone, Timelike, Weekday};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;

use crate::error::{AppError, AppResult};
use crate::platform::{self, ClipboardPayload};
use crate::screen_record::convert::{self, InputSummaryCounts, ReportPeriodKind};
use crate::state::state;
use crate::storage::screen_record::{local_day_bounds, parse_day_key, today_day_key};

const KV_WEEKLY_PROMPT_DISMISSED: &str = "sr.weekly_prompt_dismissed_week.v1";
const FOCUS_STREAK_GAP_MS: i64 = 60_000;
const STACK_TOP_N: usize = 5;
const RANKING_LEN: usize = 6;
const TOP_KEYS_LEN: usize = 8;
const TOP_SHORTCUTS_LEN: usize = 5;
const LATE_NIGHT_PIVOT_SECS: i64 = 4 * 3600;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportAppItem {
    pub app_id: i64,
    pub exe_key: String,
    pub display_name: String,
    pub icon_rel_path: Option<String>,
    pub dominant_color: Option<String>,
    pub stage: String,
    pub secs: i64,
    pub share_pct: f64,
    pub color_index: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportDayItem {
    pub day_key: String,
    /// 1 = 周一 .. 7 = 周日
    pub weekday: u32,
    pub secs: i64,
    /// 与 `top_stack_apps` 一一对应的各应用秒数
    pub per_app_secs: Vec<i64>,
    pub other_secs: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportLatestUse {
    pub day_key: String,
    pub clock_hhmm: String,
    pub ts_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportLongestFocus {
    pub app_id: i64,
    pub app_name: String,
    pub stage: String,
    pub secs: i64,
    pub day_key: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportKeyCount {
    pub key: String,
    pub count: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportComboCount {
    pub combo: String,
    pub count: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportInputSummary {
    pub keys: i64,
    pub left_clicks: i64,
    pub right_clicks: i64,
    pub middle_clicks: i64,
    pub total_clicks: i64,
    pub scroll_ticks: i64,
    pub mouse_mm: i64,
    pub top_keys: Vec<ReportKeyCount>,
    pub top_shortcuts: Vec<ReportComboCount>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeriodReportPayload {
    /// `"week"` | `"month"` | `"year"`
    pub kind: String,
    pub title: String,
    pub period_ordinal: Option<i64>,
    pub anchor_day_key: String,
    pub start_day_key: String,
    pub end_day_key: String,
    pub can_go_next: bool,
    pub has_data: bool,
    pub total_secs: i64,
    pub prev_total_secs: i64,
    pub delta_secs: i64,
    pub daily_avg_secs: i64,
    pub active_days: usize,
    pub total_days: usize,
    pub avg_first_use_hhmm: Option<String>,
    pub screen_fun_chip: String,
    pub keys_fun_line: String,
    pub clicks_fun_line: String,
    pub mouse_fun_line: String,
    pub scroll_fun_line: String,
    pub summary_line: String,
    pub anonymous_summary_line: String,
    pub top_stack_apps: Vec<ReportAppItem>,
    pub daily: Vec<ReportDayItem>,
    pub hourly: Vec<i64>,
    pub ranking: Vec<ReportAppItem>,
    pub busiest_day: Option<ReportDayItem>,
    pub latest_use: Option<ReportLatestUse>,
    pub longest_focus: Option<ReportLongestFocus>,
    pub input: ReportInputSummary,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WeeklyPromptStatus {
    pub should_show: bool,
    pub week_monday_key: String,
    pub week_title: String,
    pub total_secs: i64,
    pub active_days: usize,
    pub top_app_name: Option<String>,
    pub fun_line: String,
}

fn week_monday(date: NaiveDate) -> NaiveDate {
    let back = i64::from(date.weekday().num_days_from_monday());
    date - Duration::days(back)
}

fn month_bounds(date: NaiveDate) -> (NaiveDate, NaiveDate) {
    let first = NaiveDate::from_ymd_opt(date.year(), date.month(), 1).unwrap_or(date);
    let next = if date.month() == 12 {
        NaiveDate::from_ymd_opt(date.year() + 1, 1, 1)
    } else {
        NaiveDate::from_ymd_opt(date.year(), date.month() + 1, 1)
    }
    .unwrap_or(date + Duration::days(30));
    (first, next - Duration::days(1))
}

fn period_bounds(kind: ReportPeriodKind, anchor: NaiveDate) -> (NaiveDate, NaiveDate, NaiveDate, NaiveDate) {
    match kind {
        ReportPeriodKind::Week => {
            let first = week_monday(anchor);
            let last = first + Duration::days(6);
            let prev_first = first - Duration::days(7);
            let prev_last = first - Duration::days(1);
            (first, last, prev_first, prev_last)
        }
        ReportPeriodKind::Month => {
            let (first, last) = month_bounds(anchor);
            let prev_last = first - Duration::days(1);
            let (prev_first, _) = month_bounds(prev_last);
            (first, last, prev_first, prev_last)
        }
        ReportPeriodKind::Year => {
            let first = NaiveDate::from_ymd_opt(anchor.year(), 1, 1).unwrap_or(anchor);
            let last = NaiveDate::from_ymd_opt(anchor.year(), 12, 31).unwrap_or(anchor);
            let prev_first = NaiveDate::from_ymd_opt(anchor.year() - 1, 1, 1).unwrap_or(first);
            let prev_last = NaiveDate::from_ymd_opt(anchor.year() - 1, 12, 31).unwrap_or(last);
            (first, last, prev_first, prev_last)
        }
    }
}

fn format_period_title(kind: ReportPeriodKind, first: NaiveDate, last: NaiveDate) -> String {
    match kind {
        ReportPeriodKind::Week => format!(
            "{} 月 {} 日 – {} 月 {} 日",
            first.month(),
            first.day(),
            last.month(),
            last.day()
        ),
        ReportPeriodKind::Month => format!("{} 年 {} 月", first.year(), first.month()),
        ReportPeriodKind::Year => format!("{} 年度回响", first.year()),
    }
}

struct RawAppMeta {
    exe_key: String,
    display_name: String,
    icon_rel_path: Option<String>,
    dominant_color: Option<String>,
    default_stage: String,
}

struct RawSpan {
    start_ms: i64,
    end_ms: i64,
    app_id: Option<i64>,
    stage: String,
}

fn load_app_map(conn: &Connection, capture_only: bool) -> AppResult<HashMap<i64, RawAppMeta>> {
    let mut map = HashMap::new();
    let sql = if capture_only {
        "SELECT id, COALESCE(exe_key, ''), COALESCE(display_name, ''), icon_rel_path, dominant_color, COALESCE(default_stage, 'browse')
         FROM sr_apps
         WHERE privacy_mode = 'capture'"
    } else {
        "SELECT id, COALESCE(exe_key, ''), COALESCE(display_name, ''), icon_rel_path, dominant_color, COALESCE(default_stage, 'browse')
         FROM sr_apps"
    };
    let mut stmt = conn.prepare_cached(sql)?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            RawAppMeta {
                exe_key: r.get(1)?,
                display_name: r.get(2)?,
                icon_rel_path: r.get(3)?,
                dominant_color: r.get(4)?,
                default_stage: r.get(5)?,
            },
        ))
    })?;
    for row in rows {
        let (id, meta) = row?;
        map.insert(id, meta);
    }
    Ok(map)
}

fn load_active_spans(
    conn: &Connection,
    lo: i64,
    hi: i64,
    capture_only: bool,
) -> AppResult<Vec<RawSpan>> {
    let lookback = lo.saturating_sub(48 * 3_600_000);
    let sql = if capture_only {
        "SELECT s.start_ms, s.end_ms, s.app_id, s.stage
         FROM sr_sessions s
         LEFT JOIN sr_apps a ON a.id = s.app_id
         WHERE s.start_ms >= ?1 AND s.start_ms < ?2 AND s.end_ms > ?3 AND s.stage != 'away'
           AND (s.app_id IS NULL OR a.privacy_mode = 'capture')
         ORDER BY s.start_ms ASC"
    } else {
        "SELECT start_ms, end_ms, app_id, stage
         FROM sr_sessions
         WHERE start_ms >= ?1 AND start_ms < ?2 AND end_ms > ?3 AND stage != 'away'
         ORDER BY start_ms ASC"
    };
    let mut stmt = conn.prepare_cached(sql)?;
    let rows = stmt.query_map(params![lookback, hi, lo], |r| {
        Ok(RawSpan {
            start_ms: r.get(0)?,
            end_ms: r.get(1)?,
            app_id: r.get(2)?,
            stage: r.get(3)?,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        let mut s = row?;
        s.start_ms = s.start_ms.max(lo);
        s.end_ms = s.end_ms.min(hi);
        if s.end_ms > s.start_ms {
            out.push(s);
        }
    }
    Ok(out)
}

fn query_range_total_secs(
    conn: &Connection,
    lo: i64,
    hi: i64,
    capture_only: bool,
) -> AppResult<i64> {
    let lookback = lo.saturating_sub(48 * 3_600_000);
    let sql = if capture_only {
        "SELECT COALESCE(SUM(MIN(s.end_ms, ?2) - MAX(s.start_ms, ?3)), 0)
         FROM sr_sessions s
         LEFT JOIN sr_apps a ON a.id = s.app_id
         WHERE s.start_ms >= ?1 AND s.start_ms < ?2 AND s.end_ms > ?3 AND s.stage != 'away'
           AND (s.app_id IS NULL OR a.privacy_mode = 'capture')"
    } else {
        "SELECT COALESCE(SUM(MIN(end_ms, ?2) - MAX(start_ms, ?3)), 0)
         FROM sr_sessions
         WHERE start_ms >= ?1 AND start_ms < ?2 AND end_ms > ?3 AND stage != 'away'"
    };
    let total_ms: i64 = conn.query_row(sql, params![lookback, hi, lo], |r| r.get(0))?;
    Ok((total_ms / 1000).max(0))
}

fn query_input_summary(
    conn: &Connection,
    first_key: &str,
    last_key: &str,
    dpi: u32,
) -> AppResult<ReportInputSummary> {
    let (keys, mouse_counts, left_clicks, right_clicks, middle_clicks, scroll_ticks): (
        i64,
        f64,
        i64,
        i64,
        i64,
        i64,
    ) = conn
        .query_row(
            "SELECT COALESCE(SUM(keystrokes), 0),
                    COALESCE(SUM(mouse_counts), 0.0),
                    COALESCE(SUM(left_clicks), 0),
                    COALESCE(SUM(right_clicks), 0),
                    COALESCE(SUM(middle_clicks), 0),
                    COALESCE(SUM(scroll_ticks), 0)
             FROM input_hourly_stats
             WHERE day >= ?1 AND day <= ?2",
            params![first_key, last_key],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        )
        .unwrap_or((0, 0.0, 0, 0, 0, 0));

    let d = f64::from(dpi.clamp(200, 12000));
    let mouse_mm = ((mouse_counts / d) * 25.4).round().max(0.0) as i64;

    let mut top_keys = Vec::new();
    if let Ok(mut stmt) = conn.prepare_cached(
        "SELECT key_code, SUM(count) AS total
         FROM input_key_hourly
         WHERE day >= ?1 AND day <= ?2
         GROUP BY key_code
         ORDER BY total DESC
         LIMIT ?3",
    ) {
        if let Ok(rows) = stmt.query_map(params![first_key, last_key, TOP_KEYS_LEN as i64], |r| {
            Ok(ReportKeyCount {
                key: r.get(0)?,
                count: r.get(1)?,
            })
        }) {
            for r in rows.flatten() {
                if r.count > 0 && !r.key.trim().is_empty() {
                    top_keys.push(r);
                }
            }
        }
    }

    let mut top_shortcuts = Vec::new();
    if let Ok(mut stmt) = conn.prepare_cached(
        "SELECT combo, SUM(count) AS total
         FROM input_combo_daily
         WHERE day >= ?1 AND day <= ?2
         GROUP BY combo
         ORDER BY total DESC
         LIMIT ?3",
    ) {
        if let Ok(rows) =
            stmt.query_map(params![first_key, last_key, TOP_SHORTCUTS_LEN as i64], |r| {
                Ok(ReportComboCount {
                    combo: r.get(0)?,
                    count: r.get(1)?,
                })
            })
        {
            for r in rows.flatten() {
                if r.count > 0 && !r.combo.trim().is_empty() {
                    top_shortcuts.push(r);
                }
            }
        }
    }

    Ok(ReportInputSummary {
        keys,
        left_clicks,
        right_clicks,
        middle_clicks,
        total_clicks: left_clicks + right_clicks + middle_clicks,
        scroll_ticks,
        mouse_mm,
        top_keys,
        top_shortcuts,
    })
}

fn query_period_ordinal(
    conn: &Connection,
    kind: ReportPeriodKind,
    first: NaiveDate,
) -> Option<i64> {
    let earliest_ms: Option<i64> = conn
        .query_row(
            "SELECT MIN(start_ms) FROM sr_sessions WHERE stage != 'away'",
            [],
            |r| r.get(0),
        )
        .ok()
        .flatten();
    let start_date = earliest_ms
        .and_then(|ms| Local.timestamp_millis_opt(ms).earliest())
        .map(|dt| dt.date_naive())?;
    match kind {
        ReportPeriodKind::Week => {
            let w0 = week_monday(start_date);
            let w1 = week_monday(first);
            let diff = (w1 - w0).num_days();
            (diff >= 0).then_some(diff / 7 + 1)
        }
        ReportPeriodKind::Month => {
            let m0 = start_date.year() * 12 + start_date.month() as i32;
            let m1 = first.year() * 12 + first.month() as i32;
            (m1 >= m0).then_some(i64::from(m1 - m0 + 1))
        }
        ReportPeriodKind::Year => {
            (first.year() >= start_date.year()).then_some(i64::from(first.year() - start_date.year() + 1))
        }
    }
}

pub fn query_period_report_conn(
    conn: &Connection,
    kind_raw: &str,
    anchor_day_key: Option<&str>,
    mouse_dpi: u32,
) -> AppResult<PeriodReportPayload> {
    query_period_report_conn_inner(conn, kind_raw, anchor_day_key, mouse_dpi, false)
}

/// 仅供外部 MCP 调用：严格过滤已排除/仅计时应用（`privacy_mode = 'capture'`）。
pub fn query_period_report_capture_only_conn(
    conn: &Connection,
    kind_raw: &str,
    anchor_day_key: Option<&str>,
    mouse_dpi: u32,
) -> AppResult<PeriodReportPayload> {
    query_period_report_conn_inner(conn, kind_raw, anchor_day_key, mouse_dpi, true)
}

fn query_period_report_conn_inner(
    conn: &Connection,
    kind_raw: &str,
    anchor_day_key: Option<&str>,
    mouse_dpi: u32,
    capture_only: bool,
) -> AppResult<PeriodReportPayload> {
    let kind = ReportPeriodKind::parse(kind_raw);
    let today_key = today_day_key();
    let today = parse_day_key(&today_key)?;
    let anchor = anchor_day_key
        .and_then(|s| parse_day_key(s).ok())
        .unwrap_or(today);

    let (first, last, prev_first, prev_last) = period_bounds(kind, anchor);
    let first_key = first.format("%Y-%m-%d").to_string();
    let last_key = last.format("%Y-%m-%d").to_string();
    let prev_first_key = prev_first.format("%Y-%m-%d").to_string();
    let prev_last_key = prev_last.format("%Y-%m-%d").to_string();

    let (range_lo, _) = local_day_bounds(&first_key)?;
    let (_, range_hi) = local_day_bounds(&last_key)?;
    let (prev_lo, _) = local_day_bounds(&prev_first_key)?;
    let (_, prev_hi) = local_day_bounds(&prev_last_key)?;

    let app_map = load_app_map(conn, capture_only)?;
    let spans = load_active_spans(conn, range_lo, range_hi, capture_only)?;
    let prev_total_secs = query_range_total_secs(conn, prev_lo, prev_hi, capture_only)?;
    let input = query_input_summary(conn, &first_key, &last_key, mouse_dpi)?;

    let total_days = ((last - first).num_days() + 1).max(1) as usize;
    let mut day_bounds_vec = Vec::with_capacity(total_days);
    for i in 0..total_days {
        let d = first + Duration::days(i as i64);
        let dk = d.format("%Y-%m-%d").to_string();
        let (lo, hi) = local_day_bounds(&dk)?;
        day_bounds_vec.push((d, dk, lo, hi));
    }

    let mut per_day_apps: Vec<HashMap<i64, i64>> = vec![HashMap::new(); total_days];
    let mut per_day_total_ms: Vec<i64> = vec![0; total_days];
    let mut app_totals_ms: HashMap<i64, i64> = HashMap::new();
    let mut hourly_ms = [0i64; 24];
    let mut day_first_ts: BTreeMap<NaiveDate, i64> = BTreeMap::new();

    // 最长连续专注段追踪
    let mut best_focus: Option<(i64, i64, i64, String)> = None; // (app_id, start_ms, dur_ms, stage)
    let mut cur_focus: Option<(i64, i64, i64, i64, String)> = None; // (app_id, start_ms, end_ms, dur_ms, stage)
    // 最晚一次使用（按距凌晨 4:00 最远算）
    let mut latest_use: Option<(i64, i64, NaiveDate, u32, u32)> = None; // (score_secs, end_ms, day, hh, mm)

    let mut day_cursor = 0usize;
    for s in &spans {
        let dur_ms = s.end_ms - s.start_ms;
        if dur_ms <= 0 {
            continue;
        }
        if let Some(aid) = s.app_id {
            *app_totals_ms.entry(aid).or_insert(0) += dur_ms;
            // 连续专注
            if let Some((ca, cs, ce, cd, ref cstage)) = cur_focus {
                if ca == aid && s.start_ms - ce <= FOCUS_STREAK_GAP_MS {
                    let next_end = ce.max(s.end_ms);
                    let next_dur = cd + dur_ms;
                    cur_focus = Some((ca, cs, next_end, next_dur, cstage.clone()));
                } else {
                    if best_focus.as_ref().is_none_or(|b| cd > b.2) {
                        best_focus = Some((ca, cs, cd, cstage.clone()));
                    }
                    cur_focus = Some((aid, s.start_ms, s.end_ms, dur_ms, s.stage.clone()));
                }
            } else {
                cur_focus = Some((aid, s.start_ms, s.end_ms, dur_ms, s.stage.clone()));
            }
        }

        // 切入各自然日桶
        while day_cursor < total_days && day_bounds_vec[day_cursor].3 <= s.start_ms {
            day_cursor += 1;
        }
        let mut i = day_cursor;
        while i < total_days && day_bounds_vec[i].2 < s.end_ms {
            let lo = s.start_ms.max(day_bounds_vec[i].2);
            let hi = s.end_ms.min(day_bounds_vec[i].3);
            if hi > lo {
                let d_ms = hi - lo;
                per_day_total_ms[i] += d_ms;
                if let Some(aid) = s.app_id {
                    *per_day_apps[i].entry(aid).or_insert(0) += d_ms;
                }
                day_first_ts
                    .entry(day_bounds_vec[i].0)
                    .and_modify(|prev| *prev = (*prev).min(lo))
                    .or_insert(lo);
            }
            i += 1;
        }

        // 24 小时分布
        let mut cur = s.start_ms;
        while cur < s.end_ms {
            if let Some(dt) = Local.timestamp_millis_opt(cur).earliest() {
                let h = dt.hour() as usize;
                let rem_in_hour_ms =
                    (3600 - i64::from(dt.minute()) * 60 - i64::from(dt.second())) * 1000
                        - i64::from(dt.timestamp_subsec_millis());
                let step = rem_in_hour_ms.max(1000).min(s.end_ms - cur);
                if h < 24 {
                    hourly_ms[h] += step;
                }
                cur += step;
            } else {
                break;
            }
        }

        // 最晚一次使用
        if let Some(end_dt) = Local.timestamp_millis_opt(s.end_ms - 1).earliest() {
            let secs_of_day = i64::from(end_dt.num_seconds_from_midnight());
            let score = (secs_of_day - LATE_NIGHT_PIVOT_SECS).rem_euclid(86_400);
            if latest_use.is_none_or(|l| (score, s.end_ms) > (l.0, l.1)) {
                latest_use = Some((score, s.end_ms, end_dt.date_naive(), end_dt.hour(), end_dt.minute()));
            }
        }
    }

    if let Some((ca, cs, _, cd, cstage)) = cur_focus {
        if best_focus.as_ref().is_none_or(|b| cd > b.2) {
            best_focus = Some((ca, cs, cd, cstage));
        }
    }

    let total_ms: i64 = per_day_total_ms.iter().sum();
    let total_secs = (total_ms / 1000).max(0);
    let delta_secs = total_secs - prev_total_secs;

    // 排序应用
    let mut ranked_apps: Vec<(i64, i64)> = app_totals_ms
        .into_iter()
        .filter(|(_, ms)| *ms > 0)
        .collect();
    ranked_apps.sort_by(|a, b| b.1.cmp(&a.1));

    let make_app_item = |idx: usize, app_id: i64, ms: i64| -> ReportAppItem {
        let meta = app_map.get(&app_id);
        let secs = (ms / 1000).max(0);
        let share_pct = if total_ms > 0 {
            ((ms as f64 / total_ms as f64) * 100.0).clamp(0.0, 100.0)
        } else {
            0.0
        };
        ReportAppItem {
            app_id,
            exe_key: meta.map(|m| m.exe_key.clone()).unwrap_or_default(),
            display_name: meta
                .map(|m| m.display_name.clone())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "其他应用".into()),
            icon_rel_path: meta.and_then(|m| m.icon_rel_path.clone()),
            dominant_color: meta.and_then(|m| m.dominant_color.clone()),
            stage: meta
                .map(|m| m.default_stage.clone())
                .unwrap_or_else(|| "browse".into()),
            secs,
            share_pct,
            color_index: idx,
        }
    };

    let top_stack_apps: Vec<ReportAppItem> = ranked_apps
        .iter()
        .take(STACK_TOP_N)
        .enumerate()
        .map(|(i, &(aid, ms))| make_app_item(i, aid, ms))
        .collect();

    let ranking: Vec<ReportAppItem> = ranked_apps
        .iter()
        .take(RANKING_LEN)
        .enumerate()
        .map(|(i, &(aid, ms))| make_app_item(i, aid, ms))
        .collect();

    let mut daily = Vec::with_capacity(total_days);
    let mut active_days = 0usize;
    let mut busiest_day: Option<ReportDayItem> = None;

    for (i, (d, dk, _, _)) in day_bounds_vec.iter().enumerate() {
        let secs = (per_day_total_ms[i] / 1000).max(0);
        if secs > 0 {
            active_days += 1;
        }
        let per_app_secs: Vec<i64> = top_stack_apps
            .iter()
            .map(|a| (per_day_apps[i].get(&a.app_id).copied().unwrap_or(0) / 1000).max(0))
            .collect();
        let top_sum: i64 = per_app_secs.iter().sum();
        let item = ReportDayItem {
            day_key: dk.clone(),
            weekday: d.weekday().number_from_monday(),
            secs,
            per_app_secs,
            other_secs: (secs - top_sum).max(0),
        };
        if secs > 0 && busiest_day.as_ref().is_none_or(|b| secs > b.secs) {
            busiest_day = Some(item.clone());
        }
        daily.push(item);
    }

    let daily_avg_secs = if active_days > 0 {
        total_secs / active_days as i64
    } else {
        0
    };

    let avg_first_use_hhmm = (!day_first_ts.is_empty()).then(|| {
        let sum: i64 = day_first_ts
            .values()
            .filter_map(|&ms| Local.timestamp_millis_opt(ms).earliest())
            .map(|dt| i64::from(dt.num_seconds_from_midnight()))
            .sum();
        let avg = (sum / day_first_ts.len() as i64).clamp(0, 86_399);
        format!("{}:{:02}", avg / 3600, (avg % 3600) / 60)
    });

    let longest_focus = best_focus.and_then(|(aid, start_ms, dur_ms, stage)| {
        let secs = dur_ms / 1000;
        if secs < 60 {
            return None;
        }
        let app_name = app_map
            .get(&aid)
            .map(|m| m.display_name.clone())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "应用".into());
        let dk = Local
            .timestamp_millis_opt(start_ms)
            .earliest()
            .map(|dt| dt.format("%Y-%m-%d").to_string())
            .unwrap_or_else(|| first_key.clone());
        Some(ReportLongestFocus {
            app_id: aid,
            app_name,
            stage,
            secs,
            day_key: dk,
        })
    });

    let latest_use = latest_use.map(|(_, ts_ms, d, hh, mm)| ReportLatestUse {
        day_key: d.format("%Y-%m-%d").to_string(),
        clock_hhmm: format!("{hh:02}:{mm:02}"),
        ts_ms,
    });

    let input_counts = InputSummaryCounts {
        keys: input.keys,
        clicks: input.total_clicks,
        scroll: input.scroll_ticks,
        mouse_mm: input.mouse_mm,
    };

    let top_app_name = ranking.first().map(|a| a.display_name.as_str());
    let summary_line = convert::report_summary_line(kind, total_secs, input_counts, top_app_name, last);
    let anonymous_summary_line =
        convert::report_summary_line(kind, total_secs, input_counts, None, last);

    let has_data = total_secs > 0 || !input_counts.is_zero();
    let can_go_next = last < today;

    Ok(PeriodReportPayload {
        kind: kind.as_str().to_string(),
        title: format_period_title(kind, first, last),
        period_ordinal: query_period_ordinal(conn, kind, first),
        anchor_day_key: anchor.format("%Y-%m-%d").to_string(),
        start_day_key: first_key,
        end_day_key: last_key,
        can_go_next,
        has_data,
        total_secs,
        prev_total_secs,
        delta_secs,
        daily_avg_secs,
        active_days,
        total_days,
        avg_first_use_hhmm,
        screen_fun_chip: convert::pick_screen_chip(total_secs, last),
        keys_fun_line: convert::pick_keys(input.keys, last),
        clicks_fun_line: convert::pick_clicks(input.total_clicks, last),
        mouse_fun_line: convert::pick_mouse(input.mouse_mm, last),
        scroll_fun_line: convert::pick_scroll(input.scroll_ticks, last),
        summary_line,
        anonymous_summary_line,
        top_stack_apps,
        daily,
        hourly: hourly_ms.iter().map(|ms| (*ms / 1000).max(0)).collect(),
        ranking,
        busiest_day,
        latest_use,
        longest_focus,
        input,
    })
}

pub fn query_period_report(
    app: &AppHandle,
    kind: &str,
    anchor_day_key: Option<&str>,
) -> AppResult<PeriodReportPayload> {
    let dpi = state(app).with_settings(|s| s.input_stats.mouse_dpi);
    state(app)
        .db
        .with_read(|c| query_period_report_conn(c, kind, anchor_day_key, dpi))
}

/// 检查每周一打开屏幕时间时是否需要自动弹窗提示查看上周周报。
pub fn weekly_prompt_status(app: &AppHandle) -> AppResult<WeeklyPromptStatus> {
    let (enabled, dpi) = state(app).with_settings(|s| {
        (
            s.screen_record.notifications.weekly_report_prompt,
            s.input_stats.mouse_dpi,
        )
    });
    let today_key = today_day_key();
    let today = parse_day_key(&today_key)?;
    let last_monday = week_monday(today) - Duration::days(7);
    let last_monday_key = last_monday.format("%Y-%m-%d").to_string();

    if !enabled || today.weekday() != Weekday::Mon {
        return Ok(WeeklyPromptStatus {
            should_show: false,
            week_monday_key: last_monday_key,
            week_title: String::new(),
            total_secs: 0,
            active_days: 0,
            top_app_name: None,
            fun_line: String::new(),
        });
    }

    let dismissed = state(app)
        .db
        .kv_get(KV_WEEKLY_PROMPT_DISMISSED)?
        .unwrap_or_default();
    if dismissed == last_monday_key {
        return Ok(WeeklyPromptStatus {
            should_show: false,
            week_monday_key: last_monday_key,
            week_title: String::new(),
            total_secs: 0,
            active_days: 0,
            top_app_name: None,
            fun_line: String::new(),
        });
    }

    let report = state(app)
        .db
        .with_read(|c| query_period_report_conn(c, "week", Some(&last_monday_key), dpi))?;

    if !report.has_data || report.total_secs < 60 {
        return Ok(WeeklyPromptStatus {
            should_show: false,
            week_monday_key: last_monday_key,
            week_title: report.title,
            total_secs: report.total_secs,
            active_days: report.active_days,
            top_app_name: report.ranking.first().map(|a| a.display_name.clone()),
            fun_line: report.screen_fun_chip,
        });
    }

    let fun_line = convert::pick_fun(
        InputSummaryCounts {
            keys: report.input.keys,
            clicks: report.input.total_clicks,
            scroll: report.input.scroll_ticks,
            mouse_mm: report.input.mouse_mm,
        },
        report.total_secs,
        last_monday + Duration::days(6),
    )
    .unwrap_or(report.summary_line);

    Ok(WeeklyPromptStatus {
        should_show: true,
        week_monday_key: last_monday_key,
        week_title: report.title,
        total_secs: report.total_secs,
        active_days: report.active_days,
        top_app_name: report.ranking.first().map(|a| a.display_name.clone()),
        fun_line,
    })
}

pub fn dismiss_weekly_prompt(app: &AppHandle, week_monday_key: &str) -> AppResult<()> {
    let key = week_monday_key.trim();
    if !key.is_empty() {
        state(app).db.kv_set(KV_WEEKLY_PROMPT_DISMISSED, key)?;
    }
    Ok(())
}

/// 弹出原生保存对话框，将前端 Canvas 导出的高清 PNG 保存到磁盘。
pub fn save_report_png(
    app: &AppHandle,
    png_bytes: Vec<u8>,
    default_name: &str,
) -> AppResult<Option<String>> {
    if png_bytes.len() < 16 {
        return Err(AppError::msg("PNG 图片数据无效"));
    }
    let clean_name = if default_name.trim().is_empty() {
        "ClipFlow-Report.png".to_string()
    } else if default_name.to_ascii_lowercase().ends_with(".png") {
        default_name.trim().to_string()
    } else {
        format!("{}.png", default_name.trim())
    };
    let picked = app
        .dialog()
        .file()
        .set_file_name(&clean_name)
        .add_filter("PNG Image", &["png"])
        .blocking_save_file();
    let Some(path) = picked.and_then(|p| p.into_path().ok()) else {
        return Ok(None);
    };
    std::fs::write(&path, &png_bytes)?;
    Ok(Some(path.display().to_string()))
}

/// 将高清 PNG 报告直接写入系统剪贴板（复用 ClipFlow 原生 `platform::clipboard_write`）。
pub fn copy_report_png(png_bytes: Vec<u8>) -> AppResult<()> {
    if png_bytes.len() < 16 {
        return Err(AppError::msg("PNG 图片数据无效"));
    }
    let dyn_img = image::load_from_memory_with_format(&png_bytes, image::ImageFormat::Png)
        .map_err(|e| AppError::msg(format!("解码 PNG 失败：{e}")))?;
    let rgba = dyn_img.to_rgba8();
    platform::clipboard_write(&ClipboardPayload::Image {
        image: rgba,
        png: Some(png_bytes),
    })
}
