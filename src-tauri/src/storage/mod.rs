//! SQLite 存储（规格 07 §7）。
//!
//! 桌面应用的写入量很小，一个连接 + 互斥锁足够；查询都走索引，持锁时间是毫秒级。
//! **禁止在持锁时做 IO 以外的慢操作**（图片编码、网络请求之类先做完再进锁）。

pub mod clipboard;
pub mod focus;
pub mod input_stats;
pub mod note_triggers;
pub mod notes;
pub mod ocr;
pub mod screen_record;
pub mod screenshots;
pub mod secrets;
pub mod sync;
pub mod tokenize;

use std::path::Path;

use parking_lot::Mutex;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};

use crate::error::{AppError, AppResult};

/// 仅当 SQLite 明确报告库文件损坏或非数据库文件时返回 `true`（锁定、磁盘满、权限不足、迁移 SQL 失败均不视为损坏，避免误换空库）。
pub fn is_corrupt_db_error(err: &AppError) -> bool {
    match err {
        AppError::Db(rusqlite::Error::SqliteFailure(e, _)) => matches!(
            e.code,
            rusqlite::ErrorCode::DatabaseCorrupt | rusqlite::ErrorCode::NotADatabase
        ),
        _ => false,
    }
}

fn quarantine_marker_path(db_path: &Path) -> std::path::PathBuf {
    db_path.with_extension("db.quarantine.inprogress")
}

/// 仅在确认库损坏时将主库及关联 `-wal` / `-shm` 成套改名备份到 `.broken.<tag>`。
/// - 使用 `try_exists()` 探测附属文件，元数据读取异常时保守报错不继续；
/// - 转移前写入 `.quarantine.inprogress` 标记，全部成功后再清除，防止进程半途中断后下次静默建空库；
/// - 任一文件转移失败时逐项反向回滚并核查回滚结果，绝不误报“已回滚”（B5 / Important 2）。
pub fn quarantine_corrupt_db_files(db_path: &Path, tag: &str) -> AppResult<()> {
    let broken_main = db_path.with_extension(format!("db.broken.{tag}"));
    let marker = quarantine_marker_path(db_path);
    let mut pairs: Vec<(std::path::PathBuf, std::path::PathBuf)> =
        vec![(db_path.to_path_buf(), broken_main.clone())];
    for suffix in ["-wal", "-shm"] {
        let mut src = db_path.as_os_str().to_os_string();
        src.push(suffix);
        let src_path = std::path::PathBuf::from(src);
        let exists = src_path.try_exists().map_err(|err| {
            AppError::msg(format!(
                "探测损坏数据库附属文件失败（已中止隔离）：{} ({err})",
                src_path.display()
            ))
        })?;
        if exists {
            let mut dst = broken_main.as_os_str().to_os_string();
            dst.push(suffix);
            pairs.push((src_path, std::path::PathBuf::from(dst)));
        }
    }

    std::fs::write(&marker, format!("tag={tag}\n")).map_err(|err| {
        AppError::msg(format!(
            "写入数据库隔离状态标记失败（已中止隔离）：{} ({err})",
            marker.display()
        ))
    })?;

    let mut moved: Vec<(std::path::PathBuf, std::path::PathBuf)> = Vec::new();
    for (src, dst) in pairs {
        if let Err(err) = std::fs::rename(&src, &dst) {
            // 逐项反向回滚并检查每一步回滚是否成功
            let mut rollback_errors: Vec<String> = Vec::new();
            for (orig_src, orig_dst) in moved.into_iter().rev() {
                if let Err(rb_err) = std::fs::rename(&orig_dst, &orig_src) {
                    rollback_errors.push(format!(
                        "{} -> {} ({rb_err})",
                        orig_dst.display(),
                        orig_src.display()
                    ));
                }
            }
            if rollback_errors.is_empty() {
                let _ = std::fs::remove_file(&marker);
                return Err(AppError::msg(format!(
                    "隔离损坏数据库文件失败（已完整回滚）：{} -> {} ({err})",
                    src.display(),
                    dst.display()
                )));
            }
            return Err(AppError::msg(format!(
                "隔离损坏数据库文件失败且回滚不完整（已保留隔离标记防止自动建空库）：{} -> {} ({err})；回滚失败项：{}",
                src.display(),
                dst.display(),
                rollback_errors.join("; ")
            )));
        }
        moved.push((src, dst));
    }
    let _ = std::fs::remove_file(&marker);
    Ok(())
}

