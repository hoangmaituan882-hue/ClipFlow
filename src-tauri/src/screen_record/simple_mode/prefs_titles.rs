use std::borrow::Cow;
use std::collections::{HashMap, HashSet};

use rusqlite::{params, Connection, OptionalExtension};

use crate::error::{AppError, AppResult};
use crate::screen_record::rules;
use crate::storage::screen_record::SrSessionItem;

use super::*;

const KV_KEY: &str = "sr_simple_threads_v1";
const HEADLINE_KV_KEY: &str = "sr_simple_headlines_v1";

// ───────────────────────── Prefs 读写 ─────────────────────────

pub(super) fn load_prefs(conn: &Connection) -> SimplePrefs {
    let raw: Option<String> = conn
        .query_row("SELECT value FROM kv WHERE key = ?1", [KV_KEY], |r| r.get(0))
        .optional()
        .ok()
        .flatten();
    raw.and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub(super) fn load_ai_headlines(conn: &Connection) -> HashMap<String, String> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM kv WHERE key = ?1",
            [HEADLINE_KV_KEY],
            |r| r.get(0),
        )
        .optional()
        .ok()
        .flatten();
    raw.and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub(super) fn save_ai_headline(conn: &Connection, day_key: &str, headline: &str) -> AppResult<()> {
    let mut map = load_ai_headlines(conn);
    map.insert(day_key.to_string(), headline.to_string());
    // 最多保留最近 60 天的 AI 润色标题，防止 kv 无限增长
    if map.len() > 60 {
        let mut keys: Vec<String> = map.keys().cloned().collect();
        keys.sort();
        for old_key in keys.into_iter().take(map.len() - 60) {
            map.remove(&old_key);
        }
    }
    let raw = serde_json::to_string(&map)
        .map_err(|e| AppError::msg(format!("保存大标题缓存失败：{e}")))?;
    conn.execute(
        "INSERT INTO kv(key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![HEADLINE_KV_KEY, raw],
    )?;
    Ok(())
}

/// 批量加载一组帧的 `ocr_blocks_json`（零侵入现有 `SrFrameItem` SQL，单次 IN 查询极速完成）。
pub(super) fn load_frame_meta_map(conn: &Connection, frame_ids: &[i64]) -> HashMap<i64, FrameMetaJson> {
    let mut map = HashMap::new();
    if frame_ids.is_empty() {
        return map;
    }
    let mut unique: Vec<i64> = frame_ids.to_vec();
    unique.sort_unstable();
    unique.dedup();
    for chunk in unique.chunks(200) {
        let placeholders = vec!["?"; chunk.len()].join(",");
        let sql = format!(
            "SELECT id, ocr_blocks_json FROM sr_frames
             WHERE id IN ({placeholders}) AND ocr_blocks_json IS NOT NULL"
        );
        let Ok(mut stmt) = conn.prepare(&sql) else {
            continue;
        };
        let params_vec: Vec<rusqlite::types::Value> =
            chunk.iter().map(|&id| rusqlite::types::Value::Integer(id)).collect();
        if let Ok(rows) = stmt.query_map(rusqlite::params_from_iter(params_vec), |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
        }) {
            for (id, raw) in rows.flatten() {
                map.insert(id, parse_frame_meta(&raw));
            }
        };
    }
    map
}

pub(super) fn find_match_rects(blocks: &[FrameOcrBox], query: &str) -> Vec<[f32; 4]> {
    if blocks.is_empty() {
        return Vec::new();
    }
    let lower = query.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return Vec::new();
    }
    let mut exact: Vec<[f32; 4]> = blocks
        .iter()
        .filter(|b| b.t.to_ascii_lowercase().contains(&lower))
        .take(4)
        .map(|b| b.b)
        .collect();
    if !exact.is_empty() {
        return exact;
    }
    let tokens: Vec<&str> = lower
        .split(|c: char| c.is_whitespace() || c == ',' || c == '，' || c == ';' || c == '；')
        .filter(|tok| tok.chars().count() >= 2)
        .collect();
    if tokens.is_empty() {
        return Vec::new();
    }
    for b in blocks {
        let bt = b.t.to_ascii_lowercase();
        if tokens.iter().any(|tok| bt.contains(tok)) {
            exact.push(b.b);
            if exact.len() >= 4 {
                break;
            }
        }
    }
    exact
}

pub(super) fn save_prefs(conn: &Connection, prefs: &SimplePrefs) -> AppResult<()> {
    let raw = serde_json::to_string(prefs)
        .map_err(|e| AppError::msg(format!("序列化简洁模式主题配置失败：{e}")))?;
    conn.execute(
        "INSERT INTO kv(key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![KV_KEY, raw],
    )?;
    Ok(())
}

