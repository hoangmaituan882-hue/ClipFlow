//! 单窗桌面卡组（1 个 WebView 窗口复用多张纸卡，独立维护 always_on_top 与多屏坐标）。

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use uuid::Uuid;

use super::desktop::Placement;
use super::{bind_editor_window, build_hidden_editor, unbind_editor_window};
use crate::error::{AppError, AppResult};
use crate::events;
use crate::platform;
use crate::state::state;
use crate::storage::now_ms;

pub(super) const STACK_PREFIX: &str = "notes-editor-stack-";

pub fn stack_label(stack_id: &str) -> String {
    format!("{STACK_PREFIX}{stack_id}")
}

pub fn stack_id_from_label(label: &str) -> Option<&str> {
    label.strip_prefix(STACK_PREFIX)
}

pub(super) fn live_stack_labels(app: &AppHandle) -> Vec<String> {
    app.webview_windows()
        .keys()
        .filter(|lbl| lbl.starts_with(STACK_PREFIX))
        .cloned()
        .collect()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteDesktopStack {
    pub id: String,
    pub title: String,
    pub source_folder_id: Option<String>,
    pub note_ids: Vec<String>,
    pub active_index: usize,
    pub always_on_top: bool,
    pub content_mode: String,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CreateNoteStackInput {
    pub title: Option<String>,
    pub source_folder_id: Option<String>,
    pub note_ids: Option<Vec<String>>,
    pub active_index: Option<usize>,
    pub always_on_top: Option<bool>,
    pub content_mode: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct UpdateNoteStackInput {
    pub id: String,
    pub title: Option<String>,
    pub source_folder_id: Option<Option<String>>,
    pub note_ids: Option<Vec<String>>,
    pub active_index: Option<usize>,
    pub always_on_top: Option<bool>,
    pub content_mode: Option<String>,
    pub remember_window: Option<bool>,
}

struct StoredStack {
    stack: NoteDesktopStack,
    placement: Option<Placement>,
}

fn resolve_active_ids(
    conn: &Connection,
    source_folder_id: Option<&str>,
    raw_ids: &[String],
) -> AppResult<Vec<String>> {
    if let Some(folder_id) = source_folder_id.filter(|s| !s.trim().is_empty()) {
        let mut stmt = conn.prepare(
            "SELECT id FROM notes WHERE status='active' AND folder_id=?1
             ORDER BY sort_order ASC, updated_at DESC",
        )?;
        let rows = stmt.query_map([folder_id], |r| r.get::<_, String>(0))?;
        return Ok(rows.collect::<Result<Vec<_>, _>>()?);
    }
    let mut out = Vec::new();
    for id in raw_ids {
        if out.contains(id) {
            continue;
        }
        let alive: bool = conn
            .query_row(
                "SELECT 1 FROM notes WHERE id=?1 AND status='active'",
                [id],
                |_| Ok(true),
            )
            .optional()?
            .unwrap_or(false);
        if alive {
            out.push(id.clone());
        }
    }
    Ok(out)
}

fn load_stored(conn: &Connection, id: &str) -> AppResult<Option<StoredStack>> {
    let row = conn
        .query_row(
            "SELECT id, title, source_folder_id, note_ids_json, active_index, always_on_top,
                    monitor_id, x_ratio, y_ratio, width, height, content_mode, updated_at
             FROM note_desktop_stacks WHERE id=?1",
            [id],
            |r| {
                let raw_json: String = r.get(3)?;
                let raw_ids: Vec<String> = serde_json::from_str(&raw_json).unwrap_or_default();
                let monitor: Option<String> = r.get(6)?;
                let x: Option<f64> = r.get(7)?;
                let y: Option<f64> = r.get(8)?;
                let width: Option<f64> = r.get(9)?;
                let height: Option<f64> = r.get(10)?;
                let placement = match (monitor, x, y, width, height) {
                    (Some(monitor), Some(x), Some(y), Some(width), Some(height)) => Some(Placement {
                        monitor,
                        x,
                        y,
                        width,
                        height,
                    }),
                    _ => None,
                };
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    raw_ids,
                    r.get::<_, i64>(4)?.max(0) as usize,
                    r.get::<_, i64>(5)? != 0,
                    r.get::<_, String>(11)?,
                    r.get::<_, i64>(12)?,
                    placement,
                ))
            },
        )
        .optional()?;
    let Some((id, title, source_folder_id, raw_ids, raw_idx, always_on_top, content_mode, updated_at, placement)) = row else {
        return Ok(None);
    };
    let note_ids = resolve_active_ids(conn, source_folder_id.as_deref(), &raw_ids)?;
    let active_index = if note_ids.is_empty() {
        0
    } else {
        raw_idx.min(note_ids.len() - 1)
    };
    Ok(Some(StoredStack {
        stack: NoteDesktopStack {
            id,
            title,
            source_folder_id,
            note_ids,
            active_index,
            always_on_top,
            content_mode,
            updated_at,
        },
        placement,
    }))
}

fn open_stack_window(app: &AppHandle, stored: &StoredStack) -> AppResult<()> {
    let label = stack_label(&stored.stack.id);
    let active_note_id = stored
        .stack
        .note_ids
        .get(stored.stack.active_index)
        .cloned()
        .unwrap_or_default();
    let title = if stored.stack.title.trim().is_empty() {
        "Note Stack".to_string()
    } else {
        stored.stack.title.clone()
    };
    let always_on_top = stored.stack.always_on_top;
    let rect = stored
        .placement
        .as_ref()
        .and_then(|p| p.restore_rect())
        .or_else(|| {
            Placement {
                monitor: String::new(),
                x: 0.72,
                y: 0.16,
                width: 300.0,
                height: 360.0,
            }
            .restore_rect()
        });
    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(existing) = ui.get_webview_window(&label) {
            if !active_note_id.is_empty() {
                bind_editor_window(&label, &active_note_id);
            }
            let _ = existing.set_always_on_top(always_on_top);
            let _ = existing.unminimize();
            let _ = existing.show();
            let _ = platform::take_focus(&existing);
            return;
        }
        if !active_note_id.is_empty() {
            bind_editor_window(&label, &active_note_id);
        }
        if let Some(win) = build_hidden_editor(&ui, &label, &title, always_on_top) {
            if let Some(r) = rect {
                let _ = platform::place_window(&win, r.x, r.y, r.width, r.height);
            }
            crate::lifecycle::when_ready(&ui, &label, |_| {}, |_, w| {
                let _ = w.show();
            });
        }
    });
    Ok(())
}

