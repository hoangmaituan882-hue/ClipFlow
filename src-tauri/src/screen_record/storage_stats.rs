//! 「屏幕时间 · 存储与自定义图片位置」后端引擎（算法与信息架构适配自 ScreenMemoDesktop，AGPL-3.0）。
//!
//! 核心职责：
//! 1. 自定义屏幕回溯图片保存位置（`capture_dir`）的解析、可写校验、Tauri `asset:` 协议动态授权与可选旧图无损迁移；
//! 2. 全历史按日存储刻度统计、近 90 天按日×应用占用、按应用占用账本（含 30 日帧数微柱）与 7×24 打卡矩阵；
//! 3. 磁盘实际目录逐项扫描（每一个字节：原图 / 已压缩 / 数据库 / WAL / 缓存 / 导出 / 其他）与整盘容量查询；
//! 4. 历史帧二次压缩（保留 OCR 与 FTS5 全文索引）与过期清理的精准预览、执行与每日自动维护。

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use chrono::{Datelike, Duration as ChronoDuration, Local, TimeZone, Timelike};
use parking_lot::{Condvar, Mutex};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_opener::OpenerExt;

use crate::error::{AppError, AppResult};
use crate::events;
use crate::paths::AppPaths;
use crate::platform;
use crate::screen_record::dedupe;
use crate::settings::{ScreenRecordMaintenanceRun, ScreenRecordSettings};
use crate::state::state;
use crate::storage::{fts_delete, now_ms};
use crate::storage::screen_record::{self as repo, today_day_key};

/// 维护、目录迁移与删帧共用互斥锁：避免压缩/过期删除/手动删帧/旧图迁移并发争抢同一批图片文件（B6 / P1-05）。
static MAINT_LOCK: Mutex<()> = Mutex::new(());

pub(crate) fn lock_maintenance() -> parking_lot::MutexGuard<'static, ()> {
    MAINT_LOCK.lock()
}

pub(crate) fn lock_maintenance_cancellable(
    cancel: &AtomicBool,
) -> Option<parking_lot::MutexGuard<'static, ()>> {
    acquire_maint_lock_cancellable(&MAINT_LOCK, cancel)
}

const PENDING_UNLINK_PREFIX: &str = "sr:pending_unlink:";

/// 在当前 SQLite 事务内登记待删除的磁盘文件路径（DB 提交后若进程崩溃或文件被短暂占用，重启/下次维护自动回收，B6）。
pub(crate) fn enqueue_pending_unlink_tx(tx: &Connection, abs_path: &Path) -> AppResult<String> {
    let key = format!("{PENDING_UNLINK_PREFIX}{}", uuid::Uuid::new_v4().simple());
    let val = abs_path.to_string_lossy().to_string();
    tx.execute(
        "INSERT OR REPLACE INTO kv(key, value) VALUES (?1, ?2)",
        params![key, val],
    )?;
    Ok(key)
}

/// 探测文件路径所在卷/根目录当前是否在线可达（区分“文件确实已删除”与“自定义外接盘/网络共享暂时离线”，I3-1）。
pub(crate) fn path_volume_online(abs_path: &Path) -> bool {
    let mut root_anchor = PathBuf::new();
    for comp in abs_path.components() {
        match comp {
            std::path::Component::Prefix(_) | std::path::Component::RootDir => {
                root_anchor.push(comp.as_os_str());
            }
            _ => break,
        }
    }
    if root_anchor.as_os_str().is_empty() {
        // 相对路径：只要父目录或任一上层存在即可判定所在盘在线
        return abs_path
            .ancestors()
            .skip(1)
            .any(|a| !a.as_os_str().is_empty() && std::fs::metadata(a).is_ok());
    }
    if std::fs::metadata(&root_anchor).is_err() {
        return false;
    }
    // 进一步检查捕获根目录（`<capture_root>/<YYYY-MM-DD>/<file>` 的祖父目录或父目录）：
    // 若父目录的父目录（即自定义保存目录）不存在，说明可能挂载目录离线或尚未就绪，保守保留待删记录
    if let Some(day_dir) = abs_path.parent() {
        if let Some(capture_root) = day_dir.parent() {
            if capture_root != root_anchor && std::fs::metadata(capture_root).is_err() {
                return false;
            }
        }
    }
    true
}

/// 尝试立即删除一个已登记的待删文件，并在文件已移除或“确认盘符在线且文件确实不存在”时清除队列条目。
/// 若外接盘/自定义保存目录暂时不可达导致 `NotFound`，保留队列待目录恢复后再回收（I3-1）。
pub(crate) fn try_unlink_and_clear_key(
    db: &crate::storage::Db,
    key: &str,
    abs_path: &Path,
) -> Result<bool, std::io::Error> {
    match std::fs::remove_file(abs_path) {
        Ok(()) => {
            let _ = db.with(|c| {
                c.execute("DELETE FROM kv WHERE key = ?1", [key])?;
                Ok(())
            });
            Ok(true)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if path_volume_online(abs_path) {
                let _ = db.with(|c| {
                    c.execute("DELETE FROM kv WHERE key = ?1", [key])?;
                    Ok(())
                });
                Ok(false)
            } else {
                // 所在磁盘或自定义目录当前离线不可达：保留待删队列项待恢复后重试
                Err(e)
            }
        }
        Err(e) => Err(e),
    }
}

/// 可中断获取维护互斥锁（R7 / Item 8）：轮询 `try_lock()` 并在每次短间隔与拿锁后复核 `cancel`，
/// 避免自动维护线程被长手动迁移无限期卡住导致应用退出挂起。
pub(crate) fn acquire_maint_lock_cancellable<'a>(
    lock: &'a Mutex<()>,
    cancel: &AtomicBool,
) -> Option<parking_lot::MutexGuard<'a, ()>> {
    loop {
        if cancel.load(Ordering::SeqCst) {
            return None;
        }
        if let Some(g) = lock.try_lock() {
            if cancel.load(Ordering::SeqCst) {
                drop(g);
                return None;
            }
            return Some(g);
        }
        std::thread::sleep(Duration::from_millis(15));
    }
}

/// 分页可中断冲刷历史残留的待删文件队列（R7 / B6）：
/// - 每批最多查 100 条键集分页；每批与每个路径处理前检查 `cancel`，未处理条目安全保留在 `kv`；
/// - 返回 `(已清理数量, 仍失败数量, 是否因停止信号中途中断)`。
pub(crate) fn flush_pending_unlinks_cancellable(
    db: &crate::storage::Db,
    cancel: Option<&AtomicBool>,
) -> (usize, usize, bool) {
    const BATCH_SIZE: i64 = 100;
    let pattern = format!("{PENDING_UNLINK_PREFIX}%");
    let mut cursor_key = String::new();
    let mut cleaned = 0usize;
    let mut failed = 0usize;

    loop {
        if cancel.is_some_and(|c| c.load(Ordering::SeqCst)) {
            return (cleaned, failed, true);
        }
        let entries: Vec<(String, String)> = db
            .with(|c| {
                let mut stmt = c.prepare(
                    "SELECT key, value FROM kv
                     WHERE key LIKE ?1 AND key > ?2
                     ORDER BY key ASC
                     LIMIT ?3",
                )?;
                let rows = stmt.query_map(params![pattern, cursor_key, BATCH_SIZE], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })?;
                Ok(rows.collect::<Result<Vec<_>, _>>()?)
            })
            .unwrap_or_default();

        if entries.is_empty() {
            break;
        }
        let fetched = entries.len();
        if let Some((last_key, _)) = entries.last() {
            cursor_key = last_key.clone();
        }
        for (key, path_str) in entries {
            if cancel.is_some_and(|c| c.load(Ordering::SeqCst)) {
                return (cleaned, failed, true);
            }
            let p = PathBuf::from(&path_str);
            match try_unlink_and_clear_key(db, &key, &p) {
                Ok(_) => cleaned += 1,
                Err(_) => failed += 1,
            }
        }
        if (fetched as i64) < BATCH_SIZE {
            break;
        }
    }
    (cleaned, failed, false)
}

/// 冲刷历史残留的待删文件队列（无取消令牌版本，供测试使用）。返回 `(已清理数量, 仍失败数量)`。
#[cfg(test)]
pub(crate) fn flush_pending_unlinks(db: &crate::storage::Db) -> (usize, usize) {
    let (cleaned, failed, _) = flush_pending_unlinks_cancellable(db, None);
    (cleaned, failed)
}

fn same_physical_path(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    if let (Ok(ca), Ok(cb)) = (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        return ca == cb;
    }
    #[cfg(windows)]
    {
        let na = a.to_string_lossy().replace('/', "\\").to_ascii_lowercase();
        let nb = b.to_string_lossy().replace('/', "\\").to_ascii_lowercase();
        na.trim_end_matches('\\') == nb.trim_end_matches('\\')
    }
    #[cfg(not(windows))]
    {
        false
    }
}

struct AutoMaintRuntime {
    started: AtomicBool,
    stop: AtomicBool,
    wake_seq: Mutex<u64>,
    wake_cv: Condvar,
    worker: Mutex<Option<std::thread::JoinHandle<()>>>,
}

static AUTO_MAINT_RT: OnceLock<AutoMaintRuntime> = OnceLock::new();

fn auto_maint_rt() -> &'static AutoMaintRuntime {
    AUTO_MAINT_RT.get_or_init(|| AutoMaintRuntime {
        started: AtomicBool::new(false),
        stop: AtomicBool::new(false),
        wake_seq: Mutex::new(0),
        wake_cv: Condvar::new(),
        worker: Mutex::new(None),
    })
}

/// 启动独立的每日自动维护调度线程（脱离抓帧成功路径与采集主线程，P1-04 / P3-04）。
/// 停止录制、静态画面或触发 500 MB 磁盘熔断时仍会按计划评估执行，退出时通过 Condvar 立即唤醒并等待在途维护完成。
pub fn start_auto_maintenance_worker(app: &AppHandle) {
    let rt = auto_maint_rt();
    if rt
        .started
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    rt.stop.store(false, Ordering::SeqCst);
    let app_clone = app.clone();
    match std::thread::Builder::new()
        .name("screen-record-maintenance".into())
        .spawn(move || {
            // 启动后先等待 30 秒避开首屏加载峰值，之后每 10 分钟检查一次是否满足 20 小时维护周期
            let mut wait_secs = 30u64;
            while !rt.stop.load(Ordering::SeqCst) {
                {
                    let mut seq = rt.wake_seq.lock();
                    if !rt.stop.load(Ordering::SeqCst) {
                        let _ = rt.wake_cv.wait_for(&mut seq, Duration::from_secs(wait_secs));
                    }
                }
                if rt.stop.load(Ordering::SeqCst) {
                    return;
                }
                // 合并待删冲刷与每日自动维护至单次可中断持锁路径，避免重复冲刷及退出时无限期阻塞（R7）
                maybe_run_auto_maintenance(&app_clone);
                // 顺手收缩 SQLite 空闲页缓存并裁剪宿主工作集，零新增后台线程
                crate::state::state(&app_clone).db.trim_memory();
                crate::platform::trim_process_memory();
                wait_secs = 600;
            }
        }) {
        Ok(h) => {
            *rt.worker.lock() = Some(h);
        }
        Err(err) => {
            rt.started.store(false, Ordering::SeqCst);
            tracing::error!("启动屏幕时间自动维护线程失败：{err}");
        }
    }
}

pub fn signal_stop() {
    let rt = auto_maint_rt();
    rt.stop.store(true, Ordering::SeqCst);
    let mut seq = rt.wake_seq.lock();
    *seq = seq.wrapping_add(1);
    rt.wake_cv.notify_all();
    signal_stop_legacy_recompress();
}

pub fn join_maintenance_worker() {
    let rt = auto_maint_rt();
    if let Some(h) = rt.worker.lock().take() {
        if let Err(err) = h.join() {
            tracing::warn!("等待自动维护线程退出时捕获异常：{err:?}");
        }
    }
    rt.started.store(false, Ordering::SeqCst);
    join_legacy_recompress_worker();
}

