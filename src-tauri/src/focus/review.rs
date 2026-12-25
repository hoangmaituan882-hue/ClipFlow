//! 专注复盘引擎：三层分心判定、原子分段 × 活动切片求交、分心应用与停留画面聚合。

use std::collections::HashMap;

use rusqlite::{params, Connection, OptionalExtension};
use tauri::{AppHandle, Emitter};

use crate::error::{AppError, AppResult};
use crate::focus::model::{
    normalize_rule_match_kind, FocusActivitySliceRow, FocusAwayAppItem, FocusCategoryRule,
    FocusOverrideRule, FocusReviewReport, FocusSessionRow, FocusSessionSummary,
    FocusStayedScreenItem, FocusTimelineSegment, DEFAULT_CATEGORY_COLOR,
};
use crate::screen_record::rules::{
    classify as sr_classify, contains_keyword_boundary, domain_matches, infer_default_stage,
    parse_window_title,
};
use crate::state::state;
use crate::storage::{focus as repo, now_ms, screen_record as sr_repo};

const BRIEF_GLANCE_MS: i64 = 5_000;
pub(crate) const AWAY_MERGE_GAP_MS: i64 = 15_000;
const STAYED_MERGE_GAP_MS: i64 = 15_000;
const SR_FALLBACK_LOOKBACK_MS: i64 = 48 * 3_600 * 1_000;

const OWN_AND_SHELL_EXES: &[&str] = &[
    "chenocr.exe", "clipflow.exe", "clipflow dev.exe",
    "searchhost.exe", "shellexperiencehost.exe", "lockapp.exe",
];

