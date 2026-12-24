//! 贪心时间窗分段规划、窗口活跃度统计与帧查询。

use std::collections::{BTreeSet, HashMap, HashSet};

use rusqlite::{params, Connection};

use crate::error::AppResult;
use crate::storage::screen_record::{self as repo, SrFrameItem};

use super::*;

// ───────────────────────── 贪心时间窗分段规划 ─────────────────────────

#[derive(Clone)]
struct RawFrameMeta {
    id: i64,
    ts_ms: i64,
}

#[derive(Clone)]
struct RawSessionMeta {
    start_ms: i64,
    end_ms: i64,
}

fn nearest_frame<'a>(frames: &'a [RawFrameMeta], target_ms: i64) -> Option<&'a RawFrameMeta> {
    frames
        .iter()
        .min_by_key(|f| (f.ts_ms - target_ms).abs())
}

/// 幂等规划指定日期的 `sr_segments`（与 ScreenMemo `planSegmentsIn` 对齐，并在无截图时优雅回落到前台会话切片）。
pub fn plan_day_segments_in(
    conn: &Connection,
    day_key: &str,
    now: i64,
    duration_ms: i64,
    sample_interval_ms: i64,
) -> AppResult<usize> {
    plan_day_segments_into(conn, day_key, now, duration_ms, sample_interval_ms, SegmentTable::Main)
}

