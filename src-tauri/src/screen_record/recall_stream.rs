//! ClipFlow「视觉记忆召回」真实跨历史流式检索器（Tauri Channel 逐段推送）。
//!
//! 解决单次阻塞检索缺少真实检索过程反馈的问题：
//! - 严格遵循隐私与 OCR 就绪门禁：`a.privacy_mode = 'capture'` 且 `COALESCE(f.ocr_status, 'legacy') IN ('done', 'legacy')`；
//! - 将本机全量合法截帧按真实时间分布划分为若干不重叠时间片（从最近回溯至更早历史）；
//! - 逐片执行真实的跨应用采样（用于胶片卷动）与真实 FTS5 / 关键词 / 会话标题线索检索，实时通过 Channel 推送进度、当前时间片游标、采样画面与新发现线索；
//! - 支持通过 `run_id` 随时取消上一轮检索，避免用户连续提问或关闭弹窗时浪费 SQLite I/O。

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};

use chrono::{Local, TimeZone};
use parking_lot::Mutex;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::AppHandle;

use crate::error::AppResult;
use crate::state::state;
use crate::storage::screen_record::{
    self as repo, AskMemoryReply, SrFrameItem, SrSessionItem,
};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecallClueHit {
    pub frame: SrFrameItem,
    pub clue: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum RecallStreamEvent {
    #[serde(rename_all = "camelCase")]
    Init {
        run_id: String,
        total_frames: i64,
        eligible_frames: i64,
        search_terms: Vec<String>,
        slice_total: usize,
        corpus_start_ms: Option<i64>,
        corpus_end_ms: Option<i64>,
    },
    #[serde(rename_all = "camelCase")]
    Batch {
        run_id: String,
        slice_index: usize,
        slice_total: usize,
        slice_label: String,
        slice_start_ms: i64,
        slice_end_ms: i64,
        scanned_frames: i64,
        total_frames: i64,
        probe_frames: Vec<SrFrameItem>,
        new_matches: Vec<RecallClueHit>,
    },
    #[serde(rename_all = "camelCase")]
    Done {
        run_id: String,
        reply: AskMemoryReply,
        match_clues: HashMap<i64, String>,
    },
}

struct ActiveStreamRegistry {
    by_id: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

fn registry() -> &'static ActiveStreamRegistry {
    static REG: OnceLock<ActiveStreamRegistry> = OnceLock::new();
    REG.get_or_init(|| ActiveStreamRegistry {
        by_id: Mutex::new(HashMap::new()),
    })
}

fn register_run(run_id: &str) -> Arc<AtomicBool> {
    let flag = Arc::new(AtomicBool::new(false));
    let mut map = registry().by_id.lock();
    if let Some(prev) = map.insert(run_id.to_string(), Arc::clone(&flag)) {
        prev.store(true, Ordering::Relaxed);
    }
    flag
}

fn finish_run(run_id: &str, flag: &Arc<AtomicBool>) {
    let mut map = registry().by_id.lock();
    if let Some(cur) = map.get(run_id) {
        if Arc::ptr_eq(cur, flag) {
            map.remove(run_id);
        }
    }
}

pub fn cancel_recall_stream(run_id: &str) {
    let map = registry().by_id.lock();
    if let Some(flag) = map.get(run_id) {
        flag.store(true, Ordering::Relaxed);
    }
}

/// 按真实合法截帧规模确定分片数量：小语料绝不人为凑片，大语料按时间自然切分。
fn choose_slice_count(eligible_len: usize) -> usize {
    match eligible_len {
        0 => 0,
        1..=18 => 1,
        19..=60 => 2,
        61..=160 => 3,
        161..=420 => 4,
        421..=1200 => 5,
        _ => 6,
    }
}

/// 在给定时间片内选出跨应用多样化的真实采样帧 ID（避免相邻缩略图全是同一软件）。
fn pick_diverse_slice_ids(entries: &[(i64, i64, i64)], want: usize) -> Vec<i64> {
    if entries.is_empty() || want == 0 {
        return Vec::new();
    }
    if entries.len() <= want {
        return entries.iter().map(|(id, _, _)| *id).collect();
    }
    let mut out = Vec::with_capacity(want);
    let mut recent_apps: [Option<i64>; 2] = [None, None];
    let total = entries.len();
    for i in 0..want {
        let lo = (i * total) / want;
        let hi = (((i + 1) * total) / want).max(lo + 1).min(total);
        let bucket = &entries[lo..hi];
        let chosen = bucket
            .iter()
            .find(|(_, _, aid)| Some(*aid) != recent_apps[0] && Some(*aid) != recent_apps[1])
            .or_else(|| bucket.iter().find(|(_, _, aid)| Some(*aid) != recent_apps[0]))
            .unwrap_or(&bucket[0]);
        out.push(chosen.0);
        recent_apps[1] = recent_apps[0];
        recent_apps[0] = Some(chosen.2);
    }
    out
}

/// 将时间片的起止时间戳格式化为人类一眼能看懂的历史游标标签（如「今天 11:20–13:50」「昨天 20:10」「12-12 – 12-14」）。
fn format_slice_label(start_ms: i64, end_ms: i64, english: bool) -> String {
    let now = Local::now().date_naive();
    let Some(s_dt) = Local.timestamp_millis_opt(start_ms).earliest() else {
        return String::new();
    };
    let Some(e_dt) = Local.timestamp_millis_opt(end_ms).earliest() else {
        return String::new();
    };
    let s_day = s_dt.date_naive();
    let e_day = e_dt.date_naive();
    let s_hm = s_dt.format("%H:%M").to_string();
    let e_hm = e_dt.format("%H:%M").to_string();

    if s_day == e_day {
        let diff_days = (now - s_day).num_days();
        let day_prefix = match diff_days {
            0 => {
                if english {
                    "Today".to_string()
                } else {
                    "今天".to_string()
                }
            }
            1 => {
                if english {
                    "Yesterday".to_string()
                } else {
                    "昨天".to_string()
                }
            }
            _ => s_dt.format("%m-%d").to_string(),
        };
        if s_hm == e_hm {
            format!("{day_prefix} {s_hm}")
        } else {
            format!("{day_prefix} {s_hm}–{e_hm}")
        }
    } else {
        format!("{} – {}", s_dt.format("%m-%d"), e_dt.format("%m-%d"))
    }
}

/// 根据真实命中字段生成简短、诚实的线索标注（OCR 命中片段 > 窗口标题 > 域名 > 应用名）。
pub(crate) fn extract_frame_clue(
    frame: &SrFrameItem,
    query: &str,
    terms: &[String],
    english: bool,
) -> String {
    let mut needles: Vec<String> = Vec::new();
    let q_trim = query.trim();
    if !q_trim.is_empty() && q_trim.chars().count() <= 16 {
        needles.push(q_trim.to_string());
    }
    for t in terms {
        if !needles.iter().any(|x| x.eq_ignore_ascii_case(t)) {
            needles.push(t.clone());
        }
    }

    let ocr_clean: String = frame.ocr_text.split_whitespace().collect::<Vec<_>>().join(" ");
    if !ocr_clean.is_empty() {
        let ocr_low = ocr_clean.to_ascii_lowercase();
        for needle in &needles {
            let nl = needle.to_ascii_lowercase();
            if let Some(byte_pos) = ocr_low.find(&nl) {
                // 按字符安全切取命中词前后上下文，避免 UTF-8 截断 panic
                let char_pos = ocr_low[..byte_pos].chars().count();
                let chars: Vec<char> = ocr_clean.chars().collect();
                let start = char_pos.saturating_sub(6);
                let end = (start + 24).min(chars.len());
                let snippet: String = chars[start..end].iter().collect();
                let prefix = if start > 0 { "…" } else { "" };
                let suffix = if end < chars.len() { "…" } else { "" };
                return format!("OCR：{prefix}{snippet}{suffix}");
            }
        }
    }

    let sub = frame.subwindow_name.trim();
    if !sub.is_empty() {
        let sub_low = sub.to_ascii_lowercase();
        if needles
            .iter()
            .any(|n| sub_low.contains(&n.to_ascii_lowercase()))
        {
            let short: String = sub.chars().take(24).collect();
            return if english {
                format!("Window: {short}")
            } else {
                format!("窗口：{short}")
            };
        }
    }

    if let Some(dom) = frame.domain.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let dom_low = dom.to_ascii_lowercase();
        if needles
            .iter()
            .any(|n| dom_low.contains(&n.to_ascii_lowercase()))
        {
            return if english {
                format!("Site: {dom}")
            } else {
                format!("网页：{dom}")
            };
        }
    }

    if !sub.is_empty() {
        let short: String = sub.chars().take(24).collect();
        return if english {
            format!("{} · {short}", frame.app_name)
        } else {
            format!("{} · {short}", frame.app_name)
        };
    }

    if english {
        format!("App: {}", frame.app_name)
    } else {
        format!("应用：{}", frame.app_name)
    }
}

