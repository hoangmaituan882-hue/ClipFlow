//! 视觉回溯帧入库、OCR 更新、批处理队列与单日分页。

use std::collections::HashMap;

use chrono::{Local, TimeZone, Timelike};
use rusqlite::{params, Connection, OptionalExtension};

use crate::error::{AppError, AppResult};
use crate::storage::fts_upsert;

use super::*;


#[cfg(test)]
pub fn insert_frame(conn: &Connection, p: &InsertFrameParams<'_>) -> AppResult<i64> {
    insert_frame_with_ocr(conn, p, "system", None, false)
}

#[cfg(test)]
pub fn insert_frame_with_ocr(
    conn: &Connection,
    p: &InsertFrameParams<'_>,
    ocr_engine: &str,
    ocr_confidence: Option<f64>,
    ocr_degraded: bool,
) -> AppResult<i64> {
    insert_frame_with_ocr_status(conn, p, ocr_engine, ocr_confidence, ocr_degraded, "done")
}

/// 写入一帧截屏并显式指定 `ocr_status`（`"pending"` | `"done"` | `"failed"` | `"legacy"`）。
pub fn insert_frame_with_ocr_status(
    conn: &Connection,
    p: &InsertFrameParams<'_>,
    ocr_engine: &str,
    ocr_confidence: Option<f64>,
    ocr_degraded: bool,
    ocr_status: &str,
) -> AppResult<i64> {
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO sr_frames (
           ts_ms, session_id, app_id, title_id, rel_path, width, height, bytes,
           dhash_hex, ocr_text, ocr_blocks_json, redactions_json, kpm,
           ocr_engine, ocr_confidence, ocr_degraded, ocr_status, file_rev
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, 1)",
        params![
            p.ts_ms,
            p.session_id,
            p.app_id,
            p.title_id,
            p.rel_path,
            p.width,
            p.height,
            p.bytes,
            p.dhash_hex,
            p.ocr_text,
            p.ocr_blocks_json,
            p.redactions_json,
            p.kpm,
            ocr_engine,
            ocr_confidence,
            if ocr_degraded { 1i64 } else { 0i64 },
            ocr_status
        ],
    )?;
    let id = tx.last_insert_rowid();
    let index_text = format!("{} {}", p.fts_extra, p.ocr_text);
    fts_upsert(&tx, "sr_frames_fts", id, &index_text)?;
    tx.commit()?;
    Ok(id)
}

/// 异步/手动重新识别单帧后回写 OCR 文本、引擎标识、可信度与 FTS5 全文索引（单事务提交，杜绝帧与索引分裂）。
pub fn update_frame_ocr(
    conn: &Connection,
    frame_id: i64,
    ocr_text: &str,
    ocr_engine: &str,
    ocr_confidence: Option<f64>,
    ocr_degraded: bool,
    upgraded_at: Option<i64>,
) -> AppResult<Option<SrFrameItem>> {
    let tx = conn.unchecked_transaction()?;
    let changed = tx.execute(
        "UPDATE sr_frames
         SET ocr_text = ?1,
             ocr_engine = ?2,
             ocr_confidence = ?3,
             ocr_degraded = ?4,
             ocr_upgraded_at = COALESCE(?5, ocr_upgraded_at),
             ocr_status = 'done',
             ocr_error = NULL
         WHERE id = ?6",
        params![
            ocr_text,
            ocr_engine,
            ocr_confidence,
            if ocr_degraded { 1i64 } else { 0i64 },
            upgraded_at,
            frame_id
        ],
    )?;
    if changed == 0 {
        return Ok(None);
    }
    let frame = get_frame_by_id(&tx, frame_id)?;
    if let Some(ref f) = frame {
        let index_text = format!(
            "{} {} {}\n{}\n{}",
            f.app_name,
            f.subwindow_name,
            f.domain.as_deref().unwrap_or(""),
            f.ocr_text,
            f.note,
        );
        fts_upsert(&tx, "sr_frames_fts", frame_id, &index_text)?;
    }
    tx.commit()?;
    Ok(frame)
}

