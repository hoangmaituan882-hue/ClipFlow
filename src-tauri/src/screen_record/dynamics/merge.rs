//! 同日相邻分段向后语义合并（持锁与外部入口）。

use std::collections::HashSet;

use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

use crate::ai::{self, CustomStreamOptions, Prepared};
use crate::error::{AppError, AppResult};
use crate::events;
use crate::state::state;
use crate::storage::now_ms;

use super::*;

/// 强制或自动将 `segment_id` 尝试向紧邻的同日前一段已归纳根段合并（对外入口：获取 `DYNAMICS_MUTATION_LOCK` 防止与批次竞争，P1-12 / D5）。
pub async fn try_merge_with_previous(
    app: &AppHandle,
    segment_id: i64,
    forced: bool,
) -> AppResult<Option<i64>> {
    let _lock = if forced {
        match dynamics_mutation_lock().try_lock() {
            Ok(g) => g,
            Err(_) => {
                return Err(AppError::msg(
                    "当前有动态归纳任务正在运行，请等待完成或取消后再执行合并",
                ));
            }
        }
    } else {
        dynamics_mutation_lock().lock().await
    };
    try_merge_with_previous_locked_in(app, SegmentTable::Main, segment_id, forced).await
}

/// 同日合并资格与完整样本合并辅助（供 `try_merge_with_previous_locked_in` 与单测直接复用，P1-12 / D5）。
pub(super) fn can_merge_same_day(prev_day_key: &str, curr_day_key: &str) -> bool {
    !prev_day_key.is_empty() && prev_day_key == curr_day_key
}

