use std::collections::{BTreeMap, HashMap, HashSet};

use chrono::Local;
use rusqlite::Connection;

use crate::error::{AppError, AppResult};
use crate::screen_record::rules;
use crate::storage::screen_record::{self as repo, SrFrameItem, SrSessionItem};

use super::*;

/// 查询单个主题的跨日动态流（从最新到最早）：
/// - `days <= 0` 表示查「全部历史」（对齐 Screencap `ThreadDetailView`），`> 0` 表示查对应天数范围；
/// - 单次读取全范围会话计算出精确的 `total_ms` / `active_day_count` / `total_moment_count`，
///   再按活跃日游标（`before_day_key` + `day_limit`）分批水合截图、最长驻留封面、`window_crop` 与 `sr_segments` 标题摘要。
pub fn query_thread_detail(
    conn: &Connection,
    thread_key: &str,
    end_day_key: &str,
    days: i64,
    before_day_key: Option<&str>,
    day_limit: usize,
) -> AppResult<SimpleThreadDetailPayload> {
    let prefs = load_prefs(conn);
    let catalog = load_catalog_meta(conn);
    let canonical = resolve_merged_key(thread_key, &prefs.merges);
    let page_size = day_limit.clamp(1, 60);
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

    struct DayScanEntry {
        dk: String,
        day_sessions: Vec<SrSessionItem>,
        day_total_ms: i64,
        all_count: usize,
        substantial_count: usize,
    }

    let mut name = default_thread_title_from_key(&canonical, None, &prefs, &catalog);
    let mut name_from_session = false;
    let mut stage_votes: HashMap<&'static str, i64> = HashMap::new();
    let mut icon_rel_path: Option<String> = None;
    let mut total_ms = 0i64;
    let mut scanned_days: Vec<DayScanEntry> = Vec::new();

    let empty_frames: Vec<SrFrameItem> = Vec::new();
    let empty_index = FrameIndex::build(&empty_frames);
    let cursor = before_day_key.map(str::trim).filter(|s| !s.is_empty());

    for (dk, day_sessions) in by_day.into_iter().rev() {
        let mut day_has_target = false;
        for s in &day_sessions {
            if s.stage == "away" || s.source == "away" || s.duration_ms <= 0 {
                continue;
            }
            let (tk, _) = base_thread_key_and_name(s, &prefs, &catalog);
            if tk == canonical {
                day_has_target = true;
                *stage_votes.entry(stage_to_category(&s.stage)).or_insert(0) += s.duration_ms;
            }
        }
        if !day_has_target {
            continue;
        }

        let (day_moments, _) = build_day_moments(&day_sessions, &empty_index, &catalog, &prefs);
        let matching: Vec<&SimpleMoment> = day_moments
            .iter()
            .filter(|m| m.thread_key == canonical)
            .collect();
        if matching.is_empty() {
            continue;
        }

        let day_total_ms: i64 = matching.iter().map(|m| m.duration_ms).sum();
        let substantial_count = matching.iter().filter(|m| !is_ephemeral_glance(m)).count();
        total_ms += day_total_ms;
        if !name_from_session {
            name = matching[0].thread_name.clone();
            name_from_session = true;
        }
        if icon_rel_path.is_none() {
            icon_rel_path = matching.iter().find_map(|m| m.app_icon.clone());
        }

        scanned_days.push(DayScanEntry {
            dk,
            day_sessions,
            day_total_ms,
            all_count: matching.len(),
            substantial_count,
        });
    }

    // 只要该主题存在 ≥5s 正式动态，即过滤偶发的 <5s Alt-Tab / 切标签闪过噪点（总时长仍完整保留）
    let suppress_ephemeral = scanned_days.iter().any(|d| d.substantial_count > 0);
    let mut active_day_count = 0usize;
    let mut total_moment_count = 0usize;
    let mut paged_raw_days: Vec<(String, Vec<SrSessionItem>, i64)> = Vec::new();
    let mut has_more = false;

    for entry in scanned_days {
        let visible_count = if suppress_ephemeral {
            entry.substantial_count
        } else {
            entry.all_count
        };
        if visible_count == 0 {
            continue;
        }
        active_day_count += 1;
        total_moment_count += visible_count;
        if cursor.is_none_or(|cur| entry.dk.as_str() < cur) {
            if paged_raw_days.len() < page_size {
                paged_raw_days.push((entry.dk, entry.day_sessions, entry.day_total_ms));
            } else {
                has_more = true;
            }
        }
    }

    let category = prefs
        .categories
        .get(&canonical)
        .cloned()
        .unwrap_or_else(|| {
            stage_votes
                .into_iter()
                .max_by_key(|(_, ms)| *ms)
                .map(|(k, _)| k.to_string())
                .unwrap_or_else(|| "work".into())
        });

    let mut day_groups: Vec<SimpleThreadDetailDay> = Vec::with_capacity(paged_raw_days.len());
    let mut cover_frame_ids: Vec<i64> = Vec::new();

    for (dk, day_sessions, day_total_ms) in paged_raw_days {
        let frames = query_day_frames_all(conn, &dk)?;
        let frame_index = FrameIndex::build(&frames);
        let (mut hydrated, _) = build_day_moments(&day_sessions, &frame_index, &catalog, &prefs);
        apply_deduped_cover_fallback(&mut hydrated, &frames);
        if let Ok((day_start_ms, day_end_ms)) = repo::local_day_bounds(&dk) {
            let segments = load_completed_segments_in_range(conn, day_start_ms, day_end_ms);
            apply_segment_hints(&mut hydrated, &segments);
        }
        let mut day_moments: Vec<SimpleMoment> = hydrated
            .into_iter()
            .filter(|m| m.thread_key == canonical && (!suppress_ephemeral || !is_ephemeral_glance(m)))
            .collect();
        if day_moments.is_empty() {
            continue;
        }
        day_moments.sort_by(|a, b| b.start_ms.cmp(&a.start_ms));
        for m in &day_moments {
            if let Some(ref c) = m.cover {
                cover_frame_ids.push(c.id);
            }
        }
        day_groups.push(SimpleThreadDetailDay {
            day_key: dk,
            duration_ms: day_total_ms,
            moments: day_moments,
        });
    }

    if !cover_frame_ids.is_empty() {
        let meta_map = load_frame_meta_map(conn, &cover_frame_ids);
        for grp in &mut day_groups {
            for m in &mut grp.moments {
                if let Some(ref mut c) = m.cover {
                    c.window_crop = meta_map.get(&c.id).and_then(|meta| meta.crop);
                }
            }
        }
    }

    let next_before_day_key = if has_more {
        day_groups.last().map(|g| g.day_key.clone())
    } else {
        None
    };

    Ok(SimpleThreadDetailPayload {
        key: canonical.clone(),
        name,
        color_index: stable_hash_index(&canonical),
        category,
        icon_rel_path,
        total_ms,
        active_day_count,
        total_moment_count,
        days: day_groups,
        has_more,
        next_before_day_key,
    })
}

