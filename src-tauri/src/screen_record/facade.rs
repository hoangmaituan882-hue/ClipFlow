//! 屏幕时间对外查询与写入门面（概览、帧检索、删帧/删会话、项目与规则、笔记导出与记忆问答）。

use std::path::PathBuf;

use chrono::Duration as ChronoDuration;
use tauri::{AppHandle, Emitter};

use crate::error::{AppError, AppResult};
use crate::events;
use crate::screen_record::island_bridge::IslandScreenTimePayload;
use crate::state::state;
use crate::storage::notes::NoteItem;
use crate::storage::screen_record::{
    self as repo, AppCardSummary, AppDetailReport, AskMemoryReply, DayFramesSnapshot, DayOverview,
    ManualSessionInput, MonthOverview, SidebarSummary, SrApp, SrCalendarEvent, SrEventItem,
    SrFrameItem, SrProject, SrRule, UpdateAppConfigInput, UpsertCalendarEventInput,
    UpsertProjectInput, UpsertRuleInput, WeekOverview,
};
use crate::clipboard;

use super::*;

// ───────────────────────── 对外查询 / 写入门面 ─────────────────────────

pub fn query_day_overview(app: &AppHandle, day_key: Option<&str>) -> AppResult<DayOverview> {
    let dk = day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    state(app).db.with_read(|c| repo::query_day_overview(c, &dk))
}

pub fn query_week_overview(app: &AppHandle, end_day_key: Option<&str>) -> AppResult<WeekOverview> {
    let dk = end_day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    state(app).db.with_read(|c| repo::query_week_overview(c, &dk))
}

pub fn query_month_overview(app: &AppHandle, year: i32, month: u32) -> AppResult<MonthOverview> {
    state(app)
        .db
        .with_read(|c| repo::query_month_overview(c, year, month))
}

pub fn query_sidebar_summary(app: &AppHandle, day_key: Option<&str>) -> AppResult<SidebarSummary> {
    let dk = day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    let r = rt();
    let (cur_app, cur_stage) = {
        let l = r.live.lock();
        (l.current_app.clone(), Some(l.current_stage.clone()))
    };
    state(app).db.with(|c| {
        let gen = r.frames_bytes_gen.load(Ordering::SeqCst);
        let cached_bytes = {
            let guard = r.frames_bytes_cache.lock();
            match *guard {
                Some((cached_gen, bytes)) if cached_gen == gen => Some(bytes),
                _ => None,
            }
        };
        let summary = repo::query_sidebar_summary_with_frame_bytes(
            c,
            &dk,
            cur_app,
            cur_stage,
            r.enabled.load(Ordering::Relaxed),
            r.is_capture_paused(),
            r.privacy_blur.load(Ordering::Relaxed),
            cached_bytes,
        )?;
        if cached_bytes.is_none() {
            *r.frames_bytes_cache.lock() = Some((gen, summary.frame_bytes));
        }
        Ok(summary)
    })
}

pub fn query_apps_summary(app: &AppHandle, day_key: Option<&str>) -> AppResult<Vec<AppCardSummary>> {
    let dk = day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    state(app).db.with_read(|c| repo::query_apps_summary(c, &dk))
}

pub fn query_app_detail(
    app: &AppHandle,
    app_id: i64,
    day_key: Option<&str>,
    range_days: i64,
) -> AppResult<AppDetailReport> {
    let dk = day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    state(app)
        .db
        .with_read(|c| repo::query_app_detail(c, app_id, &dk, range_days))
}

pub fn query_day_frames(
    app: &AppHandle,
    day_key: Option<&str>,
    app_id: Option<i64>,
    filter: &str,
    newest_first: bool,
    limit: i64,
    offset: i64,
) -> AppResult<DayFramesSnapshot> {
    let dk = day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    state(app).db.with_read(|c| {
        repo::query_day_frames_page(c, &dk, app_id, filter, newest_first, limit, offset)
    })
}