// ───────────────────────── Thread 聚类与配色 ─────────────────────────

pub(super) fn fnv1a_u64(key: &str) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in key.as_bytes() {
        h ^= u64::from(*b);
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

pub(super) fn stable_hash_index(key: &str) -> usize {
    // FNV-1a 64-bit 稳定映射到 10 组 Screencap 身份色
    (fnv1a_u64(key) as usize) % 10
}

pub(super) fn clean_host(raw: &str) -> String {
    let s = raw.trim().to_ascii_lowercase();
    s.strip_prefix("www.").unwrap_or(&s).to_string()
}

pub(super) fn friendly_site_name(host: &str) -> String {
    match host {
        "github.com" => "GitHub".into(),
        "gitlab.com" => "GitLab".into(),
        "news.ycombinator.com" => "Hacker News".into(),
        "wikipedia.org" | "en.wikipedia.org" | "zh.wikipedia.org" => "Wikipedia".into(),
        "bilibili.com" => "哔哩哔哩".into(),
        "douyu.com" => "斗鱼".into(),
        "huya.com" => "虎牙".into(),
        "youtube.com" => "YouTube".into(),
        "x.com" | "twitter.com" => "X".into(),
        "bsky.app" => "Bluesky".into(),
        "zhihu.com" => "知乎".into(),
        "xiaohongshu.com" => "小红书".into(),
        "weibo.com" => "微博".into(),
        "douyin.com" => "抖音".into(),
        "juejin.cn" => "掘金".into(),
        "douban.com" => "豆瓣".into(),
        "reddit.com" => "Reddit".into(),
        "notion.so" => "Notion".into(),
        "figma.com" => "Figma".into(),
        "linear.app" => "Linear".into(),
        "chat.openai.com" | "chatgpt.com" => "ChatGPT".into(),
        "claude.ai" => "Claude".into(),
        "gemini.google.com" => "Gemini".into(),
        "aistudio.google.com" => "Google AI Studio".into(),
        "chat.deepseek.com" => "DeepSeek".into(),
        "perplexity.ai" => "Perplexity".into(),
        "developer.apple.com" => "Apple Developer".into(),
        "developer.mozilla.org" => "MDN".into(),
        "learn.microsoft.com" => "Microsoft Learn".into(),
        "stackoverflow.com" => "Stack Overflow".into(),
        _ => host
            .split('.')
            .next()
            .filter(|s| !s.is_empty())
            .map(|s| {
                let mut ch = s.chars();
                match ch.next() {
                    Some(c) => c.to_uppercase().collect::<String>() + ch.as_str(),
                    None => host.to_string(),
                }
            })
            .unwrap_or_else(|| host.to_string()),
    }
}

pub(super) fn stage_to_category(stage: &str) -> &'static str {
    match stage {
        "flow" | "create" => "work",
        "browse" => "study",
        "distract" => "leisure",
        _ => "chores",
    }
}

pub(super) fn resolve_merged_key(key: &str, merges: &HashMap<String, String>) -> String {
    let mut cur = key.to_string();
    let mut visited = HashSet::new();
    while let Some(next) = merges.get(&cur) {
        if !visited.insert(cur.clone()) || next == &cur {
            break;
        }
        cur = next.clone();
    }
    cur
}

#[derive(Clone, Debug, Default)]
pub(super) struct CatalogMeta {
    pub(super) exe_paths: HashMap<i64, String>,
    pub(super) app_names_by_exe: HashMap<String, String>,
    pub(super) project_names: HashMap<String, String>,
}

pub(super) fn load_catalog_meta(conn: &Connection) -> CatalogMeta {
    let mut meta = CatalogMeta::default();
    if let Ok(mut stmt) =
        conn.prepare("SELECT id, exe_key, display_name, exe_path FROM sr_apps")
    {
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
            ))
        }) {
            for (id, exe_key, display_name, exe_path) in rows.flatten() {
                let lower = exe_key.trim().to_ascii_lowercase();
                if !lower.is_empty() && !display_name.trim().is_empty() {
                    meta.app_names_by_exe.insert(lower, display_name);
                }
                if let Some(p) = exe_path.filter(|s| !s.trim().is_empty()) {
                    meta.exe_paths.insert(id, p);
                }
            }
        }
    }
    if let Ok(mut stmt) = conn.prepare("SELECT id, name FROM sr_projects") {
        if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
            for (id, name) in rows.flatten() {
                if !id.trim().is_empty() && !name.trim().is_empty() {
                    meta.project_names.insert(id, name);
                }
            }
        }
    }
    meta
}

