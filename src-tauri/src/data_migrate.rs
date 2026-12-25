//! 安全可视化的数据目录迁移与「直接使用已有数据」切换。
//!
//! 单飞防重入流水线：`inspect` → `preparing` → `database` (`VACUUM INTO`) →
//! `files`（同卷原子重命名含逆序回滚 / 跨卷 256KB 流式复制含 100ms 节流进度）→
//! `verifying`（`PRAGMA quick_check` + 关键目录计数 + 最新截图抽检）→ `restarting`。

use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::cleanup::{dir_size, path_is_within, recursive_file_count};
use crate::error::{AppError, AppResult};
use crate::events;
use crate::paths::{self, IGNORED_RUNTIME_ENTRIES};
use crate::state::state;
use crate::storage::Db;

const SPACE_MARGIN_BYTES: u64 = 200 * 1024 * 1024;
const COPY_BUF_BYTES: usize = 256 * 1024;
const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);
const CRITICAL_DIRS: &[&str] = &["screenshots", "clipboard", "notes", "ocr", "screen_record"];
const SKIP_DB_FILES: &[&str] = &["chenocr.db", "chenocr.db-wal", "chenocr.db-shm", "chenocr.db.quarantine.inprogress"];
const SKIP_SIZE_DB_FILES: &[&str] = &["chenocr.db-shm", "chenocr.db.quarantine.inprogress"];
const QUARANTINE_MARKER: &str = "chenocr.db.quarantine.inprogress";

static MIGRATING: AtomicBool = AtomicBool::new(false);

