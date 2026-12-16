//! 边缘便签存储层：SQLite CRUD、中文/日文/英文 FTS5 全文检索、排序与 4 种格式导入导出。

mod todo;
pub use todo::{complete_reminder, set_todo, SetTodoInput};

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{fts_delete, fts_upsert, now_ms, tokenize};
use crate::error::{AppError, AppResult};

/// 规范化 6 位十六进制颜色（如 `#f8d7e8` → `#F8D7E8`），非法格式返回 `None`。
pub fn normalize_hex_color(color: &str) -> Option<String> {
    let s = color.trim();
    let hex = s.strip_prefix('#')?;
    if hex.len() != 6 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    Some(format!("#{}", hex.to_ascii_uppercase()))
}

pub fn normalize_color(color: &str) -> String {
    if let Some(hex) = normalize_hex_color(color) {
        return hex;
    }
    match color.trim().to_ascii_lowercase().as_str() {
        "yellow" => "yellow",
        "coral" | "orange" | "peach" => "coral",
        "green" | "mint" => "green",
        "blue" | "sky" => "blue",
        "purple" | "lavender" | "violet" => "purple",
        _ => "green",
    }
    .to_string()
}

pub fn normalize_status(status: &str) -> &'static str {
    if status.eq_ignore_ascii_case("archived") {
        "archived"
    } else {
        "active"
    }
}

/// 规范化单条便签的自定义字体（空字符串表示跟随全局设置）。
pub fn normalize_font(font: &str) -> String {
    font.trim()
        .chars()
        .filter(|&c| !matches!(c, '\'' | '"' | ';' | '{' | '}' | '\r' | '\n'))
        .take(80)
        .collect()
}