/// 迁移重建 `sr_frames_fts` 后补回存量帧的全文索引（包含 OCR 文字、备注、应用与窗口标题）。
pub fn rebuild_frames_fts(conn: &Connection) -> AppResult<()> {
    let mut stmt = conn.prepare(
        "SELECT f.id, f.ocr_text, COALESCE(f.note, ''), a.display_name,
                COALESCE(t.subwindow_name, ''), COALESCE(t.domain, '')
         FROM sr_frames f
         JOIN sr_apps a ON a.id = f.app_id
         LEFT JOIN sr_title_dict t ON t.id = f.title_id",
    )?;
    let rows: Vec<(i64, String)> = stmt
        .query_map([], |r| {
            let id: i64 = r.get(0)?;
            let ocr: String = r.get(1)?;
            let note: String = r.get(2)?;
            let app: String = r.get(3)?;
            let sub: String = r.get(4)?;
            let dom: String = r.get(5)?;
            Ok((id, format!("{app} {sub} {dom}\n{ocr}\n{note}")))
        })?
        .filter_map(Result::ok)
        .collect();
    for (id, text) in rows {
        fts_upsert(conn, "sr_frames_fts", id, &text)?;
    }
    Ok(())
}

/// 更新单帧个人备注并同步到 FTS5 全文索引（单事务提交，支持在 ⌘K 搜索与时间线「有备注」筛选）。
pub fn update_frame_note(conn: &Connection, frame_id: i64, note: &str) -> AppResult<bool> {
    let tx = conn.unchecked_transaction()?;
    let trimmed = note.trim();
    let changed = tx.execute(
        "UPDATE sr_frames SET note = ?1 WHERE id = ?2",
        params![trimmed, frame_id],
    )?;
    if changed == 0 {
        return Ok(false);
    }
    if let Some(frame) = get_frame_by_id(&tx, frame_id)? {
        let index_text = format!(
            "{} {} {}\n{}\n{}",
            frame.app_name,
            frame.subwindow_name,
            frame.domain.as_deref().unwrap_or(""),
            frame.ocr_text,
            frame.note,
        );
        fts_upsert(&tx, "sr_frames_fts", frame_id, &index_text)?;
    }
    tx.commit()?;
    Ok(true)
}