/// 对跨片收集的命中帧执行时段多样性重排：
/// 若多个不同时段/应用均有命中，前 4 张精选英雄卡优先覆盖不同场景（间隔 >= 90s 或不同应用），其余顺延保留。
fn diversify_ranked_matches(matches: Vec<SrFrameItem>) -> Vec<SrFrameItem> {
    if matches.len() <= 2 {
        return matches;
    }
    const EPISODE_GAP_MS: i64 = 90_000;
    let mut primary: Vec<SrFrameItem> = Vec::new();
    let mut deferred: Vec<SrFrameItem> = Vec::new();

    for frame in matches {
        let near_dup = primary.iter().any(|p| {
            p.app_id == frame.app_id && (p.ts_ms - frame.ts_ms).abs() < EPISODE_GAP_MS
        });
        if !near_dup && primary.len() < 6 {
            primary.push(frame);
        } else {
            deferred.push(frame);
        }
    }
    primary.extend(deferred);
    primary.truncate(12);
    primary
}

/// 会话是否满足隐私采集门禁（手动离线补录无 app_id 可放行，应用会话必须为 capture 模式）并命中查询词。
fn session_matches_query(
    s: &SrSessionItem,
    capture_app_ids: &HashSet<i64>,
    q_low: &str,
    lower_terms: &[String],
) -> bool {
    if let Some(aid) = s.app_id {
        if !capture_app_ids.contains(&aid) {
            return false;
        }
    }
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
    matches_one(q_low) || lower_terms.iter().any(|t| matches_one(t))
}

