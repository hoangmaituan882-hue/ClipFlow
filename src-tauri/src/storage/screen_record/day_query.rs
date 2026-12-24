//! 单日概览、阶段并集聚合与日历加载查询。

use std::collections::HashMap;

use chrono::{Duration, Local, TimeZone, Timelike};
use rusqlite::{params, Connection};

use crate::error::AppResult;

use super::*;

// ───────────────────────── 日 / 周 / 月 / 侧栏 / 应用墙查询 ─────────────────────────

pub(crate) fn load_sessions_in_range(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
) -> AppResult<Vec<SrSessionItem>> {
    load_sessions_in_range_inner(conn, start_ms, end_ms, false)
}

pub(super) fn load_sessions_in_range_inner(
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

pub(super) fn add_to_totals(totals: &mut StageTotals, stage: &str, dur_ms: i64) {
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

pub(super) fn stage_priority_idx(stage: &str) -> usize {
    match stage {
        "flow" => 0,
        "create" => 1,
        "browse" => 2,
        "distract" => 3,
        "away" => 4,
        _ => 2,
    }
}

pub(super) fn idx_to_stage_str(idx: usize) -> &'static str {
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

pub(super) fn dominant_stage_from_map(stage_ms: &HashMap<String, i64>, fallback: &str) -> String {
    stage_ms
        .iter()
        .max_by(|(st_a, ms_a), (st_b, ms_b)| {
            ms_a.cmp(ms_b)
                .then_with(|| stage_priority_idx(st_b).cmp(&stage_priority_idx(st_a)))
        })
        .map(|(st, _)| st.clone())
        .unwrap_or_else(|| fallback.to_string())
}

pub(super) fn calc_focus_pct(totals: &StageTotals) -> f64 {
    if totals.active_ms <= 0 {
        return 0.0;
    }
    let focused = totals.flow_ms + totals.create_ms;
    ((focused as f64 / totals.active_ms as f64) * 100.0).clamp(0.0, 100.0)
}

pub(super) fn stage_totals_in_range(conn: &Connection, start_ms: i64, end_ms: i64) -> AppResult<StageTotals> {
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

pub(super) fn distribute_session_to_hours(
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

pub(super) fn load_companions_in_range(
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

pub(super) fn note_color_hex(color: &str) -> String {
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

