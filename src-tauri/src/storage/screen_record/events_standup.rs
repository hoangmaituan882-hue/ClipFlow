//! 动态事件卡片查询、确定性聚合与每日 Markdown 站会报告。

use std::collections::{BTreeMap, HashMap};

use chrono::{Local, TimeZone};
use rusqlite::{params, Connection, OptionalExtension};

use crate::error::AppResult;
use crate::storage::now_ms;

use super::*;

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

