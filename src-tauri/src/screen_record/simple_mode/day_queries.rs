use std::collections::{BTreeMap, HashMap, HashSet};

use chrono::Local;
use rusqlite::{params, Connection};

use crate::error::AppResult;
use crate::storage::screen_record::{self as repo, SrFrameItem, SrSessionItem};

use super::*;

// ───────────────────────── 对外查询接口 ─────────────────────────

pub(super) fn apply_deduped_cover_fallback(all_moments: &mut [SimpleMoment], frames: &[SrFrameItem]) {
    if frames.is_empty() || !all_moments.iter().any(|m| m.cover.is_none()) {
        return;
    }
    for m in all_moments.iter_mut() {
        if m.cover.is_some() {
            continue;
        }
        let mid_ts = (m.start_ms + m.end_ms) / 2;
        let exe_lower = m.exe_key.trim().to_ascii_lowercase();
        let title_lower = m.title.trim().to_ascii_lowercase();
        let mut best_same_sub: Option<(i64, &SrFrameItem)> = None;
        let mut best_same_app: Option<(i64, &SrFrameItem)> = None;
        for f in frames {
            if !f.exe_key.eq_ignore_ascii_case(&exe_lower) {
                continue;
            }
            if !frame_matches_thread_scope(
                &m.thread_key,
                m.domain.as_deref(),
                &f.exe_key,
                f.domain.as_deref(),
                &f.subwindow_name,
            ) {
                continue;
            }
            let dist = (f.ts_ms - mid_ts).abs();
            if dist <= 120_000 && best_same_app.is_none_or(|(bd, _)| dist < bd) {
                best_same_app = Some((dist, f));
            }
            if !title_lower.is_empty() && dist <= 600_000 {
                let f_sub_clean = clean_window_title_text(&f.subwindow_name, &f.app_name)
                    .to_ascii_lowercase();
                if (f_sub_clean == title_lower
                    || f.subwindow_name.trim().to_ascii_lowercase() == title_lower)
                    && best_same_sub.is_none_or(|(bd, _)| dist < bd)
                {
                    best_same_sub = Some((dist, f));
                }
            }
        }
        if let Some((_, pick)) = best_same_sub.or(best_same_app) {
            m.cover = Some(SimpleFrameRef::from_frame(pick, Some(0)));
        }
    }
}

