//! 后台云端 OCR 消费循环与单次 HTTP 尝试门禁预订。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use tauri::AppHandle;

use crate::ai::{self, CustomStreamOptions, Prepared};
use crate::error::{AppError, AppResult};
use crate::ocr::siliconflow;
use crate::screen_record::ai_health;
use crate::state::state;
use crate::storage::screen_record as repo;

use super::*;

pub(super) fn pop_next_job(q: &mut UpgradeQueueState) -> Option<UpgradeJob> {
    if q.jobs.is_empty() {
        return None;
    }
    // 按优先级挑选：高优（低可信度/收藏）优先，同优先级优先最新帧（LIFO 更有当下回溯价值）
    let mut best_idx = 0usize;
    let mut best_prio = 0u8;
    for (idx, job) in q.jobs.iter().enumerate() {
        if job.priority > best_prio || (job.priority == best_prio && idx > best_idx) {
            best_prio = job.priority;
            best_idx = idx;
        }
    }
    q.jobs.remove(best_idx)
}

pub(super) async fn upgrade_loop(app: AppHandle, cancel: Arc<AtomicBool>) {
    let rt = upgrade_rt();
    let mut next_wait = Duration::from_secs(60);
    while !cancel.load(Ordering::SeqCst) {
        tokio::select! {
            _ = tokio::time::sleep(next_wait) => {}
            _ = rt.wake.notified() => {}
        }
        if cancel.load(Ordering::SeqCst) {
            break;
        }
        // 空队列时完全休眠（最长 60s 安全兜底，新任务入队或配置变更会经 `wake.notify_one()` 立即唤醒），
        // 避免空闲时每 2 秒克隆 Settings 与查询 SQLite。
        if rt.state.lock().jobs.is_empty() {
            next_wait = Duration::from_secs(60);
            continue;
        }

        let (allow_cloud_ocr, upgrade_mode, min_interval_secs, daily_cap, offline) =
            state(&app).with_settings(|s| {
                (
                    s.screen_record.allow_cloud_ocr,
                    s.screen_record.ocr_upgrade_mode.clone(),
                    s.screen_record.ocr_cloud_min_interval_secs,
                    s.screen_record.ocr_cloud_daily_cap,
                    s.general.offline_mode,
                )
            });
        let primary = resolved_primary_engine(&app);
        match decide_upgrade_worker_action(allow_cloud_ocr, &upgrade_mode, offline, &primary) {
            UpgradeWorkerAction::ClearAndPause => {
                rt.state.lock().jobs.clear();
                next_wait = Duration::from_secs(60);
                continue;
            }
            UpgradeWorkerAction::PauseKeepQueue => {
                next_wait = Duration::from_secs(10);
                continue;
            }
            UpgradeWorkerAction::Run => {}
        }
        if ai_health::cloud_ocr_cooldown().is_some() {
            next_wait = Duration::from_secs(5);
            continue;
        }

        let today = repo::today_day_key();
        let persisted_requests = state(&app)
            .db
            .with_read(|c| Ok(get_daily_cloud_ocr_requests(c, &today)))
            .unwrap_or(0);

        let min_interval = Duration::from_secs(u64::from(min_interval_secs.clamp(3, 300)));
        enum PickOutcome {
            Run(UpgradeJob),
            Wait(Duration),
        }
        let pick = {
            let mut q = rt.state.lock();
            q.day_key = today.clone();
            q.upgraded_today = persisted_requests;
            q.daily_cap = daily_cap;
            if daily_cap > 0 && persisted_requests >= daily_cap {
                PickOutcome::Wait(Duration::from_secs(60))
            } else if let Some(elapsed) = q.last_cloud_at.map(|t| t.elapsed()) {
                if elapsed < min_interval {
                    PickOutcome::Wait(
                        min_interval
                            .saturating_sub(elapsed)
                            .max(Duration::from_millis(200)),
                    )
                } else if let Some(job) = pop_next_job(&mut q) {
                    q.running = true;
                    q.active_frame_id = Some(job.frame_id);
                    PickOutcome::Run(job)
                } else {
                    PickOutcome::Wait(Duration::from_secs(60))
                }
            } else if let Some(job) = pop_next_job(&mut q) {
                q.running = true;
                q.active_frame_id = Some(job.frame_id);
                PickOutcome::Run(job)
            } else {
                PickOutcome::Wait(Duration::from_secs(60))
            }
        };

        let job = match pick {
            PickOutcome::Run(job) => job,
            PickOutcome::Wait(w) => {
                next_wait = w;
                continue;
            }
        };

        let run_res = process_background_upgrade(&app, job.frame_id, &primary, &cancel).await;
        let updated_requests = state(&app)
            .db
            .with_read(|c| Ok(get_daily_cloud_ocr_requests(c, &today)))
            .unwrap_or(persisted_requests);
        let more_jobs = {
            let mut q = rt.state.lock();
            apply_background_ocr_outcome_to_queue(&mut q, job, &primary, run_res, updated_requests);
            !q.jobs.is_empty()
        };
        next_wait = if more_jobs {
            min_interval
        } else {
            Duration::from_secs(60)
        };
    }
}

