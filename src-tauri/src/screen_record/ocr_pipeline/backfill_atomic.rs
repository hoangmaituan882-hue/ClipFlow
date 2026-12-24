//! 方案 Y 本地延迟 OCR 调度器运行时状态与单帧原子脱敏落盘。

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};

use chrono::{Local, TimeZone};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use crate::error::{AppError, AppResult};
use crate::events;
use crate::ocr;
use crate::screen_record::{capture_worker, dedupe, storage_stats};
use crate::state::state;
use crate::storage::screen_record::{self as repo, SrFrameItem};

use super::*;

// ───────────────────────── 方案 Y：统一单并发本地延迟 OCR 补识调度器 ─────────────────────────

pub(super) const BACKFILL_RESUME_KV_KEY: &str = "sr_local_ocr_backfill_resume_v1";

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PersistedBackfillState {
    /// `"running"` = 软件退出重启后自动继续；`"paused"` = 用户主动暂停，保留进度基线但不自动续跑
    pub(super) state: String,
    pub(super) scope: String,
    pub(super) day_key: Option<String>,
    pub(super) include_failed: bool,
    pub(super) batch_total: usize,
}

pub(super) fn load_persisted_backfill_state(conn: &rusqlite::Connection) -> Option<PersistedBackfillState> {
    crate::storage::kv_get(conn, BACKFILL_RESUME_KV_KEY)
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str::<PersistedBackfillState>(&raw).ok())
}

pub(super) fn save_persisted_backfill_state(
    conn: &rusqlite::Connection,
    st: &PersistedBackfillState,
) -> AppResult<()> {
    let raw = serde_json::to_string(st)
        .map_err(|e| AppError::msg(format!("序列化本地 OCR 补识断点失败：{e}")))?;
    crate::storage::kv_set(conn, BACKFILL_RESUME_KV_KEY, &raw)
}

