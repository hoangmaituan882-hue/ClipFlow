use std::collections::{BTreeMap, HashMap};

use chrono::Local;
use rusqlite::Connection;

use crate::error::{AppError, AppResult};
use crate::platform;
use crate::storage::screen_record::{self as repo, SrFrameItem, SrSessionItem};

use super::*;

// ───────────────────────── Resume 主题现场唤回面板（1:1 Screencap ResumePalette） ─────────────────────────

struct ResumeCoverSeed {
    session_ids: Vec<i64>,
    session_ends: Vec<(i64, i64)>,
    start_ms: i64,
    end_ms: i64,
    exe_key: String,
    domain: Option<String>,
}

/// 轻量扫描近 7 天会话聚合唤回列表（零 `sr_frames` / `ocr_text` 全表扫描），再按需给可见行懒取 1 张封面。
fn collect_resume_rows(
    conn: &Connection,
    end_day_key: &str,
    current_exe_key: Option<&str>,
) -> AppResult<Vec<(SimpleResumeRow, Vec<ResumeCoverSeed>)>> {
    let cur_exe = current_exe_key
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let prefs = load_prefs(conn);
    let catalog = load_catalog_meta(conn);
    let (range_start_ms, range_end_ms) = resolve_scope_bounds_ms(end_day_key, 7)?;
    let sessions = repo::load_sessions_in_range(conn, range_start_ms, range_end_ms)?;

    let mut by_day: BTreeMap<String, Vec<SrSessionItem>> = BTreeMap::new();
    for s in sessions {
        by_day
            .entry(ms_to_day_key(s.start_ms))
            .or_default()
            .push(s);
    }

    let empty_frames: Vec<SrFrameItem> = Vec::new();
    let empty_index = FrameIndex::build(&empty_frames);
    let mut map: HashMap<
        String,
        (
            SimpleResumeRow,
            HashMap<String, SimpleResumePlace>,
            Vec<ResumeCoverSeed>,
        ),
    > = HashMap::new();

    for (_dk, day_sessions) in by_day {
        let day_session_ends: HashMap<i64, i64> =
            day_sessions.iter().map(|s| (s.id, s.end_ms)).collect();
        let (day_moments, _) = build_day_moments(&day_sessions, &empty_index, &catalog, &prefs);
        for m in day_moments {
            let entry = map.entry(m.thread_key.clone()).or_insert_with(|| {
                let left_off = if m.title.eq_ignore_ascii_case(&m.thread_name) {
                    String::new()
                } else {
                    m.title.clone()
                };
                (
                    SimpleResumeRow {
                        thread_key: m.thread_key.clone(),
                        name: m.thread_name.clone(),
                        color_index: m.color_index,
                        left_off,
                        last_seen_ms: m.end_ms,
                        icon_rel_path: m.app_icon.clone(),
                        is_current: false,
                        preview: None,
                        places: Vec::new(),
                    },
                    HashMap::new(),
                    Vec::new(),
                )
            });

            if m.end_ms >= entry.0.last_seen_ms {
                entry.0.last_seen_ms = m.end_ms;
                if !m.title.trim().is_empty() && !m.title.eq_ignore_ascii_case(&entry.0.name) {
                    entry.0.left_off = m.title.clone();
                }
            }
            if entry.0.icon_rel_path.is_none() && m.app_icon.is_some() {
                entry.0.icon_rel_path = m.app_icon.clone();
            }

            let dom = m.domain.as_deref().map(clean_host).filter(|d| !d.is_empty());
            let (pkey, kind, label) = if let Some(ref d) = dom {
                (format!("site:{d}"), "site".to_string(), d.clone())
            } else {
                let ek = m.exe_key.trim().to_ascii_lowercase();
                (format!("app:{ek}"), "app".to_string(), m.app_name.clone())
            };
            let pl = entry.1.entry(pkey).or_insert_with(|| SimpleResumePlace {
                label,
                kind,
                app_name: m.app_name.clone(),
                app_icon: m.app_icon.clone(),
                domain: dom.clone(),
                exe_key: m.exe_key.clone(),
                exe_path: m.exe_path.clone(),
                duration_ms: 0,
            });
            pl.duration_ms += m.duration_ms;
            if pl.app_icon.is_none() && m.app_icon.is_some() {
                pl.app_icon = m.app_icon.clone();
            }
            if pl.exe_path.is_none() && m.exe_path.is_some() {
                pl.exe_path = m.exe_path.clone();
            }

            let sess_ends: Vec<(i64, i64)> = m
                .session_ids
                .iter()
                .filter_map(|sid| day_session_ends.get(sid).map(|&end| (*sid, end)))
                .collect();
            entry.2.push(ResumeCoverSeed {
                session_ids: m.session_ids,
                session_ends: sess_ends,
                start_ms: m.start_ms,
                end_ms: m.end_ms,
                exe_key: m.exe_key,
                domain: dom,
            });
            entry.2.sort_by(|a, b| b.end_ms.cmp(&a.end_ms));
            entry.2.truncate(2);
        }
    }

    let mut rows: Vec<(SimpleResumeRow, Vec<ResumeCoverSeed>)> = map
        .into_values()
        .map(|(mut row, places_map, seeds)| {
            let mut places: Vec<SimpleResumePlace> = places_map.into_values().collect();
            places.sort_by(|a, b| b.duration_ms.cmp(&a.duration_ms));
            places.truncate(8);
            row.places = places;
            (row, seeds)
        })
        .filter(|(r, _)| !r.places.is_empty())
        .collect();

    rows.sort_by(|a, b| b.0.last_seen_ms.cmp(&a.0.last_seen_ms));

    // 对齐 Screencap ResumePalette.swift：把当前正在用的主题放到最底，回车即可一键切回上一项被打断的工作
    if let Some(ref cur) = cur_exe {
        if let Some(idx) = rows.iter().position(|(r, _)| {
            r.places
                .iter()
                .any(|p| p.exe_key.eq_ignore_ascii_case(cur))
        }) {
            let mut active_row = rows.remove(idx);
            active_row.0.is_current = true;
            rows.push(active_row);
        }
    }
    rows.truncate(24);
    Ok(rows)
}

