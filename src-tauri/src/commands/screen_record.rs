//! 「屏幕时间」全部 Tauri IPC 命令（全异步 `blocking(...)` 防止阻塞主线程）。

use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter};

use crate::commands::blocking;
use crate::error::AppResult;
use crate::screen_record::ai_health::{self as sr_health, ProviderProbeResult, SrAiHealthReport};
use crate::screen_record::assistant::{
    self as sr_ai, SrAiConversation, SrAiMessage, SrAiStreamEvent,
};
use crate::screen_record::dynamics::{
    self as sr_dyn, DynamicsBatchStatus, DynamicsDaySnapshot,
};
use crate::screen_record::island_bridge::{self, IslandScreenTimePayload};
use crate::screen_record::life::{self as sr_life, LifeFileContent, LifeOverview};
use crate::screen_record::manual_backfill::{
    self as sr_backfill, ApplyBackfillResult, ManualBackfillDraft, ParseBackfillResult,
};
use crate::screen_record::ocr_pipeline::{
    self as sr_ocr, LocalOcrBackfillStatus, OcrQueueStats, ReocrFrameResult,
};
use crate::screen_record::pulse::{self as sr_pulse, PulseRangeSnapshot};
use crate::screen_record::pulse_categories::{self as sr_cats, PulseCategoriesDocument};
use crate::screen_record::pulse_sensors::PulseCollectConfig;
use crate::screen_record::recall_stream::{self as sr_recall, RecallStreamEvent};
use crate::screen_record::storage_stats::{
    self as st_store, ClearCacheResult, LegacyRecompressPreview, LegacyRecompressStatus,
    MaintenancePolicyInput, MaintenancePreview, MaintenanceSettingsView, SetCaptureDirResult,
    StorageOverview,
};
use crate::screen_record::{self as svc, ScreenRecordLiveTick};
use crate::settings::ScreenRecordMaintenanceRun;
use crate::storage::notes::NoteItem;
use crate::storage::screen_record::{
    AppCardSummary, AppDetailReport, AskMemoryReply, DayFramesSnapshot, DayGapItem, DayOverview,
    ManualSessionInput, MonthOverview, SidebarSummary, SrApp, SrCalendarEvent, SrEventItem,
    SrFrameItem, SrProject, SrRule, UpdateAppConfigInput, UpdateManualSessionInput,
    UpsertCalendarEventInput, UpsertProjectInput, UpsertRuleInput, WeekOverview,
};

#[tauri::command]
pub async fn screen_record_day_overview(
    app: AppHandle,
    day_key: Option<String>,
) -> AppResult<DayOverview> {
    blocking(move || svc::query_day_overview(&app, day_key.as_deref())).await
}

#[tauri::command]
pub async fn screen_record_week_overview(
    app: AppHandle,
    end_day_key: Option<String>,
) -> AppResult<WeekOverview> {
    blocking(move || svc::query_week_overview(&app, end_day_key.as_deref())).await
}

#[tauri::command]
pub async fn screen_record_month_overview(
    app: AppHandle,
    year: i32,
    month: u32,
) -> AppResult<MonthOverview> {
    blocking(move || svc::query_month_overview(&app, year, month)).await
}

#[tauri::command]
pub async fn screen_record_sidebar_summary(
    app: AppHandle,
    day_key: Option<String>,
) -> AppResult<SidebarSummary> {
    blocking(move || svc::query_sidebar_summary(&app, day_key.as_deref())).await
}

#[tauri::command]
pub async fn screen_record_apps_summary(
    app: AppHandle,
    day_key: Option<String>,
) -> AppResult<Vec<AppCardSummary>> {
    blocking(move || svc::query_apps_summary(&app, day_key.as_deref())).await
}

#[tauri::command]
pub async fn screen_record_app_detail(
    app: AppHandle,
    app_id: i64,
    day_key: Option<String>,
    range_days: Option<i64>,
) -> AppResult<AppDetailReport> {
    blocking(move || svc::query_app_detail(&app, app_id, day_key.as_deref(), range_days.unwrap_or(1)))
        .await
}

#[tauri::command]
pub async fn screen_record_day_frames(
    app: AppHandle,
    day_key: Option<String>,
    app_id: Option<i64>,
    filter: Option<String>,
    newest_first: Option<bool>,
    limit: Option<i64>,
    offset: Option<i64>,
) -> AppResult<DayFramesSnapshot> {
    blocking(move || {
        svc::query_day_frames(
            &app,
            day_key.as_deref(),
            app_id,
            filter.as_deref().unwrap_or("all"),
            newest_first.unwrap_or(true),
            limit.unwrap_or(2000),
            offset.unwrap_or(0),
        )
    })
    .await
}

#[tauri::command]
pub async fn screen_record_update_frame_note(
    app: AppHandle,
    frame_id: i64,
    note: String,
) -> AppResult<bool> {
    blocking(move || st_store::update_frame_note(&app, frame_id, &note)).await
}

#[tauri::command]
pub async fn screen_record_reveal_frame_in_folder(
    app: AppHandle,
    frame_id: i64,
) -> AppResult<()> {
    blocking(move || st_store::reveal_frame_in_folder(&app, frame_id)).await
}