fn strip_leading_unread_badge(s: &str) -> &str {
    let trimmed = s.trim_start();
    for (open, close) in [('(', ')'), ('[', ']')] {
        if let Some(rest) = trimmed.strip_prefix(open) {
            if let Some(end_idx) = rest.find(close) {
                let inside = &rest[..end_idx];
                if !inside.is_empty()
                    && inside.len() <= 4
                    && inside.chars().all(|c| c.is_ascii_digit() || c == '+')
                {
                    let after = rest[end_idx + close.len_utf8()..].trim_start();
                    if !after.is_empty() {
                        return after;
                    }
                }
            }
        }
    }
    for bullet in ["● ", "• "] {
        if let Some(after) = trimmed.strip_prefix(bullet) {
            let after = after.trim_start();
            if !after.is_empty() {
                return after;
            }
        }
    }
    trimmed
}

fn strip_edge_tab_count_tail(s: &str) -> &str {
    let trimmed = s.trim_end();
    if let Some(without_suffix) = trimmed.strip_suffix("个页面") {
        if let Some(pos) = without_suffix.rfind("和另外") {
            let mid = without_suffix[pos + "和另外".len()..].trim();
            if !mid.is_empty() && mid.chars().all(|c| c.is_ascii_digit()) {
                let head = without_suffix[..pos].trim_end();
                if !head.is_empty() {
                    return head;
                }
            }
        }
    }
    if let Some(without_suffix) = trimmed.strip_suffix("ページ") {
        if let Some(pos) = without_suffix.rfind("および他") {
            let mid = without_suffix[pos + "および他".len()..].trim();
            if !mid.is_empty() && mid.chars().all(|c| c.is_ascii_digit()) {
                let head = without_suffix[..pos].trim_end();
                if !head.is_empty() {
                    return head;
                }
            }
        }
    }
    for tail_kw in [" more pages", " more page"] {
        if let Some(without_suffix) = trimmed.strip_suffix(tail_kw) {
            if let Some(pos) = without_suffix.rfind(" and ") {
                let mid = without_suffix[pos + " and ".len()..].trim();
                if !mid.is_empty() && mid.chars().all(|c| c.is_ascii_digit()) {
                    let head = without_suffix[..pos].trim_end();
                    if !head.is_empty() {
                        return head;
                    }
                }
            }
        }
    }
    trimmed
}

fn is_host_app_or_profile_suffix(tail: &str, app_name: &str, stripped_host_once: bool) -> bool {
    let t = tail.trim();
    if t.is_empty() {
        return false;
    }
    let app_trim = app_name.trim();
    if !app_trim.is_empty() && t.eq_ignore_ascii_case(app_trim) {
        return true;
    }
    for suffix in [" Browser", " Dev", " (Beta)", ".exe"] {
        if let Some(base) = app_trim.strip_suffix(suffix) {
            let base = base.trim();
            if base.chars().count() >= 3 && t.eq_ignore_ascii_case(base) {
                return true;
            }
        }
    }
    let lower = t.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "tabbit"
            | "tabbit browser"
            | "google chrome"
            | "chrome"
            | "microsoft edge"
            | "edge"
            | "mozilla firefox"
            | "firefox"
            | "brave"
            | "brave browser"
            | "arc"
            | "safari"
            | "opera"
            | "vivaldi"
            | "visual studio code"
            | "vs code"
            | "vscode"
            | "cursor"
            | "windsurf"
            | "antigravity"
            | "zed"
            | "intellij idea"
            | "pycharm"
            | "webstorm"
            | "clion"
            | "rustrover"
            | "goland"
            | "jetbrains rider"
            | "file explorer"
    ) || t == "文件资源管理器"
    {
        return true;
    }
    if stripped_host_once
        && (matches!(lower.as_str(), "personal" | "work" | "inprivate" | "incognito")
            || matches!(
                t,
                "个人" | "工作" | "配置 1" | "用户配置 1" | "個人" | "職場" | "ゲスト"
            ))
    {
        return true;
    }
    // 兼容桌面应用自身把窗口标题截短成 "... - Antigrav..." / "... - An..." / "... - A..."
    if let Some(prefix) = t
        .strip_suffix("...")
        .or_else(|| t.strip_suffix('…'))
        .map(str::trim)
        .filter(|p| !p.is_empty())
    {
        let p_lower = prefix.to_ascii_lowercase();
        let app_lower = app_trim.to_ascii_lowercase();
        if !app_lower.is_empty() && app_lower.starts_with(&p_lower) {
            return true;
        }
        if p_lower.len() >= 4 {
            const KNOWN_TRUNC_HOSTS: &[&str] = &[
                "antigravity",
                "visual studio code",
                "google chrome",
                "microsoft edge",
                "mozilla firefox",
                "tabbit browser",
                "cursor",
                "windsurf",
            ];
            if KNOWN_TRUNC_HOSTS.iter().any(|h| h.starts_with(&p_lower)) {
                return true;
            }
        }
    }
    false
}

