//! 专注计时器子系统：分类规则、原子分段状态机、轻量前台追踪、复盘引擎与灵动岛槽位桥接。

pub mod insights;
pub mod light_tracker;
pub mod model;
pub mod review;
pub mod service;
pub mod stasis;
pub mod widget;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests_audit;

pub use insights::build_insights;
pub use light_tracker::on_tracker_observation;
pub use model::*;
pub use review::{build_review_report, mark_app_aligned};
pub use service::{
    active_island_slot, extend, finish, init, is_running, on_system_resume,
    on_system_suspend_or_lock, pause, reclassify_span, resume, shutdown, snapshot, start,
    undo_auto_pause,
};

pub fn sync_tracker(app: &AppHandle) {
    light_tracker::sync_standalone_watcher(app);
}

use tauri::{AppHandle, Emitter};
use uuid::Uuid;

use crate::error::AppResult;
use crate::events;
use crate::state::state;
use crate::storage::{focus as repo, now_ms};

pub(crate) fn resolve_display_meta(
    conn: &rusqlite::Connection,
    sess: &FocusSessionRow,
) -> (Option<String>, Option<String>, String) {
    let cat = sess.category_id.as_deref().and_then(|id| repo::get_category(conn, id).ok().flatten());
    let sub = sess.subcategory_id.as_deref().and_then(|id| repo::get_category(conn, id).ok().flatten());
    (
        cat.as_ref().map(|c| c.name.clone()).or_else(|| sess.category_name_snapshot.clone()),
        sub.as_ref().map(|c| c.name.clone()).or_else(|| sess.subcategory_name_snapshot.clone()),
        cat.map(|c| c.color).or_else(|| sess.category_color_snapshot.clone()).unwrap_or_else(|| DEFAULT_CATEGORY_COLOR.into()),
    )
}

/// 启动崩溃恢复（无 AppHandle 也可单测）：写入内置分类，并将遗留 `running` 收敛为 `auto_paused (app_restart)`。
pub(crate) fn recover_stale_sessions_conn(
    conn: &rusqlite::Connection,
    at_ms: i64,
) -> AppResult<Option<(FocusSessionRow, Vec<FocusSpanDto>, Option<FocusAutoPauseUndo>)>> {
    repo::ensure_default_categories(conn)?;
    let Some(mut sess) = repo::get_active_session(conn)? else { return Ok(None); };
    let mut pending_undo = None;
    if sess.status == "running" {
        let cut = sess.last_heartbeat_ms.max(sess.started_at_ms).min(at_ms);
        let token = Uuid::new_v4().simple().to_string();
        let sp = repo::pause_open_span(conn, &sess.id, "auto_pause", Some("app_restart"), cut, Some(at_ms), Some(&token))?;
        sess = repo::get_session(conn, &sess.id)?.unwrap_or(sess);
        pending_undo = Some(FocusAutoPauseUndo {
            span_id: sp.id,
            undo_token: token,
            reason: sp.reason.clone().unwrap_or_else(|| "app_restart".into()),
            frozen_since_ms: sp.start_ms,
            triggered_at_ms: at_ms,
            retro_ms: (at_ms - sp.start_ms).max(0),
        });
    }
    let spans = repo::list_spans(conn, &sess.id)?;
    Ok(Some((sess, spans, pending_undo)))
}

pub fn list_categories(app: &AppHandle, include_archived: bool) -> AppResult<Vec<FocusCategory>> {
    state(app).db.with(|c| {
        repo::ensure_default_categories(c)?;
        repo::list_categories(c, include_archived)
    })
}

pub fn save_category(app: &AppHandle, input: FocusCategoryInput) -> AppResult<FocusCategory> {
    let saved = state(app).db.with(|c| {
        repo::ensure_default_categories(c)?;
        repo::save_category(c, &input)
    })?;
    light_tracker::invalidate_rule_cache();
    let _ = app.emit(events::FOCUS_CATEGORIES_CHANGED, &saved.id);
    Ok(saved)
}

pub fn delete_category(
    app: &AppHandle,
    id: &str,
    mode: &str,
    merge_into: Option<&str>,
) -> AppResult<()> {
    state(app)
        .db
        .with(|c| repo::delete_or_archive_category(c, id, mode, merge_into))?;
    light_tracker::invalidate_rule_cache();
    let _ = app.emit(events::FOCUS_CATEGORIES_CHANGED, id);
    Ok(())
}

pub fn list_category_rules(
    app: &AppHandle,
    category_id: Option<&str>,
) -> AppResult<Vec<FocusCategoryRule>> {
    state(app).db.with_read(|c| repo::list_rules(c, category_id))
}

pub fn save_category_rule(
    app: &AppHandle,
    input: FocusCategoryRuleInput,
) -> AppResult<FocusCategoryRule> {
    let saved = state(app).db.with(|c| repo::save_rule(c, &input))?;
    light_tracker::invalidate_rule_cache();
    let _ = app.emit(events::FOCUS_CATEGORIES_CHANGED, &saved.category_id);
    Ok(saved)
}

pub fn delete_category_rule(app: &AppHandle, id: i64) -> AppResult<()> {
    state(app).db.with(|c| repo::delete_rule(c, id))?;
    light_tracker::invalidate_rule_cache();
    let _ = app.emit(events::FOCUS_CATEGORIES_CHANGED, id);
    Ok(())
}

pub fn list_recent_sessions(
    app: &AppHandle,
    limit: usize,
    category_id: Option<&str>,
) -> AppResult<Vec<FocusSessionSummary>> {
    let (sr, cap) = service::sr_flags(app);
    let cat_owned = category_id.map(str::to_string);
    state(app).db.with_read(|c| {
        let rows = repo::list_recent_sessions(c, limit, cat_owned.as_deref())?;
        let now = now_ms();
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            if let Some(sum) = row
                .cached_summary_json
                .as_deref()
                .filter(|j| !j.is_empty())
                .and_then(|j| serde_json::from_str::<FocusSessionSummary>(j).ok())
            {
                out.push(sum);
            } else if let Ok(rep) =
                review::build_review_report_conn(c, &row.id, sr, cap, now)
            {
                out.push(review::summary_from_report(&rep));
            }
        }
        Ok(out)
    })
}

pub fn list_recent_presets(app: &AppHandle, limit: usize) -> AppResult<Vec<FocusRecentPreset>> {
    state(app)
        .db
        .with_read(|c| repo::list_recent_presets(c, limit))
}