/// 核心纯 DB 跨历史分片检索实现（生产流式推送与 Rust 单元测试共用）。
pub(crate) fn execute_recall_stream_in<F>(
    conn: &Connection,
    run_id: &str,
    question: &str,
    day_key: Option<&str>,
    english: bool,
    cancel_flag: &AtomicBool,
    mut emit: F,
) -> AppResult<Option<AskMemoryReply>>
where
    F: FnMut(RecallStreamEvent),
{
    let total_frames = repo::count_total_frames(conn);
    let q = question.trim();
    let terms = repo::extract_recall_terms(q);

    // 一次性轻量读取所有允许采集且 OCR 就绪帧的 (id, ts_ms, app_id) 时间线（全量跨历史分布）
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
    let mut timeline: Vec<(i64, i64, i64)> = Vec::new();
    for r in rows {
        timeline.push(r?);
    }

    let eligible_frames = timeline.len() as i64;
    let corpus_end_ms = timeline.first().map(|(_, ts, _)| *ts);
    let corpus_start_ms = timeline.last().map(|(_, ts, _)| *ts);
    let slice_total = if q.is_empty() {
        0
    } else {
        choose_slice_count(timeline.len())
    };

    emit(RecallStreamEvent::Init {
        run_id: run_id.to_string(),
        total_frames,
        eligible_frames,
        search_terms: terms.clone(),
        slice_total,
        corpus_start_ms,
        corpus_end_ms,
    });

    if cancel_flag.load(Ordering::Relaxed) {
        return Ok(None);
    }

    if q.is_empty() || timeline.is_empty() {
        let ambient = repo::sample_ambient_frames(conn, &[], 24).unwrap_or_default();
        let reply = AskMemoryReply {
            answer_md: if q.is_empty() {
                "请输入想回溯的关键词、文件名、网站或应用名。".into()
            } else {
                format!(
                    "在 {total_frames} 帧本地记忆中未检索到与「**{q}**」直接匹配的画面或窗口记录。可以尝试换一个应用名、域名或更简短的关键词。"
                )
            },
            matched_frames: Vec::new(),
            matched_sessions: Vec::new(),
            mode: "local-fts-stream".into(),
            total_frames,
            ambient_frames: ambient,
        };
        emit(RecallStreamEvent::Done {
            run_id: run_id.to_string(),
            reply: reply.clone(),
            match_clues: HashMap::new(),
        });
        return Ok(Some(reply));
    }

    // 预加载允许采集应用的 ID 集合，保证会话回退严格不泄露隐私排除应用
    let capture_app_ids: HashSet<i64> = {
        let mut s = conn.prepare("SELECT id FROM sr_apps WHERE privacy_mode = 'capture'")?;
        let ids = s.query_map([], |r| r.get::<_, i64>(0))?;
        ids.filter_map(|r| r.ok()).collect()
    };

    let q_low = q.to_ascii_lowercase();
    let lower_terms: Vec<String> = terms.iter().map(|t| t.to_ascii_lowercase()).collect();

    let mut all_matches: Vec<SrFrameItem> = Vec::new();
    let mut seen_match_ids: HashSet<i64> = HashSet::new();
    let mut match_clues: HashMap<i64, String> = HashMap::new();
    let mut all_sessions: Vec<SrSessionItem> = Vec::new();
    let mut seen_session_ids: HashSet<i64> = HashSet::new();

    let total_len = timeline.len();
    for slice_idx in 0..slice_total {
        if cancel_flag.load(Ordering::Relaxed) {
            return Ok(None);
        }

        let lo = (slice_idx * total_len) / slice_total;
        let hi = (((slice_idx + 1) * total_len) / slice_total)
            .max(lo + 1)
            .min(total_len);
        let slice_entries = &timeline[lo..hi];
        let slice_end_ms = slice_entries.first().map(|(_, ts, _)| *ts).unwrap_or(0);
        let slice_start_ms = slice_entries.last().map(|(_, ts, _)| *ts).unwrap_or(slice_end_ms);
        let range_end_excl = slice_end_ms.saturating_add(1);
        let slice_label = format_slice_label(slice_start_ms, slice_end_ms, english);

        // 1. 本时间片内采样跨应用真实缩略图（送往前端胶片卷动）
        let probe_ids = pick_diverse_slice_ids(slice_entries, 8);
        let probe_frames = repo::fetch_frames_by_ids_capture_only(conn, &probe_ids)?;

        // 2. 本时间片内真实执行 FTS5 精确 / 多词 / 会话标题三路线索检索
        let mut slice_hits: Vec<RecallClueHit> = Vec::new();

        let primary_hits = repo::search_frames_fts_in_range_capture_only(
            conn,
            q,
            None,
            Some(slice_start_ms),
            Some(range_end_excl),
            false,
            6,
        )?;
        for f in primary_hits {
            if seen_match_ids.insert(f.id) {
                let clue = extract_frame_clue(&f, q, &terms, english);
                match_clues.insert(f.id, clue.clone());
                all_matches.push(f.clone());
                slice_hits.push(RecallClueHit { frame: f, clue });
            }
        }

        if slice_hits.len() < 4 && !terms.is_empty() {
            for term in &terms {
                if slice_hits.len() >= 6 {
                    break;
                }
                if let Ok(hits) = repo::search_frames_fts_in_range_capture_only(
                    conn,
                    term,
                    None,
                    Some(slice_start_ms),
                    Some(range_end_excl),
                    false,
                    4,
                ) {
                    for f in hits {
                        if seen_match_ids.insert(f.id) {
                            let clue = extract_frame_clue(&f, q, &terms, english);
                            match_clues.insert(f.id, clue.clone());
                            all_matches.push(f.clone());
                            slice_hits.push(RecallClueHit { frame: f, clue });
                        }
                        if slice_hits.len() >= 6 {
                            break;
                        }
                    }
                }
            }
        }

        // 本时间片关联窗口会话线索（严格过滤 capture 应用）
        if let Ok(slice_sessions) = repo::load_sessions_in_range(conn, slice_start_ms, range_end_excl) {
            let matched_slice_sessions: Vec<SrSessionItem> = slice_sessions
                .into_iter()
                .filter(|s| session_matches_query(s, &capture_app_ids, &q_low, &lower_terms))
                .rev()
                .take(4)
                .collect();

            for s in matched_slice_sessions {
                if slice_hits.len() < 3 && s.app_id.is_some() {
                    if let Ok(sframes) = repo::list_frames_in_range_capture_only(
                        conn,
                        s.start_ms.max(slice_start_ms),
                        s.end_ms.min(range_end_excl),
                        s.app_id,
                        2,
                    ) {
                        for f in sframes {
                            if seen_match_ids.insert(f.id) {
                                let clue = extract_frame_clue(&f, q, &terms, english);
                                match_clues.insert(f.id, clue.clone());
                                all_matches.push(f.clone());
                                slice_hits.push(RecallClueHit { frame: f, clue });
                            }
                            if slice_hits.len() >= 4 {
                                break;
                            }
                        }
                    }
                }
                if seen_session_ids.insert(s.id) && all_sessions.len() < 12 {
                    all_sessions.push(s);
                }
            }
        }

        let scanned_frames = if slice_idx + 1 == slice_total {
            total_frames.max(eligible_frames)
        } else {
            let ratio = hi as f64 / total_len as f64;
            ((total_frames.max(eligible_frames) as f64) * ratio).round() as i64
        };

        emit(RecallStreamEvent::Batch {
            run_id: run_id.to_string(),
            slice_index: slice_idx,
            slice_total,
            slice_label,
            slice_start_ms,
            slice_end_ms,
            scanned_frames,
            total_frames: total_frames.max(eligible_frames),
            probe_frames,
            new_matches: slice_hits,
        });
    }

    if cancel_flag.load(Ordering::Relaxed) {
        return Ok(None);
    }

    // 兜底补充当前所选日期近 7 天窗口会话（即使某些会话尚未抓帧，也可展示文本线索）
    if all_sessions.is_empty() {
        let end_day = day_key
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(repo::today_day_key);
        if let Ok(end_date) = repo::parse_day_key(&end_day) {
            let start_date = end_date - chrono::Duration::days(6);
            if let (Ok((lo, _)), Ok((_, hi))) = (
                repo::local_day_bounds(&start_date.format("%Y-%m-%d").to_string()),
                repo::local_day_bounds(&end_day),
            ) {
                if let Ok(sess) = repo::load_sessions_in_range(conn, lo, hi) {
                    for s in sess.into_iter().rev() {
                        if session_matches_query(&s, &capture_app_ids, &q_low, &lower_terms)
                            && seen_session_ids.insert(s.id)
                        {
                            all_sessions.push(s);
                            if all_sessions.len() >= 12 {
                                break;
                            }
                        }
                    }
                }
            }
        }
    }

    let ranked_matches = diversify_ranked_matches(all_matches);
    let exclude_ids: Vec<i64> = ranked_matches.iter().map(|f| f.id).collect();
    let ambient_frames = repo::sample_ambient_frames(conn, &exclude_ids, 30).unwrap_or_default();

    let mut md = String::new();
    if ranked_matches.is_empty() && all_sessions.is_empty() {
        md.push_str(&format!(
            "在 {total_frames} 帧本地记忆中未检索到与「**{q}**」直接匹配的画面或窗口记录。可以尝试换一个应用名、域名或更简短的关键词。"
        ));
    } else {
        md.push_str(&format!(
            "在 **{total_frames}** 帧本机屏幕记忆中检索到 **{}** 帧相关画面与 **{}** 条窗口片段：\n\n",
            ranked_matches.len(),
            all_sessions.len()
        ));
        for s in all_sessions.iter().take(5) {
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

    let reply = AskMemoryReply {
        answer_md: md,
        matched_frames: ranked_matches,
        matched_sessions: all_sessions,
        mode: "local-fts-stream".into(),
        total_frames,
        ambient_frames,
    };

    emit(RecallStreamEvent::Done {
        run_id: run_id.to_string(),
        reply: reply.clone(),
        match_clues,
    });

    Ok(Some(reply))
}

pub fn ask_memory_stream(
    app: &AppHandle,
    run_id: &str,
    question: &str,
    day_key: Option<&str>,
    channel: Channel<RecallStreamEvent>,
) -> AppResult<()> {
    let flag = register_run(run_id);
    let english = crate::i18n::english();
    let res = state(app).db.with(|c| {
        execute_recall_stream_in(c, run_id, question, day_key, english, &flag, |ev| {
            let _ = channel.send(ev);
        })
    });
    finish_run(run_id, &flag);
    res.map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::screen_record::{InsertFrameParams, UpsertAppParams};
    use crate::storage::Db;

    #[test]
    fn stream_scans_cross_history_slices_extracts_clues_and_respects_privacy() {
        let db = Db::open_in_memory().unwrap();
        db.with(|c| {
            let code_app = repo::upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: "code.exe",
                    display_name: "VS Code",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "flow",
                },
            )?;
            let browser_app = repo::upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: "msedge.exe",
                    display_name: "Edge",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "browse",
                },
            )?;
            let priv_app = repo::upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: "bank.exe",
                    display_name: "BankVault",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "browse",
                },
            )?;
            c.execute(
                "UPDATE sr_apps SET privacy_mode = 'track_only' WHERE id = ?1",
                [priv_app.id],
            )?;

            // 跨越 3 天共写入 30 帧合法截图，其中 3 帧分布在不同时段包含「弹簧物理」线索，另写 1 帧隐私应用
            let base = 1_765_000_000_000_i64;
            for i in 0..30_i64 {
                let app_id = if i % 2 == 0 { code_app.id } else { browser_app.id };
                let ts_ms = base + i * 3_600_000;
                let ocr = if i == 3 || i == 15 || i == 27 {
                    format!("ClipFlow 弹簧物理参数调试 第 {i} 次")
                } else {
                    format!("常规浏览界面记录 {i}")
                };
                repo::insert_frame(
                    c,
                    &InsertFrameParams {
                        ts_ms,
                        session_id: None,
                        app_id,
                        title_id: None,
                        rel_path: &format!("frames/f_{i}.webp"),
                        width: 1280,
                        height: 720,
                        bytes: 12_000,
                        dhash_hex: "00",
                        ocr_text: &ocr,
                        ocr_blocks_json: None,
                        redactions_json: None,
                        kpm: 20,
                        fts_extra: "",
                    },
                )?;
            }
            // 隐私应用帧也含相同关键词，绝不能被流式召回泄露
            repo::insert_frame(
                c,
                &InsertFrameParams {
                    ts_ms: base + 31 * 3_600_000,
                    session_id: None,
                    app_id: priv_app.id,
                    title_id: None,
                    rel_path: "frames/priv.webp",
                    width: 1280,
                    height: 720,
                    bytes: 12_000,
                    dhash_hex: "00",
                    ocr_text: "银行密码 弹簧物理 秘密",
                    ocr_blocks_json: None,
                    redactions_json: None,
                    kpm: 0,
                    fts_extra: "",
                },
            )?;

            let cancel = AtomicBool::new(false);
            let mut events = Vec::new();
            let reply = execute_recall_stream_in(
                c,
                "run-test-1",
                "弹簧物理",
                None,
                false,
                &cancel,
                |ev| events.push(ev),
            )?
            .expect("should produce reply");

            assert!(matches!(events.first(), Some(RecallStreamEvent::Init { .. })));
            assert!(matches!(events.last(), Some(RecallStreamEvent::Done { .. })));

            let batches: Vec<_> = events
                .iter()
                .filter_map(|ev| match ev {
                    RecallStreamEvent::Batch {
                        scanned_frames,
                        probe_frames,
                        new_matches,
                        ..
                    } => Some((*scanned_frames, probe_frames.len(), new_matches.len())),
                    _ => None,
                })
                .collect();
            assert!(batches.len() >= 2, "30 frames should scan in multiple slices");
            assert!(batches.iter().all(|(_, p, _)| *p > 0));
            for w in batches.windows(2) {
                assert!(w[1].0 >= w[0].0, "scanned_frames must increase monotonically");
            }

            assert_eq!(reply.matched_frames.len(), 3);
            assert!(reply.matched_frames.iter().all(|f| f.app_id != priv_app.id));
            assert!(reply.ambient_frames.iter().all(|f| f.app_id != priv_app.id));
            // 跨历史分层采样应覆盖较早与较晚两端时间，而非仅最新几帧
            let min_amb_ts = reply.ambient_frames.iter().map(|f| f.ts_ms).min().unwrap();
            let max_amb_ts = reply.ambient_frames.iter().map(|f| f.ts_ms).max().unwrap();
            assert!(max_amb_ts - min_amb_ts > 20 * 3_600_000);

            if let Some(RecallStreamEvent::Done { match_clues, .. }) = events.last() {
                for f in &reply.matched_frames {
                    let clue = match_clues.get(&f.id).expect("clue present for matched frame");
                    assert!(clue.contains("弹簧物理"), "unexpected clue: {clue}");
                }
            }
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn stream_aborts_cleanly_when_cancelled() {
        let db = Db::open_in_memory().unwrap();
        db.with(|c| {
            let cancel = AtomicBool::new(true);
            let mut count = 0usize;
            let res = execute_recall_stream_in(c, "run-cancel", "test", None, false, &cancel, |_| {
                count += 1;
            })?;
            assert!(res.is_none());
            assert_eq!(count, 1, "only Init emitted before cancellation check");
            Ok(())
        })
        .unwrap();
    }
}