pub fn normalize_folder_color(color: &str) -> String {
    if let Some(hex) = normalize_hex_color(color) {
        return hex;
    }
    match color.trim().to_ascii_lowercase().as_str() {
        "coral" | "orange" | "peach" => "coral",
        "blue" | "cobalt" | "sky" => "blue",
        "rose" | "pink" => "rose",
        "yellow" | "amber" | "gold" => "yellow",
        "green" | "sage" | "mint" => "green",
        "purple" | "lavender" | "violet" => "purple",
        "slate" | "graphite" | "gray" => "slate",
        _ => "blue",
    }
    .to_string()
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NoteFolder {
    pub id: String,
    pub name: String,
    pub color: String,
    pub sort_order: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NewFolderInput {
    pub name: String,
    pub color: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UpdateFolderInput {
    pub id: String,
    pub name: Option<String>,
    pub color: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NoteItem {
    #[serde(default, skip_deserializing)]
    pub revision: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub appearance: Option<serde_json::Value>,
    pub id: String,
    pub title: String,
    pub body: String,
    pub color: String,
    #[serde(default)]
    pub font: String,
    pub status: String,
    pub sort_order: i64,
    pub pinned: bool,
    pub created_at: i64,
    pub updated_at: i64,
    pub archived_at: Option<i64>,
    #[serde(default)]
    pub folder_id: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NoteQuery {
    /// `all` | `active` | `archived`
    pub status: Option<String>,
    pub keyword: Option<String>,
    /// 指定笔记本 ID；传 `"__unfiled__"` 查未归类便签
    pub folder_id: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteStats {
    pub total: i64,
    pub active: i64,
    pub archived: i64,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NewNoteInput {
    pub appearance: Option<serde_json::Value>,
    pub title: Option<String>,
    pub body: Option<String>,
    pub color: Option<String>,
    pub font: Option<String>,
    pub folder_id: Option<String>,
    /// 默认 true：新便签排在牌组最顶部（与 Hold My Notes 一致）
    pub insert_top: Option<bool>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UpdateNoteInput {
    pub expected_revision: Option<i64>,
    pub appearance: Option<serde_json::Value>,
    pub id: String,
    pub title: Option<String>,
    pub body: Option<String>,
    pub color: Option<String>,
    pub font: Option<String>,
    pub pinned: Option<bool>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StickiesArchive {
    pub version: u32,
    pub exported_at: i64,
    pub notes: Vec<NoteItem>,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    pub imported: usize,
    pub updated: usize,
    pub skipped: usize,
    pub ids: Vec<String>,
}

fn map_note(row: &Row<'_>) -> rusqlite::Result<NoteItem> {
    Ok(NoteItem {
        id: row.get(0)?,
        title: row.get(1)?,
        body: row.get(2)?,
        color: row.get(3)?,
        font: row.get(4)?,
        status: row.get(5)?,
        sort_order: row.get(6)?,
        pinned: row.get::<_, i64>(7)? != 0,
        created_at: row.get(8)?,
        updated_at: row.get(9)?,
        archived_at: row.get(10)?,
        folder_id: row.get(11)?,
        revision: row.get(12)?,
        appearance: row.get::<_, Option<String>>(13)?.and_then(|raw| serde_json::from_str(&raw).ok()),
    })
}

fn fts_text(title: &str, body: &str) -> String {
    if title.is_empty() {
        body.to_string()
    } else if body.is_empty() {
        title.to_string()
    } else {
        format!("{title}\n{body}")
    }
}

fn next_top_sort_order(conn: &Connection) -> AppResult<i64> {
    let min_order: Option<i64> = conn.query_row(
        "SELECT MIN(sort_order) FROM notes WHERE status = 'active'",
        [],
        |r| r.get(0),
    )?;
    Ok(min_order.map_or(0, |m| m - 1))
}

fn next_bottom_sort_order(conn: &Connection) -> AppResult<i64> {
    let max_order: Option<i64> = conn.query_row(
        "SELECT MAX(sort_order) FROM notes WHERE status = 'active'",
        [],
        |r| r.get(0),
    )?;
    Ok(max_order.map_or(0, |m| m + 1))
}

pub fn get(conn: &Connection, id: &str) -> AppResult<NoteItem> {
    conn.query_row(
        "SELECT id, title, body, color, font, status, sort_order, pinned, created_at, updated_at, archived_at, folder_id, revision, appearance_json
         FROM notes WHERE id = ?1",
        [id],
        map_note,
    )
    .optional()?
    .ok_or_else(|| AppError::NotFound(format!("便签 {id}")))
}

pub fn stats(conn: &Connection) -> AppResult<NoteStats> {
    conn.query_row(
        "SELECT
            COUNT(*),
            COALESCE(SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END), 0),
            COALESCE(SUM(CASE WHEN status = 'archived' THEN 1 ELSE 0 END), 0)
         FROM notes",
        [],
        |r| {
            Ok(NoteStats {
                total: r.get(0)?,
                active: r.get(1)?,
                archived: r.get(2)?,
            })
        },
    )
    .map_err(Into::into)
}

pub fn list(conn: &Connection, q: &NoteQuery) -> AppResult<Vec<NoteItem>> {
    let status_filter = match q.status.as_deref().map(str::trim) {
        Some("active") => Some("active"),
        Some("archived") => Some("archived"),
        _ => None,
    };
    let keyword_raw = q.keyword.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let fts_match = keyword_raw.and_then(tokenize::match_query);

    let mut clauses: Vec<String> = Vec::new();
    let mut values: Vec<String> = Vec::new();

    if let Some(st) = status_filter {
        values.push(st.to_string());
        clauses.push(format!("status = ?{}", values.len()));
    }
    if let Some(fid) = q.folder_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if fid == "__unfiled__" {
            clauses.push("(folder_id IS NULL OR folder_id = '')".to_string());
        } else {
            values.push(fid.to_string());
            clauses.push(format!("folder_id = ?{}", values.len()));
        }
    }
    if let Some(expr) = fts_match {
        values.push(expr);
        clauses.push(format!(
            "rowid_id IN (SELECT rowid FROM notes_fts WHERE notes_fts MATCH ?{})",
            values.len()
        ));
    } else if let Some(raw) = keyword_raw {
        // 仅含符号等分词器过滤掉的查询词时退回 LIKE，避免漏搜
        let pattern = format!("%{}%", raw.replace('%', "\\%").replace('_', "\\_"));
        values.push(pattern);
        let idx = values.len();
        clauses.push(format!(
            "(title LIKE ?{idx} ESCAPE '\\' OR body LIKE ?{idx} ESCAPE '\\')"
        ));
    }

    let where_sql = if clauses.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", clauses.join(" AND "))
    };
    let order_sql = match status_filter {
        Some("active") => "ORDER BY sort_order ASC, updated_at DESC, rowid_id DESC",
        Some("archived") => "ORDER BY COALESCE(archived_at, updated_at) DESC, rowid_id DESC",
        _ => {
            "ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END ASC, sort_order ASC, updated_at DESC, rowid_id DESC"
        }
    };
    let sql = format!(
        "SELECT id, title, body, color, font, status, sort_order, pinned, created_at, updated_at, archived_at, folder_id, revision, appearance_json
         FROM notes {where_sql} {order_sql}"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt
        .query_map(rusqlite::params_from_iter(values.iter()), map_note)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn create(conn: &Connection, input: &NewNoteInput) -> AppResult<NoteItem> {
    let now = now_ms();
    let id = Uuid::new_v4().to_string();
    let title = input.title.clone().unwrap_or_default();
    let body = input.body.clone().unwrap_or_default();
    let color = normalize_color(input.color.as_deref().unwrap_or("green")).to_string();
    let font = normalize_font(input.font.as_deref().unwrap_or(""));
    let folder_id = input
        .folder_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let sort_order = if input.insert_top.unwrap_or(true) {
        next_top_sort_order(conn)?
    } else {
        next_bottom_sort_order(conn)?
    };
    conn.execute(
        "INSERT INTO notes(id, title, body, color, font, status, sort_order, pinned, created_at, updated_at, archived_at, folder_id, appearance_json)
         VALUES (?1, ?2, ?3, ?4, ?5, 'active', ?6, 0, ?7, ?7, NULL, ?8, ?9)",
        params![id, title, body, color, font, sort_order, now, folder_id, input.appearance.as_ref().map(ToString::to_string)],
    )?;
    let rowid = conn.last_insert_rowid();
    fts_upsert(conn, "notes_fts", rowid, &fts_text(&title, &body))?;
    Ok(NoteItem {
        revision: 1,
        appearance: input.appearance.clone(),
        id,
        title,
        body,
        color,
        font,
        status: "active".into(),
        sort_order,
        pinned: false,
        created_at: now,
        updated_at: now,
        archived_at: None,
        folder_id,
    })
}

pub fn update(conn: &Connection, input: &UpdateNoteInput) -> AppResult<NoteItem> {
    Ok(update_checked(conn, input)?.0)
}

pub fn update_checked(conn: &Connection, input: &UpdateNoteInput) -> AppResult<(NoteItem, bool)> {
    let tx = conn.unchecked_transaction()?;
    let note = get(&tx, &input.id)?;
    let result = apply_update(&tx, note, input)?;
    tx.commit()?;
    Ok(result)
}

fn apply_update(tx: &Connection, mut note: NoteItem, input: &UpdateNoteInput) -> AppResult<(NoteItem, bool)> {
    if input.expected_revision.is_some_and(|expected| expected != note.revision) {
        return Err(AppError::msg("note_conflict"));
    }
    let mut text_changed = false;
    let mut changed = false;

    if let Some(title) = &input.title {
        if *title != note.title {
            note.title = title.clone();
            text_changed = true;
            changed = true;
        }
    }
    if let Some(body) = &input.body {
        if *body != note.body {
            note.body = body.clone();
            text_changed = true;
            changed = true;
        }
    }
    if let Some(color) = &input.color {
        let norm = normalize_color(color);
        if norm != note.color {
            note.color = norm.to_string();
            changed = true;
        }
    }
    if let Some(font) = &input.font {
        let norm = normalize_font(font);
        if norm != note.font {
            note.font = norm;
            changed = true;
        }
    }
    if let Some(pinned) = input.pinned {
        if pinned != note.pinned {
            note.pinned = pinned;
            changed = true;
        }
    }

    if let Some(appearance) = &input.appearance {
        if note.appearance.as_ref() != Some(appearance) {
            note.appearance = Some(appearance.clone());
            changed = true;
        }
    }
    if !changed {
        return Ok((note, false));
    }

    note.updated_at = now_ms().max(note.updated_at.saturating_add(1));
    let rowid: i64 = tx.query_row("SELECT rowid_id FROM notes WHERE id = ?1", [&note.id], |r| r.get(0))?;
    tx.execute(
        "UPDATE notes SET title = ?1, body = ?2, color = ?3, font = ?4, pinned = ?5, updated_at = ?6, appearance_json = ?8 WHERE rowid_id = ?7",
        params![
            note.title,
            note.body,
            note.color,
            note.font,
            i64::from(note.pinned),
            note.updated_at,
            rowid,
            note.appearance.as_ref().map(ToString::to_string),
        ],
    )?;
    if text_changed {
        fts_upsert(tx, "notes_fts", rowid, &fts_text(&note.title, &note.body))?;
    }
    note.revision += 1;
    Ok((note, true))
}

pub fn set_status(conn: &Connection, ids: &[String], status: &str) -> AppResult<usize> {
    if ids.is_empty() {
        return Ok(0);
    }
    let norm = normalize_status(status);
    let now = now_ms();
    let mut updated = 0usize;
    let mut next_top = if norm == "active" {
        next_top_sort_order(conn)?
    } else {
        0
    };
    for id in ids {
        let rows = if norm == "archived" {
            conn.execute(
                "UPDATE notes SET status = 'archived', archived_at = ?1, updated_at = ?1 WHERE id = ?2",
                params![now, id],
            )?
        } else {
            let order = next_top;
            next_top -= 1;
            conn.execute(
                "UPDATE notes SET status = 'active', archived_at = NULL, sort_order = ?1, updated_at = ?2 WHERE id = ?3",
                params![order, now, id],
            )?
        };
        updated += rows;
    }
    Ok(updated)
}

pub fn reorder(conn: &mut Connection, ordered_ids: &[String]) -> AppResult<()> {
    if ordered_ids.is_empty() {
        return Ok(());
    }
    let tx = conn.transaction()?;
    for (idx, id) in ordered_ids.iter().enumerate() {
        tx.execute(
            "UPDATE notes SET sort_order = ?1 WHERE id = ?2",
            params![idx as i64, id],
        )?;
    }
    tx.commit()?;
    Ok(())
}

pub fn delete_many(conn: &mut Connection, ids: &[String]) -> AppResult<usize> {
    if ids.is_empty() {
        return Ok(0);
    }
    let tx = conn.transaction()?;
    let mut deleted = 0usize;
    for id in ids {
        let rowid: Option<i64> = tx
            .query_row("SELECT rowid_id FROM notes WHERE id = ?1", [id], |r| r.get(0))
            .optional()?;
        if let Some(rid) = rowid {
            tx.execute("DELETE FROM notes WHERE rowid_id = ?1", [rid])?;
            fts_delete(&tx, "notes_fts", rid)?;
            deleted += 1;
        }
    }
    tx.commit()?;
    Ok(deleted)
}

pub fn list_by_ids(conn: &Connection, ids: &[String]) -> AppResult<Vec<NoteItem>> {
    if ids.is_empty() {
        return list(conn, &NoteQuery::default());
    }
    let mut out = Vec::with_capacity(ids.len());
    for id in ids {
        if let Ok(note) = get(conn, id) {
            out.push(note);
        }
    }
    Ok(out)
}

/// 远端云同步写入（LWW 冲突合并：仅当本地不存在或远端 `updated_at` 更新时覆盖）。
pub fn upsert_remote(conn: &Connection, remote: &NoteItem) -> AppResult<bool> {
    let existing: Option<(i64, i64)> = conn
        .query_row(
            "SELECT rowid_id, updated_at FROM notes WHERE id = ?1",
            [&remote.id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let color = normalize_color(&remote.color);
    let font = normalize_font(&remote.font);
    let status = normalize_status(&remote.status);
    match existing {
        Some((_, local_updated)) if local_updated >= remote.updated_at => Ok(false),
        Some((rowid, _)) => {
            conn.execute(
                "UPDATE notes SET title = ?1, body = ?2, color = ?3, font = ?4, status = ?5, sort_order = ?6,
                 pinned = ?7, updated_at = ?8, archived_at = ?9, folder_id = COALESCE(?10, folder_id), appearance_json = COALESCE(?12, appearance_json) WHERE rowid_id = ?11",
                params![
                    remote.title,
                    remote.body,
                    color,
                    font,
                    status,
                    remote.sort_order,
                    i64::from(remote.pinned),
                    remote.updated_at,
                    remote.archived_at,
                    remote.folder_id,
                    rowid,
                    remote.appearance.as_ref().map(ToString::to_string),
                ],
            )?;
            fts_upsert(conn, "notes_fts", rowid, &fts_text(&remote.title, &remote.body))?;
            Ok(true)
        }
        None => {
            conn.execute(
                "INSERT INTO notes(id, title, body, color, font, status, sort_order, pinned, created_at, updated_at, archived_at, folder_id, appearance_json)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
                params![
                    remote.id,
                    remote.title,
                    remote.body,
                    color,
                    font,
                    status,
                    remote.sort_order,
                    i64::from(remote.pinned),
                    remote.created_at,
                    remote.updated_at,
                    remote.archived_at,
                    remote.folder_id,
                    remote.appearance.as_ref().map(ToString::to_string),
                ],
            )?;
            let rowid = conn.last_insert_rowid();
            fts_upsert(conn, "notes_fts", rowid, &fts_text(&remote.title, &remote.body))?;
            Ok(true)
        }
    }
}

// ───────────────────────── 笔记本（文件夹）CRUD ─────────────────────────

fn map_folder(row: &Row<'_>) -> rusqlite::Result<NoteFolder> {
    Ok(NoteFolder {
        id: row.get(0)?,
        name: row.get(1)?,
        color: row.get(2)?,
        sort_order: row.get(3)?,
        created_at: row.get(4)?,
        updated_at: row.get(5)?,
    })
}

pub fn list_folders(conn: &Connection) -> AppResult<Vec<NoteFolder>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, color, sort_order, created_at, updated_at
         FROM note_folders
         ORDER BY sort_order ASC, created_at ASC",
    )?;
    let rows = stmt
        .query_map([], map_folder)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn create_folder(conn: &Connection, input: &NewFolderInput) -> AppResult<NoteFolder> {
    let name = input.name.trim();
    if name.is_empty() {
        return Err(AppError::msg("笔记本名称不能为空"));
    }
    let name: String = name.chars().take(48).collect();
    let color = normalize_folder_color(input.color.as_deref().unwrap_or("blue"));
    let now = now_ms();
    let id = Uuid::new_v4().to_string();
    let max_order: Option<i64> = conn.query_row(
        "SELECT MAX(sort_order) FROM note_folders",
        [],
        |r| r.get(0),
    )?;
    let sort_order = max_order.map_or(0, |m| m + 1);
    conn.execute(
        "INSERT INTO note_folders(id, name, color, sort_order, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
        params![id, name, color, sort_order, now],
    )?;
    Ok(NoteFolder {
        id,
        name,
        color,
        sort_order,
        created_at: now,
        updated_at: now,
    })
}

pub fn update_folder(conn: &Connection, input: &UpdateFolderInput) -> AppResult<NoteFolder> {
    let mut existing: NoteFolder = conn
        .query_row(
            "SELECT id, name, color, sort_order, created_at, updated_at FROM note_folders WHERE id = ?1",
            [&input.id],
            map_folder,
        )
        .optional()?
        .ok_or_else(|| AppError::NotFound(format!("笔记本 {}", input.id)))?;

    let mut changed = false;
    if let Some(raw) = &input.name {
        let trimmed: String = raw.trim().chars().take(48).collect();
        if !trimmed.is_empty() && trimmed != existing.name {
            existing.name = trimmed;
            changed = true;
        }
    }
    if let Some(c) = &input.color {
        let norm = normalize_folder_color(c);
        if norm != existing.color {
            existing.color = norm;
            changed = true;
        }
    }
    if changed {
        existing.updated_at = now_ms();
        conn.execute(
            "UPDATE note_folders SET name = ?1, color = ?2, updated_at = ?3 WHERE id = ?4",
            params![existing.name, existing.color, existing.updated_at, existing.id],
        )?;
    }
    Ok(existing)
}

/// 删除笔记本时保留里面的所有便签，仅解除归属（`folder_id = NULL`）。
pub fn delete_folder(conn: &mut Connection, id: &str) -> AppResult<bool> {
    let tx = conn.transaction()?;
    tx.execute(
        "UPDATE notes SET folder_id = NULL WHERE folder_id = ?1",
        [id],
    )?;
    let deleted = tx.execute("DELETE FROM note_folders WHERE id = ?1", [id])?;
    tx.commit()?;
    Ok(deleted > 0)
}

pub fn reorder_folders(conn: &mut Connection, ordered_ids: &[String]) -> AppResult<()> {
    if ordered_ids.is_empty() {
        return Ok(());
    }
    let tx = conn.transaction()?;
    for (idx, id) in ordered_ids.iter().enumerate() {
        tx.execute(
            "UPDATE note_folders SET sort_order = ?1 WHERE id = ?2",
            params![idx as i64, id],
        )?;
    }
    tx.commit()?;
    Ok(())
}

/// 批量将便签移入指定笔记本（`folder_id = None` 表示移出归属变为未归类）。
pub fn move_to_folder(
    conn: &mut Connection,
    ids: &[String],
    folder_id: Option<&str>,
) -> AppResult<usize> {
    if ids.is_empty() {
        return Ok(0);
    }
    let target = folder_id.map(str::trim).filter(|s| !s.is_empty());
    let now = now_ms();
    let tx = conn.transaction()?;
    let mut updated = 0usize;
    for id in ids {
        updated += tx.execute(
            "UPDATE notes SET folder_id = ?1, updated_at = ?2 WHERE id = ?3",
            params![target, now, id],
        )?;
    }
    tx.commit()?;
    Ok(updated)
}

/// 远端云同步删除（仅当本地修改时间不晚于删除时间时执行）。
pub fn delete_remote(conn: &Connection, id: &str, deleted_at: i64) -> AppResult<bool> {
    let existing: Option<(i64, i64)> = conn
        .query_row(
            "SELECT rowid_id, updated_at FROM notes WHERE id = ?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((rowid, local_updated)) = existing else {
        return Ok(false);
    };
    if local_updated > deleted_at {
        return Ok(false);
    }
    conn.execute("DELETE FROM notes WHERE rowid_id = ?1", [rowid])?;
    fts_delete(conn, "notes_fts", rowid)?;
    Ok(true)
}

// ───────────────────────── 导入与导出（4 种格式） ─────────────────────────

fn display_title(note: &NoteItem) -> &str {
    let t = note.title.trim();
    if t.is_empty() {
        "Untitled note"
    } else {
        t
    }
}

fn sanitize_filename(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    for ch in name.trim().chars() {
        let bad = matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || ch.is_control();
        if bad {
            out.push('_');
        } else {
            out.push(ch);
        }
    }
    let trimmed = out.trim().trim_matches('.');
    let limited: String = trimmed.chars().take(64).collect();
    if limited.is_empty() {
        "Untitled note".into()
    } else {
        limited
    }
}

fn unique_file_path(dir: &Path, base: &str, ext: &str, used: &mut HashSet<String>) -> PathBuf {
    let mut candidate = base.to_string();
    let mut n = 2usize;
    while !used.insert(candidate.to_ascii_lowercase()) || dir.join(format!("{candidate}.{ext}")).exists() {
        candidate = format!("{base} ({n})");
        n += 1;
    }
    dir.join(format!("{candidate}.{ext}"))
}

fn format_markdown_note(note: &NoteItem) -> String {
    let title = display_title(note);
    let body = note.body.trim_end();
    if body.is_empty() {
        format!("# {title}\n")
    } else {
        format!("# {title}\n\n{body}\n")
    }
}

fn format_text_note(note: &NoteItem) -> String {
    let title = display_title(note);
    let body = note.body.trim_end();
    if body.is_empty() {
        format!("{title}\n")
    } else {
        format!("{title}\n\n{body}\n")
    }
}

/// 导出便签：
/// - `markdown`：每个便签导出为一个 `.md` 文件到 `dest` 目录
/// - `text`：每个便签导出为一个 `.txt` 文件到 `dest` 目录
/// - `single`：所有选中便签合并写入 `dest` 单个文件（按扩展名决定 Markdown 或纯文本）
/// - `stickies`：导出为 `.stickies` JSON 存档（保留颜色、状态、排序与时间戳，可无损重导）
pub fn export_notes(notes: &[NoteItem], format: &str, dest: &Path) -> AppResult<usize> {
    if notes.is_empty() {
        return Err(AppError::msg("没有可导出的便签"));
    }
    match format {
        "markdown" | "text" => {
            let ext = if format == "markdown" { "md" } else { "txt" };
            std::fs::create_dir_all(dest)?;
            let mut used = HashSet::new();
            for note in notes {
                let base = sanitize_filename(display_title(note));
                let path = unique_file_path(dest, &base, ext, &mut used);
                let content = if format == "markdown" {
                    format_markdown_note(note)
                } else {
                    format_text_note(note)
                };
                std::fs::write(path, content)?;
            }
            Ok(notes.len())
        }
        "single" => {
            if let Some(parent) = dest.parent() {
                if !parent.as_os_str().is_empty() {
                    std::fs::create_dir_all(parent)?;
                }
            }
            let is_md = dest
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("md"));
            let parts: Vec<String> = notes
                .iter()
                .map(|n| {
                    if is_md {
                        format_markdown_note(n).trim_end().to_string()
                    } else {
                        format_text_note(n).trim_end().to_string()
                    }
                })
                .collect();
            let sep = if is_md { "\n\n---\n\n" } else { "\n\n========\n\n" };
            std::fs::write(dest, format!("{}\n", parts.join(sep)))?;
            Ok(notes.len())
        }
        "stickies" => {
            if let Some(parent) = dest.parent() {
                if !parent.as_os_str().is_empty() {
                    std::fs::create_dir_all(parent)?;
                }
            }
            let archive = StickiesArchive {
                version: 1,
                exported_at: now_ms(),
                notes: notes.to_vec(),
            };
            let json = serde_json::to_string_pretty(&archive)?;
            std::fs::write(dest, json)?;
            Ok(notes.len())
        }
        other => Err(AppError::msg(format!("不支持的导出格式：{other}"))),
    }
}

/// 导入 `.stickies`、`.md` 或 `.txt` 文件。
pub fn import_from_paths(conn: &mut Connection, paths: &[PathBuf]) -> AppResult<ImportResult> {
    let mut res = ImportResult::default();
    let tx = conn.transaction()?;

    for path in paths {
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let raw = std::fs::read_to_string(path)?;
        let raw = raw.strip_prefix('\u{feff}').unwrap_or(&raw);

        if ext == "stickies" || ext == "json" {
            let archive: StickiesArchive = serde_json::from_str(raw)
                .map_err(|e| AppError::msg(format!("无法解析存档文件：{}", e)))?;
            for item in archive.notes {
                let id = if item.id.trim().is_empty() {
                    Uuid::new_v4().to_string()
                } else {
                    item.id.clone()
                };
                let color = normalize_color(&item.color);
                let font = normalize_font(&item.font);
                let status = normalize_status(&item.status);
                let existing: Option<(i64, i64)> = tx
                    .query_row(
                        "SELECT rowid_id, updated_at FROM notes WHERE id = ?1",
                        [&id],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?;
                if let Some((rowid, old_updated)) = existing {
                    if item.updated_at >= old_updated {
                        tx.execute(
                            "UPDATE notes SET title = ?1, body = ?2, color = ?3, font = ?4, status = ?5, sort_order = ?6,
                                pinned = ?7, created_at = ?8, updated_at = ?9, archived_at = ?10, appearance_json = COALESCE(?12, appearance_json)
                             WHERE rowid_id = ?11",
                            params![
                                item.title,
                                item.body,
                                color,
                                font,
                                status,
                                item.sort_order,
                                i64::from(item.pinned),
                                item.created_at,
                                item.updated_at,
                                item.archived_at,
                                rowid,
                                item.appearance.as_ref().map(ToString::to_string),
                            ],
                        )?;
                        fts_upsert(&tx, "notes_fts", rowid, &fts_text(&item.title, &item.body))?;
                        res.updated += 1;
                        res.ids.push(id);
                    } else {
                        res.skipped += 1;
                    }
                } else {
                    tx.execute(
                        "INSERT INTO notes(id, title, body, color, font, status, sort_order, pinned, created_at, updated_at, archived_at, appearance_json)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                        params![
                            id,
                            item.title,
                            item.body,
                            color,
                            font,
                            status,
                            item.sort_order,
                            i64::from(item.pinned),
                            item.created_at,
                            item.updated_at,
                            item.archived_at,
                            item.appearance.as_ref().map(ToString::to_string),
                        ],
                    )?;
                    let rowid = tx.last_insert_rowid();
                    fts_upsert(&tx, "notes_fts", rowid, &fts_text(&item.title, &item.body))?;
                    res.imported += 1;
                    res.ids.push(id);
                }
            }
        } else {
            let fallback_title = path
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("Untitled note")
                .to_string();
            let (title, body) = parse_plain_or_markdown(raw, &fallback_title);
            let now = now_ms();
            let id = Uuid::new_v4().to_string();
            let sort_order: i64 = tx
                .query_row(
                    "SELECT MIN(sort_order) FROM notes WHERE status = 'active'",
                    [],
                    |r| r.get::<_, Option<i64>>(0),
                )?
                .map_or(0, |m| m - 1);
            tx.execute(
                "INSERT INTO notes(id, title, body, color, font, status, sort_order, pinned, created_at, updated_at, archived_at)
                 VALUES (?1, ?2, ?3, 'green', '', 'active', ?4, 0, ?5, ?5, NULL)",
                params![id, title, body, sort_order, now],
            )?;
            let rowid = tx.last_insert_rowid();
            fts_upsert(&tx, "notes_fts", rowid, &fts_text(&title, &body))?;
            res.imported += 1;
            res.ids.push(id);
        }
    }

    tx.commit()?;
    Ok(res)
}

fn parse_plain_or_markdown(raw: &str, fallback_title: &str) -> (String, String) {
    let normalized = raw.replace("\r\n", "\n");
    let mut lines = normalized.lines();
    if let Some(first) = lines.next() {
        let trimmed = first.trim();
        if let Some(heading) = trimmed.strip_prefix("# ") {
            let rest = lines.collect::<Vec<_>>().join("\n");
            let body = rest.trim_start_matches('\n').to_string();
            return (heading.trim().to_string(), body);
        }
    }
    (fallback_title.to_string(), normalized.trim_end().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::Db;

    #[test]
    fn crud_fts_order_and_status_work() {
        let db = Db::open_in_memory().unwrap();
        let n1 = db
            .with(|c| {
                create(
                    c,
                    &NewNoteInput {
                        appearance: None,
                        title: Some("Office".into()),
                        body: Some("准备明天会议材料\n確認すること".into()),
                        color: Some("blue".into()),
                        font: None,
                        folder_id: None,
                        insert_top: Some(true),
                    },
                )
            })
            .unwrap();
        let n2 = db
            .with(|c| {
                create(
                    c,
                    &NewNoteInput {
                        appearance: None,
                        title: Some("Groceries".into()),
                        body: Some("- apple\n- 4x banana".into()),
                        color: Some("green".into()),
                        font: None,
                        folder_id: None,
                        insert_top: Some(true),
                    },
                )
            })
            .unwrap();

        // 新建默认置顶：n2 排在 n1 前面
        let active = db
            .with(|c| {
                list(
                    c,
                    &NoteQuery {
                        status: Some("active".into()),
                        keyword: None,
                        folder_id: None,
                    },
                )
            })
            .unwrap();
        assert_eq!(active.len(), 2);
        assert_eq!(active[0].id, n2.id);
        assert_eq!(active[1].id, n1.id);

        // 中文 + 日文 + 英文 FTS5 检索
        let zh = db
            .with(|c| {
                list(
                    c,
                    &NoteQuery {
                        status: None,
                        keyword: Some("会议".into()),
                        folder_id: None,
                    },
                )
            })
            .unwrap();
        assert_eq!(zh.len(), 1);
        assert_eq!(zh[0].id, n1.id);

        let jp = db
            .with(|c| {
                list(
                    c,
                    &NoteQuery {
                        status: None,
                        keyword: Some("確認".into()),
                        folder_id: None,
                    },
                )
            })
            .unwrap();
        assert_eq!(jp.len(), 1);
        assert_eq!(jp[0].id, n1.id);

        // 拖拽重排
        db.with(|c| reorder(c, &[n1.id.clone(), n2.id.clone()]))
            .unwrap();
        let reordered = db
            .with(|c| {
                list(
                    c,
                    &NoteQuery {
                        status: Some("active".into()),
                        keyword: None,
                        folder_id: None,
                    },
                )
            })
            .unwrap();
        assert_eq!(reordered[0].id, n1.id);

        // 归档与统计
        db.with(|c| set_status(c, &[n1.id.clone()], "archived"))
            .unwrap();
        let st = db.with(|c| stats(c)).unwrap();
        assert_eq!((st.total, st.active, st.archived), (2, 1, 1));

        // 修改正文与颜色
        let updated = db
            .with(|c| {
                update(
                    c,
                    &UpdateNoteInput {
                        id: n2.id.clone(),
                        title: None,
                        body: Some("Apple\nPineapple\nGinger".into()),
                        color: Some("purple".into()),
                        font: Some("helvetica".into()),
                        pinned: Some(true),
                        ..Default::default()
                    },
                )
            })
            .unwrap();
        assert_eq!(updated.color, "purple");
        assert_eq!(updated.font, "helvetica");
        assert!(updated.pinned);
    }

    #[test]
    fn export_and_stickies_roundtrip_preserves_metadata() {
        let db = Db::open_in_memory().unwrap();
        let a = db
            .with(|c| {
                create(
                    c,
                    &NewNoteInput {
                        appearance: None,
                        title: Some("Side-projects".into()),
                        body: Some("- understand backend api".into()),
                        color: Some("yellow".into()),
                        font: Some("wenkai".into()),
                        folder_id: None,
                        insert_top: Some(true),
                    },
                )
            })
            .unwrap();
        let b = db
            .with(|c| {
                create(
                    c,
                    &NewNoteInput {
                        appearance: None,
                        title: Some("买菜清单".into()),
                        body: Some("りんご\nバナナ".into()),
                        color: Some("coral".into()),
                        font: None,
                        folder_id: None,
                        insert_top: Some(true),
                    },
                )
            })
            .unwrap();
        db.with(|c| set_status(c, &[a.id.clone()], "archived"))
            .unwrap();
        let all = db.with(|c| list(c, &NoteQuery::default())).unwrap();

        let dir = std::env::temp_dir().join(format!("clipflow-notes-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();

        // 1) .md per note
        let md_dir = dir.join("md");
        assert_eq!(export_notes(&all, "markdown", &md_dir).unwrap(), 2);
        assert!(md_dir.join("Side-projects.md").exists());
        assert!(md_dir.join("买菜清单.md").exists());

        // 2) .txt per note
        let txt_dir = dir.join("txt");
        assert_eq!(export_notes(&all, "text", &txt_dir).unwrap(), 2);
        assert!(txt_dir.join("买菜清单.txt").exists());

        // 3) single file
        let single = dir.join("all.md");
        assert_eq!(export_notes(&all, "single", &single).unwrap(), 2);
        let single_text = std::fs::read_to_string(&single).unwrap();
        assert!(single_text.contains("# Side-projects"));
        assert!(single_text.contains("りんご"));

        // 4) .stickies round-trip into fresh db
        let archive_path = dir.join("backup.stickies");
        assert_eq!(export_notes(&all, "stickies", &archive_path).unwrap(), 2);

        let db2 = Db::open_in_memory().unwrap();
        let res = db2
            .with(|c| import_from_paths(c, &[archive_path.clone()]))
            .unwrap();
        assert_eq!(res.imported, 2);
        let imported_a = db2.with(|c| get(c, &a.id)).unwrap();
        assert_eq!(imported_a.color, "yellow");
        assert_eq!(imported_a.font, "wenkai");
        assert_eq!(imported_a.status, "archived");
        assert_eq!(imported_a.title, "Side-projects");
        let imported_b = db2.with(|c| get(c, &b.id)).unwrap();
        assert_eq!(imported_b.color, "coral");
        assert_eq!(imported_b.body, "りんご\nバナナ");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn folders_crud_move_and_safe_delete_work() {
        let db = Db::open_in_memory().unwrap();
        let f1 = db
            .with(|c| {
                create_folder(
                    c,
                    &NewFolderInput {
                        name: "Travel".into(),
                        color: Some("yellow".into()),
                    },
                )
            })
            .unwrap();
        let f2 = db
            .with(|c| {
                create_folder(
                    c,
                    &NewFolderInput {
                        name: "Reading".into(),
                        color: Some("blue".into()),
                    },
                )
            })
            .unwrap();
        assert_eq!(db.with(|c| list_folders(c)).unwrap().len(), 2);

        let n1 = db
            .with(|c| {
                create(
                    c,
                    &NewNoteInput {
                        appearance: None,
                        title: Some("Kyoto".into()),
                        folder_id: Some(f1.id.clone()),
                        ..Default::default()
                    },
                )
            })
            .unwrap();
        let n2 = db
            .with(|c| {
                create(
                    c,
                    &NewNoteInput {
                        appearance: None,
                        title: Some("Packing".into()),
                        ..Default::default()
                    },
                )
            })
            .unwrap();
        assert_eq!(n1.folder_id.as_deref(), Some(f1.id.as_str()));
        assert_eq!(n2.folder_id, None);

        // 批量移动到 Reading
        let moved = db
            .with(|c| move_to_folder(c, &[n1.id.clone(), n2.id.clone()], Some(&f2.id)))
            .unwrap();
        assert_eq!(moved, 2);
        let in_f2 = db
            .with(|c| {
                list(
                    c,
                    &NoteQuery {
                        folder_id: Some(f2.id.clone()),
                        ..Default::default()
                    },
                )
            })
            .unwrap();
        assert_eq!(in_f2.len(), 2);

        // 删除笔记本时不删除便签，仅解除归属
        assert!(db.with(|c| delete_folder(c, &f2.id)).unwrap());
        let after = db.with(|c| get(c, &n1.id)).unwrap();
        assert_eq!(after.folder_id, None);
        let unfiled = db
            .with(|c| {
                list(
                    c,
                    &NoteQuery {
                        folder_id: Some("__unfiled__".into()),
                        ..Default::default()
                    },
                )
            })
            .unwrap();
        assert_eq!(unfiled.len(), 2);
    }
}
