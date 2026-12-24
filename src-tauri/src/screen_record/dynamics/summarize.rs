//! 单段视觉 AI 归纳预检与流式生成落库。

use std::sync::atomic::Ordering;

use parking_lot::Mutex;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use tauri::{AppHandle, Emitter};

use crate::ai::{self, CustomStreamOptions, Piece, Prepared};
use crate::error::{AppError, AppResult};
use crate::events;
use crate::screen_record::storage_stats;
use crate::state::state;
use crate::storage::now_ms;
use crate::storage::screen_record::SrFrameItem;

use super::*;

// ───────────────────────── 单段归纳 + 向后语义合并 ─────────────────────────

/// 单段归纳前置加载与隐私校验结果（供生产 `summarize_segment_once_in` 与 B5 回归测试共用，杜绝测试绕过生产判定）。
pub(super) enum SegmentPrecheckResult {
    Ready {
        seg: DynamicsSegmentRow,
        prev_summary: Option<(i64, String, String)>,
    },
    SkippedPrivacy(String),
    Missing,
}

pub(super) fn precheck_segment_in_db(
    conn: &Connection,
    table: SegmentTable<'_>,
    segment_id: i64,
    now: i64,
) -> AppResult<SegmentPrecheckResult> {
    let tbl = table.table_name();
    let Some(seg) = read_segment_row_from_table(conn, table, segment_id)? else {
        return Ok(SegmentPrecheckResult::Missing);
    };
    let apps_json: String = conn
        .query_row(
            &format!("SELECT apps_json FROM {tbl} WHERE id = ?1"),
            [segment_id],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or_else(|| "[]".into());
    if !segment_is_capture_clean(conn, seg.start_ms, seg.end_ms, &apps_json) {
        let reason = "该时段包含已隐私排除的应用，已跳过 AI 归纳".to_string();
        mark_segment_skipped_in_table(conn, table, segment_id, &reason, now)?;
        return Ok(SegmentPrecheckResult::SkippedPrivacy(reason));
    }
    let prev_raw: Option<(i64, i64, i64, String, String, String)> = match table {
        SegmentTable::Main => conn
            .query_row(
                "SELECT id, start_ms, end_ms, apps_json, structured_json, output_text FROM sr_segments
                 WHERE id <> ?1 AND status = 'completed'
                   AND (merged_into_id IS NULL OR merged_into_id <= 0)
                   AND end_ms <= ?2 AND (?2 - end_ms) <= 1800000
                 ORDER BY end_ms DESC LIMIT 1",
                params![segment_id, seg.start_ms],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, i64>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, Option<String>>(4)?.unwrap_or_default(),
                        r.get::<_, Option<String>>(5)?.unwrap_or_default(),
                    ))
                },
            )
            .optional()?,
        SegmentTable::Staging(bid) => conn
            .query_row(
                "SELECT id, start_ms, end_ms, apps_json, structured_json, output_text FROM sr_segments_staging
                 WHERE batch_id = ?3 AND id <> ?1 AND status = 'completed'
                   AND (merged_into_id IS NULL OR merged_into_id <= 0)
                   AND end_ms <= ?2 AND (?2 - end_ms) <= 1800000
                 ORDER BY end_ms DESC LIMIT 1",
                params![segment_id, seg.start_ms, bid],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, i64>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, Option<String>>(4)?.unwrap_or_default(),
                        r.get::<_, Option<String>>(5)?.unwrap_or_default(),
                    ))
                },
            )
            .optional()?,
    };
    let prev_summary = prev_raw.and_then(|(pid, ps, pe, papps, sj, out)| {
        if segment_is_capture_clean(conn, ps, pe, &papps) {
            Some((pid, sj, out))
        } else {
            None
        }
    });
    Ok(SegmentPrecheckResult::Ready { seg, prev_summary })
}