pub fn search_frames(
    app: &AppHandle,
    query: &str,
    app_id: Option<i64>,
    day_key: Option<&str>,
    starred_only: bool,
    limit: i64,
) -> AppResult<Vec<SrFrameItem>> {
    state(app)
        .db
        .with_read(|c| repo::search_frames_fts(c, query, app_id, day_key, starred_only, limit))
}

pub fn list_replay_frames(
    app: &AppHandle,
    end_day_key: Option<&str>,
    range_days: i64,
    app_id: Option<i64>,
) -> AppResult<Vec<SrFrameItem>> {
    let dk = end_day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    let end_date = repo::parse_day_key(&dk)?;
    let start_date = end_date - ChronoDuration::days(range_days.clamp(1, 30) - 1);
    let (start_ms, _) = repo::local_day_bounds(&start_date.format("%Y-%m-%d").to_string())?;
    let (_, end_ms) = repo::local_day_bounds(&dk)?;
    state(app)
        .db
        .with(|c| repo::list_frames_in_range_sampled(c, start_ms, end_ms, app_id, 800))
}

pub fn export_replay_gif(
    app: &AppHandle,
    rel_paths: &[String],
    fps: u16,
) -> AppResult<String> {
    let st = state(app);
    let out_dir = st.paths.root().join("screen_record").join("exports");
    let file_name = format!("replay-{}.gif", chrono::Local::now().format("%Y%m%d-%H%M%S-%3f"));
    let out_path: PathBuf = out_dir.join(file_name);
    capture_worker::export_replay_gif(app, rel_paths, fps, &out_path)?;
    Ok(out_path.to_string_lossy().into_owned())
}

pub fn delete_app_frames(app: &AppHandle, app_id: i64) -> AppResult<usize> {
    let _maint_guard = storage_stats::lock_maintenance();
    let st = state(app);
    let cfg = st.screen_record_settings();
    // 单事务删 FTS + 删 sr_frames + 登记待删文件，崩溃或文件短暂被占用时由 pending_unlinks 自动回收（B6 / I5）
    let (count, deleted_ids, queued): (usize, Vec<i64>, Vec<(String, PathBuf)>) = st.db.with(|c| {
        let tx = c.unchecked_transaction()?;
        let items: Vec<(i64, String)> = {
            let mut stmt = tx.prepare("SELECT id, rel_path FROM sr_frames WHERE app_id = ?1")?;
            let rows = stmt.query_map([app_id], |r| Ok((r.get(0)?, r.get(1)?)))?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        let mut pending = Vec::new();
        let mut ids = Vec::with_capacity(items.len());
        for (id, rel) in &items {
            ids.push(*id);
            crate::storage::fts_delete(&tx, "sr_frames_fts", *id)?;
            let abs = storage_stats::resolve_frame_abs_path(&st.paths, &cfg, rel);
            // 一律登记待删队列，防止自定义目录暂时离线时删库后永久丢弃文件追踪（Important 3）
            let key = storage_stats::enqueue_pending_unlink_tx(&tx, &abs)?;
            pending.push((key, abs));
        }
        tx.execute("DELETE FROM sr_frames WHERE app_id = ?1", [app_id])?;
        tx.commit()?;
        if !items.is_empty() {
            invalidate_frame_bytes_cache();
        }
        Ok((items.len(), ids, pending))
    })?;

    thumbs::remove_thumbs_for_frames(&st.paths, &deleted_ids);

    let mut deferred = 0usize;
    for (key, abs) in queued {
        if storage_stats::try_unlink_and_clear_key(&st.db, &key, &abs).is_err() {
            deferred += 1;
        }
    }
    if deferred > 0 {
        tracing::warn!(
            app_id,
            deferred,
            "删除应用截图时有部分文件正被占用，已登记待删队列将自动回收"
        );
    }
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("frames"));
    Ok(count)
}