pub fn query_moment_detail(
    conn: &Connection,
    day_key: &str,
    moment_id: i64,
) -> AppResult<SimpleMomentDetailPayload> {
    let prefs = load_prefs(conn);
    let catalog = load_catalog_meta(conn);
    let (day, sessions, frames_all) =
        query_day_core(conn, day_key, &prefs, &catalog, None, false)?;
    let moment = day
        .all_moments
        .iter()
        .find(|m| m.id == moment_id || m.session_ids.contains(&moment_id))
        .cloned()
        .ok_or_else(|| AppError::msg("未找到对应的活动时刻"))?;

    let frame_index = FrameIndex::build(&frames_all);
    let matched = frame_index.match_moment(
        &moment.session_ids,
        moment.start_ms,
        moment.end_ms,
        &moment.exe_key,
    );
    let mut frames: Vec<SimpleFrameRef> = matched
        .into_iter()
        .map(|f| SimpleFrameRef::from_frame(f, Some(800)))
        .collect();
    let fids: Vec<i64> = frames.iter().map(|f| f.id).collect();
    let fmeta = load_frame_meta_map(conn, &fids);
    for f in &mut frames {
        f.window_crop = fmeta.get(&f.id).and_then(|m| m.crop);
    }

    let sids: HashSet<i64> = moment.session_ids.iter().copied().collect();
    let mut place_map: HashMap<String, SimplePlaceBreakdown> = HashMap::new();
    for s in sessions {
        if !sids.contains(&s.id) {
            continue;
        }
        let dom = effective_domain_for_session(&s);
        let key = dom.clone().unwrap_or_else(|| s.exe_key.clone());
        let label = dom.clone().unwrap_or_else(|| s.app_name.clone());
        let entry = place_map.entry(key).or_insert_with(|| SimplePlaceBreakdown {
            label,
            app_name: s.app_name.clone(),
            app_icon: s.app_icon.clone(),
            domain: dom,
            exe_path: s.app_id.and_then(|id| catalog.exe_paths.get(&id).cloned()),
            duration_ms: 0,
        });
        entry.duration_ms += s.duration_ms;
    }
    let mut places: Vec<SimplePlaceBreakdown> = place_map.into_values().collect();
    places.sort_by(|a, b| b.duration_ms.cmp(&a.duration_ms));

    let mut seen_thread_keys: HashSet<String> = HashSet::new();
    let mut available_threads: Vec<SimpleThreadOption> = Vec::new();
    for t in &day.threads {
        if seen_thread_keys.insert(t.key.clone()) {
            available_threads.push(SimpleThreadOption {
                key: t.key.clone(),
                name: t.name.clone(),
                color_index: t.color_index,
            });
        }
    }
    // 合并近 14 天活跃主题（仅轻量读会话表，零帧扫描），使在历史日或主题详情里「移动…」也能直接选到近两周全部常用主题
    if available_threads.len() < 24 {
        let today_dk = Local::now().format("%Y-%m-%d").to_string();
        let anchor_dk = if day_key > today_dk.as_str() {
            day_key
        } else {
            today_dk.as_str()
        };
        if let Ok((lo, hi)) = resolve_scope_bounds_ms(anchor_dk, 14) {
            if let Ok(recent_sessions) = repo::load_sessions_in_range(conn, lo, hi) {
                let mut extra: HashMap<String, (String, usize, i64)> = HashMap::new();
                for s in &recent_sessions {
                    if s.stage == "away" || s.source == "away" || s.duration_ms <= 0 {
                        continue;
                    }
                    let (tk, tn) = base_thread_key_and_name(s, &prefs, &catalog);
                    if seen_thread_keys.contains(&tk) {
                        continue;
                    }
                    let entry = extra
                        .entry(tk.clone())
                        .or_insert_with(|| (tn, stable_hash_index(&tk), 0));
                    entry.2 += s.duration_ms;
                }
                let mut ranked_extra: Vec<(String, String, usize, i64)> = extra
                    .into_iter()
                    .filter(|(_, (_, _, ms))| *ms >= EPHEMERAL_GLANCE_MS)
                    .map(|(k, (n, c, ms))| (k, n, c, ms))
                    .collect();
                ranked_extra.sort_by(|a, b| b.3.cmp(&a.3));
                for (k, n, c, _) in ranked_extra {
                    if available_threads.len() >= 24 {
                        break;
                    }
                    if seen_thread_keys.insert(k.clone()) {
                        available_threads.push(SimpleThreadOption {
                            key: k,
                            name: n,
                            color_index: c,
                        });
                    }
                }
            }
        }
    }

    Ok(SimpleMomentDetailPayload {
        moment,
        frames,
        places,
        available_threads,
    })
}

