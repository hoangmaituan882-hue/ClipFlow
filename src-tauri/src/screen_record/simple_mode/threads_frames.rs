use std::collections::{HashMap, HashSet};

use rusqlite::{params, Connection};

use crate::error::AppResult;
use crate::screen_record::rules;
use crate::storage::screen_record::{self as repo, SrFrameItem, SrSessionItem};

use super::*;
/// 缺帧兜底回退时确保候选帧与当前主题同域/同工作区，杜绝同一浏览器不同站点或同一 IDE 不同项目串图。
pub(super) fn frame_matches_thread_scope(
    thread_key: &str,
    moment_domain: Option<&str>,
    f_exe_key: &str,
    f_domain: Option<&str>,
    f_subwindow: &str,
) -> bool {
    let target_dom = thread_key
        .strip_prefix("site:")
        .map(clean_host)
        .filter(|d| !d.is_empty())
        .or_else(|| moment_domain.map(clean_host).filter(|d| !d.is_empty()));
    if let Some(ref dom) = target_dom {
        let f_dom = f_domain
            .map(clean_host)
            .filter(|d| !d.is_empty())
            .or_else(|| {
                rules::infer_browser_domain(f_exe_key, f_subwindow, f_subwindow)
                    .map(|d| clean_host(&d))
                    .filter(|d| !d.is_empty())
            });
        return f_dom.as_deref() == Some(dom.as_str());
    }
    if let Some(repo) = thread_key.strip_prefix("repo:") {
        let repo_lower = repo.trim().to_ascii_lowercase();
        if !repo_lower.is_empty() {
            if let Some(ws) = rules::extract_slash_workspace(f_exe_key, f_subwindow) {
                return ws.to_ascii_lowercase() == repo_lower;
            }
            return f_subwindow.to_ascii_lowercase().contains(&repo_lower);
        }
    }
    true
}

pub(super) fn session_learning_signature(s: &SrSessionItem) -> Option<String> {
    if let Some(r) = valid_repo_name_for_session(s) {
        return Some(format!("repo:{}", r.to_ascii_lowercase()));
    }
    let cleaned = if !s.subwindow_name.trim().is_empty() {
        clean_window_title_text(&s.subwindow_name, &s.app_name)
    } else {
        clean_window_title_text(&s.raw_title, &s.app_name)
    };
    if cleaned.chars().count() < 3
        || cleaned.eq_ignore_ascii_case(&s.app_name)
        || is_transient_window_title(&cleaned)
    {
        return None;
    }
    let sig_body = truncate_chars(&cleaned.to_ascii_lowercase(), 64);
    if let Some(h) = effective_domain_for_session(s) {
        return Some(format!("site:{h}::{sig_body}"));
    }
    let exe = s.exe_key.trim().to_ascii_lowercase();
    let scope = if exe.is_empty() {
        s.app_name.trim().to_ascii_lowercase()
    } else {
        exe
    };
    if scope.is_empty() {
        return None;
    }
    Some(format!("app:{scope}::{sig_body}"))
}

pub(super) fn default_thread_title_from_key(
    resolved: &str,
    fallback_session: Option<&SrSessionItem>,
    prefs: &SimplePrefs,
    catalog: &CatalogMeta,
) -> String {
    if let Some(renamed) = prefs.renames.get(resolved) {
        return renamed.clone();
    }
    if let Some(rest) = resolved.strip_prefix("custom:") {
        return rest.to_string();
    }
    if resolved.starts_with("detached") {
        if let Some(s) = fallback_session {
            return moment_title_for(s);
        }
        return "独立主题".into();
    }
    if let Some(host) = resolved.strip_prefix("site:") {
        return friendly_site_name(host);
    }
    if let Some(repo_name) = resolved.strip_prefix("repo:") {
        if let Some(ws) = fallback_session
            .and_then(valid_repo_name_for_session)
            .filter(|r| r.eq_ignore_ascii_case(repo_name))
        {
            return ws.into_owned();
        }
        return repo_name.to_string();
    }
    if let Some(pid) = resolved.strip_prefix("proj:") {
        if let Some(pname) = catalog.project_names.get(pid) {
            return pname.clone();
        }
        if let Some(pname) = fallback_session
            .and_then(|s| s.project_name.as_ref())
            .filter(|n| !n.trim().is_empty())
        {
            return pname.clone();
        }
        return pid.to_string();
    }
    if let Some(exe) = resolved.strip_prefix("app:") {
        if let Some(dname) = catalog.app_names_by_exe.get(&exe.to_ascii_lowercase()) {
            return dname.clone();
        }
        if let Some(s) = fallback_session.filter(|s| s.exe_key.eq_ignore_ascii_case(exe)) {
            return s.app_name.clone();
        }
        return exe.to_string();
    }
    resolved
        .split_once(':')
        .map(|(_, tail)| tail.to_string())
        .or_else(|| fallback_session.map(|s| s.app_name.clone()))
        .unwrap_or_else(|| resolved.to_string())
}

