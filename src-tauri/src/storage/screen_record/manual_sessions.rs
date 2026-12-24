//! 手动补录会话、空档检测与伴随轨写入。

use chrono::{Local, TimeZone};
use rusqlite::{params, Connection, OptionalExtension};

use crate::error::{AppError, AppResult};
use crate::storage::now_ms;

use super::*;

/// 从 `[start_ms, end_ms)` 中剔除所有已占用区间（自动活跃段与已有手动补录段，不含未说明自动离开段），
/// 支持排除指定会话 ID（用于编辑已有手动记录时避让其他记录而不自冲突，P1-07 / D4）。

pub fn subtract_occupied_overlaps(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
    exclude_session_id: Option<i64>,
) -> AppResult<Vec<(i64, i64)>> {
    if end_ms <= start_ms {
        return Ok(Vec::new());
    }
    let busy: Vec<(i64, i64)> = if let Some(excl) = exclude_session_id {
        let mut stmt = conn.prepare(
            "SELECT start_ms, end_ms FROM sr_sessions
             WHERE (source = 'manual' OR stage <> 'away')
               AND id <> ?3
               AND end_ms > ?1 AND start_ms < ?2
             ORDER BY start_ms ASC",
        )?;
        let rows = stmt
            .query_map(params![start_ms, end_ms, excl], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    } else {
        let mut stmt = conn.prepare(
            "SELECT start_ms, end_ms FROM sr_sessions
             WHERE (source = 'manual' OR stage <> 'away')
               AND end_ms > ?1 AND start_ms < ?2
             ORDER BY start_ms ASC",
        )?;
        let rows = stmt
            .query_map(params![start_ms, end_ms], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };

    let mut free = Vec::new();
    let mut cursor = start_ms;
    for (b0, b1) in busy {
        let lo = b0.max(start_ms);
        let hi = b1.min(end_ms);
        if lo > cursor {
            free.push((cursor, lo));
        }
        cursor = cursor.max(hi);
    }
    if cursor < end_ms {
        free.push((cursor, end_ms));
    }
    Ok(free)
}

/// 从 `[start_ms, end_ms)` 中剔除已有已占用时段（含自动前台活跃段与已有手动补录段），
/// 返回可用于填充的空白/离开子区间，确保同段补录两次不会覆盖或双算时长（P1-07）。
pub fn subtract_auto_overlaps(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
) -> AppResult<Vec<(i64, i64)>> {
    subtract_occupied_overlaps(conn, start_ms, end_ms, None)
}

/// 统计某区间与已有活跃/补录会话的重叠毫秒数（用于 AI 补录草稿冲突提示）。
pub fn overlap_with_auto_ms(conn: &Connection, start_ms: i64, end_ms: i64) -> AppResult<i64> {
    if end_ms <= start_ms {
        return Ok(0);
    }
    let free = subtract_auto_overlaps(conn, start_ms, end_ms)?;
    let free_ms: i64 = free.iter().map(|(a, b)| (b - a).max(0)).sum();
    Ok(((end_ms - start_ms) - free_ms).max(0))
}

pub(super) fn clean_manual_tag(tag: Option<&str>) -> Option<String> {
    tag.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(32).collect())
}

/// 写入一条手动补充时段：在 SAVEPOINT 事务内自动裁剪重叠的 `source = 'away'` 段，并按策略避让已有自动/手动记录（P1-07）。
pub fn insert_manual_session_multi(
    conn: &Connection,
    input: &ManualSessionInput,
) -> AppResult<Vec<i64>> {
    if input.end_ms <= input.start_ms {
        return Err(AppError::msg("结束时间必须晚于开始时间"));
    }
    if input.end_ms - input.start_ms > MAX_SINGLE_WRITE_SPAN_MS {
        return Err(AppError::msg("单次手动补录时长不能超过 26 小时"));
    }
    let note = input.note.trim();
    if note.is_empty() {
        return Err(AppError::msg("请填写活动说明"));
    }
    let fill_gaps_only = input
        .conflict_policy
        .as_deref()
        .map(|s| s != "keep_both")
        .unwrap_or(true);
    let sp = SavepointGuard::begin(conn, "sr_manual_insert")?;
    let segments = if fill_gaps_only {
        let free = subtract_occupied_overlaps(conn, input.start_ms, input.end_ms, None)?;
        if free.is_empty() {
            return Err(AppError::msg("该时段全部已有记录，如需强制叠加请取消「仅填空白」"));
        }
        // 过滤极小 15 秒缝隙
        let kept: Vec<(i64, i64)> = free.into_iter().filter(|(a, b)| (b - a) >= 15_000).collect();
        if kept.is_empty() {
            return Err(AppError::msg("该时段无足够空白区间可补充"));
        }
        kept
    } else {
        vec![(input.start_ms, input.end_ms)]
    };

    let stage = normalize_stage(&input.stage);
    let tag = clean_manual_tag(input.manual_tag.as_deref());
    let mut created_ids = Vec::new();

    for (seg_lo, seg_hi) in segments {
        carve_away_sessions_in_range(conn, seg_lo, seg_hi)?;
        for (day_lo, day_hi) in split_across_local_midnights(seg_lo, seg_hi) {
            conn.execute(
                "INSERT INTO sr_sessions (
                   start_ms, end_ms, app_id, title_id, stage, project_id, rule_id,
                   source, manual_note, manual_tag, keystrokes, brief_glance
                 ) VALUES (?1, ?2, NULL, NULL, ?3, ?4, NULL, 'manual', ?5, ?6, 0, 0)",
                params![
                    day_lo,
                    day_hi,
                    stage,
                    input.project_id.as_deref(),
                    note,
                    tag.as_deref()
                ],
            )?;
            created_ids.push(conn.last_insert_rowid());
        }
    }
    if created_ids.is_empty() {
        return Err(AppError::msg("写入手动补录失败"));
    }
    sp.commit()?;
    Ok(created_ids)
}

