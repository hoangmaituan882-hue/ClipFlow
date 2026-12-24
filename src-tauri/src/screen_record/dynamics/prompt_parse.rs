//! ScreenMemo v2 提示词构造、推理剥离、JSON 提取与结果规范化。

use std::collections::HashSet;

use chrono::{Local, TimeZone};
use serde_json::{json, Value};

use crate::error::{AppError, AppResult};
use crate::storage::screen_record::SrFrameItem;

use super::*;

// ───────────────────────── ScreenMemo v2 提示词与 JSON 解析 ─────────────────────────

pub(super) fn fmt_hms_local(ts_ms: i64) -> String {
    Local
        .timestamp_millis_opt(ts_ms)
        .single()
        .map(|dt| dt.format("%H:%M:%S").to_string())
        .unwrap_or_else(|| "00:00:00".into())
}

pub(super) fn fmt_hm_local(ts_ms: i64) -> String {
    Local
        .timestamp_millis_opt(ts_ms)
        .single()
        .map(|dt| dt.format("%H:%M").to_string())
        .unwrap_or_else(|| "00:00".into())
}

pub(super) fn build_segment_system_prompt(english: bool, addon: &str) -> String {
    let mut base = if english {
        r#"You are a factual desktop activity summarizer for a personal screen memory timeline.
Inspect the provided chronologically ordered screenshots and window/OCR activity log for this time segment, then output ONE strict JSON object (no markdown fences, no commentary outside JSON).

Schema:
{
  "title": "Concise 4-10 word factual title of what happened (no timestamps)",
  "overall_summary": "1-3 crisp neutral sentences describing what the user worked on, viewed, or changed. No fluff, no 'the user was seen', no invented intent.",
  "steps": [
    { "from_image": 1, "to_image": 2, "label": "Short phase label", "detail": "One sentence detail", "highlight": true }
  ],
  "entities": [
    { "type": "project|file|url|person|tool|topic", "name": "Name", "note": "Optional brief context" }
  ],
  "notes": ["Up to 4 concrete facts, numbers, URLs, error codes, or decisions visible on screen"],
  "key_actions": [
    { "type": "login|payment|download|delete|send|permission|install|other", "app": "App name", "ref_image": 1, "detail": "Only record genuine sensitive/irreversible actions; otherwise leave []" }
  ],
  "categories": ["1-3 keys chosen from: coding, writing, reading, design, meeting, chat, browsing, media, planning, learning, system, idle"],
  "frames": [
    { "image": 1, "note": "Why this frame is representative" }
  ]
}

Rules:
- Stay strictly factual and grounded in the images/log. Never copy passwords, tokens, or bank card numbers.
- Mark 2-4 key transition steps with "highlight": true.
- Pick 1-3 representative frame indexes (1-based) in "frames"; if no images were provided, use [] for frames and 1 for from_image/to_image."#
            .to_string()
    } else {
        r#"你是一个客观严谨的个人屏幕记忆动态归纳引擎。
请根据提供的按时间排序的截图与窗口/文字活动日志，输出【唯一一个严格合法的 JSON 对象】（不要输出 Markdown 代码块标记，不要在 JSON 前后写任何解释）。

JSON 结构：
{
  "title": "6～18 字简洁客观的事件标题（不带时间戳，不说废话）",
  "overall_summary": "1～3 句精炼平实的客观摘要，直述做了什么、看了什么或改了什么；不要用『用户正在』之类的套话，不要臆测动机。",
  "steps": [
    { "from_image": 1, "to_image": 2, "label": "简短阶段节点（4～12 字）", "detail": "一句话说明这一步发生了什么", "highlight": true }
  ],
  "entities": [
    { "type": "project|file|url|person|tool|topic", "name": "实体名称", "note": "可选简短补充" }
  ],
  "notes": ["最多 4 条屏幕上出现的关键结论、数据、文件名、报错或网址要点"],
  "key_actions": [
    { "type": "login|payment|download|delete|send|permission|install|other", "app": "应用名", "ref_image": 1, "detail": "仅记录真正敏感或不可逆的操作（登录/支付/删除/发送/下载/授权）；没有则留空数组 []" }
  ],
  "categories": ["从以下英文键中选 1～3 个：coding, writing, reading, design, meeting, chat, browsing, media, planning, learning, system, idle"],
  "frames": [
    { "image": 1, "note": "一句话说明这张代表帧的画面" }
  ]
}

铁律：
- 完全忠实于截图与日志内容，绝不编造未出现的细节；绝不抄写密码、令牌或银行卡号。
- 严禁输出任何思考过程、分析草稿、审题自语或 Markdown 围栏；所有字段（title、overall_summary、steps、notes）必须使用自然流畅的简体中文（专有名词、应用名、文件名与代码标识除外）。
- 标出 2～4 个最重要的转折步骤（"highlight": true）。
- 在 "frames" 中选出 1～3 张最具代表性的截图序号（从 1 开始）；若本次无截图输入，frames 输出 []。"#
            .to_string()
    };

    let extra = addon.trim();
    if !extra.is_empty() {
        base.push_str(if english {
            "\n\nAdditional user preferences:\n"
        } else {
            "\n\n补充个人偏好：\n"
        });
        base.push_str(extra);
    }
    base
}

