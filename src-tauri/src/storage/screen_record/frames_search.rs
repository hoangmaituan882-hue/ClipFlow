//! 视觉回溯帧 FTS5 全文检索、均匀采样与区间查询。

use rusqlite::{params, Connection};

use crate::error::AppResult;
#[cfg(test)]
use crate::storage::fts_delete;
use crate::storage::tokenize;

use super::*;

/// ⌘K 瞬间搜画面：中英文走 `sr_frames_fts`（bigram），空关键词返回最新帧；支持仅看收藏帧。
pub fn search_frames_fts(
    conn: &Connection,
    query: &str,
    app_id: Option<i64>,
    day_key: Option<&str>,
    starred_only: bool,
    limit: i64,
) -> AppResult<Vec<SrFrameItem>> {
    search_frames_fts_inner(conn, query, app_id, day_key, starred_only, limit, false)
}

/// 仅供 AI 助手与 MCP 外部工具调用：强制过滤已排除/仅计时应用（`privacy_mode = 'capture'`）。
pub fn search_frames_fts_capture_only(
    conn: &Connection,
    query: &str,
    app_id: Option<i64>,
    day_key: Option<&str>,
    starred_only: bool,
    limit: i64,
) -> AppResult<Vec<SrFrameItem>> {
    search_frames_fts_inner(conn, query, app_id, day_key, starred_only, limit, true)
}

/// 仅供 AI 助手使用：严格限定 `[start_ms, end_ms)` 毫秒时间范围执行 FTS5 检索（支持精确 AND 与宽松 OR 降级，P1-13）。
pub fn search_frames_fts_in_range_capture_only(
    conn: &Connection,
    query: &str,
    app_id: Option<i64>,
    start_ms: Option<i64>,
    end_ms: Option<i64>,
    starred_only: bool,
    limit: i64,
) -> AppResult<Vec<SrFrameItem>> {
    let strict = search_frames_fts_bounds(
        conn,
        tokenize::match_query(query),
        app_id,
        start_ms,
        end_ms,
        starred_only,
        limit,
        true,
        false,
    )?;
    if !strict.is_empty() {
        return Ok(strict);
    }
    if let Some(or_expr) = tokenize::match_query_relaxed_or(query) {
        return search_frames_fts_bounds(
            conn,
            Some(or_expr),
            app_id,
            start_ms,
            end_ms,
            starred_only,
            limit,
            true,
            true,
        );
    }
    Ok(Vec::new())
}

fn escape_like_pattern(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 4);
    out.push('%');
    for ch in raw.chars().take(64) {
        match ch {
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(ch);
            }
            _ => out.push(ch),
        }
    }
    out.push('%');
    out
}

#[allow(clippy::too_many_arguments)]
fn search_frames_like_bounds(
    conn: &Connection,
    raw_query: &str,
    app_id: Option<i64>,
    start_ms: Option<i64>,
    end_ms: Option<i64>,
    starred_only: bool,
    limit: i64,
    capture_only: bool,
) -> AppResult<Vec<SrFrameItem>> {
    let lim = limit.clamp(1, 200);
    let star_flag: i64 = if starred_only { 1 } else { 0 };
    let cap_clause = if capture_only {
        "AND a.privacy_mode = 'capture' AND COALESCE(f.ocr_status, 'legacy') IN ('done', 'legacy')"
    } else {
        ""
    };
    let pat = escape_like_pattern(raw_query);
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
         WHERE (f.ocr_text LIKE ?1 ESCAPE '\\'
                OR COALESCE(t.subwindow_name, '') LIKE ?1 ESCAPE '\\'
                OR COALESCE(t.domain, '') LIKE ?1 ESCAPE '\\'
                OR a.display_name LIKE ?1 ESCAPE '\\'
                OR COALESCE(f.note, '') LIKE ?1 ESCAPE '\\')
           AND (?2 IS NULL OR f.app_id = ?2)
           AND (?3 IS NULL OR f.ts_ms >= ?3)
           AND (?4 IS NULL OR f.ts_ms < ?4)
           AND (?5 = 0 OR COALESCE(f.starred, 0) <> 0)
           {cap_clause}
         ORDER BY f.ts_ms DESC
         LIMIT ?6"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(
        params![pat, app_id, start_ms, end_ms, star_flag, lim],
        row_to_frame,
    )?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

