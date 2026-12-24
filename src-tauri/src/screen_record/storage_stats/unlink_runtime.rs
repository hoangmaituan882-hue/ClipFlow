use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::Duration;

use parking_lot::{Condvar, Mutex};
use rusqlite::{params, Connection};
use tauri::AppHandle;

use crate::error::AppResult;

use super::*;

/// 维护、目录迁移与删帧共用互斥锁：避免压缩/过期删除/手动删帧/旧图迁移并发争抢同一批图片文件（B6 / P1-05）。
pub(super) static MAINT_LOCK: Mutex<()> = Mutex::new(());

pub(crate) fn lock_maintenance() -> parking_lot::MutexGuard<'static, ()> {
    MAINT_LOCK.lock()
}

pub(crate) fn lock_maintenance_cancellable(
    cancel: &AtomicBool,
) -> Option<parking_lot::MutexGuard<'static, ()>> {
    acquire_maint_lock_cancellable(&MAINT_LOCK, cancel)
}

pub(super) const PENDING_UNLINK_PREFIX: &str = "sr:pending_unlink:";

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

pub(super) fn same_physical_path(a: &Path, b: &Path) -> bool {
    crate::platform::paths_equal(a, b)
}

pub(super) struct AutoMaintRuntime {
    started: AtomicBool,
    pub(super) stop: AtomicBool,
    wake_seq: Mutex<u64>,
    wake_cv: Condvar,
    worker: Mutex<Option<std::thread::JoinHandle<()>>>,
}

static AUTO_MAINT_RT: OnceLock<AutoMaintRuntime> = OnceLock::new();

pub(super) fn auto_maint_rt() -> &'static AutoMaintRuntime {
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