pub fn restore(app: &AppHandle) {
    let stacks = state(app).db.with(|db| {
        let mut stmt = db.prepare("SELECT id FROM note_desktop_stacks ORDER BY updated_at ASC")?;
        let ids: Vec<String> = stmt
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<Result<_, _>>()?;
        let mut out = Vec::new();
        for id in ids {
            if let Some(stored) = load_stored(db, &id)? {
                out.push(stored);
            }
        }
        Ok(out)
    });
    for stored in stacks.unwrap_or_default() {
        if let Err(err) = open_stack_window(app, &stored) {
            tracing::warn!("Could not restore note stack {}: {err}", stored.stack.id);
        }
    }
}

#[tauri::command]
pub async fn notes_stack_list(app: AppHandle) -> AppResult<Vec<NoteDesktopStack>> {
    state(&app).db.with(|db| {
        let mut stmt = db.prepare("SELECT id FROM note_desktop_stacks ORDER BY updated_at DESC")?;
        let ids: Vec<String> = stmt
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<Result<_, _>>()?;
        let mut out = Vec::new();
        for id in ids {
            if let Some(stored) = load_stored(db, &id)? {
                out.push(stored.stack);
            }
        }
        Ok(out)
    })
}

#[tauri::command]
pub async fn notes_stack_get(app: AppHandle, id: String) -> AppResult<Option<NoteDesktopStack>> {
    state(&app)
        .db
        .with(|db| Ok(load_stored(db, &id)?.map(|s| s.stack)))
}