pub fn insert_manual_session(conn: &Connection, input: &ManualSessionInput) -> AppResult<i64> {
    let ids = insert_manual_session_multi(conn, input)?;
    Ok(*ids.last().unwrap())
}

/// 修改一条已有的手动补充记录（仅允许修改 `source = 'manual'`），在 SAVEPOINT 内复用冲突避让、away 裁剪与跨午夜分片规则（P1-07）。
pub fn update_manual_session(
    conn: &Connection,
    input: &UpdateManualSessionInput,
) -> AppResult<bool> {
    let sp = SavepointGuard::begin(conn, "sr_manual_update")?;
    let existing: Option<(i64, i64, String, Option<String>, Option<String>, Option<String>)> = conn
        .query_row(
            "SELECT start_ms, end_ms, stage, project_id, manual_note, manual_tag
             FROM sr_sessions WHERE id = ?1 AND source = 'manual'",
            [input.session_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        )
        .optional()?;
    let Some((old_start, old_end, old_stage, old_proj, old_note, old_tag)) = existing else {
        return Ok(false);
    };
    let next_start = input.start_ms.unwrap_or(old_start);
    let next_end = input.end_ms.unwrap_or(old_end);
    if next_end <= next_start {
        return Err(AppError::msg("结束时间必须晚于开始时间"));
    }
    if next_end - next_start > MAX_SINGLE_WRITE_SPAN_MS {
        return Err(AppError::msg("单次手动补录时长不能超过 26 小时"));
    }
    let next_stage = input
        .stage
        .as_deref()
        .map(normalize_stage)
        .unwrap_or_else(|| normalize_stage(&old_stage));
    let next_proj = match &input.project_id {
        Some(p) => p.clone(),
        None => old_proj,
    };
    let next_note = match &input.note {
        Some(n) => {
            let t = n.trim();
            if t.is_empty() {
                return Err(AppError::msg("活动说明不能为空"));
            }
            Some(t.to_string())
        }
        None => old_note,
    };
    let next_tag = match &input.manual_tag {
        Some(t) => clean_manual_tag(t.as_deref()),
        None => old_tag,
    };

    let time_changed = next_start != old_start || next_end != old_end;
    let fill_gaps_only = input
        .conflict_policy
        .as_deref()
        .map(|s| s != "keep_both")
        .unwrap_or(true);
    let segments = if fill_gaps_only && (time_changed || input.conflict_policy.is_some()) {
        let free = subtract_occupied_overlaps(conn, next_start, next_end, Some(input.session_id))?;
        if free.is_empty() {
            return Err(AppError::msg("该时段全部已有记录，如需强制叠加请取消「仅填空白」"));
        }
        let kept: Vec<(i64, i64)> = free.into_iter().filter(|(a, b)| (b - a) >= 15_000).collect();
        if kept.is_empty() {
            return Err(AppError::msg("该时段无足够空白区间可补充"));
        }
        kept
    } else {
        vec![(next_start, next_end)]
    };

    let mut slices: Vec<(i64, i64)> = Vec::new();
    for (seg_lo, seg_hi) in segments {
        carve_away_sessions_in_range(conn, seg_lo, seg_hi)?;
        slices.extend(split_across_local_midnights(seg_lo, seg_hi));
    }
    if slices.is_empty() {
        return Err(AppError::msg("修改手动补录失败：未产生有效时段"));
    }

    let (first_lo, first_hi) = slices[0];
    let changed = conn.execute(
        "UPDATE sr_sessions
         SET start_ms = ?1, end_ms = ?2, stage = ?3, project_id = ?4, manual_note = ?5, manual_tag = ?6
         WHERE id = ?7 AND source = 'manual'",
        params![
            first_lo,
            first_hi,
            next_stage,
            next_proj.as_deref(),
            next_note.as_deref(),
            next_tag.as_deref(),
            input.session_id
        ],
    )?;
    for &(day_lo, day_hi) in &slices[1..] {
        conn.execute(
            "INSERT INTO sr_sessions (
               start_ms, end_ms, app_id, title_id, stage, project_id, rule_id,
               source, manual_note, manual_tag, keystrokes, brief_glance
             ) VALUES (?1, ?2, NULL, NULL, ?3, ?4, NULL, 'manual', ?5, ?6, 0, 0)",
            params![
                day_lo,
                day_hi,
                next_stage,
                next_proj.as_deref(),
                next_note.as_deref(),
                next_tag.as_deref()
            ],
        )?;
    }
    sp.commit()?;
    Ok(changed > 0)
}