pub fn delete_frame(app: &AppHandle, frame_id: i64) -> AppResult<bool> {
    let _maint_guard = storage_stats::lock_maintenance();
    let st = state(app);
    let cfg = st.screen_record_settings();
    // 单事务删 FTS + 删 sr_frames + 登记待删文件，先提交 DB 再删文件，绝不出现删文件后 DB 失败丢图（B6 / I5）
    let pending_opt: Option<Option<(String, PathBuf)>> = st.db.with(|c| {
        let tx = c.unchecked_transaction()?;
        let rel: Option<String> = tx
            .query_row(
                "SELECT rel_path FROM sr_frames WHERE id = ?1",
                [frame_id],
                |r| r.get(0),
            )
            .ok();
        let Some(rel) = rel else {
            return Ok(None);
        };
        crate::storage::fts_delete(&tx, "sr_frames_fts", frame_id)?;
        let changed = tx.execute("DELETE FROM sr_frames WHERE id = ?1", [frame_id])?;
        if changed == 0 {
            return Ok(None);
        }
        let abs = storage_stats::resolve_frame_abs_path(&st.paths, &cfg, &rel);
        // 一律登记待删队列，防止自定义目录暂时离线时删库后丢失原图清理追踪（Important 3）
        let key = storage_stats::enqueue_pending_unlink_tx(&tx, &abs)?;
        let queued = Some((key, abs));
        tx.commit()?;
        invalidate_frame_bytes_cache();
        Ok(Some(queued))
    })?;

    let Some(queued) = pending_opt else {
        return Ok(false);
    };
    thumbs::remove_thumbs_for_frame(&st.paths, frame_id);
    if let Some((key, abs)) = queued {
        if let Err(err) = storage_stats::try_unlink_and_clear_key(&st.db, &key, &abs) {
            tracing::warn!(
                frame_id,
                "已删除截帧记录，文件正被占用已加入待删队列自动回收：{err}"
            );
        }
    }
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("frames"));
    Ok(true)
}

/// 原子批量删除一组活动会话及其关联截帧：
/// 按 `MAINT_LOCK -> CAPTURE_COMMIT_GATE -> SQLite 单事务` 锁序执行，避免删会话期间新帧写入成为孤儿帧，
/// 并一次性批量清理缩略图与磁盘原图，避免逐帧删表造成的 O(M×T) 目录扫盘与事件风暴。
pub fn delete_sessions_and_frames(app: &AppHandle, session_ids: &[i64]) -> AppResult<usize> {
    if session_ids.is_empty() {
        return Ok(0);
    }
    let mut unique_sids: Vec<i64> = session_ids.to_vec();
    unique_sids.sort_unstable();
    unique_sids.dedup();

    let _maint_guard = storage_stats::lock_maintenance();
    let st = state(app);
    let cfg = st.screen_record_settings();

    let (deleted_sessions, deleted_frame_ids, queued): (usize, Vec<i64>, Vec<(String, PathBuf)>) = {
        let _commit_gate = capture_worker::lock_capture_commit_gate();
        st.db.with(|c| {
            let tx = c.unchecked_transaction()?;
            let mut items: Vec<(i64, String)> = Vec::new();
            let mut seen_fids: std::collections::HashSet<i64> = std::collections::HashSet::new();
            {
                let mut stmt = tx.prepare("SELECT id, rel_path FROM sr_frames WHERE session_id = ?1")?;
                for &sid in &unique_sids {
                    let rows = stmt.query_map([sid], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
                    for pair in rows {
                        let (fid, rel) = pair?;
                        if seen_fids.insert(fid) {
                            items.push((fid, rel));
                        }
                    }
                }
            }
            let mut pending = Vec::with_capacity(items.len());
            let mut frame_ids = Vec::with_capacity(items.len());
            for (fid, rel) in &items {
                frame_ids.push(*fid);
                crate::storage::fts_delete(&tx, "sr_frames_fts", *fid)?;
                let abs = storage_stats::resolve_frame_abs_path(&st.paths, &cfg, rel);
                let key = storage_stats::enqueue_pending_unlink_tx(&tx, &abs)?;
                pending.push((key, abs));
            }
            for &sid in &unique_sids {
                tx.execute("DELETE FROM sr_frames WHERE session_id = ?1", [sid])?;
            }
            let mut count = 0usize;
            for &sid in &unique_sids {
                count += tx.execute("DELETE FROM sr_sessions WHERE id = ?1", [sid])?;
            }
            simple_mode::cleanup_deleted_sessions(&tx, &unique_sids)?;
            tx.commit()?;
            if !frame_ids.is_empty() {
                invalidate_frame_bytes_cache();
            }
            Ok((count, frame_ids, pending))
        })?
    };

    if !deleted_frame_ids.is_empty() {
        thumbs::remove_thumbs_for_frames(&st.paths, &deleted_frame_ids);
    }
    let mut deferred = 0usize;
    for (key, abs) in queued {
        if storage_stats::try_unlink_and_clear_key(&st.db, &key, &abs).is_err() {
            deferred += 1;
        }
    }
    if deferred > 0 {
        tracing::warn!(
            deferred,
            "删除活动时刻时有部分截图文件正被占用，已登记待删队列将自动回收"
        );
    }
    bump_session_rev();
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, None::<&str>);
    Ok(deleted_sessions)
}