struct MigrationGuard(bool);
impl MigrationGuard {
    fn acquire() -> AppResult<Self> {
        if MIGRATING.swap(true, Ordering::SeqCst) {
            return Err(AppError::msg("数据目录迁移正在进行中，请稍候"));
        }
        Ok(Self(true))
    }
    fn disarm(&mut self) { self.0 = false; }
}
impl Drop for MigrationGuard {
    fn drop(&mut self) { if self.0 { MIGRATING.store(false, Ordering::SeqCst); } }
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ExistingDataSummary {
    pub bytes: u64,
    pub screenshots_count: u64,
    pub notes_count: u64,
    pub clipboard_count: u64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DataDirInspect {
    pub target_dir: String,
    pub current_dir: String,
    pub default_data_dir: String,
    pub same_volume: bool,
    pub transfer_bytes: u64,
    pub available_bytes: Option<u64>,
    pub has_enough_space: bool,
    pub existing_clipflow_data: bool,
    pub existing_non_empty: bool,
    pub existing_summary: Option<ExistingDataSummary>,
    pub error: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DataMigrationProgress {
    pub stage: String,
    pub copied_bytes: u64,
    pub total_bytes: u64,
    pub copied_files: u64,
    pub total_files: u64,
    pub current_item: Option<String>,
    pub message: Option<String>,
}

impl DataMigrationProgress {
    fn new(stage: &str, copied_bytes: u64, total_bytes: u64, copied_files: u64, total_files: u64) -> Self {
        Self { stage: stage.into(), copied_bytes, total_bytes, copied_files, total_files, current_item: None, message: None }
    }
    fn item(mut self, item: Option<String>) -> Self { self.current_item = item; self }
    fn msg(mut self, message: impl Into<String>) -> Self { self.message = Some(message.into()); self }
}

fn name_in(name: &std::ffi::OsStr, list: &[&str]) -> bool {
    name.to_str().is_some_and(|s| list.iter().any(|item| s.eq_ignore_ascii_case(item)))
}

fn volume_key(path: &Path) -> Option<String> {
    let stripped = paths::strip_verbatim_path(path.to_path_buf());
    let mut comps = stripped.components();
    match comps.next()? {
        Component::Prefix(p) => Some(p.as_os_str().to_string_lossy().to_ascii_lowercase()),
        Component::RootDir => {
            if let Some(Component::Normal(first)) = comps.next() {
                if first == "Volumes" {
                    if let Some(Component::Normal(vol)) = comps.next() {
                        return Some(format!("/Volumes/{}", vol.to_string_lossy()));
                    }
                }
            }
            Some("/".into())
        }
        _ => None,
    }
}

pub(crate) fn is_same_volume(a: &Path, b: &Path) -> bool {
    if a.is_absolute() && b.is_absolute() {
        let (anc_a, anc_b) = (nearest_existing_ancestor(a), nearest_existing_ancestor(b));
        if let (Some(va), Some(vb)) = (crate::platform::volume_id(&anc_a), crate::platform::volume_id(&anc_b)) {
            return va == vb;
        }
    }
    matches!((volume_key(a), volume_key(b)), (Some(va), Some(vb)) if va == vb)
}

fn nearest_existing_ancestor(path: &Path) -> PathBuf {
    path.ancestors().find(|a| a.exists()).unwrap_or(path).to_path_buf()
}

fn data_transfer_size(dir: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(dir) else { return 0 };
    entries
        .flatten()
        .filter(|e| !name_in(&e.file_name(), IGNORED_RUNTIME_ENTRIES) && !name_in(&e.file_name(), SKIP_SIZE_DB_FILES))
        .map(|e| {
            let Ok(ft) = e.file_type() else { return 0 };
            if ft.is_symlink() {
                tracing::warn!(path = %e.path().display(), "估算迁移大小跳过符号链接/联接点");
                return 0;
            }
            if ft.is_dir() { dir_size(&e.path()) } else { e.metadata().map(|m| m.len()).unwrap_or(0) }
        })
        .sum()
}

fn check_not_quarantined(target: &Path) -> Result<(), String> {
    if target.join(QUARANTINE_MARKER).exists() {
        return Err("目标目录存在未完成的数据库损坏隔离标记，请勿直接使用".into());
    }
    Ok(())
}

fn probe_writable(target: &Path) -> Result<(), String> {
    let dir = if target.is_dir() { target.to_path_buf() } else { nearest_existing_ancestor(target) };
    if !dir.is_dir() { return Err(format!("目标路径不可访问：{}", target.display())); }
    let probe = dir.join(format!(".clipflow-probe-{}", uuid::Uuid::new_v4().simple()));
    std::fs::write(&probe, b"ok").map_err(|e| format!("{} 没有写入权限：{e}", dir.display()))?;
    let _ = std::fs::remove_file(&probe);
    Ok(())
}

fn open_ro(db_path: &Path) -> rusqlite::Result<Connection> {
    Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)
}

fn is_wal_ro_error(err: &rusqlite::Error) -> bool {
    matches!(err, rusqlite::Error::SqliteFailure(e, _) if matches!(e.code, rusqlite::ErrorCode::CannotOpen | rusqlite::ErrorCode::ReadOnly | rusqlite::ErrorCode::SystemIoFailure))
}

fn with_inspect_conn<T, F: FnMut(&Connection) -> rusqlite::Result<T>>(db_path: &Path, mut op: F) -> rusqlite::Result<T> {
    match open_ro(db_path).and_then(|conn| op(&conn)) {
        Ok(val) => Ok(val),
        Err(err) if is_wal_ro_error(&err) && db_path.parent().is_some_and(|p| probe_writable(p).is_ok()) => {
            let conn = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
            op(&conn)
        }
        Err(err) => Err(err),
    }
}

fn count_table_ro(conn: &Connection, table: &str) -> u64 {
    conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get::<_, i64>(0))
        .map(|n| n.max(0) as u64)
        .unwrap_or(0)
}

fn read_existing_summary(target: &Path) -> Option<ExistingDataSummary> {
    let db_path = target.join("chenocr.db");
    let (screenshots_count, notes_count, clipboard_count) = with_inspect_conn(&db_path, |conn| {
        let _ = conn.query_row("SELECT 1 FROM sqlite_master LIMIT 1", [], |r| r.get::<_, i64>(0)).optional()?;
        Ok((count_table_ro(conn, "screenshots"), count_table_ro(conn, "notes"), count_table_ro(conn, "clipboard_items")))
    }).ok()?;
    Some(ExistingDataSummary { bytes: data_transfer_size(target), screenshots_count, notes_count, clipboard_count })
}

fn verify_db_quick_check(db_path: &Path) -> AppResult<()> {
    let results = with_inspect_conn(db_path, |conn| {
        let mut stmt = conn.prepare("PRAGMA quick_check;")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        rows.collect::<rusqlite::Result<Vec<String>>>()
    }).map_err(|e| AppError::msg(format!("目标数据库打开或校验失败：{e}")))?;
    if results.is_empty() || !results.iter().all(|r| r.eq_ignore_ascii_case("ok")) {
        return Err(AppError::msg(format!("目标数据库完整性校验未通过：{}", results.join("; "))));
    }
    Ok(())
}

fn query_latest_screenshot_rel(db_path: &Path) -> Option<PathBuf> {
    let conn = open_ro(db_path).ok()?;
    let rel: Option<String> = conn
        .query_row("SELECT file_path FROM screenshots ORDER BY id DESC LIMIT 1", [], |r| r.get(0))
        .optional().ok().flatten();
    rel.map(|r| Path::new(&r).components().filter(|c| matches!(c, Component::Normal(_))).collect())
        .filter(|p: &PathBuf| !p.as_os_str().is_empty())
}

pub fn inspect(app: &AppHandle, dir: Option<&Path>) -> DataDirInspect {
    let st = state(app);
    let current = paths::strip_verbatim_path(st.paths.root().to_path_buf());
    let target = paths::resolve_move_target(&st.paths, dir);
    let target_abs = target.is_absolute();
    let mut error = if !target_abs {
        Some("目标目录必须是完整的绝对路径".into())
    } else if paths::same_path(&target, &current) {
        Some("数据已经在这个位置了".into())
    } else if path_is_within(&target, &current) {
        Some("不能放到现在的数据目录里面".into())
    } else if path_is_within(&current, &target) {
        Some("不能放到现在数据目录的上一级".into())
    } else { None };

    let same_volume = target_abs && is_same_volume(&current, &target);
    let transfer_bytes = data_transfer_size(&current);
    let available_bytes = target_abs.then(|| crate::platform::available_disk_bytes(&nearest_existing_ancestor(&target))).flatten();
    let existing_clipflow_data = target_abs && paths::has_existing_clipflow_data(&target);
    let existing_summary = existing_clipflow_data.then(|| read_existing_summary(&target)).flatten();
    let existing_non_empty = target_abs && !existing_clipflow_data && paths::has_non_runtime_entries(&target);
    let has_enough_space = existing_clipflow_data || same_volume
        || available_bytes.map_or(true, |free| free >= transfer_bytes.saturating_add(SPACE_MARGIN_BYTES));

    if error.is_none() { error = check_not_quarantined(&target).err(); }
    if error.is_none() && !existing_non_empty { error = probe_writable(&target).err(); }

    DataDirInspect {
        target_dir: target.display().to_string(),
        current_dir: current.display().to_string(),
        default_data_dir: st.paths.default_root.display().to_string(),
        same_volume, transfer_bytes, available_bytes, has_enough_space,
        existing_clipflow_data, existing_non_empty, existing_summary, error,
    }
}

struct MigrationArtifact { moved: Vec<(PathBuf, PathBuf)>, staged: Vec<PathBuf> }

fn remove_staged_entries(staged: &[PathBuf]) {
    for p in staged.iter().rev() {
        let Ok(meta) = std::fs::symlink_metadata(p) else { continue };
        if meta.file_type().is_symlink() {
            let _ = std::fs::remove_file(p).or_else(|_| std::fs::remove_dir(p));
        } else if meta.is_dir() {
            let _ = std::fs::remove_dir_all(p);
        } else {
            let _ = std::fs::remove_file(p);
        }
    }
}

fn rollback_same_volume(
    moved: Vec<(PathBuf, PathBuf)>, staged: &[PathBuf], target: &Path, default_root: &Path, target_existed: bool,
) -> Option<String> {
    let mut all_restored = true;
    for (orig_src, moved_dst) in moved.into_iter().rev() {
        let mut restored = false;
        for attempt in 0..5 {
            match std::fs::rename(&moved_dst, &orig_src) {
                Ok(()) => { restored = true; break; }
                Err(err) if attempt + 1 < 5 => {
                    tracing::warn!(from = %moved_dst.display(), to = %orig_src.display(), attempt = attempt + 1, "回滚重命名重试：{err}");
                    std::thread::sleep(Duration::from_millis(150));
                }
                Err(err) => tracing::error!(from = %moved_dst.display(), to = %orig_src.display(), "回滚迁移目录失败：{err}"),
            }
        }
        all_restored &= restored;
    }
    if !all_restored {
        let staged_db = target.join("chenocr.db");
        if staged.iter().any(|p| paths::same_path(p, &staged_db)) { let _ = std::fs::remove_file(&staged_db); }
        let note = format!("部分目录未能自动回滚，未恢复的数据已保留在：{}", target.display());
        tracing::error!("{note}");
        return Some(note);
    }
    if target_existed || paths::same_path(target, default_root) { remove_staged_entries(staged); } else { paths::remove_old_data_dir(target, default_root); }
    None
}

fn rollback_target(
    same_volume: bool, moved: Vec<(PathBuf, PathBuf)>, staged: &[PathBuf], target: &Path, default_root: &Path, target_existed: bool,
) -> Option<String> {
    if same_volume {
        rollback_same_volume(moved, staged, target, default_root, target_existed)
    } else if target_existed || paths::same_path(target, default_root) {
        remove_staged_entries(staged);
        None
    } else {
        paths::remove_old_data_dir(target, default_root);
        None
    }
}

fn append_rollback_note(err: AppError, note: Option<String>) -> AppError {
    match note { Some(n) => AppError::msg(format!("{err}（{n}）")), None => err }
}

struct CopyTracker<'a, F> {
    copied_bytes: u64,
    total_bytes: u64,
    copied_files: u64,
    total_files: u64,
    last_emit: Instant,
    on_progress: &'a mut F,
}

