use std::collections::{BTreeMap, HashMap};

use chrono::{Datelike, Duration, Local, NaiveDate, TimeZone};
use rusqlite::{params, Connection};

use crate::storage::screen_record::SrSessionItem;

use super::*;

// 仿照 Screencap（UnderstandingConfig.hardGap = 10m、DayTimeline.detourMinutes = 4.5m、DayChapters.shortMinutes = 6m）
// 将同一意图的连续工作自然收敛为 5～25 分钟一条完整动态，消除高频切窗导致的数十秒碎卡刷屏。
const DIRECT_MERGE_GAP_MS: i64 = 10 * 60_000;
const DETOUR_BRIDGE_GAP_MS: i64 = 6 * 60_000;
const EPISODE_SOFT_SPAN_MS: i64 = 25 * 60_000;
const EPISODE_HARD_SPAN_MS: i64 = 30 * 60_000;
const EPISODE_MIN_ACTIVE_BEFORE_SPLIT_MS: i64 = 5 * 60_000;
const EPISODE_TITLE_SPLIT_MIN_SPAN_MS: i64 = 8 * 60_000;
const EPISODE_TITLE_SPLIT_MIN_SESSION_MS: i64 = 45_000;
pub(super) const EPHEMERAL_GLANCE_MS: i64 = 5_000;

pub(super) fn is_ephemeral_glance(m: &SimpleMoment) -> bool {
    m.duration_ms < EPHEMERAL_GLANCE_MS && !m.has_manual_note
}

/// 判断两个已去噪窗口标题是否属于同主题下的同一子任务意图（空白/裸应用名/前缀包含视为同一意图）。
fn is_same_intent_title(prev_title: &str, next_title: &str, app_name: &str) -> bool {
    let a = prev_title.trim();
    let b = next_title.trim();
    if a.is_empty() || b.is_empty() {
        return true;
    }
    if a.eq_ignore_ascii_case(b) {
        return true;
    }
    let app = app_name.trim();
    if !app.is_empty() && (a.eq_ignore_ascii_case(app) || b.eq_ignore_ascii_case(app)) {
        return true;
    }
    let al = a.to_ascii_lowercase();
    let bl = b.to_ascii_lowercase();
    al.contains(&bl) || bl.contains(&al)
}

