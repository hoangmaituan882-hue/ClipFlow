//! 边缘便签 IPC 命令。

use std::path::PathBuf;

use tauri::{ipc::InvokeBody, ipc::Request, AppHandle, Emitter, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

use super::blocking;
use crate::error::{AppError, AppResult};
use crate::events;
use crate::notes::{self, LaunchOrigin, LogicalRect};
use crate::state::state;
use crate::storage::note_triggers::{
    self as trigger_store, KnownAppEntry, NoteTrigger, NoteTriggerSpec,
};
use crate::storage::notes::{
    self as store, ImportResult, NewFolderInput, NewNoteInput, NoteFolder, NoteItem, NoteQuery,
    NoteStats, UpdateFolderInput, UpdateNoteInput,
};

#[tauri::command]
pub async fn notes_list(app: AppHandle, query: Option<NoteQuery>) -> AppResult<Vec<NoteItem>> {
    let q = query.unwrap_or_default();
    blocking(move || state(&app).db.with_read(|c| store::list(c, &q))).await
}

#[tauri::command]
pub async fn notes_get(app: AppHandle, id: String) -> AppResult<NoteItem> {
    blocking(move || state(&app).db.with_read(|c| store::get(c, &id))).await
}

#[tauri::command]
pub async fn notes_stats(app: AppHandle) -> AppResult<NoteStats> {
    blocking(move || state(&app).db.with_read(|c| store::stats(c))).await
}

#[tauri::command]
pub async fn notes_create(app: AppHandle, input: Option<NewNoteInput>) -> AppResult<NoteItem> {
    let mut input = input.unwrap_or_default();
    {
        let app_state = state(&app);
        let settings = app_state.settings.read();
        let defaults = &settings.notes;
        input.color.get_or_insert_with(|| defaults.default_color.clone());
        input.font.get_or_insert_with(|| defaults.default_note_font.clone());
        if input.appearance.is_none() {
            input.appearance = defaults.default_appearance.clone();
        }
    }
    let app_bg = app.clone();
    let note = blocking(move || state(&app_bg).db.with(|c| store::create(c, &input))).await?;
    crate::sync::on_note_changed(&app, &note);
    notes::folder_sync::on_note_changed(&app, &note);
    let _ = app.emit(events::NOTES_CHANGED, &note.id);
    Ok(note)
}

#[tauri::command]
pub async fn notes_update(app: AppHandle, window: WebviewWindow, input: UpdateNoteInput) -> AppResult<NoteItem> {
    if (input.body.is_some() || input.title.is_some() || input.appearance.is_some()) && input.expected_revision.is_none() {
        return Err(AppError::msg("note_conflict"));
    }
    let fields = [
        ("body", input.body.is_some()), ("title", input.title.is_some()),
        ("color", input.color.is_some()), ("font", input.font.is_some()),
        ("pinned", input.pinned.is_some()), ("appearance", input.appearance.is_some()),
    ].into_iter().filter_map(|(name, present)| present.then_some(name)).collect::<Vec<_>>();
    let pinned_changed = input.pinned;
    let id = input.id.clone();
    let app_bg = app.clone();
    let (note, changed) =
        blocking(move || state(&app_bg).db.with(|c| store::update_checked(c, &input))).await?;
    if let Some(pinned) = pinned_changed {
        notes::set_editor_pinned(&app, &id, pinned);
    }
    if changed {
        if fields.contains(&"appearance") {
            notes::triggers::refresh_app_watcher(&app);
        }
        publish_patch(&app, window.label(), &note, &fields);
    }
    Ok(note)
}

fn publish_patch(app: &AppHandle, source: &str, note: &NoteItem, fields: &[&str]) {
    notes::record_last_worked_note(&note.id);
    crate::sync::on_note_changed(app, note);
    notes::folder_sync::on_note_changed(app, note);
    let _ = app.emit(events::NOTES_PATCHED, serde_json::json!({
        "noteId": note.id, "revision": note.revision,
        "changedFields": fields, "sourceWindow": source,
    }));
    let _ = app.emit(events::NOTES_CHANGED, &note.id);
}

#[tauri::command]
pub async fn notes_set_todo(app: AppHandle, window: WebviewWindow, input: store::SetTodoInput) -> AppResult<NoteItem> {
    let bg = app.clone();
    let (note, changed) = blocking(move || state(&bg).db.with(|c| store::set_todo(c, &input))).await?;
    if changed {
        publish_patch(&app, window.label(), &note, &["body"]);
    }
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
    notes::triggers::wake(&app);
    let _ = app.emit(events::NOTES_CHANGED, &ids);
    let _ = app.emit(events::NOTES_TRIGGERS_CHANGED, "status");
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
    let (count, media_candidates) = blocking(move || {
        let mut media = Vec::new();
        for id in &ids {
            if let Ok(item) = state(&app_bg).db.with(|c| store::get(c, id)) {
                for rel in notes::voice::extract_referenced_media_paths(&item.body) {
                    if !media.contains(&rel) {
                        media.push(rel);
                    }
                }
            }
        }
        let deleted = state(&app_bg).db.with(|c| store::delete_many(c, &ids))?;
        Ok((deleted, media))
    })
    .await?;
    let app_clean = app.clone();
    if !media_candidates.is_empty() {
        let _ = blocking(move || {
            notes::voice::cleanup_orphaned_media(&app_clean, &media_candidates);
            Ok(())
        })
        .await;
    }
    for id in &ids_for_close {
        notes::close_editor(&app, id, false);
        crate::sync::on_note_deleted(&app, id);
        notes::folder_sync::on_note_deleted(&app, id);
    }
    notes::triggers::wake(&app);
    let _ = app.emit(events::NOTES_CHANGED, "delete");
    let _ = app.emit(events::NOTES_TRIGGERS_CHANGED, "delete");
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
    let _ = crate::settings::update_settings_with(&app, |s| {
        s.notes.dock_y_ratio = clamped;
    })?;
    notes::refresh_native_deck_pill(&app);
    Ok(())
}

#[tauri::command]
pub async fn notes_deck_set_resting(app: AppHandle, resting: bool) -> AppResult<()> {
    let app_bg = app.clone();
    blocking(move || {
        notes::set_deck_resting(&app_bg, resting);
        Ok(())
    })
    .await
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

// ───────────────────────── 便签时间与上下文触发器 ─────────────────────────

#[tauri::command]
pub async fn notes_triggers_list(
    app: AppHandle,
    note_id: Option<String>,
) -> AppResult<Vec<NoteTrigger>> {
    blocking(move || {
        state(&app).db.with(|c| match note_id.as_deref() {
            Some(id) if !id.is_empty() => trigger_store::list_for_note(c, id),
            _ => trigger_store::list_all(c),
        })
    })
    .await
}

#[tauri::command]
pub async fn notes_triggers_sync(
    app: AppHandle,
    note_id: String,
    specs: Vec<NoteTriggerSpec>,
    expected_revision: i64,
) -> AppResult<Vec<NoteTrigger>> {
    let app_bg = app.clone();
    blocking(move || notes::triggers::sync_note_triggers(&app_bg, &note_id, specs, expected_revision)).await
}

#[tauri::command]
pub async fn notes_trigger_action(
    app: AppHandle,
    id: String,
    action: String,
    delta_ms: Option<i64>,
) -> AppResult<Option<NoteTrigger>> {
    let app_bg = app.clone();
    blocking(move || notes::triggers::handle_action(&app_bg, &id, &action, delta_ms)).await
}

#[tauri::command]
pub async fn notes_known_apps(
    app: AppHandle,
    refresh: Option<bool>,
) -> AppResult<Vec<KnownAppEntry>> {
    let app_bg = app.clone();
    let do_refresh = refresh.unwrap_or(false);
    blocking(move || notes::triggers::get_known_apps(&app_bg, do_refresh)).await
}

// ───────────────────────── 便签图片附件（全走 AppPaths 数据目录，零 C 盘写入） ─────────────────────────

const MAX_NOTE_IMAGE_BYTES: usize = 32 * 1024 * 1024;

fn sanitize_image_ext(raw: &str) -> Option<&'static str> {
    match raw.trim().trim_start_matches('.').to_ascii_lowercase().as_str() {
        "png" => Some("png"),
        "jpg" | "jpeg" => Some("jpg"),
        "webp" => Some("webp"),
        "gif" => Some("gif"),
        "bmp" => Some("bmp"),
        "avif" => Some("avif"),
        _ => None,
    }
}

fn copy_image_file_into_notes(app: &AppHandle, src: &std::path::Path) -> AppResult<Option<String>> {
    if !src.is_file() {
        return Ok(None);
    }
    let ext = src
        .extension()
        .and_then(|e| e.to_str())
        .and_then(sanitize_image_ext);
    let Some(ext) = ext else {
        return Ok(None);
    };
    let meta = std::fs::metadata(src)?;
    if meta.len() == 0 || meta.len() as usize > MAX_NOTE_IMAGE_BYTES {
        return Ok(None);
    }
    let rel = state(app).paths.new_rel_file("notes", ext)?;
    let abs = state(app).paths.abs(&rel);
    std::fs::copy(src, &abs)?;
    Ok(Some(rel))
}

#[tauri::command]
pub async fn notes_save_image_files(
    app: AppHandle,
    paths: Vec<String>,
) -> AppResult<Vec<String>> {
    let app_bg = app.clone();
    blocking(move || {
        let mut saved = Vec::new();
        for p in paths {
            if let Some(rel) = copy_image_file_into_notes(&app_bg, std::path::Path::new(&p))? {
                saved.push(rel);
            }
        }
        Ok(saved)
    })
    .await
}

#[tauri::command]
pub async fn notes_save_image_bytes(app: AppHandle, req: Request<'_>) -> AppResult<String> {
    let ext = req
        .headers()
        .get("x-meta")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
        .and_then(|v| v.get("ext").and_then(|e| e.as_str()).map(ToOwned::to_owned))
        .as_deref()
        .and_then(sanitize_image_ext)
        .unwrap_or("png");

    let bytes = match req.body() {
        InvokeBody::Raw(b) => b.clone(),
        InvokeBody::Json(_) => return Err(AppError::msg("需要原始图片二进制内容")),
    };
    if bytes.is_empty() || bytes.len() > MAX_NOTE_IMAGE_BYTES {
        return Err(AppError::msg("图片为空或超过 32MB 限制"));
    }

    let app_bg = app.clone();
    blocking(move || {
        let rel = state(&app_bg).paths.new_rel_file("notes", ext)?;
        let abs = state(&app_bg).paths.abs(&rel);
        std::fs::write(&abs, &bytes)?;
        Ok(rel)
    })
    .await
}

#[tauri::command]
pub async fn notes_pick_images(app: AppHandle) -> AppResult<Vec<String>> {
    let app_dlg = app.clone();
    let paths: Vec<PathBuf> = blocking(move || {
        let picked = app_dlg
            .dialog()
            .file()
            .add_filter("Images", &["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif"])
            .blocking_pick_files();
        Ok(picked
            .unwrap_or_default()
            .into_iter()
            .filter_map(|f| f.into_path().ok())
            .collect())
    })
    .await?;
    if paths.is_empty() {
        return Ok(Vec::new());
    }
    let app_bg = app.clone();
    blocking(move || {
        let mut saved = Vec::new();
        for p in paths {
            if let Some(rel) = copy_image_file_into_notes(&app_bg, &p)? {
                saved.push(rel);
            }
        }
        Ok(saved)
    })
    .await
}

#[tauri::command]
pub async fn notes_delete_image(app: AppHandle, rel_path: String) -> AppResult<()> {
    let norm = rel_path.trim().replace('\\', "/");
    if !norm.starts_with("notes/") || norm.contains("..") {
        return Ok(());
    }
    let app_bg = app.clone();
    blocking(move || {
        notes::voice::cleanup_orphaned_media(&app_bg, &[norm]);
        Ok(())
    })
    .await
}

fn load_note_image_payload(app: &AppHandle, rel_path: &str) -> AppResult<crate::platform::ClipboardPayload> {
    let norm = rel_path.trim().replace('\\', "/");
    if !norm.starts_with("notes/") || norm.contains("..") {
        return Err(AppError::msg("非法的便签图片路径"));
    }
    let abs = state(app).paths.abs(&norm);
    if !abs.is_file() {
        return Err(AppError::msg("图片文件不存在"));
    }
    let is_gif = abs
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("gif"));
    if is_gif {
        return Ok(crate::platform::ClipboardPayload::Files(vec![abs]));
    }
    let bytes = std::fs::read(&abs)?;
    let img = image::load_from_memory(&bytes)
        .map_err(|e| AppError::msg(format!("解码便签图片失败：{e}")))?
        .to_rgba8();
    let is_png = abs
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("png"));
    Ok(crate::platform::ClipboardPayload::Image {
        image: img,
        png: is_png.then_some(bytes),
    })
}

