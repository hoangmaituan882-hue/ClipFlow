//! 剪贴板「收集模式」：开启后自动把新复制的文本按段落/引用/待办追加到目标便签，
//! 经统一版本控制写入，支持灵动岛常驻状态栏与一步撤销。

use std::sync::OnceLock;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use crate::error::AppResult;
use crate::events;
use crate::state::state;
use crate::storage::notes::{self as store, UpdateNoteInput};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum CollectorMode {
    Paragraph,
    Quote,
    Todo,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteCollectorState {
    pub active: bool,
    pub note_id: String,
    pub note_title: String,
    pub mode: CollectorMode,
    pub count: u32,
    pub can_undo: bool,
}

struct CollectorSession {
    note_id: String,
    note_title: String,
    mode: CollectorMode,
    count: u32,
    last_prev_body: Option<String>,
    last_text: String,
    last_at: Option<Instant>,
}

fn slot() -> &'static Mutex<Option<CollectorSession>> {
    static CELL: OnceLock<Mutex<Option<CollectorSession>>> = OnceLock::new();
    CELL.get_or_init(|| Mutex::new(None))
}

fn snapshot(guard: &Option<CollectorSession>) -> Option<NoteCollectorState> {
    guard.as_ref().map(|s| NoteCollectorState {
        active: true,
        note_id: s.note_id.clone(),
        note_title: s.note_title.clone(),
        mode: s.mode,
        count: s.count,
        can_undo: s.last_prev_body.is_some(),
    })
}

fn emit_state(app: &AppHandle, state_opt: Option<NoteCollectorState>) {
    let _ = app.emit(events::NOTES_COLLECTOR_CHANGED, state_opt);
}

pub fn format_collected_text(raw: &str, mode: CollectorMode) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    match mode {
        CollectorMode::Paragraph => trimmed.to_string(),
        CollectorMode::Quote => trimmed
            .lines()
            .map(|line| format!("> {}", line.trim_end()))
            .collect::<Vec<_>>()
            .join("\n"),
        CollectorMode::Todo => trimmed
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .map(|line| {
                let cleaned = line
                    .trim_start_matches(|c: char| matches!(c, '-' | '*' | '•' | '·'))
                    .trim();
                format!("- [ ] {}", if cleaned.is_empty() { line } else { cleaned })
            })
            .collect::<Vec<_>>()
            .join("\n"),
    }
}

/// 剪贴板捕获新文本后调用：若收集模式开启则自动追加到目标便签。
pub fn on_clipboard_text(app: &AppHandle, raw_text: &str) {
    let trimmed = raw_text.trim();
    if trimmed.is_empty() {
        return;
    }
    let (note_id, mode) = {
        let mut guard = slot().lock();
        let Some(sess) = guard.as_mut() else {
            return;
        };
        if sess.last_text == trimmed
            && sess
                .last_at
                .is_some_and(|t| t.elapsed() < Duration::from_millis(1200))
        {
            return;
        }
        sess.last_text = trimmed.to_string();
        sess.last_at = Some(Instant::now());
        (sess.note_id.clone(), sess.mode)
    };

    let addition = format_collected_text(trimmed, mode);
    if addition.is_empty() {
        return;
    }

    let update_res = state(app).db.with(|c| {
        let cur = store::get(c, &note_id)?;
        let prev_body = cur.body.clone();
        let sep = if prev_body.is_empty() {
            ""
        } else if prev_body.ends_with('\n') {
            "\n"
        } else {
            "\n\n"
        };
        let next_body = format!("{prev_body}{sep}{addition}");
        let (saved, _) = store::update_checked(
            c,
            &UpdateNoteInput {
                id: cur.id.clone(),
                expected_revision: Some(cur.revision),
                body: Some(next_body),
                ..Default::default()
            },
        )?;
        Ok((prev_body, saved))
    });

    match update_res {
        Ok((prev_body, saved)) => {
            super::folder_sync::on_note_changed(app, &saved);
            crate::sync::on_note_changed(app, &saved);
            let _ = app.emit(
                events::NOTES_PATCHED,
                serde_json::json!({
                    "noteId": saved.id,
                    "revision": saved.revision,
                    "changedFields": ["body"],
                    "sourceWindow": "collector",
                }),
            );
            let _ = app.emit(events::NOTES_CHANGED, &saved.id);
            let snap = {
                let mut guard = slot().lock();
                if let Some(sess) = guard.as_mut().filter(|s| s.note_id == saved.id) {
                    sess.note_title = saved.title.clone();
                    sess.count += 1;
                    sess.last_prev_body = Some(prev_body);
                }
                snapshot(&guard)
            };
            emit_state(app, snap);
        }
        Err(crate::error::AppError::NotFound(_)) => {
            let mut guard = slot().lock();
            *guard = None;
            emit_state(app, None);
        }
        Err(err) => {
            tracing::warn!("Clipboard collector append failed: {err}");
        }
    }
}