pub fn query_canvas(conn: &Connection, day_key: &str) -> AppResult<SimpleCanvasPayload> {
    let prefs = load_prefs(conn);
    let catalog = load_catalog_meta(conn);
    let (day, _, frames_all) =
        query_day_core(conn, day_key, &prefs, &catalog, None, false)?;
    let frame_index = FrameIndex::build(&frames_all);

    let mut clusters: Vec<SimpleCanvasCluster> = Vec::new();
    for t in &day.threads {
        let mut place_map: HashMap<String, SimpleCanvasPlace> = HashMap::new();
        for m in day.all_moments.iter().filter(|m| m.thread_key == t.key) {
            let pkey = m
                .domain
                .as_deref()
                .map(clean_host)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| {
                    if !m.title.is_empty() {
                        format!("{}::{}", m.app_name, m.title)
                    } else {
                        m.app_name.clone()
                    }
                });
            let mut m_frames: Vec<SimpleFrameRef> = frame_index
                .match_moment(&m.session_ids, m.start_ms, m.end_ms, &m.exe_key)
                .into_iter()
                .map(|f| {
                    // 画布只需前 200 字 OCR 片段支持页内查找，并携带所属 moment_id 供多访次卡片精准跳转
                    let mut r = SimpleFrameRef::from_frame(f, Some(200));
                    r.moment_id = Some(m.id);
                    r
                })
                .collect();

            let entry = place_map.entry(pkey.clone()).or_insert_with(|| SimpleCanvasPlace {
                place_key: pkey,
                label: m.title.clone(),
                sublabel: m
                    .domain
                    .as_deref()
                    .map(clean_host)
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| m.app_name.clone()),
                app_icon: m.app_icon.clone(),
                domain: m.domain.clone(),
                duration_ms: 0,
                visit_count: 0,
                moment_id: m.id,
                frames: Vec::new(),
            });
            entry.duration_ms += m.duration_ms;
            entry.visit_count += 1;
            entry.frames.append(&mut m_frames);
        }

        let mut places: Vec<SimpleCanvasPlace> = place_map
            .into_values()
            .map(|mut p| {
                p.frames.sort_by_key(|f| f.ts_ms);
                p.frames.dedup_by_key(|f| f.id);
                // 每个可横扫画布卡片最多均匀采样 24 帧，兼顾丝滑与极低内存
                if p.frames.len() > 24 {
                    let step = p.frames.len() as f64 / 24.0;
                    p.frames = (0..24)
                        .map(|i| p.frames[((i as f64) * step).floor() as usize].clone())
                        .collect();
                }
                p
            })
            .collect();
        places.sort_by(|a, b| b.duration_ms.cmp(&a.duration_ms));
        places.truncate(6);

        clusters.push(SimpleCanvasCluster {
            thread_key: t.key.clone(),
            name: t.name.clone(),
            color_index: t.color_index,
            duration_ms: t.duration_ms,
            places,
        });
    }

    // 仅对抽样后真正上屏的画布帧批量加载 window_crop（避免全天 3000 帧大批量读取 ocr_blocks_json）
    let mut sampled_ids: Vec<i64> = Vec::new();
    for c in &clusters {
        for p in &c.places {
            sampled_ids.extend(p.frames.iter().map(|f| f.id));
        }
    }
    if !sampled_ids.is_empty() {
        let meta_map = load_frame_meta_map(conn, &sampled_ids);
        for c in &mut clusters {
            for p in &mut c.places {
                for f in &mut p.frames {
                    f.window_crop = meta_map.get(&f.id).and_then(|meta| meta.crop);
                }
            }
        }
    }

    // Time Machine 历史日栈：仅扫描会话轻量汇总前 4 个活跃日，完全不读取历史帧表
    let mut recent_days = Vec::new();
    for offset in 1..=10 {
        let Some(dk) = day_key_shifted(day_key, -offset) else {
            continue;
        };
        if let Ok(ov) = repo::query_day_overview(conn, &dk) {
            let mut dur_by_thread: HashMap<String, (String, i64)> = HashMap::new();
            let mut day_active = 0i64;
            for s in &ov.sessions {
                if s.stage == "away" || s.source == "away" || s.duration_ms <= 0 {
                    continue;
                }
                day_active += s.duration_ms;
                let (tk, tn) = base_thread_key_and_name(s, &prefs, &catalog);
                let e = dur_by_thread.entry(tk).or_insert((tn, 0));
                e.1 += s.duration_ms;
            }
            if day_active > 0 {
                let mut ranked: Vec<(String, i64)> = dur_by_thread.into_values().collect();
                ranked.sort_by(|a, b| b.1.cmp(&a.1));
                recent_days.push(SimpleCanvasDayStub {
                    day_key: dk,
                    active_ms: day_active,
                    top_threads: ranked.into_iter().take(3).map(|(n, _)| n).collect(),
                });
            }
        }
        if recent_days.len() >= 4 {
            break;
        }
    }

    Ok(SimpleCanvasPayload {
        day_key: day_key.to_string(),
        active_ms: day.active_ms,
        clusters,
        recent_days,
    })
}