/// 全屏视觉时间线分页查询（P2-07）：支持任意 `offset` 翻页（如 3001 帧首尾完全可达），使用 `(ts_ms, id)` 确定性排序。
pub fn query_day_frames_page(
    conn: &Connection,
    day_key: &str,
    app_id: Option<i64>,
    filter: &str,
    newest_first: bool,
    limit: i64,
    offset: i64,
) -> AppResult<DayFramesSnapshot> {
    let (day_start, day_end) = local_day_bounds(day_key)?;
    let lim = limit.clamp(1, 3000);
    let off = offset.max(0);
    let order = if newest_first { "DESC" } else { "ASC" };

    // 1. 拉取当日全部帧的轻量元数据（用于准确统计 24h 应用色堆叠柱、应用下拉与三态计数）
    let mut meta_stmt = conn.prepare(
        "SELECT f.ts_ms, f.app_id, a.exe_key, a.display_name, a.icon_rel_path, a.dominant_color,
                f.bytes, COALESCE(f.starred, 0), COALESCE(f.note, '')
         FROM sr_frames f
         JOIN sr_apps a ON a.id = f.app_id
         WHERE f.ts_ms >= ?1 AND f.ts_ms < ?2
         ORDER BY f.ts_ms ASC",
    )?;
    let meta_rows = meta_stmt.query_map(params![day_start, day_end], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, i64>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, Option<String>>(4)?,
            r.get::<_, Option<String>>(5)?,
            r.get::<_, i64>(6)?,
            r.get::<_, i64>(7)? != 0,
            r.get::<_, String>(8)?,
        ))
    })?;

    let mut app_map: HashMap<i64, DayFrameAppSummary> = HashMap::new();
    let mut hour_counts: Vec<HashMap<i64, (String, Option<String>, i64)>> =
        (0..24).map(|_| HashMap::new()).collect();
    let mut total_count = 0i64;
    let mut starred_count = 0i64;
    let mut noted_count = 0i64;
    let mut total_bytes = 0i64;
    let mut first_ts_ms: Option<i64> = None;
    let mut last_ts_ms: Option<i64> = None;

    for r in meta_rows {
        let (ts, aid, exe_key, name, icon, color, bytes, starred, note) = r?;
        let entry = app_map.entry(aid).or_insert_with(|| DayFrameAppSummary {
            app_id: aid,
            exe_key,
            display_name: name.clone(),
            icon_rel_path: icon,
            dominant_color: color.clone(),
            frame_count: 0,
        });
        entry.frame_count += 1;

        let matches_app = app_id.map(|target| target == aid).unwrap_or(true);
        if matches_app {
            total_count += 1;
            if starred {
                starred_count += 1;
            }
            if !note.trim().is_empty() {
                noted_count += 1;
            }
            total_bytes += bytes;
            if first_ts_ms.is_none() {
                first_ts_ms = Some(ts);
            }
            last_ts_ms = Some(ts);

            if let Some(dt) = Local.timestamp_millis_opt(ts).earliest() {
                let h = dt.hour().min(23) as usize;
                let seg = hour_counts[h]
                    .entry(aid)
                    .or_insert_with(|| (name, color, 0));
                seg.2 += 1;
            }
        }
    }

    let mut apps: Vec<DayFrameAppSummary> = app_map.into_values().collect();
    apps.sort_by(|a, b| b.frame_count.cmp(&a.frame_count).then(a.display_name.cmp(&b.display_name)));

    let hours: Vec<DayFrameHourBucket> = hour_counts
        .into_iter()
        .enumerate()
        .map(|(h, map)| {
            let mut segs: Vec<DayFrameHourSeg> = map
                .into_iter()
                .map(|(aid, (name, color, count))| DayFrameHourSeg {
                    app_id: aid,
                    app_name: name,
                    color,
                    count,
                })
                .collect();
            segs.sort_by(|a, b| b.count.cmp(&a.count));
            let count = segs.iter().map(|s| s.count).sum();
            DayFrameHourBucket {
                hour: h as u32,
                count,
                segments: segs,
            }
        })
        .collect();

    // 2. 按筛选条件查询实际帧记录（使用 ts_ms + id 双键稳定排序，支持任意 offset 翻页，P2-07）
    let filter_norm = filter.trim().to_ascii_lowercase();
    let (filter_clause, matched_count) = match filter_norm.as_str() {
        "starred" => ("AND COALESCE(f.starred, 0) <> 0", starred_count),
        "noted" => ("AND TRIM(COALESCE(f.note, '')) <> ''", noted_count),
        _ => ("", total_count),
    };
    let sql = format!(
        "SELECT f.id, f.ts_ms, f.session_id, f.app_id,
                a.exe_key, a.display_name, a.icon_rel_path, a.dominant_color,
                COALESCE(t.subwindow_name, ''), t.domain,
                f.rel_path, f.width, f.height, f.bytes, f.ocr_text, f.redactions_json, f.kpm,
                COALESCE(f.starred, 0), COALESCE(f.note, ''),
                COALESCE(f.ocr_engine, 'system'), f.ocr_confidence, COALESCE(f.ocr_degraded, 0), f.ocr_upgraded_at,
                COALESCE(f.ocr_status, 'legacy'), f.ocr_error, COALESCE(f.file_rev, 1)
         FROM sr_frames f
         JOIN sr_apps a ON a.id = f.app_id
         LEFT JOIN sr_title_dict t ON t.id = f.title_id
         WHERE f.ts_ms >= ?1 AND f.ts_ms < ?2
           AND (?3 IS NULL OR f.app_id = ?3)
           {filter_clause}
         ORDER BY f.ts_ms {order}, f.id {order}
         LIMIT ?4 OFFSET ?5"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![day_start, day_end, app_id, lim, off], row_to_frame)?;
    let mut frames = Vec::new();
    for r in rows {
        frames.push(r?);
    }
    let has_more = off.saturating_add(frames.len() as i64) < matched_count;

    Ok(DayFramesSnapshot {
        day_key: day_key.to_string(),
        total_count,
        starred_count,
        noted_count,
        total_bytes,
        first_ts_ms,
        last_ts_ms,
        apps,
        hours,
        frames,
        matched_count,
        has_more,
    })
}