fn search_frames_fts_inner(
    conn: &Connection,
    query: &str,
    app_id: Option<i64>,
    day_key: Option<&str>,
    starred_only: bool,
    limit: i64,
    capture_only: bool,
) -> AppResult<Vec<SrFrameItem>> {
    let (day_lo, day_hi) = match day_key.map(str::trim).filter(|s| !s.is_empty()) {
        Some(dk) => {
            let (s, e) = local_day_bounds(dk)?;
            (Some(s), Some(e))
        }
        None => (None, None),
    };
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return search_frames_fts_bounds(
            conn,
            None,
            app_id,
            day_lo,
            day_hi,
            starred_only,
            limit,
            capture_only,
            false,
        );
    }
    if let Some(strict_expr) = tokenize::match_query(trimmed) {
        let strict = search_frames_fts_bounds(
            conn,
            Some(strict_expr),
            app_id,
            day_lo,
            day_hi,
            starred_only,
            limit,
            capture_only,
            false,
        )?;
        if !strict.is_empty() {
            return Ok(strict);
        }
        if let Some(or_expr) = tokenize::match_query_relaxed_or(trimmed) {
            let relaxed = search_frames_fts_bounds(
                conn,
                Some(or_expr),
                app_id,
                day_lo,
                day_hi,
                starred_only,
                limit,
                capture_only,
                true,
            )?;
            if !relaxed.is_empty() {
                return Ok(relaxed);
            }
        }
    }
    search_frames_like_bounds(
        conn,
        trimmed,
        app_id,
        day_lo,
        day_hi,
        starred_only,
        limit,
        capture_only,
    )
}