/// 枚举存量绝对路径截图所在的根目录（供启动时向 Tauri `asset:` 协议授权，确保不迁移旧图跨重启后仍可预览，P2-02）。
pub fn list_historical_frame_dirs(conn: &mut Connection) -> AppResult<Vec<PathBuf>> {
    // 直接在 SQLite 过滤掉 99.9%+ 的默认相对路径 `screen_record/...`，避免启动期为数十万帧分配 String
    let mut stmt = conn.prepare(
        "SELECT DISTINCT rel_path FROM sr_frames WHERE rel_path NOT LIKE 'screen_record/%'",
    )?;
    let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
    let mut dirs: HashSet<PathBuf> = HashSet::new();
    for r in rows {
        let rel = r?;
        let p = Path::new(&rel);
        if p.is_absolute() {
            if let Some(day_dir) = p.parent() {
                // 形如 `<custom_dir>/YYYY-MM-DD/<uuid>.webp`，授权 `<custom_dir>` 或其直接父目录
                if let Some(root_dir) = day_dir.parent() {
                    dirs.insert(root_dir.to_path_buf());
                } else {
                    dirs.insert(day_dir.to_path_buf());
                }
            }
        }
    }
    Ok(dirs.into_iter().collect())
}

// ── 路径解析（同时兼容默认相对路径 `screen_record/YYYY-MM-DD/x.jpg` 与自定义绝对路径） ──

pub fn default_frames_dir(paths: &AppPaths) -> PathBuf {
    paths.root().join("screen_record")
}

pub fn active_frames_dir(paths: &AppPaths, cfg: &ScreenRecordSettings) -> PathBuf {
    let custom = cfg.capture_dir.trim();
    if custom.is_empty() {
        default_frames_dir(paths)
    } else {
        PathBuf::from(custom)
    }
}

/// 生成新抓帧的 `(入库路径 rel_path, 磁盘绝对路径)`。
/// 默认目录时保持相对路径，便携与搬迁零耦合；自定义目录时写绝对正斜杠路径，确保换回默认后旧图仍可读。
pub fn make_new_frame_path(
    paths: &AppPaths,
    cfg: &ScreenRecordSettings,
    day_dir: &str,
    file_name: &str,
) -> (String, PathBuf) {
    let custom = cfg.capture_dir.trim();
    if custom.is_empty() {
        let rel = format!("screen_record/{day_dir}/{file_name}");
        let abs = paths.abs(&rel);
        (rel, abs)
    } else {
        let abs = PathBuf::from(custom).join(day_dir).join(file_name);
        let stored = abs.to_string_lossy().replace('\\', "/");
        (stored, abs)
    }
}

/// 把数据库中 `sr_frames.rel_path` 解析为真实存在的绝对路径。
pub fn resolve_frame_abs_path(
    paths: &AppPaths,
    cfg: &ScreenRecordSettings,
    stored_path: &str,
) -> PathBuf {
    let p = Path::new(stored_path);
    if p.is_absolute() {
        return p.to_path_buf();
    }
    let under_root = paths.abs(stored_path);
    if under_root.exists() {
        return under_root;
    }
    let custom = cfg.capture_dir.trim();
    if !custom.is_empty() {
        let trimmed = stored_path
            .strip_prefix("screen_record/")
            .or_else(|| stored_path.strip_prefix("screen_record\\"))
            .unwrap_or(stored_path);
        // 专项安全加固：过滤掉 `..` / 根路径前缀，防止相对路径逃逸自定义截图目录（Stage 6 专项复核 1）
        let clean: PathBuf = Path::new(trimmed)
            .components()
            .filter(|c| matches!(c, std::path::Component::Normal(_)))
            .collect();
        if !clean.as_os_str().is_empty() {
            let candidate = PathBuf::from(custom).join(clean);
            if candidate.exists() {
                return candidate;
            }
        }
    }
    under_root
}