pub(super) fn build_day_moments(
    sessions: &[SrSessionItem],
    frame_index: &FrameIndex<'_>,
    catalog: &CatalogMeta,
    prefs: &SimplePrefs,
) -> (Vec<SimpleMoment>, Vec<SimpleAwayGap>) {
    let mut away_gaps = Vec::new();
    let mut active_sessions: Vec<&SrSessionItem> = Vec::new();

    for s in sessions {
        if s.stage == "away" || s.source == "away" {
            if s.duration_ms >= 5 * 60_000 {
                away_gaps.push(SimpleAwayGap {
                    start_ms: s.start_ms,
                    end_ms: s.end_ms,
                    duration_ms: s.duration_ms,
                });
            }
            continue;
        }
        if s.duration_ms <= 0 {
            continue;
        }
        active_sessions.push(s);
    }
    active_sessions.sort_by_key(|s| s.start_ms);

    // Screencap 同款连续意图动态合并：
    // - 同主题紧邻会话允许 ≤10m（hardGap）接续；
    // - 中途切去其他主题/窗口 ≤6m（detour bridge）再回到同一主题时自动续接（不吞并切屏时间与帧）；
    // - 单条动态跨度满 25m（且已累积 ≥5m 活跃）或硬上限 30m、或在 ≥5m 活跃后持续切到同主题另一子任务时自动开新动态，
    //   严守手动拆分断点（split_breaks）与离开断点（away_gaps）。
    let mut moments: Vec<SimpleMoment> = Vec::new();
    let mut longest_session_ms: Vec<i64> = Vec::new();
    let mut last_episode_by_thread: HashMap<String, usize> = HashMap::new();
    let mut last_active_thread_key: Option<String> = None;

    for s in active_sessions {
        let (tkey, tname) = base_thread_key_and_name(s, prefs, catalog);
        let color_index = stable_hash_index(&tkey);
        let title = moment_title_for(s);
        let caption = moment_caption_for(s, &title);
        let eff_domain = effective_domain_for_session(s);
        let has_manual = s
            .manual_note
            .as_deref()
            .is_some_and(|n| !n.trim().is_empty());
        let raw_title_opt = {
            let rt = s.raw_title.trim();
            if !rt.is_empty() && !rt.eq_ignore_ascii_case(&s.app_name) {
                Some(truncate_chars(rt, 140))
            } else {
                None
            }
        };
        let exe_path = s.app_id.and_then(|id| catalog.exe_paths.get(&id).cloned());

        let mut merge_target_idx: Option<usize> = None;
        if !prefs.split_breaks.contains(&s.id) {
            if let Some(&prev_idx) = last_episode_by_thread.get(&tkey) {
                let prev = &moments[prev_idx];
                let gap = s.start_ms - prev.end_ms;
                let is_direct_adjacent = last_active_thread_key.as_deref() == Some(tkey.as_str());
                let max_gap = if is_direct_adjacent {
                    DIRECT_MERGE_GAP_MS
                } else {
                    DETOUR_BRIDGE_GAP_MS
                };
                // 区间相交检测：离开记录与间隙哪怕边界轻微重叠也绝不跨离开合并
                let crossed_away = away_gaps
                    .iter()
                    .any(|g| g.end_ms > prev.end_ms && g.start_ms < s.start_ms);
                let merged_span = s.end_ms.max(prev.end_ms) - prev.start_ms;
                let hit_hard_cap = merged_span > EPISODE_HARD_SPAN_MS;
                let hit_soft_cap = merged_span > EPISODE_SOFT_SPAN_MS
                    && prev.duration_ms >= EPISODE_MIN_ACTIVE_BEFORE_SPLIT_MS;
                let hit_intent_switch = !has_manual
                    && prev.duration_ms >= EPISODE_MIN_ACTIVE_BEFORE_SPLIT_MS
                    && merged_span > EPISODE_TITLE_SPLIT_MIN_SPAN_MS
                    && s.duration_ms >= EPISODE_TITLE_SPLIT_MIN_SESSION_MS
                    && !is_same_intent_title(&prev.title, &title, &s.app_name);

                if !crossed_away
                    && (-5_000..=max_gap).contains(&gap)
                    && !hit_hard_cap
                    && !hit_soft_cap
                    && !hit_intent_switch
                {
                    merge_target_idx = Some(prev_idx);
                }
            }
        }

        if let Some(idx) = merge_target_idx {
            let target = &mut moments[idx];
            let non_overlap_dur = (s.end_ms - s.start_ms.max(target.end_ms)).max(0);
            target.session_ids.push(s.id);
            target.end_ms = target.end_ms.max(s.end_ms);
            target.duration_ms += non_overlap_dur;
            if has_manual {
                target.has_manual_note = true;
            }
            if (has_manual || s.duration_ms > longest_session_ms[idx]) && !title.is_empty() {
                longest_session_ms[idx] = longest_session_ms[idx].max(s.duration_ms);
                target.title = title;
                target.caption = caption;
                if raw_title_opt.is_some() {
                    target.raw_title = raw_title_opt;
                }
            }
            if target.app_icon.is_none() && s.app_icon.is_some() {
                target.app_icon = s.app_icon.clone();
            }
            if target.domain.is_none() && eff_domain.is_some() {
                target.domain = eff_domain;
            }
            last_active_thread_key = Some(tkey);
            continue;
        }

        let new_idx = moments.len();
        longest_session_ms.push(s.duration_ms);
        last_episode_by_thread.insert(tkey.clone(), new_idx);
        last_active_thread_key = Some(tkey.clone());
        moments.push(SimpleMoment {
            id: s.id,
            session_ids: vec![s.id],
            thread_key: tkey,
            thread_name: tname,
            color_index,
            start_ms: s.start_ms,
            end_ms: s.end_ms,
            duration_ms: s.duration_ms,
            title,
            caption,
            raw_title: raw_title_opt,
            app_name: s.app_name.clone(),
            app_icon: s.app_icon.clone(),
            exe_key: s.exe_key.clone(),
            exe_path,
            domain: eff_domain,
            frame_count: 0,
            cover: None,
            has_manual_note: has_manual,
        });
    }

    // $O(M \log F)$ 关联时间区间抓帧 + Screencap 同款「最长驻留代表帧」选图
    let session_ends: HashMap<i64, i64> = sessions.iter().map(|s| (s.id, s.end_ms)).collect();
    for m in &mut moments {
        let matched = frame_index.match_moment(&m.session_ids, m.start_ms, m.end_ms, &m.exe_key);
        m.frame_count = matched.len();
        if let Some(pick) = pick_representative_frame(&matched, m.end_ms, &session_ends) {
            m.cover = Some(SimpleFrameRef::from_frame(pick, Some(0)));
        }
    }

    (moments, away_gaps)
}

