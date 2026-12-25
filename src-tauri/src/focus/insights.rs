//! 跨会话专注洞察聚合：近 N 天净专注/分心/暂停总览、常分心项与高发时段桶、两级分类净专注分段。

use std::collections::HashMap;

use chrono::{Local, TimeZone, Timelike};
use rusqlite::{params, Connection};
use tauri::AppHandle;

use crate::error::AppResult;
use crate::focus::model::{
    FocusCategoryTotalItem, FocusInsightsReport, FocusRecurringDistractor,
    FocusSubcategoryTotalItem, DEFAULT_CATEGORY_COLOR,
};
use crate::focus::review;
use crate::state::state;
use crate::storage::now_ms;

const MAX_TOP_DISTRACTORS: usize = 12;
const DAY_MS: i64 = 86_400_000;

struct DistractorAcc {
    key: String,
    exe_key: String,
    display_name: String,
    domain: Option<String>,
    total_ms: i64,
    total_visits: u32,
    session_count: u32,
    hour_buckets: [i64; 12],
}

struct SubCatAcc {
    id: Option<String>,
    name: String,
    total_focus_ms: i64,
    session_count: u32,
}

struct MajorCatAcc {
    id: Option<String>,
    name: String,
    color: String,
    total_focus_ms: i64,
    session_count: u32,
    subs: HashMap<(Option<String>, String), SubCatAcc>,
}

/// 跨会话专注洞察入口（走 WAL 只读连接，不阻塞活跃写入）。
pub fn build_insights(
    app: &AppHandle,
    days: u32,
    category_id: Option<&str>,
) -> AppResult<FocusInsightsReport> {
    let (sr, cap) = super::service::sr_flags(app);
    let cat_owned = category_id.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    let now = now_ms();
    state(app)
        .db
        .with_read(|c| build_insights_conn(c, days, cat_owned.as_deref(), sr, cap, now))
}

