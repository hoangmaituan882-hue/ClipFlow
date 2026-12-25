//! 专注计时器与工具箱快捷动作全部 Tauri IPC 命令（全异步 `blocking(...)` 避免阻塞主线程）。

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use tauri::AppHandle;

use super::blocking;
use crate::error::{AppError, AppResult};
use crate::focus::{
    self, FocusCategory, FocusCategoryInput, FocusCategoryRule, FocusCategoryRuleInput,
    FocusFinishResult, FocusInsightsReport, FocusRecentPreset, FocusReviewReport,
    FocusSessionSummary, FocusStartInput, FocusTimerSnapshot,
};
use crate::hotkeys::{self, HotkeyAction};

static DELAYED_CAPTURE_PENDING: AtomicBool = AtomicBool::new(false);

struct DelayedCaptureGuard;
impl Drop for DelayedCaptureGuard {
    fn drop(&mut self) {
        DELAYED_CAPTURE_PENDING.store(false, Ordering::SeqCst);
    }
}

#[tauri::command]
pub async fn focus_snapshot(app: AppHandle) -> AppResult<FocusTimerSnapshot> {
    Ok(focus::snapshot(&app))
}

#[tauri::command]
pub async fn focus_categories_list(
    app: AppHandle,
    include_archived: Option<bool>,
) -> AppResult<Vec<FocusCategory>> {
    blocking(move || focus::list_categories(&app, include_archived.unwrap_or(false))).await
}

#[tauri::command]
pub async fn focus_category_save(
    app: AppHandle,
    input: FocusCategoryInput,
) -> AppResult<FocusCategory> {
    blocking(move || focus::save_category(&app, input)).await
}

#[tauri::command]
pub async fn focus_category_delete(
    app: AppHandle,
    id: String,
    mode: Option<String>,
    merge_into: Option<String>,
) -> AppResult<()> {
    blocking(move || {
        focus::delete_category(
            &app,
            &id,
            mode.as_deref().unwrap_or("archive"),
            merge_into.as_deref(),
        )
    })
    .await
}

#[tauri::command]
pub async fn focus_category_rules_list(
    app: AppHandle,
    category_id: Option<String>,
) -> AppResult<Vec<FocusCategoryRule>> {
    blocking(move || focus::list_category_rules(&app, category_id.as_deref())).await
}

#[tauri::command]
pub async fn focus_category_rule_save(
    app: AppHandle,
    input: FocusCategoryRuleInput,
) -> AppResult<FocusCategoryRule> {
    blocking(move || focus::save_category_rule(&app, input)).await
}

#[tauri::command]
pub async fn focus_category_rule_delete(app: AppHandle, id: i64) -> AppResult<()> {
    blocking(move || focus::delete_category_rule(&app, id)).await
}

#[tauri::command]
pub async fn focus_start(app: AppHandle, input: FocusStartInput) -> AppResult<FocusTimerSnapshot> {
    blocking(move || focus::start(&app, input)).await
}

#[tauri::command]
pub async fn focus_pause(app: AppHandle) -> AppResult<FocusTimerSnapshot> {
    blocking(move || focus::pause(&app)).await
}

#[tauri::command]
pub async fn focus_resume(app: AppHandle) -> AppResult<FocusTimerSnapshot> {
    blocking(move || focus::resume(&app)).await
}

#[tauri::command]
pub async fn focus_extend(app: AppHandle, delta_ms: i64) -> AppResult<FocusTimerSnapshot> {
    blocking(move || focus::extend(&app, delta_ms)).await
}

#[tauri::command]
pub async fn focus_finish(
    app: AppHandle,
    discard: Option<bool>,
) -> AppResult<FocusFinishResult> {
    blocking(move || focus::finish(&app, discard.unwrap_or(false))).await
}