pub(super) fn day_key_shifted(day_key: &str, delta_days: i64) -> Option<String> {
    let dt = NaiveDate::parse_from_str(day_key, "%Y-%m-%d").ok()?;
    let shifted = dt + Duration::days(delta_days);
    Some(shifted.format("%Y-%m-%d").to_string())
}

pub(super) fn ms_to_day_key(ts_ms: i64) -> String {
    Local
        .timestamp_millis_opt(ts_ms)
        .single()
        .map(|dt| dt.format("%Y-%m-%d").to_string())
        .unwrap_or_else(|| Local::now().format("%Y-%m-%d").to_string())
}

pub(super) fn query_active_days_in_month(conn: &Connection, day_key: &str) -> Vec<String> {
    let Ok(dt) = NaiveDate::parse_from_str(day_key, "%Y-%m-%d") else {
        return Vec::new();
    };
    // 覆盖前后相邻月份（共 3 个月窗口），日历弹出层翻月时无需额外 IPC 即可持续显示有记录圆点
    let prev_month_start = if dt.month() == 1 {
        NaiveDate::from_ymd_opt(dt.year() - 1, 12, 1)
    } else {
        NaiveDate::from_ymd_opt(dt.year(), dt.month() - 1, 1)
    }
    .unwrap_or(dt - Duration::days(31));
    let after_next_month = match dt.month() {
        11 => NaiveDate::from_ymd_opt(dt.year() + 1, 1, 1),
        12 => NaiveDate::from_ymd_opt(dt.year() + 1, 2, 1),
        m => NaiveDate::from_ymd_opt(dt.year(), m + 2, 1),
    }
    .unwrap_or(dt + Duration::days(62));

    let Some(start_dt) = prev_month_start.and_hms_opt(0, 0, 0) else {
        return Vec::new();
    };
    let Some(end_dt) = after_next_month.and_hms_opt(0, 0, 0) else {
        return Vec::new();
    };
    let start_ms = Local
        .from_local_datetime(&start_dt)
        .earliest()
        .map(|d| d.timestamp_millis())
        .unwrap_or(0);
    let end_ms = Local
        .from_local_datetime(&end_dt)
        .earliest()
        .map(|d| d.timestamp_millis())
        .unwrap_or(i64::MAX);

    let mut out = BTreeMap::<String, ()>::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT start_ms FROM sr_sessions
         WHERE start_ms >= ?1 AND start_ms < ?2 AND stage != 'away' AND source != 'away'",
    ) {
        if let Ok(rows) = stmt.query_map(params![start_ms, end_ms], |r| r.get::<_, i64>(0)) {
            for ts in rows.flatten() {
                out.insert(ms_to_day_key(ts), ());
            }
        }
    }
    out.into_keys().collect()
}

pub(super) fn build_headline(threads: &[SimpleDayThread], is_today: bool, has_frames: bool) -> String {
    if threads.is_empty() {
        return if is_today && has_frames {
            "今日记录进行中".into()
        } else {
            "平静的一天".into()
        };
    }
    let names: Vec<&str> = threads.iter().take(3).map(|t| t.name.as_str()).collect();
    match names.len() {
        1 => format!("专注于 {}", names[0]),
        2 => format!("{} 与 {}", names[0], names[1]),
        _ => format!("{}、{} 与 {}", names[0], names[1], names[2]),
    }
}