impl<'a, F: FnMut(DataMigrationProgress)> CopyTracker<'a, F> {
    fn emit(&mut self, item: Option<String>, force: bool) {
        if force || self.last_emit.elapsed() >= PROGRESS_INTERVAL {
            self.last_emit = Instant::now();
            (self.on_progress)(DataMigrationProgress::new("files", self.copied_bytes, self.total_bytes, self.copied_files, self.total_files).item(item));
        }
    }
}

fn copy_file_streaming<F: FnMut(DataMigrationProgress)>(
    src: &Path, dst: &Path, label: &str, is_logs: bool, buf: &mut [u8], tracker: &mut CopyTracker<'_, F>,
) -> AppResult<()> {
    let mut reader = match File::open(src) {
        Ok(f) => f,
        Err(err) if is_logs => { tracing::warn!(path = %src.display(), "跳过被占用的日志文件：{err}"); return Ok(()); }
        Err(err) => return Err(AppError::msg(format!("读取文件失败 {}：{err}", src.display()))),
    };
    if let Some(parent) = dst.parent() { std::fs::create_dir_all(parent)?; }
    let mut writer = File::create(dst).map_err(|e| AppError::msg(format!("创建目标文件失败 {}：{e}", dst.display())))?;
    loop {
        let n = match reader.read(buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(err) if is_logs => { tracing::warn!(path = %src.display(), "日志读取中断，跳过：{err}"); let _ = std::fs::remove_file(dst); return Ok(()); }
            Err(err) => return Err(AppError::msg(format!("复制读取失败 {}：{err}", src.display()))),
        };
        writer.write_all(&buf[..n]).map_err(|e| AppError::msg(format!("写入目标文件失败 {}：{e}", dst.display())))?;
        tracker.copied_bytes = tracker.copied_bytes.saturating_add(n as u64);
        tracker.emit(Some(label.to_string()), false);
    }
    tracker.copied_files = tracker.copied_files.saturating_add(1);
    tracker.emit(Some(label.to_string()), false);
    Ok(())
}