// ── 序列化数据结构（严格对齐 ScreenMemo 存储页模型） ──

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageFramesSummary {
    pub count: i64,
    pub bytes: i64,
    pub raw_count: i64,
    pub raw_bytes: i64,
    pub compressed_count: i64,
    pub compressed_bytes: i64,
    pub starred_count: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageDayStat {
    pub day: String,
    pub count: i64,
    pub bytes: i64,
    pub raw_count: i64,
    pub raw_bytes: i64,
    pub compressed_count: i64,
    pub compressed_bytes: i64,
    pub starred_count: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageAppDayStat {
    pub day: String,
    pub app_id: i64,
    pub app_name: String,
    pub app_icon: Option<String>,
    pub app_color: Option<String>,
    pub count: i64,
    pub bytes: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageAppLedgerRow {
    pub app_id: i64,
    pub display_name: String,
    pub icon_rel_path: Option<String>,
    pub dominant_color: Option<String>,
    pub default_stage: String,
    pub count: i64,
    pub bytes: i64,
    pub last_ts_ms: i64,
    pub spark30d: Vec<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageHourCell {
    /// 0 = 周一 … 6 = 周日
    pub weekday: u32,
    pub hour: u32,
    pub count: i64,
    pub bytes: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageFootprint {
    pub raw_bytes: u64,
    pub compressed_bytes: u64,
    pub database_bytes: u64,
    pub database_wal_bytes: u64,
    pub icons_cache_bytes: u64,
    #[serde(default)]
    pub thumbs_cache_bytes: u64,
    pub exports_bytes: u64,
    pub temp_bytes: u64,
    pub other_bytes: u64,
    pub total_bytes: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageDiskInfo {
    pub total_bytes: u64,
    pub free_bytes: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaintenancePolicyInput {
    pub compress_after_days: u32,
    pub compress_target_kb: u32,
    pub expire_after_days: u32,
    pub keep_starred: bool,
    pub auto_maintenance: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaintenanceSettingsView {
    pub compress_after_days: u32,
    pub compress_target_kb: u32,
    pub expire_after_days: u32,
    pub keep_starred: bool,
    pub auto_maintenance: bool,
    pub last_run: Option<ScreenRecordMaintenanceRun>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaintenancePreview {
    pub compress_count: i64,
    pub compress_bytes: i64,
    pub expire_count: i64,
    pub expire_bytes: i64,
    pub expire_starred_kept: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageOverview {
    pub generated_at: i64,
    pub frames: StorageFramesSummary,
    pub days: Vec<StorageDayStat>,
    pub app_days: Vec<StorageAppDayStat>,
    pub apps: Vec<StorageAppLedgerRow>,
    pub hours: Vec<StorageHourCell>,
    pub footprint: StorageFootprint,
    pub disk: Option<StorageDiskInfo>,
    pub device_name: String,
    pub platform_label: String,
    pub data_dir: String,
    pub frames_dir: String,
    pub default_frames_dir: String,
    pub is_custom_frames_dir: bool,
    pub maintenance: MaintenanceSettingsView,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetCaptureDirResult {
    pub frames_dir: String,
    pub is_custom: bool,
    pub migrated_count: usize,
    pub failed_count: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClearCacheResult {
    pub bytes_freed: u64,
    pub failed: usize,
}

/// 历史原图一键转省空间（有损 WebP）门槛：单张超过 220 KB 且未标记为已压缩的帧纳入瘦身范围。
pub const LEGACY_RECOMPRESS_MIN_BYTES: i64 = 220_000;
const LEGACY_RECOMPRESS_EST_TARGET_BYTES: i64 = 110_000;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyRecompressPreview {
    pub eligible_count: i64,
    pub eligible_bytes: i64,
    pub estimated_saved_bytes: i64,
    pub starred_skipped: i64,
    pub pending_ocr_skipped: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyRecompressStatus {
    pub running: bool,
    pub total: usize,
    pub processed: usize,
    pub converted: usize,
    pub skipped: usize,
    pub failed: usize,
    pub bytes_freed: u64,
    pub finished: bool,
}

struct LegacyRecompressState {
    status: LegacyRecompressStatus,
    stopping: bool,
    cancel: Arc<AtomicBool>,
    worker: Option<std::thread::JoinHandle<()>>,
}

impl Default for LegacyRecompressState {
    fn default() -> Self {
        Self {
            status: LegacyRecompressStatus::default(),
            stopping: false,
            cancel: Arc::new(AtomicBool::new(false)),
            worker: None,
        }
    }
}

static LEGACY_RECOMPRESS_RT: OnceLock<Mutex<LegacyRecompressState>> = OnceLock::new();

fn legacy_recompress_rt() -> &'static Mutex<LegacyRecompressState> {
    LEGACY_RECOMPRESS_RT.get_or_init(|| Mutex::new(LegacyRecompressState::default()))
}

fn signal_stop_legacy_recompress() {
    let mut g = legacy_recompress_rt().lock();
    g.stopping = true;
    g.cancel.store(true, Ordering::SeqCst);
}

fn join_legacy_recompress_worker() {
    let handle = {
        let mut g = legacy_recompress_rt().lock();
        g.stopping = true;
        g.cancel.store(true, Ordering::SeqCst);
        g.worker.take()
    };
    if let Some(h) = handle {
        let _ = h.join();
    }
    let mut g = legacy_recompress_rt().lock();
    g.status.running = false;
    g.stopping = false;
}

pub fn preview_legacy_recompress(
    app: &AppHandle,
    keep_starred: bool,
) -> AppResult<LegacyRecompressPreview> {
    state(app)
        .db
        .with(|c| preview_legacy_recompress_from_db(c, keep_starred))
}

fn preview_legacy_recompress_from_db(
    conn: &Connection,
    keep_starred: bool,
) -> AppResult<LegacyRecompressPreview> {
    let mut stmt = conn.prepare(
        "SELECT bytes, COALESCE(starred, 0), COALESCE(ocr_status, 'legacy')
         FROM sr_frames
         WHERE COALESCE(compressed, 0) = 0
           AND bytes > ?1",
    )?;
    let rows = stmt.query_map([LEGACY_RECOMPRESS_MIN_BYTES], |r| {
        Ok((
            r.get::<_, i64>(0)?.max(0),
            r.get::<_, i64>(1)? != 0,
            r.get::<_, String>(2)?,
        ))
    })?;
    let mut pv = LegacyRecompressPreview::default();
    for r in rows {
        let (bytes, starred, ocr_status) = r?;
        if matches!(ocr_status.as_str(), "pending" | "failed") {
            pv.pending_ocr_skipped += 1;
            continue;
        }
        if keep_starred && starred {
            pv.starred_skipped += 1;
            continue;
        }
        pv.eligible_count += 1;
        pv.eligible_bytes += bytes;
        let est_save = (bytes - LEGACY_RECOMPRESS_EST_TARGET_BYTES).max(0);
        pv.estimated_saved_bytes += est_save;
    }
    Ok(pv)
}

pub fn legacy_recompress_status() -> LegacyRecompressStatus {
    legacy_recompress_rt().lock().status.clone()
}

pub fn cancel_legacy_recompress() -> LegacyRecompressStatus {
    let g = legacy_recompress_rt().lock();
    g.cancel.store(true, Ordering::SeqCst);
    g.status.clone()
}

/// 单帧顺序转为省空间有损 WebP（1920px / q78），并借同一次解码顺手刷新 420px 缩略图；
/// 每处理完一帧立刻释放像素缓冲，峰值内存恒定 < 40 MB。
fn recompress_legacy_frame_in_db(
    db: &crate::storage::Db,
    paths: &AppPaths,
    cfg: &ScreenRecordSettings,
    id: i64,
    expected_rel: &str,
    keep_starred: bool,
) -> FrameOpOutcome {
    let keep_starred_flag: i64 = if keep_starred { 1 } else { 0 };
    let abs = resolve_frame_abs_path(paths, cfg, expected_rel);
    if !abs.is_file() {
        return FrameOpOutcome::Failed;
    }
    let actual_old_bytes = file_size(&abs) as i64;
    let Ok(dyn_img) = image::open(&abs) else {
        return FrameOpOutcome::Failed;
    };
    let rgba = dyn_img.to_rgba8();
    let Ok(encoded) = dedupe::encode_webp_lossy(
        &rgba,
        dedupe::COMPACT_WEBP_QUALITY,
        Some(dedupe::COMPACT_MAX_WIDTH),
    ) else {
        return FrameOpOutcome::Failed;
    };
    let new_bytes = encoded.len() as i64;

    if new_bytes < actual_old_bytes {
        let new_file_name = format!("w-{}.webp", uuid::Uuid::new_v4().simple());
        let new_abs = abs.with_file_name(&new_file_name);
        let new_rel = Path::new(expected_rel)
            .with_file_name(&new_file_name)
            .to_string_lossy()
            .replace('\\', "/");

        let write_ok = std::fs::File::create(&new_abs)
            .and_then(|mut f| {
                use std::io::Write;
                f.write_all(&encoded)?;
                f.sync_all()
            })
            .is_ok();
        if !write_ok {
            let _ = std::fs::remove_file(&new_abs);
            return FrameOpOutcome::Failed;
        }

        let tx_res: AppResult<Option<(String, i64)>> = db.with(|c| {
            let tx = c.unchecked_transaction()?;
            let changed = tx.execute(
                "UPDATE sr_frames
                 SET rel_path = ?1, bytes = ?2, compressed = 1, file_rev = COALESCE(file_rev, 1) + 1
                 WHERE id = ?3
                   AND rel_path = ?4
                   AND COALESCE(compressed, 0) = 0
                   AND COALESCE(ocr_status, 'legacy') NOT IN ('pending', 'failed')
                   AND (?5 = 0 OR COALESCE(starred, 0) = 0)",
                params![new_rel, new_bytes, id, expected_rel, keep_starred_flag],
            )?;
            if changed == 0 {
                return Ok(None);
            }
            let new_rev: i64 = tx
                .query_row(
                    "SELECT COALESCE(file_rev, 1) FROM sr_frames WHERE id = ?1",
                    [id],
                    |r| r.get(0),
                )
                .unwrap_or(2);
            let key = enqueue_pending_unlink_tx(&tx, &abs)?;
            tx.commit()?;
            crate::screen_record::invalidate_frame_bytes_cache();
            Ok(Some((key, new_rev)))
        });

        match tx_res {
            Ok(Some((key, new_rev))) => {
                crate::screen_record::thumbs::write_thumb_from_rgba(paths, id, new_rev, &rgba);
                match try_unlink_and_clear_key(db, &key, &abs) {
                    Ok(true) => FrameOpOutcome::Done {
                        bytes_freed: (actual_old_bytes - new_bytes).max(0) as u64,
                    },
                    Ok(false) => FrameOpOutcome::Done { bytes_freed: 0 },
                    Err(_) => FrameOpOutcome::Partial {
                        failed_unlink: true,
                    },
                }
            }
            Ok(None) => {
                let _ = std::fs::remove_file(&new_abs);
                FrameOpOutcome::Skipped
            }
            Err(_) => {
                let _ = std::fs::remove_file(&new_abs);
                FrameOpOutcome::Failed
            }
        }
    } else {
        let db_res = db.with(|c| {
            let changed = c.execute(
                "UPDATE sr_frames SET compressed = 1, bytes = ?1
                 WHERE id = ?2
                   AND rel_path = ?3
                   AND COALESCE(ocr_status, 'legacy') NOT IN ('pending', 'failed')
                   AND (?4 = 0 OR COALESCE(starred, 0) = 0)",
                params![actual_old_bytes.max(0), id, expected_rel, keep_starred_flag],
            )?;
            if changed > 0 {
                crate::screen_record::invalidate_frame_bytes_cache();
            }
            Ok(changed > 0)
        });
        match db_res {
            Ok(true) => FrameOpOutcome::Done { bytes_freed: 0 },
            Ok(false) => FrameOpOutcome::Skipped,
            Err(_) => FrameOpOutcome::Failed,
        }
    }
}

pub fn start_legacy_recompress(
    app: &AppHandle,
    keep_starred: bool,
) -> AppResult<LegacyRecompressStatus> {
    let keep_starred_flag: i64 = if keep_starred { 1 } else { 0 };
    let candidates: Vec<(i64, String)> = state(app).db.with(|c| {
        let mut stmt = c.prepare(
            "SELECT id, rel_path
             FROM sr_frames
             WHERE COALESCE(compressed, 0) = 0
               AND bytes > ?1
               AND COALESCE(ocr_status, 'legacy') NOT IN ('pending', 'failed')
               AND (?2 = 0 OR COALESCE(starred, 0) = 0)
             ORDER BY ts_ms DESC",
        )?;
        let rows = stmt.query_map(params![LEGACY_RECOMPRESS_MIN_BYTES, keep_starred_flag], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    })?;

    let total = candidates.len();
    if total == 0 {
        return Ok(LegacyRecompressStatus {
            running: false,
            total: 0,
            processed: 0,
            converted: 0,
            skipped: 0,
            failed: 0,
            bytes_freed: 0,
            finished: true,
        });
    }

    let mut g = legacy_recompress_rt().lock();
    if g.stopping {
        return Err(AppError::msg("应用正在退出，无法启动历史原图瘦身"));
    }
    if g.status.running {
        return Ok(g.status.clone());
    }
    if let Some(prev) = g.worker.take() {
        let _ = prev.join();
    }

    let cancel_flag = Arc::new(AtomicBool::new(false));
    g.cancel = Arc::clone(&cancel_flag);
    g.status = LegacyRecompressStatus {
        running: true,
        total,
        processed: 0,
        converted: 0,
        skipped: 0,
        failed: 0,
        bytes_freed: 0,
        finished: false,
    };
    let initial = g.status.clone();
    let initial_bg = initial.clone();
    let app_bg = app.clone();

    let handle = std::thread::Builder::new()
        .name("sr-legacy-recompress".into())
        .spawn(move || {
            let _ = app_bg.emit(events::SCREEN_RECORD_RECOMPRESS_PROGRESS, &initial_bg);
            let st = state(&app_bg);
            let cfg = st.screen_record_settings();

            for (idx, (fid, rel)) in candidates.into_iter().enumerate() {
                if cancel_flag.load(Ordering::SeqCst) {
                    break;
                }
                let Some(_maint) = lock_maintenance_cancellable(&cancel_flag) else {
                    break;
                };
                let outcome =
                    recompress_legacy_frame_in_db(&st.db, &st.paths, &cfg, fid, &rel, keep_starred);
                drop(_maint);

                let snap = {
                    let mut rt = legacy_recompress_rt().lock();
                    rt.status.processed = idx + 1;
                    match outcome {
                        FrameOpOutcome::Done { bytes_freed } => {
                            rt.status.converted += 1;
                            rt.status.bytes_freed = rt.status.bytes_freed.saturating_add(bytes_freed);
                        }
                        FrameOpOutcome::Partial { .. } => {
                            rt.status.converted += 1;
                        }
                        FrameOpOutcome::Skipped => {
                            rt.status.skipped += 1;
                        }
                        FrameOpOutcome::Failed => {
                            rt.status.failed += 1;
                        }
                    }
                    rt.status.clone()
                };
                if snap.processed % 2 == 0 || snap.processed == snap.total {
                    let _ = app_bg.emit(events::SCREEN_RECORD_RECOMPRESS_PROGRESS, &snap);
                }
            }

            let final_snap = {
                let mut rt = legacy_recompress_rt().lock();
                rt.status.running = false;
                rt.status.finished = true;
                rt.status.clone()
            };
            let _ = app_bg.emit(events::SCREEN_RECORD_RECOMPRESS_PROGRESS, &final_snap);
            let _ = app_bg.emit(events::SCREEN_RECORD_CHANGED, Some("storage"));
        })
        .map_err(|e| {
            g.status.running = false;
            AppError::msg(format!("启动历史原图瘦身线程失败：{e}"))
        })?;

    g.worker = Some(handle);
    Ok(initial)
}

// ── 查询与聚合 ──

pub fn query_storage_overview(app: &AppHandle) -> AppResult<StorageOverview> {
    let st = state(app);
    let cfg = st.settings().screen_record;
    let frames_dir = active_frames_dir(&st.paths, &cfg);
    let default_dir = default_frames_dir(&st.paths);
    let is_custom = !cfg.capture_dir.trim().is_empty();

    let (frames, days, app_days, apps, hours) = st
        .db
        .with(|c| query_db_storage_stats(c, &today_day_key()))?;

    let footprint = scan_footprint(&st.paths, frames.raw_bytes.max(0) as u64, frames.compressed_bytes.max(0) as u64);
    let disk = platform::disk_space_bytes(&frames_dir).map(|(total_bytes, free_bytes)| StorageDiskInfo {
        total_bytes,
        free_bytes,
    });

    let device_name = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "本机".into());
    let platform_label = if cfg!(target_os = "macos") {
        "macOS".to_string()
    } else if cfg!(windows) {
        "Windows".to_string()
    } else {
        "Desktop".to_string()
    };

    Ok(StorageOverview {
        generated_at: now_ms(),
        frames,
        days,
        app_days,
        apps,
        hours,
        footprint,
        disk,
        device_name,
        platform_label,
        data_dir: st.paths.root().display().to_string(),
        frames_dir: frames_dir.display().to_string(),
        default_frames_dir: default_dir.display().to_string(),
        is_custom_frames_dir: is_custom,
        maintenance: MaintenanceSettingsView {
            compress_after_days: cfg.compress_after_days,
            compress_target_kb: cfg.compress_target_kb.clamp(40, 1000),
            expire_after_days: cfg.expire_after_days,
            keep_starred: cfg.keep_starred,
            auto_maintenance: cfg.auto_maintenance,
            last_run: cfg.last_maintenance,
        },
    })
}

fn query_db_storage_stats(
    conn: &Connection,
    today_key: &str,
) -> AppResult<(
    StorageFramesSummary,
    Vec<StorageDayStat>,
    Vec<StorageAppDayStat>,
    Vec<StorageAppLedgerRow>,
    Vec<StorageHourCell>,
)> {
    let today_date = repo::parse_day_key(today_key)?;
    let cutoff_90d = (today_date - ChronoDuration::days(89))
        .format("%Y-%m-%d")
        .to_string();
    let spark_days: Vec<String> = (0..30)
        .map(|i| {
            (today_date - ChronoDuration::days(29 - i))
                .format("%Y-%m-%d")
                .to_string()
        })
        .collect();
    let spark_idx: HashMap<&str, usize> = spark_days
        .iter()
        .enumerate()
        .map(|(i, k)| (k.as_str(), i))
        .collect();

    let mut summary = StorageFramesSummary {
        count: 0,
        bytes: 0,
        raw_count: 0,
        raw_bytes: 0,
        compressed_count: 0,
        compressed_bytes: 0,
        starred_count: 0,
    };

    let mut days_map: BTreeMap<String, StorageDayStat> = BTreeMap::new();
    let mut app_days_map: HashMap<(String, i64), StorageAppDayStat> = HashMap::new();
    let mut apps_map: HashMap<i64, StorageAppLedgerRow> = HashMap::new();
    let mut hours_map: HashMap<(u32, u32), (i64, i64)> = HashMap::new();

    let mut stmt = conn.prepare(
        "SELECT f.ts_ms, f.app_id, f.bytes, f.compressed, f.starred,
                a.display_name, a.icon_rel_path, a.dominant_color, a.default_stage
         FROM sr_frames f
         JOIN sr_apps a ON a.id = f.app_id
         ORDER BY f.ts_ms ASC",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, i64>(1)?,
            r.get::<_, i64>(2)?,
            r.get::<_, i64>(3)? != 0,
            r.get::<_, i64>(4)? != 0,
            r.get::<_, String>(5)?,
            r.get::<_, Option<String>>(6)?,
            r.get::<_, Option<String>>(7)?,
            r.get::<_, String>(8)?,
        ))
    })?;

    for row in rows {
        let (ts_ms, app_id, bytes, compressed, starred, app_name, app_icon, app_color, default_stage) =
            row?;
        let bytes = bytes.max(0);
        let dt = Local
            .timestamp_millis_opt(ts_ms)
            .single()
            .unwrap_or_else(Local::now);
        let dk = dt.format("%Y-%m-%d").to_string();
        let wd = dt.weekday().num_days_from_monday(); // 0..6 (Mon..Sun)
        let hr = dt.hour();

        summary.count += 1;
        summary.bytes += bytes;
        if compressed {
            summary.compressed_count += 1;
            summary.compressed_bytes += bytes;
        } else {
            summary.raw_count += 1;
            summary.raw_bytes += bytes;
        }
        if starred {
            summary.starred_count += 1;
        }

        let d = days_map.entry(dk.clone()).or_insert_with(|| StorageDayStat {
            day: dk.clone(),
            count: 0,
            bytes: 0,
            raw_count: 0,
            raw_bytes: 0,
            compressed_count: 0,
            compressed_bytes: 0,
            starred_count: 0,
        });
        d.count += 1;
        d.bytes += bytes;
        if compressed {
            d.compressed_count += 1;
            d.compressed_bytes += bytes;
        } else {
            d.raw_count += 1;
            d.raw_bytes += bytes;
        }
        if starred {
            d.starred_count += 1;
        }

        if dk >= cutoff_90d {
            let ad = app_days_map
                .entry((dk.clone(), app_id))
                .or_insert_with(|| StorageAppDayStat {
                    day: dk.clone(),
                    app_id,
                    app_name: app_name.clone(),
                    app_icon: app_icon.clone(),
                    app_color: app_color.clone(),
                    count: 0,
                    bytes: 0,
                });
            ad.count += 1;
            ad.bytes += bytes;
        }

        let app_row = apps_map.entry(app_id).or_insert_with(|| StorageAppLedgerRow {
            app_id,
            display_name: app_name,
            icon_rel_path: app_icon,
            dominant_color: app_color,
            default_stage,
            count: 0,
            bytes: 0,
            last_ts_ms: 0,
            spark30d: vec![0; 30],
        });
        app_row.count += 1;
        app_row.bytes += bytes;
        if ts_ms > app_row.last_ts_ms {
            app_row.last_ts_ms = ts_ms;
        }
        if let Some(&idx) = spark_idx.get(dk.as_str()) {
            app_row.spark30d[idx] += 1;
        }

        let hslot = hours_map.entry((wd, hr)).or_insert((0, 0));
        hslot.0 += 1;
        hslot.1 += bytes;
    }

    let days: Vec<StorageDayStat> = days_map.into_values().collect();
    let mut app_days: Vec<StorageAppDayStat> = app_days_map.into_values().collect();
    app_days.sort_by(|a, b| a.day.cmp(&b.day).then_with(|| b.bytes.cmp(&a.bytes)));

    let mut apps: Vec<StorageAppLedgerRow> = apps_map.into_values().collect();
    apps.sort_by(|a, b| b.bytes.cmp(&a.bytes).then_with(|| b.count.cmp(&a.count)));

    let hours: Vec<StorageHourCell> = hours_map
        .into_iter()
        .map(|((weekday, hour), (count, bytes))| StorageHourCell {
            weekday,
            hour,
            count,
            bytes,
        })
        .collect();

    Ok((summary, days, app_days, apps, hours))
}

fn dir_size(path: &Path) -> u64 {
    if !path.exists() {
        return 0;
    }
    let mut total = 0u64;
    let Ok(entries) = std::fs::read_dir(path) else {
        return 0;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if let Ok(meta) = entry.metadata() {
            if meta.is_dir() {
                total = total.saturating_add(dir_size(&p));
            } else {
                total = total.saturating_add(meta.len());
            }
        }
    }
    total
}

fn file_size(path: &Path) -> u64 {
    std::fs::metadata(path).map(|m| m.len()).unwrap_or(0)
}

fn scan_footprint(paths: &AppPaths, raw_bytes: u64, compressed_bytes: u64) -> StorageFootprint {
    let db_file = paths.db_file();
    let database_bytes = file_size(&db_file);
    let database_wal_bytes = file_size(&PathBuf::from(format!("{}-wal", db_file.display())))
        .saturating_add(file_size(&PathBuf::from(format!("{}-shm", db_file.display()))));
    let icons_cache_bytes = dir_size(&paths.app_icons());
    let thumbs_cache_bytes = crate::screen_record::thumbs::thumbs_cache_bytes(paths);
    let exports_bytes = dir_size(&paths.root().join("screen_record").join("exports"));
    let temp_bytes = dir_size(&paths.temp());
    let logs_bytes = dir_size(&paths.logs());
    let settings_bytes = file_size(&paths.settings_file());
    let memory_bytes = file_size(&paths.root().join("screen_record").join("Memory.md"));
    let other_bytes = logs_bytes
        .saturating_add(settings_bytes)
        .saturating_add(memory_bytes);

    let total_bytes = raw_bytes
        .saturating_add(compressed_bytes)
        .saturating_add(database_bytes)
        .saturating_add(database_wal_bytes)
        .saturating_add(icons_cache_bytes)
        .saturating_add(thumbs_cache_bytes)
        .saturating_add(exports_bytes)
        .saturating_add(temp_bytes)
        .saturating_add(other_bytes);

    StorageFootprint {
        raw_bytes,
        compressed_bytes,
        database_bytes,
        database_wal_bytes,
        icons_cache_bytes,
        thumbs_cache_bytes,
        exports_bytes,
        temp_bytes,
        other_bytes,
        total_bytes,
    }
}

// ── 维护策略持久化、预览与执行 ──

pub fn update_maintenance_settings(
    app: &AppHandle,
    policy: MaintenancePolicyInput,
) -> AppResult<MaintenanceSettingsView> {
    let saved = crate::commands::system::update_settings_with(app, |next| {
        next.screen_record.compress_after_days = policy.compress_after_days.min(3650);
        next.screen_record.compress_target_kb = policy.compress_target_kb.clamp(40, 1000);
        next.screen_record.expire_after_days = policy.expire_after_days.min(3650);
        next.screen_record.keep_starred = policy.keep_starred;
        next.screen_record.auto_maintenance = policy.auto_maintenance;
    })?;
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("storage"));
    Ok(MaintenanceSettingsView {
        compress_after_days: saved.screen_record.compress_after_days,
        compress_target_kb: saved.screen_record.compress_target_kb,
        expire_after_days: saved.screen_record.expire_after_days,
        keep_starred: saved.screen_record.keep_starred,
        auto_maintenance: saved.screen_record.auto_maintenance,
        last_run: saved.screen_record.last_maintenance,
    })
}

pub fn preview_maintenance(
    app: &AppHandle,
    policy: MaintenancePolicyInput,
) -> AppResult<MaintenancePreview> {
    let now = now_ms();
    state(app)
        .db
        .with(|c| preview_maintenance_from_db(c, &policy, now))
}

fn preview_maintenance_from_db(
    conn: &Connection,
    policy: &MaintenancePolicyInput,
    now: i64,
) -> AppResult<MaintenancePreview> {
    let expire_cutoff = if policy.expire_after_days > 0 {
        Some(now - i64::from(policy.expire_after_days) * 86_400_000)
    } else {
        None
    };
    let compress_cutoff = if policy.compress_after_days > 0 {
        Some(now - i64::from(policy.compress_after_days) * 86_400_000)
    } else {
        None
    };

    let mut expire_count = 0i64;
    let mut expire_bytes = 0i64;
    let mut expire_starred_kept = 0i64;
    let mut compress_count = 0i64;
    let mut compress_bytes = 0i64;

    let Some(max_cutoff) = (match (expire_cutoff, compress_cutoff) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    }) else {
        return Ok(MaintenancePreview {
            compress_count: 0,
            compress_bytes: 0,
            expire_count: 0,
            expire_bytes: 0,
            expire_starred_kept: 0,
        });
    };

    // 走覆盖索引 idx_sr_frames_maint 且仅扫 ts_ms < max_cutoff 的历史区间，避免全表扫 OCR 大字段（P2-01）
    let mut stmt = conn.prepare(
        "SELECT ts_ms, bytes, compressed, starred FROM sr_frames WHERE ts_ms < ?1",
    )?;
    let rows = stmt.query_map([max_cutoff], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, i64>(1)?.max(0),
            r.get::<_, i64>(2)? != 0,
            r.get::<_, i64>(3)? != 0,
        ))
    })?;

    for r in rows {
        let (ts_ms, bytes, compressed, starred) = r?;
        if let Some(ec) = expire_cutoff {
            if ts_ms < ec {
                if policy.keep_starred && starred {
                    expire_starred_kept += 1;
                } else {
                    expire_count += 1;
                    expire_bytes += bytes;
                }
                continue;
            }
        }
        if let Some(cc) = compress_cutoff {
            if ts_ms < cc && !compressed && !(policy.keep_starred && starred) {
                compress_count += 1;
                compress_bytes += bytes;
            }
        }
    }

    Ok(MaintenancePreview {
        compress_count,
        compress_bytes,
        expire_count,
        expire_bytes,
        expire_starred_kept,
    })
}

enum FrameOpOutcome {
    Done { bytes_freed: u64 },
    Skipped,
    Partial { failed_unlink: bool },
    Failed,
}

/// 崩溃安全删除单帧：单事务复核 `keep_starred` → 删 FTS → 删 `sr_frames` → 登记 `sr:pending_unlink:` → 提交 → 删文件并清理队列（B6 / P1-05）。
fn expire_frame_in_db(
    db: &crate::storage::Db,
    paths: &AppPaths,
    cfg: &ScreenRecordSettings,
    id: i64,
    keep_starred: bool,
) -> FrameOpOutcome {
    let keep_starred_flag: i64 = if keep_starred { 1 } else { 0 };
    let tx_res: AppResult<Option<(Option<String>, PathBuf, u64)>> = db.with(|c| {
        let tx = c.unchecked_transaction()?;
        let row: Option<(String, i64)> = tx
            .query_row(
                "SELECT rel_path, COALESCE(starred, 0) FROM sr_frames WHERE id = ?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((cur_rel, starred)) = row else {
            return Ok(None);
        };
        if keep_starred && starred != 0 {
            return Ok(None);
        }
        fts_delete(&tx, "sr_frames_fts", id)?;
        let changed = tx.execute(
            "DELETE FROM sr_frames WHERE id = ?1 AND (?2 = 0 OR COALESCE(starred, 0) = 0)",
            params![id, keep_starred_flag],
        )?;
        if changed == 0 {
            return Ok(None);
        }
        let abs = resolve_frame_abs_path(paths, cfg, &cur_rel);
        // 无论当前盘符/目录是否暂时离线，一律在事务内登记待删路径；可立即删且不存在时当场清理队列，暂时不可访问时保留至恢复后回收（Important 3）
        let actual_sz = file_size(&abs);
        let pending_key = enqueue_pending_unlink_tx(&tx, &abs)?;
        tx.commit()?;
        crate::screen_record::invalidate_frame_bytes_cache();
        Ok(Some((Some(pending_key), abs, actual_sz)))
    });

    match tx_res {
        Ok(Some((Some(key), abs, actual_sz))) => {
            crate::screen_record::thumbs::remove_thumbs_for_frame(paths, id);
            match try_unlink_and_clear_key(db, &key, &abs) {
                Ok(true) => FrameOpOutcome::Done {
                    bytes_freed: actual_sz,
                },
                Ok(false) => FrameOpOutcome::Done { bytes_freed: 0 },
                Err(_) => FrameOpOutcome::Partial {
                    failed_unlink: true,
                },
            }
        }
        Ok(Some((None, _, _))) => {
            crate::screen_record::thumbs::remove_thumbs_for_frame(paths, id);
            FrameOpOutcome::Done { bytes_freed: 0 }
        }
        Ok(None) => FrameOpOutcome::Skipped,
        Err(_) => FrameOpOutcome::Failed,
    }
}

/// 崩溃安全压缩单帧：无论 `.webp` 还是 `.jpg` 均写入全新唯一文件名 → 单事务复核 `rel_path` / `keep_starred` 并更新 DB + 登记旧图待删 → 提交 → 删旧图（B6 / I6）。
fn compress_frame_in_db(
    db: &crate::storage::Db,
    paths: &AppPaths,
    cfg: &ScreenRecordSettings,
    id: i64,
    expected_rel: &str,
    target_kb: u32,
    keep_starred: bool,
) -> FrameOpOutcome {
    let keep_starred_flag: i64 = if keep_starred { 1 } else { 0 };
    let abs = resolve_frame_abs_path(paths, cfg, expected_rel);
    if !abs.exists() {
        return FrameOpOutcome::Failed;
    }
    // 严格以磁盘真实文件大小为准，绝不与 DB 旧字节数取 max 虚报释放体积（I6）
    let actual_old_bytes = file_size(&abs) as i64;
    let Ok(dyn_img) = image::open(&abs) else {
        return FrameOpOutcome::Failed;
    };
    let rgba = dyn_img.to_rgba8();
    let Ok(encoded) = dedupe::encode_webp_target_kb(&rgba, target_kb, Some(dedupe::COMPACT_MAX_WIDTH)) else {
        return FrameOpOutcome::Failed;
    };
    let new_bytes = encoded.len() as i64;

    if new_bytes < actual_old_bytes {
        let new_file_name = format!("c-{}.webp", uuid::Uuid::new_v4().simple());
        let new_abs = abs.with_file_name(&new_file_name);
        let new_rel = Path::new(expected_rel)
            .with_file_name(&new_file_name)
            .to_string_lossy()
            .replace('\\', "/");

        let write_ok = std::fs::File::create(&new_abs)
            .and_then(|mut f| {
                use std::io::Write;
                f.write_all(&encoded)?;
                f.sync_all()
            })
            .is_ok();
        if !write_ok {
            let _ = std::fs::remove_file(&new_abs);
            return FrameOpOutcome::Failed;
        }

        let tx_res: AppResult<Option<(String, i64)>> = db.with(|c| {
            let tx = c.unchecked_transaction()?;
            let changed = tx.execute(
                "UPDATE sr_frames
                 SET rel_path = ?1, bytes = ?2, compressed = 1, file_rev = COALESCE(file_rev, 1) + 1
                 WHERE id = ?3
                   AND rel_path = ?4
                   AND COALESCE(compressed, 0) = 0
                   AND COALESCE(ocr_status, 'legacy') NOT IN ('pending', 'failed')
                   AND (?5 = 0 OR COALESCE(starred, 0) = 0)",
                params![new_rel, new_bytes, id, expected_rel, keep_starred_flag],
            )?;
            if changed == 0 {
                return Ok(None);
            }
            let new_rev: i64 = tx
                .query_row(
                    "SELECT COALESCE(file_rev, 1) FROM sr_frames WHERE id = ?1",
                    [id],
                    |r| r.get(0),
                )
                .unwrap_or(2);
            let key = enqueue_pending_unlink_tx(&tx, &abs)?;
            tx.commit()?;
            crate::screen_record::invalidate_frame_bytes_cache();
            Ok(Some((key, new_rev)))
        });

        match tx_res {
            Ok(Some((key, new_rev))) => {
                crate::screen_record::thumbs::write_thumb_from_rgba(paths, id, new_rev, &rgba);
                match try_unlink_and_clear_key(db, &key, &abs) {
                    Ok(true) => FrameOpOutcome::Done {
                        bytes_freed: (actual_old_bytes - new_bytes).max(0) as u64,
                    },
                    Ok(false) => FrameOpOutcome::Done { bytes_freed: 0 },
                    Err(_) => FrameOpOutcome::Partial {
                        failed_unlink: true,
                    },
                }
            }
            Ok(None) => {
                // 并发收藏/迁移/已被删：删除未被引用的新文件，旧文件完好无损
                let _ = std::fs::remove_file(&new_abs);
                FrameOpOutcome::Skipped
            }
            Err(_) => {
                let _ = std::fs::remove_file(&new_abs);
                FrameOpOutcome::Failed
            }
        }
    } else {
        // 原图已小于目标体积：仅标记为已压缩（复核收藏状态），并修正真实磁盘字节数
        let db_res = db.with(|c| {
            let changed = c.execute(
                "UPDATE sr_frames SET compressed = 1, bytes = ?1
                 WHERE id = ?2
                   AND rel_path = ?3
                   AND COALESCE(ocr_status, 'legacy') NOT IN ('pending', 'failed')
                   AND (?4 = 0 OR COALESCE(starred, 0) = 0)",
                params![actual_old_bytes.max(0), id, expected_rel, keep_starred_flag],
            )?;
            if changed > 0 {
                crate::screen_record::invalidate_frame_bytes_cache();
            }
            Ok(changed > 0)
        });
        match db_res {
            Ok(true) => FrameOpOutcome::Done { bytes_freed: 0 },
            Ok(false) => FrameOpOutcome::Skipped,
            Err(_) => FrameOpOutcome::Failed,
        }
    }
}

/// 崩溃安全迁移单帧到新目录：物理等价路径跳过、目标碰撞自动生成唯一文件名、单事务 `UPDATE (changed > 0)` + 登记旧图待删 → 提交 → 删旧图（B6 / I5）。
fn migrate_frame_in_db(
    db: &crate::storage::Db,
    paths: &AppPaths,
    old_cfg: &ScreenRecordSettings,
    next_cfg: &ScreenRecordSettings,
    id: i64,
    old_rel: &str,
    ts_ms: i64,
) -> FrameOpOutcome {
    let src_abs = resolve_frame_abs_path(paths, old_cfg, old_rel);
    if !src_abs.exists() {
        return FrameOpOutcome::Skipped;
    }
    let dt = Local
        .timestamp_millis_opt(ts_ms)
        .single()
        .unwrap_or_else(Local::now);
    let day_dir = dt.format("%Y-%m-%d").to_string();
    let base_file_name = src_abs
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| format!("{id}.jpg"));
    let (mut new_stored, mut dst_abs) =
        make_new_frame_path(paths, next_cfg, &day_dir, &base_file_name);

    if same_physical_path(&src_abs, &dst_abs) {
        return FrameOpOutcome::Skipped;
    }
    if let Some(parent) = dst_abs.parent() {
        if std::fs::create_dir_all(parent).is_err() {
            return FrameOpOutcome::Failed;
        }
    }
    // 若目标目录已存在同名不同文件，绝不覆盖或失败时误删既有目标文件，改为生成唯一文件名（I5）
    if dst_abs.exists() {
        let unique_name = format!("m-{}-{base_file_name}", uuid::Uuid::new_v4().simple());
        let pair = make_new_frame_path(paths, next_cfg, &day_dir, &unique_name);
        new_stored = pair.0;
        dst_abs = pair.1;
    }

    let src_len = file_size(&src_abs);
    let copied = std::fs::copy(&src_abs, &dst_abs)
        .and_then(|n| {
            if n != src_len {
                return Ok(false);
            }
            let f = std::fs::OpenOptions::new().write(true).open(&dst_abs)?;
            f.sync_all()?;
            Ok(true)
        })
        .unwrap_or(false);
    if !copied {
        let _ = std::fs::remove_file(&dst_abs);
        return FrameOpOutcome::Failed;
    }

    let tx_res: AppResult<Option<(String, i64)>> = db.with(|c| {
        let tx = c.unchecked_transaction()?;
        let changed = tx.execute(
            "UPDATE sr_frames SET rel_path = ?1, file_rev = COALESCE(file_rev, 1) + 1 WHERE id = ?2 AND rel_path = ?3",
            params![new_stored, id, old_rel],
        )?;
        if changed == 0 {
            return Ok(None);
        }
        let new_rev: i64 = tx
            .query_row(
                "SELECT COALESCE(file_rev, 1) FROM sr_frames WHERE id = ?1",
                [id],
                |r| r.get(0),
            )
            .unwrap_or(2);
        let key = enqueue_pending_unlink_tx(&tx, &src_abs)?;
        tx.commit()?;
        Ok(Some((key, new_rev)))
    });

    match tx_res {
        Ok(Some((key, new_rev))) => {
            if new_rev > 1 {
                crate::screen_record::thumbs::rename_thumb_rev(paths, id, new_rev - 1, new_rev);
            }
            match try_unlink_and_clear_key(db, &key, &src_abs) {
                Ok(_) => FrameOpOutcome::Done { bytes_freed: 0 },
                Err(_) => FrameOpOutcome::Partial {
                    failed_unlink: true,
                },
            }
        }
        Ok(None) => {
            // 迁移期间原记录已被删除或路径已变更：清理刚复制的未引用副本，不触碰源文件
            let _ = std::fs::remove_file(&dst_abs);
            FrameOpOutcome::Skipped
        }
        Err(_) => {
            let _ = std::fs::remove_file(&dst_abs);
            FrameOpOutcome::Failed
        }
    }
}

/// 枚举所有仍被屏幕时间、剪贴板、键鼠统计引用的图标文件名（小写）。任何 SQL 异常向上传播，绝不静默误删引用图标（I4）。
fn collect_referenced_icon_names(conn: &Connection) -> AppResult<HashSet<String>> {
    let mut set = HashSet::new();
    for sql in [
        "SELECT icon_rel_path FROM sr_apps WHERE icon_rel_path IS NOT NULL",
        "SELECT source_icon FROM clipboard_items WHERE source_icon IS NOT NULL",
        "SELECT app_icon FROM input_hourly_stats WHERE app_icon IS NOT NULL",
    ] {
        let mut stmt = conn.prepare(sql)?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        for rel in rows {
            let rel = rel?;
            if let Some(name) = Path::new(&rel).file_name().and_then(|n| n.to_str()) {
                set.insert(name.to_ascii_lowercase());
            }
        }
    }
    Ok(set)
}

pub fn run_maintenance(
    app: &AppHandle,
    policy: MaintenancePolicyInput,
) -> AppResult<ScreenRecordMaintenanceRun> {
    let _maint_guard = MAINT_LOCK.lock();
    run_maintenance_locked(app, policy, None, false)
}

/// 生产维护分批扫描 SQL（覆盖索引 `idx_sr_frames_ts_maint_cover`，严格在 `LIMIT` 前做 `(ts_ms, id)` 联合键集分页，
/// 同毫秒超过单批上限也不会漏行或重复，同时与 `EXPLAIN QUERY PLAN` 测试共用同一常量，Item 4）。
pub(crate) const MAINT_SCAN_BATCH_SQL: &str =
    "SELECT id, ts_ms, compressed, starred
     FROM sr_frames
     WHERE ts_ms < ?1 AND (ts_ms, id) > (?2, ?3)
     ORDER BY ts_ms ASC, id ASC
     LIMIT ?4";

/// 分批走覆盖索引 `idx_sr_frames_ts_maint_cover` 筛选待过期/待压缩帧，每次持 DB 锁最多扫 500 行，
/// 避免长维护在单次互斥锁内扫描整表阻塞 1 秒计时主线程（P1-01 / P2-01 / Item 4 / Item 8）。
pub(crate) fn select_maintenance_candidates_batched_cancellable(
    db: &crate::storage::Db,
    expire_cutoff: Option<i64>,
    compress_cutoff: Option<i64>,
    keep_starred: bool,
    cancel: Option<&AtomicBool>,
) -> AppResult<(Vec<i64>, Vec<(i64, String)>, bool)> {
    let Some(cutoff) = (match (expire_cutoff, compress_cutoff) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    }) else {
        return Ok((Vec::new(), Vec::new(), false));
    };

    const BATCH_LIMIT: i64 = 500;
    let mut to_expire: Vec<i64> = Vec::new();
    let mut compress_ids: Vec<i64> = Vec::new();
    let mut cursor_ts: i64 = i64::MIN;
    let mut cursor_id: i64 = i64::MIN;

    loop {
        if cancel.is_some_and(|c| c.load(Ordering::SeqCst)) {
            return Ok((to_expire, Vec::new(), true));
        }
        let batch: Vec<(i64, i64, bool, bool)> = db.with(|c| {
            let mut stmt = c.prepare(MAINT_SCAN_BATCH_SQL)?;
            let rows = stmt.query_map(params![cutoff, cursor_ts, cursor_id, BATCH_LIMIT], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)? != 0,
                    r.get::<_, i64>(3)? != 0,
                ))
            })?;
            let mut out = Vec::new();
            for r in rows {
                out.push(r?);
            }
            Ok(out)
        })?;

        let fetched_total = batch.len();
        if fetched_total == 0 {
            break;
        }
        if let Some(&(last_id, last_ts, _, _)) = batch.last() {
            cursor_ts = last_ts;
            cursor_id = last_id;
        }
        for (id, ts_ms, compressed, starred) in batch {
            if let Some(ec) = expire_cutoff {
                if ts_ms < ec {
                    if !(keep_starred && starred) {
                        to_expire.push(id);
                    }
                    continue;
                }
            }
            if let Some(cc) = compress_cutoff {
                if ts_ms < cc && !compressed && !(keep_starred && starred) {
                    compress_ids.push(id);
                }
            }
        }
        if (fetched_total as i64) < BATCH_LIMIT {
            break;
        }
    }

    // 仅对真正需要压缩的 ID 分批按主键查 rel_path（每批 100 条，毫秒级持锁，支持退出中断）
    let mut to_compress: Vec<(i64, String)> = Vec::with_capacity(compress_ids.len());
    for chunk in compress_ids.chunks(100) {
        if cancel.is_some_and(|c| c.load(Ordering::SeqCst)) {
            return Ok((to_expire, to_compress, true));
        }
        let fetched: Vec<(i64, String)> = db.with(|c| {
            let mut stmt = c.prepare(
                "SELECT rel_path
                 FROM sr_frames
                 WHERE id = ?1
                   AND COALESCE(ocr_status, 'legacy') NOT IN ('pending', 'failed')",
            )?;
            let mut out = Vec::with_capacity(chunk.len());
            for &id in chunk {
                if let Some(rel) = stmt
                    .query_row([id], |r| r.get::<_, String>(0))
                    .optional()?
                {
                    out.push((id, rel));
                }
            }
            Ok(out)
        })?;
        to_compress.extend(fetched);
    }

    Ok((to_expire, to_compress, false))
}

