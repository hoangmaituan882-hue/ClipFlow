//! 批处理状态更新、模型选择与抓帧脱敏安全门禁校验。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;

use parking_lot::Mutex;
use rusqlite::{params, Connection, OptionalExtension};
use tauri::{AppHandle, Emitter};

use crate::ai;
use crate::error::AppResult;
use crate::events;
use crate::settings::ScreenRecordSettings;
use crate::state::state;
use crate::storage::screen_record::{self as repo, SrFrameItem};

use super::*;

/// 自动归纳候选队列查询：严格仅选 `pending` 或未超重试上限且已过退避期的 `failed`，自动忽略 `skipped` 隐私/空段（B5 / P1-10）。
pub(super) fn select_auto_batch_queue(
    conn: &Connection,
    day_key: &str,
    now: i64,
) -> AppResult<Vec<i64>> {
    let (day_start, day_end) = repo::local_day_bounds(day_key)?;
    let mut stmt = conn.prepare(
        "SELECT id FROM sr_segments
         WHERE start_ms >= ?1 AND start_ms < ?2
           AND (merged_into_id IS NULL OR merged_into_id <= 0)
           AND (
             status = 'pending'
             OR (
               status = 'failed'
               AND COALESCE(retry_count, 0) < ?3
               AND COALESCE(next_retry_at, 0) <= ?4
             )
           )
         ORDER BY start_ms ASC",
    )?;
    let rows = stmt.query_map(
        params![day_start, day_end, MAX_AUTO_SEGMENT_RETRIES, now],
        |r| r.get::<_, i64>(0),
    )?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

/// 严格过滤实际成功加载并编码的图片与对应帧，确保 prompt 序号 `#1..#k` 与证据帧数组 1:1 对齐（P1-11）。
pub(super) fn filter_attached_frames_with_images<T>(
    frames: Vec<SrFrameItem>,
    encoded: Vec<Option<T>>,
) -> (Vec<SrFrameItem>, Vec<T>) {
    let mut attached = Vec::with_capacity(frames.len());
    let mut images = Vec::with_capacity(frames.len());
    for (frame, img_opt) in frames.into_iter().zip(encoded.into_iter()) {
        if let Some(img) = img_opt {
            attached.push(frame);
            images.push(img);
        }
    }
    (attached, images)
}

/// 从有序候选列表中按精确校验挑选首个可用模型，绝不因前一个失效配置静默回退默认模型而跳过后续视觉候选（P1-11）。
pub(super) fn pick_first_valid_model_spec(
    providers: &[crate::settings::AiProvider],
    candidates: &[&str],
) -> Option<String> {
    for c in candidates {
        let trimmed = c.trim();
        if !trimmed.is_empty() && ai::resolve_exact_in_providers(providers, trimmed).is_some() {
            return Some(trimmed.to_string());
        }
    }
    None
}

pub(super) struct BatchRuntime {
    pub(super) running: AtomicBool,
    pub(super) cancel: AtomicBool,
    pub(super) status: Mutex<DynamicsBatchStatus>,
}

static BATCH_RT: OnceLock<BatchRuntime> = OnceLock::new();

pub(super) fn batch_rt() -> &'static BatchRuntime {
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

pub(super) fn emit_batch_update(app: &AppHandle, mutate: impl FnOnce(&mut DynamicsBatchStatus)) {
    let snap = {
        let mut s = batch_rt().status.lock();
        mutate(&mut s);
        s.clone()
    };
    let _ = app.emit(events::SCREEN_RECORD_DYNAMICS_PROGRESS, &snap);
}

/// 解析「动态归纳」优先使用的模型 spec（`服务商id/模型名`）。
/// 按 B1 / D2 / P1-11：必须用户显式授权 `allow_ai_moments` 且全局未离线；
/// 每个候选均执行严格精确校验，失效配置不会静默回退默认模型而跳过视觉候选。
pub fn effective_moments_model_spec(app: &AppHandle) -> Option<String> {
    let st = state(app).settings();
    if st.general.offline_mode || !st.screen_record.allow_ai_moments {
        return None;
    }
    let candidates = [
        st.screen_record.moments_model.trim(),
        st.ai.vision_model.trim(),
        st.screen_record.chat_model.trim(),
        st.ai.default_model.trim(),
    ];
    if let Some(spec) = pick_first_valid_model_spec(&st.ai.providers, &candidates) {
        return Some(spec);
    }
    ai::resolve_model_info(app, None).map(|(pid, _, model)| format!("{pid}/{model}"))
}

/// 校验一个历史动态时段（`apps_json` + `[start_ms, end_ms)` 内的帧/会话）是否全部来自当前仍允许采集（`privacy_mode = 'capture'`）的应用（B2）。
/// 若 `apps_json` 损坏不可解析、无任何可证实的允许采集来源、或其中任一来源应用已被改为 `ignore`/`track_only`，则保守拒绝流入新的 AI 上下文（Suggestion 1）。
pub fn segment_is_capture_clean(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
    apps_json: &str,
) -> bool {
    let Ok(apps) = serde_json::from_str::<Vec<SegmentAppShare>>(apps_json) else {
        return false;
    };
    for a in &apps {
        let mode: Option<String> = if let Some(aid) = a.app_id {
            conn.query_row(
                "SELECT privacy_mode FROM sr_apps WHERE id = ?1",
                [aid],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten()
        } else if !a.exe_key.is_empty() {
            conn.query_row(
                "SELECT privacy_mode FROM sr_apps WHERE exe_key = ?1",
                [&a.exe_key],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten()
        } else {
            None
        };
        if mode.as_deref() != Some("capture") {
            return false;
        }
    }
    // 检查该时段内是否存在任何属于非 capture 应用的会话或截帧
    let has_excluded_session: bool = conn
        .query_row(
            "SELECT EXISTS(
               SELECT 1 FROM sr_sessions s
               JOIN sr_apps a ON a.id = s.app_id
               WHERE s.start_ms < ?2 AND s.end_ms > ?1
                 AND s.stage <> 'away'
                 AND a.privacy_mode <> 'capture'
             )",
            params![start_ms, end_ms],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(1)
        != 0;
    if has_excluded_session {
        return false;
    }
    let has_excluded_frame: bool = conn
        .query_row(
            "SELECT EXISTS(
               SELECT 1 FROM sr_frames f
               JOIN sr_apps a ON a.id = f.app_id
               WHERE f.ts_ms >= ?1 AND f.ts_ms < ?2
                 AND a.privacy_mode <> 'capture'
             )",
            params![start_ms, end_ms],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(1)
        != 0;
    if has_excluded_frame {
        return false;
    }
    // 若 apps_json 为空，必须至少存在一条当前可证实属于 capture 应用或无应用手动会话的记录，防止来源被清空的孤立历史摘要绕过检查
    if apps.is_empty() {
        let has_allowed_source: bool = conn
            .query_row(
                "SELECT EXISTS(
                   SELECT 1 FROM sr_sessions s
                   LEFT JOIN sr_apps a ON a.id = s.app_id
                   WHERE s.start_ms < ?2 AND s.end_ms > ?1
                     AND s.stage <> 'away'
                     AND (s.app_id IS NULL OR COALESCE(a.privacy_mode, 'ignore') = 'capture')
                 ) OR EXISTS(
                   SELECT 1 FROM sr_frames f
                   JOIN sr_apps a ON a.id = f.app_id
                   WHERE f.ts_ms >= ?1 AND f.ts_ms < ?2
                     AND a.privacy_mode = 'capture'
                 )",
                params![start_ms, end_ms],
                |r| r.get::<_, i64>(0),
            )
            .unwrap_or(0)
            != 0;
        if !has_allowed_source {
            return false;
        }
    }
    true
}

/// 每次实际发起动态 AI 请求（首轮归纳 / JSON 纠偏重试 / 合并判定 / 二阶段合并）前统一复核授权、离线态、时段来源与外发帧资格（B3 / B4 / B5）。
pub(super) fn verify_moments_dispatch_in(
    app: &AppHandle,
    table: SegmentTable<'_>,
    segment_ids: &[i64],
    frame_ids: &[i64],
) -> Result<String, DispatchBlockReason> {
    let settings_all = state(app).settings();
    if settings_all.general.offline_mode || !settings_all.screen_record.allow_ai_moments {
        return Err(DispatchBlockReason::OfflineOrRevoked(
            "动态 AI 归纳授权已关闭或已切换至离线模式，已取消发送".into(),
        ));
    }
    let Some(spec) = effective_moments_model_spec(app) else {
        return Err(DispatchBlockReason::ModelUnavailable(
            "动态 AI 模型当前不可用，已取消发送".into(),
        ));
    };
    let tbl = table.table_name();
    let db_check: Result<(), DispatchBlockReason> = state(app)
        .db
        .with(|c| {
            for &sid in segment_ids {
                let row: Option<(i64, i64, String)> = c
                    .query_row(
                        &format!("SELECT start_ms, end_ms, apps_json FROM {tbl} WHERE id = ?1"),
                        [sid],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                    )
                    .optional()?;
                let Some((s_ms, e_ms, apps_json)) = row else {
                    return Ok(Err(DispatchBlockReason::TargetMissing(
                        "目标动态时段已不存在，已取消发送".into(),
                    )));
                };
                if !segment_is_capture_clean(c, s_ms, e_ms, &apps_json) {
                    return Ok(Err(DispatchBlockReason::PrivacyExcluded(
                        "该时段包含已隐私排除的应用，已取消向 AI 发送".into(),
                    )));
                }
            }
            for &fid in frame_ids {
                let row: Option<(String, Option<String>, String)> = c
                    .query_row(
                        "SELECT a.privacy_mode, f.redactions_json, COALESCE(f.ocr_status, 'legacy')
                         FROM sr_frames f
                         JOIN sr_apps a ON a.id = f.app_id
                         WHERE f.id = ?1",
                        [fid],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                    )
                    .optional()?;
                let ok = row.is_some_and(|(pm, red, status)| {
                    (status == "done" || status == "legacy")
                        && crate::screen_record::ocr_pipeline::frame_eligible_for_cloud_upload(
                            &pm,
                            red.as_deref(),
                        )
                });
                if !ok {
                    return Ok(Err(DispatchBlockReason::PrivacyExcluded(
                        "待发送截帧已不再满足隐私或脱敏前置条件，已取消向 AI 发送".into(),
                    )));
                }
            }
            Ok(Ok(()))
        })
        .unwrap_or_else(|e| Err(DispatchBlockReason::ModelUnavailable(format!("读取动态校验状态失败：{e}"))));
    db_check?;
    // DB 锁释放后再次复核动态 AI 授权与离线态，消除等锁期间撤权窗口
    let after_db = state(app).settings();
    if after_db.general.offline_mode || !after_db.screen_record.allow_ai_moments {
        return Err(DispatchBlockReason::OfflineOrRevoked(
            "动态 AI 归纳授权已关闭或已切换至离线模式，已取消发送".into(),
        ));
    }
    let Some(live_spec) = effective_moments_model_spec(app) else {
        return Err(DispatchBlockReason::ModelUnavailable(
            "动态 AI 模型当前不可用，已取消发送".into(),
        ));
    };
    if live_spec != spec {
        return Err(DispatchBlockReason::OfflineOrRevoked(
            "动态 AI 模型配置已变更，已取消本次发送".into(),
        ));
    }
    Ok(live_spec)
}

/// 解析「AI 助手对话」优先使用的模型 spec（全局离线时返回 `None`，调用方还需显式校验 `allow_ai_assistant` / `allow_ai_life`）。
pub fn effective_chat_model_spec(app: &AppHandle) -> Option<String> {
    let st = state(app).settings();
    if st.general.offline_mode {
        return None;
    }
    let candidates = [
        st.screen_record.chat_model.trim(),
        st.ai.default_model.trim(),
    ];
    if let Some(spec) = pick_first_valid_model_spec(&st.ai.providers, &candidates) {
        return Some(spec);
    }
    ai::resolve_model_info(app, None).map(|(pid, _, model)| format!("{pid}/{model}"))
}

pub(super) fn model_label_for_spec(app: &AppHandle, spec: Option<&str>) -> Option<String> {
    let (_, pname, m) = ai::resolve_model_info(app, spec)?;
    Some(format!("{pname} · {m}"))
}

pub(super) fn segment_params(cfg: &ScreenRecordSettings) -> (i64, i64) {
    let dur_s = i64::from(cfg.segment_duration_secs.clamp(60, 3600));
    let iv_s = i64::from(cfg.segment_sample_interval_secs.clamp(5, 120));
    (dur_s * 1000, iv_s * 1000)
}