/// 将单次后台云端 OCR 执行结果应用到内存队列与熔断器（提取供 `upgrade_loop` 与 B1 回归测试直接复用）。
pub(super) fn apply_background_ocr_outcome_to_queue(
    q: &mut UpgradeQueueState,
    job: UpgradeJob,
    primary: &str,
    run_res: BackgroundOcrOutcome,
    updated_requests: u32,
) {
    q.running = false;
    q.active_frame_id = None;
    q.upgraded_today = updated_requests;
    match run_res {
        BackgroundOcrOutcome::Upgraded(engine_used) => {
            q.last_cloud_at = Some(Instant::now());
            q.last_engine = Some(engine_used);
        }
        BackgroundOcrOutcome::PausedRequeue => {
            // 临时切换离线：将原任务放回队头，不消耗额度、不计入熔断（B1）
            if !q.jobs.iter().any(|j| j.frame_id == job.frame_id) && q.jobs.len() < MAX_QUEUE_LEN {
                q.jobs.push_front(job);
            }
        }
        BackgroundOcrOutcome::Skipped => {}
        BackgroundOcrOutcome::RemoteError(err_msg) => {
            q.last_cloud_at = Some(Instant::now());
            tracing::warn!(
                frame_id = job.frame_id,
                "后台大模型 OCR 远端补全失败，保留本地结果：{err_msg}"
            );
            ai_health::record_cloud_ocr_failure(primary, &err_msg);
        }
    }
}

pub(super) fn gate_matches_target(
    gate: &LiveOcrGate,
    expected_primary: &str,
    expected_fingerprint: Option<&str>,
) -> bool {
    if !gate.allowed || !is_cloud_or_vlm_engine(&gate.primary) || gate.primary != expected_primary {
        return false;
    }
    if let Some(fp) = expected_fingerprint.filter(|s| !s.is_empty()) {
        if gate.target_fingerprint != fp {
            return false;
        }
    }
    true
}

/// 单次真实 HTTP 尝试前的原子门禁与日额度预留（B1 / P0-2 / P2-04）：
/// 1) 前置实时门禁检查（区分临时离线 `PausedRequeue` 与撤权/切引擎/目标指纹变化 `Skipped`）；
/// 2) 单次 SQLite 锁内同时完成帧隐私/脱敏复核 + 当次 HTTP 请求日额度预留；
/// 3) 释放 DB 锁后立即做最终实时门禁复核（之间零 DB/密钥/图片编码阻塞）：若撤权/离线/指纹失配则退回本次预留并零外发。
pub(crate) fn gate_and_reserve_single_http_attempt<FGate>(
    db: &crate::storage::Db,
    frame_id: i64,
    expected_primary: &str,
    expected_fingerprint: Option<&str>,
    budget: Option<(&str, u32)>,
    live_gate: &FGate,
) -> AppResult<AttemptGateDecision>
where
    FGate: Fn() -> LiveOcrGate,
{
    let gate_before = live_gate();
    if gate_before.offline {
        return Ok(AttemptGateDecision::PausedRequeue);
    }
    if !gate_matches_target(&gate_before, expected_primary, expected_fingerprint) {
        return Ok(AttemptGateDecision::Skipped);
    }

    let db_reserved = db.with(|c| {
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
        let eligible = row.is_some_and(|(privacy, red, status)| {
            (status == "done" || status == "legacy")
                && frame_eligible_for_cloud_upload(&privacy, red.as_deref())
        });
        if !eligible {
            return Ok(false);
        }
        if let Some((day_key, daily_cap)) = budget {
            let (ok, _) = try_consume_daily_cloud_ocr_budget(c, day_key, daily_cap)?;
            return Ok(ok);
        }
        Ok(true)
    })?;
    if !db_reserved {
        return Ok(AttemptGateDecision::Skipped);
    }

    // DB 锁释放后、真正发起单次 HTTP 请求前立即做最终实时复核；未通过则退回本次预留名额（B1）
    let gate_after = live_gate();
    if gate_after.offline {
        if let Some((day_key, _)) = budget {
            let _ = db.with(|c| {
                let _ = release_daily_cloud_ocr_budget(c, day_key);
                Ok(())
            });
        }
        return Ok(AttemptGateDecision::PausedRequeue);
    }
    if !gate_matches_target(&gate_after, expected_primary, expected_fingerprint) {
        if let Some((day_key, _)) = budget {
            let _ = db.with(|c| {
                let _ = release_daily_cloud_ocr_budget(c, day_key);
                Ok(())
            });
        }
        return Ok(AttemptGateDecision::Skipped);
    }

    Ok(AttemptGateDecision::Allow)
}