pub fn insert_manual_session(app: &AppHandle, input: ManualSessionInput) -> AppResult<i64> {
    let id = state(app)
        .db
        .with(|c| repo::insert_manual_session(c, &input))?;
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("sessions"));
    Ok(id)
}

pub fn list_projects(app: &AppHandle) -> AppResult<Vec<SrProject>> {
    state(app).db.with(|c| repo::list_projects(c))
}

pub fn upsert_project(app: &AppHandle, input: UpsertProjectInput) -> AppResult<SrProject> {
    let proj = state(app).db.with(|c| repo::upsert_project(c, &input))?;
    invalidate_rules_projects_cache();
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("projects"));
    Ok(proj)
}

pub fn delete_project(app: &AppHandle, id: &str) -> AppResult<bool> {
    let ok = state(app).db.with(|c| repo::delete_project(c, id))?;
    if ok {
        invalidate_rules_projects_cache();
    }
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("projects"));
    Ok(ok)
}

pub fn list_rules(app: &AppHandle) -> AppResult<Vec<SrRule>> {
    state(app).db.with(|c| repo::list_rules(c))
}

pub fn create_rule(app: &AppHandle, input: UpsertRuleInput) -> AppResult<SrRule> {
    let rule = state(app).db.with(|c| {
        let r = repo::create_rule(c, &input)?;
        let _ = repo::reclassify_recent_sessions(c, 7);
        Ok(r)
    })?;
    invalidate_rules_projects_cache();
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("rules"));
    Ok(rule)
}

pub fn toggle_rule(app: &AppHandle, id: i64, enabled: bool) -> AppResult<bool> {
    let ok = state(app).db.with(|c| {
        let changed = repo::toggle_rule(c, id, enabled)?;
        if changed {
            let _ = repo::reclassify_recent_sessions(c, 7);
        }
        Ok(changed)
    })?;
    if ok {
        invalidate_rules_projects_cache();
    }
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("rules"));
    Ok(ok)
}

pub fn delete_rule(app: &AppHandle, id: i64) -> AppResult<bool> {
    let ok = state(app).db.with(|c| {
        let changed = repo::delete_rule(c, id)?;
        if changed {
            let _ = repo::reclassify_recent_sessions(c, 7);
        }
        Ok(changed)
    })?;
    if ok {
        invalidate_rules_projects_cache();
    }
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("rules"));
    Ok(ok)
}

pub fn reclassify_recent_sessions(app: &AppHandle, days: i64) -> AppResult<usize> {
    let count = state(app)
        .db
        .with(|c| repo::reclassify_recent_sessions(c, days))?;
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("rules"));
    Ok(count)
}