pub(super) fn plan_day_segments_into(
    conn: &Connection,
    day_key: &str,
    now: i64,
    duration_ms: i64,
    sample_interval_ms: i64,
    table: SegmentTable<'_>,
) -> AppResult<usize> {
    let (day_start, day_end) = repo::local_day_bounds(day_key)?;
    let frame_end = day_end.min(now.max(day_end));

    let frames: Vec<RawFrameMeta> = {
        let mut stmt = conn.prepare(
            "SELECT f.id, f.ts_ms
             FROM sr_frames f
             JOIN sr_apps a ON a.id = f.app_id
             WHERE f.ts_ms >= ?1 AND f.ts_ms < ?2
               AND a.privacy_mode = 'capture'
               AND COALESCE(f.ocr_status, 'legacy') IN ('done', 'legacy')
             ORDER BY f.ts_ms ASC",
        )?;
        let rows = stmt.query_map(params![day_start, frame_end], |r| {
            Ok(RawFrameMeta {
                id: r.get(0)?,
                ts_ms: r.get(1)?,
            })
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };

    // 0. 清理存量极短（< 60s）且无截帧的未归纳缝隙碎片（例如两段 5 分钟截帧之间因去重产生的 20 秒 0 帧缝隙）
    if matches!(table, SegmentTable::Main) {
        let mut stale_sliver_ids: Vec<i64> = Vec::new();
        {
            let mut stmt = conn.prepare(
                "SELECT s.id
                 FROM sr_segments s
                 WHERE s.day_key = ?1
                   AND s.status = 'pending'
                   AND COALESCE(s.frame_count, 0) = 0
                   AND (s.end_ms - s.start_ms) < 60000
                   AND EXISTS (
                       SELECT 1 FROM sr_segments o
                       WHERE o.day_key = s.day_key
                         AND o.id <> s.id
                         AND (ABS(o.start_ms - s.end_ms) <= 5000 OR ABS(s.start_ms - o.end_ms) <= 5000)
                   )",
            )?;
            let rows = stmt.query_map([day_key], |r| r.get::<_, i64>(0))?;
            for r in rows {
                stale_sliver_ids.push(r?);
            }
        }
        for sid in stale_sliver_ids {
            let _ = conn.execute("DELETE FROM sr_segments WHERE id = ?1", [sid]);
        }
    }

    let mut existing: Vec<(i64, i64)> = match table {
        SegmentTable::Main => {
            let mut stmt = conn.prepare(
                "SELECT start_ms, end_ms FROM sr_segments
                 WHERE end_ms > ?1 AND start_ms < ?2
                 ORDER BY start_ms ASC",
            )?;
            let rows = stmt.query_map(params![day_start - duration_ms, frame_end], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
            })?;
            rows.collect::<Result<Vec<_>, _>>()?
        }
        SegmentTable::Staging(bid) => {
            let mut stmt = conn.prepare(
                "SELECT start_ms, end_ms FROM sr_segments_staging
                 WHERE batch_id = ?1 AND end_ms > ?2 AND start_ms < ?3
                 ORDER BY start_ms ASC",
            )?;
            let rows = stmt.query_map(params![bid, day_start - duration_ms, frame_end], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
            })?;
            rows.collect::<Result<Vec<_>, _>>()?
        }
    };

    let mut created: usize = 0;

    // 1. 优先按截图帧贪心切片（ScreenMemo 原始策略；严格钳制在当日 day_end 内，不跨零点污染次日，S2）
    let mut cursor: usize = 0;
    let last_frame_ts = frames.last().map(|f| f.ts_ms).unwrap_or(0);
    while cursor < frames.len() {
        let Some(anchor) = frames.get(cursor) else {
            break;
        };
        let anchor_at = anchor.ts_ms;
        if anchor_at >= day_end {
            break;
        }
        if let Some((_, cov_end)) = existing
            .iter()
            .copied()
            .find(|(s, e)| anchor_at >= *s && anchor_at < *e)
        {
            while frames.get(cursor).is_some_and(|f| f.ts_ms < cov_end) {
                cursor += 1;
            }
            continue;
        }

        let win_start = anchor_at;
        let mut win_end = (win_start + duration_ms).min(day_end);
        if win_end > now {
            // 若当前段仍在活跃抓帧（最近 45 秒有新帧）则暂缓建段；已暂停/静默超过 45 秒则立即落段方便即时查看
            if now - last_frame_ts < 45_000 {
                break;
            }
            win_end = now.max(win_start + 5_000).min(day_end);
        }
        if win_end <= win_start {
            cursor += 1;
            continue;
        }

        if let Some((_, ov_end)) = existing
            .iter()
            .copied()
            .find(|(s, e)| *s < win_end && *e > win_start)
        {
            while frames.get(cursor).is_some_and(|f| f.ts_ms < ov_end) {
                cursor += 1;
            }
            continue;
        }

        let in_window: Vec<RawFrameMeta> = frames
            .iter()
            .filter(|f| f.ts_ms >= win_start && f.ts_ms < win_end)
            .cloned()
            .collect();

        if !in_window.is_empty() {
            let slots = ((win_end - win_start) / sample_interval_ms.max(5_000)).max(1) as usize;
            let mut picked_ids: Vec<i64> = Vec::new();
            let mut seen = HashSet::new();
            for idx in 0..slots {
                let target = win_start + (idx as i64) * sample_interval_ms;
                if let Some(near) = nearest_frame(&in_window, target) {
                    if seen.insert(near.id) {
                        picked_ids.push(near.id);
                    }
                }
            }
            if !picked_ids.is_empty() {
                let (apps, titles, fc) = compute_window_activity(conn, win_start, win_end)?;
                let samples_json = serde_json::to_string(&picked_ids).unwrap_or_else(|_| "[]".into());
                let apps_json = serde_json::to_string(&apps).unwrap_or_else(|_| "[]".into());
                let titles_json = serde_json::to_string(&titles).unwrap_or_else(|_| "[]".into());
                let changed = match table {
                    SegmentTable::Main => conn.execute(
                        "INSERT OR IGNORE INTO sr_segments
                           (day_key, start_ms, end_ms, status, frame_count, samples_json, apps_json, titles_json, created_at, updated_at)
                         VALUES (?1, ?2, ?3, 'pending', ?4, ?5, ?6, ?7, ?8, ?8)",
                        params![day_key, win_start, win_end, fc, samples_json, apps_json, titles_json, now],
                    )?,
                    SegmentTable::Staging(bid) => conn.execute(
                        "INSERT OR IGNORE INTO sr_segments_staging
                           (batch_id, day_key, start_ms, end_ms, status, frame_count, samples_json, apps_json, titles_json, created_at, updated_at)
                         VALUES (?1, ?2, ?3, ?4, 'pending', ?5, ?6, ?7, ?8, ?9, ?9)",
                        params![bid, day_key, win_start, win_end, fc, samples_json, apps_json, titles_json, now],
                    )?,
                };
                if changed > 0 {
                    created += 1;
                    existing.push((win_start, win_end));
                }
            }
        }

        while frames.get(cursor).is_some_and(|f| f.ts_ms < win_end) {
            cursor += 1;
        }
    }

    // 2. 补充未覆盖的前台会话切片（兼容未开启抓帧或仅记录窗口活动的用户，P1-09）：
    // 先把前台会话并集减去已有分段，再按 duration_ms 逐段切片，彻底消除长会话跨段后漏掉后半段的缺陷，且严格幂等。
    let sessions: Vec<RawSessionMeta> = {
        let mut stmt = conn.prepare(
            "SELECT s.start_ms, s.end_ms
             FROM sr_sessions s
             LEFT JOIN sr_apps a ON a.id = s.app_id
             WHERE s.start_ms < ?2 AND s.end_ms > ?1 AND s.stage <> 'away'
               AND (s.app_id IS NULL OR COALESCE(a.privacy_mode, 'ignore') = 'capture')
             ORDER BY s.start_ms ASC",
        )?;
        let rows = stmt.query_map(params![day_start, day_end], |r| {
            Ok(RawSessionMeta {
                start_ms: r.get(0)?,
                end_ms: r.get(1)?,
            })
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };

    // 合并相邻/重叠的前台活跃会话区间
    let mut merged_sessions: Vec<(i64, i64)> = Vec::new();
    for s in &sessions {
        let lo = s.start_ms.max(day_start);
        let hi = s.end_ms.min(day_end);
        if hi <= lo {
            continue;
        }
        if let Some(last) = merged_sessions.last_mut() {
            if lo <= last.1 {
                last.1 = last.1.max(hi);
                continue;
            }
        }
        merged_sessions.push((lo, hi));
    }

    // 规范化已覆盖分段并从活跃会话中扣除，得到所有未覆盖活跃子区间
    existing.sort_unstable_by_key(|&(s, e)| (s, e));
    let mut covered: Vec<(i64, i64)> = Vec::new();
    for &(s, e) in &existing {
        if e <= s {
            continue;
        }
        if let Some(last) = covered.last_mut() {
            if s <= last.1 {
                last.1 = last.1.max(e);
                continue;
            }
        }
        covered.push((s, e));
    }

    let mut uncovered: Vec<(i64, i64)> = Vec::new();
    for (s_lo, s_hi) in merged_sessions {
        let mut cur = s_lo;
        for &(c_lo, c_hi) in &covered {
            if c_hi <= cur {
                continue;
            }
            if c_lo >= s_hi {
                break;
            }
            if c_lo > cur {
                uncovered.push((cur, c_lo.min(s_hi)));
            }
            cur = cur.max(c_hi);
            if cur >= s_hi {
                break;
            }
        }
        if cur < s_hi {
            uncovered.push((cur, s_hi));
        }
    }

    let latest_sess_end = sessions.last().map(|s| s.end_ms).unwrap_or(0);
    let mut u_idx: usize = 0;
    let mut win_cursor: i64 = uncovered.first().map(|(a, _)| *a).unwrap_or(day_end);

    while u_idx < uncovered.len() {
        // 推进到第一个结束点晚于 win_cursor 的未覆盖区间
        while u_idx < uncovered.len() && uncovered[u_idx].1 <= win_cursor {
            u_idx += 1;
        }
        if u_idx >= uncovered.len() {
            break;
        }
        let win_start = win_cursor.max(uncovered[u_idx].0);
        if win_start >= day_end {
            break;
        }
        let mut win_end = (win_start + duration_ms).min(day_end);
        // 避免跨过后续已存在分段的起点
        if let Some(next_cov_start) = covered.iter().map(|(s, _)| *s).find(|&s| s > win_start) {
            win_end = win_end.min(next_cov_start);
        }
        if win_end > now {
            if now - latest_sess_end < 45_000 {
                break;
            }
            win_end = now.max(win_start + 15_000).min(day_end);
        }
        if win_end <= win_start {
            win_cursor = win_start + 1;
            continue;
        }

        let win_span = win_end - win_start;
        // 避免在两段已有分段之间生成 < 60s 的 0 帧缝隙碎片（如 18:18–18:18 · 1 分钟）
        let is_adjacent_seam = covered.iter().any(|&(c_lo, c_hi)| {
            (win_start - c_hi).abs() <= 5_000 || (c_lo - win_end).abs() <= 5_000
        });
        if is_adjacent_seam && win_span < 60_000 {
            win_cursor = win_end;
            continue;
        }

        // 计算 [win_start, win_end) 内累计未覆盖活跃时长
        let mut active_ms: i64 = 0;
        for &(ua, ub) in &uncovered[u_idx..] {
            if ua >= win_end {
                break;
            }
            let a = ua.max(win_start);
            let b = ub.min(win_end);
            if b > a {
                active_ms += b - a;
            }
        }

        let min_active_ms = if is_adjacent_seam { 60_000 } else { 15_000 };
        if active_ms >= min_active_ms {
            let (apps, titles, fc) = compute_window_activity(conn, win_start, win_end)?;
            if !apps.is_empty() || fc > 0 {
                let apps_json = serde_json::to_string(&apps).unwrap_or_else(|_| "[]".into());
                let titles_json = serde_json::to_string(&titles).unwrap_or_else(|_| "[]".into());
                let changed = match table {
                    SegmentTable::Main => conn.execute(
                        "INSERT OR IGNORE INTO sr_segments
                           (day_key, start_ms, end_ms, status, frame_count, samples_json, apps_json, titles_json, created_at, updated_at)
                         VALUES (?1, ?2, ?3, 'pending', ?4, '[]', ?5, ?6, ?7, ?7)",
                        params![day_key, win_start, win_end, fc, apps_json, titles_json, now],
                    )?,
                    SegmentTable::Staging(bid) => conn.execute(
                        "INSERT OR IGNORE INTO sr_segments_staging
                           (batch_id, day_key, start_ms, end_ms, status, frame_count, samples_json, apps_json, titles_json, created_at, updated_at)
                         VALUES (?1, ?2, ?3, ?4, 'pending', ?5, '[]', ?6, ?7, ?8, ?8)",
                        params![bid, day_key, win_start, win_end, fc, apps_json, titles_json, now],
                    )?,
                };
                if changed > 0 {
                    created += 1;
                    existing.push((win_start, win_end));
                }
            }
        }

        win_cursor = win_end;
    }

    Ok(created)
}

/// 统计任意时间窗口 `[start_ms, end_ms)` 内的真实帧数、应用占比与主要窗口标题。
pub(super) fn compute_window_activity(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
) -> AppResult<(Vec<SegmentAppShare>, Vec<SegmentTitleItem>, i64)> {
    let mut app_map: HashMap<i64, SegmentAppShare> = HashMap::new();
    let mut title_map: HashMap<(Option<i64>, String), SegmentTitleItem> = HashMap::new();
    let mut frame_count: i64 = 0;

    // 1. 统计截图帧维度的应用与标题
    {
        let mut stmt = conn.prepare(
            "SELECT f.app_id, a.exe_key, a.display_name, a.icon_rel_path, a.dominant_color,
                    COALESCE(t.subwindow_name, t.raw_title, ''), t.domain
             FROM sr_frames f
             JOIN sr_apps a ON a.id = f.app_id
             LEFT JOIN sr_title_dict t ON t.id = f.title_id
             WHERE f.ts_ms >= ?1 AND f.ts_ms < ?2
               AND a.privacy_mode = 'capture'
               AND COALESCE(f.ocr_status, 'legacy') IN ('done', 'legacy')",
        )?;
        let rows = stmt.query_map(params![start_ms, end_ms], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, Option<String>>(6)?,
            ))
        })?;
        for row in rows {
            let (app_id, exe_key, display_name, icon, color, title, domain) = row?;
            frame_count += 1;
            let entry = app_map.entry(app_id).or_insert_with(|| SegmentAppShare {
                app_id: Some(app_id),
                exe_key,
                display_name,
                icon_rel_path: icon,
                dominant_color: color,
                frames: 0,
                duration_ms: 0,
            });
            entry.frames += 1;

            let clean_t = title.trim();
            if !clean_t.is_empty() {
                let key = (Some(app_id), clean_t.to_string());
                let te = title_map.entry(key).or_insert_with(|| SegmentTitleItem {
                    app_id: Some(app_id),
                    title: clean_t.to_string(),
                    domain,
                    frames: 0,
                });
                te.frames += 1;
            }
        }
    }

    // 2. 补充前台会话维度的时长与窗口标题（没有截图帧时仍保证精确百分比与标题列表）
    {
        let mut stmt = conn.prepare(
            "SELECT s.start_ms, s.end_ms, s.app_id,
                    COALESCE(a.exe_key, ''), COALESCE(a.display_name, ''),
                    a.icon_rel_path, a.dominant_color,
                    COALESCE(t.subwindow_name, t.raw_title, s.manual_note, ''), t.domain
             FROM sr_sessions s
             LEFT JOIN sr_apps a ON a.id = s.app_id
             LEFT JOIN sr_title_dict t ON t.id = s.title_id
             WHERE s.start_ms < ?2 AND s.end_ms > ?1 AND s.stage <> 'away'
               AND (s.app_id IS NULL OR COALESCE(a.privacy_mode, 'ignore') = 'capture')",
        )?;
        let rows = stmt.query_map(params![start_ms, end_ms], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, Option<i64>>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, Option<String>>(5)?,
                r.get::<_, Option<String>>(6)?,
                r.get::<_, String>(7)?,
                r.get::<_, Option<String>>(8)?,
            ))
        })?;
        for row in rows {
            let (s_start, s_end, app_id_opt, exe_key, display_name, icon, color, title, domain) = row?;
            let overlap = (s_end.min(end_ms) - s_start.max(start_ms)).max(0);
            if overlap <= 0 {
                continue;
            }
            if let Some(app_id) = app_id_opt {
                let entry = app_map.entry(app_id).or_insert_with(|| SegmentAppShare {
                    app_id: Some(app_id),
                    exe_key,
                    display_name: if display_name.is_empty() {
                        "Unknown".into()
                    } else {
                        display_name
                    },
                    icon_rel_path: icon,
                    dominant_color: color,
                    frames: 0,
                    duration_ms: 0,
                });
                entry.duration_ms += overlap;
            }
            let clean_t = title.trim();
            if !clean_t.is_empty() {
                let key = (app_id_opt, clean_t.to_string());
                let te = title_map.entry(key).or_insert_with(|| SegmentTitleItem {
                    app_id: app_id_opt,
                    title: clean_t.to_string(),
                    domain,
                    frames: 0,
                });
                if te.frames == 0 {
                    te.frames = (overlap / 5_000).max(1);
                }
            }
        }
    }

    let mut apps: Vec<SegmentAppShare> = app_map.into_values().collect();
    apps.sort_by(|a, b| {
        b.frames
            .cmp(&a.frames)
            .then_with(|| b.duration_ms.cmp(&a.duration_ms))
    });

    let mut titles: Vec<SegmentTitleItem> = title_map.into_values().collect();
    titles.sort_by(|a, b| b.frames.cmp(&a.frames));
    titles.truncate(12);

    Ok((apps, titles, frame_count))
}

