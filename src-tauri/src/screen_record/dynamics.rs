//! 「屏幕时间 · 动态」底层引擎（分段规划、视觉 AI v2 归纳与跨段语义合并）。
//!
//! 版权与设计来源：分段贪心规划、Schema v2 归纳提示词与向后语义合并机制适配自
//! ScreenMemoDesktop (`woijfwefw/ScreenMemoDesktop`, AGPL-3.0-only)。
//! 所有 AI 请求统一复用 ClipFlow 的 `crate::ai`（共用服务商配置、DPAPI 加密密钥与网络代理）。

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;

use chrono::{Local, TimeZone};
use parking_lot::Mutex;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

use crate::ai::{self, Piece, Prepared};
use crate::error::{AppError, AppResult};
use crate::events;
use crate::screen_record::storage_stats;
use crate::settings::ScreenRecordSettings;
use crate::state::state;
use crate::storage::now_ms;
use crate::storage::screen_record::{self as repo, SrFrameItem};

const UI_SAMPLE_LIMIT: usize = 20;
const AI_MAX_IMAGES: usize = 8;
const AI_IMAGE_MAX_SIDE: u32 = 960;
const DAY_MS: i64 = 24 * 3_600_000;

// ───────────────────────── 对外传输结构 ─────────────────────────

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentAppShare {
    pub app_id: Option<i64>,
    pub exe_key: String,
    pub display_name: String,
    pub icon_rel_path: Option<String>,
    pub dominant_color: Option<String>,
    pub frames: i64,
    pub duration_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentTitleItem {
    pub app_id: Option<i64>,
    pub title: String,
    pub domain: Option<String>,
    pub frames: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentUsageSummary {
    pub requests: i64,
    pub input_chars: i64,
    pub output_chars: i64,
    pub elapsed_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DynamicsSegmentRow {
    pub id: i64,
    pub day_key: String,
    pub start_ms: i64,
    pub end_ms: i64,
    pub status: String,
    pub error: Option<String>,
    pub frame_count: i64,
    pub samples_total: i64,
    pub samples: Vec<SrFrameItem>,
    pub apps: Vec<SegmentAppShare>,
    pub titles: Vec<SegmentTitleItem>,
    pub ai_provider: Option<String>,
    pub ai_model: Option<String>,
    pub output_text: Option<String>,
    pub structured_json: Option<String>,
    pub categories: Vec<String>,
    pub merged: bool,
    pub merge_attempted: bool,
    pub merge_forced: bool,
    pub merge_prev_id: Option<i64>,
    pub merge_decision_reason: Option<String>,
    pub usage: SegmentUsageSummary,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DynamicsBatchStatus {
    pub running: bool,
    pub mode: String,
    pub day_key: Option<String>,
    pub active_segment_id: Option<i64>,
    pub stage: String,
    pub done: usize,
    pub total: usize,
    pub failed: usize,
    pub streaming_text: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DynamicsDaySnapshot {
    pub day_key: String,
    pub segments: Vec<DynamicsSegmentRow>,
    pub recorded_days: Vec<String>,
    pub ai_ready: bool,
    pub moments_model_label: Option<String>,
    pub chat_model_label: Option<String>,
    pub batch: DynamicsBatchStatus,
}

// ───────────────────────── 运行态（全局唯一批处理槽） ─────────────────────────

struct BatchRuntime {
    running: AtomicBool,
    cancel: AtomicBool,
    status: Mutex<DynamicsBatchStatus>,
}

static BATCH_RT: OnceLock<BatchRuntime> = OnceLock::new();

fn batch_rt() -> &'static BatchRuntime {
    BATCH_RT.get_or_init(|| BatchRuntime {
        running: AtomicBool::new(false),
        cancel: AtomicBool::new(false),
        status: Mutex::new(DynamicsBatchStatus::default()),
    })
}

pub fn current_batch_status() -> DynamicsBatchStatus {
    batch_rt().status.lock().clone()
}

pub fn cancel_batch(app: &AppHandle) {
    let rt = batch_rt();
    rt.cancel.store(true, Ordering::SeqCst);
    let snap = rt.status.lock().clone();
    let _ = app.emit(events::SCREEN_RECORD_DYNAMICS_PROGRESS, &snap);
}

fn emit_batch_update(app: &AppHandle, mutate: impl FnOnce(&mut DynamicsBatchStatus)) {
    let snap = {
        let mut s = batch_rt().status.lock();
        mutate(&mut s);
        s.clone()
    };
    let _ = app.emit(events::SCREEN_RECORD_DYNAMICS_PROGRESS, &snap);
}

/// 解析「动态归纳」优先使用的模型 spec（`服务商id/模型名`）。
pub fn effective_moments_model_spec(app: &AppHandle) -> Option<String> {
    let st = state(app).settings();
    let candidates = [
        st.screen_record.moments_model.trim(),
        st.ai.vision_model.trim(),
        st.screen_record.chat_model.trim(),
        st.ai.default_model.trim(),
    ];
    for c in candidates {
        if !c.is_empty() && ai::resolve_model_info(app, Some(c)).is_some() {
            return Some(c.to_string());
        }
    }
    ai::resolve_model_info(app, None).map(|(pid, _, model)| format!("{pid}/{model}"))
}

/// 解析「AI 助手对话」优先使用的模型 spec。
pub fn effective_chat_model_spec(app: &AppHandle) -> Option<String> {
    let st = state(app).settings();
    let candidates = [
        st.screen_record.chat_model.trim(),
        st.ai.default_model.trim(),
    ];
    for c in candidates {
        if !c.is_empty() && ai::resolve_model_info(app, Some(c)).is_some() {
            return Some(c.to_string());
        }
    }
    ai::resolve_model_info(app, None).map(|(pid, _, model)| format!("{pid}/{model}"))
}

fn model_label_for_spec(app: &AppHandle, spec: Option<&str>) -> Option<String> {
    let (_, pname, m) = ai::resolve_model_info(app, spec)?;
    Some(format!("{pname} · {m}"))
}

fn segment_params(cfg: &ScreenRecordSettings) -> (i64, i64) {
    let dur_s = i64::from(cfg.segment_duration_secs.clamp(60, 3600));
    let iv_s = i64::from(cfg.segment_sample_interval_secs.clamp(5, 120));
    (dur_s * 1000, iv_s * 1000)
}

// ───────────────────────── 贪心时间窗分段规划 ─────────────────────────

#[derive(Clone)]
struct RawFrameMeta {
    id: i64,
    ts_ms: i64,
}

#[derive(Clone)]
struct RawSessionMeta {
    start_ms: i64,
    end_ms: i64,
}

fn nearest_frame<'a>(frames: &'a [RawFrameMeta], target_ms: i64) -> Option<&'a RawFrameMeta> {
    frames
        .iter()
        .min_by_key(|f| (f.ts_ms - target_ms).abs())
}

/// 幂等规划指定日期的 `sr_segments`（与 ScreenMemo `planSegmentsIn` 对齐，并在无截图时优雅回落到前台会话切片）。
pub fn plan_day_segments_in(
    conn: &Connection,
    day_key: &str,
    now: i64,
    duration_ms: i64,
    sample_interval_ms: i64,
) -> AppResult<usize> {
    let (day_start, day_end) = repo::local_day_bounds(day_key)?;
    let frame_end = (day_end + duration_ms).min(now.max(day_end));

    let frames: Vec<RawFrameMeta> = {
        let mut stmt = conn.prepare(
            "SELECT id, ts_ms FROM sr_frames
             WHERE ts_ms >= ?1 AND ts_ms < ?2
             ORDER BY ts_ms ASC",
        )?;
        let rows = stmt.query_map(params![day_start, frame_end], |r| {
            Ok(RawFrameMeta {
                id: r.get(0)?,
                ts_ms: r.get(1)?,
            })
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };

    let mut existing: Vec<(i64, i64)> = {
        let mut stmt = conn.prepare(
            "SELECT start_ms, end_ms FROM sr_segments
             WHERE end_ms > ?1 AND start_ms < ?2
             ORDER BY start_ms ASC",
        )?;
        let rows = stmt.query_map(params![day_start - duration_ms, frame_end], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };

    let mut created: usize = 0;

    // 1. 优先按截图帧贪心切片（ScreenMemo 原始策略）
    let mut cursor: usize = 0;
    let last_frame_ts = frames.last().map(|f| f.ts_ms).unwrap_or(0);
    while cursor < frames.len() {
        let Some(anchor) = frames.get(cursor) else {
            break;
        };
        let anchor_at = anchor.ts_ms;
        if anchor_at >= day_end {
            break;
        }
        if let Some((_, cov_end)) = existing
            .iter()
            .copied()
            .find(|(s, e)| anchor_at >= *s && anchor_at < *e)
        {
            while frames.get(cursor).is_some_and(|f| f.ts_ms < cov_end) {
                cursor += 1;
            }
            continue;
        }

        let win_start = anchor_at;
        let mut win_end = win_start + duration_ms;
        if win_end > now {
            // 若当前段仍在活跃抓帧（最近 45 秒有新帧）则暂缓建段；已暂停/静默超过 45 秒则立即落段方便即时查看
            if now - last_frame_ts < 45_000 {
                break;
            }
            win_end = now.max(win_start + 5_000);
        }

        if let Some((_, ov_end)) = existing
            .iter()
            .copied()
            .find(|(s, e)| *s < win_end && *e > win_start)
        {
            while frames.get(cursor).is_some_and(|f| f.ts_ms < ov_end) {
                cursor += 1;
            }
            continue;
        }

        let in_window: Vec<RawFrameMeta> = frames
            .iter()
            .filter(|f| f.ts_ms >= win_start && f.ts_ms < win_end)
            .cloned()
            .collect();

        if !in_window.is_empty() {
            let slots = ((win_end - win_start) / sample_interval_ms.max(5_000)).max(1) as usize;
            let mut picked_ids: Vec<i64> = Vec::new();
            let mut seen = HashSet::new();
            for idx in 0..slots {
                let target = win_start + (idx as i64) * sample_interval_ms;
                if let Some(near) = nearest_frame(&in_window, target) {
                    if seen.insert(near.id) {
                        picked_ids.push(near.id);
                    }
                }
            }
            if !picked_ids.is_empty() {
                let (apps, titles, fc) = compute_window_activity(conn, win_start, win_end)?;
                let samples_json = serde_json::to_string(&picked_ids).unwrap_or_else(|_| "[]".into());
                let apps_json = serde_json::to_string(&apps).unwrap_or_else(|_| "[]".into());
                let titles_json = serde_json::to_string(&titles).unwrap_or_else(|_| "[]".into());
                let changed = conn.execute(
                    "INSERT OR IGNORE INTO sr_segments
                       (day_key, start_ms, end_ms, status, frame_count, samples_json, apps_json, titles_json, created_at, updated_at)
                     VALUES (?1, ?2, ?3, 'pending', ?4, ?5, ?6, ?7, ?8, ?8)",
                    params![day_key, win_start, win_end, fc, samples_json, apps_json, titles_json, now],
                )?;
                if changed > 0 {
                    created += 1;
                    existing.push((win_start, win_end));
                }
            }
        }

        while frames.get(cursor).is_some_and(|f| f.ts_ms < win_end) {
            cursor += 1;
        }
    }

    // 2. 补充未覆盖的前台会话切片（兼容未开启抓帧或仅记录窗口活动的用户）
    let sessions: Vec<RawSessionMeta> = {
        let mut stmt = conn.prepare(
            "SELECT start_ms, end_ms FROM sr_sessions
             WHERE start_ms < ?2 AND end_ms > ?1 AND stage <> 'away'
             ORDER BY start_ms ASC",
        )?;
        let rows = stmt.query_map(params![day_start, day_end], |r| {
            Ok(RawSessionMeta {
                start_ms: r.get(0)?,
                end_ms: r.get(1)?,
            })
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };

    let mut s_cursor: usize = 0;
    while s_cursor < sessions.len() {
        let Some(sess) = sessions.get(s_cursor) else {
            break;
        };
        let anchor_at = sess.start_ms.max(day_start);
        if anchor_at >= day_end {
            break;
        }
        if let Some((_, cov_end)) = existing
            .iter()
            .copied()
            .find(|(s, e)| anchor_at >= *s && anchor_at < *e)
        {
            while sessions
                .get(s_cursor)
                .is_some_and(|s| s.end_ms <= cov_end)
            {
                s_cursor += 1;
            }
            // 若当前会话跨过了 cov_end，跳出避免死循环，交由下一个循环推进
            if sessions.get(s_cursor).is_some_and(|s| s.start_ms < cov_end) {
                s_cursor += 1;
            }
            continue;
        }

        let win_start = anchor_at;
        let mut win_end = (win_start + duration_ms).min(day_end);
        if win_end > now {
            let latest_sess_end = sessions.last().map(|s| s.end_ms).unwrap_or(0);
            if now - latest_sess_end < 45_000 {
                break;
            }
            win_end = now.max(win_start + 15_000);
        }

        if let Some((_, ov_end)) = existing
            .iter()
            .copied()
            .find(|(s, e)| *s < win_end && *e > win_start)
        {
            while sessions
                .get(s_cursor)
                .is_some_and(|s| s.end_ms <= ov_end)
            {
                s_cursor += 1;
            }
            if sessions.get(s_cursor).is_some_and(|s| s.start_ms < ov_end) {
                s_cursor += 1;
            }
            continue;
        }

        // 检查这个窗口里累计活跃时长是否至少 15 秒
        let mut active_ms: i64 = 0;
        for s in &sessions[s_cursor..] {
            if s.start_ms >= win_end {
                break;
            }
            let a = s.start_ms.max(win_start);
            let b = s.end_ms.min(win_end);
            if b > a {
                active_ms += b - a;
            }
        }

        if active_ms >= 15_000 {
            let (apps, titles, fc) = compute_window_activity(conn, win_start, win_end)?;
            if !apps.is_empty() || fc > 0 {
                let apps_json = serde_json::to_string(&apps).unwrap_or_else(|_| "[]".into());
                let titles_json = serde_json::to_string(&titles).unwrap_or_else(|_| "[]".into());
                let changed = conn.execute(
                    "INSERT OR IGNORE INTO sr_segments
                       (day_key, start_ms, end_ms, status, frame_count, samples_json, apps_json, titles_json, created_at, updated_at)
                     VALUES (?1, ?2, ?3, 'pending', ?4, '[]', ?5, ?6, ?7, ?7)",
                    params![day_key, win_start, win_end, fc, apps_json, titles_json, now],
                )?;
                if changed > 0 {
                    created += 1;
                    existing.push((win_start, win_end));
                }
            }
        }

        while sessions
            .get(s_cursor)
            .is_some_and(|s| s.end_ms <= win_end)
        {
            s_cursor += 1;
        }
        if sessions.get(s_cursor).is_some_and(|s| s.start_ms < win_end) {
            s_cursor += 1;
        }
    }

    Ok(created)
}

/// 统计任意时间窗口 `[start_ms, end_ms)` 内的真实帧数、应用占比与主要窗口标题。
fn compute_window_activity(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
) -> AppResult<(Vec<SegmentAppShare>, Vec<SegmentTitleItem>, i64)> {
    let mut app_map: HashMap<i64, SegmentAppShare> = HashMap::new();
    let mut title_map: HashMap<(Option<i64>, String), SegmentTitleItem> = HashMap::new();
    let mut frame_count: i64 = 0;

    // 1. 统计截图帧维度的应用与标题
    {
        let mut stmt = conn.prepare(
            "SELECT f.app_id, a.exe_key, a.display_name, a.icon_rel_path, a.dominant_color,
                    COALESCE(t.subwindow_name, t.raw_title, ''), t.domain
             FROM sr_frames f
             JOIN sr_apps a ON a.id = f.app_id
             LEFT JOIN sr_title_dict t ON t.id = f.title_id
             WHERE f.ts_ms >= ?1 AND f.ts_ms < ?2",
        )?;
        let rows = stmt.query_map(params![start_ms, end_ms], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, Option<String>>(6)?,
            ))
        })?;
        for row in rows {
            let (app_id, exe_key, display_name, icon, color, title, domain) = row?;
            frame_count += 1;
            let entry = app_map.entry(app_id).or_insert_with(|| SegmentAppShare {
                app_id: Some(app_id),
                exe_key,
                display_name,
                icon_rel_path: icon,
                dominant_color: color,
                frames: 0,
                duration_ms: 0,
            });
            entry.frames += 1;

            let clean_t = title.trim();
            if !clean_t.is_empty() {
                let key = (Some(app_id), clean_t.to_string());
                let te = title_map.entry(key).or_insert_with(|| SegmentTitleItem {
                    app_id: Some(app_id),
                    title: clean_t.to_string(),
                    domain,
                    frames: 0,
                });
                te.frames += 1;
            }
        }
    }

    // 2. 补充前台会话维度的时长与窗口标题（没有截图帧时仍保证精确百分比与标题列表）
    {
        let mut stmt = conn.prepare(
            "SELECT s.start_ms, s.end_ms, s.app_id,
                    COALESCE(a.exe_key, ''), COALESCE(a.display_name, ''),
                    a.icon_rel_path, a.dominant_color,
                    COALESCE(t.subwindow_name, t.raw_title, s.manual_note, ''), t.domain
             FROM sr_sessions s
             LEFT JOIN sr_apps a ON a.id = s.app_id
             LEFT JOIN sr_title_dict t ON t.id = s.title_id
             WHERE s.start_ms < ?2 AND s.end_ms > ?1 AND s.stage <> 'away'",
        )?;
        let rows = stmt.query_map(params![start_ms, end_ms], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, Option<i64>>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, Option<String>>(5)?,
                r.get::<_, Option<String>>(6)?,
                r.get::<_, String>(7)?,
                r.get::<_, Option<String>>(8)?,
            ))
        })?;
        for row in rows {
            let (s_start, s_end, app_id_opt, exe_key, display_name, icon, color, title, domain) = row?;
            let overlap = (s_end.min(end_ms) - s_start.max(start_ms)).max(0);
            if overlap <= 0 {
                continue;
            }
            if let Some(app_id) = app_id_opt {
                let entry = app_map.entry(app_id).or_insert_with(|| SegmentAppShare {
                    app_id: Some(app_id),
                    exe_key,
                    display_name: if display_name.is_empty() {
                        "Unknown".into()
                    } else {
                        display_name
                    },
                    icon_rel_path: icon,
                    dominant_color: color,
                    frames: 0,
                    duration_ms: 0,
                });
                entry.duration_ms += overlap;
            }
            let clean_t = title.trim();
            if !clean_t.is_empty() {
                let key = (app_id_opt, clean_t.to_string());
                let te = title_map.entry(key).or_insert_with(|| SegmentTitleItem {
                    app_id: app_id_opt,
                    title: clean_t.to_string(),
                    domain,
                    frames: 0,
                });
                if te.frames == 0 {
                    te.frames = (overlap / 5_000).max(1);
                }
            }
        }
    }

    let mut apps: Vec<SegmentAppShare> = app_map.into_values().collect();
    apps.sort_by(|a, b| {
        b.frames
            .cmp(&a.frames)
            .then_with(|| b.duration_ms.cmp(&a.duration_ms))
    });

    let mut titles: Vec<SegmentTitleItem> = title_map.into_values().collect();
    titles.sort_by(|a, b| b.frames.cmp(&a.frames));
    titles.truncate(12);

    Ok((apps, titles, frame_count))
}

fn load_frames_by_ids(conn: &Connection, ids: &[i64]) -> AppResult<Vec<SrFrameItem>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let placeholders = vec!["?"; ids.len()].join(",");
    let sql = format!(
        "SELECT f.id, f.ts_ms, f.session_id, f.app_id,
                a.exe_key, a.display_name, a.icon_rel_path, a.dominant_color,
                COALESCE(t.subwindow_name, t.raw_title, a.display_name), t.domain,
                f.rel_path, f.width, f.height, f.bytes, f.ocr_text, f.redactions_json, f.kpm,
                COALESCE(f.starred, 0)
         FROM sr_frames f
         JOIN sr_apps a ON a.id = f.app_id
         LEFT JOIN sr_title_dict t ON t.id = f.title_id
         WHERE f.id IN ({placeholders})
         ORDER BY f.ts_ms ASC"
    );
    let mut stmt = conn.prepare(&sql)?;
    let params_vec: Vec<&dyn rusqlite::ToSql> = ids.iter().map(|id| id as &dyn rusqlite::ToSql).collect();
    let rows = stmt.query_map(params_vec.as_slice(), |r| {
        Ok(SrFrameItem {
            id: r.get(0)?,
            ts_ms: r.get(1)?,
            session_id: r.get(2)?,
            app_id: r.get(3)?,
            exe_key: r.get(4)?,
            app_name: r.get(5)?,
            app_icon: r.get(6)?,
            app_color: r.get(7)?,
            subwindow_name: r.get(8)?,
            domain: r.get(9)?,
            rel_path: r.get(10)?,
            width: r.get(11)?,
            height: r.get(12)?,
            bytes: r.get(13)?,
            ocr_text: r.get(14)?,
            redactions_json: r.get(15)?,
            kpm: r.get(16)?,
            starred: r.get::<_, i64>(17).unwrap_or(0) != 0,
        })
    })?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

fn load_window_frames(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
    limit: usize,
) -> AppResult<Vec<SrFrameItem>> {
    let all = repo::list_frames_in_range(conn, start_ms, end_ms, None, 2000)?;
    if all.len() <= limit || limit == 0 {
        return Ok(all);
    }
    let step = all.len() as f64 / limit as f64;
    let mut picked = Vec::with_capacity(limit);
    for i in 0..limit {
        let idx = ((i as f64) * step).floor() as usize;
        if let Some(f) = all.get(idx.min(all.len().saturating_sub(1))) {
            picked.push(f.clone());
        }
    }
    Ok(picked)
}

fn list_recorded_days_in(conn: &Connection) -> AppResult<Vec<String>> {
    let mut days = BTreeSet::new();
    {
        let mut stmt = conn.prepare(
            "SELECT DISTINCT day_key FROM sr_segments WHERE merged_into_id IS NULL ORDER BY day_key DESC LIMIT 90",
        )?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        for r in rows.flatten() {
            days.insert(r);
        }
    }
    {
        let mut stmt = conn.prepare(
            "SELECT DISTINCT date(ts_ms / 1000, 'unixepoch', 'localtime') FROM sr_frames ORDER BY 1 DESC LIMIT 60",
        )?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        for r in rows.flatten() {
            if !r.is_empty() {
                days.insert(r);
            }
        }
    }
    {
        let mut stmt = conn.prepare(
            "SELECT DISTINCT date(start_ms / 1000, 'unixepoch', 'localtime') FROM sr_sessions WHERE stage <> 'away' ORDER BY 1 DESC LIMIT 60",
        )?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        for r in rows.flatten() {
            if !r.is_empty() {
                days.insert(r);
            }
        }
    }
    Ok(days.into_iter().rev().collect())
}

fn read_segment_row_from_db(conn: &Connection, id: i64) -> AppResult<Option<DynamicsSegmentRow>> {
    let raw = conn
        .query_row(
            "SELECT id, day_key, start_ms, end_ms, status, error,
                    frame_count, samples_json, apps_json, titles_json,
                    ai_provider, ai_model, output_text, structured_json, categories_json,
                    merged_flag, merge_attempted, merge_forced, merge_prev_id, merge_decision_reason, usage_json
             FROM sr_segments
             WHERE id = ?1",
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
        apps_json,
        titles_json,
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

    let mut apps: Vec<SegmentAppShare> = serde_json::from_str(&apps_json).unwrap_or_default();
    let mut titles: Vec<SegmentTitleItem> = serde_json::from_str(&titles_json).unwrap_or_default();
    let mut frame_count = stored_fc;
    if apps.is_empty() || (frame_count == 0 && !samples.is_empty()) {
        if let Ok((fresh_apps, fresh_titles, fresh_fc)) = compute_window_activity(conn, start_ms, end_ms) {
            apps = fresh_apps;
            titles = fresh_titles;
            frame_count = fresh_fc;
        }
    }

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

    let (segments, recorded_days) = st.db.with(|c| {
        if plan_first {
            let _ = plan_day_segments_in(c, &dk, now, dur_ms, iv_ms);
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

    Ok(DynamicsDaySnapshot {
        day_key: dk,
        segments,
        recorded_days,
        ai_ready: moments_model_label.is_some(),
        moments_model_label,
        chat_model_label,
        batch: current_batch_status(),
    })
}

pub fn plan_day_segments(app: &AppHandle, day_key: Option<&str>) -> AppResult<usize> {
    let dk = day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    let st = state(app);
    let cfg = st.settings().screen_record;
    let (dur_ms, iv_ms) = segment_params(&cfg);
    let created = st
        .db
        .with(|c| plan_day_segments_in(c, &dk, now_ms(), dur_ms, iv_ms))?;
    if created > 0 {
        let _ = app.emit(events::SCREEN_RECORD_CHANGED, ());
    }
    Ok(created)
}

pub fn delete_segment(app: &AppHandle, segment_id: i64) -> AppResult<bool> {
    let changed = state(app).db.with(|c| {
        let _ = c.execute(
            "DELETE FROM sr_segments WHERE merged_into_id = ?1",
            [segment_id],
        );
        let n = c.execute("DELETE FROM sr_segments WHERE id = ?1", [segment_id])?;
        Ok(n > 0)
    })?;
    if changed {
        let _ = app.emit(events::SCREEN_RECORD_CHANGED, ());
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

// ───────────────────────── ScreenMemo v2 提示词与 JSON 解析 ─────────────────────────

fn fmt_hms_local(ts_ms: i64) -> String {
    Local
        .timestamp_millis_opt(ts_ms)
        .single()
        .map(|dt| dt.format("%H:%M:%S").to_string())
        .unwrap_or_else(|| "00:00:00".into())
}

fn fmt_hm_local(ts_ms: i64) -> String {
    Local
        .timestamp_millis_opt(ts_ms)
        .single()
        .map(|dt| dt.format("%H:%M").to_string())
        .unwrap_or_else(|| "00:00".into())
}

fn build_segment_system_prompt(english: bool, addon: &str) -> String {
    let mut base = if english {
        r#"You are a factual desktop activity summarizer for a personal screen memory timeline.
Inspect the provided chronologically ordered screenshots and window/OCR activity log for this time segment, then output ONE strict JSON object (no markdown fences, no commentary outside JSON).

Schema:
{
  "title": "Concise 4-10 word factual title of what happened (no timestamps)",
  "overall_summary": "1-3 crisp neutral sentences describing what the user worked on, viewed, or changed. No fluff, no 'the user was seen', no invented intent.",
  "steps": [
    { "from_image": 1, "to_image": 2, "label": "Short phase label", "detail": "One sentence detail", "highlight": true }
  ],
  "entities": [
    { "type": "project|file|url|person|tool|topic", "name": "Name", "note": "Optional brief context" }
  ],
  "notes": ["Up to 4 concrete facts, numbers, URLs, error codes, or decisions visible on screen"],
  "key_actions": [
    { "type": "login|payment|download|delete|send|permission|install|other", "app": "App name", "ref_image": 1, "detail": "Only record genuine sensitive/irreversible actions; otherwise leave []" }
  ],
  "categories": ["1-3 keys chosen from: coding, writing, reading, design, meeting, chat, browsing, media, planning, learning, system, idle"],
  "frames": [
    { "image": 1, "note": "Why this frame is representative" }
  ]
}

Rules:
- Stay strictly factual and grounded in the images/log. Never copy passwords, tokens, or bank card numbers.
- Mark 2-4 key transition steps with "highlight": true.
- Pick 1-3 representative frame indexes (1-based) in "frames"; if no images were provided, use [] for frames and 1 for from_image/to_image."#
            .to_string()
    } else {
        r#"你是一个客观严谨的个人屏幕记忆动态归纳引擎。
请根据提供的按时间排序的截图与窗口/文字活动日志，输出【唯一一个严格合法的 JSON 对象】（不要输出 Markdown 代码块标记，不要在 JSON 前后写任何解释）。

JSON 结构：
{
  "title": "6～18 字简洁客观的事件标题（不带时间戳，不说废话）",
  "overall_summary": "1～3 句精炼平实的客观摘要，直述做了什么、看了什么或改了什么；不要用『用户正在』之类的套话，不要臆测动机。",
  "steps": [
    { "from_image": 1, "to_image": 2, "label": "简短阶段节点（4～12 字）", "detail": "一句话说明这一步发生了什么", "highlight": true }
  ],
  "entities": [
    { "type": "project|file|url|person|tool|topic", "name": "实体名称", "note": "可选简短补充" }
  ],
  "notes": ["最多 4 条屏幕上出现的关键结论、数据、文件名、报错或网址要点"],
  "key_actions": [
    { "type": "login|payment|download|delete|send|permission|install|other", "app": "应用名", "ref_image": 1, "detail": "仅记录真正敏感或不可逆的操作（登录/支付/删除/发送/下载/授权）；没有则留空数组 []" }
  ],
  "categories": ["从以下英文键中选 1～3 个：coding, writing, reading, design, meeting, chat, browsing, media, planning, learning, system, idle"],
  "frames": [
    { "image": 1, "note": "一句话说明这张代表帧的画面" }
  ]
}

铁律：
- 完全忠实于截图与日志内容，绝不编造未出现的细节；绝不抄写密码、令牌或银行卡号。
- 标出 2～4 个最重要的转折步骤（"highlight": true）。
- 在 "frames" 中选出 1～3 张最具代表性的截图序号（从 1 开始）；若本次无截图输入，frames 输出 []。"#
            .to_string()
    };

    let extra = addon.trim();
    if !extra.is_empty() {
        base.push_str("\n\nAdditional user preferences:\n");
        base.push_str(extra);
    }
    base
}

fn extract_json_object(raw: &str) -> Option<Value> {
    let trimmed = raw.trim();
    if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
        if v.is_object() {
            return Some(v);
        }
    }
    // 去掉 ```json ... ``` 代码围栏
    let stripped = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```JSON"))
        .or_else(|| trimmed.strip_prefix("```"))
        .map(str::trim)
        .and_then(|s| s.strip_suffix("```"))
        .map(str::trim)
        .unwrap_or(trimmed);
    if let Ok(v) = serde_json::from_str::<Value>(stripped) {
        if v.is_object() {
            return Some(v);
        }
    }
    // 扫描第一个平衡的 `{ ... }`
    let bytes = stripped.as_bytes();
    let start = stripped.find('{')?;
    let mut depth: i32 = 0;
    let mut in_str = false;
    let mut escaped = false;
    for (idx, &b) in bytes[start..].iter().enumerate() {
        if in_str {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_str = false;
            }
            continue;
        }
        match b {
            b'"' => in_str = true,
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if depth == 0 {
                    let slice = &stripped[start..=start + idx];
                    if let Ok(v) = serde_json::from_str::<Value>(slice) {
                        if v.is_object() {
                            return Some(v);
                        }
                    }
                    break;
                }
            }
            _ => {}
        }
    }
    None
}

/// 将模型输出的 JSON 规整为 ScreenMemo v2 结构（把 1-based 图像序号解析为真实 `frame_id` 与时间戳）。
fn normalize_v2_result(
    raw_text: &str,
    seg: &DynamicsSegmentRow,
    sent_frames: &[SrFrameItem],
    lang_code: &str,
) -> (Value, String, Vec<String>) {
    let parsed = extract_json_object(raw_text);
    let fallback_title = seg
        .apps
        .first()
        .map(|a| a.display_name.clone())
        .unwrap_or_else(|| "屏幕活动".into());

    let Some(obj) = parsed else {
        let clean = raw_text.trim();
        let mut lines = clean.lines().map(str::trim).filter(|l| !l.is_empty());
        let first = lines.next().unwrap_or(&fallback_title);
        let title: String = first.chars().take(48).collect();
        let body = if clean.is_empty() {
            fallback_title.clone()
        } else {
            clean.to_string()
        };
        let v2 = json!({
            "v": 2,
            "lang": lang_code,
            "title": title,
            "overall_summary": body,
            "steps": [],
            "entities": [],
            "notes": [],
            "key_actions": [],
            "categories": ["browsing"],
            "frames": sent_frames.first().map(|f| vec![json!({ "frame": f.id.to_string(), "note": "" })]).unwrap_or_default(),
            "originals": []
        });
        return (v2, format!("{title}\n\n{body}"), vec!["browsing".into()]);
    };

    let title = obj["title"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or(fallback_title);

    let overall_summary = obj["overall_summary"]
        .as_str()
        .or_else(|| obj["summary"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| title.clone());

    let frame_at = |idx_1based: i64| -> Option<&SrFrameItem> {
        if idx_1based <= 0 || sent_frames.is_empty() {
            return None;
        }
        let i = (idx_1based - 1) as usize;
        sent_frames.get(i.min(sent_frames.len().saturating_sub(1)))
    };

    let mut steps_out = Vec::new();
    if let Some(arr) = obj["steps"].as_array() {
        let count = arr.len().max(1);
        for (idx, item) in arr.iter().enumerate() {
            let label = item["label"].as_str().map(str::trim).unwrap_or("");
            let detail = item["detail"].as_str().map(str::trim).unwrap_or("");
            if label.is_empty() && detail.is_empty() {
                continue;
            }
            let from_idx = item["from_image"].as_i64().unwrap_or(0);
            let to_idx = item["to_image"].as_i64().unwrap_or(from_idx);
            let f_from = frame_at(from_idx);
            let f_to = frame_at(to_idx);
            let frac_start = seg.start_ms + ((seg.end_ms - seg.start_ms) * (idx as i64)) / (count as i64);
            let frac_end = seg.start_ms + ((seg.end_ms - seg.start_ms) * ((idx + 1) as i64)) / (count as i64);
            let start_ms = f_from.map(|f| f.ts_ms).unwrap_or(frac_start);
            let end_ms = f_to.map(|f| f.ts_ms).unwrap_or(frac_end).max(start_ms);
            steps_out.push(json!({
                "start_ms": start_ms,
                "end_ms": end_ms,
                "label": if label.is_empty() { detail.chars().take(18).collect::<String>() } else { label.to_string() },
                "detail": detail,
                "highlight": item["highlight"].as_bool().unwrap_or(idx == 0 || idx + 1 == count),
                "from_frame": f_from.map(|f| f.id.to_string()),
                "to_frame": f_to.map(|f| f.id.to_string()),
            }));
        }
    }

    let mut entities_out = Vec::new();
    if let Some(arr) = obj["entities"].as_array() {
        for item in arr.iter().take(16) {
            let name = item["name"].as_str().map(str::trim).unwrap_or("");
            if name.is_empty() {
                continue;
            }
            let etype = item["type"].as_str().map(str::trim).unwrap_or("topic");
            let note = item["note"].as_str().map(str::trim).filter(|s| !s.is_empty());
            entities_out.push(json!({
                "type": etype,
                "name": name,
                "note": note,
            }));
        }
    }

    let notes_out: Vec<String> = obj["notes"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::trim))
                .filter(|s| !s.is_empty())
                .take(8)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();

    let mut actions_out = Vec::new();
    if let Some(arr) = obj["key_actions"].as_array() {
        for item in arr.iter().take(8) {
            let detail = item["detail"].as_str().map(str::trim).unwrap_or("");
            let atype = item["type"].as_str().map(str::trim).unwrap_or("other");
            if detail.is_empty() {
                continue;
            }
            let ref_idx = item["ref_image"].as_i64().unwrap_or(0);
            let rf = frame_at(ref_idx);
            actions_out.push(json!({
                "type": atype,
                "app": item["app"].as_str().map(str::trim).unwrap_or(""),
                "detail": detail,
                "ref_ms": rf.map(|f| f.ts_ms).unwrap_or(seg.start_ms),
                "ref_image": rf.map(|f| f.id.to_string()),
            }));
        }
    }

    let mut categories: Vec<String> = obj["categories"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(|s| s.trim().to_ascii_lowercase()))
                .filter(|s| !s.is_empty())
                .take(4)
                .collect()
        })
        .unwrap_or_default();
    if categories.is_empty() {
        categories.push("browsing".into());
    }

    let mut frames_out = Vec::new();
    let mut seen_frames = HashSet::new();
    if let Some(arr) = obj["frames"].as_array() {
        for item in arr.iter().take(4) {
            let idx = item["image"].as_i64().unwrap_or(0);
            if let Some(f) = frame_at(idx) {
                if seen_frames.insert(f.id) {
                    frames_out.push(json!({
                        "frame": f.id.to_string(),
                        "note": item["note"].as_str().map(str::trim).unwrap_or(""),
                    }));
                }
            }
        }
    }
    if frames_out.is_empty() && !sent_frames.is_empty() {
        let mid = sent_frames.len() / 2;
        if let Some(f) = sent_frames.get(mid) {
            frames_out.push(json!({ "frame": f.id.to_string(), "note": "" }));
        }
    }

    let v2 = json!({
        "v": 2,
        "lang": lang_code,
        "title": title,
        "overall_summary": overall_summary,
        "steps": steps_out,
        "entities": entities_out,
        "notes": notes_out,
        "key_actions": actions_out,
        "categories": categories,
        "frames": frames_out,
        "originals": []
    });
    let output_text = format!("{title}\n\n{overall_summary}");
    (v2, output_text, categories)
}

/// 从流式 JSON 文本里实时抽出 `title` 和 `overall_summary` 做友好流式预览（不给用户看生 JSON）。
fn extract_stream_preview(buf: &str) -> String {
    fn grab_json_string(src: &str, key: &str) -> Option<String> {
        let needle = format!("\"{key}\"");
        let pos = src.find(&needle)?;
        let rest = &src[pos + needle.len()..];
        let colon = rest.find(':')?;
        let after = rest[colon + 1..].trim_start();
        if !after.starts_with('"') {
            return None;
        }
        let mut out = String::new();
        let mut escaped = false;
        for ch in after[1..].chars() {
            if escaped {
                match ch {
                    'n' => out.push(' '),
                    't' => out.push(' '),
                    other => out.push(other),
                }
                escaped = false;
                continue;
            }
            if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                break;
            } else {
                out.push(ch);
            }
        }
        Some(out)
    }

    let title = grab_json_string(buf, "title").unwrap_or_default();
    let summary = grab_json_string(buf, "overall_summary").unwrap_or_default();
    if !title.is_empty() && !summary.is_empty() {
        format!("{title}\n{summary}")
    } else if !title.is_empty() {
        title
    } else if !summary.is_empty() {
        format!("\n{summary}")
    } else {
        String::new()
    }
}

// ───────────────────────── 单段归纳 + 向后语义合并 ─────────────────────────

pub async fn summarize_segment_once(
    app: &AppHandle,
    segment_id: i64,
    allow_merge: bool,
) -> AppResult<i64> {
    let st = state(app);
    let cfg = st.settings().screen_record;
    let english = crate::i18n::english();
    let lang_code = if english { "en" } else { "zh-CN" };

    let Some(model_spec) = effective_moments_model_spec(app) else {
        return Err(AppError::msg("未配置可用 AI 模型，请先在「AI 设置」中添加服务商与模型"));
    };

    let (seg, prev_summary) = st.db.with(|c| {
        let Some(seg) = read_segment_row_from_db(c, segment_id)? else {
            return Err(AppError::msg("找不到对应的动态时段"));
        };
        // 取紧邻上一段（间隔 <= 30 分钟）的已归纳标题+摘要用于语境衔接
        let prev: Option<(String, String)> = c
            .query_row(
                "SELECT structured_json, output_text FROM sr_segments
                 WHERE id <> ?1 AND status = 'completed'
                   AND (merged_into_id IS NULL OR merged_into_id <= 0)
                   AND end_ms <= ?2 AND (?2 - end_ms) <= 1800000
                 ORDER BY end_ms DESC LIMIT 1",
                params![segment_id, seg.start_ms],
                |r| {
                    Ok((
                        r.get::<_, Option<String>>(0)?.unwrap_or_default(),
                        r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                    ))
                },
            )
            .optional()?;
        Ok((seg, prev))
    })?;

    // 均匀挑出最多 AI_MAX_IMAGES 张代表截图用于视觉模型输入
    let sent_frames: Vec<SrFrameItem> = if seg.samples.len() <= AI_MAX_IMAGES {
        seg.samples.clone()
    } else {
        let step = seg.samples.len() as f64 / AI_MAX_IMAGES as f64;
        (0..AI_MAX_IMAGES)
            .filter_map(|i| {
                let idx = ((i as f64) * step).floor() as usize;
                seg.samples.get(idx.min(seg.samples.len().saturating_sub(1))).cloned()
            })
            .collect()
    };

    // 编码截图（放到 blocking 线程避免阻塞 tokio runtime）
    let paths_for_encode: Vec<std::path::PathBuf> = sent_frames
        .iter()
        .map(|f| storage_stats::resolve_frame_abs_path(&st.paths, &cfg, &f.rel_path))
        .collect();
    let encoded_images: Vec<String> = tauri::async_runtime::spawn_blocking(move || {
        let mut imgs = Vec::with_capacity(paths_for_encode.len());
        for p in paths_for_encode {
            if p.exists() {
                if let Ok(b64) = ai::encode_image_file_sized(&p, AI_IMAGE_MAX_SIDE) {
                    imgs.push(b64);
                }
            }
        }
        imgs
    })
    .await
    .map_err(|e| AppError::msg(e.to_string()))?;

    // 组装结构化时间上下文文本（包含应用占比、窗口标题、代表帧时间与 OCR 摘要）
    let mut user_prompt = String::new();
    user_prompt.push_str(&format!(
        "Segment window: {} ({} – {}), duration {} min, total frames: {}\n",
        seg.day_key,
        fmt_hms_local(seg.start_ms),
        fmt_hms_local(seg.end_ms),
        ((seg.end_ms - seg.start_ms).max(60_000) + 30_000) / 60_000,
        seg.frame_count
    ));

    if let Some((prev_sj, prev_out)) = prev_summary {
        let prev_title = serde_json::from_str::<Value>(&prev_sj)
            .ok()
            .and_then(|v| v["title"].as_str().map(str::to_string))
            .unwrap_or_else(|| prev_out.lines().next().unwrap_or("").to_string());
        if !prev_title.trim().is_empty() {
            user_prompt.push_str(&format!("Previous contiguous entry title: {}\n", prev_title.trim()));
        }
    }

    if !seg.apps.is_empty() {
        user_prompt.push_str("\nApps active in this segment:\n");
        for a in seg.apps.iter().take(6) {
            user_prompt.push_str(&format!(
                "- {} ({} frames, {}s)\n",
                a.display_name,
                a.frames,
                (a.duration_ms / 1000).max(0)
            ));
        }
    }
    if !seg.titles.is_empty() {
        user_prompt.push_str("\nWindow titles / pages:\n");
        for t in seg.titles.iter().take(10) {
            if let Some(d) = t.domain.as_deref().filter(|s| !s.is_empty()) {
                user_prompt.push_str(&format!("- [{}] {}\n", d, t.title));
            } else {
                user_prompt.push_str(&format!("- {}\n", t.title));
            }
        }
    }
    if !sent_frames.is_empty() {
        user_prompt.push_str(&format!(
            "\nAttached {} chronological frames (1-based index):\n",
            sent_frames.len()
        ));
        for (idx, f) in sent_frames.iter().enumerate() {
            let ocr_snippet: String = f
                .ocr_text
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .chars()
                .take(180)
                .collect();
            user_prompt.push_str(&format!(
                "#{} [{}] {} — {}",
                idx + 1,
                fmt_hms_local(f.ts_ms),
                f.app_name,
                f.subwindow_name
            ));
            if !ocr_snippet.is_empty() {
                user_prompt.push_str(&format!(" | OCR: {ocr_snippet}"));
            }
            user_prompt.push('\n');
        }
    }

    let system = build_segment_system_prompt(english, &cfg.moments_prompt_addon);
    let input_chars = (system.chars().count() + user_prompt.chars().count()) as i64;
    let messages = vec![Prepared {
        role: "user".into(),
        text: user_prompt,
        images: encoded_images,
    }];

    emit_batch_update(app, |s| {
        s.active_segment_id = Some(segment_id);
        s.stage = "summarizing".into();
        s.streaming_text.clear();
    });

    let mut raw_stream = String::new();
    let mut last_emit_len: usize = 0;
    let completion = ai::stream_custom(
        app,
        Some(&model_spec),
        &system,
        &messages,
        0.2,
        2400,
        |piece| {
            if let Piece::Text(chunk) = piece {
                raw_stream.push_str(chunk);
                if raw_stream.len() - last_emit_len >= 24 {
                    last_emit_len = raw_stream.len();
                    let preview = extract_stream_preview(&raw_stream);
                    if !preview.is_empty() {
                        emit_batch_update(app, |s| {
                            s.streaming_text = preview;
                        });
                    }
                }
            }
        },
    )
    .await;

    let comp = match completion {
        Ok(c) => c,
        Err(err) => {
            let msg = err.to_string();
            let _ = st.db.with(|c| {
                c.execute(
                    "UPDATE sr_segments SET status = 'failed', error = ?1, updated_at = ?2 WHERE id = ?3",
                    params![msg, now_ms(), segment_id],
                )?;
                Ok(())
            });
            let _ = app.emit(events::SCREEN_RECORD_CHANGED, ());
            return Err(err);
        }
    };

    let (v2_val, output_text, categories) =
        normalize_v2_result(&comp.text, &seg, &sent_frames, lang_code);
    let structured_str = serde_json::to_string(&v2_val).unwrap_or_else(|_| "{}".into());
    let cats_str = serde_json::to_string(&categories).unwrap_or_else(|_| "[]".into());
    let usage = SegmentUsageSummary {
        requests: 1,
        input_chars,
        output_chars: comp.text.chars().count() as i64,
        elapsed_ms: comp.elapsed_ms as i64,
    };
    let usage_str = serde_json::to_string(&usage).unwrap_or_else(|_| "{}".into());

    st.db.with(|c| {
        c.execute(
            "UPDATE sr_segments
             SET status = 'completed',
                 error = NULL,
                 ai_provider = ?1,
                 ai_model = ?2,
                 output_text = ?3,
                 structured_json = ?4,
                 categories_json = ?5,
                 usage_json = ?6,
                 updated_at = ?7
             WHERE id = ?8",
            params![
                comp.provider_name,
                comp.model,
                output_text,
                structured_str,
                cats_str,
                usage_str,
                now_ms(),
                segment_id
            ],
        )?;
        Ok(())
    })?;

    let _ = app.emit(events::SCREEN_RECORD_CHANGED, ());

    // 可选向后语义合并（与 ScreenMemo `merge.ts` 对齐）
    if allow_merge && cfg.merge_enabled && !batch_rt().cancel.load(Ordering::Relaxed) {
        if let Ok(Some(merged_root_id)) = try_merge_with_previous(app, segment_id, false).await {
            return Ok(merged_root_id);
        }
    }

    Ok(segment_id)
}

/// 强制或自动将 `segment_id` 尝试向紧邻的前一段已归纳根段合并。
pub async fn try_merge_with_previous(
    app: &AppHandle,
    segment_id: i64,
    forced: bool,
) -> AppResult<Option<i64>> {
    let st = state(app);
    let cfg = st.settings().screen_record;
    let Some(model_spec) = effective_moments_model_spec(app) else {
        return Err(AppError::msg("未配置可用 AI 模型"));
    };

    let pair = st.db.with(|c| {
        let Some(curr) = read_segment_row_from_db(c, segment_id)? else {
            return Ok(None);
        };
        if curr.status != "completed" {
            return Ok(None);
        }
        let prev_id: Option<i64> = c
            .query_row(
                "SELECT id FROM sr_segments
                 WHERE id <> ?1 AND status = 'completed'
                   AND (merged_into_id IS NULL OR merged_into_id <= 0)
                   AND start_ms < ?2
                 ORDER BY start_ms DESC LIMIT 1",
                params![segment_id, curr.start_ms],
                |r| r.get(0),
            )
            .optional()?;
        let Some(pid) = prev_id else {
            return Ok(None);
        };
        let Some(prev) = read_segment_row_from_db(c, pid)? else {
            return Ok(None);
        };
        Ok(Some((prev, curr)))
    })?;

    let Some((prev, curr)) = pair else {
        return Ok(None);
    };

    // 非强制合并：遵守最大间隔、最大跨度、最大段数硬边界
    let gap_ms = (curr.start_ms - prev.end_ms).max(0);
    let span_ms = (curr.end_ms - prev.start_ms).max(0);
    let prev_v2: Value = prev
        .structured_json
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_else(|| json!({}));
    let curr_v2: Value = curr
        .structured_json
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_else(|| json!({}));

    let prev_orig_count = prev_v2["originals"]
        .as_array()
        .map(|a| a.len().max(1))
        .unwrap_or(1);
    let curr_orig_count = curr_v2["originals"]
        .as_array()
        .map(|a| a.len().max(1))
        .unwrap_or(1);

    if !forced {
        if gap_ms > i64::from(cfg.merge_max_gap_secs) * 1000
            || span_ms > i64::from(cfg.merge_max_span_secs) * 1000
            || (prev_orig_count + curr_orig_count) > (cfg.merge_max_events as usize)
        {
            let _ = st.db.with(|c| {
                c.execute(
                    "UPDATE sr_segments SET merge_attempted = 1 WHERE id = ?1",
                    [segment_id],
                )?;
                Ok(())
            });
            return Ok(None);
        }
    }

    emit_batch_update(app, |s| {
        s.active_segment_id = Some(segment_id);
        s.stage = "merging".into();
        s.streaming_text.clear();
    });

    let prev_title = prev_v2["title"].as_str().unwrap_or("");
    let prev_summary = prev_v2["overall_summary"].as_str().unwrap_or("");
    let curr_title = curr_v2["title"].as_str().unwrap_or("");
    let curr_summary = curr_v2["overall_summary"].as_str().unwrap_or("");

    let mut decision_reason = if forced {
        "用户手动强制合并相邻时段".to_string()
    } else {
        String::new()
    };

    if !forced {
        let judge_sys = r#"Decide if two consecutive desktop activity segments belong to the SAME continuous work/browsing task. Output strict JSON only: {"same_event": true/false, "reason": "one short sentence in Chinese or English matching input"}."#;
        let judge_user = format!(
            "Segment A ({} - {}):\nTitle: {}\nSummary: {}\n\nSegment B ({} - {}, gap {}s):\nTitle: {}\nSummary: {}",
            fmt_hm_local(prev.start_ms),
            fmt_hm_local(prev.end_ms),
            prev_title,
            prev_summary,
            fmt_hm_local(curr.start_ms),
            fmt_hm_local(curr.end_ms),
            gap_ms / 1000,
            curr_title,
            curr_summary
        );
        let judge_msg = vec![Prepared {
            role: "user".into(),
            text: judge_user,
            images: Vec::new(),
        }];
        let judge_res =
            ai::stream_custom(app, Some(&model_spec), judge_sys, &judge_msg, 0.0, 260, |_| {})
                .await?;
        let decision = extract_json_object(&judge_res.text).unwrap_or_else(|| json!({}));
        let same = decision["same_event"].as_bool().unwrap_or(false);
        decision_reason = decision["reason"]
            .as_str()
            .map(str::trim)
            .unwrap_or("")
            .to_string();

        if !same {
            let _ = st.db.with(|c| {
                c.execute(
                    "UPDATE sr_segments SET merge_attempted = 1, merge_decision_reason = ?1 WHERE id = ?2",
                    params![decision_reason, segment_id],
                )?;
                Ok(())
            });
            return Ok(None);
        }
    }

    // 展平两段的 originals[]（始终基于原始事件生成合并总结，绝不对摘要做二次摘要）
    let mut originals: Vec<Value> = Vec::new();
    let push_origs = |seg: &DynamicsSegmentRow, v2: &Value, dst: &mut Vec<Value>| {
        if let Some(arr) = v2["originals"].as_array().filter(|a| !a.is_empty()) {
            dst.extend(arr.iter().cloned());
        } else {
            dst.push(json!({
                "id": seg.id,
                "start_ms": seg.start_ms,
                "end_ms": seg.end_ms,
                "title": v2["title"].as_str().unwrap_or(""),
                "overall_summary": v2["overall_summary"].as_str().unwrap_or(""),
            }));
        }
    };
    push_origs(&prev, &prev_v2, &mut originals);
    push_origs(&curr, &curr_v2, &mut originals);

    let mut orig_digest = String::new();
    for (idx, o) in originals.iter().enumerate() {
        orig_digest.push_str(&format!(
            "{}. [{}–{}] {} — {}\n",
            idx + 1,
            fmt_hm_local(o["start_ms"].as_i64().unwrap_or(prev.start_ms)),
            fmt_hm_local(o["end_ms"].as_i64().unwrap_or(curr.end_ms)),
            o["title"].as_str().unwrap_or(""),
            o["overall_summary"].as_str().unwrap_or(""),
        ));
    }

    let merge_sys = r#"Combine these consecutive parts of the same desktop activity into ONE concise factual summary. Output strict JSON only: {"title": "concise title", "overall_summary": "2-3 crisp sentences covering the full arc"}."#;
    let merge_msg = vec![Prepared {
        role: "user".into(),
        text: orig_digest,
        images: Vec::new(),
    }];
    let merge_comp =
        ai::stream_custom(app, Some(&model_spec), merge_sys, &merge_msg, 0.2, 600, |_| {}).await?;
    let merged_text_obj = extract_json_object(&merge_comp.text).unwrap_or_else(|| json!({}));

    let merged_title = merged_text_obj["title"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(prev_title)
        .to_string();
    let merged_summary = merged_text_obj["overall_summary"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(prev_summary)
        .to_string();

    // 合并步骤、实体、要点、敏感操作、类别、代表帧
    let mut steps = prev_v2["steps"].as_array().cloned().unwrap_or_default();
    steps.extend(curr_v2["steps"].as_array().cloned().unwrap_or_default());

    let mut entities = prev_v2["entities"].as_array().cloned().unwrap_or_default();
    let mut seen_ent: HashSet<String> = entities
        .iter()
        .filter_map(|e| e["name"].as_str().map(|s| s.to_ascii_lowercase()))
        .collect();
    for e in curr_v2["entities"].as_array().cloned().unwrap_or_default() {
        if let Some(n) = e["name"].as_str() {
            if seen_ent.insert(n.to_ascii_lowercase()) {
                entities.push(e);
            }
        }
    }

    let mut notes: Vec<String> = prev_v2["notes"]
        .as_array()
        .map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
        .unwrap_or_default();
    for n in curr_v2["notes"]
        .as_array()
        .map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect::<Vec<_>>())
        .unwrap_or_default()
    {
        if !notes.contains(&n) && notes.len() < 10 {
            notes.push(n);
        }
    }

    let mut key_actions = prev_v2["key_actions"].as_array().cloned().unwrap_or_default();
    key_actions.extend(curr_v2["key_actions"].as_array().cloned().unwrap_or_default());

    let mut categories = prev.categories.clone();
    for c in &curr.categories {
        if !categories.contains(c) && categories.len() < 4 {
            categories.push(c.clone());
        }
    }

    let mut frames = prev_v2["frames"].as_array().cloned().unwrap_or_default();
    frames.extend(curr_v2["frames"].as_array().cloned().unwrap_or_default());
    frames.truncate(6);

    let merged_v2 = json!({
        "v": 2,
        "lang": prev_v2["lang"].as_str().unwrap_or("zh-CN"),
        "title": merged_title,
        "overall_summary": merged_summary,
        "steps": steps,
        "entities": entities,
        "notes": notes,
        "key_actions": key_actions,
        "categories": categories,
        "frames": frames,
        "originals": originals,
    });

    let new_end = prev.end_ms.max(curr.end_ms);
    let output_text = format!("{merged_title}\n\n{merged_summary}");
    let structured_str = serde_json::to_string(&merged_v2).unwrap_or_else(|_| "{}".into());
    let cats_str = serde_json::to_string(&categories).unwrap_or_else(|_| "[]".into());

    st.db.with(|c| {
        let (apps, titles, fc) = compute_window_activity(c, prev.start_ms, new_end)?;
        let apps_json = serde_json::to_string(&apps).unwrap_or_else(|_| "[]".into());
        let titles_json = serde_json::to_string(&titles).unwrap_or_else(|_| "[]".into());

        // 合并样本 ID 列表
        let mut s_ids: Vec<i64> = prev.samples.iter().map(|f| f.id).collect();
        for f in &curr.samples {
            if !s_ids.contains(&f.id) {
                s_ids.push(f.id);
            }
        }
        let samples_json = serde_json::to_string(&s_ids).unwrap_or_else(|_| "[]".into());

        let new_usage = SegmentUsageSummary {
            requests: prev.usage.requests + curr.usage.requests + 1,
            input_chars: prev.usage.input_chars + curr.usage.input_chars,
            output_chars: prev.usage.output_chars + curr.usage.output_chars + merge_comp.text.chars().count() as i64,
            elapsed_ms: prev.usage.elapsed_ms + curr.usage.elapsed_ms + merge_comp.elapsed_ms as i64,
        };
        let usage_str = serde_json::to_string(&new_usage).unwrap_or_else(|_| "{}".into());

        c.execute(
            "UPDATE sr_segments
             SET end_ms = ?1,
                 frame_count = ?2,
                 samples_json = ?3,
                 apps_json = ?4,
                 titles_json = ?5,
                 output_text = ?6,
                 structured_json = ?7,
                 categories_json = ?8,
                 merged_flag = 1,
                 merge_attempted = 1,
                 merge_forced = CASE WHEN ?9 <> 0 THEN 1 ELSE merge_forced END,
                 merge_prev_id = ?10,
                 merge_decision_reason = ?11,
                 usage_json = ?12,
                 updated_at = ?13
             WHERE id = ?14",
            params![
                new_end,
                fc,
                samples_json,
                apps_json,
                titles_json,
                output_text,
                structured_str,
                cats_str,
                if forced { 1 } else { 0 },
                curr.id,
                decision_reason,
                usage_str,
                now_ms(),
                prev.id
            ],
        )?;
        c.execute(
            "UPDATE sr_segments SET merged_into_id = ?1, updated_at = ?2 WHERE id = ?3",
            params![prev.id, now_ms(), curr.id],
        )?;
        Ok(())
    })?;

    let _ = app.emit(events::SCREEN_RECORD_CHANGED, ());
    Ok(Some(prev.id))
}

// ───────────────────────── 批量补全 / 重建调度器 ─────────────────────────

pub fn start_batch_run(
    app: AppHandle,
    day_key: Option<String>,
    segment_ids: Option<Vec<i64>>,
    rebuild: bool,
) -> AppResult<DynamicsBatchStatus> {
    let rt = batch_rt();
    if rt
        .running
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Ok(current_batch_status());
    }
    rt.cancel.store(false, Ordering::SeqCst);

    let dk = day_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);

    // 校验模型可用
    if effective_moments_model_spec(&app).is_none() {
        rt.running.store(false, Ordering::SeqCst);
        return Err(AppError::msg("未配置可用 AI 模型，请先前往「AI 设置」添加模型服务"));
    }

    // 准备待归纳队列（时间升序，这样向后语义合并可以自然衔接！）
    let queue: Vec<i64> = state(&app).db.with(|c| {
        if let Some(ids) = segment_ids.as_ref().filter(|v| !v.is_empty()) {
            return Ok(ids.clone());
        }
        let cfg = state(&app).settings().screen_record;
        let (dur_ms, iv_ms) = segment_params(&cfg);
        let (day_start, day_end) = repo::local_day_bounds(&dk)?;
        if rebuild {
            c.execute(
                "DELETE FROM sr_segments WHERE start_ms >= ?1 AND start_ms < ?2",
                params![day_start, day_end],
            )?;
        }
        let _ = plan_day_segments_in(c, &dk, now_ms(), dur_ms, iv_ms);
        let mut stmt = c.prepare(
            "SELECT id FROM sr_segments
             WHERE start_ms >= ?1 AND start_ms < ?2
               AND (merged_into_id IS NULL OR merged_into_id <= 0)
               AND status <> 'completed'
             ORDER BY start_ms ASC",
        )?;
        let rows = stmt.query_map(params![day_start, day_end], |r| r.get::<_, i64>(0))?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    })?;

    let mode = if segment_ids.as_ref().is_some_and(|v| !v.is_empty()) {
        "single"
    } else if rebuild {
        "rebuild"
    } else {
        "backfill"
    };

    if queue.is_empty() {
        rt.running.store(false, Ordering::SeqCst);
        emit_batch_update(&app, |s| {
            *s = DynamicsBatchStatus::default();
        });
        return Ok(current_batch_status());
    }

    let total = queue.len();
    let allow_merge = segment_ids.is_none();
    emit_batch_update(&app, |s| {
        *s = DynamicsBatchStatus {
            running: true,
            mode: mode.into(),
            day_key: Some(dk.clone()),
            active_segment_id: queue.first().copied(),
            stage: "summarizing".into(),
            done: 0,
            total,
            failed: 0,
            streaming_text: String::new(),
        };
    });

    let initial = current_batch_status();
    let app_clone = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut done: usize = 0;
        let mut failed: usize = 0;
        for seg_id in queue {
            if batch_rt().cancel.load(Ordering::Relaxed) {
                break;
            }
            match summarize_segment_once(&app_clone, seg_id, allow_merge).await {
                Ok(_) => done += 1,
                Err(err) => {
                    tracing::warn!(segment_id = seg_id, "动态 AI 归纳失败：{err}");
                    failed += 1;
                }
            }
            emit_batch_update(&app_clone, |s| {
                s.done = done;
                s.failed = failed;
                s.streaming_text.clear();
            });
        }
        batch_rt().running.store(false, Ordering::SeqCst);
        emit_batch_update(&app_clone, |s| {
            s.running = false;
            s.active_segment_id = None;
            s.stage.clear();
            s.streaming_text.clear();
        });
        let _ = app_clone.emit(events::SCREEN_RECORD_CHANGED, ());
    });

    Ok(initial)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_json_from_markdown_fence_and_prose() {
        let fenced = "```json\n{\"title\": \"修复窗口边框\", \"overall_summary\": \"调整了样式\"}\n```";
        let v = extract_json_object(fenced).expect("fenced json");
        assert_eq!(v["title"].as_str(), Some("修复窗口边框"));

        let prose = "好的，结果如下：\n{\"title\": \"测试\", \"steps\": [{\"label\": \"A\"}]}\n完毕";
        let v2 = extract_json_object(prose).expect("prose json");
        assert_eq!(v2["title"].as_str(), Some("测试"));
    }

    #[test]
    fn extracts_live_stream_preview() {
        let partial = r#"{"title": "移植 ScreenMemo 动态页", "overall_summary": "正在编写 Rust 分段"#;
        let p = extract_stream_preview(partial);
        assert!(p.contains("移植 ScreenMemo 动态页"));
        assert!(p.contains("正在编写 Rust 分段"));
    }

    #[test]
    fn migration_012_and_greedy_planner_work_idempotently() {
        let db = crate::storage::Db::open_in_memory().expect("open in-memory db");
        let day_key = "2026-12-11";
        let (day_start, _) = repo::local_day_bounds(day_key).expect("bounds");
        let t0 = day_start + 9 * 3_600_000;
        db.with(|c| {
            let app = repo::upsert_app(
                c,
                &repo::UpsertAppParams {
                    exe_key: "code.exe",
                    display_name: "VS Code",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: Some("#007acc"),
                    default_stage: "flow",
                },
            )?;
            let tid = repo::upsert_title(
                c,
                &repo::TitleDictParams {
                    app_id: app.id,
                    raw_title: "dynamics.rs - DATO-OCR",
                    subwindow_name: "dynamics.rs - DATO-OCR",
                    domain: None,
                    file_path: None,
                    git_repo: Some("DATO-OCR"),
                },
            )?;
            for i in 0..4_i64 {
                c.execute(
                    "INSERT INTO sr_frames (ts_ms, app_id, title_id, rel_path, width, height, bytes, dhash_hex, ocr_text, kpm)
                     VALUES (?1, ?2, ?3, ?4, 1920, 1080, 102400, '00', 'fn plan_day_segments', 60)",
                    params![t0 + i * 30_000, app.id, tid, format!("screen_record/2026-12-11/f{i}.jpg")],
                )?;
            }
            let now = t0 + 10 * 60_000;
            let first = plan_day_segments_in(c, day_key, now, 300_000, 20_000)?;
            let second = plan_day_segments_in(c, day_key, now, 300_000, 20_000)?;
            assert_eq!(first, 1);
            assert_eq!(second, 0);
            Ok(())
        })
        .expect("plan segments");
    }
}
