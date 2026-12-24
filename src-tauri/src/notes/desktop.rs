use rusqlite::{params, OptionalExtension};
use serde::Deserialize;
use tauri::{AppHandle, Manager, WebviewWindow};

use super::{editor_bindings, EDITOR_PAD};
use crate::error::{AppError, AppResult};
use crate::platform::{self, MonitorInfo, PhysicalRect};
use crate::state::state;
use crate::storage::now_ms;

pub(super) struct Placement {
    pub(super) monitor: String,
    pub(super) x: f64,
    pub(super) y: f64,
    // Logical paper dimensions exclude the transparent shadow margin.
    pub(super) width: f64,
    pub(super) height: f64,
}

impl Placement {
    pub(super) fn rect(&self, area: PhysicalRect, scale: f64) -> PhysicalRect {
        let size = |value: f64, available: u32| {
            ((value + 2.0 * EDITOR_PAD) * scale).round().min(available as f64) as u32
        };
        let width = size(self.width, area.width);
        let height = size(self.height, area.height);
        let x = area.x + (self.x.clamp(0., 1.) * (area.width - width) as f64).round() as i32;
        let y = area.y + (self.y.clamp(0., 1.) * (area.height - height) as f64).round() as i32;
        PhysicalRect::new(x, y, width, height)
    }

    pub(super) fn restore_rect(&self) -> Option<PhysicalRect> {
        let screens = platform::list_monitors().ok()?;
        let monitor = screens.iter().find(|m| m.name == self.monitor)
            .or_else(|| screens.iter().find(|m| m.is_primary))
            .or_else(|| screens.first())?;
        Some(self.rect(monitor.work_area, monitor.scale_factor))
    }

    pub(super) fn capture(window: &WebviewWindow) -> AppResult<(Self, MonitorInfo)> {
        let pos = window.outer_position()?;
        let size = window.outer_size()?;
        let screens = platform::list_monitors()?;
        let monitor = screens.iter().find(|m| m.bounds.contains_point(
            pos.x + (size.width / 2) as i32, pos.y + (size.height / 2) as i32,
        )).or_else(|| screens.iter().find(|m| m.is_primary))
          .or_else(|| screens.first()).ok_or_else(|| AppError::msg("No display available"))?;
        let area = monitor.work_area;
        let ratio = |offset: i32, available: u32, length: u32| {
            (offset as f64 / available.saturating_sub(length).max(1) as f64).clamp(0., 1.)
        };
        let scale = window.scale_factor()?;
        Ok((Self {
            monitor: monitor.name.clone(),
            x: ratio(pos.x - area.x, area.width, size.width),
            y: ratio(pos.y - area.y, area.height, size.height),
            width: size.width as f64 / scale - 2. * EDITOR_PAD,
            height: size.height as f64 / scale - 2. * EDITOR_PAD,
        }, monitor.clone()))
    }
}

pub(super) fn load(app: &AppHandle, id: &str) -> AppResult<Option<Placement>> {
    state(app).db.with(|db| {
        Ok(db.query_row(
            "SELECT monitor_id,x_ratio,y_ratio,width,height FROM note_desktop_placements
             WHERE note_id=?1 AND resident=1 AND display_mode='card'",
            [id],
            |r| Ok(Placement {
                monitor: r.get(0)?, x: r.get(1)?, y: r.get(2)?, width: r.get(3)?, height: r.get(4)?,
            }),
        ).optional()?)
    })
}

pub(super) fn resident(app: &AppHandle, id: &str) -> bool {
    matches!(load(app, id), Ok(Some(_)))
}