pub(super) fn row_to_frame(r: &rusqlite::Row<'_>) -> rusqlite::Result<SrFrameItem> {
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
}

pub fn get_frame_by_id(conn: &Connection, frame_id: i64) -> AppResult<Option<SrFrameItem>> {
    Ok(conn
        .query_row(
            "SELECT f.id, f.ts_ms, f.session_id, f.app_id,
                    a.exe_key, a.display_name, a.icon_rel_path, a.dominant_color,
                    COALESCE(t.subwindow_name, ''), t.domain,
                    f.rel_path, f.width, f.height, f.bytes, f.ocr_text, f.redactions_json, f.kpm,
                    COALESCE(f.starred, 0), COALESCE(f.note, ''),
                    COALESCE(f.ocr_engine, 'system'), f.ocr_confidence, COALESCE(f.ocr_degraded, 0), f.ocr_upgraded_at,
                    COALESCE(f.ocr_status, 'legacy'), f.ocr_error, COALESCE(f.file_rev, 1)
             FROM sr_frames f
             JOIN sr_apps a ON a.id = f.app_id
             LEFT JOIN sr_title_dict t ON t.id = f.title_id
             WHERE f.id = ?1",
            [frame_id],
            row_to_frame,
        )
        .optional()?)
}

/// 统一外发/文件导出前置核验：必须属于允许截帧的应用（`privacy_mode = 'capture'`）且已完成本地 OCR/脱敏（非 `pending`/`failed`）。
pub fn assert_frame_export_ready(conn: &Connection, frame_id: i64) -> AppResult<SrFrameItem> {
    let row: Option<(String, String)> = conn
        .query_row(
            "SELECT a.privacy_mode, COALESCE(f.ocr_status, 'legacy')
             FROM sr_frames f
             JOIN sr_apps a ON a.id = f.app_id
             WHERE f.id = ?1",
            [frame_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((privacy_mode, ocr_status)) = row else {
        return Err(AppError::msg("未找到对应的回溯截帧"));
    };
    if privacy_mode != "capture" {
        return Err(AppError::msg("该应用已设为隐私排除，禁止导出截帧"));
    }
    if ocr_status == "pending" || ocr_status == "failed" {
        return Err(AppError::msg(
            "该截帧尚未完成本地文字识别与敏感涂黑检查，请先在画面中执行「立即补识」后再导出",
        ));
    }
    get_frame_by_id(conn, frame_id)?.ok_or_else(|| AppError::msg("未找到对应的回溯截帧"))
}

/// 延迟 OCR 调度器短读事务快照：用于在不持锁状态下读盘、本地 OCR 与敏感像素涂黑。
#[derive(Clone, Debug)]
pub struct LocalOcrFrameSnapshot {
    pub id: i64,
    pub ts_ms: i64,
    pub rel_path: String,
    pub app_id: i64,
    pub privacy_mode: String,
    pub ocr_status: String,
    pub file_rev: i64,
    pub custom_enabled: bool,
    pub custom_target_kb: Option<i64>,
}

pub fn load_frame_for_local_ocr(
    conn: &Connection,
    frame_id: i64,
) -> AppResult<Option<LocalOcrFrameSnapshot>> {
    Ok(conn
        .query_row(
            "SELECT f.id, f.ts_ms, f.rel_path, f.app_id, a.privacy_mode,
                    COALESCE(f.ocr_status, 'legacy'),
                    COALESCE(f.file_rev, 1),
                    COALESCE(a.custom_enabled, 0), a.custom_target_kb
             FROM sr_frames f
             JOIN sr_apps a ON a.id = f.app_id
             WHERE f.id = ?1",
            [frame_id],
            |r| {
                Ok(LocalOcrFrameSnapshot {
                    id: r.get(0)?,
                    ts_ms: r.get(1)?,
                    rel_path: r.get(2)?,
                    app_id: r.get(3)?,
                    privacy_mode: r.get(4)?,
                    ocr_status: r.get(5)?,
                    file_rev: r.get(6)?,
                    custom_enabled: r.get::<_, i64>(7)? != 0,
                    custom_target_kb: r.get(8)?,
                })
            },
        )
        .optional()?)
}

/// 统计待本地 OCR 补识（`pending`）与失败（`failed`）的截帧数量（仅计 `privacy_mode = 'capture'`）。
pub fn pending_ocr_counts(conn: &Connection, day_key: Option<&str>) -> AppResult<(i64, i64)> {
    let bounds = match day_key.map(str::trim).filter(|s| !s.is_empty()) {
        Some(dk) => Some(local_day_bounds(dk)?),
        None => None,
    };
    let (lo, hi) = match bounds {
        Some((s, e)) => (Some(s), Some(e)),
        None => (None, None),
    };
    let (pending, failed) = conn.query_row(
        "SELECT
           COALESCE(SUM(CASE WHEN f.ocr_status = 'pending' THEN 1 ELSE 0 END), 0),
           COALESCE(SUM(CASE WHEN f.ocr_status = 'failed' THEN 1 ELSE 0 END), 0)
         FROM sr_frames f
         JOIN sr_apps a ON a.id = f.app_id
         WHERE a.privacy_mode = 'capture'
           AND f.ocr_status IN ('pending', 'failed')
           AND (?1 IS NULL OR f.ts_ms >= ?1)
           AND (?2 IS NULL OR f.ts_ms < ?2)",
        params![lo, hi],
        |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
    )?;
    Ok((pending, failed))
}

/// 按 `(ts_ms DESC, id DESC)` 键集游标分页拉取待补识帧 ID（命中 `idx_sr_frames_ocr_status_ts` 索引）。
pub fn list_pending_ocr_frame_ids_cursor(
    conn: &Connection,
    day_key: Option<&str>,
    include_failed: bool,
    cursor: Option<(i64, i64)>,
    limit: i64,
) -> AppResult<Vec<(i64, i64, i64)>> {
    let lim = limit.clamp(1, 500);
    let (lo, hi) = match day_key.map(str::trim).filter(|s| !s.is_empty()) {
        Some(dk) => {
            let (s, e) = local_day_bounds(dk)?;
            (Some(s), Some(e))
        }
        None => (None, None),
    };
    let status_clause = if include_failed {
        "f.ocr_status IN ('pending', 'failed')"
    } else {
        "f.ocr_status = 'pending'"
    };
    let (c_ts, c_id) = cursor.unwrap_or((i64::MAX, i64::MAX));
    let sql = format!(
        "SELECT f.id, f.ts_ms, COALESCE(f.file_rev, 1)
         FROM sr_frames f
         JOIN sr_apps a ON a.id = f.app_id
         WHERE {status_clause}
           AND a.privacy_mode = 'capture'
           AND (?1 IS NULL OR f.ts_ms >= ?1)
           AND (?2 IS NULL OR f.ts_ms < ?2)
           AND (f.ts_ms < ?3 OR (f.ts_ms = ?3 AND f.id < ?4))
         ORDER BY f.ts_ms DESC, f.id DESC
         LIMIT ?5"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![lo, hi, c_ts, c_id, lim], |r| {
        Ok((r.get(0)?, r.get(1)?, r.get(2)?))
    })?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

/// 标记单帧本地 OCR/脱敏失败并记录原因（条件匹配 `file_rev` 防止覆盖新结果，避免批量补识无限死循环）。
pub fn mark_frame_local_ocr_failed(
    conn: &Connection,
    frame_id: i64,
    expected_file_rev: i64,
    error_reason: &str,
) -> AppResult<bool> {
    let reason: String = error_reason.trim().chars().take(240).collect();
    let changed = conn.execute(
        "UPDATE sr_frames
         SET ocr_status = 'failed', ocr_error = ?1
         WHERE id = ?2 AND COALESCE(file_rev, 1) = ?3",
        params![reason, frame_id, expected_file_rev],
    )?;
    Ok(changed > 0)
}

/// 原子提交本地 OCR 与可选新脱敏文件：
/// - 严格通过 `WHERE id = ? AND COALESCE(file_rev, 1) = ? AND rel_path = ?` 条件更新，绝不覆盖并发修改的 `starred` / `note`；
/// - 在同一事务内更新 `sr_frames_fts`，并在替换了磁盘文件时登记旧文件到 `pending_unlink` 队列（崩溃安全）。
#[allow(clippy::too_many_arguments)]
pub fn commit_local_ocr_redaction_tx(
    conn: &Connection,
    frame_id: i64,
    expected_file_rev: i64,
    expected_rel_path: &str,
    new_rel_path: Option<&str>,
    new_bytes: Option<i64>,
    ocr_text: &str,
    ocr_engine: &str,
    ocr_confidence: Option<f64>,
    ocr_degraded: bool,
    redactions_json: Option<&str>,
    old_abs_to_unlink: Option<&std::path::Path>,
) -> AppResult<Option<(SrFrameItem, Option<String>)>> {
    let tx = conn.unchecked_transaction()?;
    let target_rel = new_rel_path.unwrap_or(expected_rel_path);
    let changed = tx.execute(
        "UPDATE sr_frames
         SET rel_path = ?1,
             bytes = COALESCE(?2, bytes),
             ocr_text = ?3,
             ocr_engine = ?4,
             ocr_confidence = ?5,
             ocr_degraded = ?6,
             redactions_json = ?7,
             ocr_status = 'done',
             ocr_error = NULL,
             file_rev = COALESCE(file_rev, 1) + 1
         WHERE id = ?8
           AND COALESCE(file_rev, 1) = ?9
           AND rel_path = ?10",
        params![
            target_rel,
            new_bytes,
            ocr_text,
            ocr_engine,
            ocr_confidence,
            if ocr_degraded { 1i64 } else { 0i64 },
            redactions_json,
            frame_id,
            expected_file_rev,
            expected_rel_path,
        ],
    )?;
    if changed == 0 {
        return Ok(None);
    }
    let pending_key = if let Some(old_abs) = old_abs_to_unlink {
        Some(crate::screen_record::storage_stats::enqueue_pending_unlink_tx(&tx, old_abs)?)
    } else {
        None
    };
    let Some(frame) = get_frame_by_id(&tx, frame_id)? else {
        return Ok(None);
    };
    let index_text = format!(
        "{} {} {}\n{}\n{}",
        frame.app_name,
        frame.subwindow_name,
        frame.domain.as_deref().unwrap_or(""),
        frame.ocr_text,
        frame.note,
    );
    fts_upsert(&tx, "sr_frames_fts", frame_id, &index_text)?;
    tx.commit()?;
    Ok(Some((frame, pending_key)))
}