const MIGRATIONS: &[(i64, &str)] = &[
    (1, include_str!("../../migrations/001_init.sql")),
    (2, include_str!("../../migrations/002_sync.sql")),
    (3, include_str!("../../migrations/003_otp.sql")),
    (4, include_str!("../../migrations/004_device_kind.sql")),
    (5, include_str!("../../migrations/005_notes.sql")),
    (6, include_str!("../../migrations/006_notes_font.sql")),
    (7, include_str!("../../migrations/007_note_triggers.sql")),
    (8, include_str!("../../migrations/008_input_stats.sql")),
    (9, include_str!("../../migrations/009_note_folders.sql")),
    (10, include_str!("../../migrations/010_screen_record.sql")),
    (11, include_str!("../../migrations/011_screen_record_storage.sql")),
    (12, include_str!("../../migrations/012_screen_record_dynamics.sql")),
    (13, include_str!("../../migrations/013_pulse_telemetry.sql")),
    (14, include_str!("../../migrations/014_screen_record_frame_note.sql")),
    (15, include_str!("../../migrations/015_screen_record_ocr_confidence_and_manual_tag.sql")),
    (16, include_str!("../../migrations/016_screen_record_stage3_indexes.sql")),
    (17, include_str!("../../migrations/017_screen_record_maint_cover_keyset.sql")),
    (18, include_str!("../../migrations/018_screen_record_manual_override.sql")),
    (19, include_str!("../../migrations/019_screen_record_dynamics_retry.sql")),
    (20, include_str!("../../migrations/020_screen_record_dynamics_staging.sql")),
    (21, include_str!("../../migrations/021_screen_record_deferred_ocr.sql")),
    (22, include_str!("../../migrations/022_notes_appearance_and_desktop.sql")),
    (23, include_str!("../../migrations/023_companion_views.sql")),
    (
        24,
        "CREATE INDEX IF NOT EXISTS idx_sr_sessions_end_start_stage\n  ON sr_sessions(end_ms, start_ms, stage);\n",
    ),
    (25, ""),
    (26, include_str!("../../migrations/026_focus_timer.sql")),
];

pub struct Db {
    conn: Mutex<Connection>,
    /// WAL 模式下的独立只读连接：让周报、简洁模式画布/检索、时脉降采样、灵动岛仪表盘等重查询
    /// 与后台实时采集/剪贴板写入并发执行，互不争抢写锁；内存测试库自动回退到主连接。
    read_conn: Option<Mutex<Connection>>,
}

impl Db {
    pub fn open(path: &Path) -> AppResult<Self> {
        // 检查是否存在上次未完成的损坏库隔离标记，或主库缺失但残留孤儿 -wal/-shm（防止静默建空库覆盖历史，Important 2）
        let marker = quarantine_marker_path(path);
        if marker.try_exists().unwrap_or(true) {
            return Err(AppError::msg(format!(
                "检测到上次数据库损坏隔离未完成（标记文件 {} 仍存在），已停止自动建库以避免覆盖历史数据，请先人工核查备份文件",
                marker.display()
            )));
        }
        let existed = path.try_exists().map_err(|err| {
            AppError::msg(format!("无法检测数据库文件状态 {}：{err}", path.display()))
        })?;
        if !existed {
            for suffix in ["-wal", "-shm"] {
                let mut sidecar = path.as_os_str().to_os_string();
                sidecar.push(suffix);
                let sp = std::path::PathBuf::from(sidecar);
                if sp.try_exists().unwrap_or(true) {
                    return Err(AppError::msg(format!(
                        "主数据库文件缺失但检测到残留附属文件 {}，已阻止新建空库以防历史 WAL 错配",
                        sp.display()
                    )));
                }
            }
        }
        let conn = Connection::open(path)?;
        apply_pragmas(&conn)?;
        migrate(&conn, existed.then_some(path))?;

        let read_conn = match Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        ) {
            Ok(rc) => match apply_read_pragmas(&rc) {
                Ok(()) => Some(Mutex::new(rc)),
                Err(err) => {
                    tracing::warn!("初始化只读 SQLite 连接失败，回退单连接模式：{err}");
                    None
                }
            },
            Err(err) => {
                tracing::warn!("打开只读 SQLite 连接失败，回退单连接模式：{err}");
                None
            }
        };

