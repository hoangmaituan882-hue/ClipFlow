//! AI 自然语言补充空白/离开时段引擎（AI 结构化解析 + 离线本地规则降级 + 事务原子写入）。
//!
//! 设计原则：
//! - 归类直接并入现有分类（`flow` / `create` / `browse` / `distract` / `away`）或干净的活动标签
//!   （`sleep` / `rest` / `phone` / `meeting` / `study` / `exercise` 或用户自定义新分类），绝不造「手动分类」；
//! - 来源在数据库强制落为 `source = 'manual'`，与自动采集严格区分；
//! - 写入前由用户确认草稿，写入时自动裁剪重叠 `away` 段并默认避让已有自动活跃段。

use chrono::{Local, TimeZone};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use crate::ai::{self, CustomStreamOptions, Prepared};
use crate::error::{AppError, AppResult};
use crate::events;
use crate::screen_record::dynamics;
use crate::state::state;
use crate::storage::now_ms;
use crate::storage::screen_record::{
    self as repo, DayGapItem, ManualSessionInput, UpdateManualSessionInput,
};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManualBackfillDraft {
    pub start_ms: i64,
    pub end_ms: i64,
    /// `flow` | `create` | `browse` | `distract` | `away`
    pub stage: String,
    /// 直接并入已有或新活动分类的标签（`sleep` | `rest` | `phone` | `meeting` | `study` | `exercise` 或自定义新分类）
    pub manual_tag: Option<String>,
    pub project_id: Option<String>,
    pub note: String,
    /// 与已有自动采集会话的重叠时长（毫秒），供确认卡展示冲突提示
    #[serde(default)]
    pub overlap_auto_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseBackfillResult {
    pub day_key: String,
    pub entries: Vec<ManualBackfillDraft>,
    /// `ai` | `local`
    pub parser_mode: String,
    pub model_label: Option<String>,
    pub warning: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyBackfillResult {
    pub created_ids: Vec<i64>,
    pub inserted_count: usize,
}

pub fn list_day_gaps(
    app: &AppHandle,
    day_key: Option<&str>,
    min_gap_mins: u32,
) -> AppResult<Vec<DayGapItem>> {
    let dk = day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    state(app)
        .db
        .with(|c| repo::detect_day_gaps(c, &dk, min_gap_mins))
}

fn fmt_hm(ts_ms: i64) -> String {
    Local
        .timestamp_millis_opt(ts_ms)
        .single()
        .map(|dt| dt.format("%H:%M").to_string())
        .unwrap_or_else(|| "00:00".into())
}

fn hm_to_day_ms(day_key: &str, hh: u32, mm: u32) -> Option<i64> {
    if hh > 24 || mm >= 60 || (hh == 24 && mm > 0) {
        return None;
    }
    let (day_start, day_end) = repo::local_day_bounds(day_key).ok()?;
    if hh == 24 {
        return Some(day_end);
    }
    let date = repo::parse_day_key(day_key).ok()?;
    let ndt = date.and_hms_opt(hh, mm, 0)?;
    Local
        .from_local_datetime(&ndt)
        .earliest()
        .map(|dt| dt.timestamp_millis())
        .or(Some(day_start + (i64::from(hh) * 60 + i64::from(mm)) * 60_000))
}

fn parse_hhmm_str(day_key: &str, s: &str) -> Option<i64> {
    let clean = s.trim();
    let (h_str, m_str) = clean.split_once(':')?;
    let h: u32 = h_str.trim().parse().ok()?;
    let m: u32 = m_str.trim().chars().take(2).collect::<String>().parse().ok()?;
    hm_to_day_ms(day_key, h, m)
}

fn classify_activity(text: &str) -> (&'static str, Option<&'static str>, String) {
    let lower = text.to_ascii_lowercase();
    let note = clean_activity_note(text);
    if text.contains("睡") || text.contains("午休") || text.contains("小憩") || text.contains("打盹") || lower.contains("sleep") || lower.contains("nap") {
        let label = if note.is_empty() { "睡觉".into() } else { note };
        return ("away", Some("sleep"), label);
    }
    if text.contains("手机")
        || text.contains("刷抖音")
        || text.contains("刷视频")
        || lower.contains("刷b站")
        || lower.contains("b站")
        || lower.contains("bilibili")
        || text.contains("刷微博")
        || text.contains("打游戏")
        || lower.contains("phone")
    {
        let label = if note.is_empty() { "玩手机".into() } else { note };
        return ("distract", Some("phone"), label);
    }
    if text.contains("开会") || text.contains("会议") || text.contains("讨论") || text.contains("白板") || text.contains("沟通") || text.contains("面试") || lower.contains("meeting") {
        let label = if note.is_empty() { "线下会议".into() } else { note };
        return ("create", Some("meeting"), label);
    }
    if text.contains("看书") || text.contains("读书") || text.contains("阅读") || text.contains("学习") || text.contains("背单词") || text.contains("写笔记") || lower.contains("read") || lower.contains("study") {
        let label = if note.is_empty() { "阅读学习".into() } else { note };
        return ("flow", Some("study"), label);
    }
    if text.contains("运动") || text.contains("跑步") || text.contains("健身") || text.contains("散步") || text.contains("遛") || text.contains("通勤") || text.contains("出门") || text.contains("开车") || lower.contains("walk") || lower.contains("gym") {
        let label = if note.is_empty() { "运动出行".into() } else { note };
        return ("away", Some("exercise"), label);
    }
    if text.contains("吃饭") || text.contains("午饭") || text.contains("晚饭") || text.contains("早饭") || text.contains("外卖") || text.contains("休息") || text.contains("喝咖啡") || lower.contains("lunch") || lower.contains("dinner") || lower.contains("rest") {
        let label = if note.is_empty() { "休息用餐".into() } else { note };
        return ("away", Some("rest"), label);
    }
    let label = if note.is_empty() { "离线活动".into() } else { note };
    ("away", None, label)
}

fn clean_activity_note(clause: &str) -> String {
    let mut s = clause.trim().to_string();
    for pat in [
        "今天", "刚才", "刚刚", "那段空白", "这段空白", "空白时段", "帮我把", "帮我记",
        "记成", "记为", "补充为", "补充", "我在", "我一直在", "一直在", "在", "去", "了",
    ] {
        s = s.replace(pat, " ");
    }
    // 去掉时间数字表达式残余
    let mut out = String::new();
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c.is_ascii_digit() || matches!(c, ':' | '：' | '-' | '–' | '—' | '~' | '～') {
            i += 1;
            continue;
        }
        if matches!(c, '点' | '分' | '时' | '到' | '至' | '半') {
            // 仅当附近有数字或连接词时跳过
            let prev_time = i > 0
                && (chars[i - 1].is_ascii_digit()
                    || matches!(chars[i - 1], '点' | '半' | '分' | '午' | '上' | '下' | '晚'));
            let next_time = i + 1 < chars.len()
                && (chars[i + 1].is_ascii_digit() || matches!(chars[i + 1], '半' | '分' | '钟'));
            if prev_time || next_time {
                i += 1;
                continue;
            }
        }
        out.push(c);
        i += 1;
    }
    for prefix in ["上午", "中午", "下午", "晚上", "凌晨", "傍晚", "分钟", "小时", "半小时"] {
        out = out.replace(prefix, " ");
    }
    let compact: String = out
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim_matches(|c: char| matches!(c, '，' | ',' | '。' | '.' | '；' | ';' | '、'))
        .to_string();
    compact.chars().take(36).collect()
}

fn clause_has_explicit_am(clause: &str) -> bool {
    clause.contains("上午")
        || clause.contains("早上")
        || clause.contains("清晨")
        || clause.contains("凌晨")
}

fn clause_has_explicit_pm(clause: &str) -> bool {
    clause.contains("下午")
        || clause.contains("傍晚")
        || clause.contains("晚上")
        || clause.contains("晚间")
}

/// 从单句中解析显式中文/数字时间段（如 `12:30 到 14:00`、`12点半到2点`、`下午2点-3点半`）。
fn extract_clock_range(day_key: &str, clause: &str, inherited_pm: bool) -> Option<(i64, i64)> {
    let mut tokens: Vec<(u32, u32)> = Vec::new();
    let bytes: Vec<char> = clause.chars().collect();
    let mut i = 0usize;
    let explicit_am = clause_has_explicit_am(clause);
    let explicit_pm = clause_has_explicit_pm(clause);
    let clause_pm = if explicit_am {
        false
    } else if explicit_pm {
        true
    } else {
        inherited_pm
    };
    let clause_noon = clause.contains("中午");

    while i < bytes.len() {
        if !bytes[i].is_ascii_digit() {
            i += 1;
            continue;
        }
        let start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        let num_str: String = bytes[start..i].iter().collect();
        let Ok(mut h) = num_str.parse::<u32>() else {
            continue;
        };
        if i < bytes.len() && matches!(bytes[i], ':' | '：') {
            i += 1;
            let m_start = i;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            if m_start < i {
                let m_str: String = bytes[m_start..i].iter().collect();
                if let Ok(m) = m_str.parse::<u32>() {
                    if h <= 24 && m < 60 {
                        if clause_pm && h >= 1 && h <= 11 {
                            h += 12;
                        }
                        tokens.push((h, m));
                    }
                }
            }
        } else if i < bytes.len() && matches!(bytes[i], '点' | '时') {
            i += 1;
            let mut m = 0u32;
            if i < bytes.len() && bytes[i] == '半' {
                m = 30;
                i += 1;
            } else {
                let m_start = i;
                while i < bytes.len() && bytes[i].is_ascii_digit() {
                    i += 1;
                }
                if m_start < i {
                    let m_str: String = bytes[m_start..i].iter().collect();
                    if let Ok(parsed_m) = m_str.parse::<u32>() {
                        if parsed_m < 60 {
                            m = parsed_m;
                        }
                    }
                    if i < bytes.len() && bytes[i] == '分' {
                        i += 1;
                    }
                }
            }
            if h <= 24 {
                if (clause_pm || (clause_noon && h <= 6)) && h >= 1 && h <= 11 {
                    h += 12;
                }
                tokens.push((h, m));
            }
        }
    }

    if tokens.len() < 2 {
        return None;
    }
    let (h0, m0) = tokens[0];
    let (mut h1, m1) = tokens[1];
    // 口语常见："12点半到2点" → 2点自动推断为 14:00
    if h1 < h0 && h1 >= 1 && h1 <= 11 && h0 >= 11 {
        h1 += 12;
    }
    let s0 = hm_to_day_ms(day_key, h0, m0)?;
    let s1 = hm_to_day_ms(day_key, h1, m1)?;
    (s1 > s0).then_some((s0, s1))
}

fn extract_relative_duration_ms(clause: &str) -> Option<i64> {
    if clause.contains("半小时") || clause.contains("半个小时") {
        return Some(30 * 60_000);
    }
    let chars: Vec<char> = clause.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i].is_ascii_digit() {
            let start = i;
            while i < chars.len() && chars[i].is_ascii_digit() {
                i += 1;
            }
            let num: i64 = chars[start..i].iter().collect::<String>().parse().ok()?;
            let tail: String = chars[i..chars.len().min(i + 4)].iter().collect();
            if tail.starts_with("分钟") || tail.starts_with("分") || tail.starts_with("min") {
                return Some(num.clamp(1, 720) * 60_000);
            }
            if tail.starts_with("小时") || tail.starts_with("个小时") || tail.starts_with("h") {
                return Some(num.clamp(1, 12) * 3_600_000);
            }
        } else {
            i += 1;
        }
    }
    None
}

