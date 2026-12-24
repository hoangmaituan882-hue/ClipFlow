//! 动态分段查询、灵动岛最新活动、畸形重置与分段删除。

use std::sync::atomic::Ordering;

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter};

use crate::error::{AppError, AppResult};
use crate::events;
use crate::state::state;
use crate::storage::now_ms;
use crate::storage::screen_record::{self as repo, SrFrameItem};

use super::*;


pub(super) fn read_segment_row_from_db(conn: &Connection, id: i64) -> AppResult<Option<DynamicsSegmentRow>> {
    read_segment_row_from_table(conn, SegmentTable::Main, id)
}

pub(super) fn read_segment_row_from_table(
    conn: &Connection,
    table: SegmentTable<'_>,
    id: i64,
) -> AppResult<Option<DynamicsSegmentRow>> {
    let tbl = table.table_name();
    let raw = conn
        .query_row(
            &format!(
                "SELECT id, day_key, start_ms, end_ms, status, error,
                        frame_count, samples_json, apps_json, titles_json,
                        ai_provider, ai_model, output_text, structured_json, categories_json,
                        merged_flag, merge_attempted, merge_forced, merge_prev_id, merge_decision_reason, usage_json
                 FROM {tbl}
                 WHERE id = ?1"
            ),
            [id],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, i64>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, Option<String>>(5)?,
                    r.get::<_, i64>(6)?,
                    r.get::<_, String>(7)?,
                    r.get::<_, String>(8)?,
                    r.get::<_, String>(9)?,
                    r.get::<_, Option<String>>(10)?,
                    r.get::<_, Option<String>>(11)?,
                    r.get::<_, Option<String>>(12)?,
                    r.get::<_, Option<String>>(13)?,
                    r.get::<_, String>(14)?,
                    r.get::<_, i64>(15)?,
                    r.get::<_, i64>(16)?,
                    r.get::<_, i64>(17)?,
                    r.get::<_, Option<i64>>(18)?,
                    r.get::<_, Option<String>>(19)?,
                    r.get::<_, Option<String>>(20)?,
                ))
            },
        )
        .optional()?;

    let Some((
        seg_id,
        day_key,
        start_ms,
        end_ms,
        status,
        error,
        stored_fc,
        samples_json,
        _apps_json,
        _titles_json,
        ai_provider,
        ai_model,
        output_text,
        structured_json,
        categories_json,
        merged_flag,
        merge_attempted,
        merge_forced,
        merge_prev_id,
        merge_decision_reason,
        usage_json,
    )) = raw
    else {
        return Ok(None);
    };

    let sample_ids: Vec<i64> = serde_json::from_str(&samples_json).unwrap_or_default();
    let samples = if !sample_ids.is_empty() {
        let mut pick_ids = sample_ids.clone();
        if pick_ids.len() > UI_SAMPLE_LIMIT {
            let step = pick_ids.len() as f64 / UI_SAMPLE_LIMIT as f64;
            pick_ids = (0..UI_SAMPLE_LIMIT)
                .filter_map(|i| {
                    let idx = ((i as f64) * step).floor() as usize;
                    sample_ids.get(idx.min(sample_ids.len().saturating_sub(1))).copied()
                })
                .collect();
        }
        load_frames_by_ids(conn, &pick_ids)?
    } else {
        load_window_frames(conn, start_ms, end_ms, UI_SAMPLE_LIMIT)?
    };

    // 始终按当前应用隐私模式实时重算 apps/titles，绝不将已改为 ignore/track_only 应用的旧 JSON 带入新 AI 归纳（B2）
    let (apps, titles, frame_count) = compute_window_activity(conn, start_ms, end_ms)
        .unwrap_or_else(|_| (Vec::new(), Vec::new(), stored_fc));

    let categories: Vec<String> = serde_json::from_str(&categories_json).unwrap_or_default();
    let usage: SegmentUsageSummary = usage_json
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default();

    let samples_total = (sample_ids.len() as i64).max(samples.len() as i64).max(frame_count);

    Ok(Some(DynamicsSegmentRow {
        id: seg_id,
        day_key,
        start_ms,
        end_ms,
        status,
        error,
        frame_count,
        samples_total,
        samples,
        apps,
        titles,
        ai_provider,
        ai_model,
        output_text,
        structured_json,
        categories,
        merged: merged_flag != 0,
        merge_attempted: merge_attempted != 0,
        merge_forced: merge_forced != 0,
        merge_prev_id,
        merge_decision_reason,
        usage,
    }))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IslandActivity {
    start_ms: i64,
    end_ms: i64,
    title: String,
    summary: String,
}