pub(crate) fn build_insights_conn(
    conn: &Connection,
    days: u32,
    category_id: Option<&str>,
    sr_enabled: bool,
    capture_enabled: bool,
    now_wall_ms: i64,
) -> AppResult<FocusInsightsReport> {
    let tx_opt = if conn.is_autocommit() {
        Some(conn.unchecked_transaction()?)
    } else {
        None
    };
    let c: &Connection = match tx_opt.as_ref() {
        Some(tx) => tx,
        None => conn,
    };

    let clamped_days = days.clamp(1, 365);
    let since_ms = now_wall_ms.saturating_sub(i64::from(clamped_days).saturating_mul(DAY_MS));
    let cat_filter = category_id.map(str::trim).filter(|s| !s.is_empty());
    let session_ids = list_completed_session_ids(c, since_ms, now_wall_ms, cat_filter)?;
    let sr_rules = crate::storage::screen_record::list_rules(c).unwrap_or_default();

    let (mut total_sessions, mut total_net_focus_ms, mut total_focused_ms) = (0u32, 0i64, 0i64);
    let (mut total_distracted_ms, mut total_paused_ms) = (0i64, 0i64);
    let mut distractors: HashMap<String, DistractorAcc> = HashMap::new();
    let mut categories: HashMap<(Option<String>, String), MajorCatAcc> = HashMap::new();

    for sid in &session_ids {
        let computed = review::build_review_with_rules(
            c,
            sid,
            sr_enabled,
            capture_enabled,
            now_wall_ms,
            Some(&sr_rules),
            false,
        )?;
        let rep = computed.report;
        total_sessions = total_sessions.saturating_add(1);
        total_net_focus_ms = total_net_focus_ms.saturating_add(rep.net_focus_ms);
        total_focused_ms = total_focused_ms.saturating_add(rep.focused_ms);
        total_distracted_ms = total_distracted_ms.saturating_add(rep.distracted_ms);
        total_paused_ms = total_paused_ms.saturating_add(rep.paused_ms).saturating_add(rep.auto_paused_ms);

        // 从单会话全量原始分心片段聚合（规避单会话 top-12 截断，并严格排除被吸收的短暂瞥视与壳层切片）
        let mut sess_grouped: HashMap<String, Vec<&review::RawDistractPiece>> = HashMap::new();
        for p in &computed.raw_distract_pieces {
            let key = match p.domain.as_deref().filter(|d| !d.is_empty()) {
                Some(dom) => format!("domain:{}", dom.to_ascii_lowercase()),
                None => format!("app:{}", p.exe_key.to_ascii_lowercase()),
            };
            sess_grouped.entry(key).or_default().push(p);
        }
        for (key, mut segs) in sess_grouped {
            segs.sort_by_key(|p| p.start_ms);
            let (mut sess_ms, mut sess_visits, mut prev_end) = (0i64, 0u32, None::<i64>);
            let (mut exe_key, mut display_name, mut domain) = (String::new(), String::new(), None);
            for s in &segs {
                let dur = (s.end_ms - s.start_ms).max(0);
                if dur == 0 { continue; }
                if exe_key.is_empty() {
                    exe_key = s.exe_key.clone();
                    display_name = s.display_name.clone();
                    domain = s.domain.clone();
                }
                sess_ms = sess_ms.saturating_add(dur);
                match prev_end {
                    Some(pe) if s.start_ms - pe < review::AWAY_MERGE_GAP_MS => {}
                    _ => sess_visits = sess_visits.saturating_add(1),
                }
                prev_end = Some(s.end_ms);
            }
            if sess_ms <= 0 { continue; }
            let acc = distractors.entry(key.clone()).or_insert_with(|| DistractorAcc {
                key,
                exe_key: exe_key.clone(),
                display_name: display_name.clone(),
                domain: domain.clone(),
                total_ms: 0,
                total_visits: 0,
                session_count: 0,
                hour_buckets: [0; 12],
            });
            if acc.exe_key.is_empty() && !exe_key.is_empty() { acc.exe_key = exe_key; }
            if acc.display_name.is_empty() && !display_name.is_empty() { acc.display_name = display_name; }
            if acc.domain.is_none() && domain.is_some() { acc.domain = domain; }
            acc.total_ms = acc.total_ms.saturating_add(sess_ms);
            acc.total_visits = acc.total_visits.saturating_add(sess_visits);
            acc.session_count = acc.session_count.saturating_add(1);
            for s in segs {
                if s.end_ms > s.start_ms {
                    add_segment_to_hour_buckets(&mut acc.hour_buckets, s.start_ms, s.end_ms);
                }
            }
        }

        let major_name = rep
            .category_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("")
            .to_string();
        let major_key = if rep.category_id.is_some() { (rep.category_id.clone(), String::new()) } else { (None, major_name.clone()) };
        let major_color = if rep.category_color.trim().is_empty() { DEFAULT_CATEGORY_COLOR.into() } else { rep.category_color.clone() };
        let maj = categories.entry(major_key).or_insert_with(|| MajorCatAcc {
            id: rep.category_id.clone(), name: major_name, color: major_color,
            total_focus_ms: 0, session_count: 0, subs: HashMap::new(),
        });
        maj.total_focus_ms = maj.total_focus_ms.saturating_add(rep.net_focus_ms);
        maj.session_count = maj.session_count.saturating_add(1);

        let sub_name_opt = rep.subcategory_name.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        if rep.subcategory_id.is_some() || sub_name_opt.is_some() {
            let sub_name = sub_name_opt.unwrap_or_default();
            let sub_key = if rep.subcategory_id.is_some() { (rep.subcategory_id.clone(), String::new()) } else { (None, sub_name.clone()) };
            let sub = maj.subs.entry(sub_key).or_insert_with(|| SubCatAcc {
                id: rep.subcategory_id.clone(), name: sub_name, total_focus_ms: 0, session_count: 0,
            });
            sub.total_focus_ms = sub.total_focus_ms.saturating_add(rep.net_focus_ms);
            sub.session_count = sub.session_count.saturating_add(1);
        }
    }

    if let Some(tx) = tx_opt {
        tx.commit()?;
    }

    let avg_focus_rate = if total_net_focus_ms > 0 {
        ((total_focused_ms as f64 / total_net_focus_ms as f64) * 10_000.0).round() / 10_000.0
    } else { 0.0 };

    let mut top_distractors: Vec<FocusRecurringDistractor> = distractors
        .into_values()
        .filter(|d| d.total_ms > 0)
        .map(|d| FocusRecurringDistractor {
            key: d.key, exe_key: d.exe_key, display_name: d.display_name, domain: d.domain,
            total_ms: d.total_ms, total_visits: d.total_visits,
            session_count: d.session_count, total_sessions,
            peak_hour_range: pick_peak_hour_range(&d.hour_buckets),
        })
        .collect();
    top_distractors.sort_by(|a, b| {
        b.total_ms.cmp(&a.total_ms).then_with(|| b.total_visits.cmp(&a.total_visits)).then_with(|| a.key.cmp(&b.key))
    });
    top_distractors.truncate(MAX_TOP_DISTRACTORS);

    let mut category_breakdown: Vec<FocusCategoryTotalItem> = categories
        .into_values()
        .map(|m| {
            let mut subcategories: Vec<FocusSubcategoryTotalItem> = m.subs.into_values().map(|s| FocusSubcategoryTotalItem {
                id: s.id, name: s.name, total_focus_ms: s.total_focus_ms, session_count: s.session_count,
            }).collect();
            subcategories.sort_by(|a, b| {
                b.total_focus_ms.cmp(&a.total_focus_ms).then_with(|| b.session_count.cmp(&a.session_count)).then_with(|| a.name.cmp(&b.name))
            });
            FocusCategoryTotalItem {
                id: m.id, name: m.name, color: m.color,
                total_focus_ms: m.total_focus_ms, session_count: m.session_count, subcategories,
            }
        })
        .collect();
    category_breakdown.sort_by(|a, b| {
        b.total_focus_ms.cmp(&a.total_focus_ms).then_with(|| b.session_count.cmp(&a.session_count)).then_with(|| a.name.cmp(&b.name))
    });

    Ok(FocusInsightsReport {
        days: clamped_days, total_sessions, total_net_focus_ms,
        total_distracted_ms, total_paused_ms, avg_focus_rate,
        top_distractors, category_breakdown,
    })
}