fn pick_gap_for_clause(
    clause: &str,
    gaps: &[DayGapItem],
    hint: Option<(i64, i64)>,
    day_key: &str,
) -> Option<(i64, i64)> {
    if let Some((a, b)) = hint {
        if b > a {
            return Some((a, b));
        }
    }
    let target_window = if clause.contains("中午") {
        (11, 15)
    } else if clause.contains("上午") || clause.contains("早上") {
        (6, 12)
    } else if clause.contains("下午") {
        (13, 19)
    } else if clause.contains("晚上") || clause.contains("晚间") {
        (18, 24)
    } else {
        (0, 24)
    };
    let w0 = hm_to_day_ms(day_key, target_window.0, 0)?;
    let w1 = hm_to_day_ms(day_key, target_window.1, 0)?;

    // 优先找落在提示时段内且最长的一段空白
    if let Some(best) = gaps
        .iter()
        .filter(|g| g.end_ms > w0 && g.start_ms < w1)
        .max_by_key(|g| g.duration_ms)
    {
        return Some((best.start_ms, best.end_ms));
    }
    gaps.last().map(|g| (g.start_ms, g.end_ms))
}

/// 离线/无 AI 时的本地规则解析器（支持多段拆分、中文口语时间、相对时长与空白对齐）。
pub(crate) fn parse_local_backfill(
    day_key: &str,
    prompt: &str,
    gaps: &[DayGapItem],
    hint_range: Option<(i64, i64)>,
    now: i64,
) -> Vec<ManualBackfillDraft> {
    let normalized = prompt
        .replace("然后", "|")
        .replace("接着", "|")
        .replace("之后", "|")
        .replace('，', "|")
        .replace(',', "|")
        .replace('；', "|")
        .replace(';', "|")
        .replace('。', "|");

    let clauses: Vec<&str> = normalized
        .split('|')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();

    let day_bounds = repo::local_day_bounds(day_key).ok();
    let noon_ms = hm_to_day_ms(day_key, 12, 0);
    let mut carried_pm = false;
    let mut last_end_ms: Option<i64> = None;
    let mut out = Vec::new();

    for clause in clauses {
        if clause_has_explicit_am(clause) {
            carried_pm = false;
        } else if clause_has_explicit_pm(clause) {
            carried_pm = true;
        }
        let range = if let Some((s0, s1)) = extract_clock_range(day_key, clause, carried_pm) {
            // 若前一段已到下午且本句未显式写上午、只写 2点-2点半，仅向前顺延到下午（P2-06）
            if !clause_has_explicit_am(clause) {
                if let Some(prev_end) = last_end_ms {
                    if s0 + 12 * 3_600_000 >= prev_end
                        && s0 < prev_end
                        && (prev_end - s0) >= 6 * 3_600_000
                    {
                        Some((s0 + 12 * 3_600_000, s1 + 12 * 3_600_000))
                    } else {
                        Some((s0, s1))
                    }
                } else {
                    Some((s0, s1))
                }
            } else {
                Some((s0, s1))
            }
        } else if let Some(dur) = extract_relative_duration_ms(clause) {
            if let Some(prev_end) = last_end_ms {
                Some((prev_end, prev_end + dur))
            } else if let Some((ha, hb)) = hint_range.filter(|(a, b)| b > a) {
                Some(((hb - dur).max(ha), hb))
            } else if let Some((day_start, day_end)) = day_bounds {
                if now >= day_start && now <= day_end {
                    // 仅当目标日期为当天时才允许以当前时刻作为相对时长锚点（P2-06）
                    Some(((now - dur).max(day_start), now))
                } else if let Some((ga, gb)) = pick_gap_for_clause(clause, gaps, None, day_key) {
                    // 历史日无手选锚点时对齐到目标日期的空白段，不再错误落到今天
                    Some(((gb - dur).max(ga), gb))
                } else {
                    None
                }
            } else {
                None
            }
        } else {
            pick_gap_for_clause(clause, gaps, hint_range, day_key)
        };

        let Some((start_ms, end_ms)) = range else {
            continue;
        };
        if end_ms <= start_ms {
            continue;
        }
        last_end_ms = Some(end_ms);
        if let Some(noon) = noon_ms {
            if end_ms >= noon {
                carried_pm = true;
            }
        }
        let (stage, tag, note) = classify_activity(clause);
        out.push(ManualBackfillDraft {
            start_ms,
            end_ms,
            stage: stage.into(),
            manual_tag: tag.map(str::to_string),
            project_id: None,
            note,
            overlap_auto_ms: 0,
        });
    }
    out
}