#[allow(clippy::too_many_arguments)]
fn search_frames_fts_bounds(
    conn: &Connection,
    fts_expr_opt: Option<String>,
    app_id: Option<i64>,
    start_ms: Option<i64>,
    end_ms: Option<i64>,
    starred_only: bool,
    limit: i64,
    capture_only: bool,
    rank_by_bm25: bool,
) -> AppResult<Vec<SrFrameItem>> {
    let lim = limit.clamp(1, 200);
    let star_flag: i64 = if starred_only { 1 } else { 0 };
    let cap_clause = if capture_only {
        "AND a.privacy_mode = 'capture' AND COALESCE(f.ocr_status, 'legacy') IN ('done', 'legacy')"
    } else {
        ""
    };
    let order_clause = if rank_by_bm25 {
        "ORDER BY bm25(sr_frames_fts) ASC, f.ts_ms DESC"
    } else {
        "ORDER BY f.ts_ms DESC"
    };

    if let Some(fts_expr) = fts_expr_opt {
        let sql = format!(
            "SELECT f.id, f.ts_ms, f.session_id, f.app_id,
                    a.exe_key, a.display_name, a.icon_rel_path, a.dominant_color,
                    COALESCE(t.subwindow_name, ''), t.domain,
                    f.rel_path, f.width, f.height, f.bytes, f.ocr_text, f.redactions_json, f.kpm,
                    COALESCE(f.starred, 0), COALESCE(f.note, ''),
                    COALESCE(f.ocr_engine, 'system'), f.ocr_confidence, COALESCE(f.ocr_degraded, 0), f.ocr_upgraded_at,
                    COALESCE(f.ocr_status, 'legacy'), f.ocr_error, COALESCE(f.file_rev, 1)
             FROM sr_frames_fts
             JOIN sr_frames f ON f.id = sr_frames_fts.rowid
             JOIN sr_apps a ON a.id = f.app_id
             LEFT JOIN sr_title_dict t ON t.id = f.title_id
             WHERE sr_frames_fts MATCH ?1
               AND (?2 IS NULL OR f.app_id = ?2)
               AND (?3 IS NULL OR f.ts_ms >= ?3)
               AND (?4 IS NULL OR f.ts_ms < ?4)
               AND (?5 = 0 OR COALESCE(f.starred, 0) <> 0)
               {cap_clause}
             {order_clause}
             LIMIT ?6"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(
            params![fts_expr, app_id, start_ms, end_ms, star_flag, lim],
            row_to_frame,
        )?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        return Ok(out);
    }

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
         WHERE (?1 IS NULL OR f.app_id = ?1)
           AND (?2 IS NULL OR f.ts_ms >= ?2)
           AND (?3 IS NULL OR f.ts_ms < ?3)
           AND (?4 = 0 OR COALESCE(f.starred, 0) <> 0)
           {cap_clause}
         ORDER BY f.ts_ms DESC
         LIMIT ?5"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![app_id, start_ms, end_ms, star_flag, lim], row_to_frame)?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

/// 在区间 `[0, total)` 上均匀采样最多 `max_count` 个严格递增下标（保证首尾帧必含，P2-07）。
pub fn evenly_sample_indices(total: usize, max_count: usize) -> Vec<usize> {
    if total == 0 || max_count == 0 {
        return Vec::new();
    }
    if total <= max_count {
        return (0..total).collect();
    }
    if max_count == 1 {
        return vec![0];
    }
    let mut out = Vec::with_capacity(max_count);
    for i in 0..max_count {
        let idx = (i * (total - 1)) / (max_count - 1);
        if out.last().copied() != Some(idx) {
            out.push(idx);
        }
    }
    if out.last().copied() != Some(total - 1) {
        out.push(total - 1);
    }
    out
}

/// 按时间范围均匀采样视觉回溯帧（升序，超出 `max_frames` 时覆盖整段首尾而非截断前段，P2-07）。
pub fn list_frames_in_range_sampled(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
    app_id: Option<i64>,
    max_frames: usize,
) -> AppResult<Vec<SrFrameItem>> {
    let cap = max_frames.clamp(1, 2000);
    let mut id_stmt = conn.prepare(
        "SELECT id FROM sr_frames
         WHERE ts_ms >= ?1 AND ts_ms < ?2
           AND (?3 IS NULL OR app_id = ?3)
         ORDER BY ts_ms ASC, id ASC",
    )?;
    let all_ids: Vec<i64> = id_stmt
        .query_map(params![start_ms, end_ms, app_id], |r| r.get(0))?
        .collect::<Result<Vec<_>, _>>()?;
    if all_ids.is_empty() {
        return Ok(Vec::new());
    }
    if all_ids.len() <= cap {
        return list_frames_in_range(conn, start_ms, end_ms, app_id, cap as i64);
    }
    let picked_ids: Vec<i64> = evenly_sample_indices(all_ids.len(), cap)
        .into_iter()
        .map(|i| all_ids[i])
        .collect();
    let mut out = Vec::with_capacity(picked_ids.len());
    for chunk in picked_ids.chunks(200) {
        let placeholders = vec!["?"; chunk.len()].join(",");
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
             WHERE f.id IN ({placeholders})
             ORDER BY f.ts_ms ASC, f.id ASC"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(chunk.iter()), row_to_frame)?;
        for r in rows {
            out.push(r?);
        }
    }
    Ok(out)
}

/// 按时间范围列出视觉回溯帧（升序，供今日回放 / 应用多日延时回放使用）。
pub fn list_frames_in_range(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
    app_id: Option<i64>,
    limit: i64,
) -> AppResult<Vec<SrFrameItem>> {
    list_frames_in_range_inner(conn, start_ms, end_ms, app_id, limit, false, false)
}

/// 仅供 AI 上下文使用：仅返回 `privacy_mode = 'capture'` 应用的帧（按时间升序）。
pub fn list_frames_in_range_capture_only(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
    app_id: Option<i64>,
    limit: i64,
) -> AppResult<Vec<SrFrameItem>> {
    list_frames_in_range_inner(conn, start_ms, end_ms, app_id, limit, true, false)
}

/// 仅供 AI 助手回退证据使用：按时间倒序返回范围内最新的允许采集帧（P1-13）。
pub fn list_latest_frames_in_range_capture_only(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
    app_id: Option<i64>,
    limit: i64,
) -> AppResult<Vec<SrFrameItem>> {
    list_frames_in_range_inner(conn, start_ms, end_ms, app_id, limit, true, true)
}

pub(super) fn list_frames_in_range_inner(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
    app_id: Option<i64>,
    limit: i64,
    capture_only: bool,
    newest_first: bool,
) -> AppResult<Vec<SrFrameItem>> {
    let lim = limit.clamp(1, 2000);
    let cap_clause = if capture_only {
        "AND a.privacy_mode = 'capture' AND COALESCE(f.ocr_status, 'legacy') IN ('done', 'legacy')"
    } else {
        ""
    };
    let order = if newest_first { "DESC" } else { "ASC" };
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
           {cap_clause}
         ORDER BY f.ts_ms {order}, f.id {order}
         LIMIT ?4"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![start_ms, end_ms, app_id, lim], row_to_frame)?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

/// 删除单个应用的全部截图（单事务内同步清理 FTS5；保留 `sr_apps` 继续计时；返回磁盘路径由调用方删除）。
#[cfg(test)]
pub fn delete_app_frames(conn: &Connection, app_id: i64) -> AppResult<Vec<String>> {
    let tx = conn.unchecked_transaction()?;
    let items: Vec<(i64, String)> = {
        let mut stmt = tx.prepare("SELECT id, rel_path FROM sr_frames WHERE app_id = ?1")?;
        let rows = stmt.query_map([app_id], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    let mut paths = Vec::with_capacity(items.len());
    for (id, rel) in items {
        fts_delete(&tx, "sr_frames_fts", id)?;
        paths.push(rel);
    }
    tx.execute("DELETE FROM sr_frames WHERE app_id = ?1", [app_id])?;
    tx.commit()?;
    Ok(paths)
}