pub fn upsert_calendar_event(
    app: &AppHandle,
    input: UpsertCalendarEventInput,
) -> AppResult<SrCalendarEvent> {
    let ev = state(app)
        .db
        .with(|c| repo::upsert_calendar_event(c, &input))?;
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("sessions"));
    Ok(ev)
}

pub fn delete_calendar_event(app: &AppHandle, id: &str) -> AppResult<bool> {
    let ok = state(app)
        .db
        .with(|c| repo::delete_calendar_event(c, id))?;
    if ok {
        let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("sessions"));
    }
    Ok(ok)
}

/// 一键复制回溯截帧原图到系统剪贴板（供 Lightbox 生产力动作使用）。
pub fn copy_frame_image(app: &AppHandle, frame_id: i64) -> AppResult<()> {
    let st = state(app);
    let cfg = st.screen_record_settings();
    let frame = st.db.with(|c| repo::assert_frame_export_ready(c, frame_id))?;
    let abs = storage_stats::resolve_frame_abs_path(&st.paths, &cfg, &frame.rel_path);
    if !abs.is_file() {
        return Err(AppError::msg("截帧图片文件不存在"));
    }
    let bytes = std::fs::read(&abs)?;
    let img = image::load_from_memory(&bytes)
        .map_err(|e| AppError::msg(format!("解码截帧图片失败：{e}")))?
        .to_rgba8();
    let payload = platform::ClipboardPayload::Image {
        image: img,
        png: None,
    };
    clipboard::write_own(app, &payload, None)
}

/// 一键将当前视觉回溯截帧（图片 + OCR 文字）生成一张 ClipFlow 桌面便签并立即弹出。
pub fn frame_to_note(app: &AppHandle, frame_id: i64) -> AppResult<NoteItem> {
    let st = state(app);
    let cfg = st.screen_record_settings();
    let frame = st.db.with(|c| repo::assert_frame_export_ready(c, frame_id))?;
    let abs = storage_stats::resolve_frame_abs_path(&st.paths, &cfg, &frame.rel_path);
    if !abs.is_file() {
        return Err(AppError::msg("截帧图片文件不存在"));
    }
    let ext = abs
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .filter(|e| matches!(e.as_str(), "jpg" | "jpeg" | "png" | "webp"))
        .unwrap_or_else(|| "jpg".into());
    let note_rel = st.paths.new_rel_file("notes", &ext)?;
    let note_abs = st.paths.abs(&note_rel);
    std::fs::copy(&abs, &note_abs)?;

    let clock = chrono::TimeZone::timestamp_millis_opt(&chrono::Local, frame.ts_ms)
        .single()
        .map(|dt| dt.format("%m-%d %H:%M").to_string())
        .unwrap_or_default();
    let title = format!("{} · {}", frame.app_name, clock);
    let alt_clean = frame
        .subwindow_name
        .replace(['[', ']', '(', ')', '|', '\r', '\n'], " ");
    let alt: String = alt_clean.trim().chars().take(40).collect();
    let alt_label = if alt.is_empty() { "screen" } else { &alt };

    let mut body = format!("![{alt_label}](clipflow-note://{note_rel})");
    if !frame.subwindow_name.trim().is_empty() {
        body.push_str(&format!("\n\n**{}**", frame.subwindow_name.trim()));
        if let Some(dom) = frame.domain.as_deref().filter(|d| !d.is_empty()) {
            body.push_str(&format!(" (`{dom}`)"));
        }
    }
    let ocr_trim = frame.ocr_text.trim();
    if !ocr_trim.is_empty() {
        let excerpt: String = ocr_trim.chars().take(800).collect();
        body.push_str("\n\n");
        body.push_str(&excerpt);
    }

    let note = crate::notes::quick_create(app, Some(title), Some(body), None, true, None)?;
    // 写入截帧来源回链，使便签角落可直接跳回该录屏时刻
    let mut appearance = note
        .appearance
        .clone()
        .unwrap_or_else(|| serde_json::json!({ "version": 1 }));
    if let Some(obj) = appearance.as_object_mut() {
        obj.insert("version".into(), serde_json::json!(1));
        obj.insert(
            "sourceFrame".into(),
            serde_json::json!({
                "frameId": frame.id,
                "tsMs": frame.ts_ms,
                "appName": frame.app_name,
                "relPath": note_rel,
            }),
        );
    }
    let updated = st.db.with(|c| {
        crate::storage::notes::update_checked(
            c,
            &crate::storage::notes::UpdateNoteInput {
                id: note.id.clone(),
                expected_revision: Some(note.revision),
                appearance: Some(appearance),
                ..Default::default()
            },
        )
    });
    Ok(updated.map(|(n, _)| n).unwrap_or(note))
}

