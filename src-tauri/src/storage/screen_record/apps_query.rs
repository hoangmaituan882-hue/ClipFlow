//! 应用墙汇总与单应用详情报告查询。

use std::collections::HashMap;

use chrono::{Duration, Local, TimeZone, Timelike};
use rusqlite::{params, Connection, OptionalExtension};

use crate::error::{AppError, AppResult};

use super::*;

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