#[tauri::command]
pub async fn screen_record_search_frames(
    app: AppHandle,
    query: String,
    app_id: Option<i64>,
    day_key: Option<String>,
    starred_only: Option<bool>,
    limit: Option<i64>,
) -> AppResult<Vec<SrFrameItem>> {
    blocking(move || {
        svc::search_frames(
            &app,
            &query,
            app_id,
            day_key.as_deref(),
            starred_only.unwrap_or(false),
            limit.unwrap_or(60),
        )
    })
    .await
}

#[tauri::command]
pub async fn screen_record_replay_frames(
    app: AppHandle,
    end_day_key: Option<String>,
    range_days: Option<i64>,
    app_id: Option<i64>,
) -> AppResult<Vec<SrFrameItem>> {
    blocking(move || {
        svc::list_replay_frames(&app, end_day_key.as_deref(), range_days.unwrap_or(1), app_id)
    })
    .await
}

#[tauri::command]
pub async fn screen_record_export_replay_gif(
    app: AppHandle,
    rel_paths: Vec<String>,
    fps: Option<u16>,
) -> AppResult<String> {
    blocking(move || svc::export_replay_gif(&app, &rel_paths, fps.unwrap_or(8))).await
}

#[tauri::command]
pub async fn screen_record_delete_app_frames(app: AppHandle, app_id: i64) -> AppResult<usize> {
    blocking(move || svc::delete_app_frames(&app, app_id)).await
}

#[tauri::command]
pub async fn screen_record_delete_frame(app: AppHandle, frame_id: i64) -> AppResult<bool> {
    blocking(move || svc::delete_frame(&app, frame_id)).await
}

#[tauri::command]
pub async fn screen_record_live_tick(app: AppHandle) -> AppResult<ScreenRecordLiveTick> {
    blocking(move || Ok(svc::live_tick(&app))).await
}

#[tauri::command]
pub async fn screen_record_set_paused(app: AppHandle, paused: bool) -> AppResult<bool> {
    blocking(move || svc::set_capture_paused(&app, paused)).await
}

#[tauri::command]
pub async fn screen_record_set_privacy_blur(app: AppHandle, blur: bool) -> AppResult<bool> {
    blocking(move || svc::set_privacy_blur(&app, blur)).await
}

#[tauri::command]
pub async fn screen_record_open_window(app: AppHandle, tab: Option<String>) -> AppResult<()> {
    svc::open_window(&app, tab.as_deref());
    Ok(())
}

#[tauri::command]
pub async fn screen_record_open_simple_window(
    app: AppHandle,
    section: Option<String>,
) -> AppResult<()> {
    svc::open_simple_window(&app, section.as_deref());
    Ok(())
}

#[tauri::command]
pub async fn screen_record_toggle_resume_window(app: AppHandle) -> AppResult<()> {
    svc::toggle_resume_window(&app);
    Ok(())
}

#[tauri::command]
pub async fn screen_record_open_settings_window(
    app: AppHandle,
    section: Option<String>,
) -> AppResult<()> {
    svc::open_settings_window(&app, section.as_deref());
    Ok(())
}

#[tauri::command]
pub async fn screen_record_focus_last_flow() -> AppResult<bool> {
    blocking(|| Ok(svc::focus_last_flow_window())).await
}

#[tauri::command]
pub async fn screen_record_add_manual_session(
    app: AppHandle,
    input: ManualSessionInput,
) -> AppResult<i64> {
    blocking(move || svc::insert_manual_session(&app, input)).await
}

#[tauri::command]
pub async fn screen_record_projects_list(app: AppHandle) -> AppResult<Vec<SrProject>> {
    blocking(move || svc::list_projects(&app)).await
}

#[tauri::command]
pub async fn screen_record_project_upsert(
    app: AppHandle,
    input: UpsertProjectInput,
) -> AppResult<SrProject> {
    blocking(move || svc::upsert_project(&app, input)).await
}

#[tauri::command]
pub async fn screen_record_project_delete(app: AppHandle, id: String) -> AppResult<bool> {
    blocking(move || svc::delete_project(&app, &id)).await
}

#[tauri::command]
pub async fn screen_record_rules_list(app: AppHandle) -> AppResult<Vec<SrRule>> {
    blocking(move || svc::list_rules(&app)).await
}

#[tauri::command]
pub async fn screen_record_rule_create(app: AppHandle, input: UpsertRuleInput) -> AppResult<SrRule> {
    blocking(move || svc::create_rule(&app, input)).await
}

#[tauri::command]
pub async fn screen_record_rule_toggle(app: AppHandle, id: i64, enabled: bool) -> AppResult<bool> {
    blocking(move || svc::toggle_rule(&app, id, enabled)).await
}

#[tauri::command]
pub async fn screen_record_rule_delete(app: AppHandle, id: i64) -> AppResult<bool> {
    blocking(move || svc::delete_rule(&app, id)).await
}

#[tauri::command]
pub async fn screen_record_app_update(
    app: AppHandle,
    input: UpdateAppConfigInput,
) -> AppResult<SrApp> {
    blocking(move || svc::update_app_config(&app, input)).await
}

