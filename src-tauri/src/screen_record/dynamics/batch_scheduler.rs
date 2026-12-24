//! 批量补全与全量重建调度循环。

use std::sync::atomic::Ordering;

use rusqlite::params;
use tauri::{AppHandle, Emitter};

use crate::error::{AppError, AppResult};
use crate::events;
use crate::state::state;
use crate::storage::now_ms;
use crate::storage::screen_record as repo;

use super::*;

// ───────────────────────── 批量补全 / 重建调度器 ─────────────────────────

/// 后台定时自动归纳入口：受单段重试上限、指数退避及每日失败预算约束，达上限自动切换为手动模式（P1-10 / D5）。
pub fn start_auto_batch_run(app: AppHandle) -> AppResult<DynamicsBatchStatus> {
    start_batch_run_inner(app, None, None, false, true)
}

pub fn start_batch_run(
    app: AppHandle,
    day_key: Option<String>,
    segment_ids: Option<Vec<i64>>,
    rebuild: bool,
) -> AppResult<DynamicsBatchStatus> {
    start_batch_run_inner(app, day_key, segment_ids, rebuild, false)
}

fn start_batch_run_inner(
    app: AppHandle,
    day_key: Option<String>,
    segment_ids: Option<Vec<i64>>,
    rebuild: bool,
    auto_triggered: bool,
) -> AppResult<DynamicsBatchStatus> {
    // 1. 先抢占全局动态写锁再动任何数据库，避免与手动合并/删除/重置并发破坏同一批分段（B4 / P1-12）
    let mutation_guard = match dynamics_mutation_lock().clone().try_lock_owned() {
        Ok(g) => g,
        Err(_) => {
            if auto_triggered || batch_rt().running.load(Ordering::SeqCst) {
                return Ok(current_batch_status());
            }
            return Err(AppError::msg(
                "当前正在执行动态合并或维护，请等待完成后再启动批量归纳",
            ));
        }
    };
    let Some(guard) = BatchRunningGuard::try_acquire() else {
        return Ok(current_batch_status());
    };
    batch_rt().cancel.store(false, Ordering::SeqCst);

    let dk = day_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);

    // 校验显式授权、离线状态与模型可用（B1 / D2）
    let settings_all = state(&app).settings();
    if settings_all.general.offline_mode {
        return Err(AppError::msg("当前处于离线模式，已禁止动态 AI 归纳"));
    }
    if !settings_all.screen_record.allow_ai_moments {
        return Err(AppError::msg(
            "尚未授权「动态 AI 归纳」，请先在屏幕时间「AI 与模型」设置中手动开启授权",
        ));
    }
    if effective_moments_model_spec(&app).is_none() {
        return Err(AppError::msg("未配置可用 AI 模型，请先前往「AI 设置」添加模型服务"));
    }

    let now = now_ms();
    let staging_batch_id: Option<String> = if rebuild && segment_ids.as_ref().is_none_or(|v| v.is_empty()) {
        Some(format!("rebuild-{}", uuid::Uuid::new_v4().simple()))
    } else {
        None
    };

    // 准备待归纳队列（时间升序，这样向后语义合并可以自然衔接！）
    // 若准备期任意步骤失败，`guard` 与 `mutation_guard` 均在函数返回时自动释放（B4 / P1-10）
    let queue: Vec<i64> = state(&app).db.with(|c| {
        if auto_triggered {
            let daily_fails = get_auto_daily_failures(c, &dk);
            if daily_fails >= AUTO_DAILY_FAILURE_BUDGET {
                tracing::warn!(
                    day_key = %dk,
                    daily_fails,
                    "当日自动动态归纳失败次数已达上限，自动切回手动模式"
                );
                let _ = crate::commands::system::update_settings_with(&app, |s| {
                    s.screen_record.auto_summarize = false;
                });
                return Ok(Vec::new());
            }
        }

        // 已持有全局写锁：优先安全恢复旧版 v19 重建中断遗留的 kv 快照，再清理新版孤儿暂存行（B3）
        if let Err(err) = recover_legacy_rebuild_backups(c) {
            if has_unrecovered_legacy_backup_for_day(c, &dk) {
                if auto_triggered {
                    tracing::error!(day_key = %dk, "当日存在无法恢复的旧版动态备份，暂停自动调度：{err}");
                    return Ok(Vec::new());
                }
                return Err(err);
            }
        }
        let _ = cleanup_orphaned_staging(c);

        if let Some(ids) = segment_ids.as_ref().filter(|v| !v.is_empty()) {
            // 手动指定分段重试时清零退避计数
            for &id in ids {
                let _ = c.execute(
                    "UPDATE sr_segments SET retry_count = 0, next_retry_at = 0 WHERE id = ?1",
                    [id],
                );
            }
            return Ok(ids.clone());
        }
        let cfg = state(&app).settings().screen_record;
        let (dur_ms, iv_ms) = segment_params(&cfg);
        let (day_start, day_end) = repo::local_day_bounds(&dk)?;
        if let Some(ref bid) = staging_batch_id {
            // B3：版本化暂存重建，主表 sr_segments 全程保持旧版完整可读
            return prepare_staged_rebuild(c, &dk, bid, now, dur_ms, iv_ms);
        }
        if let Err(err) = plan_day_segments_in(c, &dk, now, dur_ms, iv_ms) {
            tracing::warn!(day_key = %dk, "规划当日动态时段失败：{err}");
        }
        if auto_triggered {
            select_auto_batch_queue(c, &dk, now)
        } else {
            let mut stmt = c.prepare(
                "SELECT id FROM sr_segments
                 WHERE start_ms >= ?1 AND start_ms < ?2
                   AND (merged_into_id IS NULL OR merged_into_id <= 0)
                   AND status IN ('pending', 'failed')
                 ORDER BY start_ms ASC",
            )?;
            let rows = stmt.query_map(params![day_start, day_end], |r| r.get::<_, i64>(0))?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        }
    })?;

    let mode = if segment_ids.as_ref().is_some_and(|v| !v.is_empty()) {
        "single"
    } else if staging_batch_id.is_some() {
        "rebuild"
    } else {
        "backfill"
    };

    if queue.is_empty() {
        guard.release();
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
    let dk_for_task = dk.clone();
    tauri::async_runtime::spawn(async move {
        let _running_guard = guard;
        let _mutation_guard = mutation_guard;
        let mut done: usize = 0;
        let mut failed: usize = 0;
        let mut cancelled = false;
        let mut paused = false;
        let mut budget_hit = false;

        let target_table = match staging_batch_id.as_deref() {
            Some(bid) => SegmentTable::Staging(bid),
            None => SegmentTable::Main,
        };

        for seg_id in queue {
            if batch_rt().cancel.load(Ordering::SeqCst) {
                cancelled = true;
                break;
            }
            let outcome = summarize_segment_once_in(&app_clone, target_table, seg_id, allow_merge).await;
            let effects = classify_batch_step_outcome(&outcome, auto_triggered);
            match &outcome {
                SegmentRunOutcome::Completed(_) => {}
                SegmentRunOutcome::SkippedNoActivityOrPrivacy(reason) => {
                    tracing::info!(segment_id = seg_id, "动态时段已跳过：{reason}");
                }
                SegmentRunOutcome::PausedOfflineOrRevoked(reason) => {
                    tracing::info!(segment_id = seg_id, "动态批次因离线或撤权暂停：{reason}");
                }
                SegmentRunOutcome::PausedModelOrKeyUnavailable(reason) => {
                    tracing::warn!(segment_id = seg_id, "动态批次因模型或密钥不可用暂停（不耗每日预算）：{reason}");
                }
                SegmentRunOutcome::LocalFailure { message, .. } => {
                    tracing::warn!(segment_id = seg_id, "动态归纳本地异常（不耗每日远程预算）：{message}");
                }
                SegmentRunOutcome::TargetMissing(reason) => {
                    tracing::warn!(segment_id = seg_id, "动态目标时段缺失：{reason}");
                }
                SegmentRunOutcome::RemoteOrParseFailed(err) => {
                    tracing::warn!(segment_id = seg_id, "动态 AI 归纳失败：{err}");
                }
            }
            done += effects.done_delta;
            failed += effects.failed_delta;
            if effects.consume_auto_daily_budget {
                let budget_res = state(&app_clone)
                    .db
                    .with(|c| increment_auto_daily_failures(c, &dk_for_task));
                match evaluate_auto_daily_budget_update(budget_res) {
                    AutoBudgetUpdate::Continue => {}
                    AutoBudgetUpdate::BudgetExhaustedDisableAuto => {
                        tracing::warn!(
                            day_key = %dk_for_task,
                            "自动动态归纳连续/累计失败达到每日预算，已自动切换为手动模式"
                        );
                        let _ = crate::commands::system::update_settings_with(&app_clone, |s| {
                            s.screen_record.auto_summarize = false;
                        });
                        budget_hit = true;
                    }
                    AutoBudgetUpdate::PauseLocalDbError => {
                        tracing::error!(
                            day_key = %dk_for_task,
                            "持久化自动动态失败预算写库失败，暂停本轮批次（保持自动开关不变，不伪造预算上限）"
                        );
                        paused = true;
                    }
                }
            }
            emit_batch_update(&app_clone, |s| {
                s.done = done;
                s.failed = failed;
                s.streaming_text.clear();
            });
            if effects.pause_batch || paused {
                paused = true;
                break;
            }
            if budget_hit {
                break;
            }
        }

        // B3：最后一段执行期间若收到取消信号，同样阻止提交并保持主表旧版完整
        if batch_rt().cancel.load(Ordering::SeqCst) {
            cancelled = true;
        }

        if let Some(ref bid) = staging_batch_id {
            if cancelled || paused || failed > 0 || done == 0 {
                if let Err(err) = state(&app_clone)
                    .db
                    .with(|c| abort_staged_rebuild(c, bid))
                {
                    tracing::warn!(day_key = %dk_for_task, "放弃暂存重建数据失败：{err}");
                }
            } else if let Err(err) = state(&app_clone).db.with(|c| {
                commit_staged_rebuild(c, &dk_for_task, bid, || {
                    batch_rt().cancel.load(Ordering::SeqCst)
                })
            }) {
                tracing::warn!(day_key = %dk_for_task, "提交暂存重建结果失败：{err}");
                let _ = state(&app_clone).db.with(|c| abort_staged_rebuild(c, bid));
            }
        }

        emit_batch_update(&app_clone, |s| {
            s.running = false;
            s.active_segment_id = None;
            s.stage.clear();
            s.streaming_text.clear();
        });
        let _ = app_clone.emit(events::SCREEN_RECORD_CHANGED, Some("events"));
    });

    Ok(initial)
}