pub fn latest_island_activity(app: &AppHandle) -> AppResult<Option<IslandActivity>> {
    let st = state(app);
    {
        let settings = st.settings.read();
        let cfg = &settings.screen_record;
        if !cfg.enabled || !cfg.island_sync || cfg.privacy_blur || !settings.island.toolbar_enabled {
            return Ok(None);
        }
    }
    if !crate::screen_record::island_state().is_some_and(|live| {
        !live.privacy_blur && !live.privacy_shield && !live.capture_paused && live.scene != "privacy"
    }) {
        return Ok(None);
    }
    let (start, end) = repo::local_day_bounds(&repo::today_day_key())?;
    st.db.with(|conn| {
        let row = conn.query_row(
            "SELECT start_ms, end_ms, structured_json FROM sr_segments
             WHERE start_ms >= ?1 AND start_ms < ?2 AND end_ms > ?3
               AND (merged_into_id IS NULL OR merged_into_id <= 0)
               AND status = 'completed' AND structured_json IS NOT NULL
             ORDER BY start_ms DESC LIMIT 1",
            params![start - 7 * DAY_MS, end, start],
            |row| Ok((row.get(0)?, row.get(1)?, row.get::<_, String>(2)?)),
        ).optional()?;
        let Some((start_ms, end_ms, raw)) = row else { return Ok(None) };
        let Ok(value) = serde_json::from_str::<Value>(&raw) else { return Ok(None) };
        let title = value["title"].as_str().unwrap_or_default().trim();
        let summary = value["overall_summary"].as_str().unwrap_or_default().trim();
        if title.is_empty() || is_malformed_summary_text(title) || is_malformed_summary_text(summary) {
            return Ok(None);
        }
        Ok(Some(IslandActivity {
            start_ms,
            end_ms,
            title: title.chars().take(80).collect(),
            summary: summary.chars().take(200).collect(),
        }))
    })
}