fn copy_dir_streaming<F: FnMut(DataMigrationProgress)>(
    src: &Path, dst: &Path, prefix: &str, is_logs: bool, buf: &mut [u8], tracker: &mut CopyTracker<'_, F>,
) -> AppResult<()> {
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src).map_err(|e| AppError::msg(format!("读取目录失败 {}：{e}", src.display())))? {
        let entry = entry?;
        let ft = entry.file_type()?;
        if ft.is_symlink() {
            tracing::warn!(path = %entry.path().display(), "迁移复制跳过符号链接/联接点");
            continue;
        }
        let name = entry.file_name();
        let label = if prefix.is_empty() { name.to_string_lossy().into_owned() } else { format!("{prefix}/{}", name.to_string_lossy()) };
        if ft.is_dir() {
            copy_dir_streaming(&entry.path(), &dst.join(&name), &label, is_logs, buf, tracker)?;
        } else if ft.is_file() {
            copy_file_streaming(&entry.path(), &dst.join(&name), &label, is_logs, buf, tracker)?;
        }
    }
    Ok(())
}

fn verify_migrated_target(target: &Path, expected_counts: &HashMap<&'static str, u64>, expected_latest_shot: Option<&Path>) -> AppResult<()> {
    verify_db_quick_check(&target.join("chenocr.db"))?;
    for (&dir_name, &expected) in expected_counts {
        if expected == 0 { continue; }
        let dir = target.join(dir_name);
        if !dir.is_dir() { return Err(AppError::msg(format!("迁移校验失败：缺少目录 {dir_name}"))); }
        let actual = recursive_file_count(&dir);
        if actual < expected {
            return Err(AppError::msg(format!("迁移校验失败：目录 {dir_name} 文件数不完整（预期 {expected}，实际 {actual}）")));
        }
    }
    if let Some(rel) = expected_latest_shot {
        if !target.join(rel).is_file() {
            return Err(AppError::msg(format!("迁移校验失败：最新截图文件缺失（{}）", rel.display())));
        }
    }
    Ok(())
}