pub fn query_resume_palette(
    conn: &Connection,
    end_day_key: &str,
    current_exe_key: Option<&str>,
) -> AppResult<SimpleResumePayload> {
    let items = collect_resume_rows(conn, end_day_key, current_exe_key)?;
    let mut rows = Vec::with_capacity(items.len());
    for (mut row, seeds) in items {
        for seed in &seeds {
            if let Some(cover) = pick_cover_for_window(
                conn,
                &seed.session_ids,
                &seed.session_ends,
                seed.start_ms,
                seed.end_ms,
                &seed.exe_key,
                &row.thread_key,
                seed.domain.as_deref(),
            ) {
                row.preview = Some(cover);
                break;
            }
        }
        rows.push(row);
    }

    Ok(SimpleResumePayload {
        now_ms: Local::now().timestamp_millis(),
        rows,
    })
}

/// 仅在数据库锁内解析待唤回的目标列表（零截帧读取、零外部进程调用），释放锁后再由 `execute_resume_targets` 唤起应用/网页。
pub fn resolve_resume_targets(
    conn: &Connection,
    end_day_key: &str,
    thread_key: &str,
    single_place_index: Option<usize>,
) -> AppResult<(String, Vec<SimpleResumePlace>)> {
    let items = collect_resume_rows(conn, end_day_key, None)?;
    let (row, _) = items
        .into_iter()
        .find(|(r, _)| r.thread_key == thread_key)
        .ok_or_else(|| AppError::msg("未找到可唤回的工作主题"))?;

    let targets: Vec<SimpleResumePlace> = if let Some(idx) = single_place_index {
        row.places.get(idx).cloned().into_iter().collect()
    } else {
        row.places.into_iter().take(3).collect()
    };
    Ok((row.name, targets))
}

pub fn execute_resume_targets(
    app: &tauri::AppHandle,
    thread_name: String,
    targets: &[SimpleResumePlace],
) -> SimpleResumeOutcome {
    let mut opened = Vec::new();
    let mut failed = Vec::new();
    for pl in targets {
        if let Some(ref dom) = pl.domain {
            match open_place(app, Some(dom), None) {
                Ok(()) => opened.push(pl.label.clone()),
                Err(e) => failed.push(format!("{} ({e})", pl.label)),
            }
            continue;
        }
        let ek = pl.exe_key.trim();
        if !ek.is_empty() && platform::focus_window_by_exe(ek) {
            opened.push(pl.label.clone());
            continue;
        }
        match open_place(app, None, pl.exe_path.as_deref()) {
            Ok(()) => opened.push(pl.label.clone()),
            Err(e) => failed.push(format!("{} ({e})", pl.label)),
        }
    }

    SimpleResumeOutcome {
        thread_name,
        opened,
        failed,
    }
}