#[tauri::command]
pub async fn screen_record_session_reclassify(
    app: AppHandle,
    session_id: i64,
    stage: Option<String>,
    project_id: Option<String>,
    clear_project: Option<bool>,
) -> AppResult<bool> {
    blocking(move || {
        let proj = if clear_project == Some(true) {
            Some(None)
        } else {
            project_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(Some)
        };
        svc::reclassify_session(&app, session_id, stage.as_deref(), proj)
    })
    .await
}

#[tauri::command]
pub async fn screen_record_memory_read(app: AppHandle) -> AppResult<String> {
    blocking(move || svc::read_memory_md(&app)).await
}

#[tauri::command]
pub async fn screen_record_memory_write(app: AppHandle, content: String) -> AppResult<String> {
    blocking(move || svc::write_memory_md(&app, &content)).await
}

#[tauri::command]
pub async fn screen_record_events_list(
    app: AppHandle,
    day_key: Option<String>,
    window_mins: Option<i64>,
    force_rebuild: Option<bool>,
) -> AppResult<Vec<SrEventItem>> {
    blocking(move || {
        svc::list_events(
            &app,
            day_key.as_deref(),
            window_mins.unwrap_or(15),
            force_rebuild.unwrap_or(false),
        )
    })
    .await
}

#[tauri::command]
pub async fn screen_record_standup_md(
    app: AppHandle,
    day_key: Option<String>,
) -> AppResult<String> {
    blocking(move || svc::export_standup_md(&app, day_key.as_deref())).await
}

#[tauri::command]
pub async fn screen_record_ask_memory(
    app: AppHandle,
    question: String,
    day_key: Option<String>,
) -> AppResult<AskMemoryReply> {
    blocking(move || svc::ask_memory(&app, &question, day_key.as_deref())).await
}

#[tauri::command]
pub async fn screen_record_ask_memory_stream(
    app: AppHandle,
    run_id: String,
    question: String,
    day_key: Option<String>,
    on_event: Channel<RecallStreamEvent>,
) -> AppResult<()> {
    blocking(move || {
        sr_recall::ask_memory_stream(&app, &run_id, &question, day_key.as_deref(), on_event)
    })
    .await
}

#[tauri::command]
pub async fn screen_record_ask_memory_cancel(run_id: String) -> AppResult<()> {
    sr_recall::cancel_recall_stream(&run_id);
    Ok(())
}

#[tauri::command]
pub async fn screen_record_island_state() -> AppResult<Option<IslandScreenTimePayload>> {
    Ok(svc::island_state())
}

#[tauri::command]
pub async fn screen_record_island_rest(app: AppHandle, minutes: Option<u32>) -> AppResult<i64> {
    Ok(island_bridge::start_rest_break(&app, minutes.unwrap_or(15)))
}

#[tauri::command]
pub async fn screen_record_island_end_rest(app: AppHandle) -> AppResult<()> {
    island_bridge::end_rest_break(&app);
    Ok(())
}

#[tauri::command]
pub async fn screen_record_island_not_drift(
    app: AppHandle,
    match_kind: String,
    pattern: String,
    label: String,
) -> AppResult<SrRule> {
    blocking(move || svc::island_mark_not_drift(&app, &match_kind, &pattern, &label)).await
}

#[tauri::command]
pub async fn screen_record_storage_overview(app: AppHandle) -> AppResult<StorageOverview> {
    blocking(move || st_store::query_storage_overview(&app)).await
}

#[tauri::command]
pub async fn screen_record_maintenance_update(
    app: AppHandle,
    policy: MaintenancePolicyInput,
) -> AppResult<MaintenanceSettingsView> {
    blocking(move || st_store::update_maintenance_settings(&app, policy)).await
}

#[tauri::command]
pub async fn screen_record_maintenance_preview(
    app: AppHandle,
    policy: MaintenancePolicyInput,
) -> AppResult<MaintenancePreview> {
    blocking(move || st_store::preview_maintenance(&app, policy)).await
}

#[tauri::command]
pub async fn screen_record_maintenance_run(
    app: AppHandle,
    policy: MaintenancePolicyInput,
) -> AppResult<ScreenRecordMaintenanceRun> {
    blocking(move || st_store::run_maintenance(&app, policy)).await
}

#[tauri::command]
pub async fn screen_record_set_capture_dir(
    app: AppHandle,
    dir: Option<String>,
    migrate_existing: Option<bool>,
) -> AppResult<SetCaptureDirResult> {
    blocking(move || st_store::set_capture_dir(&app, dir, migrate_existing.unwrap_or(false))).await
}

#[tauri::command]
pub async fn screen_record_open_frames_dir(app: AppHandle) -> AppResult<()> {
    st_store::open_frames_dir(&app)
}

#[tauri::command]
pub async fn screen_record_clear_cache(
    app: AppHandle,
    kind: String,
) -> AppResult<ClearCacheResult> {
    blocking(move || st_store::clear_storage_cache(&app, &kind)).await
}

#[tauri::command]
pub async fn screen_record_recompress_legacy_preview(
    app: AppHandle,
    keep_starred: Option<bool>,
) -> AppResult<LegacyRecompressPreview> {
    blocking(move || st_store::preview_legacy_recompress(&app, keep_starred.unwrap_or(true))).await
}

