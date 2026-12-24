//! 帧总量统计、环境抽样、问记忆检索与 OCR 质量统计。

use std::collections::HashMap;

use chrono::{Duration, Local, TimeZone};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};

use crate::error::AppResult;

use super::*;

/// 本机屏幕记忆总截帧数（供「在 N 帧记忆中找到 M 帧」视觉召回展示真实分母）。
pub fn count_total_frames(conn: &Connection) -> i64 {
    conn.query_row("SELECT COUNT(*) FROM sr_frames", [], |r| r.get::<_, i64>(0))
        .unwrap_or(0)
}

/// 按指定 ID 顺序批量拉取允许采集且 OCR 就绪的截帧（供跨历史分层采样与流式视觉召回共用）。
pub(crate) fn fetch_frames_by_ids_capture_only(
    conn: &Connection,
    ids: &[i64],
) -> AppResult<Vec<SrFrameItem>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut by_id = HashMap::with_capacity(ids.len());
    for chunk in ids.chunks(200) {
        let placeholders = vec!["?"; chunk.len()].join(",");
        let sql = format!(
            "SELECT f.id, f.ts_ms, f.session_id, f.app_id,
                    a.exe_key, a.display_name, a.icon_rel_path, a.dominant_color,
                    COALESCE(t.subwindow_name, ''), t.domain,
                    f.rel_path, f.width, f.height, f.bytes, f.ocr_text, f.redactions_json, f.kpm,
                    COALESCE(f.starred, 0), COALESCE(f.note, ''),
                    COALESCE(f.ocr_engine, 'system'), f.ocr_confidence, COALESCE(f.ocr_degraded, 0), f.ocr_upgraded_at,
                    COALESCE(f.ocr_status, 'legacy'), f.ocr_error, COALESCE(f.file_rev, 1)
             FROM sr_frames f
             JOIN sr_apps a ON a.id = f.app_id
             LEFT JOIN sr_title_dict t ON t.id = f.title_id
             WHERE f.id IN ({placeholders})
               AND a.privacy_mode = 'capture'
               AND COALESCE(f.ocr_status, 'legacy') IN ('done', 'legacy')"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(chunk.iter()), row_to_frame)?;
        for r in rows {
            let item = r?;
            by_id.insert(item.id, item);
        }
    }
    let mut out = Vec::with_capacity(by_id.len());
    for id in ids {
        if let Some(item) = by_id.remove(id) {
            out.push(item);
        }
    }
    Ok(out)
}

/// 跨全量历史分层采样多样化的背景截帧（排除已命中帧 ID），
/// 覆盖从最新到最早的不同日期/时段并主动错开相邻应用，供视觉记忆召回胶片卷动展示真实分布画面。
pub fn sample_ambient_frames(
    conn: &Connection,
    exclude_ids: &[i64],
    limit: usize,
) -> AppResult<Vec<SrFrameItem>> {
    let want = limit.clamp(1, 48);
    let excl: std::collections::HashSet<i64> = exclude_ids.iter().copied().collect();
    let mut stmt = conn.prepare(
        "SELECT f.id, f.ts_ms, f.app_id
         FROM sr_frames f
         JOIN sr_apps a ON a.id = f.app_id
         WHERE a.privacy_mode = 'capture'
           AND COALESCE(f.ocr_status, 'legacy') IN ('done', 'legacy')
         ORDER BY f.ts_ms DESC, f.id DESC",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?))
    })?;
    let mut pool: Vec<(i64, i64, i64)> = Vec::new();
    for r in rows {
        let row = r?;
        if !excl.contains(&row.0) {
            pool.push(row);
        }
    }
    if pool.is_empty() {
        return Ok(Vec::new());
    }
    let picked_ids: Vec<i64> = if pool.len() <= want {
        pool.into_iter().map(|(id, _, _)| id).collect()
    } else {
        let mut picked = Vec::with_capacity(want);
        let mut recent_apps: [Option<i64>; 2] = [None, None];
        let total = pool.len();
        for i in 0..want {
            let lo = (i * total) / want;
            let hi = (((i + 1) * total) / want).max(lo + 1).min(total);
            let slice = &pool[lo..hi];
            let chosen = slice
                .iter()
                .find(|(_, _, aid)| Some(*aid) != recent_apps[0] && Some(*aid) != recent_apps[1])
                .or_else(|| slice.iter().find(|(_, _, aid)| Some(*aid) != recent_apps[0]))
                .unwrap_or(&slice[0]);
            picked.push(chosen.0);
            recent_apps[1] = recent_apps[0];
            recent_apps[0] = Some(chosen.2);
        }
        picked
    };
    fetch_frames_by_ids_capture_only(conn, &picked_ids)
}