#[cfg(test)]
pub(crate) fn select_maintenance_candidates_batched(
    db: &crate::storage::Db,
    expire_cutoff: Option<i64>,
    compress_cutoff: Option<i64>,
    keep_starred: bool,
) -> AppResult<(Vec<i64>, Vec<(i64, String)>)> {
    let (e, c, _) = select_maintenance_candidates_batched_cancellable(
        db,
        expire_cutoff,
        compress_cutoff,
        keep_starred,
        None,
    )?;
    Ok((e, c))
}

fn run_maintenance_locked(
    app: &AppHandle,
    policy: MaintenancePolicyInput,
    cancel: Option<&AtomicBool>,
    skip_initial_flush: bool,
) -> AppResult<ScreenRecordMaintenanceRun> {
    let st = state(app);
    // 先冲刷历史崩溃/占用残留的待删文件队列（可中断，R7 / B6）
    let mut interrupted = if skip_initial_flush {
        cancel.is_some_and(|c| c.load(Ordering::SeqCst))
    } else {
        let (_, _, was_interrupted) = flush_pending_unlinks_cancellable(&st.db, cancel);
        was_interrupted
    };

    let cfg_now = st.settings().screen_record;
    let target_kb = policy.compress_target_kb.clamp(40, 1000);
    let now = now_ms();

    let expire_cutoff = if policy.expire_after_days > 0 {
        Some(now - i64::from(policy.expire_after_days) * 86_400_000)
    } else {
        None
    };
    let compress_cutoff = if policy.compress_after_days > 0 {
        Some(now - i64::from(policy.compress_after_days) * 86_400_000)
    } else {
        None
    };

    let (to_expire, to_compress) = if interrupted {
        (Vec::new(), Vec::new())
    } else {
        let (e, c, scan_interrupted) = select_maintenance_candidates_batched_cancellable(
            &st.db,
            expire_cutoff,
            compress_cutoff,
            policy.keep_starred,
            cancel,
        )?;
        interrupted = scan_interrupted;
        (e, c)
    };

    let mut deleted_count = 0usize;
    let mut compressed_count = 0usize;
    let mut bytes_freed = 0u64;
    let mut failed_count = 0usize;

    // 1. 删除过期帧（崩溃安全：单事务删库 + 登记待删 → 提交后删文件；单帧边界响应退出信号，Item 8）
    if !interrupted {
        for id in to_expire {
            if cancel.is_some_and(|c| c.load(Ordering::SeqCst)) {
                interrupted = true;
                break;
            }
            match expire_frame_in_db(&st.db, &st.paths, &cfg_now, id, policy.keep_starred) {
                FrameOpOutcome::Done { bytes_freed: freed } => {
                    deleted_count += 1;
                    bytes_freed = bytes_freed.saturating_add(freed);
                }
                FrameOpOutcome::Partial { failed_unlink } => {
                    deleted_count += 1;
                    if failed_unlink {
                        failed_count += 1;
                    }
                }
                FrameOpOutcome::Skipped => {}
                FrameOpOutcome::Failed => failed_count += 1,
            }
        }
    }

    // 2. 压缩历史原图（崩溃安全：写入新唯一文件名 → 单事务更新 DB + 登记旧图待删 → 提交后删旧图；单帧边界响应退出信号，Item 8）
    if !interrupted {
        for (id, rel) in to_compress {
            if cancel.is_some_and(|c| c.load(Ordering::SeqCst)) {
                interrupted = true;
                break;
            }
            match compress_frame_in_db(
                &st.db,
                &st.paths,
                &cfg_now,
                id,
                &rel,
                target_kb,
                policy.keep_starred,
            ) {
                FrameOpOutcome::Done { bytes_freed: freed } => {
                    compressed_count += 1;
                    bytes_freed = bytes_freed.saturating_add(freed);
                }
                FrameOpOutcome::Partial { failed_unlink } => {
                    compressed_count += 1;
                    if failed_unlink {
                        failed_count += 1;
                    }
                }
                FrameOpOutcome::Skipped => {}
                FrameOpOutcome::Failed => failed_count += 1,
            }
        }
    }

    let summary = ScreenRecordMaintenanceRun {
        finished_at_ms: now_ms(),
        compressed_count,
        deleted_count,
        bytes_freed,
        failed_count,
        compress_target_kb: target_kb,
    };

    // 若因应用退出在半途中断（或写记录前最后复核已取消），则不写入 last_maintenance 完工时间戳，确保下次启动继续完成剩余维护（R7 / Item 8）
    if !interrupted && !cancel.is_some_and(|c| c.load(Ordering::SeqCst)) {
        // 通过共享 SETTINGS_LOCK 仅更新 last_maintenance，绝不回填过期的策略字段覆盖并发修改（P2-02）
        if let Err(err) = crate::commands::system::update_settings_with(app, |next| {
            next.screen_record.last_maintenance = Some(summary.clone());
        }) {
            tracing::warn!("保存维护执行记录失败：{err}");
        }
    }
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("storage"));

    Ok(summary)
}