pub(super) async fn summarize_segment_once_in(
    app: &AppHandle,
    table: SegmentTable<'_>,
    segment_id: i64,
    allow_merge: bool,
) -> SegmentRunOutcome {
    let st = state(app);
    let cfg = st.settings().screen_record;
    let english = crate::i18n::english();
    let lang_code = if english { "en" } else { "zh-CN" };
    let tbl = table.table_name();

    let settings_all = st.settings();
    if settings_all.general.offline_mode {
        return SegmentRunOutcome::PausedOfflineOrRevoked(
            "当前处于离线模式，已禁止向 AI 模型发送动态归纳请求".into(),
        );
    }
    if !settings_all.screen_record.allow_ai_moments {
        return SegmentRunOutcome::PausedOfflineOrRevoked(
            "尚未授权「动态 AI 归纳」，请先在屏幕时间「AI 与模型」设置中手动开启授权".into(),
        );
    }
    if effective_moments_model_spec(app).is_none() {
        return SegmentRunOutcome::PausedModelOrKeyUnavailable(
            "未配置可用 AI 模型，请先在「AI 设置」中添加服务商与模型".into(),
        );
    }

    let load_res = st
        .db
        .with(|c| precheck_segment_in_db(c, table, segment_id, now_ms()));

    let (seg, prev_summary) = match load_res {
        Ok(SegmentPrecheckResult::Ready { seg, prev_summary }) => (seg, prev_summary),
        Ok(SegmentPrecheckResult::SkippedPrivacy(reason)) => {
            if matches!(table, SegmentTable::Main) {
                let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("events"));
            }
            return SegmentRunOutcome::SkippedNoActivityOrPrivacy(reason);
        }
        Ok(SegmentPrecheckResult::Missing) => {
            return SegmentRunOutcome::TargetMissing("找不到对应的动态时段".into());
        }
        Err(err) => {
            return SegmentRunOutcome::LocalFailure {
                message: format!("读取动态时段本地数据失败：{err}"),
                abort_batch: true,
            };
        }
    };

    // 仅允许上传已完成本地脱敏检查（`redactions_json IS NOT NULL`）的截帧图片，杜绝未检查截帧发往视觉模型（B4）
    let verified_samples: Vec<SrFrameItem> = seg
        .samples
        .iter()
        .filter(|f| f.redactions_json.is_some())
        .cloned()
        .collect();
    // 均匀挑出最多 AI_MAX_IMAGES 张代表截图用于视觉模型输入
    let candidate_frames: Vec<SrFrameItem> = if verified_samples.len() <= AI_MAX_IMAGES {
        verified_samples
    } else {
        let step = verified_samples.len() as f64 / AI_MAX_IMAGES as f64;
        (0..AI_MAX_IMAGES)
            .filter_map(|i| {
                let idx = ((i as f64) * step).floor() as usize;
                verified_samples
                    .get(idx.min(verified_samples.len().saturating_sub(1)))
                    .cloned()
            })
            .collect()
    };

    // 编码截图并与源帧 1:1 对齐：磁盘缺图或损坏时同步剔除帧条目，杜绝 prompt `#1..#k` 与证据帧错位（P1-11）
    let paths_for_encode: Vec<std::path::PathBuf> = candidate_frames
        .iter()
        .map(|f| storage_stats::resolve_frame_abs_path(&st.paths, &cfg, &f.rel_path))
        .collect();
    let encoded_opts: Vec<Option<String>> = match tauri::async_runtime::spawn_blocking(move || {
        paths_for_encode
            .into_iter()
            .map(|p| {
                if p.exists() {
                    ai::encode_image_file_sized(&p, AI_IMAGE_MAX_SIDE).ok()
                } else {
                    None
                }
            })
            .collect()
    })
    .await
    {
        Ok(v) => v,
        Err(e) => {
            let msg = format!("动态截图本地编码任务异常：{e}");
            let db_ok = st
                .db
                .with(|c| {
                    record_segment_failure_in_table(c, table, segment_id, &msg, None, None, now_ms())?;
                    Ok(())
                })
                .is_ok();
            return SegmentRunOutcome::LocalFailure {
                message: msg,
                abort_batch: !db_ok,
            };
        }
    };

    let (sent_frames, encoded_images) =
        filter_attached_frames_with_images(candidate_frames, encoded_opts);
    let sent_frame_ids: Vec<i64> = sent_frames.iter().map(|f| f.id).collect();

    if seg.apps.is_empty() && seg.titles.is_empty() && sent_frames.is_empty() {
        let reason = "该时段无可归纳的允许采集活动（可能已被隐私排除）".to_string();
        let _ = st.db.with(|c| {
            mark_segment_skipped_in_table(c, table, segment_id, &reason, now_ms())?;
            Ok(())
        });
        if matches!(table, SegmentTable::Main) {
            let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("events"));
        }
        return SegmentRunOutcome::SkippedNoActivityOrPrivacy(reason);
    }

    // 组装结构化时间上下文文本（与界面语言严格对称，防止英文模板诱发中文场景下的英文思维链）
    let mins = ((seg.end_ms - seg.start_ms).max(60_000) + 30_000) / 60_000;
    let mut user_prompt = String::new();
    if english {
        user_prompt.push_str(&format!(
            "Segment window: {} ({} – {}), duration {} min, total frames: {}\n",
            seg.day_key,
            fmt_hms_local(seg.start_ms),
            fmt_hms_local(seg.end_ms),
            mins,
            seg.frame_count
        ));
    } else {
        user_prompt.push_str(&format!(
            "时段：{}（{} – {}），时长 {} 分钟，总帧数 {}\n",
            seg.day_key,
            fmt_hms_local(seg.start_ms),
            fmt_hms_local(seg.end_ms),
            mins,
            seg.frame_count
        ));
    }

    let mut dispatch_segment_ids = vec![segment_id];
    if let Some((prev_id, prev_sj, prev_out)) = prev_summary {
        let prev_title = serde_json::from_str::<Value>(&prev_sj)
            .ok()
            .and_then(|v| v["title"].as_str().map(str::to_string))
            .unwrap_or_else(|| prev_out.lines().next().unwrap_or("").to_string());
        // 过滤历史污染卡片，避免脏上下文传染给下一段
        if !prev_title.trim().is_empty() && !is_malformed_summary_text(&prev_title) {
            dispatch_segment_ids.push(prev_id);
            if english {
                user_prompt.push_str(&format!("Previous contiguous entry title: {}\n", prev_title.trim()));
            } else {
                user_prompt.push_str(&format!("紧邻上一段事件标题：{}\n", prev_title.trim()));
            }
        }
    }

    if !seg.apps.is_empty() {
        user_prompt.push_str(if english {
            "\nApps active in this segment:\n"
        } else {
            "\n本段活跃应用：\n"
        });
        for a in seg.apps.iter().take(6) {
            if english {
                user_prompt.push_str(&format!(
                    "- {} ({} frames, {}s)\n",
                    a.display_name,
                    a.frames,
                    (a.duration_ms / 1000).max(0)
                ));
            } else {
                user_prompt.push_str(&format!(
                    "- {}（{} 帧，{} 秒）\n",
                    a.display_name,
                    a.frames,
                    (a.duration_ms / 1000).max(0)
                ));
            }
        }
    }
    if !seg.titles.is_empty() {
        user_prompt.push_str(if english {
            "\nWindow titles / pages:\n"
        } else {
            "\n窗口标题与网页：\n"
        });
        for t in seg.titles.iter().take(10) {
            if let Some(d) = t.domain.as_deref().filter(|s| !s.is_empty()) {
                user_prompt.push_str(&format!("- [{}] {}\n", d, t.title));
            } else {
                user_prompt.push_str(&format!("- {}\n", t.title));
            }
        }
    }
    if !sent_frames.is_empty() {
        if english {
            user_prompt.push_str(&format!(
                "\nAttached {} chronological frames (1-based index):\n",
                sent_frames.len()
            ));
        } else {
            user_prompt.push_str(&format!(
                "\n附上 {} 张按时间排序的截图（序号从 1 开始）：\n",
                sent_frames.len()
            ));
        }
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
                let conf_hint = match f.ocr_confidence {
                    Some(c) if c < 0.65 => if english { " (low-conf OCR)" } else { "（低可信 OCR，谨慎参考）" },
                    Some(c) if c >= 0.85 => "",
                    _ => "",
                };
                user_prompt.push_str(&format!(" | OCR{conf_hint}: {ocr_snippet}"));
            }
            user_prompt.push('\n');
        }
    }

    let system = build_segment_system_prompt(english, &cfg.moments_prompt_addon);
    let input_chars = (system.chars().count() + user_prompt.chars().count()) as i64;
    let user_prompt_for_retry = user_prompt.clone();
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

    // 编码完成后再次全量复核授权、离线态、本段与前序片段来源、以及截帧脱敏资格（B4 / B5）
    let model_spec = match verify_moments_dispatch_in(app, table, &dispatch_segment_ids, &sent_frame_ids) {
        Ok(spec) => spec,
        Err(DispatchBlockReason::OfflineOrRevoked(m)) => {
            return SegmentRunOutcome::PausedOfflineOrRevoked(m);
        }
        Err(DispatchBlockReason::ModelUnavailable(m)) => {
            return SegmentRunOutcome::PausedModelOrKeyUnavailable(m);
        }
        Err(DispatchBlockReason::TargetMissing(m)) => {
            return SegmentRunOutcome::TargetMissing(m);
        }
        Err(DispatchBlockReason::PrivacyExcluded(m)) => {
            let _ = st.db.with(|c| {
                mark_segment_skipped_in_table(c, table, segment_id, &m, now_ms())?;
                Ok(())
            });
            if matches!(table, SegmentTable::Main) {
                let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("events"));
            }
            return SegmentRunOutcome::SkippedNoActivityOrPrivacy(m);
        }
    };

    // B5：将模型解析与密钥读取显式前置为本地准备阶段，失败时暂停批次、保持原分段 pending、零远程请求、零每日预算
    let prepared_stream = match ai::prepare_explicit_stream(app, &model_spec) {
        Ok(p) => p,
        Err(err) => {
            let s = st.settings();
            if s.general.offline_mode || !s.screen_record.allow_ai_moments {
                return SegmentRunOutcome::PausedOfflineOrRevoked(err.to_string());
            }
            return SegmentRunOutcome::PausedModelOrKeyUnavailable(err.to_string());
        }
    };

    let mut raw_stream = String::new();
    let mut last_emit_len: usize = 0;
    let attempts_allowed = std::sync::atomic::AtomicUsize::new(0);
    let pre_block: Mutex<Option<DispatchBlockReason>> = Mutex::new(None);
    let app_attempt = app.clone();
    let seg_ids_attempt = dispatch_segment_ids.clone();
    let frame_ids_attempt = sent_frame_ids.clone();
    let spec_attempt = model_spec.clone();
    let completion = ai::execute_prepared_stream_gated_typed(
        &prepared_stream,
        &system,
        &messages,
        CustomStreamOptions {
            temperature: 0.2,
            // 放宽输出预算至 6144（兼容带思考链的推理模型），并请求低思考深度与 json_object 约束
            max_tokens: 6144,
            json_object: true,
            effort: Some("low"),
            timeout: Some(std::time::Duration::from_secs(90)),
        },
        |_attempt_idx| {
            match verify_moments_dispatch_in(
                &app_attempt,
                table,
                &seg_ids_attempt,
                &frame_ids_attempt,
            ) {
                Ok(live_spec) if live_spec == spec_attempt => {
                    attempts_allowed.fetch_add(1, Ordering::SeqCst);
                    Ok(())
                }
                Ok(_) => {
                    let b = DispatchBlockReason::ModelUnavailable(
                        "动态 AI 模型配置已变更，已暂停本次发送".into(),
                    );
                    *pre_block.lock() = Some(b.clone());
                    Err(AppError::msg(b.message().to_string()))
                }
                Err(b) => {
                    *pre_block.lock() = Some(b.clone());
                    Err(AppError::msg(b.message().to_string()))
                }
            }
        },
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

    let mut comp = match completion {
        Ok(c) => c,
        Err(dispatch_err) => {
            let outcome = classify_stream_dispatch_error(
                dispatch_err,
                attempts_allowed.load(Ordering::SeqCst),
                pre_block.lock().take(),
            );
            match &outcome {
                SegmentRunOutcome::SkippedNoActivityOrPrivacy(m) => {
                    let _ = st.db.with(|c| {
                        mark_segment_skipped_in_table(c, table, segment_id, m, now_ms())?;
                        Ok(())
                    });
                    if matches!(table, SegmentTable::Main) {
                        let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("events"));
                    }
                }
                SegmentRunOutcome::RemoteOrParseFailed(msg) => {
                    let _ = st.db.with(|c| {
                        record_segment_failure_in_table(c, table, segment_id, msg, None, None, now_ms())?;
                        Ok(())
                    });
                    if matches!(table, SegmentTable::Main) {
                        let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("events"));
                    }
                }
                _ => {}
            }
            return outcome;
        }
    };

    let mut total_requests: i64 = 1;
    let mut total_elapsed_ms: i64 = comp.elapsed_ms as i64;
    let mut parsed_res = normalize_v2_result(&comp.text, &seg, &sent_frames, lang_code);

    // 若首次因思考过长被截断或未产出严格 JSON，自动发起 1 次纯文本轻量纠偏重试（不重传大图）
    if parsed_res.is_err() && !batch_rt().cancel.load(Ordering::Relaxed) {
        let draft_clip: String = if !comp.text.trim().is_empty() {
            comp.text.chars().take(1600).collect()
        } else {
            comp.reasoning.chars().take(1600).collect()
        };
        let repair_prompt = if english {
            format!(
                "Convert the following desktop activity notes into ONE valid JSON object strictly matching the schema. Do NOT output reasoning or markdown.\n\nLog:\n{}\n\nDraft notes:\n{}",
                user_prompt_for_retry, draft_clip
            )
        } else {
            format!(
                "请直接根据以下窗口日志与草稿，输出【唯一一个严格合法的 JSON 对象】（不要输出任何思考过程或 Markdown 围栏，所有字段必须用简体中文）：\n\n活动日志：\n{}\n\n参考草稿：\n{}",
                user_prompt_for_retry, draft_clip
            )
        };
        let repair_msgs = vec![Prepared {
            role: "user".into(),
            text: repair_prompt,
            images: Vec::new(),
        }];
        // 重试前再次复核动态授权、离线态与完整来源片段（含紧邻上一段，B5-1），并在每次 HTTP 尝试前带门禁（B1 / B2）
        if let Ok(retry_spec) = verify_moments_dispatch_in(app, table, &dispatch_segment_ids, &sent_frame_ids) {
            if let Ok(retry_prepared) = ai::prepare_explicit_stream(app, &retry_spec) {
                let app_r = app.clone();
                let seg_ids_r = dispatch_segment_ids.clone();
                let frame_ids_r = sent_frame_ids.clone();
                let spec_r = retry_spec.clone();
                if let Ok(retry_comp) = ai::execute_prepared_stream_gated(
                    &retry_prepared,
                    &system,
                    &repair_msgs,
                    CustomStreamOptions {
                        temperature: 0.1,
                        max_tokens: 3072,
                        json_object: true,
                        effort: Some("low"),
                        timeout: Some(std::time::Duration::from_secs(60)),
                    },
                    move |_| {
                        match verify_moments_dispatch_in(&app_r, table, &seg_ids_r, &frame_ids_r) {
                            Ok(live) if live == spec_r => Ok(()),
                            Ok(_) => Err(AppError::msg("动态 AI 模型配置已变更，已取消纠偏重试")),
                            Err(b) => Err(AppError::msg(b.message().to_string())),
                        }
                    },
                    |_| {},
                )
                .await
                {
                    total_requests += 1;
                    total_elapsed_ms += retry_comp.elapsed_ms as i64;
                    if let Ok(ok_v2) = normalize_v2_result(&retry_comp.text, &seg, &sent_frames, lang_code) {
                        comp = retry_comp;
                        parsed_res = Ok(ok_v2);
                    }
                }
            }
        }
    }

    let (v2_val, output_text, categories) = match parsed_res {
        Ok(ok) => ok,
        Err(parse_err) => {
            let truncated = matches!(comp.finish_reason.as_deref(), Some("length") | Some("max_tokens"))
                || (comp.text.trim().is_empty() && !comp.reasoning.trim().is_empty());
            let friendly = if truncated {
                if english {
                    "Model reasoning exhausted the token limit before producing JSON. Switch Moments to a fast non-reasoning vision model or retry.".to_string()
                } else {
                    "模型思考过程过长导致输出被截断，未生成结构化摘要（建议在「AI 设置」中为动态归纳改选快思考/非推理视觉模型，或点击重试）".to_string()
                }
            } else if english {
                format!("Structured summary validation failed: {parse_err}")
            } else {
                format!("模型未返回规范摘要（{parse_err}），已阻止写入脏卡片，请重试或更换视觉模型")
            };
            let _ = st.db.with(|c| {
                record_segment_failure_in_table(
                    c,
                    table,
                    segment_id,
                    &friendly,
                    Some(&comp.provider_name),
                    Some(&comp.model),
                    now_ms(),
                )?;
                Ok(())
            });
            if matches!(table, SegmentTable::Main) {
                let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("events"));
            }
            return SegmentRunOutcome::RemoteOrParseFailed(friendly);
        }
    };
    let structured_str = serde_json::to_string(&v2_val).unwrap_or_else(|_| "{}".into());
    let cats_str = serde_json::to_string(&categories).unwrap_or_else(|_| "[]".into());
    let usage = SegmentUsageSummary {
        requests: total_requests,
        input_chars,
        output_chars: comp.text.chars().count() as i64,
        elapsed_ms: total_elapsed_ms,
    };
    let usage_str = serde_json::to_string(&usage).unwrap_or_else(|_| "{}".into());

    let updated_rows = match st.db.with(|c| {
        let changed = c.execute(
            &format!(
                "UPDATE {tbl}
                 SET status = 'completed',
                     error = NULL,
                     retry_count = 0,
                     next_retry_at = 0,
                     ai_provider = ?1,
                     ai_model = ?2,
                     output_text = ?3,
                     structured_json = ?4,
                     categories_json = ?5,
                     usage_json = ?6,
                     updated_at = ?7
                 WHERE id = ?8"
            ),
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
        Ok(changed)
    }) {
        Ok(n) => n,
        Err(err) => {
            return SegmentRunOutcome::LocalFailure {
                message: format!("写入动态归纳结果到数据库失败：{err}"),
                abort_batch: true,
            };
        }
    };

    if updated_rows == 0 {
        return SegmentRunOutcome::TargetMissing("目标动态时段在归纳期间已被删除".into());
    }

    if matches!(table, SegmentTable::Main) {
        let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("events"));
    }

    // 可选向后语义合并（与 ScreenMemo `merge.ts` 对齐；调用方已在批次互斥锁内，不再重复加锁）
    if allow_merge && cfg.merge_enabled && !batch_rt().cancel.load(Ordering::Relaxed) {
        if let Ok(Some(merged_root_id)) =
            try_merge_with_previous_locked_in(app, table, segment_id, false).await
        {
            return SegmentRunOutcome::Completed(merged_root_id);
        }
    }

    SegmentRunOutcome::Completed(segment_id)
}
