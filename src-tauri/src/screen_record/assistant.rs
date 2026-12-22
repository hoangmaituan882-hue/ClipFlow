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

/// 隐私审计完整来源清单（不受 UI 展示前 6 条截断影响，随助手消息一并持久化供后续多轮对话复核，B2-1 / B5-2）。
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SrAiAuditSources {
    #[serde(default)]
    pub app_ids: Vec<i64>,
    #[serde(default)]
    pub segment_ids: Vec<i64>,
    #[serde(default)]
    pub frame_ids: Vec<i64>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SrAiEvidence {
    #[serde(default)]
    pub frames: Vec<SrFrameItem>,
    #[serde(default)]
    pub segments: Vec<SrAiSegmentRef>,
    #[serde(default)]
    pub total_frames: i64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ambient_frames: Vec<SrFrameItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audit_sources: Option<SrAiAuditSources>,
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
    #[serde(skip)]
    pub evidence_corrupt: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "type")]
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

impl SrAiAuditSources {
    pub(crate) fn merge_from(&mut self, other: &SrAiAuditSources) {
        let mut apps: HashSet<i64> = self.app_ids.iter().copied().collect();
        apps.extend(other.app_ids.iter().copied());
        self.app_ids = apps.into_iter().collect();
        self.app_ids.sort_unstable();

        let mut segs: HashSet<i64> = self.segment_ids.iter().copied().collect();
        segs.extend(other.segment_ids.iter().copied());
        self.segment_ids = segs.into_iter().collect();
        self.segment_ids.sort_unstable();

        let mut frames: HashSet<i64> = self.frame_ids.iter().copied().collect();
        frames.extend(other.frame_ids.iter().copied());
        self.frame_ids = frames.into_iter().collect();
        self.frame_ids.sort_unstable();
    }
}