/// 剥离模型可能混在正文里的 `<think>...</think>`（含未闭合 `<think>` 与前置无开头标签的 `</think>`）。
pub(crate) fn strip_reasoning_text(raw: &str) -> String {
    let mut s = raw.replace("\r\n", "\n");
    // 1. 移除成对或未闭合的 `<think>...</think>`（ASCII 大小写不敏感，字节偏移严格一一对应）
    loop {
        let lower = s.to_ascii_lowercase();
        let Some(open) = lower.find("<think>") else {
            break;
        };
        let after = open + "<think>".len();
        if let Some(rel_close) = lower[after..].find("</think>") {
            let close_end = after + rel_close + "</think>".len();
            s.replace_range(open..close_end, "");
        } else {
            // 未闭合的思考标签：说明输出在思考阶段被截断，直接裁掉后面全部思考内容
            s.truncate(open);
            break;
        }
    }
    // 2. 兼容部分推理模板（如 DeepSeek-R1/vLLM 将 `<think>` 写在 prompt 模板里），正文开头直接是思考直到 `</think>`
    let lower = s.to_ascii_lowercase();
    if let Some(close) = lower.rfind("</think>") {
        s = s[close + "</think>".len()..].to_string();
    }
    s.trim().to_string()
}

/// 判断一段摘要文本是否明显属于泄露的模型思考/审题草稿而非面向用户的人话摘要。
pub(super) fn is_malformed_summary_text(text: &str) -> bool {
    let t = text.trim();
    if t.is_empty() {
        return true;
    }
    let lower = t.to_ascii_lowercase();
    let leak_prefixes = [
        "we need ",
        "we should ",
        "let's inspect",
        "let's analyze",
        "lets analyze",
        "need analyze",
        "need produce",
        "output json",
        "<think",
        "我们来分析",
        "我们需要输出",
        "我们需要根据",
        "首先分析",
        "让我分析",
        "让我看看这些截图",
        "现在分析",
    ];
    if leak_prefixes.iter().any(|p| lower.starts_with(p)) {
        return true;
    }
    let leak_markers = [
        "need produce json",
        "answer only json",
        "answer with json only",
        "strict json object",
        "严格合法 json",
        "no markdown",
        "无 markdown",
        "\"overall_summary\"",
        "overall_summary:",
        "key_actions:",
        "highlight: true",
        "from_image",
        "to_image",
        "notes 最多",
    ];
    leak_markers.iter().any(|m| lower.contains(m))
}

/// 检测已落库的一条动态段是否属于历史思考链泄露/损坏的伪成功记录。
pub fn is_segment_malformed(seg: &DynamicsSegmentRow) -> bool {
    if seg.status != "completed" {
        return false;
    }
    let parsed: Option<Value> = seg
        .structured_json
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok());
    let title = parsed
        .as_ref()
        .and_then(|v| v["title"].as_str())
        .or_else(|| seg.output_text.as_deref().and_then(|s| s.lines().next()))
        .unwrap_or("")
        .trim();
    let summary = parsed
        .as_ref()
        .and_then(|v| v["overall_summary"].as_str())
        .or(seg.output_text.as_deref())
        .unwrap_or("")
        .trim();
    if is_malformed_summary_text(title) || is_malformed_summary_text(summary) {
        return true;
    }
    false
}