pub(crate) fn extract_recall_terms(question: &str) -> Vec<String> {
    const STOP: &[&str] = &[
        "帮我", "找一下", "找找", "查找", "搜索", "看看", "一下", "那个", "这个", "什么", "哪里",
        "在哪", "今天", "昨天", "刚才", "刚刚", "上午", "下午", "晚上", "照片", "图片", "画面",
        "截图", "屏幕", "记忆", "相关", "关于", "记录", "里面", "我的", "我们", "有没有",
        "find", "search", "show", "photos", "photo", "image", "screen", "screenshot", "the",
        "with", "from", "about", "today", "yesterday", "that", "this", "where", "what",
    ];
    let mut cleaned = question.to_string();
    for phrase in STOP {
        if phrase.chars().count() >= 2 && !phrase.is_ascii() {
            cleaned = cleaned.replace(phrase, " ");
        }
    }
    let mut out = Vec::new();
    for raw in cleaned.split(|c: char| {
        c.is_whitespace()
            || matches!(
                c,
                '，' | '。'
                    | '？'
                    | '！'
                    | '、'
                    | '：'
                    | '；'
                    | ','
                    | '.'
                    | '?'
                    | '!'
                    | ':'
                    | ';'
                    | '/'
                    | '"'
                    | '\''
                    | '（'
                    | '）'
                    | '('
                    | ')'
                    | '的'
                    | '了'
                    | '在'
                    | '里'
                    | '中'
                    | '把'
                    | '被'
                    | '给'
                    | '和'
                    | '与'
                    | '是'
                    | '有'
                    | '吗'
                    | '呢'
                    | '吧'
                    | '我'
                    | '你'
            )
    }) {
        let t = raw.trim();
        let low = t.to_ascii_lowercase();
        if t.chars().count() < 2 || STOP.contains(&low.as_str()) {
            continue;
        }
        if !out.iter().any(|x: &String| x.eq_ignore_ascii_case(t)) {
            out.push(t.to_string());
        }
        if out.len() >= 5 {
            break;
        }
    }
    out
}