pub(super) fn base_thread_key_and_name(
    s: &SrSessionItem,
    prefs: &SimplePrefs,
    catalog: &CatalogMeta,
) -> (String, String) {
    if let Some(ov) = prefs.session_overrides.get(&s.id) {
        let resolved = resolve_merged_key(ov, &prefs.merges);
        let name = default_thread_title_from_key(&resolved, Some(s), prefs, catalog);
        return (resolved, name);
    }

    let sig = session_learning_signature(s);
    if let Some(ref sig_key) = sig {
        if let Some(learned_target) = prefs.learned_signatures.get(sig_key) {
            let resolved = resolve_merged_key(learned_target, &prefs.merges);
            let name = default_thread_title_from_key(&resolved, Some(s), prefs, catalog);
            return (resolved, name);
        }
    }

    let (raw_key, default_name) = if let Some(ref pid) = s.project_id {
        if !pid.trim().is_empty() {
            (
                format!("proj:{pid}"),
                s.project_name
                    .clone()
                    .filter(|n| !n.trim().is_empty())
                    .or_else(|| catalog.project_names.get(pid).cloned())
                    .unwrap_or_else(|| s.app_name.clone()),
            )
        } else {
            infer_non_project_key(s)
        }
    } else {
        infer_non_project_key(s)
    };

    let mut resolved = resolve_merged_key(&raw_key, &prefs.merges);
    let mut fallback_name = default_name;

    if let Some(ref sig_key) = sig {
        if let Some(excluded_list) = prefs.excluded_signatures.get(sig_key) {
            let is_excluded = excluded_list
                .iter()
                .any(|ex| resolve_merged_key(ex, &prefs.merges) == resolved);
            if is_excluded {
                let detached_raw = format!("detached_sig:{:016x}", fnv1a_u64(sig_key));
                resolved = resolve_merged_key(&detached_raw, &prefs.merges);
                fallback_name = default_thread_title_from_key(&resolved, Some(s), prefs, catalog);
            }
        }
    }

    let name = prefs
        .renames
        .get(&resolved)
        .cloned()
        .unwrap_or(fallback_name);
    (resolved, name)
}

fn infer_non_project_key(s: &SrSessionItem) -> (String, String) {
    if let Some(h) = effective_domain_for_session(s) {
        return (format!("site:{h}"), friendly_site_name(&h));
    }
    if let Some(r) = valid_repo_name_for_session(s) {
        return (format!("repo:{}", r.to_ascii_lowercase()), r.into_owned());
    }
    let exe = s.exe_key.trim().to_ascii_lowercase();
    let key = if exe.is_empty() {
        format!("app:{}", s.app_name.to_ascii_lowercase())
    } else {
        format!("app:{exe}")
    };
    (key, s.app_name.clone())
}