/// 可选 AI 一句话今日大标题润色（复用 ClipFlow 已有 AI 通道，成功后写入 `kv` 缓存；无模型或离线时报错提示并保持原规则标题）。
pub async fn polish_day_headline(app: &tauri::AppHandle, day_key: &str) -> AppResult<String> {
    let st = crate::state::state(app);
    let settings = st.settings();
    if settings.general.offline_mode {
        return Err(AppError::msg("当前处于离线模式，无法使用 AI 润色今日标题"));
    }

    let summary_lines: Vec<String> = st.db.with(|c| {
        let day = query_day(c, day_key)?;
        if day.threads.is_empty() {
            return Err(AppError::msg("这一天暂无足够活动可供提炼标题"));
        }
        Ok(day
            .threads
            .iter()
            .take(5)
            .map(|t| {
                let mins = (t.duration_ms / 60_000).max(1);
                let sample_titles: Vec<&str> =
                    t.moments.iter().take(2).map(|m| m.title.as_str()).collect();
                format!("- {} ({}分钟): {}", t.name, mins, sample_titles.join(" / "))
            })
            .collect())
    })?;

    // 优先使用屏幕时间专属模型（动态/对话），未指定时回退主 AI 默认模型或任意已启用模型
    let wanted = [
        settings.screen_record.moments_model.as_str(),
        settings.screen_record.chat_model.as_str(),
        settings.ai.default_model.as_str(),
    ]
    .into_iter()
    .map(str::trim)
    .find(|s| !s.is_empty());
    let (pid, _, mname) = crate::ai::resolve_model_info(app, wanted)
        .or_else(|| crate::ai::resolve_model_info(app, None))
        .ok_or_else(|| AppError::msg("未配置可用的 AI 模型，请在主设置「AI 对话」中添加模型"))?;
    let model_spec = format!("{pid}/{mname}");
    let prepared = crate::ai::prepare_explicit_stream(app, &model_spec)?;
    let english = crate::i18n::english();
    let system = if english {
        "Write one concise editorial headline (max 9 words, no quotes, no trailing period) summarizing the user's day from their top threads, like Screencap (e.g. 'SwiftUI, a Kyoto plan and the Rust book')."
    } else {
        "根据用户今天的主要工作主题，提炼一句像 Screencap 一样克制自然的今日大标题（10~22个汉字，不要引号、不要句号、不要AI腔调，例如「打磨简洁模式、调试时间轴与翻阅白板方案」）。"
    };
    let user_msg = format!(
        "Date: {day_key}\nTop threads:\n{}",
        summary_lines.join("\n")
    );
    let messages = vec![crate::ai::Prepared {
        role: "user".into(),
        text: user_msg,
        images: Vec::new(),
    }];

    let mut raw = String::new();
    let app_gate = app.clone();
    crate::ai::execute_prepared_stream_gated_typed(
        &prepared,
        system,
        &messages,
        crate::ai::CustomStreamOptions {
            temperature: 0.35,
            max_tokens: 160,
            json_object: false,
            effort: Some("low"),
            timeout: Some(std::time::Duration::from_secs(30)),
        },
        move |_| {
            if crate::state::state(&app_gate).settings().general.offline_mode {
                Err(AppError::msg("已切换离线模式"))
            } else {
                Ok(())
            }
        },
        |piece| {
            if let crate::ai::Piece::Text(delta) = piece {
                raw.push_str(delta);
            }
        },
    )
    .await
    .map_err(|e| AppError::msg(format!("AI 润色大标题失败：{}", e.into_app_error())))?;

    let cleaned = raw
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("")
        .trim_matches(|c| matches!(c, '"' | '\'' | '「' | '」' | '《' | '》' | '。' | '.'))
        .trim();
    if cleaned.is_empty() {
        return Err(AppError::msg("AI 未返回有效标题"));
    }
    let final_headline = truncate_chars(cleaned, 36);
    st.db.with(|c| save_ai_headline(c, day_key, &final_headline))?;
    Ok(final_headline)
}