/// 后台每日自动维护检查：通过可中断 `acquire_maint_lock_cancellable` 拿锁并先可中断冲刷待删队列，再按最新策略执行每日维护（R7 / Important 4）。
pub fn maybe_run_auto_maintenance(app: &AppHandle) {
    let rt = auto_maint_rt();
    let Some(_maint_guard) = acquire_maint_lock_cancellable(&MAINT_LOCK, &rt.stop) else {
        return;
    };
    let (_, _, flush_interrupted) =
        flush_pending_unlinks_cancellable(&state(app).db, Some(&rt.stop));
    if flush_interrupted || rt.stop.load(Ordering::SeqCst) {
        return;
    }
    let cfg = state(app).settings().screen_record;
    if !cfg.auto_maintenance || (cfg.compress_after_days == 0 && cfg.expire_after_days == 0) {
        return;
    }
    let last_at = cfg
        .last_maintenance
        .as_ref()
        .map(|r| r.finished_at_ms)
        .unwrap_or(0);
    if now_ms() - last_at < 20 * 3_600_000 {
        return;
    }
    let policy = MaintenancePolicyInput {
        compress_after_days: cfg.compress_after_days,
        compress_target_kb: cfg.compress_target_kb,
        expire_after_days: cfg.expire_after_days,
        keep_starred: cfg.keep_starred,
        auto_maintenance: cfg.auto_maintenance,
    };
    if let Err(err) = run_maintenance_locked(app, policy, Some(&rt.stop), true) {
        tracing::warn!("屏幕时间后台自动维护执行失败：{err}");
    }
}