fn migrate_core<F: FnMut(DataMigrationProgress)>(
    db: &Db, current: &Path, target: &Path, default_root: &Path, same_volume: bool, target_existed: bool, mut on_progress: F,
) -> AppResult<MigrationArtifact> {
    std::fs::create_dir_all(target).map_err(|e| AppError::msg(format!("创建目标目录失败 {}：{e}", target.display())))?;
    probe_writable(target).map_err(AppError::msg)?;
    let total_bytes = data_transfer_size(current);
    on_progress(DataMigrationProgress::new("database", 0, total_bytes, 0, 0).item(Some("chenocr.db".into())));

    let target_db = target.join("chenocr.db");
    let mut staged = vec![target_db.clone()];
    let vacuum_res = db.with(|c| {
        let _ = c.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
        c.execute("VACUUM INTO ?1", [target_db.to_string_lossy().as_ref()])?;
        Ok(())
    });
    if let Err(err) = vacuum_res {
        let note = rollback_target(false, Vec::new(), &staged, target, default_root, target_existed);
        return Err(append_rollback_note(AppError::msg(format!("导出数据库快照失败：{err}")), note));
    }
    let db_bytes = std::fs::metadata(&target_db).map(|m| m.len()).unwrap_or(0);
    let dir_iter = match std::fs::read_dir(current) {
        Ok(it) => it,
        Err(err) => {
            let note = rollback_target(false, Vec::new(), &staged, target, default_root, target_existed);
            return Err(append_rollback_note(AppError::msg(format!("读取当前数据目录失败：{err}")), note));
        }
    };
    let mut entries = Vec::new();
    let (mut total_files, mut entry_bytes) = (1u64, db_bytes);
    for entry in dir_iter.flatten() {
        let name = entry.file_name();
        if name_in(&name, IGNORED_RUNTIME_ENTRIES) || name_in(&name, SKIP_DB_FILES) { continue; }
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_symlink() {
            tracing::warn!(path = %entry.path().display(), "迁移跳过符号链接/联接点");
            continue;
        }
        let is_dir = ft.is_dir();
        if !is_dir && !ft.is_file() { continue; }
        let path = entry.path();
        let bytes = if is_dir { dir_size(&path) } else { entry.metadata().map(|m| m.len()).unwrap_or(0) };
        let files = if is_dir { recursive_file_count(&path) } else { 1 };
        total_files = total_files.saturating_add(files);
        entry_bytes = entry_bytes.saturating_add(bytes);
        entries.push((name, path, is_dir, bytes, files));
    }
    let total_bytes = total_bytes.max(entry_bytes);
    let expected_counts: HashMap<&'static str, u64> = CRITICAL_DIRS
        .iter()
        .map(|&d| (d, if current.join(d).is_dir() { recursive_file_count(&current.join(d)) } else { 0 }))
        .collect();
    let expected_latest_shot = query_latest_screenshot_rel(&target_db).filter(|rel| current.join(rel).is_file());

    let mut moved: Vec<(PathBuf, PathBuf)> = Vec::new();
    let mut tracker = CopyTracker {
        copied_bytes: db_bytes, total_bytes, copied_files: 1, total_files,
        last_emit: Instant::now().checked_sub(PROGRESS_INTERVAL).unwrap_or_else(Instant::now),
        on_progress: &mut on_progress,
    };
    tracker.emit(Some("chenocr.db".into()), true);

    let mut buf = vec![0u8; COPY_BUF_BYTES];
    let transfer_res: AppResult<()> = (|| {
        for (name, src, is_dir, bytes, files) in entries {
            let name_str = name.to_string_lossy().into_owned();
            let is_logs = name_str.eq_ignore_ascii_case("logs");
            let dst = target.join(&name);
            if same_volume {
                tracker.emit(Some(name_str.clone()), true);
                match std::fs::rename(&src, &dst) {
                    Ok(()) => {
                        moved.push((src, dst));
                        tracker.copied_bytes = tracker.copied_bytes.saturating_add(bytes);
                        tracker.copied_files = tracker.copied_files.saturating_add(files);
                    }
                    Err(err) if is_logs && is_dir => {
                        tracing::warn!("logs 目录被占用，改用逐文件复制：{err}");
                        staged.push(dst.clone());
                        copy_dir_streaming(&src, &dst, &name_str, true, &mut buf, &mut tracker)?;
                    }
                    Err(err) => return Err(AppError::msg(format!("移动 {name_str} 失败：{err}"))),
                }
            } else {
                staged.push(dst.clone());
                if is_dir { copy_dir_streaming(&src, &dst, &name_str, is_logs, &mut buf, &mut tracker)?; }
                else { copy_file_streaming(&src, &dst, &name_str, is_logs, &mut buf, &mut tracker)?; }
            }
        }
        Ok(())
    })();
    if let Err(err) = transfer_res {
        let note = rollback_target(same_volume, moved, &staged, target, default_root, target_existed);
        return Err(append_rollback_note(err, note));
    }
    tracker.emit(None, true);
    on_progress(DataMigrationProgress::new("verifying", total_bytes, total_bytes, total_files, total_files));
    if let Err(err) = verify_migrated_target(target, &expected_counts, expected_latest_shot.as_deref()) {
        let note = rollback_target(same_volume, moved, &staged, target, default_root, target_existed);
        return Err(append_rollback_note(err, note));
    }
    Ok(MigrationArtifact { moved, staged })
}