#[tauri::command]
pub async fn focus_undo_auto_pause(
    app: AppHandle,
    session_id: Option<String>,
    undo_token: String,
    scope: Option<String>,
) -> AppResult<FocusTimerSnapshot> {
    blocking(move || {
        focus::undo_auto_pause(&app, session_id.as_deref(), &undo_token, scope.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn focus_reclassify_span(
    app: AppHandle,
    session_id: String,
    span_id: i64,
    kind: String,
) -> AppResult<FocusReviewReport> {
    blocking(move || focus::reclassify_span(&app, &session_id, span_id, &kind)).await
}

#[tauri::command]
pub async fn focus_mark_app_aligned(
    app: AppHandle,
    session_id: String,
    category_id: Option<String>,
    match_kind: String,
    pattern: String,
    scope: String,
) -> AppResult<FocusReviewReport> {
    blocking(move || {
        focus::mark_app_aligned(
            &app,
            &session_id,
            category_id.as_deref(),
            &match_kind,
            &pattern,
            &scope,
        )
    })
    .await
}

#[tauri::command]
pub async fn focus_session_review(
    app: AppHandle,
    session_id: String,
) -> AppResult<FocusReviewReport> {
    blocking(move || focus::build_review_report(&app, &session_id)).await
}

#[tauri::command]
pub async fn focus_sessions_recent(
    app: AppHandle,
    limit: Option<usize>,
    category_id: Option<String>,
) -> AppResult<Vec<FocusSessionSummary>> {
    blocking(move || {
        focus::list_recent_sessions(&app, limit.unwrap_or(30), category_id.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn focus_recent_presets(
    app: AppHandle,
    limit: Option<usize>,
) -> AppResult<Vec<FocusRecentPreset>> {
    blocking(move || focus::list_recent_presets(&app, limit.unwrap_or(8))).await
}

#[tauri::command]
pub async fn focus_toggle_widget_popout(app: AppHandle) -> AppResult<FocusTimerSnapshot> {
    blocking(move || Ok(focus::widget::toggle_popout(&app))).await
}

#[tauri::command]
pub async fn focus_insights(
    app: AppHandle,
    days: Option<u32>,
    category_id: Option<String>,
) -> AppResult<FocusInsightsReport> {
    blocking(move || focus::build_insights(&app, days.unwrap_or(7), category_id.as_deref())).await
}

/// 工具箱一键动作（延时截图 / 贴图 / 输入翻译 / AI）。
#[tauri::command]
pub async fn tool_launch_action(app: AppHandle, id: String) -> AppResult<()> {
    match id.trim() {
        "capture-delayed" => {
            if DELAYED_CAPTURE_PENDING.swap(true, Ordering::SeqCst) {
                return Ok(());
            }
            let app_bg = app.clone();
            if let Err(err) = std::thread::Builder::new()
                .name("capture-delayed".into())
                .spawn(move || {
                    let _guard = DelayedCaptureGuard;
                    std::thread::sleep(Duration::from_secs(3));
                    crate::capture::stash_main(&app_bg);
                    hotkeys::dispatch(&app_bg, HotkeyAction::Capture);
                })
            {
                DELAYED_CAPTURE_PENDING.store(false, Ordering::SeqCst);
                return Err(AppError::msg(format!("启动延时截图失败：{err}")));
            }
            Ok(())
        }
        "pin-clipboard" => {
            hotkeys::dispatch(&app, HotkeyAction::PinClipboard);
            Ok(())
        }
        "pin-restore" => {
            if !matches!(crate::pin::restore_last(&app), Ok(true)) {
                crate::wm::toast(&app, "info", "没有刚关闭的贴图");
            }
            Ok(())
        }
        "pin-release-through" => {
            crate::pin::release_click_through(&app);
            Ok(())
        }
        "input-translate" => {
            hotkeys::dispatch(&app, HotkeyAction::InputTranslate);
            Ok(())
        }
        "ai" => {
            hotkeys::dispatch(&app, HotkeyAction::Ai);
            Ok(())
        }
        other => Err(AppError::msg(format!("未知工具动作：{other}"))),
    }
}