// ── 自定义图片保存位置 + 可选旧图迁移 ──

pub fn set_capture_dir(
    app: &AppHandle,
    dir: Option<String>,
    migrate_existing: bool,
) -> AppResult<SetCaptureDirResult> {
    let _maint_guard = MAINT_LOCK.lock();
    let st = state(app);
    let old_cfg = st.settings().screen_record;
    let default_dir = default_frames_dir(&st.paths);

    let cleaned = dir
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let (target_dir, is_custom, next_setting) = match cleaned {
        None => (default_dir.clone(), false, String::new()),
        Some(raw) => {
            let candidate = PathBuf::from(&raw);
            if !candidate.is_absolute() {
                return Err(AppError::msg("请选择有效的绝对路径文件夹"));
            }
            if same_physical_path(&candidate, &default_dir) {
                (default_dir.clone(), false, String::new())
            } else {
                (candidate, true, raw)
            }
        }
    };

    // 校验目录可创建且可写（使用唯一文件名 + 排他创建，绝不覆盖或误删目标目录里已有同名文件，Important 3）
    std::fs::create_dir_all(&target_dir)
        .map_err(|e| AppError::msg(format!("无法创建目录 {}：{e}", target_dir.display())))?;
    let probe = target_dir.join(format!(
        ".clipflow-write-probe-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
        .and_then(|mut f| {
            use std::io::Write;
            f.write_all(b"ok")
        })
        .map_err(|e| AppError::msg(format!("该目录不可写入 {}：{e}", target_dir.display())))?;
    let _ = std::fs::remove_file(&probe);

    // 立即向 Tauri asset: 协议动态放行新目录（无需重启即可直接渲染 <img>）
    let _ = app
        .asset_protocol_scope()
        .allow_directory(&target_dir, true);

    let mut migrated_count = 0usize;
    let mut failed_count = 0usize;

    if migrate_existing {
        let frames: Vec<(i64, String, i64)> = st.db.with(|c| {
            let mut stmt = c.prepare("SELECT id, rel_path, ts_ms FROM sr_frames")?;
            let rows = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                ))
            })?;
            let mut out = Vec::new();
            for r in rows {
                out.push(r?);
            }
            Ok(out)
        })?;

        let mut next_cfg_preview = old_cfg.clone();
        next_cfg_preview.capture_dir = next_setting.clone();

        for (id, old_rel, ts_ms) in frames {
            match migrate_frame_in_db(
                &st.db,
                &st.paths,
                &old_cfg,
                &next_cfg_preview,
                id,
                &old_rel,
                ts_ms,
            ) {
                FrameOpOutcome::Done { .. } => migrated_count += 1,
                FrameOpOutcome::Partial { .. } => migrated_count += 1,
                FrameOpOutcome::Skipped => {}
                FrameOpOutcome::Failed => failed_count += 1,
            }
        }
    }

    crate::commands::system::update_settings_with(app, |next| {
        next.screen_record.capture_dir = next_setting;
    })?;
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("storage"));

    Ok(SetCaptureDirResult {
        frames_dir: target_dir.display().to_string(),
        is_custom,
        migrated_count,
        failed_count,
    })
}

pub fn open_frames_dir(app: &AppHandle) -> AppResult<()> {
    let st = state(app);
    let cfg = st.settings().screen_record;
    let dir = active_frames_dir(&st.paths, &cfg);
    std::fs::create_dir_all(&dir)?;
    app.opener()
        .open_path(dir.to_string_lossy(), None::<&str>)
        .map_err(|e| AppError::msg(e.to_string()))
}

