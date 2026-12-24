use std::collections::HashSet;

use rusqlite::{params, Connection, OptionalExtension};

use crate::error::{AppError, AppResult};
use crate::platform;
use crate::storage::screen_record::{self as repo, SrSessionItem};

use super::*;

// ───────────────────────── 主题与时刻纠偏（写共享数据库） ─────────────────────────

pub fn rename_thread(conn: &Connection, thread_key: &str, new_name: &str) -> AppResult<()> {
    let trimmed = new_name.trim();
    if trimmed.is_empty() {
        return Err(AppError::msg("主题名称不能为空"));
    }
    let mut prefs = load_prefs(conn);
    let canonical = resolve_merged_key(thread_key, &prefs.merges);
    prefs.renames.insert(canonical, trimmed.to_string());
    save_prefs(conn, &prefs)
}

pub fn merge_thread(conn: &Connection, from_key: &str, into_key: &str) -> AppResult<()> {
    let mut prefs = load_prefs(conn);
    let src = resolve_merged_key(from_key, &prefs.merges);
    let dst = resolve_merged_key(into_key, &prefs.merges);
    if src == dst {
        return Ok(());
    }
    prefs.merges.insert(src, dst);
    save_prefs(conn, &prefs)
}

pub fn set_thread_category(conn: &Connection, thread_key: &str, category: &str) -> AppResult<()> {
    let cat = match category {
        "work" | "study" | "leisure" | "chores" => category,
        _ => return Err(AppError::msg("无效的主题分类")),
    };
    let mut prefs = load_prefs(conn);
    let canonical = resolve_merged_key(thread_key, &prefs.merges);
    prefs.categories.insert(canonical, cat.to_string());
    save_prefs(conn, &prefs)
}

fn load_sessions_by_ids(conn: &Connection, session_ids: &[i64]) -> Vec<SrSessionItem> {
    if session_ids.is_empty() {
        return Vec::new();
    }
    let id_set: HashSet<i64> = session_ids.iter().copied().collect();
    let mut min_start = i64::MAX;
    let mut max_end = i64::MIN;
    for chunk in session_ids.chunks(200) {
        let placeholders = vec!["?"; chunk.len()].join(",");
        let sql = format!(
            "SELECT MIN(start_ms), MAX(end_ms) FROM sr_sessions WHERE id IN ({placeholders})"
        );
        let Ok(mut stmt) = conn.prepare(&sql) else {
            continue;
        };
        let pvec: Vec<rusqlite::types::Value> = chunk
            .iter()
            .map(|&id| rusqlite::types::Value::Integer(id))
            .collect();
        if let Ok((Some(lo), Some(hi))) = stmt.query_row(rusqlite::params_from_iter(pvec), |r| {
            Ok((r.get::<_, Option<i64>>(0)?, r.get::<_, Option<i64>>(1)?))
        }) {
            min_start = min_start.min(lo);
            max_end = max_end.max(hi);
        }
    }
    if min_start > max_end {
        return Vec::new();
    }
    repo::load_sessions_in_range(conn, min_start.saturating_sub(1), max_end.saturating_add(1))
        .unwrap_or_default()
        .into_iter()
        .filter(|s| id_set.contains(&s.id))
        .collect()
}

pub fn move_moment(
    conn: &Connection,
    session_ids: &[i64],
    target_thread_key: Option<&str>,
    new_thread_name: Option<&str>,
) -> AppResult<()> {
    if session_ids.is_empty() {
        return Ok(());
    }
    let mut prefs = load_prefs(conn);
    let target = if let Some(k) = target_thread_key.filter(|s| !s.trim().is_empty()) {
        resolve_merged_key(k, &prefs.merges)
    } else {
        let name = new_thread_name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("新主题");
        let custom_key = format!("custom:{}", uuid::Uuid::new_v4().simple());
        prefs.renames.insert(custom_key.clone(), name.to_string());
        custom_key
    };
    let affected = load_sessions_by_ids(conn, session_ids);
    for s in &affected {
        if let Some(sig) = session_learning_signature(s) {
            let remove_ex = if let Some(ex_list) = prefs.excluded_signatures.get_mut(&sig) {
                ex_list.retain(|k| resolve_merged_key(k, &prefs.merges) != target);
                ex_list.is_empty()
            } else {
                false
            };
            if remove_ex {
                prefs.excluded_signatures.remove(&sig);
            }
            if prefs.learned_signatures.len() >= 500 && !prefs.learned_signatures.contains_key(&sig)
            {
                if let Some(first_key) = prefs.learned_signatures.keys().next().cloned() {
                    prefs.learned_signatures.remove(&first_key);
                }
            }
            prefs.learned_signatures.insert(sig, target.clone());
        }
    }
    for &sid in session_ids {
        prefs.session_overrides.insert(sid, target.clone());
    }
    save_prefs(conn, &prefs)
}