#[tauri::command]
pub async fn screen_record_recompress_legacy_status() -> AppResult<LegacyRecompressStatus> {
    Ok(st_store::legacy_recompress_status())
}

#[tauri::command]
pub async fn screen_record_recompress_legacy_start(
    app: AppHandle,
    keep_starred: Option<bool>,
) -> AppResult<LegacyRecompressStatus> {
    blocking(move || st_store::start_legacy_recompress(&app, keep_starred.unwrap_or(true))).await
}

#[tauri::command]
pub async fn screen_record_recompress_legacy_cancel() -> AppResult<LegacyRecompressStatus> {
    Ok(st_store::cancel_legacy_recompress())
}

#[tauri::command]
pub async fn screen_record_toggle_frame_star(
    app: AppHandle,
    frame_id: i64,
    starred: bool,
) -> AppResult<bool> {
    blocking(move || st_store::toggle_frame_star(&app, frame_id, starred)).await
}

// ───────────────────────── ScreenMemo 动态底层引擎命令 ─────────────────────────

#[tauri::command]
pub async fn screen_record_dynamics_day(
    app: AppHandle,
    day_key: Option<String>,
    plan_first: Option<bool>,
) -> AppResult<DynamicsDaySnapshot> {
    blocking(move || sr_dyn::query_day_dynamics(&app, day_key.as_deref(), plan_first.unwrap_or(true))).await
}

#[tauri::command]
pub async fn screen_record_dynamics_plan(
    app: AppHandle,
    day_key: Option<String>,
) -> AppResult<usize> {
    blocking(move || sr_dyn::plan_day_segments(&app, day_key.as_deref())).await
}

#[tauri::command]
pub async fn screen_record_dynamics_run(
    app: AppHandle,
    day_key: Option<String>,
    segment_ids: Option<Vec<i64>>,
    rebuild: Option<bool>,
) -> AppResult<DynamicsBatchStatus> {
    blocking(move || sr_dyn::start_batch_run(app, day_key, segment_ids, rebuild.unwrap_or(false))).await
}

#[tauri::command]
pub async fn screen_record_dynamics_cancel(app: AppHandle) -> AppResult<()> {
    sr_dyn::cancel_batch(&app);
    Ok(())
}

#[tauri::command]
pub async fn screen_record_dynamics_delete(
    app: AppHandle,
    segment_id: i64,
) -> AppResult<bool> {
    blocking(move || sr_dyn::delete_segment(&app, segment_id)).await
}

#[tauri::command]
pub async fn screen_record_dynamics_force_merge(
    app: AppHandle,
    segment_id: i64,
) -> AppResult<Option<i64>> {
    sr_dyn::try_merge_with_previous(&app, segment_id, true).await
}

#[tauri::command]
pub async fn screen_record_dynamics_frames(
    app: AppHandle,
    segment_id: i64,
) -> AppResult<Vec<SrFrameItem>> {
    blocking(move || sr_dyn::list_segment_frames(&app, segment_id)).await
}

// ───────────────────────── 屏幕记忆 AI 助手命令 ─────────────────────────

#[tauri::command]
pub async fn screen_record_ai_conversations(app: AppHandle) -> AppResult<Vec<SrAiConversation>> {
    blocking(move || sr_ai::list_conversations(&app)).await
}

#[tauri::command]
pub async fn screen_record_ai_create_conversation(
    app: AppHandle,
    title: Option<String>,
    scope_kind: Option<String>,
    scope_day_key: Option<String>,
) -> AppResult<SrAiConversation> {
    blocking(move || {
        sr_ai::create_conversation(
            &app,
            title.as_deref(),
            scope_kind.as_deref(),
            scope_day_key.as_deref(),
        )
    })
    .await
}

#[tauri::command]
pub async fn screen_record_ai_rename_conversation(
    app: AppHandle,
    conv_id: String,
    title: String,
) -> AppResult<bool> {
    blocking(move || sr_ai::rename_conversation(&app, &conv_id, &title)).await
}

#[tauri::command]
pub async fn screen_record_ai_delete_conversation(
    app: AppHandle,
    conv_id: String,
) -> AppResult<bool> {
    blocking(move || sr_ai::delete_conversation(&app, &conv_id)).await
}

#[tauri::command]
pub async fn screen_record_ai_messages(
    app: AppHandle,
    conv_id: String,
) -> AppResult<Vec<SrAiMessage>> {
    blocking(move || sr_ai::list_messages(&app, &conv_id)).await
}

#[tauri::command]
pub async fn screen_record_ai_send(
    app: AppHandle,
    conv_id: String,
    content: String,
    scope_kind: Option<String>,
    scope_day_key: Option<String>,
    attached_segment_id: Option<i64>,
    attached_frame_id: Option<i64>,
    on_event: Channel<SrAiStreamEvent>,
) -> AppResult<()> {
    sr_ai::send_message(
        app,
        conv_id,
        content,
        scope_kind.unwrap_or_else(|| "day".into()),
        scope_day_key,
        attached_segment_id,
        attached_frame_id,
        on_event,
    )
    .await
}

#[tauri::command]
pub async fn screen_record_ai_cancel(conv_id: String) -> AppResult<()> {
    sr_ai::cancel_stream(&conv_id);
    Ok(())
}