const GAME_ARCHETYPE_EXES: &[&str] = &[
    "steam.exe", "steamwebhelper.exe", "epicgameslauncher.exe", "wegame.exe",
    "genshinimpact.exe", "starrail.exe", "valorant.exe", "leagueclientux.exe",
    "riotclientservices.exe", "battlenet.exe", "minecraft.exe",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ActivityVerdict { Inherit, Aligned, Neutral, Distract }

#[derive(Clone, Debug)]
pub(crate) struct RuleContext {
    pub archetype: String,
    pub override_rules: Vec<FocusOverrideRule>,
    pub sub_rules: Vec<FocusCategoryRule>,
    pub major_rules: Vec<FocusCategoryRule>,
    pub sr_rules: Vec<sr_repo::SrRule>,
}

pub(crate) fn is_own_or_shell_exe(exe_key: &str, is_own_process: bool) -> bool {
    is_own_process || OWN_AND_SHELL_EXES.iter().any(|k| *k == exe_key.trim().to_ascii_lowercase())
}

#[derive(Clone, Debug)]
pub(crate) struct RawDistractPiece {
    pub start_ms: i64,
    pub end_ms: i64,
    pub exe_key: String,
    pub display_name: String,
    pub domain: Option<String>,
}

pub(crate) struct ReviewComputed {
    pub report: FocusReviewReport,
    pub raw_distract_pieces: Vec<RawDistractPiece>,
}

pub(crate) fn load_rule_context(conn: &Connection, session: &FocusSessionRow) -> AppResult<RuleContext> {
    load_rule_context_with_sr(conn, session, None)
}

pub(crate) fn load_rule_context_with_sr(
    conn: &Connection,
    session: &FocusSessionRow,
    preloaded_sr_rules: Option<&[sr_repo::SrRule]>,
) -> AppResult<RuleContext> {
    let sub_cat = session.subcategory_id.as_deref().map(|id| repo::get_category(conn, id)).transpose()?.flatten();
    let maj_cat = session.category_id.as_deref().map(|id| repo::get_category(conn, id)).transpose()?.flatten();
    let archetype = sub_cat.as_ref().or(maj_cat.as_ref()).map(|c| c.archetype.clone()).unwrap_or_else(|| "study".into());
    let override_rules = serde_json::from_str(&session.override_rules_json).unwrap_or_default();
    let sub_rules = match session.subcategory_id.as_deref() { Some(id) => repo::list_rules(conn, Some(id))?, None => Vec::new() };
    let major_rules = match session.category_id.as_deref() { Some(id) => repo::list_rules(conn, Some(id))?, None => Vec::new() };
    let sr_rules = match preloaded_sr_rules {
        Some(rules) => rules.to_vec(),
        None => sr_repo::list_rules(conn).unwrap_or_default(),
    };
    Ok(RuleContext { archetype, override_rules, sub_rules, major_rules, sr_rules })
}

fn rule_matches(kind: &str, pat: &str, exe: &str, title: &str, dom: Option<&str>) -> bool {
    let p = pat.trim().to_ascii_lowercase();
    if p.is_empty() { return false; }
    match kind.trim().to_ascii_lowercase().as_str() {
        "app" => exe == p || exe.contains(&p),
        "domain" => dom.is_some_and(|d| domain_matches(d, &p)),
        "title" => title.contains(&p),
        _ => contains_keyword_boundary(title, &p) || dom.is_some_and(|d| domain_matches(d, &p))
            || exe == p || contains_keyword_boundary(exe, &p),
    }
}

fn verdict_from_str(s: &str) -> ActivityVerdict {
    match s.trim().to_ascii_lowercase().as_str() {
        "aligned" => ActivityVerdict::Aligned, "distract" => ActivityVerdict::Distract, _ => ActivityVerdict::Neutral,
    }
}

/// 三层分心判定器：1) 隐私与本软件/系统壳层；2) 会话覆盖→子类→大类规则；3) 分类原型回退。
pub(crate) fn resolve_verdict(
    ctx: &RuleContext, exe_key: &str, title: &str, domain: Option<&str>, is_private: bool, is_own_process: bool,
) -> ActivityVerdict {
    if is_private { return ActivityVerdict::Neutral; }
    if is_own_or_shell_exe(exe_key, is_own_process) { return ActivityVerdict::Inherit; }
    let exe = exe_key.trim().to_ascii_lowercase();
    let mut parsed = parse_window_title(&exe, title);
    let eff_dom = domain.map(str::trim).filter(|s| !s.is_empty()).map(str::to_ascii_lowercase)
        .or_else(|| parsed.domain.as_ref().map(|d| d.to_ascii_lowercase()));
    if parsed.domain.is_none() {
        parsed.domain = eff_dom.clone();
    }
    let lower_title = title.to_ascii_lowercase();

    for ov in &ctx.override_rules {
        if rule_matches(&ov.match_kind, &ov.pattern, &exe, &lower_title, eff_dom.as_deref()) {
            return verdict_from_str(&ov.verdict);
        }
    }
    for rule in ctx.sub_rules.iter().chain(ctx.major_rules.iter()) {
        if rule.enabled && rule_matches(&rule.match_kind, &rule.pattern, &exe, &lower_title, eff_dom.as_deref()) {
            return verdict_from_str(&rule.verdict);
        }
    }
    let default_stage = infer_default_stage(&exe);
    let out = sr_classify(&exe, None, default_stage, title, &parsed, &ctx.sr_rules, &[]);
    if ctx.archetype == "game" {
        if GAME_ARCHETYPE_EXES.iter().any(|g| *g == exe) { return ActivityVerdict::Aligned; }
        return if out.is_browser && out.stage == "distract" { ActivityVerdict::Distract } else { ActivityVerdict::Neutral };
    }
    match out.stage.as_str() {
        "distract" => ActivityVerdict::Distract,
        "flow" | "create" => ActivityVerdict::Aligned,
        _ => ActivityVerdict::Neutral,
    }
}

#[derive(Clone)]
struct ResolvedPiece {
    start_ms: i64, end_ms: i64, kind: &'static str,
    exe_key: Option<String>, display_name: Option<String>, title: Option<String>,
    domain: Option<String>, is_private: bool, is_shell: bool, absorbed: bool,
}

impl ResolvedPiece {
    fn gap(start_ms: i64, end_ms: i64) -> Self {
        Self { start_ms, end_ms, kind: "focus", exe_key: None, display_name: None, title: None, domain: None, is_private: false, is_shell: false, absorbed: false }
    }
}

fn query_sr_sessions_fallback(conn: &Connection, session_id: &str, w_start: i64, w_end: i64) -> AppResult<Vec<FocusActivitySliceRow>> {
    let min_start = w_start.saturating_sub(SR_FALLBACK_LOOKBACK_MS);
    let mut stmt = conn.prepare_cached(
        "SELECT s.start_ms, s.end_ms, s.app_id, s.title_id, a.exe_key, a.display_name, a.privacy_mode, COALESCE(t.subwindow_name, ''), t.domain
         FROM sr_sessions s JOIN sr_apps a ON a.id=s.app_id LEFT JOIN sr_title_dict t ON t.id=s.title_id
         WHERE s.start_ms>=?1 AND s.end_ms>?2 AND s.start_ms<?3 AND s.stage!='away' AND s.source!='away' ORDER BY s.start_ms ASC",
    )?;
    let rows = stmt.query_map(params![min_start, w_start, w_end], |r| {
        let is_priv = r.get::<_, String>(6)? == "ignore";
        Ok(FocusActivitySliceRow {
            session_id: session_id.into(),
            start_ms: r.get::<_, i64>(0)?.max(w_start), end_ms: r.get::<_, i64>(1)?.min(w_end),
            app_id: if is_priv { None } else { r.get(2)? }, title_id: if is_priv { None } else { r.get(3)? },
            exe_key: if is_priv { "__private__".into() } else { r.get(4)? },
            display_name: if is_priv { "隐私窗口".into() } else { r.get(5)? },
            subwindow_name: if is_priv { String::new() } else { r.get(7)? },
            domain: if is_priv { None } else { r.get(8)? }, is_private: is_priv,
        })
    })?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

fn absorb_brief_glances(pieces: &mut [ResolvedPiece]) {
    if pieces.len() < 2 { return; }
    let (mut runs, mut i) = (Vec::<(usize, usize, &'static str, i64)>::new(), 0);
    while i < pieces.len() {
        let (k, s, mut dur) = (pieces[i].kind, i, 0i64);
        while i < pieces.len() && pieces[i].kind == k { dur += (pieces[i].end_ms - pieces[i].start_ms).max(0); i += 1; }
        runs.push((s, i, k, dur));
    }
    if runs.len() < 2 { return; }
    for idx in 0..runs.len() {
        let (s, e, k, dur) = runs[idx];
        if dur >= BRIEF_GLANCE_MS { continue; }
        let prev = idx.checked_sub(1).and_then(|p| runs.get(p));
        let next = runs.get(idx + 1);
        let target = match (prev, next) {
            (Some(p), Some(n)) if p.2 != k && n.2 != k && p.3 >= BRIEF_GLANCE_MS && n.3 >= BRIEF_GLANCE_MS => Some(p.2),
            (Some(p), None) if p.2 != k && p.3 >= BRIEF_GLANCE_MS => Some(p.2),
            (None, Some(n)) if n.2 != k && n.3 >= BRIEF_GLANCE_MS => Some(n.2),
            _ => None,
        };
        if let Some(tk) = target {
            runs[idx].2 = tk;
            for p in &mut pieces[s..e] {
                p.kind = tk;
                p.absorbed = true;
            }
        }
    }
}

fn find_nearest_capture_frame(conn: &Connection, exe_key: &str, start_ms: i64, end_ms: i64) -> Option<(i64, i64)> {
    let app_id: i64 = conn.query_row(
        "SELECT id FROM sr_apps WHERE exe_key=?1 AND privacy_mode='capture' LIMIT 1",
        [exe_key.trim().to_ascii_lowercase()], |r| r.get(0),
    ).optional().ok()??;
    let mid = start_ms + (end_ms - start_ms) / 2;
    let before: Option<(i64, i64, i64)> = conn.query_row(
        "SELECT id, ts_ms, file_rev FROM sr_frames WHERE app_id=?1 AND ts_ms BETWEEN ?2 AND ?3 AND ts_ms<=?4 ORDER BY ts_ms DESC LIMIT 1",
        params![app_id, start_ms, end_ms, mid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    ).optional().ok()?;
    let after: Option<(i64, i64, i64)> = conn.query_row(
        "SELECT id, ts_ms, file_rev FROM sr_frames WHERE app_id=?1 AND ts_ms BETWEEN ?2 AND ?3 AND ts_ms>=?4 ORDER BY ts_ms ASC LIMIT 1",
        params![app_id, start_ms, end_ms, mid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    ).optional().ok()?;
    match (before, after) {
        (Some(b), Some(a)) => Some(if (mid - b.1).abs() <= (a.1 - mid).abs() { (b.0, b.2) } else { (a.0, a.2) }),
        (Some(b), None) => Some((b.0, b.2)),
        (None, Some(a)) => Some((a.0, a.2)),
        (None, None) => None,
    }
}

fn aggregate_away_apps(pieces: &[ResolvedPiece]) -> Vec<FocusAwayAppItem> {
    let mut grouped: HashMap<String, Vec<&ResolvedPiece>> = HashMap::new();
    for p in pieces.iter().filter(|p| p.kind == "distract" && !p.absorbed && !p.is_shell && !p.is_private) {
        let Some(ref exe) = p.exe_key else { continue };
        let key = match p.domain.as_deref().filter(|d| !d.is_empty()) {
            Some(dom) => format!("domain:{}", dom.to_ascii_lowercase()),
            None => format!("app:{}", exe.to_ascii_lowercase()),
        };
        grouped.entry(key).or_default().push(p);
    }
    let mut items = Vec::with_capacity(grouped.len());
    for (key, mut segs) in grouped {
        segs.sort_by_key(|p| p.start_ms);
        let (mut total_ms, mut visit_count, mut cur_ms, mut max_ms) = (0i64, 0u32, 0i64, 0i64);
        let (mut prev_end, mut best_tdur, mut sample_title) = (None::<i64>, -1i64, None::<String>);
        let (mut exe_key, mut display_name, mut domain) = (String::new(), String::new(), None);
        for s in segs {
            let dur = (s.end_ms - s.start_ms).max(0);
            if dur == 0 { continue; }
            if exe_key.is_empty() {
                exe_key = s.exe_key.clone().unwrap_or_default();
                display_name = s.display_name.clone().unwrap_or_else(|| exe_key.clone());
                domain = s.domain.clone();
            }
            total_ms += dur;
            match prev_end {
                Some(pe) if s.start_ms - pe < AWAY_MERGE_GAP_MS => cur_ms += dur,
                Some(_) => { max_ms = max_ms.max(cur_ms); visit_count += 1; cur_ms = dur; }
                None => { visit_count = 1; cur_ms = dur; }
            }
            prev_end = Some(s.end_ms);
            if dur > best_tdur {
                if let Some(t) = s.title.as_ref().filter(|t| !t.trim().is_empty()) { best_tdur = dur; sample_title = Some(t.clone()); }
            }
        }
        max_ms = max_ms.max(cur_ms);
        if total_ms > 0 {
            items.push(FocusAwayAppItem { key, exe_key, display_name, domain, sample_title, total_ms, visit_count, max_single_ms: max_ms, is_recurring: visit_count >= 2 });
        }
    }
    items.sort_by(|a, b| b.total_ms.cmp(&a.total_ms));
    items.truncate(12);
    items
}

fn aggregate_stayed_screens(conn: &Connection, pieces: &[ResolvedPiece]) -> Vec<FocusStayedScreenItem> {
    struct Acc { app_name: String, exe_key: String, title: String, domain: Option<String>, is_private: bool, segs: Vec<(i64, i64)> }
    let mut map: HashMap<(String, String), Acc> = HashMap::new();
    for p in pieces.iter().filter(|p| p.kind == "focus" && !p.absorbed && !p.is_shell && p.end_ms > p.start_ms) {
        let Some(ref exe) = p.exe_key else { continue };
        let app_name = p.display_name.clone().unwrap_or_else(|| exe.clone());
        let title = p.title.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or(&app_name).to_string();
        map.entry((exe.to_ascii_lowercase(), title.clone()))
            .or_insert_with(|| Acc { app_name, exe_key: exe.clone(), title, domain: p.domain.clone(), is_private: p.is_private, segs: Vec::new() })
            .segs.push((p.start_ms, p.end_ms));
    }
    let mut items: Vec<FocusStayedScreenItem> = map.into_values().map(|mut acc| {
        acc.segs.sort_by_key(|&(s, _)| s);
        let (mut total, mut best_c, mut best_s, mut best_e) = (0i64, 0i64, 0i64, 0i64);
        let (mut rs, mut re, mut rd) = (0i64, 0i64, 0i64);
        for (s, e) in acc.segs {
            let d = (e - s).max(0);
            total += d;
            if rd == 0 { rs = s; re = e; rd = d; }
            else if s - re < STAYED_MERGE_GAP_MS { re = re.max(e); rd += d; }
            else {
                if rd > best_c { best_c = rd; best_s = rs; best_e = re; }
                rs = s; re = e; rd = d;
            }
        }
        if rd > best_c { best_c = rd; best_s = rs; best_e = re; }
        FocusStayedScreenItem {
            app_name: acc.app_name, exe_key: acc.exe_key, title: acc.title, domain: acc.domain,
            contiguous_ms: best_c, total_ms: total, dwell_start_ms: best_s, dwell_end_ms: best_e,
            frame_id: None, file_rev: None, is_private: acc.is_private,
        }
    }).collect();
    if items.is_empty() { return Vec::new(); }
    let dom_idx = items.iter().enumerate().max_by_key(|(_, it)| (it.contiguous_ms, it.total_ms)).map(|(i, _)| i).unwrap_or(0);
    let dominant = items.swap_remove(dom_idx);
    items.sort_by(|a, b| b.total_ms.cmp(&a.total_ms).then(b.contiguous_ms.cmp(&a.contiguous_ms)));
    let mut top = Vec::with_capacity(3);
    top.push(dominant);
    top.extend(items.into_iter().take(2));
    for it in &mut top {
        if !it.is_private {
            if let Some((fid, rev)) = find_nearest_capture_frame(conn, &it.exe_key, it.dwell_start_ms, it.dwell_end_ms) {
                it.frame_id = Some(fid);
                it.file_rev = Some(rev);
            }
        }
    }
    top
}

pub(crate) fn build_review_report_conn(
    conn: &Connection, session_id: &str, sr_enabled: bool, capture_enabled: bool, at_ms: i64,
) -> AppResult<FocusReviewReport> {
    Ok(build_review_with_rules(conn, session_id, sr_enabled, capture_enabled, at_ms, None, true)?.report)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_review_with_rules(
    conn: &Connection,
    session_id: &str,
    sr_enabled: bool,
    capture_enabled: bool,
    at_ms: i64,
    preloaded_sr_rules: Option<&[sr_repo::SrRule]>,
    include_stayed_screens: bool,
) -> AppResult<ReviewComputed> {
    let session = repo::get_session(conn, session_id)?.ok_or_else(|| AppError::NotFound("专注会话".into()))?;
    let spans = repo::list_spans(conn, session_id)?;
    let rule_ctx = load_rule_context_with_sr(conn, &session, preloaded_sr_rules)?;
    let session_end = session.ended_at_ms.unwrap_or(at_ms).max(session.started_at_ms);

    let mut slices = repo::list_activity_slices(conn, session_id)?;
    let data_source = if !slices.is_empty() {
        if sr_enabled { "screen_record" } else { "focus_light_tracker" }
    } else if sr_enabled {
        slices = query_sr_sessions_fallback(conn, session_id, session.started_at_ms, session_end)?;
        if slices.is_empty() { "none" } else { "screen_record" }
    } else { "none" };

    let (mut timeline, mut all_pieces) = (Vec::<FocusTimelineSegment>::new(), Vec::<ResolvedPiece>::new());
    let (mut focused_ms, mut distracted_ms, mut paused_ms, mut auto_paused_ms) = (0i64, 0i64, 0i64, 0i64);

    for sp in &spans {
        let sp_end = sp.end_ms.unwrap_or(session_end).max(sp.start_ms);
        if sp.kind != "running" {
            let d = (sp_end - sp.start_ms).max(0);
            if sp.kind == "auto_pause" { auto_paused_ms += d; } else { paused_ms += d; }
            timeline.push(FocusTimelineSegment {
                start_ms: sp.start_ms, end_ms: sp_end, kind: sp.kind.clone(), span_id: Some(sp.id),
                undo_token: sp.undo_token.clone(), app_name: None, title: None, domain: None, exe_key: None,
            });
            continue;
        }
        let (mut span_pieces, mut cursor, mut prev_kind) = (Vec::<ResolvedPiece>::new(), sp.start_ms, "focus");
        for sl in &slices {
            if sl.end_ms <= sp.start_ms || sl.start_ms >= sp_end { continue; }
            let (cs, ce) = (sl.start_ms.max(cursor), sl.end_ms.min(sp_end));
            if cs > cursor { span_pieces.push(ResolvedPiece::gap(cursor, cs)); }
            if ce > cs {
                let v = resolve_verdict(&rule_ctx, &sl.exe_key, &sl.subwindow_name, sl.domain.as_deref(), sl.is_private, false);
                let kind = match v { ActivityVerdict::Inherit => prev_kind, ActivityVerdict::Distract => "distract", _ => "focus" };
                prev_kind = kind;
                span_pieces.push(ResolvedPiece {
                    start_ms: cs, end_ms: ce, kind, exe_key: Some(sl.exe_key.clone()),
                    display_name: Some(sl.display_name.clone()), title: Some(sl.subwindow_name.clone()),
                    domain: sl.domain.clone(), is_private: sl.is_private, is_shell: v == ActivityVerdict::Inherit,
                    absorbed: false,
                });
                cursor = ce;
            }
        }
        if cursor < sp_end { span_pieces.push(ResolvedPiece::gap(cursor, sp_end)); }
        absorb_brief_glances(&mut span_pieces);
        for p in span_pieces {
            let d = (p.end_ms - p.start_ms).max(0);
            if p.kind == "distract" { distracted_ms += d; } else { focused_ms += d; }
            if let Some(last) = timeline.last_mut().filter(|l| l.kind == p.kind && l.span_id == Some(sp.id) && l.exe_key == p.exe_key && l.domain == p.domain && p.start_ms <= l.end_ms.saturating_add(1_000)) {
                last.end_ms = last.end_ms.max(p.end_ms);
            } else {
                timeline.push(FocusTimelineSegment {
                    start_ms: p.start_ms, end_ms: p.end_ms, kind: p.kind.into(), span_id: Some(sp.id),
                    undo_token: None, app_name: p.display_name.clone(), title: p.title.clone(),
                    domain: p.domain.clone(), exe_key: p.exe_key.clone(),
                });
            }
            all_pieces.push(p);
        }
    }

    let raw_distract_pieces: Vec<RawDistractPiece> = all_pieces
        .iter()
        .filter(|p| p.kind == "distract" && !p.absorbed && !p.is_shell && !p.is_private && p.end_ms > p.start_ms)
        .filter_map(|p| {
            let exe_key = p.exe_key.clone()?;
            let display_name = p.display_name.clone().unwrap_or_else(|| exe_key.clone());
            Some(RawDistractPiece {
                start_ms: p.start_ms,
                end_ms: p.end_ms,
                exe_key,
                display_name,
                domain: p.domain.clone(),
            })
        })
        .collect();

    let net_focus_ms = focused_ms + distracted_ms;
    let focus_rate = if net_focus_ms > 0 { ((focused_ms as f64 / net_focus_ms as f64) * 10_000.0).round() / 10_000.0 } else { 0.0 };
    let cat_live = session.category_id.as_deref().and_then(|id| repo::get_category(conn, id).ok().flatten());
    let sub_live = session.subcategory_id.as_deref().and_then(|id| repo::get_category(conn, id).ok().flatten());
    let stayed_screens = if include_stayed_screens {
        aggregate_stayed_screens(conn, &all_pieces)
    } else {
        Vec::new()
    };
    let report = FocusReviewReport {
        session_id: session.id, status: session.status, mode: session.mode,
        category_id: session.category_id, subcategory_id: session.subcategory_id,
        category_name: cat_live.as_ref().map(|c| c.name.clone()).or(session.category_name_snapshot),
        subcategory_name: sub_live.as_ref().map(|c| c.name.clone()).or(session.subcategory_name_snapshot),
        category_color: cat_live.map(|c| c.color).or(session.category_color_snapshot).unwrap_or_else(|| DEFAULT_CATEGORY_COLOR.into()),
        task_title: session.task_title, started_at_ms: session.started_at_ms, ended_at_ms: session.ended_at_ms,
        target_ms: session.target_ms, net_focus_ms, focused_ms, distracted_ms, paused_ms, auto_paused_ms,
        focus_rate, auto_pause_count: session.auto_pause_count, data_source: data_source.into(), capture_enabled,
        timeline, away_apps: aggregate_away_apps(&all_pieces), stayed_screens,
    };
    Ok(ReviewComputed { report, raw_distract_pieces })
}

pub fn summary_from_report(r: &FocusReviewReport) -> FocusSessionSummary {
    FocusSessionSummary {
        id: r.session_id.clone(), category_id: r.category_id.clone(), subcategory_id: r.subcategory_id.clone(),
        category_name: r.category_name.clone(), subcategory_name: r.subcategory_name.clone(),
        category_color: r.category_color.clone(), task_title: r.task_title.clone(),
        mode: r.mode.clone(), status: r.status.clone(), started_at_ms: r.started_at_ms,
        ended_at_ms: r.ended_at_ms, net_focus_ms: r.net_focus_ms, distracted_ms: r.distracted_ms,
        paused_ms: r.paused_ms + r.auto_paused_ms, focus_rate: r.focus_rate,
    }
}

pub fn build_review_report(app: &AppHandle, session_id: &str) -> AppResult<FocusReviewReport> {
    let st = state(app);
    let (sr, cap) = st.with_settings(|s| (s.screen_record.enabled, s.screen_record.enabled && s.screen_record.capture_enabled));
    let sid = session_id.to_string();
    st.db.with_read(|c| build_review_report_conn(c, &sid, sr, cap, now_ms()))
}

pub(crate) fn mark_app_aligned_conn(
    conn: &Connection, session_id: &str, category_id: Option<&str>, match_kind: &str,
    pattern: &str, scope: &str, sr_enabled: bool, cap_enabled: bool, at_ms: i64,
) -> AppResult<FocusReviewReport> {
    let pat = pattern.trim();
    if pat.is_empty() { return Err(AppError::msg("匹配模式不能为空")); }
    let kind = normalize_rule_match_kind(match_kind);
    let session = repo::get_session(conn, session_id)?.ok_or_else(|| AppError::NotFound("专注会话".into()))?;
    let opt_cid = category_id.map(str::trim).filter(|s| !s.is_empty());
    match scope.trim().to_ascii_lowercase().as_str() {
        "subcategory" => {
            let target = opt_cid.or(session.subcategory_id.as_deref()).or(session.category_id.as_deref())
                .ok_or_else(|| AppError::msg("当前会话未关联子分类"))?;
            repo::upsert_aligned_rule(conn, target, kind, pat)?;
        }
        "category" => {
            let target = opt_cid.or(session.category_id.as_deref()).ok_or_else(|| AppError::msg("当前会话未关联大分类"))?;
            repo::upsert_aligned_rule(conn, target, kind, pat)?;
        }
        _ => {
            let mut ovs: Vec<FocusOverrideRule> = serde_json::from_str(&session.override_rules_json).unwrap_or_default();
            if let Some(existing) = ovs.iter_mut().find(|o| o.match_kind == kind && o.pattern.eq_ignore_ascii_case(pat)) {
                existing.verdict = "aligned".into();
            } else {
                ovs.push(FocusOverrideRule { match_kind: kind.into(), pattern: pat.into(), verdict: "aligned".into() });
            }
            repo::update_session_overrides(conn, session_id, &serde_json::to_string(&ovs)?)?;
        }
    }
    let report = build_review_report_conn(conn, session_id, sr_enabled, cap_enabled, at_ms)?;
    if let Ok(json) = serde_json::to_string(&summary_from_report(&report)) {
        let _ = repo::update_cached_summary(conn, session_id, &json);
    }
    Ok(report)
}

pub fn mark_app_aligned(
    app: &AppHandle, session_id: &str, category_id: Option<&str>, match_kind: &str, pattern: &str, scope: &str,
) -> AppResult<FocusReviewReport> {
    let st = state(app);
    let (sr, cap) = st.with_settings(|s| (s.screen_record.enabled, s.screen_record.enabled && s.screen_record.capture_enabled));
    let report = st.db.with(|c| mark_app_aligned_conn(c, session_id, category_id, match_kind, pattern, scope, sr, cap, now_ms()))?;
    super::light_tracker::invalidate_rule_cache();
    let scope_norm = scope.trim().to_ascii_lowercase();
    if scope_norm != "session" {
        let target = category_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                if scope_norm == "subcategory" {
                    report.subcategory_id.as_deref().or(report.category_id.as_deref())
                } else {
                    report.category_id.as_deref()
                }
            })
            .unwrap_or(session_id);
        let _ = app.emit(crate::events::FOCUS_CATEGORIES_CHANGED, target);
    }
    Ok(report)
}