/// 内部共享日查询核心：跨日聚合（时光机、唤回浮层、单时刻详情）复用同份 `prefs` 与 `catalog`，
/// 跳过重复的 3 个月活跃日全扫与 AI 标题查询，并在无会话日直接跳过帧扫描。
pub(super) fn query_day_core(
    conn: &Connection,
    day_key: &str,
    prefs: &SimplePrefs,
    catalog: &CatalogMeta,
    ai_headlines: Option<&HashMap<String, String>>,
    include_calendar_and_recent: bool,
) -> AppResult<(SimpleDayPayload, Vec<SrSessionItem>, Vec<SrFrameItem>)> {
    let overview = repo::query_day_overview(conn, day_key)?;
    let frames = if overview.sessions.is_empty() && !include_calendar_and_recent {
        Vec::new()
    } else {
        query_day_frames_all(conn, day_key)?
    };
    let frame_index = FrameIndex::build(&frames);

    let (mut all_moments, away_gaps) =
        build_day_moments(&overview.sessions, &frame_index, catalog, prefs);
    let active_ms: i64 = all_moments.iter().map(|m| m.duration_ms).sum();

    // 静态画面去重或短暂停留可能导致部分同应用时刻缺少专属新帧：仅在同日同应用就近回退封面
    apply_deduped_cover_fallback(&mut all_moments, &frames);

    // 零额外 Token 融合已完成的 sr_segments（5/15/30m 动态归纳短标题与详细摘要）
    if !all_moments.is_empty() {
        let segments =
            load_completed_segments_in_range(conn, overview.day_start_ms, overview.day_end_ms);
        apply_segment_hints(&mut all_moments, &segments);
    }

    let mut recent_frames: Vec<SimpleFrameRef> = if include_calendar_and_recent {
        frames
            .iter()
            .rev()
            .take(6)
            .map(|f| SimpleFrameRef::from_frame(f, Some(0)))
            .collect()
    } else {
        Vec::new()
    };

    // 仅在单日查询时收集每时刻均匀抽样帧（用于时间轴滑块与 DayStrip 实时随位置变画面预览），跨日聚合跳过保持零额外开销
    let mut moment_frames: HashMap<i64, Vec<SimpleFrameRef>> = HashMap::new();
    if include_calendar_and_recent {
        let per_moment_cap = if all_moments.len() <= 30 {
            24usize
        } else if all_moments.len() <= 80 {
            12usize
        } else {
            6usize
        };
        for m in &all_moments {
            let matched =
                frame_index.match_moment(&m.session_ids, m.start_ms, m.end_ms, &m.exe_key);
            if matched.is_empty() {
                continue;
            }
            let sampled: Vec<SimpleFrameRef> = if matched.len() <= per_moment_cap {
                matched
                    .iter()
                    .map(|f| SimpleFrameRef::from_frame(f, Some(0)))
                    .collect()
            } else {
                let last = matched.len() - 1;
                (0..per_moment_cap)
                    .map(|i| {
                        let idx = (i * last) / (per_moment_cap - 1);
                        SimpleFrameRef::from_frame(matched[idx], Some(0))
                    })
                    .collect()
            };
            moment_frames.insert(m.id, sampled);
        }
    }

    // 为封面帧、抽样预览帧与近期预览帧批量注入前台窗口归一化裁剪框（老帧无记录保持 None 自动回退全屏）
    let mut need_meta_ids: Vec<i64> = all_moments
        .iter()
        .filter_map(|m| m.cover.as_ref().map(|c| c.id))
        .collect();
    for list in moment_frames.values() {
        need_meta_ids.extend(list.iter().map(|f| f.id));
    }
    need_meta_ids.extend(recent_frames.iter().map(|f| f.id));
    let meta_map = load_frame_meta_map(conn, &need_meta_ids);
    for m in &mut all_moments {
        if let Some(ref mut c) = m.cover {
            c.window_crop = meta_map.get(&c.id).and_then(|meta| meta.crop);
        }
    }
    for list in moment_frames.values_mut() {
        for f in list {
            f.window_crop = meta_map.get(&f.id).and_then(|meta| meta.crop);
        }
    }
    for f in &mut recent_frames {
        f.window_crop = meta_map.get(&f.id).and_then(|meta| meta.crop);
    }

    let (span_start_ms, span_end_ms) = if let Some(first) = all_moments.first() {
        let start = first.start_ms;
        let max_end = all_moments.iter().map(|m| m.end_ms).max().unwrap_or(start);
        (start, max_end.max(start + 60_000))
    } else {
        (0, 0)
    };

    // 按 Thread 分组并计算累计时长与阶段分布
    let mut thread_map: HashMap<String, SimpleDayThread> = HashMap::new();
    let mut stage_votes: HashMap<String, HashMap<&'static str, i64>> = HashMap::new();

    for s in &overview.sessions {
        if s.stage == "away" || s.source == "away" || s.duration_ms <= 0 {
            continue;
        }
        let (tkey, _) = base_thread_key_and_name(s, prefs, catalog);
        *stage_votes
            .entry(tkey)
            .or_default()
            .entry(stage_to_category(&s.stage))
            .or_insert(0) += s.duration_ms;
    }

    for m in &all_moments {
        let entry = thread_map
            .entry(m.thread_key.clone())
            .or_insert_with(|| SimpleDayThread {
                key: m.thread_key.clone(),
                name: m.thread_name.clone(),
                color_index: m.color_index,
                category: "work".into(),
                icon_rel_path: m.app_icon.clone(),
                domain: m.domain.clone(),
                duration_ms: 0,
                segments: Vec::new(),
                moments: Vec::new(),
            });
        entry.duration_ms += m.duration_ms;
        if entry.icon_rel_path.is_none() && m.app_icon.is_some() {
            entry.icon_rel_path = m.app_icon.clone();
        }
        entry.moments.push(m.clone());
    }

    let mut threads: Vec<SimpleDayThread> = thread_map
        .into_values()
        .map(|mut t| {
            t.category = prefs
                .categories
                .get(&t.key)
                .cloned()
                .unwrap_or_else(|| {
                    stage_votes
                        .get(&t.key)
                        .and_then(|v| v.iter().max_by_key(|(_, ms)| *ms).map(|(k, _)| (*k).into()))
                        .unwrap_or_else(|| "work".into())
                });
            // 每个 Thread 区块在今日页优先展示最多 3 张有实拍封面的代表截图，绝不用无图空白卡片凑数；
            // 仅当整条主题全天无截屏（例如本软件自身或仅计时应用）时保留最多 3 条供前端以紧凑胶囊行展示
            t.moments.sort_by_key(|m| std::cmp::Reverse(m.duration_ms));
            let mut key_moments: Vec<SimpleMoment> = t
                .moments
                .iter()
                .filter(|m| m.cover.is_some())
                .take(3)
                .cloned()
                .collect();
            if key_moments.is_empty() {
                key_moments = t.moments.iter().take(3).cloned().collect();
            }
            key_moments.sort_by_key(|m| m.start_ms);
            t.moments = key_moments;
            t
        })
        .collect();

    threads.sort_by(|a, b| b.duration_ms.cmp(&a.duration_ms));
    // 过滤全天累计 <5s 且无手动记录的偶发 Alt-Tab 幽灵主题（仅当当天已有 ≥5s 正式主题时生效；active_ms 与 all_moments 完整保留）
    if threads.iter().any(|t| t.duration_ms >= EPHEMERAL_GLANCE_MS) {
        threads.retain(|t| {
            t.duration_ms >= EPHEMERAL_GLANCE_MS
                || t.moments.iter().any(|m| m.has_manual_note)
        });
    }

    // 基于真实不重叠会话构建 DayStrip 与各主题火花线（即便两个主题跨短途切屏交替推进，也绝不互相遮盖），
    // 每段彩条仍指向它所属的 5～25 分钟父级 Moment，悬停/点击无缝打开对应动态与精确时刻画面。
    let shown_keys: HashSet<String> = threads.iter().take(8).map(|t| t.key.clone()).collect();
    let mut session_to_moment: HashMap<i64, usize> = HashMap::new();
    for (m_idx, m) in all_moments.iter().enumerate() {
        for &sid in &m.session_ids {
            session_to_moment.insert(sid, m_idx);
        }
    }
    let mut ordered_sessions: Vec<&SrSessionItem> = overview
        .sessions
        .iter()
        .filter(|s| s.stage != "away" && s.source != "away" && s.duration_ms > 0)
        .collect();
    ordered_sessions.sort_by_key(|s| s.start_ms);

    let mut strip: Vec<SimpleStripSegment> = Vec::new();
    let mut thread_segments: HashMap<String, Vec<[i64; 2]>> = HashMap::new();
    for s in ordered_sessions {
        let Some(&m_idx) = session_to_moment.get(&s.id) else {
            continue;
        };
        let parent = &all_moments[m_idx];
        let is_top = shown_keys.contains(&parent.thread_key);
        if let Some(last) = strip.last_mut() {
            if last.thread_key == parent.thread_key
                && last.moment_id == parent.id
                && s.start_ms - last.end_ms <= 90_000
                && s.start_ms >= last.start_ms
            {
                last.end_ms = last.end_ms.max(s.end_ms);
                if let Some(segs) = thread_segments.get_mut(&parent.thread_key) {
                    if let Some(last_seg) = segs.last_mut() {
                        last_seg[1] = last_seg[1].max(s.end_ms);
                    }
                }
                continue;
            }
        }
        strip.push(SimpleStripSegment {
            moment_id: parent.id,
            thread_key: parent.thread_key.clone(),
            color_index: parent.color_index,
            start_ms: s.start_ms,
            end_ms: s.end_ms,
            is_top_thread: is_top,
        });
        thread_segments
            .entry(parent.thread_key.clone())
            .or_default()
            .push([s.start_ms, s.end_ms]);
    }
    for t in &mut threads {
        if let Some(segs) = thread_segments.remove(&t.key) {
            t.segments = segs;
        }
    }

    let headline = if include_calendar_and_recent {
        let today_key = Local::now().format("%Y-%m-%d").to_string();
        ai_headlines
            .and_then(|m| m.get(day_key))
            .filter(|h| !h.trim().is_empty())
            .cloned()
            .unwrap_or_else(|| build_headline(&threads, day_key == today_key, !frames.is_empty()))
    } else {
        String::new()
    };

    let active_days_in_month = if include_calendar_and_recent {
        query_active_days_in_month(conn, day_key)
    } else {
        Vec::new()
    };

    Ok((
        SimpleDayPayload {
            day_key: day_key.to_string(),
            headline,
            active_ms,
            span_start_ms,
            span_end_ms,
            threads,
            strip,
            away_gaps,
            all_moments,
            moment_frames,
            recent_frames,
            active_days_in_month,
        },
        overview.sessions,
        frames,
    ))
}