pub(super) fn moment_title_for(s: &SrSessionItem) -> String {
    if let Some(ref note) = s.manual_note {
        let n = note.trim();
        if !n.is_empty() {
            return truncate_chars(n, 48);
        }
    }
    let ws = valid_repo_name_for_session(s);
    let clean_sub = clean_window_title_text(&s.subwindow_name, &s.app_name);
    let display_sub = ws
        .as_deref()
        .map(|w| strip_slash_workspace_prefix(&clean_sub, w))
        .unwrap_or(clean_sub.as_str());
    if !display_sub.is_empty() && !display_sub.eq_ignore_ascii_case(&s.app_name) {
        return truncate_chars(display_sub, 48);
    }
    let clean_raw = clean_window_title_text(&s.raw_title, &s.app_name);
    let display_raw = ws
        .as_deref()
        .map(|w| strip_slash_workspace_prefix(&clean_raw, w))
        .unwrap_or(clean_raw.as_str());
    if !display_raw.is_empty() && !display_raw.eq_ignore_ascii_case(&s.app_name) {
        return truncate_chars(display_raw, 48);
    }
    if let Some(h) = effective_domain_for_session(s) {
        return h;
    }
    s.app_name.clone()
}

pub(super) fn moment_caption_for(s: &SrSessionItem, clean_title: &str) -> String {
    if let Some(ref note) = s.manual_note {
        let n = note.trim();
        if !n.is_empty() {
            return truncate_chars(n, 140);
        }
    }
    let ws = valid_repo_name_for_session(s);
    let clean_raw = clean_window_title_text(&s.raw_title, &s.app_name);
    let display_raw = ws
        .as_deref()
        .map(|w| strip_slash_workspace_prefix(&clean_raw, w))
        .unwrap_or(clean_raw.as_str());
    if !display_raw.is_empty() && !display_raw.eq_ignore_ascii_case(&s.app_name) {
        return truncate_chars(display_raw, 140);
    }
    clean_title.to_string()
}