/// 从可能包含思考块、前后说明或 Markdown 代码围栏的模型输出中稳健提取目标 JSON 对象：
/// 枚举全部平衡 `{ ... }` 候选，优先选取最后一个包含核心业务字段的合法对象，不被草稿里的首个 `{` 卡死。
pub(crate) fn extract_json_object(raw: &str) -> Option<Value> {
    let cleaned = strip_reasoning_text(raw);
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
        if v.is_object() {
            return Some(v);
        }
    }
    // 去掉 ```json ... ``` 代码围栏
    let stripped = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```JSON"))
        .or_else(|| trimmed.strip_prefix("```"))
        .map(str::trim)
        .and_then(|s| s.strip_suffix("```"))
        .map(str::trim)
        .unwrap_or(trimmed);
    if let Ok(v) = serde_json::from_str::<Value>(stripped) {
        if v.is_object() {
            return Some(v);
        }
    }

    // 扫描所有顶层平衡的 `{ ... }` 候选对象（正确处理字符串字面量与转义引号）
    let bytes = stripped.as_bytes();
    let mut candidates: Vec<Value> = Vec::new();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] != b'{' {
            i += 1;
            continue;
        }
        let start = i;
        let mut depth: i32 = 0;
        let mut in_str = false;
        let mut escaped = false;
        let mut end_pos: Option<usize> = None;
        for (rel, &b) in bytes[start..].iter().enumerate() {
            if in_str {
                if escaped {
                    escaped = false;
                } else if b == b'\\' {
                    escaped = true;
                } else if b == b'"' {
                    in_str = false;
                }
                continue;
            }
            match b {
                b'"' => in_str = true,
                b'{' => depth += 1,
                b'}' => {
                    depth -= 1;
                    if depth == 0 {
                        end_pos = Some(start + rel);
                        break;
                    }
                }
                _ => {}
            }
        }
        if let Some(end) = end_pos {
            if let Ok(v) = serde_json::from_str::<Value>(&stripped[start..=end]) {
                if v.is_object() {
                    candidates.push(v);
                    i = end + 1;
                    continue;
                }
            }
        }
        i = start + 1;
    }

    if candidates.is_empty() {
        return None;
    }
    let has_expected_keys = |v: &Value| {
        v.get("title").and_then(Value::as_str).is_some()
            || v.get("overall_summary").and_then(Value::as_str).is_some()
            || v.get("same_event").and_then(Value::as_bool).is_some()
            || v.get("entries").and_then(Value::as_array).is_some()
    };
    candidates
        .iter()
        .rev()
        .find(|v| has_expected_keys(v))
        .cloned()
        .or_else(|| candidates.pop())
}