pub(super) fn release(app: &AppHandle, id: &str) {
    if let Err(error) = state(app).db.with(|db| {
        db.execute("UPDATE note_desktop_placements SET resident=0,display_mode='editor',updated_at=?2
                    WHERE note_id=?1 AND resident=1", params![id, now_ms()])?;
        Ok(())
    }) {
        tracing::warn!("Failed to release desktop note: {error}");
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DesktopAction {
    Read,
    Card,
    Remember,
    Square,
    Wide,
    Tall,
    Edit,
    Return,
    Detach,
}

#[tauri::command]
pub async fn notes_desktop(
    app: AppHandle, window: WebviewWindow, id: String, action: DesktopAction,
) -> AppResult<bool> {
    use DesktopAction::*;
    if editor_bindings().lock().get(window.label()) != Some(&id) {
        return Err(AppError::msg("note_conflict"));
    }
    let saved = load(&app, &id)?;
    match action {
        Read => return Ok(saved.is_some()),
        Remember if saved.is_none() || super::is_editor_closing(window.label()) => return Ok(false),
        Return => {
            if let Some(rect) = saved.and_then(|p| p.restore_rect()) {
                platform::place_window(&window, rect.x, rect.y, rect.width, rect.height)?;
                return Ok(true);
            }
            return Ok(false);
        }
        _ => {}
    }
    let (mut placement, monitor) = Placement::capture(&window)?;
    let dimensions = match action {
        Square => Some((220., 220.)),
        Wide => Some((360., 180.)),
        Tall => Some((300., 390.)),
        Edit | Detach => Some((placement.width.max(344.), placement.height.max(344.))),
        _ => None,
    };
    if let Some((width, height)) = dimensions {
        placement.width = width;
        placement.height = height;
        let rect = placement.rect(monitor.work_area, monitor.scale_factor);
        platform::place_window(&window, rect.x, rect.y, rect.width, rect.height)?;
    }
    if matches!(action, Edit) {
        return Ok(false);
    }
    if matches!(action, Detach) {
        release(&app, &id);
        return Ok(false);
    }
    state(&app).db.with(|db| {
        // A late move event must never reactivate a dismissed card.
        db.execute(
            "INSERT INTO note_desktop_placements
             (note_id,display_mode,resident,monitor_id,x_ratio,y_ratio,width,height,updated_at)
             VALUES (?1,'card',1,?2,?3,?4,?5,?6,?7)
             ON CONFLICT(note_id) DO UPDATE SET display_mode='card',resident=1,
             monitor_id=excluded.monitor_id,x_ratio=excluded.x_ratio,y_ratio=excluded.y_ratio,
             width=excluded.width,height=excluded.height,updated_at=excluded.updated_at
             WHERE resident=1 OR ?8",
            params![id, placement.monitor, placement.x, placement.y, placement.width,
                    placement.height, now_ms(), matches!(action, Card)],
        )?;
        Ok(true)
    })
}

pub fn restore(app: &AppHandle) {
    let ids = state(app).db.with(|db| {
        let mut stmt = db.prepare(
            "SELECT note_id FROM note_desktop_placements JOIN notes ON notes.id=note_id
             WHERE resident=1 AND restore_on_startup=1 AND display_mode='card' AND status='active'
             AND stack_id IS NULL ORDER BY note_desktop_placements.updated_at",
        )?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    });
    for id in ids.unwrap_or_default() {
        if let Err(error) = super::open_editor_for_restore(app, &id) {
            tracing::warn!("Could not restore desktop note: {error}");
        }
    }
    super::stacks::restore(app);
}

/// 补建此前隐藏后已被 `lifecycle` 自动释放的常驻桌面纸卡与桌面卡组。
fn restore_missing(app: &AppHandle) {
    let ids = state(app).db.with(|db| {
        let mut stmt = db.prepare(
            "SELECT note_id FROM note_desktop_placements JOIN notes ON notes.id=note_id
             WHERE resident=1 AND display_mode='card' AND status='active'
             AND stack_id IS NULL ORDER BY note_desktop_placements.updated_at",
        )?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    });
    let bound_ids: std::collections::HashSet<String> = {
        let map = editor_bindings().lock();
        map.iter()
            .filter(|(lbl, _)| app.get_webview_window(lbl).is_some())
            .map(|(_, nid)| nid.clone())
            .collect()
    };
    for id in ids.unwrap_or_default() {
        if !bound_ids.contains(&id) && app.get_webview_window(&super::editor_label(&id)).is_none() {
            if let Err(error) = super::open_editor_for_restore(app, &id) {
                tracing::warn!("Could not restore desktop note: {error}");
            }
        }
    }
    let stack_total: i64 = state(app)
        .db
        .with(|db| {
            Ok(db.query_row("SELECT COUNT(*) FROM note_desktop_stacks", [], |r| r.get(0))?)
        })
        .unwrap_or(0);
    if (super::stacks::live_stack_labels(app).len() as i64) < stack_total {
        super::stacks::restore(app);
    }
}

/// 一键切换全部常驻桌面纸卡与桌面卡组的显示/隐藏，保留原始坐标与置顶态，不清除 `resident` 记录。
/// 隐藏超过 20 秒后由 `lifecycle` 自动销毁 WebView 进程释放内存，再次切换可见时自动按 `restore_missing()` 重建。
pub fn toggle_all_visible(app: &AppHandle) {
    let mut resident_windows: Vec<String> = {
        let map = editor_bindings().lock();
        map.iter()
            .filter(|(lbl, nid)| {
                app.get_webview_window(lbl).is_some()
                    && (lbl.starts_with(super::stacks::STACK_PREFIX) || resident(app, nid))
            })
            .map(|(lbl, _)| lbl.clone())
            .collect()
    };
    for lbl in super::stacks::live_stack_labels(app) {
        if !resident_windows.contains(&lbl) {
            resident_windows.push(lbl);
        }
    }
    let any_visible = resident_windows.iter().any(|lbl| {
        app.get_webview_window(lbl)
            .is_some_and(|w| platform::is_window_visible(&w))
    });
    if any_visible {
        let ui = app.clone();
        let _ = app.run_on_main_thread(move || {
            for lbl in resident_windows {
                if let Some(win) = ui.get_webview_window(&lbl) {
                    platform::hide_window(&win);
                }
            }
            crate::lifecycle::wake_sweep();
        });
    } else if !resident_windows.is_empty() {
        let ui = app.clone();
        let _ = app.run_on_main_thread(move || {
            for lbl in resident_windows {
                if let Some(win) = ui.get_webview_window(&lbl) {
                    let _ = win.unminimize();
                    let _ = win.show();
                }
            }
        });
        restore_missing(app);
    } else {
        restore_missing(app);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn logical_paper_includes_shadow_and_stays_on_screen() {
        for scale in [1., 1.25, 1.5] {
            let paper = Placement {
                monitor: String::new(), x: -0.5, y: 1.4, width: 360., height: 180.,
            };
            let area = PhysicalRect::new(-1920, -180, 1920, 1040);
            let rect = paper.rect(area, scale);
            assert_eq!(rect.x, area.x);
            assert_eq!(rect.y + rect.height as i32, 860);
            assert_eq!(rect.width as f64, 408. * scale);
            assert_eq!(rect.height as f64, 228. * scale);
        }
    }
}
