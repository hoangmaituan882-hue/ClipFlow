//! 应用档案、标题字典与自动前台会话分片写入。

use rusqlite::{params, Connection, OptionalExtension};

use crate::error::{AppError, AppResult};
use crate::storage::now_ms;

use super::*;


// ───────────────────────── 应用 / 标题字典 / 会话写入 ─────────────────────────

pub struct UpsertAppParams<'a> {
    pub exe_key: &'a str,
    pub display_name: &'a str,
    pub exe_path: Option<&'a str>,
    pub icon_rel_path: Option<&'a str>,
    pub dominant_color: Option<&'a str>,
    pub default_stage: &'a str,
}

pub fn upsert_app(conn: &Connection, p: &UpsertAppParams<'_>) -> AppResult<SrApp> {
    let key = p.exe_key.trim().to_ascii_lowercase();
    if key.is_empty() {
        return Err(AppError::msg("应用标识不能为空"));
    }
    let name = if p.display_name.trim().is_empty() {
        key.as_str()
    } else {
        p.display_name.trim()
    };
    let stage = normalize_stage(p.default_stage);
    let now = now_ms();

    let mut stmt = conn.prepare_cached(
        "INSERT INTO sr_apps (
           exe_key, display_name, exe_path, icon_rel_path, dominant_color, default_stage, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(exe_key) DO UPDATE SET
           display_name = CASE WHEN excluded.display_name != '' THEN excluded.display_name ELSE sr_apps.display_name END,
           exe_path = COALESCE(excluded.exe_path, sr_apps.exe_path),
           icon_rel_path = COALESCE(excluded.icon_rel_path, sr_apps.icon_rel_path),
           dominant_color = COALESCE(excluded.dominant_color, sr_apps.dominant_color),
           updated_at = excluded.updated_at",
    )?;
    stmt.execute(params![
        key,
        name,
        p.exe_path,
        p.icon_rel_path,
        p.dominant_color,
        stage,
        now
    ])?;

    get_app_by_key(conn, &key)?
        .ok_or_else(|| AppError::msg("写入应用档案后读取失败"))
}

pub fn get_app_by_key(conn: &Connection, exe_key: &str) -> AppResult<Option<SrApp>> {
    let key = exe_key.trim().to_ascii_lowercase();
    let mut stmt = conn.prepare_cached(
        "SELECT id, exe_key, display_name, exe_path, icon_rel_path, dominant_color,
                default_stage, privacy_mode, custom_enabled, custom_interval_s,
                custom_target_kb, updated_at
         FROM sr_apps WHERE exe_key = ?1",
    )?;
    Ok(stmt.query_row([key], row_to_app).optional()?)
}

pub(super) fn row_to_app(r: &rusqlite::Row<'_>) -> rusqlite::Result<SrApp> {
    Ok(SrApp {
        id: r.get(0)?,
        exe_key: r.get(1)?,
        display_name: r.get(2)?,
        exe_path: r.get(3)?,
        icon_rel_path: r.get(4)?,
        dominant_color: r.get(5)?,
        default_stage: r.get(6)?,
        privacy_mode: r.get(7)?,
        custom_enabled: r.get::<_, i64>(8)? != 0,
        custom_interval_s: r.get(9)?,
        custom_target_kb: r.get(10)?,
        updated_at: r.get(11)?,
    })
}

pub struct TitleDictParams<'a> {
    pub app_id: i64,
    pub raw_title: &'a str,
    pub subwindow_name: &'a str,
    pub domain: Option<&'a str>,
    pub file_path: Option<&'a str>,
    pub git_repo: Option<&'a str>,
}

/// Patina 风格标题字典去重入库：同一 `(app_id, raw_title)` 只占一行。
pub fn upsert_title(conn: &Connection, p: &TitleDictParams<'_>) -> AppResult<i64> {
    let raw: String = p.raw_title.trim().chars().take(512).collect();
    let sub: String = if p.subwindow_name.trim().is_empty() {
        raw.clone()
    } else {
        p.subwindow_name.trim().chars().take(256).collect()
    };

    {
        let mut stmt = conn.prepare_cached(
            "INSERT INTO sr_title_dict (app_id, raw_title, subwindow_name, domain, file_path, git_repo)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(app_id, raw_title) DO UPDATE SET
               subwindow_name = excluded.subwindow_name,
               domain = COALESCE(excluded.domain, sr_title_dict.domain),
               file_path = COALESCE(excluded.file_path, sr_title_dict.file_path),
               git_repo = COALESCE(excluded.git_repo, sr_title_dict.git_repo)",
        )?;
        stmt.execute(params![p.app_id, raw, sub, p.domain, p.file_path, p.git_repo])?;
    }

    let mut select_stmt = conn.prepare_cached(
        "SELECT id FROM sr_title_dict WHERE app_id = ?1 AND raw_title = ?2",
    )?;
    let id: i64 = select_stmt.query_row(params![p.app_id, raw], |r| r.get(0))?;
    Ok(id)
}