pub fn query_day(conn: &Connection, day_key: &str) -> AppResult<SimpleDayPayload> {
    let prefs = load_prefs(conn);
    let catalog = load_catalog_meta(conn);
    let ai_headlines = load_ai_headlines(conn);
    let (payload, _, _) =
        query_day_core(conn, day_key, &prefs, &catalog, Some(&ai_headlines), true)?;
    Ok(payload)
}

pub(super) fn resolve_scope_bounds_ms(end_day_key: &str, days: i64) -> AppResult<(i64, i64)> {
    if days <= 0 {
        // 全历史模式：覆盖所有历史直至最新记录（即使顶栏日期曾翻到某一天也不漏掉最新动态）
        return Ok((0, i64::MAX));
    }
    let span = days.clamp(1, 3650);
    let (_, end_bound) = repo::local_day_bounds(end_day_key)?;
    let start_dk = day_key_shifted(end_day_key, -(span - 1))
        .unwrap_or_else(|| end_day_key.to_string());
    let (start_bound, _) = repo::local_day_bounds(&start_dk)?;
    Ok((start_bound, end_bound))
}

struct LiteCoverCandidate {
    frame: SimpleFrameRef,
    session_id: Option<i64>,
    exe_key: String,
}

fn load_lite_cover_candidates(
    conn: &Connection,
    lo_ts: i64,
    hi_ts: i64,
    limit: i64,
) -> Vec<LiteCoverCandidate> {
    let Ok(mut stmt) = conn.prepare(
        "SELECT f.id, f.ts_ms, f.session_id, f.rel_path, COALESCE(f.file_rev, 1),
                f.width, f.height, a.exe_key, a.display_name, a.icon_rel_path,
                t.domain, COALESCE(t.subwindow_name, ''), f.ocr_blocks_json
         FROM sr_frames f
         JOIN sr_apps a ON a.id = f.app_id
         LEFT JOIN sr_title_dict t ON t.id = f.title_id
         WHERE f.ts_ms >= ?1 AND f.ts_ms <= ?2
         ORDER BY f.ts_ms ASC, f.id ASC
         LIMIT ?3",
    ) else {
        return Vec::new();
    };
    let Ok(rows) = stmt.query_map(params![lo_ts, hi_ts, limit], |r| {
        let raw_meta: Option<String> = r.get(12)?;
        let window_crop = raw_meta.as_deref().and_then(|m| parse_frame_meta(m).crop);
        Ok(LiteCoverCandidate {
            session_id: r.get(2)?,
            exe_key: r.get(7)?,
            frame: SimpleFrameRef {
                id: r.get(0)?,
                ts_ms: r.get(1)?,
                rel_path: r.get(3)?,
                file_rev: r.get(4)?,
                width: r.get(5)?,
                height: r.get(6)?,
                app_name: r.get(8)?,
                app_icon: r.get(9)?,
                domain: r.get(10)?,
                subwindow_name: r.get(11)?,
                ocr_text: String::new(),
                window_crop,
                moment_id: None,
            },
        })
    }) else {
        return Vec::new();
    };
    rows.flatten().collect()
}