pub(super) fn load_frames_by_ids(conn: &Connection, ids: &[i64]) -> AppResult<Vec<SrFrameItem>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let placeholders = vec!["?"; ids.len()].join(",");
    let sql = format!(
        "SELECT f.id, f.ts_ms, f.session_id, f.app_id,
                a.exe_key, a.display_name, a.icon_rel_path, a.dominant_color,
                COALESCE(t.subwindow_name, t.raw_title, a.display_name), t.domain,
                f.rel_path, f.width, f.height, f.bytes, f.ocr_text, f.redactions_json, f.kpm,
                COALESCE(f.starred, 0), COALESCE(f.note, ''),
                COALESCE(f.ocr_engine, 'system'), f.ocr_confidence, COALESCE(f.ocr_degraded, 0), f.ocr_upgraded_at,
                COALESCE(f.ocr_status, 'legacy'), f.ocr_error, COALESCE(f.file_rev, 1)
         FROM sr_frames f
         JOIN sr_apps a ON a.id = f.app_id
         LEFT JOIN sr_title_dict t ON t.id = f.title_id
         WHERE f.id IN ({placeholders})
           AND a.privacy_mode = 'capture'
           AND COALESCE(f.ocr_status, 'legacy') IN ('done', 'legacy')
         ORDER BY f.ts_ms ASC"
    );
    let mut stmt = conn.prepare(&sql)?;
    let params_vec: Vec<&dyn rusqlite::ToSql> = ids.iter().map(|id| id as &dyn rusqlite::ToSql).collect();
    let rows = stmt.query_map(params_vec.as_slice(), |r| {
        Ok(SrFrameItem {
            id: r.get(0)?,
            ts_ms: r.get(1)?,
            session_id: r.get(2)?,
            app_id: r.get(3)?,
            exe_key: r.get(4)?,
            app_name: r.get(5)?,
            app_icon: r.get(6)?,
            app_color: r.get(7)?,
            subwindow_name: r.get(8)?,
            domain: r.get(9)?,
            rel_path: r.get(10)?,
            width: r.get(11)?,
            height: r.get(12)?,
            bytes: r.get(13)?,
            ocr_text: r.get(14)?,
            redactions_json: r.get(15)?,
            kpm: r.get(16)?,
            starred: r.get::<_, i64>(17).unwrap_or(0) != 0,
            note: r.get::<_, String>(18).unwrap_or_default(),
            ocr_engine: r.get::<_, String>(19).unwrap_or_else(|_| "system".into()),
            ocr_confidence: r.get::<_, Option<f64>>(20).unwrap_or(None),
            ocr_degraded: r.get::<_, i64>(21).unwrap_or(0) != 0,
            ocr_upgraded_at: r.get::<_, Option<i64>>(22).unwrap_or(None),
            ocr_status: r.get::<_, String>(23).unwrap_or_else(|_| "legacy".into()),
            ocr_error: r.get::<_, Option<String>>(24).unwrap_or(None),
            file_rev: r.get::<_, i64>(25).unwrap_or(1).max(1),
        })
    })?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