pub(super) fn clear_persisted_backfill_state(conn: &rusqlite::Connection) {
    let _ = conn.execute("DELETE FROM kv WHERE key = ?1", [BACKFILL_RESUME_KV_KEY]);
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalOcrBackfillStatus {
    pub job_id: Option<String>,
    pub running: bool,
    pub scope: Option<String>,
    pub day_key: Option<String>,
    pub pending_count: i64,
    pub failed_count: i64,
    pub total: usize,
    pub processed: usize,
    pub succeeded: usize,
    pub failed: usize,
    pub skipped: usize,
    pub active_frame_id: Option<i64>,
    #[serde(default)]
    pub auto_idle: bool,
    #[serde(default)]
    pub paused: bool,
    #[serde(default)]
    pub batch_total: usize,
    #[serde(default)]
    pub batch_done: usize,
}

pub(super) struct LocalOcrJobState {
    pub(super) job_id: Option<String>,
    pub(super) running: bool,
    /// 两阶段停机标志（与 `running`/`worker_handle`/`cancel` 共用同一互斥锁，彻底闭合启动与退出竞态，P1-B）
    pub(super) stopping: bool,
    pub(super) scope: Option<String>,
    pub(super) day_key: Option<String>,
    pub(super) include_failed: bool,
    pub(super) persist_resume: bool,
    pub(super) total: usize,
    pub(super) processed: usize,
    pub(super) succeeded: usize,
    pub(super) failed: usize,
    pub(super) skipped: usize,
    /// 跨暂停/重启保持连贯的累计进度基线
    pub(super) batch_total: usize,
    pub(super) batch_base_done: usize,
    pub(super) paused: bool,
    pub(super) active_frame_id: Option<i64>,
    pub(super) cancel: Arc<AtomicBool>,
    /// 后台补识线程句柄，仅在统一 `job` 锁内发布与回收
    pub(super) worker_handle: Option<std::thread::JoinHandle<()>>,
    pub(super) in_flight: HashSet<(i64, i64)>,
}

impl Default for LocalOcrJobState {
    fn default() -> Self {
        Self {
            job_id: None,
            running: false,
            stopping: false,
            scope: None,
            day_key: None,
            include_failed: false,
            persist_resume: false,
            total: 0,
            processed: 0,
            succeeded: 0,
            failed: 0,
            skipped: 0,
            batch_total: 0,
            batch_base_done: 0,
            paused: false,
            active_frame_id: None,
            cancel: Arc::new(AtomicBool::new(false)),
            worker_handle: None,
            in_flight: HashSet::new(),
        }
    }
}

pub(super) struct LocalOcrSchedulerRuntime {
    /// 单并发本地 OCR 执行锁：手动 `reocr_frame`、搜索补识、空闲批量补识共用此锁，绝不并发抢占引擎或写同一帧。
    pub(super) serial_worker: Mutex<()>,
    /// 手动单帧重识别等待计数（优先级 1 > 搜索/批量补识）：批量循环每帧间隙看到 >0 即让路。
    pub(super) manual_waiters: AtomicUsize,
    /// 统一生命周期与进度锁：串行化 `stopping` 检查、任务登记、`spawn`、`worker_handle` 发布与退出回收（P1-B）。
    pub(super) job: Mutex<LocalOcrJobState>,
}

impl LocalOcrSchedulerRuntime {
    pub(super) fn new() -> Self {
        Self {
            serial_worker: Mutex::new(()),
            manual_waiters: AtomicUsize::new(0),
            job: Mutex::new(LocalOcrJobState::default()),
        }
    }

    pub(super) fn signal_stop(&self) {
        let mut j = self.job.lock();
        j.stopping = true;
        j.cancel.store(true, Ordering::SeqCst);
    }

    pub(super) fn reset_for_start(&self) {
        self.job.lock().stopping = false;
    }

    pub(super) fn wait_worker(&self) {
        let handle = {
            let mut j = self.job.lock();
            j.stopping = true;
            j.cancel.store(true, Ordering::SeqCst);
            j.worker_handle.take()
        };
        if let Some(h) = handle {
            if let Err(err) = h.join() {
                tracing::warn!("等待本地 OCR 补识线程退出时捕获异常：{err:?}");
            }
        }
    }

    /// 在单把 `job` 互斥锁内原子执行：停机检查 → 重入/旧线程收尾检查 → 登记任务 → 调用 `spawn_fn` → 发布 `worker_handle`。
    /// - 任何时刻 `signal_stop()` / `wait_worker()` 要么在启动前拦截、要么必拿到已发布的 `JoinHandle` 并完成取消与 join；
    /// - `spawn_fn` 失败时当场复位 `running = false` 且不留残留状态或伪进度（P1-B / P2-3）。
    #[allow(clippy::too_many_arguments)]
    #[cfg(test)]
    pub(super) fn try_launch_job<FSpawn>(
        &self,
        job_id: String,
        scope: String,
        day_key: Option<String>,
        max_to_process: usize,
        pending_count: i64,
        failed_count: i64,
        spawn_fn: FSpawn,
    ) -> AppResult<LocalOcrBackfillStatus>
    where
        FSpawn: FnOnce(Arc<AtomicBool>, LocalOcrBackfillStatus) -> std::io::Result<std::thread::JoinHandle<()>>,
    {
        self.try_launch_job_with_baseline(
            job_id,
            scope,
            day_key,
            false,
            false,
            max_to_process,
            max_to_process,
            0,
            pending_count,
            failed_count,
            spawn_fn,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn try_launch_job_with_baseline<FSpawn>(
        &self,
        job_id: String,
        scope: String,
        day_key: Option<String>,
        include_failed: bool,
        persist_resume: bool,
        max_to_process: usize,
        batch_total: usize,
        batch_base_done: usize,
        pending_count: i64,
        failed_count: i64,
        spawn_fn: FSpawn,
    ) -> AppResult<LocalOcrBackfillStatus>
    where
        FSpawn: FnOnce(Arc<AtomicBool>, LocalOcrBackfillStatus) -> std::io::Result<std::thread::JoinHandle<()>>,
    {
        let mut j = self.job.lock();
        if j.stopping {
            return Err(AppError::msg("屏幕时间正在停止，无法启动本地 OCR 补识"));
        }
        if j.running {
            return Err(AppError::msg(
                "已有本地 OCR 补识任务正在进行，请先等待完成或取消当前任务",
            ));
        }
        if let Some(ref existing) = j.worker_handle {
            if !existing.is_finished() {
                return Err(AppError::msg("上一轮本地 OCR 补识正在收尾，请稍后再试"));
            }
            if let Some(done) = j.worker_handle.take() {
                let _ = done.join();
            }
        }

        let cancel_flag = Arc::new(AtomicBool::new(false));
        j.job_id = Some(job_id.clone());
        j.running = true;
        j.scope = Some(scope);
        j.day_key = day_key;
        j.include_failed = include_failed;
        j.persist_resume = persist_resume;
        j.total = max_to_process;
        j.processed = 0;
        j.succeeded = 0;
        j.failed = 0;
        j.skipped = 0;
        j.batch_total = batch_total.max(max_to_process);
        j.batch_base_done = batch_base_done.min(j.batch_total);
        j.paused = false;
        j.active_frame_id = None;
        j.cancel = Arc::clone(&cancel_flag);

        let initial = status_from_job(&j, pending_count, failed_count);
        match spawn_fn(cancel_flag, initial.clone()) {
            Ok(handle) => {
                j.worker_handle = Some(handle);
                Ok(initial)
            }
            Err(e) => {
                if j.job_id.as_deref() == Some(job_id.as_str()) {
                    j.running = false;
                    j.active_frame_id = None;
                }
                Err(AppError::msg(format!("启动本地 OCR 补识线程失败：{e}")))
            }
        }
    }

    #[cfg(test)]
    pub(super) fn cancel_current(&self) -> Option<String> {
        let j = self.job.lock();
        j.cancel.store(true, Ordering::SeqCst);
        j.day_key.clone()
    }

    pub(super) fn build_terminal_status(
        &self,
        db_counts: Option<(i64, i64)>,
        fallback_counts: (i64, i64),
    ) -> LocalOcrBackfillStatus {
        let (p, f) = db_counts.unwrap_or(fallback_counts);
        let j = self.job.lock();
        let mut snap = status_from_job(&j, p, f);
        snap.running = false;
        snap.active_frame_id = None;
        snap
    }

    pub(super) fn finish_job(&self, job_id: &str) {
        let mut j = self.job.lock();
        if j.job_id.as_deref() == Some(job_id) {
            j.running = false;
            j.active_frame_id = None;
        }
    }
}

pub(super) fn status_from_job(
    j: &LocalOcrJobState,
    pending_count: i64,
    failed_count: i64,
) -> LocalOcrBackfillStatus {
    let batch_total = if j.batch_total > 0 { j.batch_total } else { j.total };
    let batch_done = if batch_total > 0 {
        j.batch_base_done.saturating_add(j.processed).min(batch_total)
    } else {
        j.processed
    };
    let rem = if j.include_failed {
        pending_count.saturating_add(failed_count)
    } else {
        pending_count
    };
    LocalOcrBackfillStatus {
        job_id: j.job_id.clone(),
        running: j.running,
        scope: j.scope.clone(),
        day_key: j.day_key.clone(),
        pending_count,
        failed_count,
        total: j.total,
        processed: j.processed,
        succeeded: j.succeeded,
        failed: j.failed,
        skipped: j.skipped,
        active_frame_id: j.active_frame_id,
        auto_idle: j.scope.as_deref() == Some("idle"),
        paused: !j.running && j.paused && rem > 0,
        batch_total,
        batch_done,
    }
}

static LOCAL_OCR_RT: OnceLock<LocalOcrSchedulerRuntime> = OnceLock::new();

pub(super) fn local_ocr_rt() -> &'static LocalOcrSchedulerRuntime {
    LOCAL_OCR_RT.get_or_init(LocalOcrSchedulerRuntime::new)
}

pub(super) struct ManualOcrWaiterGuard;

impl ManualOcrWaiterGuard {
    pub(super) fn enter() -> Self {
        local_ocr_rt().manual_waiters.fetch_add(1, Ordering::AcqRel);
        Self
    }
}

impl Drop for ManualOcrWaiterGuard {
    fn drop(&mut self) {
        local_ocr_rt().manual_waiters.fetch_sub(1, Ordering::AcqRel);
    }
}

/// 延迟模式下手动单帧本地 OCR 结束后的 RAII 引擎释放守卫：
/// 须在 `ManualOcrWaiterGuard` 之前声明，利用 Rust LIFO drop 顺序先释放串行锁与 waiter 计数，
/// 再检查无后台补识与其他手动等待者时立即释放空闲本地 OCR 子进程（覆盖 `Ok` 与 `?` 提前错误返回）。
pub(super) struct DeferredEngineReleaseGuard {
    app: AppHandle,
}

impl DeferredEngineReleaseGuard {
    pub(super) fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

impl Drop for DeferredEngineReleaseGuard {
    fn drop(&mut self) {
        let is_deferred = !state(&self.app)
            .screen_record_settings()
            .capture_ocr_mode
            .trim()
            .eq_ignore_ascii_case("realtime");
        let job_running = local_ocr_rt().job.lock().running;
        if is_deferred
            && !job_running
            && local_ocr_rt().manual_waiters.load(Ordering::Acquire) == 0
        {
            let _ = ocr::release_idle_engines(&self.app);
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub(super) struct LocalOcrPrecondition {
    /// 批量队列预取时的 `file_rev`；若入队期间帧被手动重识/压缩更新则直接跳过（P1-3）
    pub(super) expected_file_rev: Option<i64>,
    /// 手动单帧重识允许处理 `done`/`legacy`；批量补识仅允许处理 `pending`（及可选 `failed`）
    pub(super) allow_done_or_legacy: bool,
    pub(super) include_failed: bool,
}

pub(super) fn snapshot_matches_precondition(
    snap: &repo::LocalOcrFrameSnapshot,
    pre: LocalOcrPrecondition,
) -> bool {
    if snap.privacy_mode != "capture" {
        return false;
    }
    if let Some(expected_rev) = pre.expected_file_rev {
        if snap.file_rev != expected_rev {
            return false;
        }
    }
    if !pre.allow_done_or_legacy {
        let allowed_status = if pre.include_failed {
            matches!(snap.ocr_status.as_str(), "pending" | "failed")
        } else {
            snap.ocr_status == "pending"
        };
        if !allowed_status {
            return false;
        }
    }
    true
}

/// 本地 OCR 失败统一判定（P0-2）：
/// 无论 `auto_redact_sensitive` 开关状态如何，全部本地引擎均失败时绝不可提交为 `done`；
/// 开启自动涂黑且脱敏检查失败时亦必须标为 `failed`。
pub(crate) fn evaluate_local_ocr_failure(
    used_auto_redact: bool,
    ocr_succeeded: bool,
    redaction_state: RedactionCheckState,
) -> Option<&'static str> {
    if !ocr_succeeded {
        Some("本地 OCR 引擎全部识别失败")
    } else if used_auto_redact && redaction_state == RedactionCheckState::CheckFailed {
        Some("本地敏感信息脱敏检查失败")
    } else {
        None
    }
}

pub(super) struct NewFileRollbackGuard {
    path: Option<PathBuf>,
}

impl NewFileRollbackGuard {
    pub(super) fn new(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }

    pub(super) fn disarm(&mut self) {
        self.path = None;
    }
}

impl Drop for NewFileRollbackGuard {
    fn drop(&mut self) {
        if let Some(p) = self.path.take() {
            let _ = std::fs::remove_file(p);
        }
    }
}

pub(super) enum LocalFrameProcessOutcome {
    Done {
        frame: SrFrameItem,
        was_pending: bool,
        was_failed: bool,
    },
    Skipped,
    Failed {
        msg: String,
        was_pending: bool,
    },
}

/// 生产原子提交核心（锁序严格固定为 `MAINT_LOCK → CAPTURE_COMMIT_GATE → DB`，绝不反向）：
/// 1. 短读事务获取快照并校验前置条件（`privacy_mode`、`expected_file_rev`、`ocr_status`）后立即解锁；
/// 2. 锁外读盘、本地 OCR + 敏感像素涂黑、必要时写新唯一文件名（带失败自动回滚守卫）；
/// 3. 依次获取可中断 `MAINT_LOCK`（等待期间绝不持有 `CAPTURE_COMMIT_GATE`）→ `CAPTURE_COMMIT_GATE` → `DB` 事务条件提交，
///    保护并发修改的 `starred`/`note` 并在替换文件时同事务登记旧文件到 `pending_unlink`；
/// 4. 事务提交并释放全部锁后删除旧文件并失效字节数缓存。
pub(super) fn process_frame_local_atomic(
    app: &AppHandle,
    frame_id: i64,
    cancel: &AtomicBool,
    engine_override: Option<&str>,
    precondition: LocalOcrPrecondition,
) -> AppResult<LocalFrameProcessOutcome> {
    let st = state(app);
    let snap = st.db.with(|c| repo::load_frame_for_local_ocr(c, frame_id))?;
    let Some(snap) = snap else {
        return Ok(LocalFrameProcessOutcome::Skipped);
    };
    if !snapshot_matches_precondition(&snap, precondition) {
        return Ok(LocalFrameProcessOutcome::Skipped);
    }
    let was_pending = snap.ocr_status == "pending";
    let was_failed = snap.ocr_status == "failed";
    let key = (snap.id, snap.file_rev);
    {
        let mut j = local_ocr_rt().job.lock();
        if !j.in_flight.insert(key) {
            return Ok(LocalFrameProcessOutcome::Skipped);
        }
    }
    struct InFlightGuard((i64, i64));
    impl Drop for InFlightGuard {
        fn drop(&mut self) {
            local_ocr_rt().job.lock().in_flight.remove(&self.0);
        }
    }
    let _in_flight = InFlightGuard(key);

    let cfg = st.screen_record_settings();
    let old_abs = storage_stats::resolve_frame_abs_path(&st.paths, &cfg, &snap.rel_path);
    if !old_abs.is_file() {
        let _ = st.db.with(|c| {
            repo::mark_frame_local_ocr_failed(c, snap.id, snap.file_rev, "截图原文件已不存在")
        });
        return Ok(LocalFrameProcessOutcome::Failed {
            msg: "截图原文件已不存在".into(),
            was_pending,
        });
    }

    let mut img = match image::open(&old_abs) {
        Ok(i) => i.into_rgba8(),
        Err(e) => {
            let msg = format!("读取截图失败：{e}");
            let _ = st.db.with(|c| {
                repo::mark_frame_local_ocr_failed(c, snap.id, snap.file_rev, &msg)
            });
            return Ok(LocalFrameProcessOutcome::Failed { msg, was_pending });
        }
    };

    let used_auto_redact = cfg.auto_redact_sensitive;
    let local_ocr = run_local_capture_ocr_with_override(app, &mut img, used_auto_redact, engine_override);

    if let Some(msg) = evaluate_local_ocr_failure(
        used_auto_redact,
        local_ocr.ocr_succeeded,
        local_ocr.redaction_state,
    ) {
        let _ = st.db.with(|c| {
            repo::mark_frame_local_ocr_failed(c, snap.id, snap.file_rev, msg)
        });
        return Ok(LocalFrameProcessOutcome::Failed {
            msg: msg.into(),
            was_pending,
        });
    }

    // 仅当像素确实被敏感涂黑时生成新的唯一文件名；未改动像素则直接复用原文件，避免无谓磁盘重写
    let mut new_file_guard: Option<NewFileRollbackGuard> = None;
    let mut new_rel_and_bytes: Option<(String, i64)> = None;
    if local_ocr.redaction_state == RedactionCheckState::Redacted {
        let (use_target_size, target_kb) = if snap.custom_enabled {
            match snap.custom_target_kb {
                Some(0) => (false, 0),
                Some(v) => (true, v.clamp(20, 2048) as u32),
                None => (
                    cfg.target_size_enabled && cfg.target_kb > 0,
                    cfg.target_kb.clamp(20, 2048),
                ),
            }
        } else {
            (
                cfg.target_size_enabled && cfg.target_kb > 0,
                cfg.target_kb.clamp(20, 2048),
            )
        };
        let (encoded_bytes, ext) = dedupe::encode_frame_by_tier(
            &img,
            &cfg.image_quality_tier,
            &cfg.image_format,
            use_target_size,
            target_kb,
        )?;
        let day_dir = Local
            .timestamp_millis_opt(snap.ts_ms)
            .single()
            .unwrap_or_else(Local::now)
            .format("%Y-%m-%d")
            .to_string();
        let file_name = format!("{}.{ext}", uuid::Uuid::new_v4().simple());
        let (new_rel, new_abs) =
            storage_stats::make_new_frame_path(&st.paths, &cfg, &day_dir, &file_name);
        if let Err((created, err)) =
            capture_worker::write_frame_file_atomic_new(&new_abs, &encoded_bytes)
        {
            if created {
                let _ = std::fs::remove_file(&new_abs);
            }
            return Err(AppError::msg(format!("写入脱敏截帧文件失败：{err}")));
        }
        new_file_guard = Some(NewFileRollbackGuard::new(new_abs));
        new_rel_and_bytes = Some((new_rel, encoded_bytes.len() as i64));
    }

    if cancel.load(Ordering::SeqCst) {
        return Ok(LocalFrameProcessOutcome::Skipped);
    }

    // 严格锁序：MAINT_LOCK（可中断等待，此时绝不持 CAPTURE_COMMIT_GATE）→ CAPTURE_COMMIT_GATE → DB
    let Some(_maint_guard) = storage_stats::lock_maintenance_cancellable(cancel) else {
        return Ok(LocalFrameProcessOutcome::Skipped);
    };
    let _commit_gate = capture_worker::lock_capture_commit_gate();
    let latest_cfg = st.screen_record_settings();
    if !capture_worker::redaction_policy_still_satisfied(
        latest_cfg.auto_redact_sensitive,
        used_auto_redact,
    ) {
        return Ok(LocalFrameProcessOutcome::Skipped);
    }

    let commit_res = st.db.with(|c| {
        // 同门同事务内再次复核应用隐私模式（防止并发切为 ignore/track_only）
        let privacy_ok = c
            .query_row(
                "SELECT privacy_mode FROM sr_apps WHERE id = ?1",
                [snap.app_id],
                |r| r.get::<_, String>(0),
            )
            .ok()
            .as_deref()
            == Some("capture");
        if !privacy_ok {
            return Ok(None);
        }
        let updated = repo::commit_local_ocr_redaction_tx(
            c,
            snap.id,
            snap.file_rev,
            &snap.rel_path,
            new_rel_and_bytes.as_ref().map(|(r, _)| r.as_str()),
            new_rel_and_bytes.as_ref().map(|(_, b)| *b),
            &local_ocr.text,
            &local_ocr.engine_id,
            local_ocr.confidence,
            local_ocr.degraded,
            local_ocr.redactions_json.as_deref(),
            new_rel_and_bytes.as_ref().map(|_| old_abs.as_path()),
        )?;
        if updated.is_some() && !local_ocr.blocks.is_empty() {
            let _ = crate::screen_record::simple_mode::merge_frame_ocr_blocks(c, snap.id, &local_ocr.blocks);
        }
        Ok(updated)
    })?;

    drop(_commit_gate);
    drop(_maint_guard);

    let Some((updated_frame, pending_key)) = commit_res else {
        // 并发删除/压缩导致 file_rev 或 rel_path 不匹配：guard 自动删除未引用新文件
        return Ok(LocalFrameProcessOutcome::Skipped);
    };
    if let Some(ref mut g) = new_file_guard {
        g.disarm();
    }
    if let Some(key) = pending_key {
        let _ = storage_stats::try_unlink_and_clear_key(&st.db, &key, &old_abs);
        crate::screen_record::invalidate_frame_bytes_cache();
        // 像素已敏感涂黑且 file_rev 已递增：立即写出脱敏后的新版 420px 缩略图并移除旧版
        crate::screen_record::thumbs::write_thumb_from_rgba(
            &st.paths,
            updated_frame.id,
            updated_frame.file_rev,
            &img,
        );
    } else {
        // 像素未变但 file_rev 已递增：先 O(1) 重命名已有 420px / _w760 缩略图避免重解码与误删高清缓存，缺失时再补写
        crate::screen_record::thumbs::rename_thumb_rev(
            &st.paths,
            updated_frame.id,
            snap.file_rev,
            updated_frame.file_rev,
        );
        crate::screen_record::thumbs::write_thumb_if_missing(
            &st.paths,
            updated_frame.id,
            updated_frame.file_rev,
            &img,
        );
    }
    if was_pending && updated_frame.redactions_json.is_some() {
        // 延迟模式首次本地识字与脱敏完成后，按用户云端复识策略接通后台慢速/低可信度自动升级队列
        maybe_enqueue_after_capture(app, updated_frame.id, updated_frame.ocr_confidence, false);
    }
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("frames"));
    Ok(LocalFrameProcessOutcome::Done {
        frame: updated_frame,
        was_pending,
        was_failed,
    })
}