/// 删除一条或多条手动补充记录（严格限制仅删 `source = 'manual'`，绝不伤及自动记录）。
pub fn delete_manual_sessions(conn: &Connection, session_ids: &[i64]) -> AppResult<usize> {
    let mut deleted = 0usize;
    for &id in session_ids {
        deleted += conn.execute(
            "DELETE FROM sr_sessions WHERE id = ?1 AND source = 'manual'",
            [id],
        )?;
    }
    Ok(deleted)
}

/// 检测指定日期所有真实空白与未说明离开区间（供手动补录芯片与自然语言解析对齐）。
/// 规则：仅扫描 `[day_start, min(day_end, now)]`，合入无记录空窗与 `source = 'away'` 段，过滤短于 `min_gap_mins` 的缝隙。
pub fn detect_day_gaps(
    conn: &Connection,
    day_key: &str,
    min_gap_mins: u32,
) -> AppResult<Vec<DayGapItem>> {
    let (day_start, day_end) = local_day_bounds(day_key)?;
    let upper = day_end.min(now_ms());
    if upper <= day_start {
        return Ok(Vec::new());
    }
    let min_gap_ms = i64::from(min_gap_mins.clamp(1, 240)) * 60_000;

    // 所有已占用（非未说明离开）的时间段：包含 auto 活跃段 + 已手动补充的 manual 段
    let mut stmt = conn.prepare(
        "SELECT start_ms, end_ms, source FROM sr_sessions
         WHERE end_ms > ?1 AND start_ms < ?2
         ORDER BY start_ms ASC",
    )?;
    let mut occupied: Vec<(i64, i64)> = Vec::new();
    let mut away_spans: Vec<(i64, i64)> = Vec::new();
    let rows = stmt.query_map(params![day_start, upper], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, i64>(1)?,
            r.get::<_, String>(2)?,
        ))
    })?;
    for row in rows {
        let (s0, s1, src) = row?;
        let lo = s0.max(day_start);
        let hi = s1.min(upper);
        if hi <= lo {
            continue;
        }
        if src == "away" {
            away_spans.push((lo, hi));
        } else {
            occupied.push((lo, hi));
        }
    }

    // 合并重叠的已占用段
    let mut merged_occ: Vec<(i64, i64)> = Vec::new();
    for (lo, hi) in occupied {
        if let Some(last) = merged_occ.last_mut() {
            if lo <= last.1 + 30_000 {
                last.1 = last.1.max(hi);
                continue;
            }
        }
        merged_occ.push((lo, hi));
    }

    // 取补集得到全部空白/离开区间（若全天尚无任何活跃记录，从当天 00:00 到 upper 作为单段空白）
    let mut raw_gaps: Vec<(i64, i64)> = Vec::new();
    let mut cursor = day_start;
    for (lo, hi) in merged_occ {
        if lo > cursor {
            raw_gaps.push((cursor, lo));
        }
        cursor = cursor.max(hi);
    }
    if cursor < upper {
        raw_gaps.push((cursor, upper));
    }

    let mut out = Vec::new();
    for (g0, g1) in raw_gaps {
        let dur = g1 - g0;
        if dur < min_gap_ms {
            continue;
        }
        let away_ms: i64 = away_spans
            .iter()
            .map(|(a0, a1)| (a1.min(&g1) - a0.max(&g0)).max(0))
            .sum();
        let kind = if away_ms == 0 {
            "blank"
        } else if away_ms * 10 >= dur * 8 {
            "away"
        } else {
            "mixed"
        };
        out.push(DayGapItem {
            start_ms: g0,
            end_ms: g1,
            duration_ms: dur,
            kind: kind.into(),
        });
    }
    Ok(out)
}