// ───────────────────────── Phase A：近 7 天规则重算 / 计划日程 / 截帧生产力 ─────────────────────────

#[tauri::command]
pub async fn screen_record_reclassify_recent(
    app: AppHandle,
    days: Option<i64>,
) -> AppResult<usize> {
    blocking(move || svc::reclassify_recent_sessions(&app, days.unwrap_or(7))).await
}

#[tauri::command]
pub async fn screen_record_calendar_upsert(
    app: AppHandle,
    input: UpsertCalendarEventInput,
) -> AppResult<SrCalendarEvent> {
    blocking(move || svc::upsert_calendar_event(&app, input)).await
}

#[tauri::command]
pub async fn screen_record_calendar_delete(app: AppHandle, id: String) -> AppResult<bool> {
    blocking(move || svc::delete_calendar_event(&app, &id)).await
}

#[tauri::command]
pub async fn screen_record_copy_frame_image(app: AppHandle, frame_id: i64) -> AppResult<()> {
    blocking(move || svc::copy_frame_image(&app, frame_id)).await
}

#[tauri::command]
pub async fn screen_record_frame_to_note(app: AppHandle, frame_id: i64) -> AppResult<NoteItem> {
    blocking(move || svc::frame_to_note(&app, frame_id)).await
}

// ───────────────────────── LUCI 风格 Life 本地 Markdown 手记 ─────────────────────────

#[tauri::command]
pub async fn screen_record_life_overview(
    app: AppHandle,
    days: Option<i64>,
) -> AppResult<LifeOverview> {
    blocking(move || sr_life::query_life_overview(&app, days.unwrap_or(30))).await
}

#[tauri::command]
pub async fn screen_record_life_read(
    app: AppHandle,
    rel_path: String,
) -> AppResult<LifeFileContent> {
    blocking(move || sr_life::read_life_file(&app, &rel_path)).await
}

#[tauri::command]
pub async fn screen_record_life_write(
    app: AppHandle,
    rel_path: String,
    content: String,
) -> AppResult<LifeFileContent> {
    blocking(move || sr_life::write_life_file(&app, &rel_path, &content)).await
}

#[tauri::command]
pub async fn screen_record_life_generate(
    app: AppHandle,
    day_key: Option<String>,
) -> AppResult<LifeFileContent> {
    sr_life::generate_life_day_md(app, day_key).await
}

#[tauri::command]
pub async fn screen_record_life_open_folder(app: AppHandle) -> AppResult<String> {
    blocking(move || sr_life::open_life_folder(&app)).await
}

// ───────────────────────── 时脉（Pulse Timeline）多轨遥测与 categories.json ─────────────────────────

#[tauri::command]
pub async fn screen_record_pulse_range(
    app: AppHandle,
    start_ms: i64,
    end_ms: i64,
    max_points: Option<usize>,
) -> AppResult<PulseRangeSnapshot> {
    blocking(move || sr_pulse::query_range(&app, start_ms, end_ms, max_points)).await
}

#[tauri::command]
pub async fn screen_record_pulse_config_get(app: AppHandle) -> AppResult<PulseCollectConfig> {
    Ok(sr_pulse::get_config(&app))
}

#[tauri::command]
pub async fn screen_record_pulse_config_set(
    app: AppHandle,
    config: crate::screen_record::pulse_sensors::PulseCollectConfigPatch,
) -> AppResult<PulseCollectConfig> {
    blocking(move || sr_pulse::set_config(&app, config)).await
}

#[tauri::command]
pub async fn screen_record_pulse_retention_preview(
    app: AppHandle,
    retention_days: u32,
) -> AppResult<sr_pulse::PulseRetentionPreview> {
    blocking(move || sr_pulse::preview_retention(&app, retention_days)).await
}

#[tauri::command]
pub async fn screen_record_pulse_categories_get(
    app: AppHandle,
) -> AppResult<PulseCategoriesDocument> {
    blocking(move || sr_cats::get_categories(&app)).await
}

#[tauri::command]
pub async fn screen_record_pulse_categories_save(
    app: AppHandle,
    raw_json: String,
) -> AppResult<PulseCategoriesDocument> {
    blocking(move || sr_cats::save_categories(&app, &raw_json)).await
}

#[tauri::command]
pub async fn screen_record_pulse_categories_reset(
    app: AppHandle,
) -> AppResult<PulseCategoriesDocument> {
    blocking(move || sr_cats::reset_categories(&app)).await
}

#[tauri::command]
pub async fn screen_record_pulse_categories_open_file(app: AppHandle) -> AppResult<()> {
    blocking(move || sr_cats::open_categories_file(&app)).await
}

// ───────────────────────── AI 可用性检测 / 自定义 OCR 降级与重识别 / 自然语言手动补录 ─────────────────────────

#[tauri::command]
pub async fn screen_record_ai_health_snapshot(app: AppHandle) -> AppResult<SrAiHealthReport> {
    blocking(move || Ok(sr_health::health_snapshot(&app))).await
}

#[tauri::command]
pub async fn screen_record_probe_ai(
    app: AppHandle,
    scope: Option<String>,
) -> AppResult<SrAiHealthReport> {
    Ok(sr_health::probe_ai(&app, scope.as_deref()).await)
}