/// 基于已完成密钥读取与图片编码的 `PreparedCloudOcrTarget`，在**每一次真实 HTTP 尝试前**（含 Anthropic 400/422 参数降级重试）
/// 执行实时授权/目标指纹复核与按次预算预扣，彻底消除锁后二次读库、图片延迟编码与隐式重试绕过（B1）。
pub(crate) async fn execute_prepared_background_ocr_gated<FGate>(
    db: &crate::storage::Db,
    frame_id: i64,
    expected_primary: &str,
    target: PreparedCloudOcrTarget,
    budget: Option<(&str, u32)>,
    live_gate: FGate,
) -> AppResult<BackgroundOcrDispatch<(String, String, Option<f64>)>>
where
    FGate: Fn() -> LiveOcrGate,
{
    let expected_fp = target.target_fingerprint().to_string();
    match target {
        PreparedCloudOcrTarget::SiliconFlow {
            canonical,
            client,
            url,
            api_key,
            model,
            data_url,
            ..
        }
        | PreparedCloudOcrTarget::CustomOpenAi {
            canonical,
            client,
            url,
            api_key,
            model,
            data_url,
            ..
        } => {
            // B5-A：先构造并校验完整 reqwest::Request（URL/协议/请求头/JSON 体），失败视为本地准备错误：零 HTTP、零扣额度、零熔断
            let request = match siliconflow::build_openai_compat_request(
                &client,
                &url,
                &api_key,
                &model,
                &data_url,
            ) {
                Ok(r) => r,
                Err(err) => {
                    tracing::warn!(frame_id, "后台云端 OCR 本地请求构造未通过（不扣额度、不计熔断）：{err}");
                    return Ok(BackgroundOcrDispatch::Skipped);
                }
            };
            match gate_and_reserve_single_http_attempt(
                db,
                frame_id,
                expected_primary,
                Some(expected_fp.as_str()),
                budget,
                &live_gate,
            )? {
                AttemptGateDecision::Allow => {}
                AttemptGateDecision::PausedRequeue => {
                    return Ok(BackgroundOcrDispatch::PausedRequeue);
                }
                AttemptGateDecision::Skipped => {
                    return Ok(BackgroundOcrDispatch::Skipped);
                }
            }
            let raw = siliconflow::execute_openai_compat_request(
                &client,
                request,
                CLOUD_OCR_TIMEOUT,
            )
            .await?;
            let cleaned = filter_sensitive_text(&raw);
            let conf = compute_ocr_confidence(tier_for_engine_id(&canonical), None, &cleaned);
            Ok(BackgroundOcrDispatch::Dispatched((canonical, cleaned, conf)))
        }
        PreparedCloudOcrTarget::CustomAnthropic {
            canonical,
            prepared,
            img_b64,
            ..
        } => {
            let msgs = vec![Prepared {
                role: "user".into(),
                text: "Transcribe every visible text in this screenshot accurately, preserving natural line breaks. Output plain text only.".into(),
                images: vec![img_b64],
            }];
            let attempts_allowed = std::sync::atomic::AtomicUsize::new(0);
            let last_block: Mutex<Option<AttemptGateDecision>> = Mutex::new(None);

            let res = ai::execute_prepared_stream_gated_typed(
                &prepared,
                "You are a precise OCR engine. Return only the visible text.",
                &msgs,
                CustomStreamOptions {
                    temperature: 0.0,
                    max_tokens: 4096,
                    json_object: false,
                    effort: Some("low"),
                    timeout: Some(CLOUD_OCR_TIMEOUT),
                },
                |_attempt_idx| {
                    match gate_and_reserve_single_http_attempt(
                        db,
                        frame_id,
                        expected_primary,
                        Some(expected_fp.as_str()),
                        budget,
                        &live_gate,
                    )? {
                        AttemptGateDecision::Allow => {
                            attempts_allowed.fetch_add(1, Ordering::SeqCst);
                            Ok(())
                        }
                        decision => {
                            *last_block.lock() = Some(decision);
                            Err(AppError::msg("后台云端 OCR 实时门禁或日额度已拦截本次 HTTP 尝试"))
                        }
                    }
                },
                |_| {},
            )
            .await;

            match res {
                Ok(comp) => {
                    let cleaned = filter_sensitive_text(&comp.text);
                    let conf = compute_ocr_confidence(OcrEngineTier::CustomVlm, None, &cleaned);
                    Ok(BackgroundOcrDispatch::Dispatched((canonical, cleaned, conf)))
                }
                Err(ai::AttemptDispatchError::LocalPrep(err)) => {
                    // 本地请求构造失败（如无效 URL/协议/请求头）：零 HTTP、零扣额度、不计共享熔断（B5-A）
                    tracing::warn!(frame_id, "后台 Anthropic OCR 本地请求构造未通过（不扣额度、不计熔断）：{err}");
                    Ok(BackgroundOcrDispatch::Skipped)
                }
                Err(ai::AttemptDispatchError::Blocked(err)) => {
                    let sent_count = attempts_allowed.load(Ordering::SeqCst);
                    if sent_count == 0 {
                        match *last_block.lock() {
                            Some(AttemptGateDecision::PausedRequeue) => {
                                return Ok(BackgroundOcrDispatch::PausedRequeue);
                            }
                            Some(AttemptGateDecision::Skipped) => {
                                return Ok(BackgroundOcrDispatch::Skipped);
                            }
                            _ => {}
                        }
                    }
                    Err(err)
                }
                Err(ai::AttemptDispatchError::Remote(err)) => Err(err),
            }
        }
    }
}

