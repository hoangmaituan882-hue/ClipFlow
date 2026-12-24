//! 后台云端 OCR 结果事务回写与用户手动单帧重识。

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use tauri::{AppHandle, Emitter};

use crate::error::{AppError, AppResult};
use crate::events;
use crate::ocr;
use crate::screen_record::{ai_health, storage_stats};
use crate::state::state;
use crate::storage::now_ms;
use crate::storage::screen_record as repo;

use super::*;

/// 在 SQLite 连接互斥锁内部复核停止信号后再回写后台云端 OCR 结果，杜绝等锁期间已停机却仍写库（Item 8 / P3-04）。
pub(crate) fn commit_background_ocr_result_if_running(
    db: &crate::storage::Db,
    stop: &AtomicBool,
    frame_id: i64,
    text: &str,
    canonical: &str,
    conf: Option<f64>,
    upgraded_ts: i64,
) -> AppResult<bool> {
    db.with(|c| {
        if stop.load(Ordering::SeqCst) {
            return Ok(false);
        }
        repo::update_frame_ocr(
            c,
            frame_id,
            text,
            canonical,
            conf,
            false,
            Some(upgraded_ts),
        )?;
        Ok(true)
    })
}

pub(super) async fn process_background_upgrade(
    app: &AppHandle,
    frame_id: i64,
    primary: &str,
    cancel: &AtomicBool,
) -> BackgroundOcrOutcome {
    let read_gate = || {
        let s = state(app).settings();
        evaluate_live_ocr_gate_in_memory(&s, cancel.load(Ordering::SeqCst), primary)
    };

    let g0 = read_gate();
    if g0.offline {
        return BackgroundOcrOutcome::PausedRequeue;
    }
    if !g0.allowed || g0.primary != primary {
        return BackgroundOcrOutcome::Skipped;
    }

    let st = state(app);
    let cfg = st.settings().screen_record;
    let frame_opt = match st.db.with(|c| {
        let Some(frame) = repo::get_frame_by_id(c, frame_id)? else {
            return Ok(None);
        };
        let privacy: String = c
            .query_row(
                "SELECT privacy_mode FROM sr_apps WHERE id = ?1",
                [frame.app_id],
                |r| r.get(0),
            )
            .unwrap_or_else(|_| "ignore".into());
        if !frame_eligible_for_cloud_upload(&privacy, frame.redactions_json.as_deref()) {
            return Ok(None);
        }
        Ok(Some(frame))
    }) {
        Ok(v) => v,
        Err(err) => {
            tracing::warn!(frame_id, "后台 OCR 读取截帧元信息失败（不扣额度）：{err}");
            return BackgroundOcrOutcome::Skipped;
        }
    };
    let Some(frame) = frame_opt else {
        return BackgroundOcrOutcome::Skipped;
    };

    // 已由大模型升级过则跳过
    if frame.ocr_upgraded_at.is_some()
        && matches!(
            tier_for_engine_id(&frame.ocr_engine),
            OcrEngineTier::SiliconFlowSpecial
                | OcrEngineTier::SiliconFlowVlm
                | OcrEngineTier::CustomVlm
        )
    {
        return BackgroundOcrOutcome::Skipped;
    }

    let abs_path = storage_stats::resolve_frame_abs_path(&st.paths, &cfg, &frame.rel_path);
    if !abs_path.exists() {
        return BackgroundOcrOutcome::Skipped;
    }

    // 读取磁盘上已完成局部涂黑的图片（本地读图失败不扣云端额度、不触发共享熔断）
    let img = match tauri::async_runtime::spawn_blocking(move || {
        image::open(&abs_path)
            .map(|i| i.to_rgba8())
            .map_err(|e| AppError::msg(format!("读取截图失败：{e}")))
    })
    .await
    {
        Ok(Ok(i)) => i,
        Ok(Err(err)) => {
            tracing::warn!(frame_id, "后台 OCR 本地读图失败（不扣额度）：{err}");
            return BackgroundOcrOutcome::Skipped;
        }
        Err(err) => {
            tracing::warn!(frame_id, "后台 OCR 读图任务异常（不扣额度）：{err}");
            return BackgroundOcrOutcome::Skipped;
        }
    };

    // 读图期间若用户切换为离线，放回队列稍后重试（B1）
    if state(app).settings.read().general.offline_mode {
        return BackgroundOcrOutcome::PausedRequeue;
    }

    // 在预算预扣与最终门禁之前完成密钥/模型精确校验、客户端构造与图片编码准备（本地准备错误绝不扣额度或触发熔断，B1 / B2）
    let prepared_target = match prepare_cloud_or_vlm_ocr_target(app, primary, None, &img) {
        Ok(t) => t,
        Err(err) => {
            if state(app).settings.read().general.offline_mode {
                return BackgroundOcrOutcome::PausedRequeue;
            }
            tracing::warn!(frame_id, "后台 OCR 本地配置准备未通过（不扣额度）：{err}");
            return BackgroundOcrOutcome::Skipped;
        }
    };

    // 每次真实 HTTP 尝试前（含 Anthropic 400/422 参数降级重试）执行单锁隐私+按次预留 → 锁后最终实时门禁复核（B1）
    let today = repo::today_day_key();
    let daily_cap = cfg.ocr_cloud_daily_cap;
    let dispatch_res = execute_prepared_background_ocr_gated(
        &st.db,
        frame_id,
        primary,
        prepared_target,
        Some((&today, daily_cap)),
        read_gate,
    )
    .await;

    let (canonical, text, conf) = match dispatch_res {
        Ok(BackgroundOcrDispatch::Dispatched(v)) => v,
        Ok(BackgroundOcrDispatch::PausedRequeue) => return BackgroundOcrOutcome::PausedRequeue,
        Ok(BackgroundOcrDispatch::Skipped) => return BackgroundOcrOutcome::Skipped,
        Err(err) => {
            // 远程发包期间若恰巧已切离线且报错为离线拦截，则不计入熔断（B1）
            if state(app).settings.read().general.offline_mode {
                return BackgroundOcrOutcome::PausedRequeue;
            }
            return BackgroundOcrOutcome::RemoteError(err.to_string());
        }
    };
    ai_health::record_cloud_ocr_success(primary);

    // 若云端返回空但本地原来有文字，避免覆盖丢失；退出阶段绝不再写库（P3-04 / R6）
    if cancel.load(Ordering::SeqCst)
        || (text.trim().is_empty() && !frame.ocr_text.trim().is_empty())
    {
        return BackgroundOcrOutcome::Skipped;
    }

    let upgraded_ts = now_ms();
    match commit_background_ocr_result_if_running(
        &st.db,
        cancel,
        frame_id,
        &text,
        &canonical,
        conf,
        upgraded_ts,
    ) {
        Ok(true) => {
            let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("frames"));
            BackgroundOcrOutcome::Upgraded(canonical)
        }
        Ok(false) => BackgroundOcrOutcome::Skipped,
        Err(err) => {
            tracing::warn!(frame_id, "回写后台 OCR 结果失败：{err}");
            BackgroundOcrOutcome::Skipped
        }
    }
}

