//! 截图库表。

use rusqlite::{params, params_from_iter, Connection, OptionalExtension, Row, ToSql};
use serde::{Deserialize, Serialize};

use super::{fts_delete, fts_upsert, now_ms, tokenize};
use crate::error::{AppError, AppResult};

#[derive(Clone, Debug)]
pub struct NewShot {
    pub file_path: String,
    pub thumb_path: Option<String>,
    pub width: u32,
    pub height: u32,
    pub size_bytes: u64,
    pub kind: String,
    pub source_app: Option<String>,
    pub has_annotations: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Shot {
    pub id: i64,
    pub file_path: String,
    pub thumb_path: Option<String>,
    pub width: i64,
    pub height: i64,
    pub size_bytes: i64,
    pub kind: String,
    pub source_app: Option<String>,
    pub ocr_text: Option<String>,
    pub has_annotations: bool,
    pub favorite: bool,
    pub note: Option<String>,
    pub created_at: i64,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ShotQuery {
    pub keyword: Option<String>,
    pub favorite_only: bool,
    pub kind: Option<String>,
    /// `created_at:id`
    pub cursor: Option<String>,
    pub limit: u32,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShotPage {
    pub items: Vec<Shot>,
    pub next_cursor: Option<String>,
    pub total: i64,
}

const COLUMNS: &str =
    "id, file_path, thumb_path, width, height, size_bytes, kind, source_app, ocr_text,
    has_annotations, favorite, note, created_at";

fn map(row: &Row<'_>) -> rusqlite::Result<Shot> {
    Ok(Shot {
        id: row.get(0)?,
        file_path: row.get(1)?,
        thumb_path: row.get(2)?,
        width: row.get(3)?,
        height: row.get(4)?,
        size_bytes: row.get(5)?,
        kind: row.get(6)?,
        source_app: row.get(7)?,
        ocr_text: row.get(8)?,
        has_annotations: row.get(9)?,
        favorite: row.get(10)?,
        note: row.get(11)?,
        created_at: row.get(12)?,
    })
}

pub fn insert(conn: &Connection, shot: &NewShot) -> AppResult<i64> {
    conn.execute(
        "INSERT INTO screenshots(file_path, thumb_path, width, height, size_bytes, kind, source_app,
            has_annotations, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            shot.file_path,
            shot.thumb_path,
            shot.width,
            shot.height,
            shot.size_bytes as i64,
            shot.kind,
            shot.source_app,
            shot.has_annotations,
            now_ms()
        ],
    )?;
    let id = conn.last_insert_rowid();
    if let Some(app) = &shot.source_app {
        fts_upsert(conn, "screenshots_fts", id, app)?;
    }
    Ok(id)
}

pub fn get(conn: &Connection, id: i64) -> AppResult<Shot> {
    conn.query_row(
        &format!("SELECT {COLUMNS} FROM screenshots WHERE id = ?1"),
        [id],
        map,
    )
    .optional()?
    .ok_or_else(|| AppError::NotFound(format!("截图 {id}")))
}

pub fn query(conn: &Connection, q: &ShotQuery) -> AppResult<ShotPage> {
    let limit = q.limit.clamp(1, 500) as i64;
    let mut wheres: Vec<String> = Vec::new();
    let mut args: Vec<Box<dyn ToSql>> = Vec::new();

    if let Some(m) = q.keyword.as_deref().and_then(tokenize::match_query) {
        wheres
            .push("id IN (SELECT rowid FROM screenshots_fts WHERE screenshots_fts MATCH ?)".into());
        args.push(Box::new(m));
    }
    if q.favorite_only {
        wheres.push("favorite = 1".into());
    }
    if let Some(kind) = &q.kind {
        wheres.push("kind = ?".into());
        args.push(Box::new(kind.clone()));
    }
    let base_where = if wheres.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", wheres.join(" AND "))
    };
    let total: i64 = conn.query_row(
        &format!("SELECT COUNT(*) FROM screenshots {base_where}"),
        params_from_iter(args.iter().map(|a| a.as_ref())),
        |r| r.get(0),
    )?;

    if let Some((t, id)) = q.cursor.as_deref().and_then(|c| {
        let (a, b) = c.split_once(':')?;
        Some((a.parse::<i64>().ok()?, b.parse::<i64>().ok()?))
    }) {
        wheres.push("(created_at < ? OR (created_at = ? AND id < ?))".into());
        args.push(Box::new(t));
        args.push(Box::new(t));
        args.push(Box::new(id));
    }
    let where_sql = if wheres.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", wheres.join(" AND "))
    };
    let sql = format!(
        "SELECT {COLUMNS} FROM screenshots {where_sql} ORDER BY created_at DESC, id DESC LIMIT {}",
        limit + 1
    );
    let mut stmt = conn.prepare(&sql)?;
    let mut items: Vec<Shot> = stmt
        .query_map(params_from_iter(args.iter().map(|a| a.as_ref())), map)?
        .collect::<Result<_, _>>()?;
    let next_cursor = if items.len() as i64 > limit {
        items.truncate(limit as usize);
        items.last().map(|s| format!("{}:{}", s.created_at, s.id))
    } else {
        None
    };
    Ok(ShotPage {
        items,
        next_cursor,
        total,
    })
}