#[tauri::command]
pub async fn notes_collector_status() -> AppResult<Option<NoteCollectorState>> {
    Ok(snapshot(&slot().lock()))
}

#[tauri::command]
pub async fn notes_collector_start(
    app: AppHandle,
    note_id: String,
    mode: CollectorMode,
) -> AppResult<NoteCollectorState> {
    let note = state(&app).db.with(|c| store::get(c, &note_id))?;
    let snap = {
        let mut guard = slot().lock();
        *guard = Some(CollectorSession {
            note_id: note.id,
            note_title: note.title,
            mode,
            count: 0,
            last_prev_body: None,
            last_text: String::new(),
            last_at: None,
        });
        snapshot(&guard).unwrap()
    };
    emit_state(&app, Some(snap.clone()));
    Ok(snap)
}

#[tauri::command]
pub async fn notes_collector_stop(app: AppHandle) -> AppResult<()> {
    {
        let mut guard = slot().lock();
        *guard = None;
    }
    emit_state(&app, None);
    Ok(())
}

#[tauri::command]
pub async fn notes_collector_undo(app: AppHandle) -> AppResult<Option<NoteCollectorState>> {
    let target = {
        let mut guard = slot().lock();
        let Some(sess) = guard.as_mut() else {
            return Ok(None);
        };
        let Some(prev_body) = sess.last_prev_body.take() else {
            return Ok(snapshot(&guard));
        };
        (sess.note_id.clone(), prev_body)
    };
    let (saved, _) = state(&app).db.with(|c| {
        let cur = store::get(c, &target.0)?;
        store::update_checked(
            c,
            &UpdateNoteInput {
                id: cur.id,
                expected_revision: Some(cur.revision),
                body: Some(target.1),
                ..Default::default()
            },
        )
    })?;
    super::folder_sync::on_note_changed(&app, &saved);
    crate::sync::on_note_changed(&app, &saved);
    let _ = app.emit(
        events::NOTES_PATCHED,
        serde_json::json!({
            "noteId": saved.id,
            "revision": saved.revision,
            "changedFields": ["body"],
            "sourceWindow": "collector",
        }),
    );
    let _ = app.emit(events::NOTES_CHANGED, &saved.id);
    let snap = {
        let mut guard = slot().lock();
        if let Some(sess) = guard.as_mut().filter(|s| s.note_id == saved.id) {
            sess.count = sess.count.saturating_sub(1);
        }
        snapshot(&guard)
    };
    emit_state(&app, snap.clone());
    Ok(snap)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_collected_text_across_all_three_modes() {
        assert_eq!(
            format_collected_text("  Hello world  ", CollectorMode::Paragraph),
            "Hello world"
        );
        assert_eq!(
            format_collected_text("Line 1\nLine 2", CollectorMode::Quote),
            "> Line 1\n> Line 2"
        );
        assert_eq!(
            format_collected_text("• 买牛奶\n- 取快递\n\n买苹果", CollectorMode::Todo),
            "- [ ] 买牛奶\n- [ ] 取快递\n- [ ] 买苹果"
        );
    }
}