pub(crate) fn backfill_ai_allowed(allow_ai_assistant: bool, offline_mode: bool) -> bool {
    allow_ai_assistant && !offline_mode
}

/// 将用户的一句自然语言描述解析为 1 条或多条可确认的手动补充草稿（需显式授权 AI 助手才调用模型，未授权/离线自动走本地规则解析，B1 / D2）。
pub async fn parse_manual_backfill(
    app: &AppHandle,
    day_key: Option<String>,
    prompt: String,
    hint_start_ms: Option<i64>,
    hint_end_ms: Option<i64>,
) -> AppResult<ParseBackfillResult> {
    let trimmed = prompt.trim();
    if trimmed.is_empty() {
        return Err(AppError::msg("请描述这段时间你在做什么，例如「12:30 到 14:00 午睡，14:00 到 14:30 玩手机」"));
    }
    let dk = day_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    let hint = match (hint_start_ms, hint_end_ms) {
        (Some(a), Some(b)) if b > a => Some((a, b)),
        _ => None,
    };

    let (gaps, projects) = state(app).db.with(|c| {
        let g = repo::detect_day_gaps(c, &dk, 3)?;
        let p = repo::list_projects(c)?;
        Ok((g, p))
    })?;

    let cfg_all = state(app).settings();
    let ai_allowed = backfill_ai_allowed(
        cfg_all.screen_record.allow_ai_assistant,
        cfg_all.general.offline_mode,
    );
    let chat_spec = if ai_allowed {
        dynamics::effective_chat_model_spec(app)
    } else {
        None
    };
    let warning: Option<String>;

    if ai_allowed {
        if let Some(spec) = chat_spec {
            let model_label = ai::resolve_model_info(app, Some(&spec))
                .map(|(_, p, m)| format!("{p} · {m}"));
            let mut gap_lines = String::new();
            for g in gaps.iter().take(12) {
                gap_lines.push_str(&format!(
                    "- {} – {}（约 {} 分钟，{}）\n",
                    fmt_hm(g.start_ms),
                    fmt_hm(g.end_ms),
                    (g.duration_ms / 60_000).max(1),
                    if g.kind == "away" { "离开电脑" } else { "空白" }
                ));
            }
            if gap_lines.is_empty() {
                gap_lines.push_str("- 当日暂无明显空白段\n");
            }
            let proj_lines: String = projects
                .iter()
                .filter(|p| !p.archived)
                .take(12)
                .map(|p| format!("- id={} 名称={}", p.id, p.name))
                .collect::<Vec<_>>()
                .join("\n");
            let hint_line = hint
                .map(|(a, b)| format!("用户当前点选的空白时段：{} – {}\n", fmt_hm(a), fmt_hm(b)))
                .unwrap_or_default();

            let sys = r#"你是个人时间记录补录解析器。请把用户的口语描述解析为【唯一一个严格合法的 JSON 对象】（禁止输出思考过程或 Markdown 代码块）：
{
  "entries": [
    {
      "start": "HH:MM",
      "end": "HH:MM",
      "stage": "flow|create|browse|distract|away",
      "category": "sleep|rest|phone|meeting|study|exercise|自定义简短新分类(可选)",
      "project_id": "匹配的项目id或null",
      "note": "简洁自然的人话活动说明，如 午睡、玩手机、团队白板讨论（禁止加『手动』前缀）"
    }
  ]
}
归类规则（直接并入已有分类或干净新分类，不要造『手动』分类）：
- 睡觉/午休/吃饭/休息/运动/通勤 → stage 用 "away"，category 用 "sleep"/"rest"/"exercise"
- 玩手机/刷视频/娱乐 → stage 用 "distract"，category 用 "phone"
- 线下开会/白板讨论/沟通 → stage 用 "create"，category 用 "meeting"
- 看纸质书/离线深度学习 → stage 用 "flow"，category 用 "study"
- 若用户提到多个连续时间段，拆分为多条 entries；若用户省略具体时间，优先贴合用户点选时段或最吻合的当日空白时段。"#;

            let user = format!(
                "日期：{dk}，当前时间：{}\n{}当日空白与离开时段：\n{}{}\n用户输入：{}",
                fmt_hm(now_ms()),
                hint_line,
                gap_lines,
                if proj_lines.is_empty() {
                    String::new()
                } else {
                    format!("已有项目：\n{proj_lines}\n")
                },
                trimmed
            );
            let msgs = vec![Prepared {
                role: "user".into(),
                text: user,
                images: Vec::new(),
            }];
            // 实际发往模型前实时复核助手授权与离线态（B4 / B5）
            let latest_all = state(app).settings();
            if !backfill_ai_allowed(
                latest_all.screen_record.allow_ai_assistant,
                latest_all.general.offline_mode,
            ) {
                let mut local_entries = parse_local_backfill(&dk, trimmed, &gaps, hint, now_ms());
                if local_entries.is_empty() {
                    return Err(AppError::msg(
                        "AI 助手授权已关闭或已切换至离线模式，且本地规则未能识别出起止时间",
                    ));
                }
                attach_overlap_info(app, &mut local_entries)?;
                return Ok(ParseBackfillResult {
                    day_key: dk,
                    entries: local_entries,
                    parser_mode: "local".into(),
                    model_label: None,
                    warning: Some("AI 助手授权已关闭或已切换至离线模式，已使用本地规则解析".into()),
                });
            }
            match ai::stream_explicit_opts(
                app,
                &spec,
                sys,
                &msgs,
                CustomStreamOptions {
                    temperature: 0.0,
                    max_tokens: 1536,
                    json_object: true,
                    effort: Some("low"),
                    timeout: Some(std::time::Duration::from_secs(30)),
                },
                |_| {},
            )
            .await
            {
                Ok(comp) => {
                    if let Some(obj) = dynamics::extract_json_object(&comp.text) {
                        if let Some(arr) = obj["entries"].as_array() {
                            let mut parsed_entries = Vec::new();
                            for item in arr.iter().take(12) {
                                let s_str = item["start"].as_str().unwrap_or("");
                                let e_str = item["end"].as_str().unwrap_or("");
                                let Some(s_ms) = parse_hhmm_str(&dk, s_str) else {
                                    continue;
                                };
                                let Some(e_ms) = parse_hhmm_str(&dk, e_str) else {
                                    continue;
                                };
                                if e_ms <= s_ms {
                                    continue;
                                }
                                let stage = match item["stage"].as_str().unwrap_or("away").trim() {
                                    "flow" => "flow",
                                    "create" => "create",
                                    "browse" => "browse",
                                    "distract" => "distract",
                                    _ => "away",
                                };
                                let cat = item["category"]
                                    .as_str()
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty() && *s != "null" && *s != "other")
                                    .map(|s| s.trim_start_matches("手动").trim_start_matches('·').trim().to_string())
                                    .filter(|s| !s.is_empty());
                                let note = item["note"]
                                    .as_str()
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                    .unwrap_or("离线活动")
                                    .trim_start_matches("手动")
                                    .trim_start_matches('·')
                                    .trim()
                                    .to_string();
                                let proj_id = item["project_id"]
                                    .as_str()
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty() && *s != "null")
                                    .filter(|pid| projects.iter().any(|p| p.id == *pid))
                                    .map(str::to_string);
                                parsed_entries.push(ManualBackfillDraft {
                                    start_ms: s_ms,
                                    end_ms: e_ms,
                                    stage: stage.into(),
                                    manual_tag: cat,
                                    project_id: proj_id,
                                    note: if note.is_empty() { "离线活动".into() } else { note },
                                    overlap_auto_ms: 0,
                                });
                            }
                            if !parsed_entries.is_empty() {
                                attach_overlap_info(app, &mut parsed_entries)?;
                                return Ok(ParseBackfillResult {
                                    day_key: dk,
                                    entries: parsed_entries,
                                    parser_mode: "ai".into(),
                                    model_label,
                                    warning: None,
                                });
                            }
                        }
                    }
                    warning = Some("AI 未返回可解析时段，已自动切换本地规则解析".into());
                }
                Err(err) => {
                    warning = Some(format!("AI 暂不可用（{err}），已使用本地规则解析"));
                }
            }
        } else {
            warning = Some("尚未配置对话 AI 模型，已使用本地规则解析".into());
        }
    } else if cfg_all.general.offline_mode {
        warning = Some("当前处于离线模式，已使用本地规则解析".into());
    } else {
        warning = Some("未授权「AI 助手」，已仅使用本地规则解析（未向模型发送任何数据）".into());
    }

    let mut local_entries = parse_local_backfill(&dk, trimmed, &gaps, hint, now_ms());
    if local_entries.is_empty() {
        return Err(AppError::msg(
            "未能识别出起止时间，请写明大致时间（例如「12:30 到 14:00 午睡」）或先点选一段空白",
        ));
    }
    attach_overlap_info(app, &mut local_entries)?;
    Ok(ParseBackfillResult {
        day_key: dk,
        entries: local_entries,
        parser_mode: "local".into(),
        model_label: None,
        warning,
    })
}