fn schedule_restart(app: &AppHandle, delay_ms: u64) {
    let ui = app.clone();
    std::thread::spawn(move || { std::thread::sleep(Duration::from_millis(delay_ms)); ui.restart(); });
}

fn fail_after_prepare(app: &AppHandle, guard: &mut MigrationGuard, total_bytes: u64, err: AppError) -> AppError {
    let msg = format!("{err}；即将自动安全重启恢复原数据目录");
    let _ = app.emit(events::DATA_MIGRATION_PROGRESS, DataMigrationProgress::new("error", 0, total_bytes, 0, 0).msg(msg));
    guard.disarm();
    schedule_restart(app, 1200);
    err
}

pub fn execute(app: &AppHandle, dir: Option<&Path>, mode: &str) -> AppResult<String> {
    let mut guard = MigrationGuard::acquire()?;
    let st = state(app);
    let info = inspect(app, dir);
    let emit = |p: DataMigrationProgress| {
        let _ = app.emit(events::DATA_MIGRATION_PROGRESS, p);
    };

    match mode {
        "use_existing" => {
            if let Some(err) = info.error { return Err(AppError::msg(err)); }
            if !info.existing_clipflow_data { return Err(AppError::msg("目标目录中没有可用的 ClipFlow 数据")); }
            let target = PathBuf::from(&info.target_dir);
            check_not_quarantined(&target).map_err(AppError::msg)?;
            probe_writable(&target).map_err(AppError::msg)?;
            probe_writable(&st.paths.default_root).map_err(AppError::msg)?;
            verify_db_quick_check(&target.join("chenocr.db"))?;
            emit(DataMigrationProgress::new("preparing", 0, 0, 0, 0));
            crate::prepare_restart(app);
            let _ = st.db.with(|c| { let _ = c.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);"); Ok(()) });
            if let Err(err) = paths::write_switch_location(&st.paths, &target, None) {
                return Err(fail_after_prepare(app, &mut guard, 0, err));
            }
            emit(DataMigrationProgress::new("restarting", 0, 0, 0, 0));
            guard.disarm();
            schedule_restart(app, 250);
            Ok(target.display().to_string())
        }
        "migrate" => {
            if let Some(err) = info.error { return Err(AppError::msg(err)); }
            if info.existing_clipflow_data { return Err(AppError::msg("目标目录已有 ClipFlow 数据，请选择直接使用或更换空目录")); }
            if info.existing_non_empty { return Err(AppError::msg("目标目录不为空，请更换一个空文件夹")); }
            if !info.has_enough_space { return Err(AppError::msg("目标磁盘剩余空间不足，无法迁移数据")); }
            let target = PathBuf::from(&info.target_dir);
            let current = paths::strip_verbatim_path(st.paths.root().to_path_buf());
            let target_existed = target.exists();
            probe_writable(&target).map_err(AppError::msg)?;
            probe_writable(&st.paths.default_root).map_err(AppError::msg)?;
            std::fs::create_dir_all(&target).map_err(|e| AppError::msg(format!("创建目标目录失败 {}：{e}", target.display())))?;
            if let Err(e) = probe_writable(&target) {
                if !target_existed { let _ = std::fs::remove_dir(&target); }
                return Err(AppError::msg(e));
            }
            emit(DataMigrationProgress::new("preparing", 0, info.transfer_bytes, 0, 0));
            crate::prepare_restart(app);
            let art = match migrate_core(&st.db, &current, &target, &st.paths.default_root, info.same_volume, target_existed, emit) {
                Ok(art) => art,
                Err(err) => return Err(fail_after_prepare(app, &mut guard, info.transfer_bytes, err)),
            };
            if let Err(err) = paths::write_switch_location(&st.paths, &target, Some(current.clone())) {
                let note = rollback_target(info.same_volume, art.moved, &art.staged, &target, &st.paths.default_root, target_existed);
                return Err(fail_after_prepare(app, &mut guard, info.transfer_bytes, append_rollback_note(err, note)));
            }
            tracing::info!(from = %current.display(), to = %target.display(), same_volume = info.same_volume, "数据目录迁移与校验完成，即将重启");
            emit(DataMigrationProgress::new("restarting", info.transfer_bytes, info.transfer_bytes, 0, 0));
            guard.disarm();
            schedule_restart(app, 250);
            Ok(target.display().to_string())
        }
        other => Err(AppError::msg(format!("未知的数据目录切换模式：{other}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seed_source_dir(src: &Path) -> Db {
        for sub in ["screenshots/2026/12", "clipboard/2026/12", "notes", "temp", "webview"] {
            std::fs::create_dir_all(src.join(sub)).unwrap();
        }
        std::fs::write(src.join("screenshots/2026/12/shot1.png"), b"png-bytes-1234").unwrap();
        std::fs::write(src.join("clipboard/2026/12/clip1.png"), b"clip-bytes").unwrap();
        std::fs::write(src.join("notes/memo.md"), b"hello").unwrap();
        std::fs::write(src.join("settings.json"), b"{\"version\":1}").unwrap();
        std::fs::write(src.join("temp/discard.tmp"), b"temp").unwrap();
        std::fs::write(src.join("webview/lock.dat"), b"cache").unwrap();
        let db = Db::open(&src.join("chenocr.db")).unwrap();
        db.with(|c| {
            c.execute("INSERT INTO screenshots (file_path, thumb_path, width, height, size_bytes, kind, created_at) VALUES ('screenshots/2026/12/shot1.png', 'screenshots/2026/12/shot1.thumb.jpg', 100, 100, 14, 'normal', 1000)", [])?;
            c.execute("INSERT INTO notes (id, body, created_at, updated_at) VALUES ('n1', 'hello', 1000, 1000)", [])?;
            c.execute("INSERT INTO clipboard_items (type, hash, preview, size_bytes, created_at, last_used_at) VALUES ('text', 'h1', 'abc', 3, 1000, 1000)", [])?;
            Ok(())
        }).unwrap();
        db
    }

    #[test]
    fn cross_volume_migration_vacuums_copies_and_verifies() {
        let base = std::env::temp_dir().join(format!("clipflow-mig-cross-{}", uuid::Uuid::new_v4().simple()));
        let (src, dst) = (base.join("src"), base.join("dst"));
        let db = seed_source_dir(&src);
        let mut stages = Vec::new();
        migrate_core(&db, &src, &dst, &src, false, false, |p| stages.push(p.stage)).unwrap();
        assert!(["database", "files", "verifying"].iter().all(|s| stages.iter().any(|x| x == s)));
        assert!(dst.join("chenocr.db").is_file() && !dst.join("chenocr.db-wal").exists());
        assert!(!dst.join("temp").exists() && !dst.join("webview").exists());
        assert_eq!(std::fs::read(dst.join("screenshots/2026/12/shot1.png")).unwrap(), b"png-bytes-1234");
        verify_db_quick_check(&dst.join("chenocr.db")).unwrap();
        let summary = read_existing_summary(&dst).unwrap();
        assert_eq!((summary.screenshots_count, summary.notes_count, summary.clipboard_count), (1, 1, 1));
        assert!(summary.bytes > 0);
        drop(db);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn same_volume_migration_moves_and_rollback_restores_all() {
        let base = std::env::temp_dir().join(format!("clipflow-mig-same-{}", uuid::Uuid::new_v4().simple()));
        let (src, dst) = (base.join("src"), base.join("dst"));
        let db = seed_source_dir(&src);
        let art = migrate_core(&db, &src, &dst, &src, true, false, |_| {}).unwrap();
        assert!(!art.moved.is_empty() && dst.join("screenshots/2026/12/shot1.png").is_file());
        assert!(rollback_same_volume(art.moved, &art.staged, &dst, &src, false).is_none());
        assert!(src.join("screenshots/2026/12/shot1.png").is_file() && src.join("settings.json").is_file() && !dst.exists());
        drop(db);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn rollback_preserves_preexisting_target_and_only_removes_staged() {
        let base = std::env::temp_dir().join(format!("clipflow-mig-preexist-{}", uuid::Uuid::new_v4().simple()));
        let (src, dst) = (base.join("src"), base.join("dst"));
        std::fs::create_dir_all(&dst).unwrap();
        std::fs::write(dst.join("data-location.json"), b"{}").unwrap();
        let db = seed_source_dir(&src);
        let art = migrate_core(&db, &src, &dst, &src, true, true, |_| {}).unwrap();
        assert!(rollback_same_volume(art.moved, &art.staged, &dst, &src, true).is_none());
        assert!(dst.is_dir() && dst.join("data-location.json").is_file() && !dst.join("chenocr.db").exists());
        assert!(src.join("screenshots/2026/12/shot1.png").is_file());
        drop(db);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn transfer_size_includes_wal_and_quarantine_is_rejected() {
        let dir = std::env::temp_dir().join(format!("clipflow-mig-wal-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("chenocr.db"), vec![0u8; 100]).unwrap();
        std::fs::write(dir.join("chenocr.db-wal"), vec![0u8; 40]).unwrap();
        std::fs::write(dir.join("chenocr.db-shm"), vec![0u8; 25]).unwrap();
        std::fs::write(dir.join(QUARANTINE_MARKER), vec![0u8; 10]).unwrap();
        assert_eq!(data_transfer_size(&dir), 140);
        assert!(check_not_quarantined(&dir).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn verify_rejects_corrupted_db_and_missing_shot() {
        let base = std::env::temp_dir().join(format!("clipflow-mig-verify-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&base).unwrap();
        let bad = base.join("chenocr.db");
        std::fs::write(&bad, b"not a valid sqlite file").unwrap();
        assert!(verify_db_quick_check(&bad).is_err());

        let (src, dst) = (base.join("src"), base.join("dst"));
        let db = seed_source_dir(&src);
        migrate_core(&db, &src, &dst, &src, false, false, |_| {}).unwrap();
        std::fs::remove_file(dst.join("screenshots/2026/12/shot1.png")).unwrap();
        let expected = HashMap::from([("screenshots", 1)]);
        assert!(verify_migrated_target(&dst, &expected, Some(Path::new("screenshots/2026/12/shot1.png"))).is_err());
        drop(db);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn volume_and_path_helpers_handle_prefixes_and_subpaths() {
        assert!(is_same_volume(Path::new(r"C:\a\b"), Path::new(r"c:\x\y")));
        assert!(!is_same_volume(Path::new(r"C:\a"), Path::new(r"D:\a")));
        assert!(is_same_volume(Path::new("/Users/a"), Path::new("/tmp/b")));
        assert!(!is_same_volume(Path::new("/Volumes/Ext/ClipFlow"), Path::new("/Users/a/ClipFlow")));
        assert!(path_is_within(Path::new(r"C:\Data\ClipFlow\Sub"), Path::new(r"c:\data\clipflow")));
    }
}
