//! 识字记录表。

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};

use super::{fts_delete, fts_upsert, now_ms, tokenize};
use crate::error::{AppError, AppResult};

#[derive(Clone, Debug)]
pub struct NewOcrRecord {
    pub screenshot_id: Option<i64>,
    pub image_path: Option<String>,
    pub thumb_path: Option<String>,
    pub width: u32,
    pub height: u32,
    pub engine: String,
    pub raw_blocks: String,
    pub plain_text: String,
    pub lang: Option<String>,
    pub elapsed_ms: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrRecordSummary {
    pub id: i64,
    pub image_path: Option<String>,
    pub thumb_path: Option<String>,
    pub width: Option<i64>,
    pub height: Option<i64>,
    pub engine: String,
    pub preview: String,
    pub char_count: i64,
    pub elapsed_ms: Option<i64>,
    pub created_at: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrRecord {
    pub id: i64,
    pub screenshot_id: Option<i64>,
    pub image_path: Option<String>,
    pub width: Option<i64>,
    pub height: Option<i64>,
    pub engine: String,
    pub raw_blocks: String,
    pub plain_text: String,
    pub lang: Option<String>,
    pub elapsed_ms: Option<i64>,
    pub created_at: i64,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct OcrQuery {
    pub keyword: Option<String>,
    pub offset: u32,
    pub limit: u32,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrPage {
    pub items: Vec<OcrRecordSummary>,
    pub total: i64,
}

pub fn insert(conn: &Connection, rec: &NewOcrRecord) -> AppResult<i64> {
    conn.execute(
        "INSERT INTO ocr_records(screenshot_id, image_path, thumb_path, width, height, engine, raw_blocks, plain_text,
            lang, elapsed_ms, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        params![
            rec.screenshot_id,
            rec.image_path,
            rec.thumb_path,
            rec.width,
            rec.height,
            rec.engine,
            rec.raw_blocks,
            rec.plain_text,
            rec.lang,
            rec.elapsed_ms as i64,
            now_ms()
        ],
    )?;
    let id = conn.last_insert_rowid();
    fts_upsert(conn, "ocr_fts", id, &rec.plain_text)?;
    Ok(id)
}

fn map_full(row: &Row<'_>) -> rusqlite::Result<OcrRecord> {
    Ok(OcrRecord {
        id: row.get(0)?,
        screenshot_id: row.get(1)?,
        image_path: row.get(2)?,
        width: row.get(3)?,
        height: row.get(4)?,
        engine: row.get(5)?,
        raw_blocks: row.get(6)?,
        plain_text: row.get(7)?,
        lang: row.get(8)?,
        elapsed_ms: row.get(9)?,
        created_at: row.get(10)?,
    })
}

pub fn get(conn: &Connection, id: i64) -> AppResult<OcrRecord> {
    conn.query_row(
        "SELECT id, screenshot_id, image_path, width, height, engine, raw_blocks, plain_text, lang,
            elapsed_ms, created_at FROM ocr_records WHERE id = ?1",
        [id],
        map_full,
    )
    .optional()?
    .ok_or_else(|| AppError::NotFound(format!("识字记录 {id}")))
}

pub fn update_text(conn: &Connection, id: i64, text: &str) -> AppResult<()> {
    conn.execute(
        "UPDATE ocr_records SET plain_text = ?1 WHERE id = ?2",
        params![text, id],
    )?;
    fts_upsert(conn, "ocr_fts", id, text)
}

pub fn query(conn: &Connection, q: &OcrQuery) -> AppResult<OcrPage> {
    let limit = q.limit.clamp(1, 200);
    let (where_sql, arg) = match q.keyword.as_deref().and_then(tokenize::match_query) {
        Some(m) => (
            "WHERE ocr_records.id IN (SELECT rowid FROM ocr_fts WHERE ocr_fts MATCH ?1)".to_string(),
            Some(m),
        ),
        None => (String::new(), None),
    };
    let total: i64 = match &arg {
        Some(a) => conn.query_row(
            &format!("SELECT COUNT(*) FROM ocr_records {where_sql}"),
            [a],
            |r| r.get(0),
        )?,
        None => conn.query_row("SELECT COUNT(*) FROM ocr_records", [], |r| r.get(0))?,
    };
    let sql = format!(
        "SELECT ocr_records.id,
            ocr_records.image_path,
            COALESCE(ocr_records.thumb_path, s.thumb_path) AS thumb_path,
            ocr_records.width,
            ocr_records.height,
            ocr_records.engine,
            substr(ocr_records.plain_text, 1, 240),
            length(ocr_records.plain_text),
            ocr_records.elapsed_ms,
            ocr_records.created_at
         FROM ocr_records
         LEFT JOIN screenshots s ON s.id = ocr_records.screenshot_id
         {where_sql}
         ORDER BY ocr_records.created_at DESC, ocr_records.id DESC
         LIMIT {limit} OFFSET {}",
        q.offset
    );
    let mut stmt = conn.prepare(&sql)?;
    let mapper = |r: &Row<'_>| {
        Ok(OcrRecordSummary {
            id: r.get(0)?,
            image_path: r.get(1)?,
            thumb_path: r.get(2)?,
            width: r.get(3)?,
            height: r.get(4)?,
            engine: r.get(5)?,
            preview: r.get(6)?,
            char_count: r.get(7)?,
            elapsed_ms: r.get(8)?,
            created_at: r.get(9)?,
        })
    };
    let items = match &arg {
        Some(a) => stmt.query_map([a], mapper)?.collect::<Result<_, _>>()?,
        None => stmt.query_map([], mapper)?.collect::<Result<_, _>>()?,
    };
    Ok(OcrPage { items, total })
}

pub fn delete(conn: &Connection, id: i64) -> AppResult<Vec<String>> {
    let row: Option<(Option<String>, Option<String>)> = conn
        .query_row(
            "SELECT image_path, thumb_path FROM ocr_records WHERE id = ?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    conn.execute("DELETE FROM ocr_records WHERE id = ?1", [id])?;
    fts_delete(conn, "ocr_fts", id)?;
    // 图片可能和截图库共用，只有 ocr/ 目录下的才归识字记录所有
    Ok(row
        .map(|(img, thumb)| {
            [img, thumb]
                .into_iter()
                .flatten()
                .filter(|p| p.starts_with("ocr/"))
                .collect()
        })
        .unwrap_or_default())
}

pub fn referenced_files(conn: &Connection) -> AppResult<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT image_path FROM ocr_records WHERE image_path IS NOT NULL
         UNION ALL
         SELECT thumb_path FROM ocr_records WHERE thumb_path IS NOT NULL",
    )?;
    let files = stmt
        .query_map([], |r| r.get(0))?
        .collect::<Result<_, _>>()?;
    Ok(files)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::Db;

    #[test]
    fn ocr_thumbs_query_coalesce_delete_and_referenced_files() {
        let db = Db::open_in_memory().unwrap();
        db.with(|c| {
            c.execute(
                "INSERT INTO screenshots (id, file_path, thumb_path, width, height, size_bytes, kind, created_at)
                 VALUES (10, 'screenshots/2026/12/shot.png', 'screenshots/2026/12/shot.thumb.jpg', 1920, 1080, 1024, 'normal', 1000)",
                [],
            )?;

            let own_id = insert(
                c,
                &NewOcrRecord {
                    screenshot_id: None,
                    image_path: Some("ocr/2026/12/a.png".into()),
                    thumb_path: Some("ocr/2026/12/a.thumb.jpg".into()),
                    width: 800,
                    height: 600,
                    engine: "RapidOCR".into(),
                    raw_blocks: "[]".into(),
                    plain_text: "hello ocr world".into(),
                    lang: None,
                    elapsed_ms: 42,
                },
            )?;
            let shot_id = insert(
                c,
                &NewOcrRecord {
                    screenshot_id: Some(10),
                    image_path: Some("ocr/2026/12/b.png".into()),
                    thumb_path: None,
                    width: 1920,
                    height: 1080,
                    engine: "RapidOCR".into(),
                    raw_blocks: "[]".into(),
                    plain_text: "from screenshot library".into(),
                    lang: None,
                    elapsed_ms: 35,
                },
            )?;

            let page = query(
                c,
                &OcrQuery {
                    keyword: None,
                    offset: 0,
                    limit: 20,
                },
            )?;
            assert_eq!(page.total, 2);
            let by_id = |target: i64| page.items.iter().find(|x| x.id == target).unwrap().clone();
            assert_eq!(
                by_id(own_id).thumb_path.as_deref(),
                Some("ocr/2026/12/a.thumb.jpg")
            );
            assert_eq!(
                by_id(shot_id).thumb_path.as_deref(),
                Some("screenshots/2026/12/shot.thumb.jpg")
            );

            // 关键词搜索与 LEFT JOIN 联用不得出现列名歧义
            let searched = query(
                c,
                &OcrQuery {
                    keyword: Some("screenshot".into()),
                    offset: 0,
                    limit: 20,
                },
            )?;
            assert_eq!(searched.total, 1);
            assert_eq!(searched.items[0].id, shot_id);
            assert_eq!(
                searched.items[0].thumb_path.as_deref(),
                Some("screenshots/2026/12/shot.thumb.jpg")
            );

            let refs = referenced_files(c)?;
            assert!(refs.contains(&"ocr/2026/12/a.png".to_string()));
            assert!(refs.contains(&"ocr/2026/12/a.thumb.jpg".to_string()));
            assert!(refs.contains(&"ocr/2026/12/b.png".to_string()));

            let deleted_files = delete(c, own_id)?;
            assert_eq!(
                deleted_files,
                vec![
                    "ocr/2026/12/a.png".to_string(),
                    "ocr/2026/12/a.thumb.jpg".to_string()
                ]
            );
            Ok(())
        })
        .unwrap();
    }
}