        Ok(Self {
            conn: Mutex::new(conn),
            read_conn,
        })
    }

    #[cfg(test)]
    pub fn open_in_memory() -> AppResult<Self> {
        let conn = Connection::open_in_memory()?;
        apply_pragmas(&conn)?;
        migrate(&conn, None)?;
        Ok(Self {
            conn: Mutex::new(conn),
            read_conn: None,
        })
    }

    pub fn with<T>(&self, f: impl FnOnce(&mut Connection) -> AppResult<T>) -> AppResult<T> {
        let mut conn = self.conn.lock();
        f(&mut conn)
    }

    /// 走 WAL 独立只读连接执行查询（仅限纯读 SQL；内存测试库自动透明回退主连接）。
    pub fn with_read<T>(&self, f: impl FnOnce(&mut Connection) -> AppResult<T>) -> AppResult<T> {
        if let Some(ref rc) = self.read_conn {
            let mut conn = rc.lock();
            f(&mut conn)
        } else {
            let mut conn = self.conn.lock();
            f(&mut conn)
        }
    }

    pub fn kv_get(&self, key: &str) -> AppResult<Option<String>> {
        self.with_read(|c| {
            Ok(
                c.query_row("SELECT value FROM kv WHERE key = ?1", [key], |r| r.get(0))
                    .optional()?,
            )
        })
    }

    pub fn kv_set(&self, key: &str, value: &str) -> AppResult<()> {
        self.with(|c| {
            c.execute(
                "INSERT INTO kv(key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![key, value],
            )?;
            Ok(())
        })
    }

    /// 主动收缩 SQLite 空闲页缓存并做一次非阻塞被动 WAL 检查点，防止长时间运行后页缓存与 WAL 文件膨胀。
    pub fn trim_memory(&self) {
        let _ = self.with(|c| {
            let _ = c.execute_batch(
                "PRAGMA wal_checkpoint(PASSIVE);
                 PRAGMA shrink_memory;",
            );
            Ok(())
        });
        if let Some(ref rc) = self.read_conn {
            let _ = rc.lock().execute_batch("PRAGMA shrink_memory;");
        }
    }
}

fn apply_pragmas(conn: &Connection) -> AppResult<()> {
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA foreign_keys = ON;
         PRAGMA busy_timeout = 5000;
         PRAGMA cache_size = -6000;
         PRAGMA temp_store = MEMORY;",
    )?;
    Ok(())
}

fn apply_read_pragmas(conn: &Connection) -> AppResult<()> {
    conn.execute_batch(
        "PRAGMA query_only = ON;
         PRAGMA busy_timeout = 5000;
         PRAGMA cache_size = -4000;
         PRAGMA temp_store = MEMORY;",
    )?;
    Ok(())
}