pub fn clear_storage_cache(app: &AppHandle, kind: &str) -> AppResult<ClearCacheResult> {
    let st = state(app);
    if kind == "thumbs" {
        let (bytes_freed, failed) = crate::screen_record::thumbs::clear_all_thumbs(&st.paths);
        let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("storage"));
        return Ok(ClearCacheResult {
            bytes_freed,
            failed,
        });
    }
    let target = match kind {
        "temp" => st.paths.temp(),
        "exports" => st.paths.root().join("screen_record").join("exports"),
        "icons" => st.paths.app_icons(),
        _ => return Err(AppError::msg("未知的缓存清理类型")),
    };
    // 清理共享图标目录时保留仍被屏幕时间、剪贴板与键鼠统计引用的图标；查询失败时中止清理绝不误删（I4）
    let referenced_icons: HashSet<String> = if kind == "icons" {
        st.db.with(|c| collect_referenced_icon_names(c))?
    } else {
        HashSet::new()
    };

    let mut bytes_freed = 0u64;
    let mut failed = 0usize;
    if let Ok(entries) = std::fs::read_dir(&target) {
        for entry in entries.flatten() {
            let p = entry.path();
            if kind == "icons" {
                if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                    if referenced_icons.contains(&name.to_ascii_lowercase()) {
                        continue;
                    }
                }
            }
            let sz = if p.is_dir() {
                dir_size(&p)
            } else {
                file_size(&p)
            };
            let res = if p.is_dir() {
                std::fs::remove_dir_all(&p)
            } else {
                std::fs::remove_file(&p)
            };
            if res.is_ok() {
                bytes_freed = bytes_freed.saturating_add(sz);
            } else {
                failed += 1;
            }
        }
    }
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("storage"));
    Ok(ClearCacheResult {
        bytes_freed,
        failed,
    })
}

pub fn toggle_frame_star(app: &AppHandle, frame_id: i64, starred: bool) -> AppResult<bool> {
    let ok = state(app).db.with(|c| {
        let changed = c.execute(
            "UPDATE sr_frames SET starred = ?1 WHERE id = ?2",
            params![if starred { 1 } else { 0 }, frame_id],
        )?;
        Ok(changed > 0)
    })?;
    if ok {
        let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("frames"));
    }
    Ok(ok)
}

/// 更新单帧个人备注并同步全文索引（供全屏时间线「有备注」筛选与详情页编辑）。
pub fn update_frame_note(app: &AppHandle, frame_id: i64, note: &str) -> AppResult<bool> {
    let ok = state(app)
        .db
        .with(|c| repo::update_frame_note(c, frame_id, note))?;
    if ok {
        let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("frames"));
    }
    Ok(ok)
}