pub fn query_day_dynamics(
    app: &AppHandle,
    day_key: Option<&str>,
    plan_first: bool,
) -> AppResult<DynamicsDaySnapshot> {
    let dk = day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    let st = state(app);
    let cfg = st.settings().screen_record;
    let (dur_ms, iv_ms) = segment_params(&cfg);
    let now = now_ms();

    // 仅在无写锁占用时执行旧版 v19 快照安全恢复、残留暂存清理与增量规划，重建/批处理期间读路径直接读取主表完整旧版（B3 / B4）
    let mut_lock = dynamics_mutation_lock().try_lock().ok();
    let (segments, recorded_days) = st.db.with(|c| {
        if mut_lock.is_some() && !batch_rt().running.load(Ordering::SeqCst) {
            if let Err(err) = recover_legacy_rebuild_backups(c) {
                tracing::error!(day_key = %dk, "查询动态前恢复旧版重建快照失败（已保留备份并暂停当日规划）：{err}");
            }
            if let Err(err) = cleanup_orphaned_staging(c) {
                tracing::warn!(day_key = %dk, "清理残留重建暂存数据失败：{err}");
            }
            if plan_first && !has_unrecovered_legacy_backup_for_day(c, &dk) {
                if let Err(err) = plan_day_segments_in(c, &dk, now, dur_ms, iv_ms) {
                    tracing::warn!(day_key = %dk, "加载动态视图前增量规划分段失败：{err}");
                }
            }
        }
        let (day_start, day_end) = repo::local_day_bounds(&dk)?;
        let ids: Vec<i64> = {
            let mut stmt = c.prepare(
                "SELECT id FROM sr_segments
                 WHERE start_ms >= ?3 AND start_ms < ?2 AND end_ms > ?1
                   AND (merged_into_id IS NULL OR merged_into_id <= 0)
                 ORDER BY start_ms DESC",
            )?;
            let rows = stmt.query_map(params![day_start, day_end, day_start - 7 * DAY_MS], |r| {
                r.get::<_, i64>(0)
            })?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        let mut out = Vec::with_capacity(ids.len());
        for id in ids {
            if let Some(row) = read_segment_row_from_db(c, id)? {
                out.push(row);
            }
        }
        let days = list_recorded_days_in(c)?;
        Ok((out, days))
    })?;

    let moments_spec = effective_moments_model_spec(app);
    let chat_spec = effective_chat_model_spec(app);
    let moments_model_label = model_label_for_spec(app, moments_spec.as_deref());
    let chat_model_label = model_label_for_spec(app, chat_spec.as_deref());

    let malformed_count = segments.iter().filter(|s| is_segment_malformed(s)).count();

    Ok(DynamicsDaySnapshot {
        day_key: dk,
        segments,
        recorded_days,
        ai_ready: moments_model_label.is_some(),
        moments_model_label,
        chat_model_label,
        batch: current_batch_status(),
        malformed_count,
    })
}

/// 将指定日期疑似思考链泄露/格式损坏的历史伪成功动态重置为待归纳，方便重新用修复后的流程生成。
pub fn reset_malformed_segments(app: &AppHandle, day_key: Option<&str>) -> AppResult<usize> {
    let Ok(_lock) = dynamics_mutation_lock().try_lock() else {
        return Err(AppError::msg(
            "当前有动态归纳或合并任务正在运行，请等待完成或取消后再重置",
        ));
    };
    let dk = day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    let st = state(app);
    let reset_count = st.db.with(|c| {
        let (day_start, day_end) = repo::local_day_bounds(&dk)?;
        let ids: Vec<i64> = {
            let mut stmt = c.prepare(
                "SELECT id FROM sr_segments
                 WHERE start_ms >= ?3 AND start_ms < ?2 AND end_ms > ?1
                   AND (merged_into_id IS NULL OR merged_into_id <= 0)
                   AND status = 'completed'",
            )?;
            let rows = stmt.query_map(params![day_start, day_end, day_start - 7 * DAY_MS], |r| {
                r.get::<_, i64>(0)
            })?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        let mut count = 0usize;
        let now = now_ms();
        for id in ids {
            if let Some(row) = read_segment_row_from_db(c, id)? {
                if is_segment_malformed(&row) {
                    c.execute(
                        "UPDATE sr_segments
                         SET status = 'pending',
                             error = NULL,
                             output_text = NULL,
                             structured_json = NULL,
                             categories_json = '[]',
                             merge_attempted = 0,
                             merge_decision_reason = NULL,
                             updated_at = ?1
                         WHERE id = ?2",
                        params![now, id],
                    )?;
                    count += 1;
                }
            }
        }
        Ok(count)
    })?;
    if reset_count > 0 {
        let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("events"));
    }
    Ok(reset_count)
}

pub fn plan_day_segments(app: &AppHandle, day_key: Option<&str>) -> AppResult<usize> {
    let Ok(_lock) = dynamics_mutation_lock().try_lock() else {
        return Ok(0);
    };
    let dk = day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    let st = state(app);
    let cfg = st.settings().screen_record;
    let (dur_ms, iv_ms) = segment_params(&cfg);
    let created = st.db.with(|c| {
        if let Err(err) = recover_legacy_rebuild_backups(c) {
            if has_unrecovered_legacy_backup_for_day(c, &dk) {
                return Err(err);
            }
        }
        plan_day_segments_in(c, &dk, now_ms(), dur_ms, iv_ms)
    })?;
    if created > 0 {
        let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("events"));
    }
    Ok(created)
}

pub fn delete_segment(app: &AppHandle, segment_id: i64) -> AppResult<bool> {
    let Ok(_lock) = dynamics_mutation_lock().try_lock() else {
        return Err(AppError::msg(
            "当前有动态归纳或合并任务正在运行，请等待完成或取消后再删除",
        ));
    };
    let changed = state(app).db.with(|c| {
        let _ = c.execute(
            "DELETE FROM sr_segments WHERE merged_into_id = ?1",
            [segment_id],
        );
        let n = c.execute("DELETE FROM sr_segments WHERE id = ?1", [segment_id])?;
        Ok(n > 0)
    })?;
    if changed {
        let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("events"));
    }
    Ok(changed)
}

pub fn list_segment_frames(app: &AppHandle, segment_id: i64) -> AppResult<Vec<SrFrameItem>> {
    state(app).db.with(|c| {
        let span: Option<(i64, i64)> = c
            .query_row(
                "SELECT start_ms, end_ms FROM sr_segments WHERE id = ?1",
                [segment_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((start_ms, end_ms)) = span else {
            return Ok(Vec::new());
        };
        repo::list_frames_in_range(c, start_ms, end_ms, None, 600)
    })
}