pub(super) fn load_window_frames(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
    limit: usize,
) -> AppResult<Vec<SrFrameItem>> {
    let all = repo::list_frames_in_range_capture_only(conn, start_ms, end_ms, None, 2000)?;
    if all.len() <= limit || limit == 0 {
        return Ok(all);
    }
    let step = all.len() as f64 / limit as f64;
    let mut picked = Vec::with_capacity(limit);
    for i in 0..limit {
        let idx = ((i as f64) * step).floor() as usize;
        if let Some(f) = all.get(idx.min(all.len().saturating_sub(1))) {
            picked.push(f.clone());
        }
    }
    Ok(picked)
}

pub(super) fn list_recorded_days_in(conn: &Connection) -> AppResult<Vec<String>> {
    let mut days = BTreeSet::new();
    {
        let mut stmt = conn.prepare(
            "SELECT DISTINCT day_key FROM sr_segments WHERE merged_into_id IS NULL ORDER BY day_key DESC LIMIT 90",
        )?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        for r in rows.flatten() {
            days.insert(r);
        }
    }
    {
        let mut stmt = conn.prepare(
            "SELECT DISTINCT date(ts_ms / 1000, 'unixepoch', 'localtime') FROM sr_frames ORDER BY 1 DESC LIMIT 60",
        )?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        for r in rows.flatten() {
            if !r.is_empty() {
                days.insert(r);
            }
        }
    }
    {
        let mut stmt = conn.prepare(
            "SELECT DISTINCT date(start_ms / 1000, 'unixepoch', 'localtime') FROM sr_sessions WHERE stage <> 'away' ORDER BY 1 DESC LIMIT 60",
        )?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        for r in rows.flatten() {
            if !r.is_empty() {
                days.insert(r);
            }
        }
    }
    Ok(days.into_iter().rev().collect())
}