pub(super) fn truncate_chars(s: &str, max: usize) -> String {
    let mut out = String::new();
    for (idx, ch) in s.chars().enumerate() {
        if idx >= max {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

pub(super) fn query_day_frames_all(conn: &Connection, day_key: &str) -> AppResult<Vec<SrFrameItem>> {
    let page = repo::query_day_frames_page(conn, day_key, None, "all", false, 3000, 0)?;
    Ok(page.frames)
}

/// 基于排序帧列表 + `session_id` 倒排索引的 $O(\log F + k)$ 匹配助手，彻底消除旧版 $O(M \times F)$ 全扫瓶颈。
pub(super) struct FrameIndex<'a> {
    pub(super) sorted: Vec<&'a SrFrameItem>,
    pub(super) by_session: HashMap<i64, Vec<usize>>,
}

impl<'a> FrameIndex<'a> {
    pub(super) fn build(frames: &'a [SrFrameItem]) -> Self {
        let mut sorted: Vec<&'a SrFrameItem> = frames.iter().collect();
        sorted.sort_by_key(|f| (f.ts_ms, f.id));
        let mut by_session: HashMap<i64, Vec<usize>> = HashMap::new();
        for (idx, f) in sorted.iter().enumerate() {
            if let Some(sid) = f.session_id {
                by_session.entry(sid).or_default().push(idx);
            }
        }
        Self { sorted, by_session }
    }

    pub(super) fn match_moment(
        &self,
        session_ids: &[i64],
        start_ms: i64,
        end_ms: i64,
        exe_key: &str,
    ) -> Vec<&'a SrFrameItem> {
        let mut indices: Vec<usize> = Vec::new();
        for &sid in session_ids {
            if let Some(list) = self.by_session.get(&sid) {
                indices.extend_from_slice(list);
            }
        }
        // 时间窗口兜底仅收容未绑定 session_id 且同应用的孤立旧帧，避免短途切屏折叠或 ±5s 边界互相串帧
        let lo_ts = start_ms.saturating_sub(5_000);
        let hi_ts = end_ms.saturating_add(5_000);
        let lo = self.sorted.partition_point(|f| f.ts_ms < lo_ts);
        let hi = self.sorted.partition_point(|f| f.ts_ms <= hi_ts);
        for idx in lo..hi {
            let f = self.sorted[idx];
            if f.session_id.is_none()
                && (exe_key.is_empty() || f.exe_key.eq_ignore_ascii_case(exe_key))
            {
                indices.push(idx);
            }
        }
        indices.sort_unstable();
        indices.dedup();
        indices.into_iter().map(|i| self.sorted[i]).collect()
    }
}

/// 1:1 对齐 Screencap `Moments.representative`：
/// 在该活动主导应用/站点中，优先挑出画面停留最久（去重静止跨越时长最大）、非空白过渡标签页的帧，平手时收敛到时间中点。
pub(super) fn pick_representative_frame<'a>(
    matched: &[&'a SrFrameItem],
    moment_end_ms: i64,
    session_ends: &HashMap<i64, i64>,
) -> Option<&'a SrFrameItem> {
    if matched.is_empty() {
        return None;
    }
    if matched.len() == 1 {
        return Some(matched[0]);
    }
    let n = matched.len();
    let mut dwells: Vec<i64> = Vec::with_capacity(n);
    for i in 0..n {
        let raw_dwell = if i + 1 < n {
            if matched[i + 1].session_id != matched[i].session_id {
                // 跨会话短途切屏桥接时，用当前帧所属会话的真实结束时间计算驻留：
                // 既不把切走期间的空白误算进停留，也不丢失画面静止在本会话内持续的真实驻留
                let sess_end = matched[i]
                    .session_id
                    .and_then(|sid| session_ends.get(&sid).copied())
                    .unwrap_or_else(|| matched[i].ts_ms + 15_000);
                sess_end
                    .min(matched[i + 1].ts_ms)
                    .saturating_sub(matched[i].ts_ms)
            } else {
                matched[i + 1].ts_ms - matched[i].ts_ms
            }
        } else {
            let tail_end = matched[i]
                .session_id
                .and_then(|sid| session_ends.get(&sid).copied())
                .unwrap_or(moment_end_ms);
            (tail_end.max(matched[i].ts_ms + 3_000) - matched[i].ts_ms).min(45_000)
        };
        dwells.push(raw_dwell.clamp(1_000, 180_000));
    }

    let mut place_dwell: HashMap<String, i64> = HashMap::new();
    let place_keys: Vec<String> = matched
        .iter()
        .map(|f| {
            f.domain
                .as_deref()
                .map(clean_host)
                .filter(|d| !d.is_empty())
                .unwrap_or_else(|| f.exe_key.trim().to_ascii_lowercase())
        })
        .collect();
    for (pk, &dw) in place_keys.iter().zip(dwells.iter()) {
        *place_dwell.entry(pk.clone()).or_insert(0) += dw;
    }
    let main_place = place_dwell
        .into_iter()
        .max_by_key(|(_, total)| *total)
        .map(|(k, _)| k);

    let mid = (n - 1) as f64 / 2.0;
    let mut best_idx = n / 2;
    let mut best_score = f64::NEG_INFINITY;
    for i in 0..n {
        if let Some(ref mp) = main_place {
            if &place_keys[i] != mp {
                continue;
            }
        }
        let f = matched[i];
        let mut score = dwells[i] as f64;
        let clean_sub = clean_window_title_text(&f.subwindow_name, &f.app_name);
        if is_transient_window_title(&clean_sub) {
            score *= 0.42;
        } else if !clean_sub.is_empty() {
            score *= 1.12;
        }
        if !f.ocr_text.trim().is_empty() {
            score *= 1.06;
        }
        let dist_ratio = (i as f64 - mid).abs() / (n as f64).max(1.0);
        score *= 1.0 - 0.14 * dist_ratio;
        if score > best_score {
            best_score = score;
            best_idx = i;
        }
    }
    Some(matched[best_idx])
}

#[derive(Clone, Debug)]
pub(super) struct CompletedSegmentHint {
    start_ms: i64,
    end_ms: i64,
    exe_keys: Vec<String>,
    title: String,
    summary: String,
}