pub struct SessionSliceInput<'a> {
    pub start_ms: i64,
    pub end_ms: i64,
    pub app_id: Option<i64>,
    pub title_id: Option<i64>,
    pub stage: &'a str,
    pub project_id: Option<&'a str>,
    pub rule_id: Option<i64>,
    pub source: &'a str,
    pub manual_note: Option<&'a str>,
    pub keystrokes_delta: i64,
}

/// 写入或合并前台活动切片（自动跨午夜拆分 + 同上下文短间隔合并 + brief_glance 维护）。
/// 返回最新一条会话 ID（若区间无效返回 None）。
pub fn record_session_slice(
    conn: &Connection,
    input: &SessionSliceInput<'_>,
) -> AppResult<Option<i64>> {
    record_session_slice_with_merge(conn, input, true)
}

/// 与 `record_session_slice` 相同，但允许调用方显式禁止与上一条会话跨空缺合并（例如中间经过隐私窗口/忽略应用时，I2）。
pub fn record_session_slice_with_merge(
    conn: &Connection,
    input: &SessionSliceInput<'_>,
    allow_merge: bool,
) -> AppResult<Option<i64>> {
    let slices = split_across_local_midnights(input.start_ms, input.end_ms);
    if slices.is_empty() {
        return Ok(None);
    }
    let stage = normalize_stage(input.stage);
    let source = match input.source {
        "manual" => "manual",
        "away" => "away",
        _ => "auto",
    };
    let total_span = (input.end_ms - input.start_ms).max(1);
    let mut last_id = None;

    for (seg_start, seg_end) in slices {
        let seg_ms = seg_end - seg_start;
        let seg_keys = if input.keystrokes_delta > 0 {
            ((input.keystrokes_delta as f64) * (seg_ms as f64 / total_span as f64)).round() as i64
        } else {
            0
        };

        // 检查同一日内最后一条会话是否可以直接无缝延展（避免产生高频碎片）
        let merged = if allow_merge && source != "manual" {
            struct MergeCandidate {
                id: i64,
                start_ms: i64,
                end_ms: i64,
                app_id: Option<i64>,
                title_id: Option<i64>,
                stage: String,
                project_id: Option<String>,
                source: String,
            }
            let candidate = {
                let mut stmt = conn.prepare_cached(
                    "SELECT id, start_ms, end_ms, app_id, title_id, stage, project_id, source
                     FROM sr_sessions
                     WHERE end_ms <= ?1 AND end_ms >= ?2
                       AND manual_override = 0
                     ORDER BY end_ms DESC LIMIT 1",
                )?;
                stmt.query_row(
                    params![seg_start + 500, seg_start - MERGE_GAP_MS],
                    |r| {
                        Ok(MergeCandidate {
                            id: r.get(0)?,
                            start_ms: r.get(1)?,
                            end_ms: r.get(2)?,
                            app_id: r.get(3)?,
                            title_id: r.get(4)?,
                            stage: r.get(5)?,
                            project_id: r.get(6)?,
                            source: r.get(7)?,
                        })
                    },
                )
                .optional()?
            };

            if let Some(c) = candidate {
                let same_day = same_local_day(c.start_ms, seg_start);
                if same_day
                    && c.app_id == input.app_id
                    && c.title_id == input.title_id
                    && c.stage == stage
                    && c.project_id.as_deref() == input.project_id
                    && c.source == source
                {
                    let next_end = c.end_ms.max(seg_end);
                    let brief = if source == "auto" && stage != "away" && (next_end - c.start_ms) < BRIEF_GLANCE_MS {
                        1
                    } else {
                        0
                    };
                    let mut upd = conn.prepare_cached(
                        "UPDATE sr_sessions
                         SET end_ms = ?1, keystrokes = keystrokes + ?2, brief_glance = ?3
                         WHERE id = ?4",
                    )?;
                    upd.execute(params![next_end, seg_keys.max(0), brief, c.id])?;
                    last_id = Some(c.id);
                    true
                } else {
                    false
                }
            } else {
                false
            }
        } else {
            false
        };

        if !merged {
            let brief = if source == "auto" && stage != "away" && seg_ms < BRIEF_GLANCE_MS {
                1
            } else {
                0
            };
            let mut ins = conn.prepare_cached(
                "INSERT INTO sr_sessions (
                   start_ms, end_ms, app_id, title_id, stage, project_id, rule_id,
                   source, manual_note, keystrokes, brief_glance
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            )?;
            ins.execute(params![
                seg_start,
                seg_end,
                input.app_id,
                input.title_id,
                stage,
                input.project_id,
                input.rule_id,
                source,
                input.manual_note,
                seg_keys.max(0),
                brief
            ])?;
            last_id = Some(conn.last_insert_rowid());
        }
    }

    Ok(last_id)
}