/// 对话式问历史（纯本地 FTS5 帧 + 活动片段双路检索，无网络/未配 AI 模型时照样秒答并附溯源缩略图）。
pub fn answer_memory_question(
    conn: &Connection,
    question: &str,
    day_key: Option<&str>,
) -> AppResult<AskMemoryReply> {
    let total_frames = count_total_frames(conn);
    let q = question.trim();
    if q.is_empty() {
        return Ok(AskMemoryReply {
            answer_md: "请输入想回溯的关键词、文件名、网站或应用名。".into(),
            matched_frames: Vec::new(),
            matched_sessions: Vec::new(),
            mode: "local-fts".into(),
            total_frames,
            ambient_frames: sample_ambient_frames(conn, &[], 12).unwrap_or_default(),
        });
    }

    let mut frames = search_frames_fts(conn, q, None, None, false, 12)?;
    let terms = extract_recall_terms(q);
    if frames.is_empty() && !terms.is_empty() {
        let mut seen = std::collections::HashSet::new();
        for term in &terms {
            if let Ok(hits) = search_frames_fts(conn, term, None, None, false, 8) {
                for h in hits {
                    if seen.insert(h.id) {
                        frames.push(h);
                    }
                    if frames.len() >= 12 {
                        break;
                    }
                }
            }
            if frames.len() >= 12 {
                break;
            }
        }
    }

    let end_day = day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(today_day_key);
    let end_date = parse_day_key(&end_day)?;
    let start_date = end_date - Duration::days(6);
    let (lo, _) = local_day_bounds(&start_date.format("%Y-%m-%d").to_string())?;
    let (_, hi) = local_day_bounds(&end_day)?;

    let q_low = q.to_ascii_lowercase();
    let lower_terms: Vec<String> = terms.iter().map(|t| t.to_ascii_lowercase()).collect();
    let sessions: Vec<SrSessionItem> = load_sessions_in_range(conn, lo, hi)?
        .into_iter()
        .filter(|s| {
            let matches_one = |needle: &str| {
                s.app_name.to_ascii_lowercase().contains(needle)
                    || s.subwindow_name.to_ascii_lowercase().contains(needle)
                    || s.raw_title.to_ascii_lowercase().contains(needle)
                    || s.domain
                        .as_deref()
                        .is_some_and(|d| d.to_ascii_lowercase().contains(needle))
                    || s.manual_note
                        .as_deref()
                        .is_some_and(|n| n.to_ascii_lowercase().contains(needle))
            };
            matches_one(&q_low) || lower_terms.iter().any(|t| matches_one(t))
        })
        .rev()
        .take(12)
        .collect();

    // 若 FTS 未直接命中但会话窗口已命中，补充对应时间窗内的真实截帧
    if frames.is_empty() && !sessions.is_empty() {
        let mut seen = std::collections::HashSet::new();
        for s in sessions.iter().take(4) {
            if let Ok(sframes) = list_frames_in_range(conn, s.start_ms, s.end_ms, s.app_id, 3) {
                for f in sframes {
                    if seen.insert(f.id) {
                        frames.push(f);
                    }
                    if frames.len() >= 8 {
                        break;
                    }
                }
            }
            if frames.len() >= 8 {
                break;
            }
        }
    }

    let exclude_ids: Vec<i64> = frames.iter().map(|f| f.id).collect();
    let ambient_frames = sample_ambient_frames(conn, &exclude_ids, 24).unwrap_or_default();

    let mut md = String::new();
    if frames.is_empty() && sessions.is_empty() {
        md.push_str(&format!("在 {total_frames} 帧本地记忆中未检索到与「**{q}**」直接匹配的画面或窗口记录。可以尝试换一个应用名、域名或更简短的关键词。"));
    } else {
        md.push_str(&format!(
            "在 **{total_frames}** 帧本机屏幕记忆中检索到 **{}** 帧相关画面与 **{}** 条窗口片段：\n\n",
            frames.len(),
            sessions.len()
        ));
        for s in sessions.iter().take(5) {
            let when = Local
                .timestamp_millis_opt(s.start_ms)
                .earliest()
                .map(|d| d.format("%m-%d %H:%M").to_string())
                .unwrap_or_default();
            let mins = (s.duration_ms / 60_000).max(1);
            md.push_str(&format!(
                "- `{when}` **{}** · {}（约 {} 分钟）\n",
                s.app_name,
                if s.subwindow_name.is_empty() {
                    "—"
                } else {
                    s.subwindow_name.as_str()
                },
                mins
            ));
        }
    }

    Ok(AskMemoryReply {
        answer_md: md,
        matched_frames: frames,
        matched_sessions: sessions,
        mode: "local-fts".into(),
        total_frames,
        ambient_frames,
    })
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrDayQualityStats {
    pub day_key: String,
    pub total_frames: i64,
    pub text_frames: i64,
    pub high_conf_frames: i64,
    pub upgraded_frames: i64,
    pub low_conf_frames: i64,
}

/// 统计指定日期截帧的 OCR 可信度与升级覆盖概况（供设置页「AI 与识别」三环仪表盘使用）。
pub fn query_day_ocr_quality_stats(
    conn: &Connection,
    day_key: &str,
    low_conf_threshold: f64,
) -> AppResult<OcrDayQualityStats> {
    let (day_start_ms, day_end_ms) = local_day_bounds(day_key)?;
    let threshold = low_conf_threshold.clamp(0.4, 0.95);
    let (total_frames, text_frames, high_conf_frames, upgraded_frames, low_conf_frames): (
        i64,
        i64,
        i64,
        i64,
        i64,
    ) = conn.query_row(
        "SELECT
            COUNT(*),
            COALESCE(SUM(CASE WHEN TRIM(COALESCE(ocr_text, '')) <> '' THEN 1 ELSE 0 END), 0),
            COALESCE(SUM(CASE WHEN TRIM(COALESCE(ocr_text, '')) <> '' AND COALESCE(ocr_degraded, 0) = 0 AND COALESCE(ocr_confidence, 0) >= 0.85 THEN 1 ELSE 0 END), 0),
            COALESCE(SUM(CASE WHEN ocr_upgraded_at IS NOT NULL THEN 1 ELSE 0 END), 0),
            COALESCE(SUM(CASE WHEN TRIM(COALESCE(ocr_text, '')) <> '' AND (COALESCE(ocr_degraded, 0) = 1 OR COALESCE(ocr_confidence, 0) < ?3) THEN 1 ELSE 0 END), 0)
         FROM sr_frames
         WHERE ts_ms >= ?1 AND ts_ms < ?2",
        params![day_start_ms, day_end_ms, threshold],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
    )?;
    Ok(OcrDayQualityStats {
        day_key: day_key.to_string(),
        total_frames,
        text_frames,
        high_conf_frames,
        upgraded_frames,
        low_conf_frames,
    })
}