fn ensure_sr_frames_v21_columns(conn: &Connection) -> AppResult<()> {
    let mut existing = std::collections::HashSet::<String>::new();
    {
        let mut stmt = conn.prepare("PRAGMA table_info(sr_frames)")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(1))?;
        for r in rows {
            existing.insert(r?);
        }
    }
    if !existing.contains("ocr_status") {
        conn.execute_batch("ALTER TABLE sr_frames ADD COLUMN ocr_status TEXT NOT NULL DEFAULT 'legacy';")?;
    }
    if !existing.contains("file_rev") {
        conn.execute_batch("ALTER TABLE sr_frames ADD COLUMN file_rev INTEGER NOT NULL DEFAULT 1;")?;
    }
    if !existing.contains("ocr_error") {
        conn.execute_batch("ALTER TABLE sr_frames ADD COLUMN ocr_error TEXT;")?;
    }
    Ok(())
}

fn ensure_ocr_records_v25_columns(conn: &Connection) -> AppResult<()> {
    let mut existing = std::collections::HashSet::<String>::new();
    {
        let mut stmt = conn.prepare("PRAGMA table_info(ocr_records)")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(1))?;
        for r in rows {
            existing.insert(r?);
        }
    }
    if !existing.contains("thumb_path") {
        conn.execute_batch("ALTER TABLE ocr_records ADD COLUMN thumb_path TEXT;")?;
    }
    Ok(())
}

/// 逐个应用未执行的迁移。升级 schema 前先把旧库备份一份（只保留最近一份）。
fn migrate(conn: &Connection, existing_file: Option<&Path>) -> AppResult<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS schema_version (
           version INTEGER PRIMARY KEY,
           applied_at INTEGER NOT NULL
         );",
    )?;
    let current: i64 = conn.query_row(
        "SELECT COALESCE(MAX(version), 0) FROM schema_version",
        [],
        |r| r.get(0),
    )?;

    let pending: Vec<_> = MIGRATIONS.iter().filter(|(v, _)| *v > current).collect();
    if pending.is_empty() {
        return Ok(());
    }

    if let (Some(file), true) = (existing_file, current > 0) {
        let backup = file.with_extension(format!("db.bak.v{current}"));
        let backup_tmp = file.with_extension(format!(
            "db.bak.v{current}.tmp.{}",
            uuid::Uuid::new_v4().simple()
        ));
        // VACUUM INTO 先写独立临时快照，成功后再原子替换正式备份；备份失败时中止危险迁移并保留原有备份（B5）
        if let Err(err) = conn.execute("VACUUM INTO ?1", [backup_tmp.to_string_lossy()]) {
            let _ = std::fs::remove_file(&backup_tmp);
            return Err(AppError::msg(format!(
                "数据库迁移前创建一致性备份失败，已中止迁移以保护历史数据：{err}"
            )));
        }
        if let Err(err) = std::fs::rename(&backup_tmp, &backup) {
            let _ = std::fs::remove_file(&backup_tmp);
            return Err(AppError::msg(format!(
                "数据库迁移前保存备份快照失败，已中止迁移以保护历史数据：{err}"
            )));
        }
    }

    for (version, sql) in pending {
        let tx = conn.unchecked_transaction()?;
        if *version == 21 {
            ensure_sr_frames_v21_columns(&tx)?;
        }
        if *version == 22 {
            for (name, definition) in [("revision", "INTEGER NOT NULL DEFAULT 1"), ("appearance_json", "TEXT")] {
                let exists: bool = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM pragma_table_info('notes') WHERE name = ?1)",
                    [name], |row| row.get(0),
                )?;
                if !exists {
                    tx.execute_batch(&format!("ALTER TABLE notes ADD COLUMN {name} {definition}"))?;
                }
            }
        }
        if *version == 25 {
            ensure_ocr_records_v25_columns(&tx)?;
        }
        tx.execute_batch(sql)?;
        if *version == 14 {
            screen_record::rebuild_frames_fts(&tx)?;
        }
        tx.execute(
            "INSERT INTO schema_version(version, applied_at) VALUES (?1, ?2)",
            params![version, now_ms()],
        )?;
        tx.commit()?;
        tracing::info!(version, "已应用数据库迁移");
    }
    Ok(())
}