/// 清洗原始窗口标题中的浏览器/IDE 宿主尾巴、零宽字符、Edge 多标签计数与未读数字角标，保留真正有信息量的事件标题。
pub(super) fn clean_window_title_text(raw: &str, app_name: &str) -> String {
    let mut normalized = String::with_capacity(raw.len());
    let mut last_space = true;
    for ch in raw.chars() {
        if matches!(ch, '\u{200b}' | '\u{200c}' | '\u{200d}' | '\u{feff}') {
            continue;
        }
        if ch.is_whitespace() {
            if !last_space {
                normalized.push(' ');
                last_space = true;
            }
        } else {
            normalized.push(ch);
            last_space = false;
        }
    }
    let mut cur: &str = strip_leading_unread_badge(normalized.trim());
    let mut stripped_host = false;
    for _ in 0..3 {
        cur = strip_edge_tab_count_tail(cur);
        let mut best_split: Option<(usize, usize)> = None;
        for sep in [" - ", " — ", " – ", " | "] {
            if let Some(pos) = cur.rfind(sep) {
                if best_split.is_none_or(|(bp, _)| pos > bp) {
                    best_split = Some((pos, sep.len()));
                }
            }
        }
        let Some((pos, sep_len)) = best_split else {
            break;
        };
        let left = cur[..pos].trim_end();
        let right = cur[pos + sep_len..].trim();
        if !left.is_empty() && is_host_app_or_profile_suffix(right, app_name, stripped_host) {
            cur = strip_edge_tab_count_tail(left);
            stripped_host = true;
        } else {
            break;
        }
    }
    cur.trim().to_string()
}

pub(super) fn is_transient_window_title(s: &str) -> bool {
    let t = s.trim();
    if t.is_empty() {
        return true;
    }
    let lower = t.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "new tab"
            | "about:blank"
            | "blank page"
            | "loading"
            | "loading..."
            | "untitled"
    ) || matches!(
        t,
        "新标签页"
            | "新建标签页"
            | "空白页"
            | "加载中"
            | "加载中..."
            | "无标题"
            | "無題"
            | "新しいタブ"
    )
}

pub(super) fn valid_repo_name_for_session<'a>(s: &'a SrSessionItem) -> Option<Cow<'a, str>> {
    if let Some(raw_repo) = s.git_repo.as_deref().map(str::trim) {
        if raw_repo.chars().count() >= 2
            && !raw_repo.ends_with("...")
            && !raw_repo.ends_with('…')
            && !raw_repo.contains("://")
            && !raw_repo.contains('/')
            && !raw_repo.contains('\\')
        {
            let lower = raw_repo.to_ascii_lowercase();
            let app_lower = s.app_name.trim().to_ascii_lowercase();
            let exe_lower = s.exe_key.trim().to_ascii_lowercase();
            let exe_stem = exe_lower.strip_suffix(".exe").unwrap_or(&exe_lower);
            if (app_lower.is_empty() || lower != app_lower)
                && (exe_stem.is_empty() || lower != exe_stem)
            {
                return Some(Cow::Borrowed(raw_repo));
            }
        }
    }
    // 兼容历史库里 git_repo 为空的斜杠工作区标题（如 T3 Code：`ue5biji / ...`、`fushi gemini / ...`），零迁移自愈
    rules::extract_slash_workspace(&s.exe_key, &s.raw_title)
        .or_else(|| rules::extract_slash_workspace(&s.exe_key, &s.subwindow_name))
        .map(Cow::Owned)
}

/// 当卡片已归入 `<workspace> / <task>` 主题时，剥离标题前重复的工作区前缀（`raw_title` 仍完整保留供 Inspector 溯源）。
pub(super) fn strip_slash_workspace_prefix<'a>(title: &'a str, ws: &str) -> &'a str {
    let trimmed = title.trim();
    if let Some((left, right)) = trimmed.split_once(" / ") {
        let l = left.trim().trim_start_matches(['●', '•', '*']).trim();
        let r = right.trim();
        if !r.is_empty() && l.eq_ignore_ascii_case(ws.trim()) {
            return r;
        }
    }
    trimmed
}

/// 会话有效站点域名：优先使用库内解析结果，历史库中 `domain IS NULL` 的浏览器会话（如 Tabbit Browser）零迁移即时补推。
pub(super) fn effective_domain_for_session(s: &SrSessionItem) -> Option<String> {
    if let Some(ref dom) = s.domain {
        let h = clean_host(dom);
        if !h.is_empty() {
            return Some(h);
        }
    }
    rules::infer_browser_domain(&s.exe_key, &s.raw_title, &s.subwindow_name)
        .map(|d| clean_host(&d))
        .filter(|h| !h.is_empty())
}