pub fn update_app_config(app: &AppHandle, input: UpdateAppConfigInput) -> AppResult<SrApp> {
    // 经由共享 CAPTURE_COMMIT_GATE（统一锁序 gate -> DB）更新隐私模式并同步作废在途任务，彻底消除“授权读取与写盘之间”的竞态（R2 / B3）
    let row = {
        let _commit_gate = capture_worker::lock_capture_commit_gate();
        let updated = state(app)
            .db
            .with(|c| repo::update_app_config(c, &input))?;
        let r = rt();
        r.app_cache_gen.fetch_add(1, Ordering::SeqCst);
        if let Some(v) = r.visual.lock().as_ref() {
            v.invalidate_pending();
        }
        updated
    };
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("apps"));
    Ok(row)
}

pub fn reclassify_session(
    app: &AppHandle,
    session_id: i64,
    stage: Option<&str>,
    project_id: Option<Option<&str>>,
) -> AppResult<bool> {
    let ok = state(app)
        .db
        .with(|c| repo::reclassify_session(c, session_id, stage, project_id))?;
    bump_session_rev();
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("sessions"));
    Ok(ok)
}

pub fn read_memory_md(app: &AppHandle) -> AppResult<String> {
    memory_store::read_memory(&state(app).paths)
}

pub fn write_memory_md(app: &AppHandle, content: &str) -> AppResult<String> {
    let saved = memory_store::write_memory(&state(app).paths, content)?;
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("life"));
    Ok(saved)
}

/// 灵动岛「不算分心」一键纠偏：立即写入持久化正向规则 + 追加到 `Memory.md`，后续不再打扰。
pub fn island_mark_not_drift(
    app: &AppHandle,
    match_kind: &str,
    pattern: &str,
    label: &str,
) -> AppResult<SrRule> {
    let rule = state(app).db.with(|c| {
        let r = repo::create_rule(
            c,
            &UpsertRuleInput {
                match_kind: match_kind.to_string(),
                pattern: pattern.to_string(),
                app_id: None,
                target_stage: Some("create".into()),
                target_project_id: None,
                priority: Some(20),
                origin: Some("island_not_drift".into()),
            },
        )?;
        let _ = repo::reclassify_recent_sessions(c, 7);
        Ok(r)
    })?;
    let _ = memory_store::append_not_drift_note(&state(app).paths, label);
    invalidate_rules_projects_cache();
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("rules"));
    Ok(rule)
}

pub fn island_state() -> Option<IslandScreenTimePayload> {
    island_bridge::latest_payload()
}

pub fn list_events(
    app: &AppHandle,
    day_key: Option<&str>,
    window_mins: i64,
    force_rebuild: bool,
) -> AppResult<Vec<SrEventItem>> {
    let dk = day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    state(app)
        .db
        .with(|c| repo::list_events_for_day(c, &dk, window_mins, force_rebuild))
}

pub fn export_standup_md(app: &AppHandle, day_key: Option<&str>) -> AppResult<String> {
    let dk = day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    state(app)
        .db
        .with(|c| repo::generate_markdown_standup(c, &dk))
}

pub fn ask_memory(
    app: &AppHandle,
    question: &str,
    day_key: Option<&str>,
) -> AppResult<AskMemoryReply> {
    state(app)
        .db
        .with(|c| repo::answer_memory_question(c, question, day_key))
}