/// 后台云端 OCR 单次尝试门禁辅助（保留给单测及单次派发调用，直接复用 `gate_and_reserve_single_http_attempt`）。
#[cfg(test)]
pub(crate) async fn verify_reserve_and_dispatch_background_ocr<FGate, FCall, Fut, T>(
    db: &crate::storage::Db,
    frame_id: i64,
    expected_primary: &str,
    budget: Option<(&str, u32)>,
    live_gate: FGate,
    dispatch: FCall,
) -> AppResult<BackgroundOcrDispatch<T>>
where
    FGate: Fn() -> LiveOcrGate,
    FCall: FnOnce(String) -> Fut,
    Fut: std::future::Future<Output = AppResult<T>>,
{
    match gate_and_reserve_single_http_attempt(
        db,
        frame_id,
        expected_primary,
        None,
        budget,
        &live_gate,
    )? {
        AttemptGateDecision::Allow => {
            let res = dispatch(expected_primary.to_string()).await?;
            Ok(BackgroundOcrDispatch::Dispatched(res))
        }
        AttemptGateDecision::PausedRequeue => Ok(BackgroundOcrDispatch::PausedRequeue),
        AttemptGateDecision::Skipped => Ok(BackgroundOcrDispatch::Skipped),
    }
}

/// 兼容旧测试签名的包装入口（直接复用生产门禁 `verify_reserve_and_dispatch_background_ocr`）。
#[cfg(test)]
pub(crate) async fn verify_and_dispatch_background_ocr<FGate, FCall, Fut, T>(
    db: &crate::storage::Db,
    frame_id: i64,
    expected_primary: &str,
    live_gate: FGate,
    dispatch: FCall,
) -> AppResult<Option<T>>
where
    FGate: Fn() -> (bool, String),
    FCall: FnOnce(String) -> Fut,
    Fut: std::future::Future<Output = AppResult<T>>,
{
    match verify_reserve_and_dispatch_background_ocr(
        db,
        frame_id,
        expected_primary,
        None,
        || {
            let (allowed, primary) = live_gate();
            LiveOcrGate {
                allowed,
                offline: false,
                target_fingerprint: primary.clone(),
                primary,
            }
        },
        dispatch,
    )
    .await?
    {
        BackgroundOcrDispatch::Dispatched(v) => Ok(Some(v)),
        BackgroundOcrDispatch::PausedRequeue | BackgroundOcrDispatch::Skipped => Ok(None),
    }
}