#[tauri::command]
pub async fn screen_record_probe_provider(
    app: AppHandle,
    provider_id: String,
) -> AppResult<ProviderProbeResult> {
    Ok(sr_health::probe_provider(&app, &provider_id).await)
}

#[tauri::command]
pub async fn screen_record_ocr_queue_stats() -> AppResult<OcrQueueStats> {
    Ok(sr_ocr::queue_stats())
}

#[tauri::command]
pub async fn screen_record_enqueue_day_ocr_upgrade(
    app: AppHandle,
    day_key: Option<String>,
) -> AppResult<usize> {
    blocking(move || sr_ocr::enqueue_day_low_conf_frames(&app, day_key.as_deref())).await
}

#[tauri::command]
pub async fn screen_record_reocr_frame(
    app: AppHandle,
    frame_id: i64,
    engine_override: Option<String>,
    model_override: Option<String>,
) -> AppResult<ReocrFrameResult> {
    sr_ocr::reocr_frame(&app, frame_id, engine_override, model_override).await
}

#[tauri::command]
pub async fn screen_record_local_ocr_status(
    app: AppHandle,
    day_key: Option<String>,
) -> AppResult<LocalOcrBackfillStatus> {
    blocking(move || sr_ocr::local_ocr_status(&app, day_key.as_deref())).await
}

#[tauri::command]
pub async fn screen_record_local_ocr_backfill_start(
    app: AppHandle,
    scope: Option<String>,
    day_key: Option<String>,
    include_failed: Option<bool>,
    limit: Option<usize>,
) -> AppResult<LocalOcrBackfillStatus> {
    blocking(move || {
        sr_ocr::start_local_ocr_backfill(
            &app,
            scope.as_deref().unwrap_or("day"),
            day_key.as_deref(),
            include_failed.unwrap_or(false),
            limit,
        )
    })
    .await
}

#[tauri::command]
pub async fn screen_record_local_ocr_backfill_cancel(
    app: AppHandle,
) -> AppResult<LocalOcrBackfillStatus> {
    blocking(move || sr_ocr::cancel_local_ocr_backfill(&app)).await
}

#[tauri::command]
pub async fn screen_record_dynamics_reset_malformed(
    app: AppHandle,
    day_key: Option<String>,
) -> AppResult<usize> {
    blocking(move || sr_dyn::reset_malformed_segments(&app, day_key.as_deref())).await
}

#[tauri::command]
pub async fn screen_record_list_day_gaps(
    app: AppHandle,
    day_key: Option<String>,
    min_gap_mins: Option<u32>,
) -> AppResult<Vec<DayGapItem>> {
    blocking(move || sr_backfill::list_day_gaps(&app, day_key.as_deref(), min_gap_mins.unwrap_or(5)))
        .await
}

#[tauri::command]
pub async fn screen_record_parse_manual_backfill(
    app: AppHandle,
    day_key: Option<String>,
    prompt: String,
    hint_start_ms: Option<i64>,
    hint_end_ms: Option<i64>,
) -> AppResult<ParseBackfillResult> {
    sr_backfill::parse_manual_backfill(&app, day_key, prompt, hint_start_ms, hint_end_ms).await
}

#[tauri::command]
pub async fn screen_record_apply_manual_backfill(
    app: AppHandle,
    entries: Vec<ManualBackfillDraft>,
    conflict_policy: Option<String>,
) -> AppResult<ApplyBackfillResult> {
    blocking(move || sr_backfill::apply_manual_backfill(&app, entries, conflict_policy)).await
}

#[tauri::command]
pub async fn screen_record_update_manual_session(
    app: AppHandle,
    input: UpdateManualSessionInput,
) -> AppResult<bool> {
    blocking(move || sr_backfill::update_manual_session(&app, input)).await
}

#[tauri::command]
pub async fn screen_record_delete_manual_sessions(
    app: AppHandle,
    session_ids: Vec<i64>,
) -> AppResult<usize> {
    blocking(move || sr_backfill::delete_manual_sessions(&app, session_ids)).await
}

// ───────────────────────── 屏幕时间简洁模式（1:1 Screencap 独立窗）命令 ─────────────────────────

#[tauri::command]
pub async fn screen_record_simple_day(
    app: AppHandle,
    day_key: String,
) -> AppResult<crate::screen_record::simple_mode::SimpleDayPayload> {
    blocking(move || {
        let st = crate::state::state(&app);
        st.db
            .with_read(|c| crate::screen_record::simple_mode::query_day(c, &day_key))
    })
    .await
}

#[tauri::command]
pub async fn screen_record_simple_threads(
    app: AppHandle,
    end_day_key: String,
    days: Option<i64>,
) -> AppResult<crate::screen_record::simple_mode::SimpleThreadsPayload> {
    blocking(move || {
        let st = crate::state::state(&app);
        st.db.with_read(|c| {
            crate::screen_record::simple_mode::query_threads_week(c, &end_day_key, days.unwrap_or(7))
        })
    })
    .await
}