pub fn search(
    conn: &Connection,
    query: &str,
    day_key: Option<&str>,
    limit: i64,
) -> AppResult<SimpleSearchPayload> {
    let trimmed = query.trim();
    let pending_ocr_count: usize = conn
        .query_row(
            "SELECT COUNT(*) FROM sr_frames WHERE ocr_status = 'pending'",
            [],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(0)
        .max(0) as usize;
    if trimmed.is_empty() {
        return Ok(SimpleSearchPayload {
            query: String::new(),
            total: 0,
            hits: Vec::new(),
            pending_ocr_count,
        });
    }

    let frames = repo::search_frames_fts(conn, trimmed, None, day_key, false, limit.clamp(1, 120))?;
    let prefs = load_prefs(conn);
    let hit_ids: Vec<i64> = frames.iter().map(|f| f.id).collect();
    let meta_map = load_frame_meta_map(conn, &hit_ids);
    let lower = trimmed.to_ascii_lowercase();
    let mut hits = Vec::with_capacity(frames.len());
    for f in frames {
        let dk = ms_to_day_key(f.ts_ms);
        let meta = meta_map.get(&f.id);
        let match_rects = meta
            .map(|m| find_match_rects(&m.blocks, trimmed))
            .unwrap_or_default();
        let matched_line = meta
            .and_then(|m| {
                m.blocks
                    .iter()
                    .find(|b| b.t.to_ascii_lowercase().contains(&lower))
                    .map(|b| truncate_chars(b.t.trim(), 96))
            })
            .or_else(|| {
                f.ocr_text
                    .lines()
                    .find(|line| line.to_ascii_lowercase().contains(&lower))
                    .map(|l| truncate_chars(l.trim(), 96))
            })
            .unwrap_or_else(|| truncate_chars(f.subwindow_name.trim(), 96));
        let eff_dom = f
            .domain
            .as_deref()
            .map(clean_host)
            .filter(|d| !d.is_empty())
            .or_else(|| {
                rules::infer_browser_domain(&f.exe_key, &f.subwindow_name, &f.subwindow_name)
                    .map(|d| clean_host(&d))
                    .filter(|d| !d.is_empty())
            });
        let slash_ws = rules::extract_slash_workspace(&f.exe_key, &f.subwindow_name);
        let clean_sub = clean_window_title_text(&f.subwindow_name, &f.app_name);
        let display_sub = slash_ws
            .as_deref()
            .map(|w| strip_slash_workspace_prefix(&clean_sub, w))
            .unwrap_or(clean_sub.as_str());
        let title = if !display_sub.is_empty() {
            truncate_chars(display_sub, 48)
        } else if !f.subwindow_name.trim().is_empty() {
            truncate_chars(f.subwindow_name.trim(), 48)
        } else {
            f.app_name.clone()
        };
        let (raw_tk, default_tn) = if let Some(ref d) = eff_dom {
            (format!("site:{d}"), friendly_site_name(d))
        } else if let Some(ref ws) = slash_ws {
            (format!("repo:{}", ws.to_ascii_lowercase()), ws.clone())
        } else {
            let ek = f.exe_key.trim().to_ascii_lowercase();
            let k = if ek.is_empty() {
                format!("app:{}", f.app_name.to_ascii_lowercase())
            } else {
                format!("app:{ek}")
            };
            (k, f.app_name.clone())
        };
        let resolved_tk = resolve_merged_key(&raw_tk, &prefs.merges);
        let thread_name = prefs
            .renames
            .get(&resolved_tk)
            .cloned()
            .unwrap_or(default_tn);
        let mut frame_ref = SimpleFrameRef::from_frame(&f, Some(0));
        frame_ref.window_crop = meta.and_then(|m| m.crop);
        hits.push(SimpleSearchHit {
            moment_id: f.session_id,
            day_key: dk,
            title,
            thread_name,
            matched_line,
            match_rects,
            frame: frame_ref,
        });
    }
    let total = hits.len();
    Ok(SimpleSearchPayload {
        query: trimmed.to_string(),
        total,
        hits,
        pending_ocr_count,
    })
}