/// 在已持有 `DYNAMICS_MUTATION_LOCK` 的上下文中执行向后语义合并（支持主表或版本化重建暂存表，B3 / B4）。
pub(super) async fn try_merge_with_previous_locked_in(
    app: &AppHandle,
    table: SegmentTable<'_>,
    segment_id: i64,
    forced: bool,
) -> AppResult<Option<i64>> {
    let st = state(app);
    let settings_all = st.settings();
    let cfg = settings_all.screen_record;
    let tbl = table.table_name();
    if settings_all.general.offline_mode || !cfg.allow_ai_moments {
        return Err(AppError::msg("动态 AI 归纳未授权或处于离线模式"));
    }
    if effective_moments_model_spec(app).is_none() {
        return Err(AppError::msg("未配置可用 AI 模型"));
    }

    let pair = st.db.with(|c| {
        let Some(curr) = read_segment_row_from_table(c, table, segment_id)? else {
            return Ok(None);
        };
        if curr.status != "completed" {
            return Ok(None);
        }
        let curr_meta: Option<(String, Option<i64>)> = c
            .query_row(
                &format!("SELECT apps_json, merged_into_id FROM {tbl} WHERE id = ?1"),
                [segment_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((curr_apps_json, curr_merged_into)) = curr_meta else {
            return Ok(None);
        };
        if curr_merged_into.unwrap_or(0) > 0 {
            return Ok(None);
        }
        if !segment_is_capture_clean(c, curr.start_ms, curr.end_ms, &curr_apps_json) {
            return Ok(None);
        }
        // D5 / P1-12：严格限定同日（`day_key = ?3`），默认绝不跨日合并
        let prev_row: Option<(i64, i64, i64, String, String)> = match table {
            SegmentTable::Main => c
                .query_row(
                    "SELECT id, start_ms, end_ms, apps_json, day_key FROM sr_segments
                     WHERE id <> ?1 AND status = 'completed'
                       AND day_key = ?3
                       AND (merged_into_id IS NULL OR merged_into_id <= 0)
                       AND start_ms < ?2
                     ORDER BY start_ms DESC LIMIT 1",
                    params![segment_id, curr.start_ms, curr.day_key],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
                )
                .optional()?,
            SegmentTable::Staging(bid) => c
                .query_row(
                    "SELECT id, start_ms, end_ms, apps_json, day_key FROM sr_segments_staging
                     WHERE batch_id = ?4 AND id <> ?1 AND status = 'completed'
                       AND day_key = ?3
                       AND (merged_into_id IS NULL OR merged_into_id <= 0)
                       AND start_ms < ?2
                     ORDER BY start_ms DESC LIMIT 1",
                    params![segment_id, curr.start_ms, curr.day_key, bid],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
                )
                .optional()?,
        };
        let Some((pid, ps, pe, papps, pday)) = prev_row else {
            return Ok(None);
        };
        if !can_merge_same_day(&pday, &curr.day_key) {
            return Ok(None);
        }
        if !segment_is_capture_clean(c, ps, pe, &papps) {
            return Ok(None);
        }
        let Some(prev) = read_segment_row_from_table(c, table, pid)? else {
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
                    &format!("UPDATE {tbl} SET merge_attempted = 1 WHERE id = ?1"),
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

    let english = crate::i18n::english();
    if !forced {
        let judge_sys = if english {
            r#"Decide if two consecutive desktop activity segments belong to the SAME continuous work/browsing task. Output strict JSON only (no reasoning): {"same_event": true/false, "reason": "one short sentence in English"}."#
        } else {
            r#"判断两段连续的电脑活动是否属于同一项连续任务。只输出严格合法的 JSON（不要输出思考过程），且 reason 使用简短中文：{"same_event": true/false, "reason": "一句简短中文理由"}。"#
        };
        let judge_user = if english {
            format!(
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
            )
        } else {
            format!(
                "前一段（{} – {}）：\n标题：{}\n摘要：{}\n\n后一段（{} – {}，间隔 {} 秒）：\n标题：{}\n摘要：{}",
                fmt_hm_local(prev.start_ms),
                fmt_hm_local(prev.end_ms),
                prev_title,
                prev_summary,
                fmt_hm_local(curr.start_ms),
                fmt_hm_local(curr.end_ms),
                gap_ms / 1000,
                curr_title,
                curr_summary
            )
        };
        let judge_msg = vec![Prepared {
            role: "user".into(),
            text: judge_user,
            images: Vec::new(),
        }];
        // 发起合并判定请求前实时复核授权与两段来源资格（B5），并在每次 HTTP 重试前门禁校验（B1 / B2）
        let judge_spec = verify_moments_dispatch_in(app, table, &[prev.id, curr.id], &[])
            .map_err(|b| AppError::msg(b.message()))?;
        let app_j = app.clone();
        let judge_ids = [prev.id, curr.id];
        let judge_spec_g = judge_spec.clone();
        let judge_res = ai::stream_explicit_opts_gated(
            app,
            &judge_spec,
            judge_sys,
            &judge_msg,
            CustomStreamOptions {
                temperature: 0.0,
                max_tokens: 1024,
                json_object: true,
                effort: Some("low"),
                timeout: Some(std::time::Duration::from_secs(45)),
            },
            move |_| {
                match verify_moments_dispatch_in(&app_j, table, &judge_ids, &[]) {
                    Ok(live) if live == judge_spec_g => Ok(()),
                    Ok(_) => Err(AppError::msg("动态 AI 模型配置已变更，已取消合并判定")),
                    Err(b) => Err(AppError::msg(b.message().to_string())),
                }
            },
            |_| {},
        )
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
                    &format!("UPDATE {tbl} SET merge_attempted = 1, merge_decision_reason = ?1 WHERE id = ?2"),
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

    let merge_sys = if english {
        r#"Combine these consecutive parts of the same desktop activity into ONE concise factual summary. Output strict JSON only (no reasoning): {"title": "concise title", "overall_summary": "2-3 crisp sentences covering the full arc"}."#
    } else {
        r#"请将同一项连续电脑活动的多个相邻片段合成为一段精炼客观的简体中文总结。只输出严格合法 JSON（不要输出思考过程）：{"title": "6～18 字简洁中文标题", "overall_summary": "2～3 句平实中文摘要，覆盖完整过程"}。"#
    };
    let merge_msg = vec![Prepared {
        role: "user".into(),
        text: orig_digest,
        images: Vec::new(),
    }];
    // 发起二阶段正式合并请求前再次实时复核授权与两段来源资格（B5），并在每次 HTTP 重试前门禁校验（B1 / B2）
    let merge_spec = verify_moments_dispatch_in(app, table, &[prev.id, curr.id], &[])
        .map_err(|b| AppError::msg(b.message()))?;
    let app_m = app.clone();
    let merge_ids = [prev.id, curr.id];
    let merge_spec_g = merge_spec.clone();
    let merge_comp = ai::stream_explicit_opts_gated(
        app,
        &merge_spec,
        merge_sys,
        &merge_msg,
        CustomStreamOptions {
            temperature: 0.2,
            max_tokens: 2048,
            json_object: true,
            effort: Some("low"),
            timeout: Some(std::time::Duration::from_secs(60)),
        },
        move |_| {
            match verify_moments_dispatch_in(&app_m, table, &merge_ids, &[]) {
                Ok(live) if live == merge_spec_g => Ok(()),
                Ok(_) => Err(AppError::msg("动态 AI 模型配置已变更，已取消合并生成")),
                Err(b) => Err(AppError::msg(b.message().to_string())),
            }
        },
        |_| {},
    )
    .await?;
    let merged_text_obj = extract_json_object(&merge_comp.text).unwrap_or_else(|| json!({}));

    let merged_title = merged_text_obj["title"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !is_malformed_summary_text(s))
        .unwrap_or(prev_title)
        .to_string();
    let merged_summary = merged_text_obj["overall_summary"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !is_malformed_summary_text(s))
        .unwrap_or(prev_summary)
        .to_string();

    let new_end = prev.end_ms.max(curr.end_ms);

    // 合并步骤、实体、要点、敏感操作、类别、代表帧（步骤严格按时间排序并钳制在合并区间内）
    let mut steps = prev_v2["steps"].as_array().cloned().unwrap_or_default();
    steps.extend(curr_v2["steps"].as_array().cloned().unwrap_or_default());
    for st_item in &mut steps {
        let s0 = st_item["start_ms"]
            .as_i64()
            .unwrap_or(prev.start_ms)
            .clamp(prev.start_ms, new_end);
        let s1 = st_item["end_ms"]
            .as_i64()
            .unwrap_or(s0)
            .clamp(s0, new_end);
        st_item["start_ms"] = json!(s0);
        st_item["end_ms"] = json!(s1);
    }
    steps.sort_by_key(|s| s["start_ms"].as_i64().unwrap_or(prev.start_ms));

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

    let output_text = format!("{merged_title}\n\n{merged_summary}");
    let structured_str = serde_json::to_string(&merged_v2).unwrap_or_else(|_| "{}".into());
    let cats_str = serde_json::to_string(&categories).unwrap_or_else(|_| "[]".into());

    st.db.with(|c| {
        let tx = c.unchecked_transaction()?;
        // 核验父子两段均仍为未合并同日根段，杜绝并发竞态或跨日脏合并（P1-12 / D5）
        let prev_state: Option<(String, String, Option<i64>)> = tx
            .query_row(
                &format!("SELECT day_key, samples_json, merged_into_id FROM {tbl} WHERE id = ?1"),
                [prev.id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let curr_state: Option<(String, String, Option<i64>)> = tx
            .query_row(
                &format!("SELECT day_key, samples_json, merged_into_id FROM {tbl} WHERE id = ?1"),
                [curr.id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let (Some((p_day, p_samples_raw, p_merged)), Some((c_day, c_samples_raw, c_merged))) =
            (prev_state, curr_state)
        else {
            return Err(AppError::msg("待合并动态时段已被删除，已中止合并"));
        };
        if p_merged.unwrap_or(0) > 0 || c_merged.unwrap_or(0) > 0 {
            return Err(AppError::msg("待合并动态时段状态已变更，已中止合并"));
        }
        if !can_merge_same_day(&p_day, &c_day) {
            return Err(AppError::msg("默认不支持跨日动态合并"));
        }

        let (apps, titles, fc) = compute_window_activity(&tx, prev.start_ms, new_end)?;
        let apps_json = serde_json::to_string(&apps).unwrap_or_else(|_| "[]".into());
        let titles_json = serde_json::to_string(&titles).unwrap_or_else(|_| "[]".into());

        // 从源段完整 `samples_json` 合并并保留 v2 证据帧引用，不再截断为界面 20 帧子集（P1-12）
        let mut s_ids: Vec<i64> = serde_json::from_str(&p_samples_raw).unwrap_or_default();
        let curr_raw_ids: Vec<i64> = serde_json::from_str(&c_samples_raw).unwrap_or_default();
        for fid in curr_raw_ids {
            if !s_ids.contains(&fid) {
                s_ids.push(fid);
            }
        }
        if let Some(arr) = merged_v2["frames"].as_array() {
            for item in arr {
                if let Some(fid) = item["frame"].as_str().and_then(|s| s.parse::<i64>().ok()) {
                    if !s_ids.contains(&fid) {
                        s_ids.push(fid);
                    }
                }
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
        let ts = now_ms();

        tx.execute(
            &format!(
                "UPDATE {tbl}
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
                 WHERE id = ?14"
            ),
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
                ts,
                prev.id
            ],
        )?;
        tx.execute(
            &format!("UPDATE {tbl} SET merged_into_id = ?1, updated_at = ?2 WHERE id = ?3"),
            params![prev.id, ts, curr.id],
        )?;
        tx.commit()?;
        Ok(())
    })?;

    if matches!(table, SegmentTable::Main) {
        let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("events"));
    }
    Ok(Some(prev.id))
}