fn attach_overlap_info(app: &AppHandle, entries: &mut [ManualBackfillDraft]) -> AppResult<()> {
    state(app).db.with(|c| {
        for e in entries.iter_mut() {
            e.overlap_auto_ms = repo::overlap_with_auto_ms(c, e.start_ms, e.end_ms)?;
        }
        Ok(())
    })
}

/// 原子批量写入用户确认后的手动补充草稿（强制 `source = 'manual'`），返回新建 ID 供前端一键撤销。
pub fn apply_manual_backfill(
    app: &AppHandle,
    entries: Vec<ManualBackfillDraft>,
    conflict_policy: Option<String>,
) -> AppResult<ApplyBackfillResult> {
    if entries.is_empty() {
        return Err(AppError::msg("没有待保存的补充记录"));
    }
    let policy = conflict_policy.unwrap_or_else(|| "fill_gaps_only".into());
    let created_ids = state(app).db.with(|c| {
        let tx = c.unchecked_transaction()?;
        let mut ids = Vec::new();
        for item in &entries {
            let mut batch = repo::insert_manual_session_multi(
                &tx,
                &ManualSessionInput {
                    start_ms: item.start_ms,
                    end_ms: item.end_ms,
                    stage: item.stage.clone(),
                    project_id: item.project_id.clone(),
                    note: item.note.clone(),
                    manual_tag: item.manual_tag.clone(),
                    conflict_policy: Some(policy.clone()),
                },
            )?;
            ids.append(&mut batch);
        }
        tx.commit()?;
        Ok(ids)
    })?;
    crate::screen_record::bump_session_rev();
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("sessions"));
    Ok(ApplyBackfillResult {
        inserted_count: created_ids.len(),
        created_ids,
    })
}