/// 将模型输出的 JSON 严格规整为 ScreenMemo v2 结构（拒绝思考链泄露与非 JSON 文本伪成功入库）。
pub(super) fn normalize_v2_result(
    raw_text: &str,
    seg: &DynamicsSegmentRow,
    sent_frames: &[SrFrameItem],
    lang_code: &str,
) -> AppResult<(Value, String, Vec<String>)> {
    let obj = extract_json_object(raw_text)
        .ok_or_else(|| AppError::msg("模型未返回合法 JSON 摘要"))?;

    let title = obj["title"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_default();

    let overall_summary = obj["overall_summary"]
        .as_str()
        .or_else(|| obj["summary"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| title.clone());

    if title.is_empty() || overall_summary.is_empty() {
        return Err(AppError::msg("模型返回的 JSON 缺少标题或摘要字段"));
    }
    if is_malformed_summary_text(&title) || is_malformed_summary_text(&overall_summary) {
        return Err(AppError::msg("模型输出混入了思考草稿，已拦截避免污染时间线"));
    }

    let frame_at = |idx_1based: i64| -> Option<&SrFrameItem> {
        if idx_1based <= 0 || sent_frames.is_empty() {
            return None;
        }
        let i = (idx_1based - 1) as usize;
        sent_frames.get(i.min(sent_frames.len().saturating_sub(1)))
    };

    let mut steps_out = Vec::new();
    if let Some(arr) = obj["steps"].as_array() {
        let count = arr.len().max(1);
        for (idx, item) in arr.iter().enumerate() {
            let label = item["label"].as_str().map(str::trim).unwrap_or("");
            let detail = item["detail"].as_str().map(str::trim).unwrap_or("");
            if label.is_empty() && detail.is_empty() {
                continue;
            }
            let from_idx = item["from_image"].as_i64().unwrap_or(0);
            let to_idx = item["to_image"].as_i64().unwrap_or(from_idx);
            let f_from = frame_at(from_idx);
            let f_to = frame_at(to_idx);
            let frac_start = seg.start_ms + ((seg.end_ms - seg.start_ms) * (idx as i64)) / (count as i64);
            let frac_end = seg.start_ms + ((seg.end_ms - seg.start_ms) * ((idx + 1) as i64)) / (count as i64);
            let start_ms = f_from
                .map(|f| f.ts_ms)
                .unwrap_or(frac_start)
                .clamp(seg.start_ms, seg.end_ms);
            let end_ms = f_to
                .map(|f| f.ts_ms)
                .unwrap_or(frac_end)
                .clamp(start_ms, seg.end_ms);
            steps_out.push(json!({
                "start_ms": start_ms,
                "end_ms": end_ms,
                "label": if label.is_empty() { detail.chars().take(18).collect::<String>() } else { label.to_string() },
                "detail": detail,
                "highlight": item["highlight"].as_bool().unwrap_or(idx == 0 || idx + 1 == count),
                "from_frame": f_from.map(|f| f.id.to_string()),
                "to_frame": f_to.map(|f| f.id.to_string()),
            }));
        }
    }
    steps_out.sort_by_key(|s| s["start_ms"].as_i64().unwrap_or(seg.start_ms));

    let mut entities_out = Vec::new();
    if let Some(arr) = obj["entities"].as_array() {
        for item in arr.iter().take(16) {
            let name = item["name"].as_str().map(str::trim).unwrap_or("");
            if name.is_empty() {
                continue;
            }
            let etype = item["type"].as_str().map(str::trim).unwrap_or("topic");
            let note = item["note"].as_str().map(str::trim).filter(|s| !s.is_empty());
            entities_out.push(json!({
                "type": etype,
                "name": name,
                "note": note,
            }));
        }
    }

    let notes_out: Vec<String> = obj["notes"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::trim))
                .filter(|s| !s.is_empty())
                .take(8)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();

    let mut actions_out = Vec::new();
    if let Some(arr) = obj["key_actions"].as_array() {
        for item in arr.iter().take(8) {
            let detail = item["detail"].as_str().map(str::trim).unwrap_or("");
            let atype = item["type"].as_str().map(str::trim).unwrap_or("other");
            if detail.is_empty() {
                continue;
            }
            let ref_idx = item["ref_image"].as_i64().unwrap_or(0);
            let rf = frame_at(ref_idx);
            actions_out.push(json!({
                "type": atype,
                "app": item["app"].as_str().map(str::trim).unwrap_or(""),
                "detail": detail,
                "ref_ms": rf.map(|f| f.ts_ms).unwrap_or(seg.start_ms),
                "ref_image": rf.map(|f| f.id.to_string()),
            }));
        }
    }

    let mut categories: Vec<String> = obj["categories"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(|s| s.trim().to_ascii_lowercase()))
                .filter(|s| !s.is_empty())
                .take(4)
                .collect()
        })
        .unwrap_or_default();
    if categories.is_empty() {
        categories.push("browsing".into());
    }

    let mut frames_out = Vec::new();
    let mut seen_frames = HashSet::new();
    if let Some(arr) = obj["frames"].as_array() {
        for item in arr.iter().take(4) {
            let idx = item["image"].as_i64().unwrap_or(0);
            if let Some(f) = frame_at(idx) {
                if seen_frames.insert(f.id) {
                    frames_out.push(json!({
                        "frame": f.id.to_string(),
                        "note": item["note"].as_str().map(str::trim).unwrap_or(""),
                    }));
                }
            }
        }
    }
    if frames_out.is_empty() && !sent_frames.is_empty() {
        let mid = sent_frames.len() / 2;
        if let Some(f) = sent_frames.get(mid) {
            frames_out.push(json!({ "frame": f.id.to_string(), "note": "" }));
        }
    }

    let v2 = json!({
        "v": 2,
        "lang": lang_code,
        "title": title,
        "overall_summary": overall_summary,
        "steps": steps_out,
        "entities": entities_out,
        "notes": notes_out,
        "key_actions": actions_out,
        "categories": categories,
        "frames": frames_out,
        "originals": []
    });
    let output_text = format!("{title}\n\n{overall_summary}");
    Ok((v2, output_text, categories))
}

/// 从流式 JSON 文本里实时抽出 `title` 和 `overall_summary` 做友好流式预览（先剥离思考标签，不给用户看生 JSON）。
pub(super) fn extract_stream_preview(buf: &str) -> String {
    let cleaned = strip_reasoning_text(buf);
    let buf = cleaned.as_str();
    fn grab_json_string(src: &str, key: &str) -> Option<String> {
        let needle = format!("\"{key}\"");
        let pos = src.find(&needle)?;
        let rest = &src[pos + needle.len()..];
        let colon = rest.find(':')?;
        let after = rest[colon + 1..].trim_start();
        if !after.starts_with('"') {
            return None;
        }
        let mut out = String::new();
        let mut escaped = false;
        for ch in after[1..].chars() {
            if escaped {
                match ch {
                    'n' => out.push(' '),
                    't' => out.push(' '),
                    other => out.push(other),
                }
                escaped = false;
                continue;
            }
            if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                break;
            } else {
                out.push(ch);
            }
        }
        Some(out)
    }

    let title = grab_json_string(buf, "title").unwrap_or_default();
    let summary = grab_json_string(buf, "overall_summary").unwrap_or_default();
    if !title.is_empty() && !summary.is_empty() {
        format!("{title}\n{summary}")
    } else if !title.is_empty() {
        title
    } else if !summary.is_empty() {
        format!("\n{summary}")
    } else {
        String::new()
    }
}