/// 一键复制便签里的图片到系统剪贴板（方便直接粘贴进微信 / 飞书 / 文档）。
#[tauri::command]
pub async fn notes_copy_image(app: AppHandle, rel_path: String) -> AppResult<()> {
    let app_bg = app.clone();
    blocking(move || {
        let payload = load_note_image_payload(&app_bg, &rel_path)?;
        crate::clipboard::write_own(&app_bg, &payload, None)
    })
    .await
}

/// 将便签里的图片拖出便签窗口并在目标窗口松手：直接粘贴到光标所在软件（微信 / 飞书 / 桌面等）。
#[tauri::command]
pub async fn notes_drop_paste_image(app: AppHandle, rel_path: String) -> AppResult<()> {
    let app_bg = app.clone();
    blocking(move || {
        let payload = load_note_image_payload(&app_bg, &rel_path)?;
        crate::clipboard::panel::paste_at_cursor(&app_bg, &payload, None)
    })
    .await
}

/// 保存便签录音二进制到 E 盘应用数据目录 `notes/audio/YYYY/MM/<uuid>.<ext>`。
#[tauri::command]
pub async fn notes_save_audio_bytes(app: AppHandle, req: Request<'_>) -> AppResult<String> {
    let ext = req
        .headers()
        .get("x-meta")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
        .and_then(|v| v.get("ext").and_then(|e| e.as_str()).map(ToOwned::to_owned))
        .unwrap_or_else(|| "wav".to_string());

    let bytes = match req.body() {
        InvokeBody::Raw(b) => b.clone(),
        InvokeBody::Json(_) => return Err(AppError::msg("需要原始音频二进制内容")),
    };

    let app_bg = app.clone();
    blocking(move || notes::voice::save_audio_bytes(&app_bg, &bytes, &ext)).await
}

