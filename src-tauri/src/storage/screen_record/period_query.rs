//! 周 / 月汇总与侧栏概览查询。

use std::collections::{BTreeMap, HashMap};

use chrono::{Datelike, Duration, Local, NaiveDate, TimeZone};
use rusqlite::{params, Connection};

use crate::error::{AppError, AppResult};

use super::*;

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

