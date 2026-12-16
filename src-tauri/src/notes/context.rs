//! 应用上下文纸卡（切换到绑定应用时自动轻柔浮现对应清单，与一次性 @软件 提醒区分）
//! + 屏幕时间截帧回链直跳。

use std::collections::HashMap;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use rusqlite::Connection;
use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::error::AppResult;
use crate::events;
use crate::state::state;

const CONTEXT_COOLDOWN: Duration = Duration::from_secs(30);

fn cooldowns() -> &'static Mutex<HashMap<String, Instant>> {
    static CELL: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
    CELL.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn active_context_card_count(conn: &Connection) -> AppResult<i64> {
    let count: i64 = conn.query_row(
        "SELECT COUNT(1) FROM notes
         WHERE status = 'active' AND appearance_json LIKE '%\"contextApps\"%'",
        [],
        |r| r.get(0),
    )?;
    Ok(count)
}

/// 解析某条便签外观 JSON 中绑定的应用 key 列表。
pub fn parse_context_apps(appearance_json: Option<&str>) -> Vec<String> {
    let Some(raw) = appearance_json else {
        return Vec::new();
    };
    let Ok(val) = serde_json::from_str::<serde_json::Value>(raw) else {
        return Vec::new();
    };
    val.get("contextApps")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| item.as_str())
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

pub fn find_context_notes_for_app(conn: &Connection, app_key: &str) -> AppResult<Vec<String>> {
    let norm = app_key.trim().to_ascii_lowercase();
    if norm.is_empty() {
        return Ok(Vec::new());
    }
    let mut stmt = conn.prepare(
        "SELECT id, appearance_json FROM notes
         WHERE status = 'active' AND appearance_json LIKE '%\"contextApps\"%'
         ORDER BY sort_order ASC, updated_at DESC",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
    })?;
    let mut matched = Vec::new();
    for row in rows {
        let (id, app_json) = row?;
        if parse_context_apps(app_json.as_deref()).iter().any(|k| k == &norm) {
            matched.push(id);
        }
    }
    Ok(matched)
}

/// 前台应用切换时由 `notes::triggers` 协同调用：静默浮现绑定该应用的上下文纸卡。
pub fn on_foreground_app(app: &AppHandle, app_key: &str) {
    let norm = app_key.trim().to_ascii_lowercase();
    if norm.is_empty() {
        return;
    }
    let ids = state(app)
        .db
        .with(|c| find_context_notes_for_app(c, &norm))
        .unwrap_or_default();
    if ids.is_empty() {
        return;
    }

    let now = Instant::now();
    let mut map = cooldowns().lock();
    let mut to_open = Vec::new();
    for id in ids {
        let key = format!("{norm}:{id}");
        if map
            .get(&key)
            .is_some_and(|last| now.duration_since(*last) < CONTEXT_COOLDOWN)
        {
            continue;
        }
        map.insert(key, now);
        to_open.push(id);
    }
    drop(map);

    for note_id in to_open {
        // 仅在尚未可见时轻柔浮现，不打断用户当前输入且不播放闹钟音
        if super::live_editor_label_if_visible(app, &note_id).is_none() {
            if let Err(err) = super::open_editor(app, &note_id, None) {
                tracing::debug!("Context note {note_id} surface skipped: {err}");
            }
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenTimeFrameJumpPayload {
    pub frame_id: i64,
    pub ts_ms: i64,
}

/// 从截帧生成的便签回链直跳到屏幕时间对应截帧时刻。
#[tauri::command]
pub async fn notes_open_source_frame(app: AppHandle, frame_id: i64, ts_ms: i64) -> AppResult<()> {
    crate::screen_record::window::open_window(&app, Some("timeline"));
    let payload = ScreenTimeFrameJumpPayload { frame_id, ts_ms };
    let app_bg = app.clone();
    tauri::async_runtime::spawn(async move {
        // 兼容窗口刚冷启动的场景，发一次即时事件 + 360ms 后补发一次确保已挂载
        let _ = app_bg.emit(events::SCREEN_TIME_LOCATE_FRAME, &payload);
        tokio::time::sleep(Duration::from_millis(360)).await;
        let _ = app_bg.emit(events::SCREEN_TIME_LOCATE_FRAME, &payload);
    });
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
    fn finds_only_active_notes_matching_context_app_key() {
        let db = Db::open_in_memory().unwrap();
        let (n1, n2) = db
            .with(|c| {
                let a = store::create(
                    c,
                    &NewNoteInput {
                        title: Some("Code Checklist".into()),
                        appearance: Some(serde_json::json!({
                            "version": 1,
                            "contextApps": ["Code", "Cursor"]
                        })),
                        ..Default::default()
                    },
                )?;
                let b = store::create(
                    c,
                    &NewNoteInput {
                        title: Some("Meeting".into()),
                        appearance: Some(serde_json::json!({
                            "version": 1,
                            "contextApps": ["zoom"]
                        })),
                        ..Default::default()
                    },
                )?;
                Ok((a, b))
            })
            .unwrap();

        let code_hits = db.with(|c| find_context_notes_for_app(c, "code")).unwrap();
        assert_eq!(code_hits, vec![n1.id.clone()]);
        let zoom_hits = db.with(|c| find_context_notes_for_app(c, "ZOOM")).unwrap();
        assert_eq!(zoom_hits, vec![n2.id]);
        assert_eq!(db.with(|c| active_context_card_count(c)).unwrap(), 2);
    }
}