pub fn delete(conn: &Connection, id: i64) -> AppResult<Vec<String>> {
    let row: Option<(String, Option<String>)> = conn
        .query_row(
            "SELECT file_path, thumb_path FROM screenshots WHERE id = ?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    conn.execute("DELETE FROM screenshots WHERE id = ?1", [id])?;
    fts_delete(conn, "screenshots_fts", id)?;
    Ok(row
        .map(|(f, t)| std::iter::once(f).chain(t).collect())
        .unwrap_or_default())
}

pub fn set_favorite(conn: &Connection, id: i64, favorite: bool) -> AppResult<()> {
    conn.execute(
        "UPDATE screenshots SET favorite = ?1 WHERE id = ?2",
        params![favorite, id],
    )?;
    Ok(())
}

pub fn set_note(conn: &Connection, id: i64, note: Option<&str>) -> AppResult<()> {
    let note = note.map(str::trim).filter(|n| !n.is_empty());
    conn.execute(
        "UPDATE screenshots SET note = ?1 WHERE id = ?2",
        params![note, id],
    )?;
    reindex(conn, id)
}

pub fn set_ocr_text(conn: &Connection, id: i64, text: &str) -> AppResult<()> {
    conn.execute(
        "UPDATE screenshots SET ocr_text = ?1 WHERE id = ?2",
        params![text, id],
    )?;
    reindex(conn, id)
}

/// 仅当截图仍处于待识字状态（`ocr_text IS NULL`）时写入识字结果并重建 FTS 索引；
/// 若记录已被删除或已包含手动/云端识字文本，则安全跳过并返回 `Ok(false)`。
pub fn set_ocr_text_if_pending(conn: &Connection, id: i64, text: &str) -> AppResult<bool> {
    let changed = conn.execute(
        "UPDATE screenshots SET ocr_text = ?1 WHERE id = ?2 AND ocr_text IS NULL",
        params![text, id],
    )?;
    if changed > 0 {
        reindex(conn, id)?;
        Ok(true)
    } else {
        Ok(false)
    }
}

fn reindex(conn: &Connection, id: i64) -> AppResult<()> {
    let (ocr, note, app): (Option<String>, Option<String>, Option<String>) = conn.query_row(
        "SELECT ocr_text, note, source_app FROM screenshots WHERE id = ?1",
        [id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let text = [ocr, note, app]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(" ");
    fts_upsert(conn, "screenshots_fts", id, &text)
}

/// 截图的 (id, 原图, 缩略图)，升级缩略图用。
pub fn image_thumbs(conn: &Connection) -> AppResult<Vec<(i64, String, String)>> {
    let mut stmt = conn.prepare(
        "SELECT id, file_path, thumb_path FROM screenshots WHERE thumb_path IS NOT NULL",
    )?;
    let rows = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<Result<_, _>>()?;
    Ok(rows)
}

pub fn set_thumb(conn: &Connection, id: i64, thumb: &str) -> AppResult<()> {
    conn.execute(
        "UPDATE screenshots SET thumb_path = ?1 WHERE id = ?2",
        params![thumb, id],
    )?;
    Ok(())
}

pub fn referenced_files(conn: &Connection) -> AppResult<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT file_path FROM screenshots UNION ALL SELECT thumb_path FROM screenshots WHERE thumb_path IS NOT NULL",
    )?;
    let files = stmt
        .query_map([], |r| r.get(0))?
        .collect::<Result<_, _>>()?;
    Ok(files)
}

/// 统计待识字的非 GIF 截图数量（`ocr_text IS NULL` 表示尚未识字；空串 `""` 表示已识字且无文字）。
pub fn pending_ocr_count(conn: &Connection) -> AppResult<i64> {
    Ok(conn.query_row(
        "SELECT COUNT(*) FROM screenshots WHERE ocr_text IS NULL AND kind != 'gif'",
        [],
        |r| r.get(0),
    )?)
}

/// 列出待识字的非 GIF 截图 ID（按 `created_at DESC, id DESC` 排序）。
/// 传入 `filter_ids` 时仅筛选该集合中尚未识字的记录，超过 400 条自动分块以规避 SQLite 参数上限。
pub fn list_pending_ocr_ids(
    conn: &Connection,
    filter_ids: Option<&[i64]>,
    limit: usize,
) -> AppResult<Vec<i64>> {
    if limit == 0 {
        return Ok(Vec::new());
    }
    let Some(ids) = filter_ids else {
        let mut stmt = conn.prepare(
            "SELECT id FROM screenshots
             WHERE ocr_text IS NULL AND kind != 'gif'
             ORDER BY created_at DESC, id DESC
             LIMIT ?1",
        )?;
        let rows = stmt
            .query_map([limit as i64], |r| r.get(0))?
            .collect::<Result<Vec<i64>, _>>()?;
        return Ok(rows);
    };
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut pairs: Vec<(i64, i64)> = Vec::new();
    for chunk in ids.chunks(400) {
        let placeholders = (1..=chunk.len())
            .map(|i| format!("?{i}"))
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            "SELECT id, created_at FROM screenshots
             WHERE id IN ({placeholders}) AND ocr_text IS NULL AND kind != 'gif'
             ORDER BY created_at DESC, id DESC"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt
            .query_map(params_from_iter(chunk.iter()), |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        pairs.extend(rows);
    }
    pairs.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| b.0.cmp(&a.0)));
    pairs.dedup_by_key(|p| p.0);
    pairs.truncate(limit);
    Ok(pairs.into_iter().map(|(id, _)| id).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::Db;

    fn sample_shot(file: &str, kind: &str) -> NewShot {
        NewShot {
            file_path: file.into(),
            thumb_path: None,
            width: 800,
            height: 600,
            size_bytes: 1024,
            kind: kind.into(),
            source_app: Some("TestApp".into()),
            has_annotations: false,
        }
    }

    #[test]
    fn pending_ocr_queries_and_empty_ocr_completion() {
        let db = Db::open_in_memory().unwrap();
        db.with(|c| {
            let id1 = insert(c, &sample_shot("screenshots/a.png", "normal"))?;
            let id2 = insert(c, &sample_shot("screenshots/b.png", "longshot"))?;
            let gif_id = insert(c, &sample_shot("screenshots/c.gif", "gif"))?;

            assert_eq!(pending_ocr_count(c)?, 2);
            assert_eq!(list_pending_ocr_ids(c, None, 10)?, vec![id2, id1]);
            assert!(list_pending_ocr_ids(c, Some(&[]), 10)?.is_empty());
            assert_eq!(
                list_pending_ocr_ids(c, Some(&[id1, gif_id]), 10)?,
                vec![id1]
            );

            // 写入空串表示已识字但画面无文字，应标记为 ocr_text IS NOT NULL，不再重复识字
            set_ocr_text(c, id1, "")?;
            assert_eq!(pending_ocr_count(c)?, 1);
            assert_eq!(list_pending_ocr_ids(c, None, 10)?, vec![id2]);
            assert!(list_pending_ocr_ids(c, Some(&[id1]), 10)?.is_empty());

            // 超过 400 个过滤 ID 时分块查询正常
            let mut large_filter: Vec<i64> = (10_000..10_450).collect();
            large_filter.push(id2);
            large_filter.push(id1);
            assert_eq!(list_pending_ocr_ids(c, Some(&large_filter), 10)?, vec![id2]);

            set_ocr_text(c, id2, "recognized text")?;
            assert_eq!(pending_ocr_count(c)?, 0);
            assert!(list_pending_ocr_ids(c, None, 10)?.is_empty());
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn set_ocr_text_if_pending_preserves_existing_and_handles_deleted() {
        let db = Db::open_in_memory().unwrap();
        db.with(|c| {
            let id1 = insert(c, &sample_shot("screenshots/p1.png", "normal"))?;
            let id2 = insert(c, &sample_shot("screenshots/p2.png", "normal"))?;

            // 待识字记录可正常写入并建立 FTS 索引
            assert!(set_ocr_text_if_pending(c, id1, "local ocr text")?);
            assert_eq!(get(c, id1)?.ocr_text.as_deref(), Some("local ocr text"));
            let hits = query(
                c,
                &ShotQuery {
                    keyword: Some("local".into()),
                    limit: 10,
                    ..Default::default()
                },
            )?;
            assert_eq!(hits.items.len(), 1);
            assert_eq!(hits.items[0].id, id1);

            // 已有手动/云端识字文本（含空串）绝不被覆盖
            set_ocr_text(c, id2, "cloud high accuracy")?;
            assert!(!set_ocr_text_if_pending(c, id2, "stale local")?);
            assert_eq!(get(c, id2)?.ocr_text.as_deref(), Some("cloud high accuracy"));

            let id3 = insert(c, &sample_shot("screenshots/p3.png", "normal"))?;
            assert!(set_ocr_text_if_pending(c, id3, "")?);
            assert!(!set_ocr_text_if_pending(c, id3, "later text")?);
            assert_eq!(get(c, id3)?.ocr_text.as_deref(), Some(""));

            // 已删除或不存在的行返回 Ok(false)，不报 NotFound/QueryReturnedNoRows
            delete(c, id1)?;
            assert!(!set_ocr_text_if_pending(c, id1, "ghost")?);
            assert!(!set_ocr_text_if_pending(c, 999_999, "missing")?);
            Ok(())
        })
        .unwrap();
    }
}
