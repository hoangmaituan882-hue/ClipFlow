//! 项目树、规则引擎、日历事件与重分类管理。

use std::collections::HashMap;

use rusqlite::{params, Connection};

use crate::error::{AppError, AppResult};
use crate::storage::now_ms;

use super::*;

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

