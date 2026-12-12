//! 「屏幕时间 · AI 助手」多轮对话与本机屏幕记忆 RAG 检索后端。
//!
//! 特点：
//! - 持久化会话与消息（`sr_ai_conversations` / `sr_ai_messages`）；
//! - 自动按时间范围（今日 / 近 7 天 / 全部）+ 关联动态段（从「动态」点「问 AI」带入）组装结构化上下文：
//!   包含已归纳动态摘要、前台应用与心流/分心耗时统计、FTS5 截图 OCR 命中证据与 `Memory.md` 偏好；
//! - 统一复用 ClipFlow 的 `crate::ai::stream_custom` 与 DPAPI 加密服务商密钥，流式推送至前端并支持随时停止。

use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

use chrono::{Duration as ChronoDuration, Local, TimeZone};
use parking_lot::Mutex;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::AppHandle;

use crate::ai::{self, Piece, Prepared};
use crate::error::{AppError, AppResult};
use crate::screen_record::dynamics::{self, effective_chat_model_spec};
use crate::screen_record::memory_store;
use crate::state::state;
use crate::storage::now_ms;
use crate::storage::screen_record::{self as repo, SrFrameItem};

// ───────────────────────── 数据传输模型 ─────────────────────────

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SrAiConversation {
    pub id: String,
    pub title: String,
    pub scope_kind: String,
    pub scope_day_key: Option<String>,
    pub message_count: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SrAiSegmentRef {
    pub id: i64,
    pub day_key: String,
    pub start_ms: i64,
    pub end_ms: i64,
    pub title: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SrAiEvidence {
    pub frames: Vec<SrFrameItem>,
    pub segments: Vec<SrAiSegmentRef>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SrAiMessage {
    pub id: i64,
    pub conv_id: String,
    pub role: String,
    pub content: String,
    pub reasoning: Option<String>,
    pub evidence: SrAiEvidence,
    pub attached_segment: Option<SrAiSegmentRef>,
    pub model_label: Option<String>,
    pub created_at: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase", tag = "type")]
pub enum SrAiStreamEvent {
    Start {
        conv_id: String,
        user_msg_id: i64,
        model: String,
    },
    Evidence {
        evidence: SrAiEvidence,
    },
    Reasoning {
        text: String,
    },
    Delta {
        text: String,
    },
    Done {
        message: SrAiMessage,
        title: String,
    },
    Error {
        message: String,
    },
}

// ───────────────────────── 运行中会话取消表 ─────────────────────────

static RUNNING_CHATS: OnceLock<Mutex<HashMap<String, tauri::async_runtime::JoinHandle<()>>>> =
    OnceLock::new();

fn running_chats() -> &'static Mutex<HashMap<String, tauri::async_runtime::JoinHandle<()>>> {
    RUNNING_CHATS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn cancel_stream(conv_id: &str) {
    if let Some(h) = running_chats().lock().remove(conv_id) {
        h.abort();
    }
}

// ───────────────────────── 会话 CRUD ─────────────────────────

pub fn list_conversations(app: &AppHandle) -> AppResult<Vec<SrAiConversation>> {
    state(app).db.with(|c| {
        let mut stmt = c.prepare(
            "SELECT cv.id, cv.title, cv.scope_kind, cv.scope_day_key,
                    (SELECT COUNT(*) FROM sr_ai_messages m WHERE m.conv_id = cv.id),
                    cv.created_at, cv.updated_at
             FROM sr_ai_conversations cv
             ORDER BY cv.updated_at DESC
             LIMIT 100",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(SrAiConversation {
                id: r.get(0)?,
                title: r.get(1)?,
                scope_kind: r.get(2)?,
                scope_day_key: r.get(3)?,
                message_count: r.get(4)?,
                created_at: r.get(5)?,
                updated_at: r.get(6)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    })
}

pub fn create_conversation(
    app: &AppHandle,
    title: Option<&str>,
    scope_kind: Option<&str>,
    scope_day_key: Option<&str>,
) -> AppResult<SrAiConversation> {
    let id = format!("srai-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
    let now = now_ms();
    let title_str = title
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("新对话")
        .to_string();
    let scope = match scope_kind.unwrap_or("day") {
        "week" => "week",
        "all" => "all",
        _ => "day",
    }
    .to_string();
    let dk = scope_day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);

    state(app).db.with(|c| {
        c.execute(
            "INSERT INTO sr_ai_conversations (id, title, scope_kind, scope_day_key, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
            params![id, title_str, scope, dk, now],
        )?;
        Ok(())
    })?;

    Ok(SrAiConversation {
        id,
        title: title_str,
        scope_kind: scope,
        scope_day_key: Some(dk),
        message_count: 0,
        created_at: now,
        updated_at: now,
    })
}

pub fn rename_conversation(app: &AppHandle, conv_id: &str, title: &str) -> AppResult<bool> {
    let clean = title.trim();
    if clean.is_empty() {
        return Ok(false);
    }
    state(app).db.with(|c| {
        let n = c.execute(
            "UPDATE sr_ai_conversations SET title = ?1, updated_at = ?2 WHERE id = ?3",
            params![clean, now_ms(), conv_id],
        )?;
        Ok(n > 0)
    })
}

pub fn delete_conversation(app: &AppHandle, conv_id: &str) -> AppResult<bool> {
    cancel_stream(conv_id);
    state(app).db.with(|c| {
        let n = c.execute("DELETE FROM sr_ai_conversations WHERE id = ?1", [conv_id])?;
        Ok(n > 0)
    })
}

pub fn list_messages(app: &AppHandle, conv_id: &str) -> AppResult<Vec<SrAiMessage>> {
    state(app).db.with(|c| load_messages_in(c, conv_id))
}

fn load_messages_in(conn: &Connection, conv_id: &str) -> AppResult<Vec<SrAiMessage>> {
    let mut stmt = conn.prepare(
        "SELECT id, conv_id, role, content, reasoning, evidence_json, attached_segment_json, model_label, created_at
         FROM sr_ai_messages
         WHERE conv_id = ?1
         ORDER BY id ASC",
    )?;
    let rows = stmt.query_map([conv_id], |r| {
        let ev_str: String = r.get(5)?;
        let att_str: Option<String> = r.get(6)?;
        Ok(SrAiMessage {
            id: r.get(0)?,
            conv_id: r.get(1)?,
            role: r.get(2)?,
            content: r.get(3)?,
            reasoning: r.get(4)?,
            evidence: serde_json::from_str(&ev_str).unwrap_or_default(),
            attached_segment: att_str.as_deref().and_then(|s| serde_json::from_str(s).ok()),
            model_label: r.get(7)?,
            created_at: r.get(8)?,
        })
    })?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

// ───────────────────────── 本地屏幕记忆 RAG 检索与上下文拼接 ─────────────────────────

fn fmt_hm(ts_ms: i64) -> String {
    Local
        .timestamp_millis_opt(ts_ms)
        .single()
        .map(|dt| dt.format("%H:%M").to_string())
        .unwrap_or_else(|| "00:00".into())
}

fn fmt_mdhm(ts_ms: i64) -> String {
    Local
        .timestamp_millis_opt(ts_ms)
        .single()
        .map(|dt| dt.format("%m-%d %H:%M").to_string())
        .unwrap_or_else(|| "00-00 00:00".into())
}

fn fmt_mins(ms: i64) -> String {
    let mins = (ms / 60_000).max(0);
    if mins >= 60 {
        format!("{}h {}m", mins / 60, mins % 60)
    } else if mins > 0 {
        format!("{mins}m")
    } else {
        format!("{}s", (ms / 1000).max(1))
    }
}

struct GroundedContext {
    context_block: String,
    evidence: SrAiEvidence,
    attached_ref: Option<SrAiSegmentRef>,
}

fn build_grounded_context(
    conn: &Connection,
    memory_md: &str,
    question: &str,
    scope_kind: &str,
    day_key: &str,
    attached_segment_id: Option<i64>,
) -> AppResult<GroundedContext> {
    let end_date = repo::parse_day_key(day_key).unwrap_or_else(|_| Local::now().date_naive());
    let (range_start_ms, range_end_ms, scope_label) = match scope_kind {
        "week" => {
            let start_date = end_date - ChronoDuration::days(6);
            let s_key = start_date.format("%Y-%m-%d").to_string();
            let (s_ms, _) = repo::local_day_bounds(&s_key)?;
            let (_, e_ms) = repo::local_day_bounds(day_key)?;
            (s_ms, e_ms, format!("近 7 天 ({s_key} ~ {day_key})"))
        }
        "all" => {
            let start_date = end_date - ChronoDuration::days(29);
            let s_key = start_date.format("%Y-%m-%d").to_string();
            let (s_ms, _) = repo::local_day_bounds(&s_key)?;
            let (_, e_ms) = repo::local_day_bounds(day_key)?;
            (s_ms, e_ms, format!("近 30 天与全部记忆 (截至 {day_key})"))
        }
        _ => {
            let (s_ms, e_ms) = repo::local_day_bounds(day_key)?;
            (s_ms, e_ms, format!("当天 ({day_key})"))
        }
    };

    let mut ctx = String::new();
    ctx.push_str(&format!("## 查询时间范围：{scope_label}\n\n"));

    let mut ev_segments: Vec<SrAiSegmentRef> = Vec::new();
    let mut seen_seg_ids: HashSet<i64> = HashSet::new();
    let mut ev_frames: Vec<SrFrameItem> = Vec::new();
    let mut seen_frame_ids: HashSet<i64> = HashSet::new();
    let mut attached_ref: Option<SrAiSegmentRef> = None;

    // 1. 若从「动态」点击「问 AI」带入了具体片段，优先完整注入该段信息
    if let Some(seg_id) = attached_segment_id {
        let seg_row: Option<(String, i64, i64, Option<String>, Option<String>, String, String)> = conn
            .query_row(
                "SELECT day_key, start_ms, end_ms, output_text, structured_json, apps_json, titles_json
                 FROM sr_segments WHERE id = ?1",
                [seg_id],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                    ))
                },
            )
            .optional()?;

        if let Some((s_dk, s_start, s_end, out_text, sj, apps_json, titles_json)) = seg_row {
            let v2: Option<serde_json::Value> = sj.as_deref().and_then(|s| serde_json::from_str(s).ok());
            let title = v2
                .as_ref()
                .and_then(|v| v["title"].as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .or_else(|| {
                    out_text
                        .as_deref()
                        .and_then(|s| s.lines().next())
                        .map(|s| s.trim().to_string())
                })
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| format!("{} – {} 动态", fmt_hm(s_start), fmt_hm(s_end)));

            let sref = SrAiSegmentRef {
                id: seg_id,
                day_key: s_dk.clone(),
                start_ms: s_start,
                end_ms: s_end,
                title: title.clone(),
            };
            attached_ref = Some(sref.clone());
            if seen_seg_ids.insert(seg_id) {
                ev_segments.push(sref);
            }

            ctx.push_str(&format!(
                "### 用户当前聚焦的动态片段（#{} · {} {}–{}）：{}\n",
                seg_id,
                s_dk,
                fmt_hm(s_start),
                fmt_hm(s_end),
                title
            ));
            if let Some(v) = &v2 {
                if let Some(sum) = v["overall_summary"].as_str() {
                    ctx.push_str(&format!("摘要：{sum}\n"));
                }
                if let Some(notes) = v["notes"].as_array() {
                    let list: Vec<&str> = notes.iter().filter_map(|x| x.as_str()).collect();
                    if !list.is_empty() {
                        ctx.push_str(&format!("要点：{}\n", list.join("；")));
                    }
                }
                if let Some(steps) = v["steps"].as_array() {
                    for step in steps.iter().take(8) {
                        let lbl = step["label"].as_str().unwrap_or("");
                        let det = step["detail"].as_str().unwrap_or("");
                        ctx.push_str(&format!("- {lbl}: {det}\n"));
                    }
                }
            } else if let Some(out) = out_text.as_deref().filter(|s| !s.trim().is_empty()) {
                ctx.push_str(&format!("{out}\n"));
            }
            if let Ok(apps) = serde_json::from_str::<Vec<dynamics::SegmentAppShare>>(&apps_json) {
                if !apps.is_empty() {
                    let line = apps
                        .iter()
                        .take(5)
                        .map(|a| format!("{}({}帧)", a.display_name, a.frames))
                        .collect::<Vec<_>>()
                        .join(" · ");
                    ctx.push_str(&format!("应用：{line}\n"));
                }
            }
            if let Ok(titles) = serde_json::from_str::<Vec<dynamics::SegmentTitleItem>>(&titles_json) {
                if !titles.is_empty() {
                    let line = titles
                        .iter()
                        .take(6)
                        .map(|t| t.title.as_str())
                        .collect::<Vec<_>>()
                        .join(" | ");
                    ctx.push_str(&format!("窗口：{line}\n"));
                }
            }
            if let Ok(seg_frames) = repo::list_frames_in_range(conn, s_start, s_end, None, 12) {
                for f in seg_frames.iter().take(4) {
                    if seen_frame_ids.insert(f.id) {
                        ev_frames.push(f.clone());
                    }
                    let ocr: String = f
                        .ocr_text
                        .split_whitespace()
                        .collect::<Vec<_>>()
                        .join(" ")
                        .chars()
                        .take(200)
                        .collect();
                    if !ocr.is_empty() {
                        ctx.push_str(&format!(
                            "截图 [{}] {} ({}): {}\n",
                            fmt_hm(f.ts_ms),
                            f.app_name,
                            f.subwindow_name,
                            ocr
                        ));
                    }
                }
            }
            ctx.push('\n');
        }
    }

    // 2. 范围内应用与心流分期总览（来自 sr_sessions）
    {
        let mut stage_ms: HashMap<String, i64> = HashMap::new();
        let mut app_ms: HashMap<String, i64> = HashMap::new();
        let mut stmt = conn.prepare(
            "SELECT s.start_ms, s.end_ms, s.stage, COALESCE(a.display_name, s.manual_note, '其他')
             FROM sr_sessions s
             LEFT JOIN sr_apps a ON a.id = s.app_id
             WHERE s.start_ms < ?2 AND s.end_ms > ?1",
        )?;
        let rows = stmt.query_map(params![range_start_ms, range_end_ms], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
            ))
        })?;
        for row in rows.flatten() {
            let (s_start, s_end, stage, app_name) = row;
            let overlap = (s_end.min(range_end_ms) - s_start.max(range_start_ms)).max(0);
            if overlap <= 0 {
                continue;
            }
            *stage_ms.entry(stage.clone()).or_insert(0) += overlap;
            if stage != "away" {
                *app_ms.entry(app_name).or_insert(0) += overlap;
            }
        }
        let active_total: i64 = stage_ms
            .iter()
            .filter(|(k, _)| k.as_str() != "away")
            .map(|(_, v)| *v)
            .sum();
        if active_total > 0 {
            let flow = *stage_ms.get("flow").unwrap_or(&0);
            let create = *stage_ms.get("create").unwrap_or(&0);
            let browse = *stage_ms.get("browse").unwrap_or(&0);
            let distract = *stage_ms.get("distract").unwrap_or(&0);
            let focus_pct = ((flow + create) as f64 / active_total as f64 * 100.0).round() as i64;
            ctx.push_str(&format!(
                "### 屏幕时间统计\n- 总活跃时长：{}（专注占比 {}%）\n- 深度心流：{} · 核心创作：{} · 浏览检索：{} · 分心娱乐：{}\n",
                fmt_mins(active_total),
                focus_pct,
                fmt_mins(flow),
                fmt_mins(create),
                fmt_mins(browse),
                fmt_mins(distract)
            ));
            let mut top_apps: Vec<(String, i64)> = app_ms.into_iter().collect();
            top_apps.sort_by(|a, b| b.1.cmp(&a.1));
            let app_line = top_apps
                .iter()
                .take(8)
                .map(|(n, ms)| format!("{n} {}", fmt_mins(*ms)))
                .collect::<Vec<_>>()
                .join("、");
            if !app_line.is_empty() {
                ctx.push_str(&format!("- 主要应用：{app_line}\n"));
            }
            ctx.push('\n');
        }
    }

    // 3. 范围内的动态片段摘要（已归纳优先，未归纳也给出应用和窗口标题）
    {
        let mut stmt = conn.prepare(
            "SELECT id, day_key, start_ms, end_ms, status, output_text, structured_json, apps_json, titles_json
             FROM sr_segments
             WHERE start_ms < ?2 AND end_ms > ?1
               AND (merged_into_id IS NULL OR merged_into_id <= 0)
             ORDER BY start_ms DESC
             LIMIT 24",
        )?;
        let rows = stmt.query_map(params![range_start_ms, range_end_ms], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, Option<String>>(5)?,
                r.get::<_, Option<String>>(6)?,
                r.get::<_, String>(7)?,
                r.get::<_, String>(8)?,
            ))
        })?;
        let list: Vec<_> = rows.flatten().collect();
        if !list.is_empty() {
            ctx.push_str("### 动态时间线片段\n");
            for (id, dk, s_start, s_end, status, out_text, sj, apps_json, titles_json) in list {
                let v2: Option<serde_json::Value> =
                    sj.as_deref().and_then(|s| serde_json::from_str(s).ok());
                if status == "completed" {
                    let title = v2
                        .as_ref()
                        .and_then(|v| v["title"].as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .unwrap_or_else(|| {
                            out_text
                                .as_deref()
                                .and_then(|s| s.lines().next())
                                .unwrap_or("动态")
                                .trim()
                                .to_string()
                        });
                    let summary = v2
                        .as_ref()
                        .and_then(|v| v["overall_summary"].as_str())
                        .unwrap_or("")
                        .trim();
                    ctx.push_str(&format!(
                        "- [{} {}–{}] **{}**：{}\n",
                        dk,
                        fmt_hm(s_start),
                        fmt_hm(s_end),
                        title,
                        summary
                    ));
                    if ev_segments.len() < 6 && seen_seg_ids.insert(id) {
                        ev_segments.push(SrAiSegmentRef {
                            id,
                            day_key: dk,
                            start_ms: s_start,
                            end_ms: s_end,
                            title,
                        });
                    }
                } else {
                    let apps: Vec<dynamics::SegmentAppShare> =
                        serde_json::from_str(&apps_json).unwrap_or_default();
                    let titles: Vec<dynamics::SegmentTitleItem> =
                        serde_json::from_str(&titles_json).unwrap_or_default();
                    let app_str = apps
                        .iter()
                        .take(3)
                        .map(|a| a.display_name.as_str())
                        .collect::<Vec<_>>()
                        .join("、");
                    let win_str = titles
                        .iter()
                        .take(2)
                        .map(|t| t.title.as_str())
                        .collect::<Vec<_>>()
                        .join(" / ");
                    if !app_str.is_empty() {
                        ctx.push_str(&format!(
                            "- [{} {}–{}] (待归纳) {} · 窗口：{}\n",
                            dk,
                            fmt_hm(s_start),
                            fmt_hm(s_end),
                            app_str,
                            win_str
                        ));
                    }
                }
            }
            ctx.push('\n');
        }
    }

    // 4. FTS5 画面 OCR 与标题检索命中（按问题关键词搜最相关截图证据）
    let fts_day = if scope_kind == "day" {
        Some(day_key)
    } else {
        None
    };
    let mut hits =
        repo::search_frames_fts(conn, question, None, fts_day, false, 6).unwrap_or_default();
    if hits.is_empty() && ev_frames.is_empty() {
        // 没有关键词直接命中时，附带范围内最近 3 帧带 OCR 文本的画面
        if let Ok(recent) = repo::list_frames_in_range(conn, range_start_ms, range_end_ms, None, 20)
        {
            hits = recent.into_iter().rev().take(3).collect();
        }
    }
    if !hits.is_empty() {
        ctx.push_str("### 检索到的屏幕画面证据\n");
        for f in hits {
            let ocr: String = f
                .ocr_text
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .chars()
                .take(240)
                .collect();
            ctx.push_str(&format!(
                "- [{}] {} — {}",
                fmt_mdhm(f.ts_ms),
                f.app_name,
                f.subwindow_name
            ));
            if !ocr.is_empty() {
                ctx.push_str(&format!(" | OCR: {ocr}"));
            }
            ctx.push('\n');
            if ev_frames.len() < 6 && seen_frame_ids.insert(f.id) {
                ev_frames.push(f);
            }
        }
        ctx.push('\n');
    }

    // 5. 本地偏好记忆（Memory.md）
    let mem = memory_md.trim();
    if !mem.is_empty() {
        let clip: String = mem.chars().take(600).collect();
        ctx.push_str("### 用户本地记忆与偏好 (Memory.md)\n");
        ctx.push_str(&clip);
        ctx.push('\n');
    }

    Ok(GroundedContext {
        context_block: ctx,
        evidence: SrAiEvidence {
            frames: ev_frames,
            segments: ev_segments,
        },
        attached_ref,
    })
}