pub fn not_this_thread(conn: &Connection, session_ids: &[i64]) -> AppResult<()> {
    if session_ids.is_empty() {
        return Ok(());
    }
    let mut prefs = load_prefs(conn);
    let catalog = load_catalog_meta(conn);
    let affected = load_sessions_by_ids(conn, session_ids);
    for s in &affected {
        let (prev_thread, _) = base_thread_key_and_name(s, &prefs, &catalog);
        if let Some(sig) = session_learning_signature(s) {
            if prefs
                .learned_signatures
                .get(&sig)
                .is_some_and(|t| resolve_merged_key(t, &prefs.merges) == prev_thread)
            {
                prefs.learned_signatures.remove(&sig);
            }
            let list = prefs.excluded_signatures.entry(sig).or_default();
            if !list.contains(&prev_thread) {
                list.push(prev_thread);
            }
        }
    }
    let detached = format!("detached:{}", session_ids[0]);
    for &sid in session_ids {
        prefs.session_overrides.insert(sid, detached.clone());
    }
    save_prefs(conn, &prefs)
}

/// 在指定帧时间戳处拆分共享的 `sr_sessions` 会话，同步重绑 `sr_frames`（单事务原子提交）。
/// 若该 Moment 由多个相邻会话合并而成、`before_ts_ms` 落在后续会话内，则优先在同应用会话内定位覆盖该时间戳的实际会话再拆分。
pub fn split_moment(conn: &Connection, session_id: i64, before_ts_ms: i64) -> AppResult<i64> {
    let tx = conn.unchecked_transaction()?;
    let anchor_app_id: Option<i64> = tx
        .query_row(
            "SELECT app_id FROM sr_sessions WHERE id = ?1",
            [session_id],
            |r| r.get(0),
        )
        .optional()?
        .flatten();

    let target_session_id: i64 = tx
        .query_row(
            "SELECT id FROM sr_sessions WHERE id = ?1 AND start_ms + 1000 < ?2 AND end_ms - 1000 > ?2",
            params![session_id, before_ts_ms],
            |r| r.get(0),
        )
        .optional()?
        .or_else(|| {
            tx.query_row(
                "SELECT id FROM sr_sessions
                 WHERE start_ms + 1000 < ?1 AND end_ms - 1000 > ?1
                   AND stage != 'away' AND source != 'away'
                 ORDER BY CASE WHEN app_id IS ?2 THEN 0 ELSE 1 END, start_ms ASC LIMIT 1",
                params![before_ts_ms, anchor_app_id],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten()
        })
        .unwrap_or(session_id);

    let row: Option<(
        i64,
        i64,
        Option<i64>,
        Option<i64>,
        String,
        Option<String>,
        Option<i64>,
        String,
        Option<String>,
        Option<String>,
        i64,
        i64,
    )> = tx
        .query_row(
            "SELECT start_ms, end_ms, app_id, title_id, stage, project_id, rule_id, source,
                    manual_note, manual_tag, keystrokes, brief_glance
             FROM sr_sessions WHERE id = ?1",
            [target_session_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                    r.get(8)?,
                    r.get(9)?,
                    r.get(10)?,
                    r.get(11)?,
                ))
            },
        )
        .optional()?;

    let Some((
        start_ms,
        end_ms,
        app_id,
        title_id,
        stage,
        project_id,
        rule_id,
        source,
        manual_note,
        manual_tag,
        keystrokes,
        brief_glance,
    )) = row
    else {
        return Err(AppError::msg("未找到可拆分的活动记录"));
    };

    if before_ts_ms <= start_ms + 1_000 || before_ts_ms >= end_ms - 1_000 {
        // 若拆分点恰好落在已合并的多会话交界处（下一段会话的起始点），优先命中同应用会话并打断自动合并标记
        if let Some(boundary_sid) = tx
            .query_row(
                "SELECT id FROM sr_sessions
                 WHERE id != ?1 AND start_ms >= ?2 - 2000 AND start_ms <= ?2 + 2000
                   AND stage != 'away' AND source != 'away'
                 ORDER BY CASE WHEN app_id IS ?3 THEN 0 ELSE 1 END, ABS(start_ms - ?2) ASC LIMIT 1",
                params![session_id, before_ts_ms, anchor_app_id],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
        {
            let mut prefs = load_prefs(&tx);
            prefs.split_breaks.insert(boundary_sid);
            save_prefs(&tx, &prefs)?;
            tx.commit()?;
            return Ok(boundary_sid);
        }
        return Err(AppError::msg("请选择中间时刻的画面再拆分"));
    }

    let left_ratio = (before_ts_ms - start_ms) as f64 / (end_ms - start_ms).max(1) as f64;
    let left_keys = ((keystrokes as f64) * left_ratio).round() as i64;
    let right_keys = (keystrokes - left_keys).max(0);

    tx.execute(
        "UPDATE sr_sessions SET end_ms = ?1, keystrokes = ?2 WHERE id = ?3",
        params![before_ts_ms, left_keys, target_session_id],
    )?;
    tx.execute(
        "INSERT INTO sr_sessions (
            start_ms, end_ms, app_id, title_id, stage, project_id, rule_id, source,
            manual_note, manual_tag, keystrokes, brief_glance
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        params![
            before_ts_ms,
            end_ms,
            app_id,
            title_id,
            stage,
            project_id,
            rule_id,
            source,
            manual_note,
            manual_tag,
            right_keys,
            brief_glance,
        ],
    )?;
    let new_id = tx.last_insert_rowid();
    tx.execute(
        "UPDATE sr_frames SET session_id = ?1 WHERE session_id = ?2 AND ts_ms >= ?3",
        params![new_id, target_session_id, before_ts_ms],
    )?;
    // 持久化拆分断点（并继承原会话的手动主题改派），防止刷新时因同主题 gap=0 被 build_day_moments 静默重新合回
    let mut prefs = load_prefs(&tx);
    prefs.split_breaks.insert(new_id);
    if let Some(override_key) = prefs.session_overrides.get(&target_session_id).cloned() {
        prefs.session_overrides.insert(new_id, override_key);
    }
    save_prefs(&tx, &prefs)?;
    tx.commit()?;
    Ok(new_id)
}