pub fn update_manual_session(
    app: &AppHandle,
    input: UpdateManualSessionInput,
) -> AppResult<bool> {
    let ok = state(app)
        .db
        .with(|c| repo::update_manual_session(c, &input))?;
    if ok {
        crate::screen_record::bump_session_rev();
        let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("sessions"));
    }
    Ok(ok)
}

pub fn delete_manual_sessions(app: &AppHandle, session_ids: Vec<i64>) -> AppResult<usize> {
    let n = state(app)
        .db
        .with(|c| repo::delete_manual_sessions(c, &session_ids))?;
    if n > 0 {
        crate::screen_record::bump_session_rev();
        let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("sessions"));
    }
    Ok(n)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_parser_splits_sleep_and_phone_clauses() {
        let dk = "2026-12-12";
        let now = hm_to_day_ms(dk, 15, 0).unwrap();
        let entries = parse_local_backfill(
            dk,
            "今天 12:30 到 14:00 在睡觉，然后 14:00 到 14:30 在玩手机",
            &[],
            None,
            now,
        );
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].stage, "away");
        assert_eq!(entries[0].manual_tag.as_deref(), Some("sleep"));
        assert_eq!(entries[0].start_ms, hm_to_day_ms(dk, 12, 30).unwrap());
        assert_eq!(entries[0].end_ms, hm_to_day_ms(dk, 14, 0).unwrap());

        assert_eq!(entries[1].stage, "distract");
        assert_eq!(entries[1].manual_tag.as_deref(), Some("phone"));
        assert_eq!(entries[1].start_ms, hm_to_day_ms(dk, 14, 0).unwrap());
        assert_eq!(entries[1].end_ms, hm_to_day_ms(dk, 14, 30).unwrap());
    }

    #[test]
    fn local_parser_handles_colloquial_chinese_noon_clock_and_gap_alignment() {
        let dk = "2026-12-12";
        let now = hm_to_day_ms(dk, 16, 0).unwrap();
        let entries = parse_local_backfill(dk, "中午12点半到2点午睡", &[], None, now);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].start_ms, hm_to_day_ms(dk, 12, 30).unwrap());
        assert_eq!(entries[0].end_ms, hm_to_day_ms(dk, 14, 0).unwrap());
        assert_eq!(entries[0].stage, "away");

        let gap = DayGapItem {
            start_ms: hm_to_day_ms(dk, 13, 0).unwrap(),
            end_ms: hm_to_day_ms(dk, 14, 15).unwrap(),
            duration_ms: 75 * 60_000,
            kind: "away".into(),
        };
        let aligned = parse_local_backfill(dk, "中午那段空白在看书", &[gap], None, now);
        assert_eq!(aligned.len(), 1);
        assert_eq!(aligned[0].stage, "flow");
        assert_eq!(aligned[0].manual_tag.as_deref(), Some("study"));
        assert_eq!(aligned[0].start_ms, hm_to_day_ms(dk, 13, 0).unwrap());
    }

    #[test]
    fn manual_backfill_carves_away_and_respects_auto_sessions() {
        let db = crate::storage::Db::open_in_memory().expect("db");
        let dk = "2026-12-12";
        let t1200 = hm_to_day_ms(dk, 12, 0).unwrap();
        let t1300 = hm_to_day_ms(dk, 13, 0).unwrap();
        let t1400 = hm_to_day_ms(dk, 14, 0).unwrap();
        let t1500 = hm_to_day_ms(dk, 15, 0).unwrap();

        db.with(|c| {
            // 12:00 - 15:00 有一条自动离开段
            c.execute(
                "INSERT INTO sr_sessions (start_ms, end_ms, stage, source, keystrokes, brief_glance)
                 VALUES (?1, ?2, 'away', 'away', 0, 0)",
                rusqlite::params![t1200, t1500],
            )?;
            // 13:00 - 14:00 手动补充「午睡」→ 应把原 away 切为 [12:00..13:00] 和 [14:00..15:00]
            let ids = repo::insert_manual_session_multi(
                c,
                &ManualSessionInput {
                    start_ms: t1300,
                    end_ms: t1400,
                    stage: "away".into(),
                    project_id: None,
                    note: "午睡".into(),
                    manual_tag: Some("sleep".into()),
                    conflict_policy: Some("fill_gaps_only".into()),
                },
            )?;
            assert_eq!(ids.len(), 1);
            let mut stmt = c.prepare(
                "SELECT start_ms, end_ms, source, manual_tag FROM sr_sessions ORDER BY start_ms ASC",
            )?;
            let rows: Vec<(i64, i64, String, Option<String>)> = stmt
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            assert_eq!(rows.len(), 3);
            assert_eq!(rows[0], (t1200, t1300, "away".into(), None));
            assert_eq!(rows[1], (t1300, t1400, "manual".into(), Some("sleep".into())));
            assert_eq!(rows[2], (t1400, t1500, "away".into(), None));

            // 仅删 manual 记录不伤及 away 段
            let deleted = repo::delete_manual_sessions(c, &ids)?;
            assert_eq!(deleted, 1);
            let left: i64 = c.query_row("SELECT COUNT(*) FROM sr_sessions", [], |r| r.get(0))?;
            assert_eq!(left, 2);
            Ok(())
        })
        .expect("carve test");
    }

    #[test]
    fn stage4_backfill_am_pm_isolation_bilibili_case_and_historical_day() {
        let dk = "2026-12-12";
        let now = hm_to_day_ms(dk, 17, 0).unwrap();
        // 1. 下午词绝不向前回溯污染上午分句，且大写「刷B站」正确识别为 distract/phone（P2-06）
        let entries = parse_local_backfill(
            dk,
            "上午9点到10点开会，下午2点到3点刷B站",
            &[],
            None,
            now,
        );
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].start_ms, hm_to_day_ms(dk, 9, 0).unwrap());
        assert_eq!(entries[0].end_ms, hm_to_day_ms(dk, 10, 0).unwrap());
        assert_eq!(entries[0].stage, "create");
        assert_eq!(entries[1].start_ms, hm_to_day_ms(dk, 14, 0).unwrap());
        assert_eq!(entries[1].end_ms, hm_to_day_ms(dk, 15, 0).unwrap());
        assert_eq!(entries[1].stage, "distract");
        assert_eq!(entries[1].manual_tag.as_deref(), Some("phone"));

        // 2. 历史日期无手选锚点且无空白段时，相对时长不回落到今天的 now（P2-06）
        let hist_dk = "2026-12-01";
        let no_gap = parse_local_backfill(hist_dk, "看书30分钟", &[], None, now);
        assert!(
            no_gap.is_empty(),
            "historical day relative duration without anchor/gap must not land on today"
        );

        // 历史日存在空白段时，对齐到目标历史日的空白段内
        let hist_gap = DayGapItem {
            start_ms: hm_to_day_ms(hist_dk, 14, 0).unwrap(),
            end_ms: hm_to_day_ms(hist_dk, 15, 0).unwrap(),
            duration_ms: 60 * 60_000,
            kind: "blank".into(),
        };
        let aligned = parse_local_backfill(hist_dk, "看书30分钟", &[hist_gap], None, now);
        assert_eq!(aligned.len(), 1);
        assert_eq!(aligned[0].start_ms, hm_to_day_ms(hist_dk, 14, 30).unwrap());
        assert_eq!(aligned[0].end_ms, hm_to_day_ms(hist_dk, 15, 0).unwrap());
    }
}