/// 返回 SQLite 当前跨全部连接已分配的堆内存总字节数（O(1)、无锁）。
pub fn sqlite_memory_bytes() -> u64 {
    // SAFETY: `sqlite3_memory_used` 是 SQLite 官方线程安全只读统计接口，返回当前全局堆分配字节数。
    let used = unsafe { rusqlite::ffi::sqlite3_memory_used() };
    used.max(0) as u64
}

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// 往 contentless FTS 表写一行（先删后插，等价于 upsert）。
pub(crate) fn fts_upsert(conn: &Connection, table: &str, rowid: i64, text: &str) -> AppResult<()> {
    conn.execute(&format!("DELETE FROM {table} WHERE rowid = ?1"), [rowid])?;
    let tokens = tokenize::index_tokens(text);
    if !tokens.trim().is_empty() {
        conn.execute(
            &format!("INSERT INTO {table}(rowid, tokens) VALUES (?1, ?2)"),
            params![rowid, tokens],
        )?;
    }
    Ok(())
}

pub(crate) fn fts_delete(conn: &Connection, table: &str, rowid: i64) -> AppResult<()> {
    conn.execute(&format!("DELETE FROM {table} WHERE rowid = ?1"), [rowid])?;
    Ok(())
}

pub(crate) fn kv_get(conn: &Connection, key: &str) -> AppResult<Option<String>> {
    Ok(conn
        .query_row("SELECT value FROM kv WHERE key = ?1", [key], |r| r.get(0))
        .optional()?)
}