pub(crate) fn load_messages_in(conn: &Connection, conv_id: &str) -> AppResult<Vec<SrAiMessage>> {
    let mut stmt = conn.prepare(
        "SELECT id, conv_id, role, content, reasoning, evidence_json, attached_segment_json, model_label, created_at
         FROM sr_ai_messages
         WHERE conv_id = ?1
         ORDER BY id ASC",
    )?;
    let rows = stmt.query_map([conv_id], |r| {
        let ev_str: String = r.get(5)?;
        let att_str: Option<String> = r.get(6)?;
        let ev_trimmed = ev_str.trim();
        let (evidence, ev_corrupt) = if ev_trimmed.is_empty() {
            (SrAiEvidence::default(), false)
        } else {
            match serde_json::from_str::<SrAiEvidence>(ev_trimmed) {
                Ok(ev) => (ev, false),
                Err(_) => (SrAiEvidence::default(), true),
            }
        };
        let (attached_segment, att_corrupt) = match att_str.as_deref().map(str::trim) {
            None | Some("") => (None, false),
            Some(s) => match serde_json::from_str::<SrAiSegmentRef>(s) {
                Ok(att) => (Some(att), false),
                Err(_) => (None, true),
            },
        };
        Ok(SrAiMessage {
            id: r.get(0)?,
            conv_id: r.get(1)?,
            role: r.get(2)?,
            content: r.get(3)?,
            reasoning: r.get(4)?,
            evidence,
            attached_segment,
            model_label: r.get(7)?,
            created_at: r.get(8)?,
            evidence_corrupt: ev_corrupt || att_corrupt,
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
    attached_frame: Option<SrFrameItem>,
}

fn build_grounded_context(
    conn: &Connection,
    memory_md: &str,
    question: &str,
    scope_kind: &str,
    day_key: &str,
    attached_segment_id: Option<i64>,
    attached_frame_id: Option<i64>,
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
            let (_, e_ms) = repo::local_day_bounds(day_key)?;
            (0, e_ms, format!("全部历史记忆 (截至 {day_key})"))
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
    // 完整隐私审计来源集合：记录实际注入提示词的全部应用、全部片段（含未归纳与第 7 条之后）、全部帧（B2-1 / B5-2）
    let mut audit_app_ids: HashSet<i64> = HashSet::new();
    let mut audit_segment_ids: HashSet<i64> = HashSet::new();
    let mut audit_frame_ids: HashSet<i64> = HashSet::new();
    let mut attached_ref: Option<SrAiSegmentRef> = None;

    // 1a. 若从 Lightbox 点击「问 AI」带入了具体截帧 ID，由后端严格复核 privacy_mode = 'capture' 与脱敏状态后再注入上下文（B2）
    let mut attached_frame_item: Option<SrFrameItem> = None;
    if let Some(fid) = attached_frame_id {
        let Some(frame) = repo::get_frame_by_id(conn, fid)? else {
            return Err(AppError::msg("找不到附加的回溯截帧"));
        };
        let privacy: String = conn
            .query_row(
                "SELECT privacy_mode FROM sr_apps WHERE id = ?1",
                [frame.app_id],
                |r| r.get(0),
            )
            .unwrap_or_else(|_| "ignore".into());
        if privacy != "capture" {
            return Err(AppError::msg(
                "附加截图所属应用已被设为隐私排除/仅计时模式，已禁止将其内容发往 AI 助手",
            ));
        }
        ctx.push_str(&format!(
            "### 用户当前聚焦的屏幕画面（#{} · {} · {} — {}）\n",
            frame.id,
            fmt_mdhm(frame.ts_ms),
            frame.app_name,
            frame.subwindow_name
        ));
        if let Some(dom) = frame.domain.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            ctx.push_str(&format!("所在网页域名：{dom}\n"));
        }
        let ocr_clip: String = frame
            .ocr_text
            .trim()
            .chars()
            .take(1200)
            .collect();
        if !ocr_clip.is_empty() {
            ctx.push_str(&format!("画面 OCR 节选：{ocr_clip}\n"));
        } else {
            ctx.push_str("提示：该帧画面尚未提取 OCR 文字，请优先结合应用/窗口标题及前后邻近画面作答。\n");
            if let Ok(nearby) = repo::list_frames_in_range_capture_only(
                conn,
                frame.ts_ms.saturating_sub(120_000),
                frame.ts_ms.saturating_add(120_000),
                Some(frame.app_id),
                4,
            ) {
                let mut added = 0usize;
                for nf in nearby {
                    if nf.id == frame.id || nf.ocr_text.trim().is_empty() {
                        continue;
                    }
                    let n_ocr: String = nf
                        .ocr_text
                        .split_whitespace()
                        .collect::<Vec<_>>()
                        .join(" ")
                        .chars()
                        .take(260)
                        .collect();
                    ctx.push_str(&format!(
                        "邻近画面 [{}] {}: {}\n",
                        fmt_hm(nf.ts_ms),
                        nf.subwindow_name,
                        n_ocr
                    ));
                    audit_app_ids.insert(nf.app_id);
                    audit_frame_ids.insert(nf.id);
                    added += 1;
                    if added >= 2 {
                        break;
                    }
                }
            }
        }
        ctx.push('\n');
        audit_app_ids.insert(frame.app_id);
        audit_frame_ids.insert(frame.id);
        if seen_frame_ids.insert(frame.id) {
            ev_frames.push(frame.clone());
        }
        attached_frame_item = Some(frame);
    }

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
            // 仅当该历史片段全部来源应用仍允许采集时，才注入其旧摘要/标题上下文（B2）
            if dynamics::segment_is_capture_clean(conn, s_start, s_end, &apps_json) {
                let v2: Option<serde_json::Value> =
                    sj.as_deref().and_then(|s| serde_json::from_str(s).ok());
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
                audit_segment_ids.insert(seg_id);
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
                if let Ok(seg_frames) =
                    repo::list_frames_in_range_capture_only(conn, s_start, s_end, None, 12)
                {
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
                            audit_app_ids.insert(f.app_id);
                            audit_frame_ids.insert(f.id);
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
    }

    // 2. 范围内应用与心流分期总览（来自 sr_sessions，按并集口径统计总活跃时长）
    {
        let mut raw_intervals: Vec<(i64, i64, String)> = Vec::new();
        let mut app_ms: HashMap<String, i64> = HashMap::new();
        let mut stmt = conn.prepare(
            "SELECT s.start_ms, s.end_ms, s.stage, s.app_id, COALESCE(a.display_name, s.manual_note, '其他')
             FROM sr_sessions s
             LEFT JOIN sr_apps a ON a.id = s.app_id
             WHERE s.start_ms < ?2 AND s.end_ms > ?1
               AND (s.app_id IS NULL OR COALESCE(a.privacy_mode, 'ignore') = 'capture')",
        )?;
        let rows = stmt.query_map(params![range_start_ms, range_end_ms], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<i64>>(3)?,
                r.get::<_, String>(4)?,
            ))
        })?;
        for row in rows.flatten() {
            let (s_start, s_end, stage, app_id_opt, app_name) = row;
            let lo = s_start.max(range_start_ms);
            let hi = s_end.min(range_end_ms);
            let overlap = (hi - lo).max(0);
            if overlap <= 0 {
                continue;
            }
            raw_intervals.push((lo, hi, stage.clone()));
            if stage != "away" {
                if let Some(aid) = app_id_opt {
                    audit_app_ids.insert(aid);
                }
                *app_ms.entry(app_name).or_insert(0) += overlap;
            }
        }
        let totals = repo::compute_stage_totals_union(
            raw_intervals.iter().map(|(s, e, st)| (*s, *e, st.as_str())),
        );
        if totals.active_ms > 0 {
            let focus_pct = (((totals.flow_ms + totals.create_ms) as f64 / totals.active_ms as f64)
                * 100.0)
                .clamp(0.0, 100.0)
                .round() as i64;
            ctx.push_str(&format!(
                "### 屏幕时间统计\n- 总活跃时长：{}（专注占比 {}%）\n- 深度心流：{} · 核心创作：{} · 浏览检索：{} · 分心娱乐：{}\n",
                fmt_mins(totals.active_ms),
                focus_pct,
                fmt_mins(totals.flow_ms),
                fmt_mins(totals.create_ms),
                fmt_mins(totals.browse_ms),
                fmt_mins(totals.distract_ms)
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
        // 附带范围内手动补充的离线活动记录（标注来源：手动）
        let mut mstmt = conn.prepare(
            "SELECT start_ms, end_ms, stage, COALESCE(manual_note, ''), COALESCE(manual_tag, '')
             FROM sr_sessions
             WHERE source = 'manual' AND start_ms < ?2 AND end_ms > ?1
             ORDER BY start_ms ASC
             LIMIT 16",
        )?;
        let mrows: Vec<(i64, i64, String, String, String)> = mstmt
            .query_map(params![range_start_ms, range_end_ms], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
            })?
            .flatten()
            .collect();
        if !mrows.is_empty() {
            ctx.push_str("### 手动补充的活动记录（来源：手动）\n");
            for (ms0, ms1, stg, note, tag) in mrows {
                let tag_part = if tag.is_empty() {
                    String::new()
                } else {
                    format!(" [{tag}]")
                };
                ctx.push_str(&format!(
                    "- [{}–{}] {}{}（分类：{}，来源：手动）\n",
                    fmt_mdhm(ms0),
                    fmt_hm(ms1),
                    note,
                    tag_part,
                    stg
                ));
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
        let list: Vec<_> = rows
            .flatten()
            .filter(|(_, _, s_start, s_end, _, _, _, apps_json, _)| {
                dynamics::segment_is_capture_clean(conn, *s_start, *s_end, apps_json)
            })
            .collect();
        if !list.is_empty() {
            ctx.push_str("### 动态时间线片段\n");
            for (id, dk, s_start, s_end, status, out_text, sj, apps_json, titles_json) in list {
                let v2: Option<serde_json::Value> =
                    sj.as_deref().and_then(|s| serde_json::from_str(s).ok());
                if status == "completed" {
                    audit_segment_ids.insert(id);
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
                        audit_segment_ids.insert(id);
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

    // 4. FTS5 画面 OCR 与标题检索命中（严格限定在当前范围 `[range_start_ms, range_end_ms)` 内，精确 AND 零命中时降级关键词 OR 召回，P1-13）
    let mut hits = repo::search_frames_fts_in_range_capture_only(
        conn,
        question,
        None,
        Some(range_start_ms),
        Some(range_end_ms),
        false,
        6,
    )
    .unwrap_or_default();
    if hits.is_empty() && ev_frames.is_empty() {
        // 没有关键词直接命中时，按倒序取范围内真正最新的 3 帧允许采集画面（绝不取最早 20 帧的末尾，P1-13）
        if let Ok(latest) = repo::list_latest_frames_in_range_capture_only(
            conn,
            range_start_ms,
            range_end_ms,
            None,
            3,
        ) {
            hits = latest;
        }
    }
    if !hits.is_empty() {
        // 高可信度 OCR 画面优先排在前面，降低低可信错字带来的推理干扰
        hits.sort_by(|a, b| {
            let ca = a.ocr_confidence.unwrap_or(0.5);
            let cb = b.ocr_confidence.unwrap_or(0.5);
            cb.partial_cmp(&ca)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| b.ts_ms.cmp(&a.ts_ms))
        });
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
            let eng_lbl = crate::screen_record::ocr_pipeline::friendly_engine_label(&f.ocr_engine);
            let conf_tag = match f.ocr_confidence {
                Some(c) => {
                    let pct = (c * 100.0).round() as i64;
                    if c < 0.65 {
                        format!(" [OCR {eng_lbl} · 可信度 {pct}%，可能有错字]")
                    } else {
                        format!(" [OCR {eng_lbl} · 可信度 {pct}%]")
                    }
                }
                None => String::new(),
            };
            ctx.push_str(&format!(
                "- [{}] {} — {}{}",
                fmt_mdhm(f.ts_ms),
                f.app_name,
                f.subwindow_name,
                conf_tag
            ));
            if !ocr.is_empty() {
                ctx.push_str(&format!(" | OCR: {ocr}"));
            }
            ctx.push('\n');
            audit_app_ids.insert(f.app_id);
            audit_frame_ids.insert(f.id);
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

    let total_frames = repo::count_total_frames(conn);
    let ambient_frames = if ev_frames.is_empty() {
        Vec::new()
    } else {
        let excl: Vec<i64> = ev_frames.iter().map(|f| f.id).collect();
        repo::sample_ambient_frames(conn, &excl, 24).unwrap_or_default()
    };

    let mut audit_apps_vec: Vec<i64> = audit_app_ids.into_iter().collect();
    audit_apps_vec.sort_unstable();
    let mut audit_segs_vec: Vec<i64> = audit_segment_ids.into_iter().collect();
    audit_segs_vec.sort_unstable();
    let mut audit_frames_vec: Vec<i64> = audit_frame_ids.into_iter().collect();
    audit_frames_vec.sort_unstable();

    Ok(GroundedContext {
        context_block: ctx,
        evidence: SrAiEvidence {
            frames: ev_frames,
            segments: ev_segments,
            total_frames,
            ambient_frames,
            audit_sources: Some(SrAiAuditSources {
                app_ids: audit_apps_vec,
                segment_ids: audit_segs_vec,
                frame_ids: audit_frames_vec,
            }),
        },
        attached_ref,
        attached_frame: attached_frame_item,
    })
}

/// 核验完整审计来源集合（所有应用、片段、帧）当前是否仍全部处于 `privacy_mode = 'capture'`（B2-1 / B5-2）。
pub(crate) fn verify_audit_sources_capture_clean(
    conn: &Connection,
    sources: &SrAiAuditSources,
) -> bool {
    for &aid in &sources.app_ids {
        let ok = conn
            .query_row(
                "SELECT privacy_mode FROM sr_apps WHERE id = ?1",
                [aid],
                |r| r.get::<_, String>(0),
            )
            .ok()
            .as_deref()
            == Some("capture");
        if !ok {
            return false;
        }
    }
    for &sid in &sources.segment_ids {
        let row: Option<(i64, i64, String)> = conn
            .query_row(
                "SELECT start_ms, end_ms, apps_json FROM sr_segments WHERE id = ?1",
                [sid],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .ok();
        if !row.is_some_and(|(s, e, apps)| dynamics::segment_is_capture_clean(conn, s, e, &apps)) {
            return false;
        }
    }
    for &fid in &sources.frame_ids {
        let ok = conn
            .query_row(
                "SELECT a.privacy_mode, COALESCE(f.ocr_status, 'legacy')
                 FROM sr_frames f
                 JOIN sr_apps a ON a.id = f.app_id
                 WHERE f.id = ?1",
                [fid],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .ok()
            .is_some_and(|(pm, st)| pm == "capture" && (st == "done" || st == "legacy"));
        if !ok {
            return false;
        }
    }
    true
}

/// 先按完整对话消息组配对、再对每条消息的完整审计来源与结构化证据做严格校验，最后按预算截取最近 10 条（绝不先截断再配对拆散污染问答，B2-1 / B2-2）。
/// 同时返回实际保留进入模型上下文的所有历史消息的合并审计来源，供新回复持久化继承传递依赖（P0-1）。
pub(crate) fn filter_capture_clean_history(
    conn: &Connection,
    msgs: &[SrAiMessage],
    current_user_msg_id: i64,
) -> (Vec<Prepared>, SrAiAuditSources) {
    let frame_is_capture = |fid: i64| -> bool {
        conn.query_row(
            "SELECT a.privacy_mode, COALESCE(f.ocr_status, 'legacy')
             FROM sr_frames f
             JOIN sr_apps a ON a.id = f.app_id
             WHERE f.id = ?1",
            [fid],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )
        .ok()
        .is_some_and(|(pm, st)| pm == "capture" && (st == "done" || st == "legacy"))
    };
    let seg_is_capture = |seg_id: i64| -> bool {
        let row: Option<(i64, i64, String)> = conn
            .query_row(
                "SELECT start_ms, end_ms, apps_json FROM sr_segments WHERE id = ?1",
                [seg_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .ok();
        row.is_some_and(|(s, e, apps)| dynamics::segment_is_capture_clean(conn, s, e, &apps))
    };

    let msg_is_clean = |m: &SrAiMessage| -> bool {
        if m.id == current_user_msg_id {
            return true;
        }
        // 损坏的 evidence_json / attached_segment_json 一律判为不可验证并拒绝重发（B2-2）
        if m.evidence_corrupt {
            return false;
        }
        // 旧版前端直接把 `[参考画面 ...]` 文本拼进正文但没有结构化证据记录，无法核验来源，保守剔除
        if m.role == "user"
            && m.content.trim_start().starts_with("[参考画面 ")
            && m.evidence.frames.is_empty()
        {
            return false;
        }
        // 历史助手回复必须带有完整的 `audit_sources` 审计清单才能证明无隐含排除来源；老版无审计清单的历史回复保守跳过（B2-1 / B2-2）
        if m.role == "assistant" {
            let Some(ref audit) = m.evidence.audit_sources else {
                return false;
            };
            if !verify_audit_sources_capture_clean(conn, audit) {
                return false;
            }
        } else if let Some(ref audit) = m.evidence.audit_sources {
            if !verify_audit_sources_capture_clean(conn, audit) {
                return false;
            }
        }
        if let Some(ref seg) = m.attached_segment {
            if !seg_is_capture(seg.id) {
                return false;
            }
        }
        for seg in &m.evidence.segments {
            if !seg_is_capture(seg.id) {
                return false;
            }
        }
        for f in m.evidence.frames.iter().chain(m.evidence.ambient_frames.iter()) {
            if !frame_is_capture(f.id) {
                return false;
            }
        }
        true
    };

    let collect_msg_audit = |m: &SrAiMessage| -> SrAiAuditSources {
        let mut out = m.evidence.audit_sources.clone().unwrap_or_default();
        let mut seg_extra = Vec::new();
        if let Some(ref s) = m.attached_segment {
            seg_extra.push(s.id);
        }
        for s in &m.evidence.segments {
            seg_extra.push(s.id);
        }
        let mut frame_extra = Vec::new();
        let mut app_extra = Vec::new();
        for f in m.evidence.frames.iter().chain(m.evidence.ambient_frames.iter()) {
            frame_extra.push(f.id);
            app_extra.push(f.app_id);
        }
        out.merge_from(&SrAiAuditSources {
            app_ids: app_extra,
            segment_ids: seg_extra,
            frame_ids: frame_extra,
        });
        out
    };

    // 在完整消息列表上先按 (user, assistant) 问答组分组验证，绝不在截取 10 条后把旧 user 裁掉却留下孤立污染 assistant（B2-2）
    let mut clean_groups: Vec<(Vec<Prepared>, SrAiAuditSources)> = Vec::new();
    let mut i = 0usize;
    while i < msgs.len() {
        let m = &msgs[i];
        if !matches!(m.role.as_str(), "user" | "assistant") {
            i += 1;
            continue;
        }
        if m.role == "user"
            && m.id != current_user_msg_id
            && i + 1 < msgs.len()
            && msgs[i + 1].role == "assistant"
        {
            let reply = &msgs[i + 1];
            if msg_is_clean(m) && msg_is_clean(reply) {
                let mut grp_audit = collect_msg_audit(m);
                grp_audit.merge_from(&collect_msg_audit(reply));
                clean_groups.push((
                    vec![
                        Prepared {
                            role: m.role.clone(),
                            text: m.content.clone(),
                            images: Vec::new(),
                        },
                        Prepared {
                            role: reply.role.clone(),
                            text: reply.content.clone(),
                            images: Vec::new(),
                        },
                    ],
                    grp_audit,
                ));
            }
            i += 2;
            continue;
        }
        if msg_is_clean(m) {
            let grp_audit = if m.id == current_user_msg_id {
                SrAiAuditSources::default()
            } else {
                collect_msg_audit(m)
            };
            clean_groups.push((
                vec![Prepared {
                    role: m.role.clone(),
                    text: m.content.clone(),
                    images: Vec::new(),
                }],
                grp_audit,
            ));
        }
        i += 1;
    }

    // 从最新的完整问答组往前累计，最多保留 10 条消息且不拆散成对问答
    let mut selected_rev: Vec<(Vec<Prepared>, SrAiAuditSources)> = Vec::new();
    let mut total = 0usize;
    for (g, audit) in clean_groups.into_iter().rev() {
        if total + g.len() > 10 && !selected_rev.is_empty() {
            break;
        }
        total += g.len();
        selected_rev.push((g, audit));
    }
    selected_rev.reverse();
    let mut merged_history_audit = SrAiAuditSources::default();
    let mut out_prepared = Vec::with_capacity(total);
    for (g, audit) in selected_rev {
        merged_history_audit.merge_from(&audit);
        out_prepared.extend(g);
    }
    (out_prepared, merged_history_audit)
}

/// 统一执行「授权前置检查 → DB 来源复核与干净历史重算 → DB 锁释放后二次实时授权复核 → 远程调用」门禁（P0-1 / B5-2），
/// 彻底封死等待 SQLite 互斥锁期间用户撤销 `allow_ai_assistant` 或切换离线后仍发出请求的窗口。
pub(crate) async fn verify_and_dispatch_assistant<FAuth, FCall, Fut, T>(
    db: &crate::storage::Db,
    conv_key: &str,
    user_msg_id: i64,
    audit_for_dispatch: &SrAiAuditSources,
    attached_frame_id: Option<i64>,
    attached_segment_id: Option<i64>,
    is_assistant_allowed: FAuth,
    dispatch: FCall,
) -> Result<(T, SrAiAuditSources), &'static str>
where
    FAuth: Fn() -> bool,
    FCall: FnOnce(Vec<Prepared>) -> Fut,
    Fut: std::future::Future<Output = T>,
{
    if !is_assistant_allowed() {
        return Err("AI 助手授权已关闭或已切换至离线模式，已取消发送");
    }
    let dispatch_check = db.with(|c| {
        if !verify_audit_sources_capture_clean(c, audit_for_dispatch) {
            return Ok(None);
        }
        if let Some(fid) = attached_frame_id {
            let ok = c
                .query_row(
                    "SELECT a.privacy_mode, COALESCE(f.ocr_status, 'legacy')
                     FROM sr_frames f
                     JOIN sr_apps a ON a.id = f.app_id
                     WHERE f.id = ?1",
                    [fid],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                )
                .ok()
                .is_some_and(|(pm, st)| pm == "capture" && (st == "done" || st == "legacy"));
            if !ok {
                return Ok(None);
            }
        }
        if let Some(sid) = attached_segment_id {
            let row: Option<(i64, i64, String)> = c
                .query_row(
                    "SELECT start_ms, end_ms, apps_json FROM sr_segments WHERE id = ?1",
                    [sid],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .ok();
            if !row.is_some_and(|(s, e, apps)| {
                dynamics::segment_is_capture_clean(c, s, e, &apps)
            }) {
                return Ok(None);
            }
        }
        // 现场从 DB 重读并过滤历史对话，直接把本次复核通过的干净消息集合发往模型（绝不复发旧切片，P0-1）
        let latest_msgs = load_messages_in(c, conv_key)?;
        let (live_history, live_history_audit) =
            filter_capture_clean_history(c, &latest_msgs, user_msg_id);
        Ok(Some((live_history, live_history_audit)))
    });
    let Some((live_history, live_history_audit)) = dispatch_check.ok().flatten() else {
        return Err("当前问答上下文或历史引用包含已隐私排除的应用，已取消向 AI 发送");
    };
    // DB 锁释放后、真正提交远程请求前再次实时复核授权与离线态
    if !is_assistant_allowed() {
        return Err("AI 助手授权已关闭或已切换至离线模式，已取消发送");
    }
    let res = dispatch(live_history).await;
    Ok((res, live_history_audit))
}

/// 将本轮助手回复落库，同时将实际参与生成的历史问答审计来源合并写入 `audit_sources`（P0-1 传递依赖继承）。
pub(crate) fn persist_assistant_reply_in(
    c: &Connection,
    conv_key: &str,
    content: String,
    reasoning_opt: Option<String>,
    evidence_for_save: SrAiEvidence,
    live_history_audit: &SrAiAuditSources,
    final_label: String,
    done_ms: i64,
) -> AppResult<SrAiMessage> {
    let mut evidence_for_db = evidence_for_save.clone();
    evidence_for_db.ambient_frames.clear();
    let mut combined_audit = evidence_for_db.audit_sources.unwrap_or_default();
    combined_audit.merge_from(live_history_audit);
    evidence_for_db.audit_sources = Some(combined_audit);
    let ev_json = serde_json::to_string(&evidence_for_db)
        .unwrap_or_else(|_| r#"{"frames":[],"segments":[],"totalFrames":0}"#.into());
    c.execute(
        "INSERT INTO sr_ai_messages (conv_id, role, content, reasoning, evidence_json, model_label, created_at)
         VALUES (?1, 'assistant', ?2, ?3, ?4, ?5, ?6)",
        params![
            conv_key,
            content,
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
        conv_id: conv_key.to_string(),
        role: "assistant".into(),
        content,
        reasoning: reasoning_opt,
        evidence: evidence_for_save,
        attached_segment: None,
        model_label: Some(final_label),
        created_at: done_ms,
        evidence_corrupt: false,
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
    attached_frame_id: Option<i64>,
    channel: Channel<SrAiStreamEvent>,
) -> AppResult<()> {
    let trimmed = content.trim().to_string();
    if trimmed.is_empty() {
        return Err(AppError::msg("问题内容不能为空"));
    }

    let cfg_all = state(&app).settings();
    if cfg_all.general.offline_mode || !cfg_all.screen_record.allow_ai_assistant {
        return Err(AppError::msg(
            "屏幕记忆 AI 助手尚未授权使用模型（或当前处于全局离线模式），请先在「AI 与识别」显式开启助手授权",
        ));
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

    // 1. 确保会话存在、落库用户消息与 RAG 上下文
    let (user_msg_id, conv_title, grounded) = st.db.with(|c| {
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

        let grounded = build_grounded_context(
            c,
            &memory_md,
            &trimmed,
            &scope,
            &dk,
            attached_segment_id,
            attached_frame_id,
        )?;
        let att_json = grounded
            .attached_ref
            .as_ref()
            .and_then(|r| serde_json::to_string(r).ok());
        let user_ev = match grounded.attached_frame.as_ref() {
            Some(f) => SrAiEvidence {
                frames: vec![f.clone()],
                segments: Vec::new(),
                total_frames: 0,
                ambient_frames: Vec::new(),
                audit_sources: Some(SrAiAuditSources {
                    app_ids: vec![f.app_id],
                    segment_ids: Vec::new(),
                    frame_ids: vec![f.id],
                }),
            },
            None => SrAiEvidence::default(),
        };
        let user_ev_json = serde_json::to_string(&user_ev)
            .unwrap_or_else(|_| r#"{"frames":[],"segments":[],"totalFrames":0}"#.into());

        c.execute(
            "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, attached_segment_json, created_at)
             VALUES (?1, 'user', ?2, ?3, ?4, ?5)",
            params![conv_id, trimmed, user_ev_json, att_json, now],
        )?;
        let user_msg_id = c.last_insert_rowid();

        Ok((user_msg_id, title, grounded))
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

    let audit_for_dispatch = evidence_for_save.audit_sources.clone().unwrap_or_default();
    let handle = tauri::async_runtime::spawn(async move {
        // 统一通过 verify_and_dispatch_assistant 执行「前置授权 → DB 重算干净历史 → 锁后二次实时授权复核 → 远程调用」（P0-1 / B5-2）
        let app_gate = app_run.clone();
        let app_call = app_run.clone();
        let model_call = model_spec.clone();
        let sys_call = system_prompt.clone();
        let ch_call = channel.clone();
        let dispatch_out = verify_and_dispatch_assistant(
            &state(&app_run).db,
            &conv_key,
            user_msg_id,
            &audit_for_dispatch,
            attached_frame_id,
            attached_segment_id,
            move || {
                let s = state(&app_gate).settings();
                !s.general.offline_mode && s.screen_record.allow_ai_assistant
            },
            move |live_history| async move {
                let app_attempt = app_call.clone();
                ai::stream_explicit_opts_gated(
                    &app_call,
                    &model_call,
                    &sys_call,
                    &live_history,
                    ai::CustomStreamOptions {
                        temperature,
                        max_tokens,
                        json_object: false,
                        effort: None,
                        timeout: None,
                    },
                    move |_| {
                        let s = state(&app_attempt).settings();
                        if s.general.offline_mode || !s.screen_record.allow_ai_assistant {
                            return Err(AppError::msg(
                                "AI 助手授权已关闭或已切换至离线模式，已取消发送",
                            ));
                        }
                        Ok(())
                    },
                    |piece| match piece {
                        Piece::Text(t) => {
                            let _ = ch_call.send(SrAiStreamEvent::Delta {
                                text: t.to_string(),
                            });
                        }
                        Piece::Reasoning(r) => {
                            let _ = ch_call.send(SrAiStreamEvent::Reasoning {
                                text: r.to_string(),
                            });
                        }
                        Piece::Notice(_) => {}
                    },
                )
                .await
            },
        )
        .await;

        let (res, live_history_audit) = match dispatch_out {
            Ok(pair) => pair,
            Err(msg) => {
                let _ = channel.send(SrAiStreamEvent::Error {
                    message: msg.into(),
                });
                running_chats().lock().remove(&conv_key);
                return;
            }
        };

        match res {
            Ok(comp) => {
                let done_ms = now_ms();
                let reasoning_opt = (!comp.reasoning.trim().is_empty()).then_some(comp.reasoning);
                let final_label = format!("{} · {}", comp.provider_name, comp.model);
                let saved = state(&app_run).db.with(|c| {
                    persist_assistant_reply_in(
                        c,
                        &conv_key,
                        comp.text,
                        reasoning_opt,
                        evidence_for_save,
                        &live_history_audit,
                        final_label,
                        done_ms,
                    )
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stage4_7day_fts_strict_bounds_relaxed_or_and_latest_fallback() {
        let db = crate::storage::Db::open_in_memory().unwrap();
        let target_day = "2026-12-12";
        let old_day = "2026-11-20"; // 远超 7 天窗口
        let (old_start, _) = repo::local_day_bounds(old_day).unwrap();
        let (day_start, day_end) = repo::local_day_bounds(target_day).unwrap();
        let week_start = repo::local_day_bounds("2026-12-06").unwrap().0;

        db.with(|c| {
            let app = repo::upsert_app(
                c,
                &repo::UpsertAppParams {
                    exe_key: "code.exe",
                    display_name: "VS Code",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "flow",
                },
            )?;
            // 1. 插入 15+ 天前的历史帧（含精确匹配词），7 天范围检索必须严格排除它（P1-13）
            let old_fid = repo::insert_frame(
                c,
                &repo::InsertFrameParams {
                    ts_ms: old_start + 3_600_000,
                    session_id: None,
                    app_id: app.id,
                    title_id: None,
                    rel_path: "old.jpg",
                    width: 100,
                    height: 100,
                    bytes: 100,
                    dhash_hex: "00",
                    ocr_text: "SQLite 索引优化迁移记录",
                    fts_extra: "",
                    ocr_blocks_json: None,
                    redactions_json: Some("[]"),
                    kpm: 0,
                },
            )?;
            // 2. 插入 7 天内的 25 帧（顺序 f0..f24），其中 f5 含 SQLite 关键词
            let mut in_window_ids = Vec::new();
            for i in 0..25_i64 {
                let text = if i == 5 {
                    "正在调试 SQLite 索引执行计划"
                } else {
                    "普通代码编辑界面"
                };
                let fid = repo::insert_frame(
                    c,
                    &repo::InsertFrameParams {
                        ts_ms: day_start + (i + 1) * 60_000,
                        session_id: None,
                        app_id: app.id,
                        title_id: None,
                        rel_path: &format!("w{i}.jpg"),
                        width: 100,
                        height: 100,
                        bytes: 100,
                        dhash_hex: "11",
                        ocr_text: text,
                        fts_extra: "",
                        ocr_blocks_json: None,
                        redactions_json: Some("[]"),
                        kpm: 0,
                    },
                )?;
                in_window_ids.push(fid);
            }

            // 严格 7 天 FTS + 长自然语言问句（严格 AND 零命中 → 宽松 OR 召回 f5，且绝不越界返回 old_fid）
            let hits = repo::search_frames_fts_in_range_capture_only(
                c,
                "我昨天在编辑器里排查的那个 SQLite 索引方案是什么",
                None,
                Some(week_start),
                Some(day_end),
                false,
                6,
            )?;
            assert!(
                hits.iter().all(|f| f.id != old_fid && f.ts_ms >= week_start && f.ts_ms < day_end),
                "7-day FTS must never return frames outside [week_start, day_end)"
            );
            assert!(
                hits.iter().any(|f| f.id == in_window_ids[5]),
                "relaxed OR fallback must recall matching in-window frame for long natural-language query"
            );

            // 无命中回退必须取真正最新的 3 帧（f24, f23, f22），而非最早 20 帧的末尾
            let ctx = build_grounded_context(
                c,
                "",
                "完全不存在的火星词xyz999",
                "week",
                target_day,
                None,
                None,
            )?;
            let fallback_ids: Vec<i64> = ctx.evidence.frames.iter().map(|f| f.id).collect();
            assert_eq!(
                fallback_ids,
                vec![in_window_ids[24], in_window_ids[23], in_window_ids[22]],
                "recent fallback must return the truly latest 3 frames"
            );
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn stage5_p213_stream_event_serializes_camel_case_fields() {
        let ev = SrAiStreamEvent::Start {
            conv_id: "conv-123".into(),
            user_msg_id: 42,
            model: "gpt-test".into(),
        };
        let v = serde_json::to_value(&ev).unwrap();
        assert_eq!(v["type"], "start");
        assert_eq!(v["convId"], "conv-123");
        assert_eq!(v["userMsgId"], 42);
        assert_eq!(v["model"], "gpt-test");
        assert!(v.get("conv_id").is_none(), "must not emit snake_case conv_id");
        assert!(v.get("user_msg_id").is_none(), "must not emit snake_case user_msg_id");
    }
}