/// 在系统文件管理器中打开并选中该截图文件。
pub fn reveal_frame_in_folder(app: &AppHandle, frame_id: i64) -> AppResult<()> {
    let st = state(app);
    let cfg = st.settings().screen_record;
    let Some(frame) = st.db.with(|c| repo::get_frame_by_id(c, frame_id))? else {
        return Err(AppError::msg("未找到对应的截图记录"));
    };
    let abs = resolve_frame_abs_path(&st.paths, &cfg, &frame.rel_path);
    if !abs.exists() {
        return Err(AppError::msg("截图文件不存在或已被移动"));
    }
    #[cfg(target_os = "windows")]
    {
        let arg = format!("/select,{}", abs.to_string_lossy());
        let _ = std::process::Command::new("explorer.exe").arg(arg).spawn();
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open").arg("-R").arg(&abs).spawn();
        return Ok(());
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let target = abs.parent().unwrap_or(abs.as_path());
        app.opener()
            .open_path(target.to_string_lossy(), None::<&str>)
            .map_err(|e| AppError::msg(e.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::screen_record::{insert_frame, upsert_app, InsertFrameParams, UpsertAppParams};
    use crate::storage::Db;

    #[test]
    fn storage_stats_and_maintenance_preview_respect_starred_and_compressed() {
        let db = Db::open_in_memory().unwrap();
        let now = now_ms();
        let day_40_ago = now - 40 * 86_400_000;
        let day_100_ago = now - 100 * 86_400_000;

        db.with(|c| {
            let app = upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: "code.exe",
                    display_name: "VS Code",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: Some("#2f6fe4"),
                    default_stage: "flow",
                },
            )?;

            // 1. 今日原图（不压缩不过期）
            insert_frame(
                c,
                &InsertFrameParams {
                    ts_ms: now - 30_000,
                    session_id: None,
                    app_id: app.id,
                    title_id: None,
                    rel_path: "screen_record/today/1.jpg",
                    width: 1920,
                    height: 1080,
                    bytes: 400_000,
                    dhash_hex: "aa",
                    ocr_text: "hello",
                    ocr_blocks_json: None,
                    redactions_json: None,
                    kpm: 10,
                    fts_extra: "VS Code",
                },
            )?;
            // 2. 40 天前原图（应进入待压缩）
            insert_frame(
                c,
                &InsertFrameParams {
                    ts_ms: day_40_ago,
                    session_id: None,
                    app_id: app.id,
                    title_id: None,
                    rel_path: "screen_record/old/2.jpg",
                    width: 1920,
                    height: 1080,
                    bytes: 500_000,
                    dhash_hex: "bb",
                    ocr_text: "",
                    ocr_blocks_json: None,
                    redactions_json: None,
                    kpm: 0,
                    fts_extra: "VS Code",
                },
            )?;
            // 3. 100 天前普通原图（应进入待删除）
            insert_frame(
                c,
                &InsertFrameParams {
                    ts_ms: day_100_ago,
                    session_id: None,
                    app_id: app.id,
                    title_id: None,
                    rel_path: "screen_record/ancient/3.jpg",
                    width: 1920,
                    height: 1080,
                    bytes: 600_000,
                    dhash_hex: "cc",
                    ocr_text: "",
                    ocr_blocks_json: None,
                    redactions_json: None,
                    kpm: 0,
                    fts_extra: "VS Code",
                },
            )?;
            // 4. 100 天前已收藏原图（keep_starred=true 时必须保留）
            let starred_id = insert_frame(
                c,
                &InsertFrameParams {
                    ts_ms: day_100_ago - 10_000,
                    session_id: None,
                    app_id: app.id,
                    title_id: None,
                    rel_path: "screen_record/ancient/4.jpg",
                    width: 1920,
                    height: 1080,
                    bytes: 700_000,
                    dhash_hex: "dd",
                    ocr_text: "",
                    ocr_blocks_json: None,
                    redactions_json: None,
                    kpm: 0,
                    fts_extra: "VS Code",
                },
            )?;
            c.execute("UPDATE sr_frames SET starred = 1 WHERE id = ?1", [starred_id])?;

            let (summary, days, _app_days, apps, _hours) =
                query_db_storage_stats(c, &today_day_key())?;
            assert_eq!(summary.count, 4);
            assert_eq!(summary.starred_count, 1);
            assert_eq!(summary.bytes, 2_200_000);
            assert_eq!(days.len(), 3);
            assert_eq!(apps.len(), 1);
            assert_eq!(apps[0].spark30d.len(), 30);

            let pv = preview_maintenance_from_db(
                c,
                &MaintenancePolicyInput {
                    compress_after_days: 30,
                    compress_target_kb: 240,
                    expire_after_days: 90,
                    keep_starred: true,
                    auto_maintenance: false,
                },
                now,
            )?;
            assert_eq!(pv.compress_count, 1);
            assert_eq!(pv.compress_bytes, 500_000);
            assert_eq!(pv.expire_count, 1);
            assert_eq!(pv.expire_bytes, 600_000);
            assert_eq!(pv.expire_starred_kept, 1);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn historical_frame_dirs_collects_custom_absolute_roots() {
        let db = Db::open_in_memory().unwrap();
        db.with(|c| {
            let app = repo::upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: "code.exe",
                    display_name: "VS Code",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "flow",
                },
            )?;
            let custom_file = std::env::temp_dir()
                .join("clipflow-custom-frames")
                .join("2026-12-12")
                .join("a.webp");
            let custom_str = custom_file.to_string_lossy().replace('\\', "/");
            repo::insert_frame(
                c,
                &InsertFrameParams {
                    ts_ms: 1_765_500_000_000,
                    session_id: None,
                    app_id: app.id,
                    title_id: None,
                    rel_path: &custom_str,
                    width: 1280,
                    height: 720,
                    bytes: 1000,
                    dhash_hex: "aa",
                    ocr_text: "",
                    ocr_blocks_json: None,
                    redactions_json: None,
                    kpm: 0,
                    fts_extra: "VS Code",
                },
            )?;
            repo::insert_frame(
                c,
                &InsertFrameParams {
                    ts_ms: 1_765_500_010_000,
                    session_id: None,
                    app_id: app.id,
                    title_id: None,
                    rel_path: "screen_record/2026-12-12/b.webp",
                    width: 1280,
                    height: 720,
                    bytes: 1000,
                    dhash_hex: "bb",
                    ocr_text: "",
                    ocr_blocks_json: None,
                    redactions_json: None,
                    kpm: 0,
                    fts_extra: "VS Code",
                },
            )?;

            let dirs = list_historical_frame_dirs(c)?;
            assert_eq!(dirs.len(), 1);
            assert_eq!(dirs[0], std::env::temp_dir().join("clipflow-custom-frames"));
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn collect_referenced_icon_names_checks_sr_clipboard_and_input_stats() {
        let db = Db::open_in_memory().unwrap();
        db.with(|c| {
            repo::upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: "code.exe",
                    display_name: "VS Code",
                    exe_path: None,
                    icon_rel_path: Some("app-icons/VSCode.png"),
                    dominant_color: None,
                    default_stage: "flow",
                },
            )?;
            c.execute(
                "INSERT INTO clipboard_items (type, hash, source_icon, created_at, last_used_at)
                 VALUES ('text', 'h1', 'app-icons/Chrome.PNG', 1, 1)",
                [],
            )?;
            c.execute(
                "INSERT INTO input_hourly_stats (day, hour, app_id, app_name, app_icon, keystrokes)
                 VALUES ('2026-12-12', 10, 'wt.exe', 'Terminal', 'app-icons/Terminal.png', 10)",
                [],
            )?;

            let set = collect_referenced_icon_names(c)?;
            assert!(set.contains("vscode.png"));
            assert!(set.contains("chrome.png"));
            assert!(set.contains("terminal.png"));
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn crash_safe_expire_compress_migrate_and_pending_unlink_queue() {
        let tmp_root = std::env::temp_dir().join(format!(
            "clipflow-sr-storage-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let paths = AppPaths::for_test(tmp_root.clone());
        let db = Db::open_in_memory().unwrap();
        let cfg = ScreenRecordSettings::default();

        // 生成一张真实的高熵大图（确保 JPEG 压缩后确实比原图小）
        let mut raw_img = image::RgbaImage::new(320, 240);
        for (x, y, p) in raw_img.enumerate_pixels_mut() {
            *p = image::Rgba([
                ((x * 3) % 256) as u8,
                ((y * 5) % 256) as u8,
                (((x + y) * 7) % 256) as u8,
                255,
            ]);
        }

        let day_dir = paths.root().join("screen_record").join("2026-12-12");
        std::fs::create_dir_all(&day_dir).unwrap();
        let compress_rel = "screen_record/2026-12-12/orig.png";
        let compress_abs = paths.abs(compress_rel);
        raw_img.save(&compress_abs).unwrap();
        let real_disk_sz = file_size(&compress_abs);
        assert!(real_disk_sz > 10_000);

        let expire_rel = "screen_record/2026-12-12/old.jpg";
        let expire_abs = paths.abs(expire_rel);
        std::fs::write(&expire_abs, vec![1u8; 4096]).unwrap();

        let starred_rel = "screen_record/2026-12-12/starred.jpg";
        let starred_abs = paths.abs(starred_rel);
        std::fs::write(&starred_abs, vec![2u8; 4096]).unwrap();

        let (compress_id, expire_id, starred_id) = db
            .with(|c| {
                let app = upsert_app(
                    c,
                    &UpsertAppParams {
                        exe_key: "code.exe",
                        display_name: "VS Code",
                        exe_path: None,
                        icon_rel_path: None,
                        dominant_color: None,
                        default_stage: "flow",
                    },
                )?;
                // 故意把 DB bytes 设成远大于磁盘真实体积的旧值，验证 I6 绝不虚报 bytes_freed
                let cid = insert_frame(
                    c,
                    &InsertFrameParams {
                        ts_ms: 1_765_500_000_000,
                        session_id: None,
                        app_id: app.id,
                        title_id: None,
                        rel_path: compress_rel,
                        width: 320,
                        height: 240,
                        bytes: (real_disk_sz as i64) + 5_000_000,
                        dhash_hex: "aa",
                        ocr_text: "compress me",
                        ocr_blocks_json: None,
                        redactions_json: None,
                        kpm: 0,
                        fts_extra: "VS Code",
                    },
                )?;
                let eid = insert_frame(
                    c,
                    &InsertFrameParams {
                        ts_ms: 1_765_500_010_000,
                        session_id: None,
                        app_id: app.id,
                        title_id: None,
                        rel_path: expire_rel,
                        width: 320,
                        height: 240,
                        bytes: 4096,
                        dhash_hex: "bb",
                        ocr_text: "expire me",
                        ocr_blocks_json: None,
                        redactions_json: None,
                        kpm: 0,
                        fts_extra: "VS Code",
                    },
                )?;
                let sid = insert_frame(
                    c,
                    &InsertFrameParams {
                        ts_ms: 1_765_500_020_000,
                        session_id: None,
                        app_id: app.id,
                        title_id: None,
                        rel_path: starred_rel,
                        width: 320,
                        height: 240,
                        bytes: 4096,
                        dhash_hex: "cc",
                        ocr_text: "starred keep",
                        ocr_blocks_json: None,
                        redactions_json: None,
                        kpm: 0,
                        fts_extra: "VS Code",
                    },
                )?;
                c.execute("UPDATE sr_frames SET starred = 1 WHERE id = ?1", [sid])?;
                Ok((cid, eid, sid))
            })
            .unwrap();

        // 1. 验证 keep_starred 保护：starred_id 被跳过且文件与记录保留
        assert!(matches!(
            expire_frame_in_db(&db, &paths, &cfg, starred_id, true),
            FrameOpOutcome::Skipped
        ));
        assert!(starred_abs.exists());

        // 2. 验证过期删除：移除 DB 行 + FTS + 磁盘文件，返回真实释放体积
        match expire_frame_in_db(&db, &paths, &cfg, expire_id, true) {
            FrameOpOutcome::Done { bytes_freed } => assert_eq!(bytes_freed, 4096),
            _ => panic!("expected expire Done"),
        }
        assert!(!expire_abs.exists());

        // 3. 验证压缩：写新唯一文件名、更新 DB rel_path/bytes/compressed、删除旧文件、且 bytes_freed 按真实磁盘体积计算
        match compress_frame_in_db(&db, &paths, &cfg, compress_id, compress_rel, 40, true) {
            FrameOpOutcome::Done { bytes_freed } => {
                assert!(bytes_freed > 0 && bytes_freed < real_disk_sz);
            }
            _ => panic!("expected compress Done"),
        }
        assert!(!compress_abs.exists(), "old original should be unlinked after DB commit");
        let (new_rel, new_bytes, compressed): (String, i64, i64) = db
            .with(|c| {
                Ok(c.query_row(
                    "SELECT rel_path, bytes, compressed FROM sr_frames WHERE id = ?1",
                    [compress_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )?)
            })
            .unwrap();
        assert_ne!(new_rel, compress_rel);
        assert_eq!(compressed, 1);
        let new_abs = paths.abs(&new_rel);
        assert!(new_abs.exists());
        assert_eq!(file_size(&new_abs) as i64, new_bytes);

        // 4. 验证目录迁移目标碰撞保护（I5）：目标目录已存在同名文件时绝不覆盖既有文件
        let custom_dir = tmp_root.join("custom_dst");
        let dt = Local.timestamp_millis_opt(1_765_500_000_000).single().unwrap();
        let dk = dt.format("%Y-%m-%d").to_string();
        let existing_same_name = custom_dir
            .join(&dk)
            .join(new_abs.file_name().unwrap());
        std::fs::create_dir_all(existing_same_name.parent().unwrap()).unwrap();
        std::fs::write(&existing_same_name, b"pre-existing-precious-file").unwrap();

        let mut next_cfg = cfg.clone();
        next_cfg.capture_dir = custom_dir.to_string_lossy().to_string();
        assert!(matches!(
            migrate_frame_in_db(
                &db,
                &paths,
                &cfg,
                &next_cfg,
                compress_id,
                &new_rel,
                1_765_500_000_000,
            ),
            FrameOpOutcome::Done { .. }
        ));
        assert_eq!(
            std::fs::read(&existing_same_name).unwrap(),
            b"pre-existing-precious-file",
            "migration must never overwrite an existing file at destination"
        );
        assert!(!new_abs.exists(), "source file should be unlinked after migration");

        // 5. 验证 pending_unlinks 崩溃恢复冲刷（B6）
        let orphan = tmp_root.join("orphan.tmp");
        std::fs::write(&orphan, b"orphan").unwrap();
        db.with(|c| {
            let tx = c.unchecked_transaction()?;
            enqueue_pending_unlink_tx(&tx, &orphan)?;
            tx.commit()?;
            Ok(())
        })
        .unwrap();
        let (cleaned, failed) = flush_pending_unlinks(&db);
        assert_eq!(cleaned, 1);
        assert_eq!(failed, 0);
        assert!(!orphan.exists());

        let _ = std::fs::remove_dir_all(&tmp_root);
    }

    #[test]
    fn pending_unlinks_survive_real_disk_db_reopen_and_reap_orphan_file() {
        let tmp_root = std::env::temp_dir().join(format!(
            "clipflow-sr-reopen-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp_root).unwrap();
        let db_path = tmp_root.join("chenocr.db");
        let orphan = tmp_root.join("after_crash.webp");
        std::fs::write(&orphan, b"stale frame bytes").unwrap();

        // 进程 1：事务登记待删后立即落盘退出（模拟删库提交后进程崩溃，文件尚未 unlink）
        {
            let db1 = Db::open(&db_path).unwrap();
            db1.with(|c| {
                let tx = c.unchecked_transaction()?;
                enqueue_pending_unlink_tx(&tx, &orphan)?;
                tx.commit()?;
                Ok(())
            })
            .unwrap();
        }
        assert!(orphan.exists());

        // 进程 2：重新打开磁盘 SQLite 库并冲刷待删队列
        {
            let db2 = Db::open(&db_path).unwrap();
            let (cleaned, failed) = flush_pending_unlinks(&db2);
            assert_eq!(cleaned, 1);
            assert_eq!(failed, 0);
            assert!(!orphan.exists(), "reopened process must reap persisted pending unlink");
            let remaining: i64 = db2
                .with(|c| {
                    Ok(c.query_row(
                        "SELECT COUNT(*) FROM kv WHERE key LIKE ?1",
                        [format!("{PENDING_UNLINK_PREFIX}%")],
                        |r| r.get(0),
                    )?)
                })
                .unwrap();
            assert_eq!(remaining, 0);
        }

        // I3-1：模拟自定义保存目录暂时离线（capture_root 不存在），NotFound 不得误删待删队列；目录恢复后再回收
        let offline_root = tmp_root.join("offline_mount");
        let offline_file = offline_root.join("2026-12-12").join("stale.webp");
        {
            let db3 = Db::open(&db_path).unwrap();
            db3.with(|c| {
                let tx = c.unchecked_transaction()?;
                enqueue_pending_unlink_tx(&tx, &offline_file)?;
                tx.commit()?;
                Ok(())
            })
            .unwrap();
            // 离线态冲刷：保留在队列中
            let (cleaned, failed) = flush_pending_unlinks(&db3);
            assert_eq!(cleaned, 0);
            assert_eq!(failed, 1);

            // 目录恢复上线且文件重新可见 → 再次冲刷成功删除并清空队列
            std::fs::create_dir_all(offline_file.parent().unwrap()).unwrap();
            std::fs::write(&offline_file, b"recovered orphan").unwrap();
            let (cleaned2, failed2) = flush_pending_unlinks(&db3);
            assert_eq!(cleaned2, 1);
            assert_eq!(failed2, 0);
            assert!(!offline_file.exists());
        }

        let _ = std::fs::remove_dir_all(&tmp_root);
    }

    #[test]
    fn legacy_recompress_converts_large_frames_and_respects_pending_and_starred() {
        let tmp_root = std::env::temp_dir().join(format!(
            "clipflow-sr-recompress-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let paths = AppPaths::for_test(tmp_root.clone());
        let db = Db::open_in_memory().unwrap();
        let cfg = ScreenRecordSettings::default();

        // 构造 1600×900 高熵 PNG（> 300 KB）模拟历史无损大图
        let mut raw_img = image::RgbaImage::new(1600, 900);
        for (x, y, p) in raw_img.enumerate_pixels_mut() {
            *p = image::Rgba([
                ((x.wrapping_mul(3) ^ y) & 255) as u8,
                ((y.wrapping_mul(5) + x) & 255) as u8,
                ((x ^ y.wrapping_mul(7)) & 255) as u8,
                255,
            ]);
        }
        let day_dir = paths.root().join("screen_record").join("2026-12-16");
        std::fs::create_dir_all(&day_dir).unwrap();
        let big_rel = "screen_record/2026-12-16/big.png";
        let big_abs = paths.abs(big_rel);
        raw_img.save(&big_abs).unwrap();
        let orig_bytes = file_size(&big_abs) as i64;
        assert!(orig_bytes > LEGACY_RECOMPRESS_MIN_BYTES);

        let big_id = db
            .with(|c| {
                let app = upsert_app(
                    c,
                    &UpsertAppParams {
                        exe_key: "code.exe",
                        display_name: "VS Code",
                        exe_path: None,
                        icon_rel_path: None,
                        dominant_color: None,
                        default_stage: "flow",
                    },
                )?;
                let id_ok = insert_frame(
                    c,
                    &InsertFrameParams {
                        ts_ms: 1_765_800_000_000,
                        session_id: None,
                        app_id: app.id,
                        title_id: None,
                        rel_path: big_rel,
                        width: 1600,
                        height: 900,
                        bytes: orig_bytes,
                        dhash_hex: "aa",
                        ocr_text: "ready",
                        ocr_blocks_json: None,
                        redactions_json: None,
                        kpm: 0,
                        fts_extra: "VS Code",
                    },
                )?;
                // 待补识帧必须跳过
                crate::storage::screen_record::insert_frame_with_ocr_status(
                    c,
                    &InsertFrameParams {
                        ts_ms: 1_765_800_010_000,
                        session_id: None,
                        app_id: app.id,
                        title_id: None,
                        rel_path: "screen_record/2026-12-16/pending.png",
                        width: 1600,
                        height: 900,
                        bytes: 500_000,
                        dhash_hex: "bb",
                        ocr_text: "",
                        ocr_blocks_json: None,
                        redactions_json: None,
                        kpm: 0,
                        fts_extra: "VS Code",
                    },
                    "pending",
                    None,
                    false,
                    "pending",
                )?;
                // 已收藏帧在 keep_starred=true 时必须跳过
                let sid = insert_frame(
                    c,
                    &InsertFrameParams {
                        ts_ms: 1_765_800_020_000,
                        session_id: None,
                        app_id: app.id,
                        title_id: None,
                        rel_path: "screen_record/2026-12-16/starred.png",
                        width: 1600,
                        height: 900,
                        bytes: 500_000,
                        dhash_hex: "cc",
                        ocr_text: "starred",
                        ocr_blocks_json: None,
                        redactions_json: None,
                        kpm: 0,
                        fts_extra: "VS Code",
                    },
                )?;
                c.execute("UPDATE sr_frames SET starred = 1 WHERE id = ?1", [sid])?;

                let pv = preview_legacy_recompress_from_db(c, true)?;
                assert_eq!(pv.eligible_count, 1);
                assert_eq!(pv.pending_ocr_skipped, 1);
                assert_eq!(pv.starred_skipped, 1);
                Ok(id_ok)
            })
            .unwrap();

        match recompress_legacy_frame_in_db(&db, &paths, &cfg, big_id, big_rel, true) {
            FrameOpOutcome::Done { bytes_freed } => {
                assert!(bytes_freed > 0, "expected bytes freed from PNG -> lossy WebP");
            }
            _ => panic!("expected Done"),
        }
        assert!(!big_abs.exists());
        assert!(crate::screen_record::thumbs::thumb_file_path(&paths, big_id, 2).is_file());
        let _ = std::fs::remove_dir_all(&tmp_root);
    }
}