fn build_assistant_system_prompt(english: bool, context_block: &str) -> String {
    let intro = if english {
        "You are ClipFlow Screen Memory AI Assistant. Answer the user's question accurately and concisely based strictly on the local screen memory context provided below (time totals, activity segments, window titles, and OCR screenshots). Cite exact times (e.g. 14:20) and app names when relevant. If the requested fact is not present in the recorded data, state so honestly without fabricating details. Use clean Markdown."
    } else {
        "你是 ClipFlow 屏幕记忆 AI 助手。请严格基于下方提供的本机屏幕记忆上下文（屏幕时间统计、动态时间线片段、窗口标题与截图 OCR 证据），简洁、准确、条理清晰地回答用户问题。涉及具体事件时请注明准确时间点（如 14:20）与应用/窗口名；若记录中没有相关信息请如实说明，切勿编造。使用清晰的 Markdown 排版。"
    };
    format!("{intro}\n\n---\n{context_block}")
}

// ───────────────────────── 发送消息与流式问答 ─────────────────────────

pub async fn send_message(
    app: AppHandle,
    conv_id: String,
    content: String,
    scope_kind: String,
    scope_day_key: Option<String>,
    attached_segment_id: Option<i64>,
    channel: Channel<SrAiStreamEvent>,
) -> AppResult<()> {
    let trimmed = content.trim().to_string();
    if trimmed.is_empty() {
        return Err(AppError::msg("问题内容不能为空"));
    }

    let Some(model_spec) = effective_chat_model_spec(&app) else {
        return Err(AppError::msg("尚未配置对话 AI 模型，请先前往「AI 设置」连接模型服务"));
    };

    let dk = scope_day_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    let scope = match scope_kind.as_str() {
        "week" => "week",
        "all" => "all",
        _ => "day",
    }
    .to_string();

    // 取消同一会话尚未结束的旧流
    cancel_stream(&conv_id);

    let st = state(&app);
    let memory_md = memory_store::read_memory(&st.paths).unwrap_or_default();
    let now = now_ms();

    // 1. 确保会话存在、落库用户消息、读取历史与 RAG 上下文
    let (user_msg_id, conv_title, history_prepared, grounded) = st.db.with(|c| {
        let existing_title: Option<String> = c
            .query_row(
                "SELECT title FROM sr_ai_conversations WHERE id = ?1",
                [&conv_id],
                |r| r.get(0),
            )
            .optional()?;

        let mut title = existing_title.unwrap_or_else(|| "新对话".into());
        let existing_count: i64 = c.query_row(
            "SELECT COUNT(*) FROM sr_ai_messages WHERE conv_id = ?1",
            [&conv_id],
            |r| r.get(0),
        )?;

        if existing_count == 0 || title == "新对话" || title == "New Chat" {
            let auto: String = trimmed.chars().take(28).collect();
            if !auto.is_empty() {
                title = auto;
            }
        }

        c.execute(
            "INSERT INTO sr_ai_conversations (id, title, scope_kind, scope_day_key, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?5)
             ON CONFLICT(id) DO UPDATE SET title = excluded.title, scope_kind = excluded.scope_kind,
               scope_day_key = excluded.scope_day_key, updated_at = excluded.updated_at",
            params![conv_id, title, scope, dk, now],
        )?;

        let grounded =
            build_grounded_context(c, &memory_md, &trimmed, &scope, &dk, attached_segment_id)?;
        let att_json = grounded
            .attached_ref
            .as_ref()
            .and_then(|r| serde_json::to_string(r).ok());

        c.execute(
            "INSERT INTO sr_ai_messages (conv_id, role, content, attached_segment_json, created_at)
             VALUES (?1, 'user', ?2, ?3, ?4)",
            params![conv_id, trimmed, att_json, now],
        )?;
        let user_msg_id = c.last_insert_rowid();

        let msgs = load_messages_in(c, &conv_id)?;
        let recent_start = msgs.len().saturating_sub(10);
        let prepared: Vec<Prepared> = msgs[recent_start..]
            .iter()
            .filter(|m| matches!(m.role.as_str(), "user" | "assistant"))
            .map(|m| Prepared {
                role: m.role.clone(),
                text: m.content.clone(),
                images: Vec::new(),
            })
            .collect();

        Ok((user_msg_id, title, prepared, grounded))
    })?;

    let model_label = ai::resolve_model_info(&app, Some(&model_spec))
        .map(|(_, p, m)| format!("{p} · {m}"))
        .unwrap_or_else(|| model_spec.clone());

    let _ = channel.send(SrAiStreamEvent::Start {
        conv_id: conv_id.clone(),
        user_msg_id,
        model: model_label.clone(),
    });
    let _ = channel.send(SrAiStreamEvent::Evidence {
        evidence: grounded.evidence.clone(),
    });

    let english = crate::i18n::english();
    let system_prompt = build_assistant_system_prompt(english, &grounded.context_block);
    let conv_key = conv_id.clone();
    let app_run = app.clone();
    let evidence_for_save = grounded.evidence;
    let temperature = state(&app).settings().ai.temperature;
    let max_tokens = state(&app).settings().ai.max_tokens;

    let handle = tauri::async_runtime::spawn(async move {
        let res = ai::stream_custom(
            &app_run,
            Some(&model_spec),
            &system_prompt,
            &history_prepared,
            temperature,
            max_tokens,
            |piece| match piece {
                Piece::Text(t) => {
                    let _ = channel.send(SrAiStreamEvent::Delta {
                        text: t.to_string(),
                    });
                }
                Piece::Reasoning(r) => {
                    let _ = channel.send(SrAiStreamEvent::Reasoning {
                        text: r.to_string(),
                    });
                }
                Piece::Notice(_) => {}
            },
        )
        .await;

        match res {
            Ok(comp) => {
                let done_ms = now_ms();
                let ev_json = serde_json::to_string(&evidence_for_save).unwrap_or_else(|_| "{}".into());
                let reasoning_opt = (!comp.reasoning.trim().is_empty()).then_some(comp.reasoning);
                let final_label = format!("{} · {}", comp.provider_name, comp.model);
                let saved = state(&app_run).db.with(|c| {
                    c.execute(
                        "INSERT INTO sr_ai_messages (conv_id, role, content, reasoning, evidence_json, model_label, created_at)
                         VALUES (?1, 'assistant', ?2, ?3, ?4, ?5, ?6)",
                        params![
                            conv_key,
                            comp.text,
                            reasoning_opt,
                            ev_json,
                            final_label,
                            done_ms
                        ],
                    )?;
                    let msg_id = c.last_insert_rowid();
                    c.execute(
                        "UPDATE sr_ai_conversations SET updated_at = ?1 WHERE id = ?2",
                        params![done_ms, conv_key],
                    )?;
                    Ok(SrAiMessage {
                        id: msg_id,
                        conv_id: conv_key.clone(),
                        role: "assistant".into(),
                        content: comp.text,
                        reasoning: reasoning_opt,
                        evidence: evidence_for_save,
                        attached_segment: None,
                        model_label: Some(final_label),
                        created_at: done_ms,
                    })
                });
                match saved {
                    Ok(message) => {
                        let _ = channel.send(SrAiStreamEvent::Done {
                            message,
                            title: conv_title,
                        });
                    }
                    Err(err) => {
                        let _ = channel.send(SrAiStreamEvent::Error {
                            message: err.to_string(),
                        });
                    }
                }
            }
            Err(err) => {
                let _ = channel.send(SrAiStreamEvent::Error {
                    message: err.to_string(),
                });
            }
        }
        running_chats().lock().remove(&conv_key);
    });

    running_chats().lock().insert(conv_id, handle);
    Ok(())
}