#[tauri::command]
pub async fn screen_record_simple_thread_detail(
    app: AppHandle,
    thread_key: String,
    end_day_key: String,
    days: Option<i64>,
    before_day_key: Option<String>,
    day_limit: Option<usize>,
) -> AppResult<crate::screen_record::simple_mode::SimpleThreadDetailPayload> {
    blocking(move || {
        let st = crate::state::state(&app);
        st.db.with_read(|c| {
            crate::screen_record::simple_mode::query_thread_detail(
                c,
                &thread_key,
                &end_day_key,
                days.unwrap_or(0),
                before_day_key.as_deref(),
                day_limit.unwrap_or(14),
            )
        })
    })
    .await
}

#[tauri::command]
pub async fn screen_record_simple_moment_detail(
    app: AppHandle,
    day_key: String,
    moment_id: i64,
) -> AppResult<crate::screen_record::simple_mode::SimpleMomentDetailPayload> {
    blocking(move || {
        let st = crate::state::state(&app);
        st.db.with_read(|c| {
            crate::screen_record::simple_mode::query_moment_detail(c, &day_key, moment_id)
        })
    })
    .await
}

#[tauri::command]
pub async fn screen_record_simple_canvas(
    app: AppHandle,
    day_key: String,
) -> AppResult<crate::screen_record::simple_mode::SimpleCanvasPayload> {
    blocking(move || {
        let st = crate::state::state(&app);
        st.db
            .with_read(|c| crate::screen_record::simple_mode::query_canvas(c, &day_key))
    })
    .await
}

#[tauri::command]
pub async fn screen_record_simple_search(
    app: AppHandle,
    query: String,
    day_key: Option<String>,
    limit: Option<i64>,
) -> AppResult<crate::screen_record::simple_mode::SimpleSearchPayload> {
    blocking(move || {
        let st = crate::state::state(&app);
        st.db.with_read(|c| {
            crate::screen_record::simple_mode::search(
                c,
                &query,
                day_key.as_deref(),
                limit.unwrap_or(48),
            )
        })
    })
    .await
}