/// 原子裁剪 `[cut_start, cut_end)` 内重叠的未备注自动离开段（`source = 'away'`），
/// 防止手动补录后同一时段出现重复记录或总时长超 24 小时。
pub(super) fn carve_away_sessions_in_range(
    conn: &Connection,
    cut_start: i64,
    cut_end: i64,
) -> AppResult<()> {
    if cut_end <= cut_start {
        return Ok(());
    }
    let mut stmt = conn.prepare(
        "SELECT id, start_ms, end_ms, stage, project_id, rule_id, device_id
         FROM sr_sessions
         WHERE source = 'away' AND end_ms > ?1 AND start_ms < ?2",
    )?;
    let rows: Vec<(i64, i64, i64, String, Option<String>, Option<i64>, String)> = stmt
        .query_map(params![cut_start, cut_end], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get(6)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;

    for (id, s0, s1, stage, project_id, rule_id, device_id) in rows {
        let keep_left = s0 < cut_start;
        let keep_right = s1 > cut_end;
        match (keep_left, keep_right) {
            (false, false) => {
                conn.execute("DELETE FROM sr_sessions WHERE id = ?1", [id])?;
            }
            (true, false) => {
                conn.execute(
                    "UPDATE sr_sessions SET end_ms = ?1 WHERE id = ?2",
                    params![cut_start, id],
                )?;
            }
            (false, true) => {
                conn.execute(
                    "UPDATE sr_sessions SET start_ms = ?1 WHERE id = ?2",
                    params![cut_end, id],
                )?;
            }
            (true, true) => {
                // 左右两侧均剩余：原行缩为左残段，另插右残段
                conn.execute(
                    "UPDATE sr_sessions SET end_ms = ?1 WHERE id = ?2",
                    params![cut_start, id],
                )?;
                conn.execute(
                    "INSERT INTO sr_sessions (
                       start_ms, end_ms, app_id, title_id, stage, project_id, rule_id,
                       source, manual_note, manual_tag, keystrokes, brief_glance, device_id
                     ) VALUES (?1, ?2, NULL, NULL, ?3, ?4, ?5, 'away', NULL, NULL, 0, 0, ?6)",
                    params![cut_end, s1, stage, project_id, rule_id, device_id],
                )?;
            }
        }
    }
    Ok(())
}

pub(super) struct SavepointGuard<'a> {
    conn: &'a Connection,
    name: &'static str,
    committed: bool,
}

impl<'a> SavepointGuard<'a> {
    pub(super) fn begin(conn: &'a Connection, name: &'static str) -> AppResult<Self> {
        conn.execute_batch(&format!("SAVEPOINT {name};"))?;
        Ok(Self {
            conn,
            name,
            committed: false,
        })
    }

    pub(super) fn commit(mut self) -> AppResult<()> {
        self.conn
            .execute_batch(&format!("RELEASE SAVEPOINT {};", self.name))?;
        self.committed = true;
        Ok(())
    }
}

impl Drop for SavepointGuard<'_> {
    fn drop(&mut self) {
        if !self.committed {
            let _ = self.conn.execute_batch(&format!(
                "ROLLBACK TO SAVEPOINT {0}; RELEASE SAVEPOINT {0};",
                self.name
            ));
        }
    }
}