#[tauri::command]
pub async fn notes_stack_create(
    app: AppHandle,
    input: CreateNoteStackInput,
) -> AppResult<NoteDesktopStack> {
    let id = Uuid::new_v4().to_string();
    let title = input.title.unwrap_or_default().trim().to_string();
    let source_folder_id = input
        .source_folder_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let note_ids = input.note_ids.unwrap_or_default();
    let active_index = input.active_index.unwrap_or(0) as i64;
    let always_on_top = if input.always_on_top.unwrap_or(false) { 1 } else { 0 };
    let content_mode = input.content_mode.unwrap_or_else(|| "full".into());
    let json = serde_json::to_string(&note_ids)?;
    let ts = now_ms();

    let stored = state(&app).db.with(|db| {
        db.execute(
            "INSERT INTO note_desktop_stacks
             (id, title, source_folder_id, note_ids_json, active_index, always_on_top, content_mode, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![id, title, source_folder_id, json, active_index, always_on_top, content_mode, ts],
        )?;
        load_stored(db, &id)?.ok_or_else(|| AppError::NotFound(id.clone()))
    })?;

    open_stack_window(&app, &stored)?;
    let _ = app.emit(events::NOTES_STACK_CHANGED, &stored.stack.id);
    Ok(stored.stack)
}

#[tauri::command]
pub async fn notes_stack_update(
    app: AppHandle,
    window: WebviewWindow,
    input: UpdateNoteStackInput,
) -> AppResult<NoteDesktopStack> {
    let captured = if input.remember_window.unwrap_or(false) {
        Placement::capture(&window).ok().map(|(p, _)| p)
    } else {
        None
    };

    let stored = state(&app).db.with(|db| {
        let mut cur = load_stored(db, &input.id)?.ok_or_else(|| AppError::NotFound(input.id.clone()))?;
        if let Some(title) = input.title {
            cur.stack.title = title.trim().to_string();
        }
        if let Some(source_folder_id) = input.source_folder_id {
            cur.stack.source_folder_id = source_folder_id.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        }
        if let Some(ids) = input.note_ids {
            cur.stack.note_ids = ids;
        }
        if let Some(idx) = input.active_index {
            cur.stack.active_index = idx;
        }
        if let Some(aot) = input.always_on_top {
            cur.stack.always_on_top = aot;
        }
        if let Some(cm) = input.content_mode {
            cur.stack.content_mode = cm;
        }
        let placement = captured.or(cur.placement);
        let json = serde_json::to_string(&cur.stack.note_ids)?;
        let ts = now_ms();
        db.execute(
            "UPDATE note_desktop_stacks
             SET title=?2, source_folder_id=?3, note_ids_json=?4, active_index=?5,
                 always_on_top=?6, monitor_id=?7, x_ratio=?8, y_ratio=?9, width=?10, height=?11,
                 content_mode=?12, updated_at=?13
             WHERE id=?1",
            params![
                input.id,
                cur.stack.title,
                cur.stack.source_folder_id,
                json,
                cur.stack.active_index as i64,
                if cur.stack.always_on_top { 1 } else { 0 },
                placement.as_ref().map(|p| p.monitor.as_str()),
                placement.as_ref().map(|p| p.x),
                placement.as_ref().map(|p| p.y),
                placement.as_ref().map(|p| p.width),
                placement.as_ref().map(|p| p.height),
                cur.stack.content_mode,
                ts,
            ],
        )?;
        load_stored(db, &input.id)?.ok_or_else(|| AppError::NotFound(input.id.clone()))
    })?;

    if let Some(aot) = input.always_on_top {
        let lbl = stack_label(&stored.stack.id);
        let ui = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(w) = ui.get_webview_window(&lbl) {
                let _ = w.set_always_on_top(aot);
            }
        });
    }
    if let Some(active_id) = stored.stack.note_ids.get(stored.stack.active_index) {
        bind_editor_window(&stack_label(&stored.stack.id), active_id);
    }
    let _ = app.emit(events::NOTES_STACK_CHANGED, &stored.stack.id);
    Ok(stored.stack)
}

#[tauri::command]
pub async fn notes_stack_delete(app: AppHandle, id: String) -> AppResult<()> {
    state(&app).db.with(|db| {
        db.execute("DELETE FROM note_desktop_stacks WHERE id=?1", [&id])?;
        Ok(())
    })?;
    let label = stack_label(&id);
    unbind_editor_window(&label);
    let ui = app.clone();
    let lbl = label.clone();
    let _ = app.run_on_main_thread(move || {
        crate::lifecycle::forget(&lbl);
        if let Some(win) = ui.get_webview_window(&lbl) {
            let _ = win.destroy();
        }
    });
    let _ = app.emit(events::NOTES_STACK_CHANGED, &id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::{
        notes::{self as store, NewNoteInput},
        Db,
    };

    #[test]
    fn stack_filters_archived_or_deleted_notes_and_clamps_active_index() {
        let db = Db::open_in_memory().unwrap();

        let (n1, n2, n3) = db
            .with(|c| {
                let a = store::create(c, &NewNoteInput { title: Some("A".into()), ..Default::default() })?;
                let b = store::create(c, &NewNoteInput { title: Some("B".into()), ..Default::default() })?;
                let d = store::create(c, &NewNoteInput { title: Some("C".into()), ..Default::default() })?;
                Ok((a, b, d))
            })
            .unwrap();

        let stack_id = Uuid::new_v4().to_string();
        let json = serde_json::to_string(&vec![n1.id.clone(), n2.id.clone(), n3.id.clone()]).unwrap();
        db.with(|c| {
            c.execute(
                "INSERT INTO note_desktop_stacks
                 (id, title, note_ids_json, active_index, always_on_top, content_mode, updated_at)
                 VALUES (?1, 'Work', ?2, 2, 1, 'full', ?3)",
                params![stack_id, json, now_ms()],
            )?;
            store::set_status(c, &[n3.id.clone()], "archived")?;
            Ok(())
        })
        .unwrap();

        let loaded = db.with(|c| load_stored(c, &stack_id)).unwrap().unwrap();
        assert_eq!(loaded.stack.note_ids, vec![n1.id, n2.id]);
        assert_eq!(loaded.stack.active_index, 1);
        assert!(loaded.stack.always_on_top);
    }
}