#[tauri::command]
pub async fn notes_delete_audio(app: AppHandle, rel_path: String) -> AppResult<()> {
    let app_bg = app.clone();
    blocking(move || {
        notes::voice::delete_audio(&app_bg, &rel_path);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn notes_transcribe_audio(
    app: AppHandle,
    rel_path: String,
) -> AppResult<notes::voice::VoiceTranscribeResult> {
    notes::voice::transcribe_audio(&app, &rel_path).await
}

#[tauri::command]
pub async fn notes_polish_transcript(app: AppHandle, text: String) -> AppResult<String> {
    notes::voice::polish_transcript(&app, &text).await
}

// ───────────────────────── 笔记本（文件夹）命令 ─────────────────────────

#[tauri::command]
pub async fn notes_folders_list(app: AppHandle) -> AppResult<Vec<NoteFolder>> {
    blocking(move || state(&app).db.with(|c| store::list_folders(c))).await
}

#[tauri::command]
pub async fn notes_folder_create(
    app: AppHandle,
    input: NewFolderInput,
) -> AppResult<NoteFolder> {
    let app_bg = app.clone();
    let folder = blocking(move || state(&app_bg).db.with(|c| store::create_folder(c, &input))).await?;
    let _ = app.emit(events::NOTES_CHANGED, &folder.id);
    Ok(folder)
}

#[tauri::command]
pub async fn notes_folder_update(
    app: AppHandle,
    input: UpdateFolderInput,
) -> AppResult<NoteFolder> {
    let app_bg = app.clone();
    let folder = blocking(move || state(&app_bg).db.with(|c| store::update_folder(c, &input))).await?;
    let _ = app.emit(events::NOTES_CHANGED, &folder.id);
    Ok(folder)
}

#[tauri::command]
pub async fn notes_folder_delete(app: AppHandle, id: String) -> AppResult<bool> {
    let app_bg = app.clone();
    let deleted = blocking(move || state(&app_bg).db.with(|c| store::delete_folder(c, &id))).await?;
    if deleted {
        let _ = app.emit(events::NOTES_CHANGED, "folder-delete");
    }
    Ok(deleted)
}

#[tauri::command]
pub async fn notes_folder_reorder(app: AppHandle, ordered_ids: Vec<String>) -> AppResult<()> {
    let app_bg = app.clone();
    blocking(move || state(&app_bg).db.with(|c| store::reorder_folders(c, &ordered_ids))).await?;
    let _ = app.emit(events::NOTES_CHANGED, "folder-reorder");
    Ok(())
}

#[tauri::command]
pub async fn notes_move_to_folder(
    app: AppHandle,
    ids: Vec<String>,
    folder_id: Option<String>,
) -> AppResult<usize> {
    let app_bg = app.clone();
    let ids_copy = ids.clone();
    let count = blocking(move || {
        state(&app_bg)
            .db
            .with(|c| store::move_to_folder(c, &ids_copy, folder_id.as_deref()))
    })
    .await?;
    if count > 0 {
        let _ = app.emit(events::NOTES_CHANGED, &ids);
    }
    Ok(count)
}