/// 删除时刻后同步清理该批会话在 `SimplePrefs` 中的覆盖项与拆分断点，防止 KV 残留膨胀。
pub fn cleanup_deleted_sessions(conn: &Connection, session_ids: &[i64]) -> AppResult<()> {
    if session_ids.is_empty() {
        return Ok(());
    }
    let mut prefs = load_prefs(conn);
    let mut changed = false;
    for sid in session_ids {
        if prefs.session_overrides.remove(sid).is_some() {
            changed = true;
        }
        if prefs.split_breaks.remove(sid) {
            changed = true;
        }
    }
    if changed {
        save_prefs(conn, &prefs)?;
    }
    Ok(())
}

pub fn open_place(
    app: &tauri::AppHandle,
    url: Option<&str>,
    exe_path: Option<&str>,
) -> AppResult<()> {
    use tauri_plugin_opener::OpenerExt;
    if let Some(raw_url) = url.map(str::trim).filter(|s| !s.is_empty()) {
        let full = if raw_url.starts_with("http://") || raw_url.starts_with("https://") {
            raw_url.to_string()
        } else {
            format!("https://{raw_url}")
        };
        app.opener()
            .open_url(&full, None::<&str>)
            .map_err(|e| AppError::msg(format!("打开网页失败：{e}")))?;
        return Ok(());
    }
    if let Some(path) = exe_path.map(str::trim).filter(|s| !s.is_empty()) {
        // 优先置前已打开的同名进程窗口，避免重复启动多实例
        if let Some(exe_name) = std::path::Path::new(path)
            .file_name()
            .map(|n| n.to_string_lossy().to_ascii_lowercase())
        {
            if platform::focus_window_by_exe(&exe_name) {
                return Ok(());
            }
        }
        app.opener()
            .open_path(path, None::<&str>)
            .map_err(|e| AppError::msg(format!("打开应用失败：{e}")))?;
        return Ok(());
    }
    Err(AppError::msg("该时刻缺少可打开的网页或应用路径"))
}