/// 单帧按需高精度重识别（供 `FrameLightbox` 一键「重新识别」或切换模型重跑），支持自动按降级链回退。
pub async fn reocr_frame(
    app: &AppHandle,
    frame_id: i64,
    engine_override: Option<String>,
    model_override: Option<String>,
) -> AppResult<ReocrFrameResult> {
    let st = state(app);
    let cfg = st.settings().screen_record;
    let cloud_allowed = is_cloud_ocr_allowed(app);
    let (frame, app_privacy) = st.db.with(|c| {
        let Some(frame) = repo::get_frame_by_id(c, frame_id)? else {
            return Ok(None);
        };
        let privacy: String = c
            .query_row(
                "SELECT privacy_mode FROM sr_apps WHERE id = ?1",
                [frame.app_id],
                |r| r.get(0),
            )
            .unwrap_or_else(|_| "ignore".into());
        Ok(Some((frame, privacy)))
    })?
    .ok_or_else(|| AppError::msg("找不到对应的截图记录"))?;

    let explicit_override = engine_override
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase());
    if let Some(ref explicit) = explicit_override {
        if is_cloud_or_vlm_engine(explicit) {
            if !cloud_allowed {
                return Err(AppError::msg(
                    "当前处于「仅本地离线识别」或全局离线模式，已禁止将截图发送至云端 OCR",
                ));
            }
            if app_privacy != "capture" {
                return Err(AppError::msg(
                    "该应用已设为隐私排除/仅计时模式，禁止将历史截图发送至云端 OCR",
                ));
            }
            if !frame_eligible_for_cloud_upload(&app_privacy, frame.redactions_json.as_deref())
                || frame.ocr_status == "pending"
                || frame.ocr_status == "failed"
            {
                return Err(AppError::msg(
                    "该历史截图未经过本地敏感信息脱敏检查（或所属应用已排除），已禁止上传云端 OCR（可使用本地引擎重识别）",
                ));
            }
        }
    }

    // 若该帧处于延迟 OCR `pending` / `failed` 状态，且本次目标包含本地引擎，则走统一本地单并发调度器
    // 完整执行本地 OCR + 敏感像素涂黑 + 原子替换落盘，完成后直接返回最新帧（方案 Y）。
    let want_cloud_only = explicit_override
        .as_deref()
        .is_some_and(is_cloud_or_vlm_engine)
        && !cfg.ocr_auto_fallback;
    if (frame.ocr_status == "pending" || frame.ocr_status == "failed") && !want_cloud_only {
        let local_override = explicit_override
            .as_deref()
            .filter(|e| matches!(*e, "paddle" | "rapid" | "system"))
            .map(str::to_string);
        let app_c = app.clone();
        let started = Instant::now();
        let updated = tauri::async_runtime::spawn_blocking(move || {
            run_manual_local_ocr_redaction(&app_c, frame_id, local_override.as_deref())
        })
        .await
        .map_err(|e| AppError::msg(e.to_string()))??;
        let elapsed_ms = started.elapsed().as_millis() as u64;
        return Ok(ReocrFrameResult {
            engine_label: friendly_engine_label(&updated.ocr_engine),
            engine_used: updated.ocr_engine.clone(),
            confidence: updated.ocr_confidence,
            degraded: updated.ocr_degraded,
            elapsed_ms,
            fallback_reason: None,
            frame: updated,
        });
    }

    let abs_path = storage_stats::resolve_frame_abs_path(&st.paths, &cfg, &frame.rel_path);
    if !abs_path.exists() {
        return Err(AppError::msg("截图原文件已不存在"));
    }

    let img = tauri::async_runtime::spawn_blocking(move || {
        image::open(&abs_path)
            .map(|i| i.to_rgba8())
            .map_err(|e| AppError::msg(format!("读取截图失败：{e}")))
    })
    .await
    .map_err(|e| AppError::msg(e.to_string()))??;

    let started = Instant::now();
    let raw_candidates: Vec<String> = match explicit_override {
        Some(explicit) => {
            let mut list = vec![explicit];
            if cfg.ocr_auto_fallback {
                for fb in effective_chain(app) {
                    if !list.contains(&fb) {
                        list.push(fb);
                    }
                }
            }
            list
        }
        None => effective_chain(app),
    };
    let allow_remote_for_frame = cloud_allowed
        && (frame.ocr_status == "done" || frame.ocr_status == "legacy")
        && frame_eligible_for_cloud_upload(&app_privacy, frame.redactions_json.as_deref());
    let mut candidates: Vec<String> = raw_candidates
        .into_iter()
        .filter(|e| allow_remote_for_frame || !is_cloud_or_vlm_engine(e))
        .collect();
    if candidates.is_empty() {
        candidates = local_chain(app);
    }

    let mut first_error: Option<String> = None;
    for (idx, engine_id) in candidates.iter().enumerate() {
        let attempt: AppResult<(String, String, Option<f64>)> = if is_cloud_or_vlm_engine(engine_id) {
            // 实际发送前实时复核云授权、隐私模式与脱敏证明，杜绝异步读盘/降级期间撤回授权的在途竞态（B4 / I3）
            if !is_cloud_ocr_allowed(app) {
                Err(AppError::msg("云端 OCR 授权已关闭或处于离线模式"))
            } else {
                let frame_ok = st
                    .db
                    .with(|c| {
                        let row: Option<(String, Option<String>, String)> = c
                            .query_row(
                                "SELECT a.privacy_mode, f.redactions_json, COALESCE(f.ocr_status, 'legacy')
                                 FROM sr_frames f
                                 JOIN sr_apps a ON a.id = f.app_id
                                 WHERE f.id = ?1",
                                [frame_id],
                                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                            )
                            .ok();
                        Ok(row.is_some_and(|(priv_mode, red, status)| {
                            (status == "done" || status == "legacy")
                                && frame_eligible_for_cloud_upload(&priv_mode, red.as_deref())
                        }))
                    })
                    .unwrap_or(false);
                if !frame_ok {
                    Err(AppError::msg("该帧当前不满足云端 OCR 隐私或脱敏前置条件"))
                } else {
                    let ov = (idx == 0).then_some(model_override.as_deref()).flatten();
                    let res = run_cloud_or_vlm_ocr(app, engine_id, ov, &img).await;
                    match &res {
                        Ok(_) => ai_health::record_cloud_ocr_success(engine_id),
                        Err(e) => ai_health::record_cloud_ocr_failure(engine_id, &e.to_string()),
                    }
                    res
                }
            }
        } else {
            let app_c = app.clone();
            let eid = engine_id.clone();
            let img_c = img.clone();
            tauri::async_runtime::spawn_blocking(move || {
                // RAII LIFO 守卫：无论成功还是 `?` 提前报错，退出作用域后自动按序释放串行锁、递减 waiter 并在延迟模式下释放空闲引擎
                let _release = DeferredEngineReleaseGuard::new(app_c.clone());
                let _waiter = ManualOcrWaiterGuard::enter();
                let _serial = local_ocr_rt().serial_worker.lock();
                let res = ocr::recognize_single_local(&app_c, &img_c, &eid)?;
                let raw = if !res.raw_text.trim().is_empty() {
                    res.raw_text.as_str()
                } else {
                    res.plain_text.as_str()
                };
                let text = filter_sensitive_text(raw);
                let conf = compute_ocr_confidence(tier_for_engine_id(&eid), avg_block_score(&res), &text);
                Ok((eid, text, conf))
            })
            .await
            .map_err(|e| AppError::msg(e.to_string()))?
        };

        match attempt {
            Ok((canonical, text, conf)) => {
                let degraded = idx > 0;
                let elapsed_ms = started.elapsed().as_millis() as u64;
                let upgraded_at = (!degraded && is_cloud_or_vlm_engine(engine_id)).then(now_ms);
                let updated = st
                    .db
                    .with(|c| {
                        repo::update_frame_ocr(
                            c,
                            frame_id,
                            &text,
                            &canonical,
                            conf,
                            degraded,
                            upgraded_at,
                        )
                    })?
                    .ok_or_else(|| AppError::msg("更新截图 OCR 结果失败"))?;
                let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("frames"));
                return Ok(ReocrFrameResult {
                    frame: updated,
                    engine_label: friendly_engine_label(&canonical),
                    engine_used: canonical,
                    confidence: conf,
                    degraded,
                    elapsed_ms,
                    fallback_reason: if degraded { first_error } else { None },
                });
            }
            Err(err) => {
                if first_error.is_none() {
                    first_error = Some(err.to_string());
                }
            }
        }
    }

    Err(AppError::msg(
        first_error.unwrap_or_else(|| "所有 OCR 引擎均识别失败".into()),
    ))
}