#[tauri::command]
pub async fn screen_record_simple_rename_thread(
    app: AppHandle,
    thread_key: String,
    new_name: String,
) -> AppResult<()> {
    blocking(move || {
        let st = crate::state::state(&app);
        st.db.with(|c| {
            crate::screen_record::simple_mode::rename_thread(c, &thread_key, &new_name)
        })?;
        svc::bump_session_rev();
        let _ = app.emit(crate::events::SCREEN_RECORD_CHANGED, Some("sessions"));
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn screen_record_simple_merge_thread(
    app: AppHandle,
    from_key: String,
    into_key: String,
) -> AppResult<()> {
    blocking(move || {
        let st = crate::state::state(&app);
        st.db.with(|c| {
            crate::screen_record::simple_mode::merge_thread(c, &from_key, &into_key)
        })?;
        svc::bump_session_rev();
        let _ = app.emit(crate::events::SCREEN_RECORD_CHANGED, Some("sessions"));
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn screen_record_simple_set_category(
    app: AppHandle,
    thread_key: String,
    category: String,
) -> AppResult<()> {
    blocking(move || {
        let st = crate::state::state(&app);
        st.db.with(|c| {
            crate::screen_record::simple_mode::set_thread_category(c, &thread_key, &category)
        })?;
        svc::bump_session_rev();
        let _ = app.emit(crate::events::SCREEN_RECORD_CHANGED, Some("sessions"));
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn screen_record_simple_move_moment(
    app: AppHandle,
    session_ids: Vec<i64>,
    target_thread_key: Option<String>,
    new_thread_name: Option<String>,
) -> AppResult<()> {
    blocking(move || {
        let st = crate::state::state(&app);
        st.db.with(|c| {
            crate::screen_record::simple_mode::move_moment(
                c,
                &session_ids,
                target_thread_key.as_deref(),
                new_thread_name.as_deref(),
            )
        })?;
        svc::bump_session_rev();
        let _ = app.emit(crate::events::SCREEN_RECORD_CHANGED, Some("sessions"));
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn screen_record_simple_not_this_thread(
    app: AppHandle,
    session_ids: Vec<i64>,
) -> AppResult<()> {
    blocking(move || {
        let st = crate::state::state(&app);
        st.db
            .with(|c| crate::screen_record::simple_mode::not_this_thread(c, &session_ids))?;
        svc::bump_session_rev();
        let _ = app.emit(crate::events::SCREEN_RECORD_CHANGED, Some("sessions"));
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn screen_record_simple_split_moment(
    app: AppHandle,
    session_id: i64,
    before_ts_ms: i64,
) -> AppResult<i64> {
    blocking(move || {
        let st = crate::state::state(&app);
        let new_id = st.db.with(|c| {
            crate::screen_record::simple_mode::split_moment(c, session_id, before_ts_ms)
        })?;
        svc::bump_session_rev();
        let _ = app.emit(crate::events::SCREEN_RECORD_CHANGED, Some("sessions"));
        Ok(new_id)
    })
    .await
}

#[tauri::command]
pub async fn screen_record_simple_delete_moment(
    app: AppHandle,
    session_ids: Vec<i64>,
) -> AppResult<usize> {
    blocking(move || svc::delete_sessions_and_frames(&app, &session_ids)).await
}

#[tauri::command]
pub async fn screen_record_simple_open_place(
    app: AppHandle,
    url: Option<String>,
    exe_path: Option<String>,
) -> AppResult<()> {
    blocking(move || {
        crate::screen_record::simple_mode::open_place(&app, url.as_deref(), exe_path.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn screen_record_simple_resume_palette(
    app: AppHandle,
    end_day_key: Option<String>,
    current_exe_key: Option<String>,
) -> AppResult<crate::screen_record::simple_mode::SimpleResumePayload> {
    blocking(move || {
        let dk = end_day_key
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| chrono::Local::now().format("%Y-%m-%d").to_string());
        crate::state::state(&app).db.with_read(|c| {
            crate::screen_record::simple_mode::query_resume_palette(
                c,
                &dk,
                current_exe_key.as_deref(),
            )
        })
    })
    .await
}

#[tauri::command]
pub async fn screen_record_simple_resume_thread(
    app: AppHandle,
    thread_key: String,
    end_day_key: Option<String>,
    single_place_index: Option<usize>,
) -> AppResult<crate::screen_record::simple_mode::SimpleResumeOutcome> {
    blocking(move || {
        let dk = end_day_key
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| chrono::Local::now().format("%Y-%m-%d").to_string());
        // 仅在数据库锁内解析待唤起目标，立刻释放锁后再执行外部进程/URL 启动与切窗，绝不阻塞后台追踪与缩略图协议
        let (thread_name, targets) = crate::state::state(&app).db.with_read(|c| {
            crate::screen_record::simple_mode::resolve_resume_targets(
                c,
                &dk,
                &thread_key,
                single_place_index,
            )
        })?;
        Ok(crate::screen_record::simple_mode::execute_resume_targets(
            &app,
            thread_name,
            &targets,
        ))
    })
    .await
}

#[tauri::command]
pub async fn screen_record_simple_polish_headline(
    app: AppHandle,
    day_key: String,
) -> AppResult<String> {
    crate::screen_record::simple_mode::polish_day_headline(&app, &day_key).await
}

#[tauri::command]
pub async fn screen_record_island_dashboard(
    app: AppHandle,
    mode: String,
    anchor_day_key: Option<String>,
    monday_first: Option<bool>,
) -> AppResult<crate::screen_record::island_dashboard::IslandScreenTimeDashboard> {
    blocking(move || {
        crate::state::state(&app).db.with_read(|c| {
            crate::screen_record::island_dashboard::query_island_dashboard(
                c,
                &mode,
                anchor_day_key.as_deref(),
                monday_first.unwrap_or(true),
            )
        })
    })
    .await
}

// ───────────────────────── Echo 移植：健康提醒 / 免打扰 / 周期报告 ─────────────────────────

#[tauri::command]
pub async fn screen_record_dnd_status(
    app: AppHandle,
) -> AppResult<crate::screen_record::reminders::IslandDndStatus> {
    blocking(move || Ok(crate::screen_record::reminders::current_dnd_status(&app))).await
}

#[tauri::command]
pub async fn screen_record_reminder_snooze(
    app: AppHandle,
    kind: String,
    minutes: Option<u32>,
) -> AppResult<bool> {
    blocking(move || crate::screen_record::reminders::snooze(&app, &kind, minutes)).await
}

#[tauri::command]
pub async fn screen_record_reminder_history(
    app: AppHandle,
) -> AppResult<Vec<crate::screen_record::reminders::ReminderHistoryEntry>> {
    blocking(move || crate::screen_record::reminders::list_history(&app)).await
}

#[tauri::command]
pub async fn screen_record_reminder_clear_history(app: AppHandle) -> AppResult<()> {
    blocking(move || crate::screen_record::reminders::clear_history(&app)).await
}

#[tauri::command]
pub async fn screen_record_reminder_preview(
    app: AppHandle,
    key: String,
) -> AppResult<crate::screen_record::reminders::IslandHealthReminderPayload> {
    blocking(move || crate::screen_record::reminders::trigger_preview(&app, &key)).await
}

#[tauri::command]
pub async fn screen_record_period_report(
    app: AppHandle,
    kind: String,
    anchor_day_key: Option<String>,
) -> AppResult<crate::screen_record::report::PeriodReportPayload> {
    blocking(move || {
        crate::screen_record::report::query_period_report(&app, &kind, anchor_day_key.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn screen_record_weekly_prompt_status(
    app: AppHandle,
) -> AppResult<crate::screen_record::report::WeeklyPromptStatus> {
    blocking(move || crate::screen_record::report::weekly_prompt_status(&app)).await
}

#[tauri::command]
pub async fn screen_record_weekly_prompt_dismiss(
    app: AppHandle,
    week_monday_key: String,
) -> AppResult<()> {
    blocking(move || {
        crate::screen_record::report::dismiss_weekly_prompt(&app, &week_monday_key)
    })
    .await
}

#[tauri::command]
pub async fn screen_record_save_report_png(
    app: AppHandle,
    png_bytes: Vec<u8>,
    default_name: String,
) -> AppResult<Option<String>> {
    blocking(move || {
        crate::screen_record::report::save_report_png(&app, png_bytes, &default_name)
    })
    .await
}

#[tauri::command]
pub async fn screen_record_copy_report_png(png_bytes: Vec<u8>) -> AppResult<()> {
    blocking(move || crate::screen_record::report::copy_report_png(png_bytes)).await
}
