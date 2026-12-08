//! 边缘便签 IPC 命令。

use std::path::PathBuf;

use tauri::{AppHandle, Emitter, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

use super::blocking;
use crate::error::{AppError, AppResult};
use crate::events;
use crate::notes::{self, LaunchOrigin, LogicalRect};
use crate::state::state;
use crate::storage::notes::{
    self as store, ImportResult, NewNoteInput, NoteItem, NoteQuery, NoteStats, UpdateNoteInput,
};

#[tauri::command]
pub async fn notes_list(app: AppHandle, query: Option<NoteQuery>) -> AppResult<Vec<NoteItem>> {
    let q = query.unwrap_or_default();
    blocking(move || state(&app).db.with(|c| store::list(c, &q))).await
}

#[tauri::command]
pub async fn notes_get(app: AppHandle, id: String) -> AppResult<NoteItem> {
    blocking(move || state(&app).db.with(|c| store::get(c, &id))).await
}

#[tauri::command]
pub async fn notes_stats(app: AppHandle) -> AppResult<NoteStats> {
    blocking(move || state(&app).db.with(|c| store::stats(c))).await
}

#[tauri::command]
pub async fn notes_create(app: AppHandle, input: Option<NewNoteInput>) -> AppResult<NoteItem> {
    let mut input = input.unwrap_or_default();
    if input.color.is_none() {
        input.color = Some(state(&app).settings.read().notes.default_color.clone());
    }
    let app_bg = app.clone();
    let note = blocking(move || state(&app_bg).db.with(|c| store::create(c, &input))).await?;
    crate::sync::on_note_changed(&app, &note);
    notes::folder_sync::on_note_changed(&app, &note);
    let _ = app.emit(events::NOTES_CHANGED, &note.id);
    Ok(note)
}

#[tauri::command]
pub async fn notes_update(app: AppHandle, input: UpdateNoteInput) -> AppResult<NoteItem> {
    let pinned_changed = input.pinned;
    let id = input.id.clone();
    let app_bg = app.clone();
    let note = blocking(move || state(&app_bg).db.with(|c| store::update(c, &input))).await?;
    notes::record_last_worked_note(&note.id);
    if let Some(pinned) = pinned_changed {
        notes::set_editor_pinned(&app, &id, pinned);
    }
    crate::sync::on_note_changed(&app, &note);
    notes::folder_sync::on_note_changed(&app, &note);
    let _ = app.emit(events::NOTES_CHANGED, &note.id);
    Ok(note)
}

#[tauri::command]
pub async fn notes_set_status(
    app: AppHandle,
    ids: Vec<String>,
    status: String,
) -> AppResult<usize> {
    let ids_copy = ids.clone();
    let app_bg = app.clone();
    let count = blocking(move || state(&app_bg).db.with(|c| store::set_status(c, &ids_copy, &status)))
        .await?;
    if count > 0 {
        let app_sync = app.clone();
        let ids_sync = ids.clone();
        let updated = blocking(move || state(&app_sync).db.with(|c| store::list_by_ids(c, &ids_sync)))
            .await
            .unwrap_or_default();
        for note in &updated {
            crate::sync::on_note_changed(&app, note);
            notes::folder_sync::on_note_changed(&app, note);
        }
    }
    let _ = app.emit(events::NOTES_CHANGED, &ids);
    Ok(count)
}

#[tauri::command]
pub async fn notes_reorder(app: AppHandle, ordered_ids: Vec<String>) -> AppResult<()> {
    let app_bg = app.clone();
    blocking(move || state(&app_bg).db.with(|c| store::reorder(c, &ordered_ids))).await?;
    let _ = app.emit(events::NOTES_CHANGED, "reorder");
    Ok(())
}

#[tauri::command]
pub async fn notes_delete(app: AppHandle, ids: Vec<String>) -> AppResult<usize> {
    let ids_for_close = ids.clone();
    let app_bg = app.clone();
    let count = blocking(move || state(&app_bg).db.with(|c| store::delete_many(c, &ids))).await?;
    for id in &ids_for_close {
        notes::close_editor(&app, id, false);
        crate::sync::on_note_deleted(&app, id);
        notes::folder_sync::on_note_deleted(&app, id);
    }
    let _ = app.emit(events::NOTES_CHANGED, "delete");
    Ok(count)
}

#[tauri::command]
pub async fn notes_open_editor(
    app: AppHandle,
    id: String,
    origin: Option<LaunchOrigin>,
) -> AppResult<()> {
    notes::open_editor(&app, &id, origin)
}

#[tauri::command]
pub async fn notes_close_editor(
    app: AppHandle,
    window: WebviewWindow,
    id: String,
    animated: Option<bool>,
) -> AppResult<()> {
    let lbl = window.label();
    let target_lbl = lbl.starts_with(notes::EDITOR_PREFIX).then_some(lbl);
    notes::close_editor_window(&app, target_lbl, &id, animated.unwrap_or(false));
    Ok(())
}

#[tauri::command]
pub async fn notes_editor_switch(
    app: AppHandle,
    window: WebviewWindow,
    id: String,
) -> AppResult<NoteItem> {
    let lbl = window.label().to_string();
    let app_bg = app.clone();
    blocking(move || notes::switch_editor_note(&app_bg, &lbl, &id)).await
}

#[tauri::command]
pub async fn notes_open_last(app: AppHandle) -> AppResult<()> {
    notes::open_last_note(&app);
    Ok(())
}

#[tauri::command]
pub async fn notes_quick_create(
    app: AppHandle,
    title: Option<String>,
    body: Option<String>,
    color: Option<String>,
    open_window: Option<bool>,
    origin: Option<LaunchOrigin>,
) -> AppResult<NoteItem> {
    let open = open_window.unwrap_or(true);
    let app_bg = app.clone();
    blocking(move || notes::quick_create(&app_bg, title, body, color, open, origin)).await
}

#[tauri::command]
pub async fn notes_tear_off(
    app: AppHandle,
    id: String,
    grab_x: f64,
    grab_y: f64,
) -> AppResult<()> {
    notes::tear_off_start(&app, &id, grab_x, grab_y)
}

#[tauri::command]
pub async fn notes_editor_start_drag(
    app: AppHandle,
    window: WebviewWindow,
    id: String,
) -> AppResult<()> {
    let lbl = window.label();
    let target_lbl = lbl.starts_with(notes::EDITOR_PREFIX).then_some(lbl);
    notes::start_editor_drag(&app, target_lbl, &id)
}

#[tauri::command]
pub async fn notes_deck_suppress_until_leave(app: AppHandle) -> AppResult<()> {
    notes::suppress_deck_until_leave(&app);
    Ok(())
}

#[tauri::command]
pub async fn notes_sync_now(app: AppHandle) -> AppResult<usize> {
    let app_bg = app.clone();
    blocking(move || crate::sync::sync_all_notes_now(&app_bg)).await
}

#[tauri::command]
pub async fn notes_sync_folder_now(app: AppHandle) -> AppResult<usize> {
    let app_bg = app.clone();
    blocking(move || notes::folder_sync::sync_all_now(&app_bg)).await
}

#[tauri::command]
pub async fn notes_open_folder(app: AppHandle) -> AppResult<()> {
    notes::folder_sync::open_folder(&app)
}

#[tauri::command]
pub async fn notes_open_manager(app: AppHandle, note_id: Option<String>) -> AppResult<()> {
    notes::open_manager(&app, note_id.as_deref());
    Ok(())
}

#[tauri::command]
pub async fn notes_deck_set_rects(app: AppHandle, rects: Vec<LogicalRect>) -> AppResult<()> {
    notes::set_deck_hit_rects(&app, rects);
    Ok(())
}

#[tauri::command]
pub async fn notes_deck_set_dragging(app: AppHandle, dragging: bool) -> AppResult<()> {
    notes::set_deck_dragging(&app, dragging);
    Ok(())
}

#[tauri::command]
pub async fn notes_deck_set_dock_y(app: AppHandle, ratio: f64) -> AppResult<()> {
    let clamped = ratio.clamp(0.12, 0.88);
    let _ = super::system::update_settings_with(&app, |s| {
        s.notes.dock_y_ratio = clamped;
    })?;
    Ok(())
}

/// 导出便签：按格式弹目录选择器（markdown / text）或文件保存框（single / stickies）。
/// 用户取消返回 0。
#[tauri::command]
pub async fn notes_export(
    app: AppHandle,
    ids: Vec<String>,
    format: String,
) -> AppResult<usize> {
    let fmt = format.clone();
    let app_load = app.clone();
    let items = blocking(move || state(&app_load).db.with(|c| store::list_by_ids(c, &ids))).await?;
    if items.is_empty() {
        return Err(AppError::msg("没有可导出的便签"));
    }

    let app_dlg = app.clone();
    let fmt_dlg = fmt.clone();
    let dest: Option<PathBuf> = blocking(move || {
        let picked = match fmt_dlg.as_str() {
            "markdown" | "text" => app_dlg
                .dialog()
                .file()
                .blocking_pick_folder()
                .and_then(|p| p.into_path().ok()),
            "single" => app_dlg
                .dialog()
                .file()
                .set_file_name("notes.md")
                .add_filter("Markdown", &["md"])
                .add_filter("Text", &["txt"])
                .blocking_save_file()
                .and_then(|p| p.into_path().ok()),
            "stickies" => app_dlg
                .dialog()
                .file()
                .set_file_name("clipflow-notes.stickies")
                .add_filter("Stickies Archive", &["stickies"])
                .blocking_save_file()
                .and_then(|p| p.into_path().ok()),
            other => return Err(AppError::msg(format!("不支持的导出格式：{other}"))),
        };
        Ok(picked)
    })
    .await?;

    let Some(dest) = dest else {
        return Ok(0);
    };
    blocking(move || store::export_notes(&items, &fmt, &dest)).await
}

/// 导入 `.stickies` / `.md` / `.txt` 文件（支持多选）。用户取消返回零计数。
#[tauri::command]
pub async fn notes_import(app: AppHandle) -> AppResult<ImportResult> {
    let app_dlg = app.clone();
    let paths: Vec<PathBuf> = blocking(move || {
        let picked = app_dlg
            .dialog()
            .file()
            .add_filter("Notes & Archives", &["stickies", "md", "txt"])
            .add_filter("Stickies Archive", &["stickies"])
            .add_filter("Markdown", &["md"])
            .add_filter("Plain Text", &["txt"])
            .blocking_pick_files();
        Ok(picked
            .unwrap_or_default()
            .into_iter()
            .filter_map(|f| f.into_path().ok())
            .collect())
    })
    .await?;
    if paths.is_empty() {
        return Ok(ImportResult::default());
    }
    let app_bg = app.clone();
    let res = blocking(move || state(&app_bg).db.with(|c| store::import_from_paths(c, &paths)))
        .await?;
    if res.imported > 0 || res.updated > 0 {
        let app_sync = app.clone();
        let ids_sync = res.ids.clone();
        let synced = blocking(move || state(&app_sync).db.with(|c| store::list_by_ids(c, &ids_sync)))
            .await
            .unwrap_or_default();
        for note in &synced {
            crate::sync::on_note_changed(&app, note);
            notes::folder_sync::on_note_changed(&app, note);
        }
        let _ = app.emit(events::NOTES_CHANGED, "import");
    }
    Ok(res)
}