pub(crate) fn kv_set(conn: &Connection, key: &str, value: &str) -> AppResult<()> {
    conn.execute(
        "INSERT INTO kv(key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn corrupt_db_classifier_ignores_busy_and_io_errors() {
        let corrupt = AppError::Db(rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CORRUPT),
            None,
        ));
        let not_db = AppError::Db(rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_NOTADB),
            None,
        ));
        let busy = AppError::Db(rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_BUSY),
            None,
        ));
        let io_err = AppError::Io(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "locked",
        ));

        assert!(is_corrupt_db_error(&corrupt));
        assert!(is_corrupt_db_error(&not_db));
        assert!(!is_corrupt_db_error(&busy));
        assert!(!is_corrupt_db_error(&io_err));
    }

    #[test]
    fn quarantine_moves_db_with_wal_and_shm_together() {
        let dir = std::env::temp_dir().join(format!(
            "clipflow-db-quarantine-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("chenocr.db");
        let wal = dir.join("chenocr.db-wal");
        let shm = dir.join("chenocr.db-shm");
        std::fs::write(&db, b"corrupt").unwrap();
        std::fs::write(&wal, b"wal").unwrap();
        std::fs::write(&shm, b"shm").unwrap();

        quarantine_corrupt_db_files(&db, "20261212").unwrap();
        assert!(!db.exists());
        assert!(!wal.exists());
        assert!(!shm.exists());
        assert!(dir.join("chenocr.db.broken.20261212").exists());
        assert!(dir.join("chenocr.db.broken.20261212-wal").exists());
        assert!(dir.join("chenocr.db.broken.20261212-shm").exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn quarantine_rolls_back_main_db_when_sidecar_rename_fails() {
        let dir = std::env::temp_dir().join(format!(
            "clipflow-db-quarantine-rb-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("chenocr.db");
        let wal = dir.join("chenocr.db-wal");
        std::fs::write(&db, b"corrupt").unwrap();
        std::fs::write(&wal, b"wal").unwrap();
        // 预先在目标位置创建一个非空目录，强制 wal 的 rename 失败
        let blocking_dst = dir.join("chenocr.db.broken.20261212-wal");
        std::fs::create_dir_all(blocking_dst.join("blocker")).unwrap();

        let res = quarantine_corrupt_db_files(&db, "20261212");
        assert!(res.is_err(), "sidecar failure must fail quarantine");
        assert!(db.exists(), "main db must be rolled back to original path");
        assert!(wal.exists(), "wal must remain intact");
        assert!(
            !quarantine_marker_path(&db).exists(),
            "marker should be cleared after clean rollback"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn db_open_refuses_to_create_empty_db_when_quarantine_marker_or_orphan_wal_exists() {
        let dir = std::env::temp_dir().join(format!(
            "clipflow-db-open-guard-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("chenocr.db");

        // 场景 1：存在未完成的隔离状态标记
        let marker = quarantine_marker_path(&db_path);
        std::fs::write(&marker, b"tag=20261212\n").unwrap();
        assert!(
            Db::open(&db_path).is_err(),
            "Db::open must refuse when quarantine marker is present"
        );
        assert!(!db_path.exists(), "Db::open must not create an empty DB");
        let _ = std::fs::remove_file(&marker);

        // 场景 2：主库缺失但存在孤儿 -wal 文件
        let wal = dir.join("chenocr.db-wal");
        std::fs::write(&wal, b"orphan wal").unwrap();
        assert!(
            Db::open(&db_path).is_err(),
            "Db::open must refuse when main db is missing but orphan wal exists"
        );
        assert!(!db_path.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stage6_legacy_v10_db_upgrades_to_v22_preserving_data_and_stage3_to_5_indexes() {
        let dir = std::env::temp_dir().join(format!(
            "dato-ocr-s6-v10-upgrade-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("legacy_v10.db");

        // 1. 构造真实磁盘上的旧版 v10 数据库并写入历史 screen_record 数据
        let day_key = "2026-12-10";
        let (day_start, _) = screen_record::local_day_bounds(day_key).unwrap();
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE IF NOT EXISTS schema_version (
                    version INTEGER PRIMARY KEY,
                    applied_at INTEGER NOT NULL
                );",
            )
            .unwrap();
            for (ver, sql) in MIGRATIONS.iter().filter(|(v, _)| *v <= 10) {
                conn.execute_batch(sql).unwrap();
                conn.execute(
                    "INSERT INTO schema_version (version, applied_at) VALUES (?1, ?2)",
                    params![ver, now_ms()],
                )
                .unwrap();
            }
            conn.execute(
                "INSERT INTO sr_apps (id, exe_key, display_name, default_stage, privacy_mode, updated_at)
                 VALUES (1, 'code.exe', 'VS Code', 'flow', 'capture', ?1)",
                [day_start],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO sr_sessions (start_ms, end_ms, app_id, stage, source, keystrokes, brief_glance)
                 VALUES (?1, ?2, 1, 'flow', 'auto', 120, 0)",
                params![day_start + 3_600_000, day_start + 5_400_000],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO sr_frames (ts_ms, session_id, app_id, rel_path, width, height, bytes, dhash_hex, ocr_text, kpm)
                 VALUES (?1, 1, 1, 'screen_record/frames/2026-12-10/legacy.webp', 1920, 1080, 42000, 'abcd', 'legacy screen text', 80)",
                [day_start + 4_000_000],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO sr_frames_fts (rowid, tokens) VALUES (1, 'legacy screen text vscode')",
                [],
            )
            .unwrap();
        }

        // 2. 通过生产 Db::open 自动从 v10 连续升级到 v20，校验零数据丢失与全套索引就位
        let db = Db::open(&db_path).expect("v10 legacy DB must upgrade cleanly to v20");
        db.with(|c| {
            let max_ver: i64 =
                c.query_row("SELECT MAX(version) FROM schema_version", [], |r| r.get(0))?;
            assert_eq!(max_ver, MIGRATIONS.last().unwrap().0);

            for expected_view in [
                "v_companion_meta_v1",
                "v_companion_apps_v1",
                "v_companion_screen_sessions_v1",
            ] {
                let exists: i64 = c.query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'view' AND name = ?1",
                    [expected_view],
                    |r| r.get(0),
                )?;
                assert_eq!(exists, 1, "expected upgraded view {expected_view}");
            }

            for expected_idx in [
                "idx_sr_sessions_end_ms",
                "idx_sr_sessions_end_start_stage",
                "idx_sr_companion_end_ms",
                "idx_sr_media_spans_end_ms",
                "idx_sr_frames_ts_maint_cover",
                "idx_sr_frames_ocr_status_ts",
            ] {
                let exists: i64 = c.query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = ?1",
                    [expected_idx],
                    |r| r.get(0),
                )?;
                assert_eq!(exists, 1, "expected upgraded index {expected_idx}");
            }

            let has_ocr_thumb: bool = c.query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('ocr_records') WHERE name = 'thumb_path')",
                [],
                |r| r.get(0),
            )?;
            assert!(has_ocr_thumb, "migration 25 must add ocr_records.thumb_path");
            // 再次调用应保持幂等
            ensure_ocr_records_v25_columns(c)?;

            let day = screen_record::query_day_overview(c, day_key)?;
            assert_eq!(day.totals.flow_ms, 1_800_000);
            assert_eq!(day.frame_count, 1);

            let page = screen_record::query_day_frames_page(c, day_key, None, "all", true, 240, 0)?;
            assert_eq!(page.matched_count, 1);
            assert_eq!(page.frames[0].rel_path, "screen_record/frames/2026-12-10/legacy.webp");
            assert!(!page.frames[0].starred);
            assert_eq!(page.frames[0].ocr_status, "legacy");

            let wk = screen_record::query_week_overview(c, day_key)?;
            assert_eq!(wk.top_apps.len(), 1);
            assert_eq!(wk.top_apps[0].duration_ms, 1_800_000);
            assert_eq!(wk.sankey_total_ms, 1_800_000);
            Ok(())
        })
        .unwrap();

        drop(db);

        // 3. 验证迁移前自动生成的 `VACUUM INTO` 备份文件存在、版本为 v10、完整性为 ok，且在临时副本恢复后历史记录与原始 OCR 完全一致（Stage 6 B2）
        let backup_path = db_path.with_extension("db.bak.v10");
        assert!(
            backup_path.exists(),
            "pre-upgrade backup {} must exist after v10 -> v20 migration",
            backup_path.display()
        );
        {
            let bak_conn = Connection::open(&backup_path).expect("backup DB must open cleanly");
            let bak_ver: i64 = bak_conn
                .query_row("SELECT MAX(version) FROM schema_version", [], |r| r.get(0))
                .unwrap();
            assert_eq!(bak_ver, 10, "pre-upgrade backup schema_version must be 10");
            let integrity: String = bak_conn
                .query_row("PRAGMA integrity_check", [], |r| r.get(0))
                .unwrap();
            assert_eq!(integrity, "ok", "backup integrity_check must return ok");
        }

        // 将备份恢复至独立临时副本，验证历史应用、会话、帧记录及原始 OCR 文本与升级前一致
        let restored_path = dir.join("restored_v10.db");
        std::fs::copy(&backup_path, &restored_path).unwrap();
        {
            let res_conn = Connection::open(&restored_path).expect("restored copy must open cleanly");
            let app_row: (String, String, String) = res_conn
                .query_row(
                    "SELECT exe_key, display_name, privacy_mode FROM sr_apps WHERE id = 1",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .unwrap();
            assert_eq!(
                app_row,
                ("code.exe".to_string(), "VS Code".to_string(), "capture".to_string())
            );
            let sess_row: (i64, i64, String, i64) = res_conn
                .query_row(
                    "SELECT start_ms, end_ms, stage, keystrokes FROM sr_sessions WHERE app_id = 1",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .unwrap();
            assert_eq!(
                sess_row,
                (
                    day_start + 3_600_000,
                    day_start + 5_400_000,
                    "flow".to_string(),
                    120
                )
            );
            let frame_row: (String, String, i64) = res_conn
                .query_row(
                    "SELECT rel_path, ocr_text, bytes FROM sr_frames WHERE app_id = 1",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .unwrap();
            assert_eq!(
                frame_row,
                (
                    "screen_record/frames/2026-12-10/legacy.webp".to_string(),
                    "legacy screen text".to_string(),
                    42000
                )
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn wal_read_write_split_serves_reads_and_blocks_writes() {
        let dir = std::env::temp_dir().join(format!("clipflow-wal-rw-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("test.db");

        {
            let db = Db::open(&db_path).unwrap();
            assert!(db.read_conn.is_some(), "file-backed WAL db should open read_conn");
            db.kv_set("wal_split_probe", "ok").unwrap();
            assert_eq!(db.kv_get("wal_split_probe").unwrap().as_deref(), Some("ok"));

            // 只读连接应拒绝写语句（PRAGMA query_only = ON）
            let write_attempt = db.with_read(|c| {
                c.execute(
                    "INSERT INTO kv(key, value) VALUES ('forbidden', '1')",
                    [],
                )?;
                Ok(())
            });
            assert!(write_attempt.is_err());

            db.trim_memory();
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn companion_readonly_views_v1_expose_stable_contract() {
        let db = Db::open_in_memory().unwrap();
        let (ver, name): (i64, String) = db
            .with_read(|c| {
                Ok(c.query_row(
                    "SELECT contract_version, contract_name FROM v_companion_meta_v1",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?)
            })
            .unwrap();
        assert_eq!(ver, 1);
        assert_eq!(name, "clipflow-companion-v1");

        db.with(|c| {
            c.execute(
                "INSERT INTO sr_apps (id, exe_key, display_name, default_stage, privacy_mode, updated_at)
                 VALUES (1, 'code.exe', 'VS Code', 'flow', 'capture', 1000)",
                [],
            )?;
            c.execute(
                "INSERT INTO sr_title_dict (id, app_id, raw_title, subwindow_name, domain, git_repo)
                 VALUES (1, 1, 'lib.rs - ClipFlow', 'lib.rs', NULL, 'ClipFlow')",
                [],
            )?;
            c.execute(
                "INSERT INTO sr_sessions (id, start_ms, end_ms, app_id, title_id, stage, source, keystrokes)
                 VALUES (1, 1000, 61000, 1, 1, 'flow', 'auto', 42)",
                [],
            )?;
            Ok(())
        })
        .unwrap();

        let row: (i64, String, String, Option<String>, String, i64) = db
            .with_read(|c| {
                Ok(c.query_row(
                    "SELECT session_id, exe_key, display_name, git_repo, stage, keystrokes
                     FROM v_companion_screen_sessions_v1
                     WHERE start_ms >= 0 AND end_ms <= 120000",
                    [],
                    |r| {
                        Ok((
                            r.get(0)?,
                            r.get(1)?,
                            r.get(2)?,
                            r.get(3)?,
                            r.get(4)?,
                            r.get(5)?,
                        ))
                    },
                )?)
            })
            .unwrap();
        assert_eq!(
            row,
            (
                1,
                "code.exe".to_string(),
                "VS Code".to_string(),
                Some("ClipFlow".to_string()),
                "flow".to_string(),
                42
            )
        );

        let app_row: (i64, String, String) = db
            .with_read(|c| {
                Ok(c.query_row(
                    "SELECT app_id, exe_key, display_name FROM v_companion_apps_v1 WHERE app_id = 1",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )?)
            })
            .unwrap();
        assert_eq!(app_row, (1, "code.exe".to_string(), "VS Code".to_string()));

        let plan: Vec<String> = db
            .with_read(|c| {
                let mut stmt = c.prepare(
                    "EXPLAIN QUERY PLAN
                     SELECT session_id, stage FROM v_companion_screen_sessions_v1
                     WHERE start_ms >= 0 AND start_ms < 120000",
                )?;
                let rows = stmt
                    .query_map([], |r| r.get::<_, String>(3))?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            })
            .unwrap();
        assert!(
            plan.iter()
                .any(|p| p.contains("SEARCH") && p.contains("idx_sr_sessions_time")),
            "expected companion view query to push down as index SEARCH on idx_sr_sessions_time, got: {plan:?}"
        );
    }
}