/// 轻量读取时间区间内已完成的 `sr_segments` 根段（5/15/30m 动态归纳），零额外 Token 为简洁模式注入干净事件标题与摘要。
pub(super) fn load_completed_segments_in_range(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
) -> Vec<CompletedSegmentHint> {
    let Ok(mut stmt) = conn.prepare(
        "SELECT start_ms, end_ms, apps_json, structured_json, output_text
         FROM sr_segments
         WHERE status = 'completed'
           AND merged_into_id IS NULL
           AND end_ms > ?1 AND start_ms < ?2
         ORDER BY start_ms ASC",
    ) else {
        return Vec::new();
    };
    let Ok(rows) = stmt.query_map(params![start_ms, end_ms], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, i64>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, Option<String>>(3)?,
            r.get::<_, Option<String>>(4)?,
        ))
    }) else {
        return Vec::new();
    };

    let mut out = Vec::new();
    for (seg_start, seg_end, apps_json, structured_json, output_text) in rows.flatten() {
        let json_src = structured_json
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| output_text.as_deref().filter(|s| s.trim_start().starts_with('{')));
        let Some(raw_json) = json_src else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<serde_json::Value>(raw_json) else {
            continue;
        };
        let title = val
            .get("title")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        let summary = val
            .get("overall_summary")
            .or_else(|| val.get("summary"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        if title.is_empty() && summary.is_empty() {
            continue;
        }
        let mut exe_keys = Vec::new();
        if let Ok(apps_val) = serde_json::from_str::<Vec<serde_json::Value>>(&apps_json) {
            for item in apps_val {
                if let Some(ek) = item
                    .get("exeKey")
                    .or_else(|| item.get("exe_key"))
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_ascii_lowercase())
                    .filter(|s| !s.is_empty())
                {
                    exe_keys.push(ek);
                }
            }
        }
        out.push(CompletedSegmentHint {
            start_ms: seg_start,
            end_ms: seg_end,
            exe_keys,
            title,
            summary,
        });
    }
    out
}

pub(super) fn apply_segment_hints(moments: &mut [SimpleMoment], segments: &[CompletedSegmentHint]) {
    if moments.is_empty() || segments.is_empty() {
        return;
    }
    let mut used_title_seg_indices: HashSet<usize> = HashSet::new();
    for m in moments.iter_mut() {
        if m.has_manual_note {
            continue;
        }
        let m_span = (m.end_ms - m.start_ms).max(1);
        let exe_lower = m.exe_key.trim().to_ascii_lowercase();
        let mut best: Option<(usize, i64)> = None;
        for (idx, seg) in segments.iter().enumerate() {
            if seg.end_ms <= m.start_ms {
                continue;
            }
            if seg.start_ms >= m.end_ms {
                break;
            }
            let overlap = (m.end_ms.min(seg.end_ms) - m.start_ms.max(seg.start_ms)).max(0);
            if overlap <= 0 {
                continue;
            }
            let seg_span = (seg.end_ms - seg.start_ms).max(1);
            let app_ok = seg.exe_keys.is_empty()
                || exe_lower.is_empty()
                || seg.exe_keys.iter().any(|k| k == &exe_lower);
            // 兼容 5 分钟 AI 动态段与 5～25 分钟连续工作动态：满足任一侧覆盖 ≥50% 即视为命中，取重叠最大段
            let covers_enough = overlap * 2 >= m_span || overlap * 2 >= seg_span;
            if app_ok && covers_enough && best.is_none_or(|(_, bo)| overlap > bo) {
                best = Some((idx, overlap));
            }
        }
        if let Some((idx, overlap)) = best {
            let seg = &segments[idx];
            let seg_span = (seg.end_ms - seg.start_ms).max(1);
            if !seg.title.is_empty()
                && m_span * 3 >= seg_span
                && used_title_seg_indices.insert(idx)
            {
                m.title = truncate_chars(&seg.title, 48);
            }
            if !seg.summary.is_empty() && (m_span * 4 >= seg_span || overlap >= 90_000) {
                m.caption = truncate_chars(&seg.summary, 180);
            }
        }
    }
}