fn list_completed_session_ids(
    conn: &Connection,
    since_ms: i64,
    until_ms: i64,
    category_id: Option<&str>,
) -> AppResult<Vec<String>> {
    if let Some(cid) = category_id {
        let mut stmt = conn.prepare_cached(
            "SELECT id FROM focus_sessions WHERE status='completed' AND started_at_ms>=?1 AND started_at_ms<=?2 AND (category_id=?3 OR subcategory_id=?3 OR subcategory_id IN (SELECT id FROM focus_categories WHERE parent_id=?3)) ORDER BY started_at_ms DESC",
        )?;
        let rows = stmt.query_map(params![since_ms, until_ms, cid], |r| r.get::<_, String>(0))?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    } else {
        let mut stmt = conn.prepare_cached(
            "SELECT id FROM focus_sessions WHERE status='completed' AND started_at_ms>=?1 AND started_at_ms<=?2 ORDER BY started_at_ms DESC",
        )?;
        let rows = stmt.query_map(params![since_ms, until_ms], |r| r.get::<_, String>(0))?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }
}

pub(crate) fn add_segment_to_hour_buckets(buckets: &mut [i64; 12], start_ms: i64, end_ms: i64) {
    let mut cur = start_ms;
    while cur < end_ms {
        let Some(dt) = Local.timestamp_millis_opt(cur).single() else { break };
        let hour = dt.hour() as usize;
        let bucket = (hour / 2).min(11);
        let secs = ((hour % 2) as i64) * 3600 + i64::from(dt.minute()) * 60 + i64::from(dt.second());
        let rem_ms = (7_200_000 - secs * 1_000 - i64::from(dt.timestamp_subsec_millis())).max(1);
        let next = cur.saturating_add(rem_ms).min(end_ms);
        buckets[bucket] = buckets[bucket].saturating_add((next - cur).max(0));
        cur = next;
    }
}

fn pick_peak_hour_range(buckets: &[i64; 12]) -> Option<String> {
    let (best_idx, &best_ms) = buckets
        .iter()
        .enumerate()
        .max_by(|(ia, ma), (ib, mb)| ma.cmp(mb).then_with(|| ib.cmp(ia)))?;
    if best_ms <= 0 { return None; }
    Some(format!("{:02}:00\u{2013}{:02}:00", best_idx * 2, best_idx * 2 + 2))
}