/// 写入或合并伴随轨片段（后台音乐 / 语音通话，绝不计入前台时长）。
/// 生产伴随音轨合并查询 SQL（与阶段 3 `EXPLAIN QUERY PLAN` 回归测试共享同一语句常量，Item 4）。
pub(crate) const COMPANION_MERGE_SQL: &str =
    "SELECT id, start_ms, end_ms FROM sr_companion_spans
     WHERE kind = ?1 AND label = ?2 AND end_ms >= ?3 AND end_ms <= ?4
     ORDER BY end_ms DESC LIMIT 1";

pub fn record_companion_slice_with_min_end(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
    kind: &str,
    label: &str,
    app_id: Option<i64>,
    min_merge_end_ms: i64,
) -> AppResult<()> {
    let slices = split_across_local_midnights(start_ms, end_ms);
    if slices.is_empty() {
        return Ok(());
    }
    let kind = match kind {
        "call" => "call",
        "alongside" => "alongside",
        _ => "music",
    };
    let clean_label: String = label.trim().chars().take(128).collect();
    if clean_label.is_empty() {
        return Ok(());
    }

    for (seg_start, seg_end) in slices {
        let lower_bound = (seg_start - COMPANION_MERGE_GAP_MS).max(min_merge_end_ms);
        let existing: Option<(i64, i64, i64)> = if seg_start >= min_merge_end_ms {
            conn.query_row(
                COMPANION_MERGE_SQL,
                params![kind, clean_label, lower_bound, seg_start + 500],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?
        } else {
            None
        };

        if let Some((id, old_start, old_end)) = existing {
            if same_local_day(old_start, seg_start) {
                conn.execute(
                    "UPDATE sr_companion_spans SET end_ms = ?1 WHERE id = ?2",
                    params![old_end.max(seg_end), id],
                )?;
                continue;
            }
        }

        conn.execute(
            "INSERT INTO sr_companion_spans (start_ms, end_ms, kind, label, app_id)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![seg_start, seg_end, kind, clean_label, app_id],
        )?;
    }

    Ok(())
}

pub(super) fn same_local_day(a_ms: i64, b_ms: i64) -> bool {
    match (
        Local.timestamp_millis_opt(a_ms).earliest(),
        Local.timestamp_millis_opt(b_ms).earliest(),
    ) {
        (Some(a), Some(b)) => a.date_naive() == b.date_naive(),
        _ => false,
    }
}