pub(super) fn pick_cover_for_window(
    conn: &Connection,
    session_ids: &[i64],
    session_ends: &[(i64, i64)],
    start_ms: i64,
    end_ms: i64,
    exe_key: &str,
    thread_key: &str,
    domain: Option<&str>,
) -> Option<SimpleFrameRef> {
    let raw = load_lite_cover_candidates(
        conn,
        start_ms.saturating_sub(5_000),
        end_ms.saturating_add(5_000),
        300,
    );
    let matched: Vec<&LiteCoverCandidate> = raw
        .iter()
        .filter(|c| {
            c.session_id.is_some_and(|sid| session_ids.contains(&sid))
                || (c.session_id.is_none()
                    && (exe_key.is_empty() || c.exe_key.eq_ignore_ascii_case(exe_key)))
        })
        .collect();

    if !matched.is_empty() {
        if matched.len() == 1 {
            return Some(matched[0].frame.clone());
        }
        let n = matched.len();
        let mut dwells: Vec<i64> = Vec::with_capacity(n);
        let find_session_end = |sid: i64| -> Option<i64> {
            session_ends
                .iter()
                .find(|(id, _)| *id == sid)
                .map(|(_, end)| *end)
        };
        for i in 0..n {
            let raw_dwell = if i + 1 < n {
                if matched[i + 1].session_id != matched[i].session_id {
                    let sess_end = matched[i]
                        .session_id
                        .and_then(find_session_end)
                        .unwrap_or_else(|| matched[i].frame.ts_ms + 15_000);
                    sess_end
                        .min(matched[i + 1].frame.ts_ms)
                        .saturating_sub(matched[i].frame.ts_ms)
                } else {
                    matched[i + 1].frame.ts_ms - matched[i].frame.ts_ms
                }
            } else {
                let tail_end = matched[i]
                    .session_id
                    .and_then(find_session_end)
                    .unwrap_or(end_ms);
                (tail_end.max(matched[i].frame.ts_ms + 3_000) - matched[i].frame.ts_ms).min(45_000)
            };
            dwells.push(raw_dwell.clamp(1_000, 180_000));
        }
        let mut place_dwell: HashMap<String, i64> = HashMap::new();
        let place_keys: Vec<String> = matched
            .iter()
            .map(|c| {
                c.frame
                    .domain
                    .as_deref()
                    .map(clean_host)
                    .filter(|d| !d.is_empty())
                    .unwrap_or_else(|| c.exe_key.trim().to_ascii_lowercase())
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
            let f = &matched[i].frame;
            let mut score = dwells[i] as f64;
            let clean_sub = clean_window_title_text(&f.subwindow_name, &f.app_name);
            if is_transient_window_title(&clean_sub) {
                score *= 0.42;
            } else if !clean_sub.is_empty() {
                score *= 1.12;
            }
            if f.window_crop.is_some() {
                score *= 1.06;
            }
            let dist_ratio = (i as f64 - mid).abs() / (n as f64).max(1.0);
            score *= 1.0 - 0.14 * dist_ratio;
            if score > best_score {
                best_score = score;
                best_idx = i;
            }
        }
        return Some(matched[best_idx].frame.clone());
    }

    if !exe_key.is_empty() {
        let mid_ts = (start_ms + end_ms) / 2;
        let nearby = load_lite_cover_candidates(
            conn,
            start_ms.saturating_sub(120_000),
            end_ms.saturating_add(120_000),
            80,
        );
        return nearby
            .into_iter()
            .filter(|c| {
                c.exe_key.eq_ignore_ascii_case(exe_key)
                    && frame_matches_thread_scope(
                        thread_key,
                        domain,
                        &c.exe_key,
                        c.frame.domain.as_deref(),
                        &c.frame.subwindow_name,
                    )
            })
            .min_by_key(|c| (c.frame.ts_ms - mid_ts).abs())
            .map(|c| c.frame);
    }
    None
}

pub fn query_threads_week(
    conn: &Connection,
    end_day_key: &str,
    days: i64,
) -> AppResult<SimpleThreadsPayload> {
    let prefs = load_prefs(conn);
    let catalog = load_catalog_meta(conn);
    let normalized_days = if days <= 0 { 0 } else { days.clamp(1, 3650) };
    let (range_start_ms, range_end_ms) = resolve_scope_bounds_ms(end_day_key, normalized_days)?;
    let sessions = repo::load_sessions_in_range(conn, range_start_ms, range_end_ms)?;

    let mut by_day: BTreeMap<String, Vec<SrSessionItem>> = BTreeMap::new();
    for s in sessions {
        by_day
            .entry(ms_to_day_key(s.start_ms))
            .or_default()
            .push(s);
    }

    struct CandidateWindow {
        session_ids: Vec<i64>,
        session_ends: Vec<(i64, i64)>,
        start_ms: i64,
        end_ms: i64,
        duration_ms: i64,
        exe_key: String,
    }
    struct ThreadAgg {
        tile: SimpleThreadTile,
        stage_votes: HashMap<&'static str, i64>,
        top_moments: Vec<CandidateWindow>,
    }

    let empty_frames: Vec<SrFrameItem> = Vec::new();
    let empty_index = FrameIndex::build(&empty_frames);
    let mut agg: HashMap<String, ThreadAgg> = HashMap::new();

    for (dk, day_sessions) in by_day {
        let mut day_stage_votes: HashMap<String, HashMap<&'static str, i64>> = HashMap::new();
        for s in &day_sessions {
            if s.stage == "away" || s.source == "away" || s.duration_ms <= 0 {
                continue;
            }
            let (tk, _) = base_thread_key_and_name(s, &prefs, &catalog);
            *day_stage_votes
                .entry(tk)
                .or_default()
                .entry(stage_to_category(&s.stage))
                .or_insert(0) += s.duration_ms;
        }

        let (day_moments, _) = build_day_moments(&day_sessions, &empty_index, &catalog, &prefs);
        if day_moments.is_empty() {
            continue;
        }
        let day_start = day_moments.first().map(|m| m.start_ms).unwrap_or(0);
        let day_end = day_moments
            .iter()
            .map(|m| m.end_ms)
            .max()
            .unwrap_or(day_start)
            .max(day_start + 60_000);
        let day_span = [day_start, day_end];

        let mut per_thread: HashMap<String, Vec<SimpleMoment>> = HashMap::new();
        for m in day_moments {
            per_thread.entry(m.thread_key.clone()).or_default().push(m);
        }

        let day_session_ends: HashMap<i64, i64> =
            day_sessions.iter().map(|s| (s.id, s.end_ms)).collect();
        for (tkey, t_moments) in per_thread {
            let first = &t_moments[0];
            let day_dur: i64 = t_moments.iter().map(|m| m.duration_ms).sum();
            let day_segs: Vec<[i64; 2]> = t_moments.iter().map(|m| [m.start_ms, m.end_ms]).collect();
            let entry = agg.entry(tkey.clone()).or_insert_with(|| ThreadAgg {
                tile: SimpleThreadTile {
                    key: tkey.clone(),
                    name: first.thread_name.clone(),
                    color_index: first.color_index,
                    category: "work".into(),
                    icon_rel_path: first.app_icon.clone(),
                    domain: first.domain.clone(),
                    week_ms: 0,
                    active_days: 0,
                    latest_day_key: dk.clone(),
                    lane_span: day_span,
                    lane_segments: day_segs.clone(),
                    cover: None,
                },
                stage_votes: HashMap::new(),
                top_moments: Vec::new(),
            });

            entry.tile.week_ms += day_dur;
            entry.tile.active_days += 1;
            if let Some(votes) = day_stage_votes.get(&tkey) {
                for (&cat, &ms) in votes {
                    *entry.stage_votes.entry(cat).or_insert(0) += ms;
                }
            }
            if dk >= entry.tile.latest_day_key {
                entry.tile.name = first.thread_name.clone();
                entry.tile.latest_day_key = dk.clone();
                entry.tile.lane_span = day_span;
                entry.tile.lane_segments = day_segs;
            }
            if entry.tile.icon_rel_path.is_none() {
                entry.tile.icon_rel_path = t_moments.iter().find_map(|m| m.app_icon.clone());
            }
            if entry.tile.domain.is_none() {
                entry.tile.domain = t_moments.iter().find_map(|m| m.domain.clone());
            }
            for m in t_moments {
                let sess_ends: Vec<(i64, i64)> = m
                    .session_ids
                    .iter()
                    .filter_map(|sid| day_session_ends.get(sid).map(|&end| (*sid, end)))
                    .collect();
                entry.top_moments.push(CandidateWindow {
                    session_ids: m.session_ids,
                    session_ends: sess_ends,
                    start_ms: m.start_ms,
                    end_ms: m.end_ms,
                    duration_ms: m.duration_ms,
                    exe_key: m.exe_key,
                });
            }
            entry
                .top_moments
                .sort_by(|a, b| b.duration_ms.cmp(&a.duration_ms));
            entry.top_moments.truncate(3);
        }
    }

    let mut ranked: Vec<ThreadAgg> = agg
        .into_values()
        .map(|mut item| {
            item.tile.category = prefs
                .categories
                .get(&item.tile.key)
                .cloned()
                .unwrap_or_else(|| {
                    item.stage_votes
                        .iter()
                        .max_by_key(|(_, ms)| *ms)
                        .map(|(k, _)| (*k).into())
                        .unwrap_or_else(|| "work".into())
                });
            item
        })
        .collect();
    ranked.sort_by(|a, b| b.tile.week_ms.cmp(&a.tile.week_ms));
    // 过滤整个统计窗口累计 <5s 的偶发切窗幽灵主题，避免主题总览底部出现成排 0m 空卡，同时省去无效封面点查
    if ranked.iter().any(|item| item.tile.week_ms >= EPHEMERAL_GLANCE_MS) {
        ranked.retain(|item| item.tile.week_ms >= EPHEMERAL_GLANCE_MS);
    }

    // 从每个主题投入最长的代表性活动窗口中挑选最长驻留封面帧（利用 idx_sr_frames_ts 毫秒级点查，不读 ocr_text）
    let mut tiles: Vec<SimpleThreadTile> = Vec::with_capacity(ranked.len());
    for mut item in ranked {
        for cand in &item.top_moments {
            if let Some(cover) = pick_cover_for_window(
                conn,
                &cand.session_ids,
                &cand.session_ends,
                cand.start_ms,
                cand.end_ms,
                &cand.exe_key,
                &item.tile.key,
                item.tile.domain.as_deref(),
            ) {
                item.tile.cover = Some(cover);
                break;
            }
        }
        tiles.push(item.tile);
    }

    Ok(SimpleThreadsPayload {
        end_day_key: end_day_key.to_string(),
        days: normalized_days,
        tiles,
    })
}

