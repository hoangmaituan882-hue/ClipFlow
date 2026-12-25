//! 视觉回溯抓帧管线（256-bit dHash 去重 + 截前/截后双检隐私守卫 + 敏感区域自动涂黑 + 磁盘余量熔断 + 按需 GIF 延时导出）。

use std::fs::File;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::{Local, TimeZone};
use image::imageops::{self, FilterType};
use parking_lot::{Condvar, Mutex};
use rusqlite::OptionalExtension;
use tauri::{AppHandle, Emitter};

/// 抓帧落盘提交与隐私/暂停撤权串行化互斥门（R2 / B3）：
/// 全局统一锁序 `CAPTURE_COMMIT_GATE -> DB`，OCR 与图像编码在门外执行；
/// 隐私模式变更、暂停与配置变更经过同一互斥门，彻底消除“授权复核与写盘之间”的并发竞态，
/// 同时文件 I/O 期间不持有 DB 锁，绝不阻塞主计时线程写库。
static CAPTURE_COMMIT_GATE: Mutex<()> = Mutex::new(());

pub(crate) fn lock_capture_commit_gate() -> parking_lot::MutexGuard<'static, ()> {
    CAPTURE_COMMIT_GATE.lock()
}

use crate::error::{AppError, AppResult};
use crate::events;
use crate::platform;
use crate::screen_record::dedupe::{self, FrameDeduper};
use crate::screen_record::ocr_pipeline;
use crate::screen_record::privacy_guard;
use crate::screen_record::storage_stats;
use crate::screen_record::thumbs;
use crate::state::state;
use crate::storage::now_ms;
use crate::storage::screen_record::{self as repo, InsertFrameParams, SrApp};

/// 目标卷剩余空间低于 500 MB 时自动熔断截屏（计时仍继续），绝不把硬盘写满。
const MIN_FREE_DISK_BYTES: u64 = 500 * 1024 * 1024;
const DHASH_THRESHOLD: u32 = 12;
const DISK_CHECK_CACHE_TTL: Duration = Duration::from_secs(30);
/// 异步视觉任务最大允许排队过期时长（B3）：超过 3 秒尚未开始截屏的旧任务立即丢弃，绝不错拍已切走的旧窗口。
const MAX_CAPTURE_JOB_AGE: Duration = Duration::from_secs(3);

/// 校验异步视觉任务是否仍然新鲜且策略代次未失效（B3）。
#[inline]
pub(crate) fn is_capture_job_valid(
    job_age: Duration,
    job_policy_gen: u64,
    current_policy_gen: u64,
) -> bool {
    job_age <= MAX_CAPTURE_JOB_AGE && job_policy_gen == current_policy_gen
}

/// 校验当前前台窗口样本是否仍与异步抓帧任务完全一致（同 HWND、同 exe、同标题、非锁屏/非休眠，B3）。
#[inline]
pub(crate) fn sample_matches_capture_job(
    sample_locked: bool,
    sample_hwnd: u64,
    sample_exe: &str,
    sample_title: &str,
    job_hwnd: u64,
    job_exe: &str,
    job_title: &str,
) -> bool {
    !sample_locked
        && sample_hwnd != 0
        && sample_hwnd == job_hwnd
        && sample_exe == job_exe
        && sample_title == job_title
}

/// 校验 OCR 期间敏感脱敏策略是否被收紧（原本关闭脱敏截的帧，若期间用户开启了敏感脱敏，绝不允许未脱敏落盘，B3）。
#[inline]
pub(crate) fn redaction_policy_still_satisfied(
    latest_auto_redact: bool,
    used_auto_redact: bool,
) -> bool {
    !latest_auto_redact || used_auto_redact
}

/// 有界单槽「仅保留最新」任务队列（P1-01）：
/// - `tracker_loop` 提交视觉任务永不阻塞；
/// - 若后台视觉线程正忙于本地 OCR / 编码，新任务覆盖尚未开始的旧任务并累加 `dropped_stale`，
///   确保只丢弃过期视觉帧而绝不拖慢 1 秒计时主线程。
pub(crate) struct BoundedLatestSlot<T> {
    state: Mutex<(Option<T>, bool)>,
    cv: Condvar,
    dropped_stale: AtomicU64,
}

impl<T> Default for BoundedLatestSlot<T> {
    fn default() -> Self {
        Self {
            state: Mutex::new((None, false)),
            cv: Condvar::new(),
            dropped_stale: AtomicU64::new(0),
        }
    }
}

pub(crate) enum SlotWait<T> {
    Item(T),
    Timeout,
    Stopped,
}

impl<T> BoundedLatestSlot<T> {
    pub(crate) fn submit(&self, item: T) -> bool {
        let mut g = self.state.lock();
        if g.1 {
            return false;
        }
        if g.0.replace(item).is_some() {
            self.dropped_stale.fetch_add(1, Ordering::Relaxed);
        }
        self.cv.notify_one();
        true
    }

    pub(crate) fn take_blocking(&self) -> Option<T> {
        let mut g = self.state.lock();
        loop {
            if let Some(item) = g.0.take() {
                return Some(item);
            }
            if g.1 {
                return None;
            }
            self.cv.wait(&mut g);
        }
    }

    pub(crate) fn take_blocking_timeout(&self, timeout: Duration) -> SlotWait<T> {
        let mut g = self.state.lock();
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(item) = g.0.take() {
                return SlotWait::Item(item);
            }
            if g.1 {
                return SlotWait::Stopped;
            }
            let now = Instant::now();
            if now >= deadline {
                return SlotWait::Timeout;
            }
            let res = self.cv.wait_for(&mut g, deadline.saturating_duration_since(now));
            if res.timed_out() && g.0.is_none() && !g.1 {
                return SlotWait::Timeout;
            }
        }
    }

    pub(crate) fn clear_pending(&self) {
        let mut g = self.state.lock();
        if g.0.take().is_some() {
            self.dropped_stale.fetch_add(1, Ordering::Relaxed);
        }
    }

    pub(crate) fn stop(&self) {
        let mut g = self.state.lock();
        g.1 = true;
        // 停止时丢弃尚未开始的排队任务，允许已在途执行的任务自然落盘结束（P3-04）
        g.0 = None;
        self.cv.notify_all();
    }

    #[cfg(test)]
    pub(crate) fn dropped_count(&self) -> u64 {
        self.dropped_stale.load(Ordering::Relaxed)
    }
}

pub struct CaptureJob {
    pub app_row: SrApp,
    pub hwnd: u64,
    pub session_id: Option<i64>,
    pub title_id: Option<i64>,
    pub raw_title: String,
    pub subwindow_name: String,
    pub domain: Option<String>,
    pub kpm: i64,
    pub requested_mono: Instant,
    pub policy_gen: u64,
}

/// 独立视觉抓帧调度器（P1-01 / B3 / P3-04）：主计时线程只调用非阻塞 `try_schedule`，
/// 实际截屏、dHash、本地 OCR、敏感涂黑与图像编码全部在独立 `screen-record-visual` 线程完成。
pub struct VisualCaptureDispatcher {
    slot: Arc<BoundedLatestSlot<CaptureJob>>,
    policy_gen: Arc<AtomicU64>,
    last_scheduled_at: Mutex<Option<Instant>>,
    handle: Mutex<Option<std::thread::JoinHandle<()>>>,
}

impl VisualCaptureDispatcher {
    pub fn start(app: AppHandle) -> Arc<Self> {
        let slot = Arc::new(BoundedLatestSlot::<CaptureJob>::default());
        let policy_gen = Arc::new(AtomicU64::new(1));
        let slot_run = Arc::clone(&slot);
        let gen_run = Arc::clone(&policy_gen);
        let handle = match std::thread::Builder::new()
            .name("screen-record-visual".into())
            .spawn(move || {
                let mut worker = CaptureWorker::default();
                let mut trimmed_idle = true;
                loop {
                    let wait_res = if trimmed_idle {
                        match slot_run.take_blocking() {
                            Some(job) => SlotWait::Item(job),
                            None => SlotWait::Stopped,
                        }
                    } else {
                        slot_run.take_blocking_timeout(Duration::from_secs(45))
                    };
                    match wait_res {
                        SlotWait::Item(job) => {
                            trimmed_idle = false;
                            if worker.execute_job(&app, &job, &gen_run) {
                                let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("frames"));
                            }
                        }
                        SlotWait::Timeout => {
                            // 空闲超过 45 秒未抓帧时触发一次工作集修剪，随后无期限挂起直至新任务或退出信号到达
                            if !trimmed_idle {
                                trimmed_idle = true;
                                platform::trim_process_memory();
                            }
                        }
                        SlotWait::Stopped => break,
                    }
                }
            }) {
            Ok(h) => Some(h),
            Err(err) => {
                // 视觉线程启动失败时立即可见告警并关闭队列，防止主计时线程继续提交无人消费的任务（P3-04）
                tracing::error!("启动视觉回溯抓帧线程失败，已停用异步抓帧队列：{err}");
                slot.stop();
                None
            }
        };
        Arc::new(Self {
            slot,
            policy_gen,
            last_scheduled_at: Mutex::new(None),
            handle: Mutex::new(handle),
        })
    }

    /// 暂停、总停、隐私策略或脱敏设置变更时调用：立即清空未开始队列并递增代次，使在途旧任务落盘前自动失效（B3）。
    pub fn invalidate_pending(&self) {
        self.policy_gen.fetch_add(1, Ordering::SeqCst);
        self.slot.clear_pending();
    }

    pub fn current_policy_gen(&self) -> u64 {
        self.policy_gen.load(Ordering::SeqCst)
    }

    /// 非阻塞判断是否到达抓帧间隔并通过截前隐私校验，合格则投递至有界单槽队列（微秒级返回）。
    /// 保留任务构造时的原始 `job.policy_gen`，若创建至投递期间策略代次已变更则直接拒绝（B3）。
    pub fn try_schedule(&self, app: &AppHandle, job: CaptureJob) -> bool {
        if job.policy_gen != self.policy_gen.load(Ordering::SeqCst) {
            return false;
        }
        let cfg = state(app).screen_record_settings();
        if !cfg.enabled || !cfg.capture_enabled || crate::screen_record::is_capture_paused_now() {
            return false;
        }
        let interval_secs = effective_capture_interval_secs(&job.app_row, &cfg);
        {
            let last = self.last_scheduled_at.lock();
            if let Some(prev) = *last {
                if prev.elapsed() < Duration::from_secs(interval_secs) {
                    return false;
                }
            }
        }
        if privacy_guard::check_capture_allowed(
            &job.app_row.exe_key,
            &job.raw_title,
            &job.app_row.privacy_mode,
            cfg.skip_private_windows,
        )
        .is_err()
        {
            return false;
        }
        if job.policy_gen != self.policy_gen.load(Ordering::SeqCst) {
            return false;
        }
        *self.last_scheduled_at.lock() = Some(Instant::now());
        self.slot.submit(job)
    }

    /// 两阶段退出第一阶段：立即停止接收并唤醒视觉线程（P3-04）。
    pub fn signal_stop(&self) {
        self.policy_gen.fetch_add(1, Ordering::SeqCst);
        self.slot.stop();
    }

    /// 两阶段退出第二阶段：等待在途抓帧任务完成退出（P3-04）。
    pub fn join(&self) {
        if let Some(h) = self.handle.lock().take() {
            if let Err(err) = h.join() {
                tracing::warn!("等待视觉回溯线程退出时捕获异常：{err:?}");
            }
        }
    }
}

fn effective_capture_interval_secs(
    app_row: &SrApp,
    cfg: &crate::settings::ScreenRecordSettings,
) -> u64 {
    if app_row.custom_enabled {
        app_row
            .custom_interval_s
            .map(|v| v.clamp(1, 600) as u64)
            .unwrap_or(u64::from(cfg.capture_interval_secs.clamp(1, 300)))
    } else {
        u64::from(cfg.capture_interval_secs.clamp(1, 300))
    }
}

pub struct CaptureWorker {
    deduper: FrameDeduper,
    last_app_id: Option<i64>,
    last_key_frame_at: Option<Instant>,
    last_disk_check_at: Option<Instant>,
    last_disk_ok: bool,
    low_disk_warned: bool,
}

impl Default for CaptureWorker {
    fn default() -> Self {
        Self {
            deduper: FrameDeduper::new(DHASH_THRESHOLD),
            last_app_id: None,
            last_key_frame_at: None,
            last_disk_check_at: None,
            last_disk_ok: true,
            low_disk_warned: false,
        }
    }
}

impl CaptureWorker {
    /// 在独立视觉工作线程执行抓帧、dHash 去重、本地 OCR 脱敏、编码与落盘（P1-01 / B3）：
    /// - 出队后校验任务有效期、策略代次与当前真实前台窗口（HWND + exe + title）完全匹配，杜绝错拍旧显示器或错关联窗口元数据；
    /// - 截屏完成后立即记录真实 `now_ms()` 时间戳（不 clamp 到 `requested_at_ms` 以免时钟回拨失真）；
    /// - 落盘前复核策略代次、脱敏未收紧，并在入库同一事务内复核应用隐私模式仍为 `capture`。
    pub fn execute_job(
        &mut self,
        app: &AppHandle,
        job: &CaptureJob,
        policy_gen: &AtomicU64,
    ) -> bool {
        if !is_capture_job_valid(
            job.requested_mono.elapsed(),
            job.policy_gen,
            policy_gen.load(Ordering::SeqCst),
        ) {
            return false;
        }
        let st = state(app);
        let cfg = st.screen_record_settings();
        if !cfg.enabled || !cfg.capture_enabled || crate::screen_record::is_capture_paused_now() {
            return false;
        }

        // 1. 磁盘余量熔断检查（< 500 MB 停止写帧，30 秒内复用缓存结果避免高频系统调用）
        let frames_dir = storage_stats::active_frames_dir(&st.paths, &cfg);
        let should_probe_disk = self
            .last_disk_check_at
            .is_none_or(|t| t.elapsed() >= DISK_CHECK_CACHE_TTL || !self.last_disk_ok);
        if should_probe_disk {
            self.last_disk_check_at = Some(Instant::now());
            if let Some(free) = platform::available_disk_bytes(&frames_dir) {
                if free < MIN_FREE_DISK_BYTES {
                    self.last_disk_ok = false;
                    if !self.low_disk_warned {
                        self.low_disk_warned = true;
                        tracing::warn!(free_mb = free / (1024 * 1024), "磁盘空间不足 500 MB，已暂停视觉回溯抓帧");
                        crate::wm::toast(app, "warn", "磁盘剩余空间不足 500 MB，已自动暂停视觉回溯抓帧");
                    }
                    return false;
                }
                self.last_disk_ok = true;
                self.low_disk_warned = false;
            }
        } else if !self.last_disk_ok {
            return false;
        }

        // 2. 出队后实时重采前台窗口，严格校验 HWND + exe + title 仍与任务一致（B3），防止排队期间切到另一显示器上的同进程窗口
        let pre_sample = platform::sample_active_window();
        if !sample_matches_capture_job(
            pre_sample.is_locked_or_inactive,
            pre_sample.hwnd,
            &pre_sample.exe_key,
            &pre_sample.title,
            job.hwnd,
            &job.app_row.exe_key,
            &job.raw_title,
        ) {
            return false;
        }
        if privacy_guard::check_capture_allowed(
            &pre_sample.exe_key,
            &pre_sample.title,
            &job.app_row.privacy_mode,
            cfg.skip_private_windows,
        )
        .is_err()
        {
            return false;
        }

        // 3. 多屏精准匹配：通过实时核验通过的前台窗口 HWND 所在显示器矩形锁定目标屏；多屏定位不确定或离屏时保守跳帧（R1 / B3）
        let Ok(monitors) = platform::list_monitors() else {
            return false;
        };
        let target_rect = platform::monitor_rect_for_window(pre_sample.hwnd);
        let Some(monitor) = pick_monitor_for_rect(&monitors, target_rect) else {
            return false;
        };
        let captured_monitor_id = monitor.id;
        let captured_monitor_bounds = monitor.bounds;
        // 每 5 秒才抓一帧，直接按需分配并在函数返回时立即 drop 归还 OS / mimalloc，
        // 避免常驻钉死 31.6 MB（4K RGBA）整屏缓冲。
        let Ok(mut image) = platform::capture_monitor(captured_monitor_id) else {
            return false;
        };
        self.process_captured_image(
            app,
            job,
            policy_gen,
            &pre_sample,
            captured_monitor_id,
            captured_monitor_bounds,
            &mut image,
        )
    }

    fn process_captured_image(
        &mut self,
        app: &AppHandle,
        job: &CaptureJob,
        policy_gen: &AtomicU64,
        pre_sample: &platform::ActiveWindowSample,
        captured_monitor_id: platform::MonitorId,
        captured_monitor_bounds: platform::PhysicalRect,
        image: &mut image::RgbaImage,
    ) -> bool {
        let st = state(app);
        let cfg = st.screen_record_settings();
        // 截屏完成即锁定真实当前壁钟时间（P1-01 / B3），绝不受后续 OCR/编码耗时漂移或时钟回拨影响
        let captured_ts_ms = now_ms();

        // 3.5 记录前台窗口相对所拍显示器的归一化裁剪框（用于简洁模式卡片展示干净窗口画面，老帧自动回退全屏）
        let window_crop = super::simple_mode::compute_window_crop(
            platform::window_rect_for_handle(pre_sample.hwnd),
            captured_monitor_bounds,
        );

        // 4. 截后二次校验：重新枚举当前显示器拓扑，确认仍为同一窗口（HWND + exe + title）、同一显示器 ID 与物理边界且非隐私窗口（R1 / B3）
        let post_sample = platform::sample_active_window();
        if !sample_matches_capture_job(
            post_sample.is_locked_or_inactive,
            post_sample.hwnd,
            &post_sample.exe_key,
            &post_sample.title,
            job.hwnd,
            &job.app_row.exe_key,
            &job.raw_title,
        ) {
            return false;
        }
        let Ok(post_monitors) = platform::list_monitors() else {
            return false;
        };
        let post_rect = platform::monitor_rect_for_window(post_sample.hwnd);
        if !post_monitor_matches_captured(
            &post_monitors,
            post_rect,
            captured_monitor_id,
            captured_monitor_bounds,
        ) {
            return false;
        }
        if privacy_guard::check_capture_allowed(
            &post_sample.exe_key,
            &post_sample.title,
            &job.app_row.privacy_mode,
            cfg.skip_private_windows,
        )
        .is_err()
        {
            return false;
        }

        // 5. 256-bit dHash 帧差去重（阈值随设置即时生效，关闭时每帧都存；仅在真正落盘入库成功后推进基线）
        let grid = dedupe::compute_luma_grid_17x16(image);
        let hash = dedupe::dhash_from_grid(&grid);
        crate::focus::stasis::ingest_sr_fingerprint(
            captured_ts_ms,
            (
                captured_monitor_bounds.x,
                captured_monitor_bounds.y,
                captured_monitor_bounds.width as i32,
                captured_monitor_bounds.height as i32,
            ),
            hash,
            grid,
        );
        self.deduper
            .set_threshold(dedupe::dedupe_threshold_for(&cfg.dedupe_sensitivity));
        let Some(candidate_fp) = self
            .deduper
            .evaluate_fingerprint(dedupe::FrameFingerprint { hash, grid })
        else {
            return false;
        };
        let dhash_hex = dedupe::dhash_to_hex(&candidate_fp.hash);

        // 6. 方案 Y：默认延迟 OCR 模式（`capture_ocr_mode != "realtime"`）跳过抓帧同步 OCR，
        // 0 后台 RapidOCR-json.exe 常驻内存；该帧标为 `ocr_status = 'pending'`、`redactions_json = NULL`，
        // 严格禁止流向云端/AI/MCP/导出/压缩，直至用户按需或空闲补识完成本地 OCR + 敏感像素涂黑。
        let is_deferred_mode = !cfg.capture_ocr_mode.trim().eq_ignore_ascii_case("realtime");
        let used_auto_redact = cfg.auto_redact_sensitive;
        let (local_ocr, frame_ocr_status) = if is_deferred_mode {
            (
                ocr_pipeline::LocalCaptureOcr {
                    text: String::new(),
                    engine_id: "pending".into(),
                    confidence: None,
                    degraded: false,
                    ocr_succeeded: false,
                    redactions_json: None,
                    redaction_state: ocr_pipeline::RedactionCheckState::Disabled,
                    blocks: Vec::new(),
                },
                "pending",
            )
        } else {
            let res = ocr_pipeline::run_local_capture_ocr(app, image, used_auto_redact);
            let status = if res.ocr_succeeded { "done" } else { "failed" };
            (res, status)
        };
        let frame_meta_json =
            super::simple_mode::serialize_frame_meta(window_crop, &local_ocr.blocks);
        let committed = finalize_captured_frame_after_local_ocr(
            if is_deferred_mode {
                false
            } else {
                used_auto_redact
            },
            local_ocr.redaction_state,
            || {
                // 7. 图像编码：单应用目标体积优先；关闭目标大小时按所选格式（WebP/JPEG/PNG）保存原图
                let (use_target_size, target_kb) = if job.app_row.custom_enabled {
                    match job.app_row.custom_target_kb {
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
                let Ok((encoded_bytes, ext)) = dedupe::encode_frame_by_tier(
                    image,
                    &cfg.image_quality_tier,
                    &cfg.image_format,
                    use_target_size,
                    target_kb,
                ) else {
                    return None;
                };

                // 7b. 进入 `CAPTURE_COMMIT_GATE`（锁序固定 `gate -> DB`）：复核代次/暂停/脱敏/隐私窗口/DB 隐私 →
                // 排他 `create_new` 写盘并建立失败即回滚保护 → 同门内入库（文件 I/O 期间不持 DB 锁，R2 / B3）
                let fts_extra = format!(
                    "{} {} {}",
                    job.app_row.display_name,
                    job.subwindow_name,
                    job.domain.as_deref().unwrap_or("")
                );
                let day_dir = Local
                    .timestamp_millis_opt(captured_ts_ms)
                    .single()
                    .unwrap_or_else(Local::now)
                    .format("%Y-%m-%d")
                    .to_string();
                let file_name = format!("{}.{ext}", uuid::Uuid::new_v4().simple());

                commit_encoded_frame_under_gate(
                    &CAPTURE_COMMIT_GATE,
                    &st.db,
                    job.app_row.id,
                    || {
                        if policy_gen.load(Ordering::SeqCst) != job.policy_gen {
                            return None;
                        }
                        let latest_cfg = st.screen_record_settings();
                        let latest_is_deferred = !latest_cfg
                            .capture_ocr_mode
                            .trim()
                            .eq_ignore_ascii_case("realtime");
                        // 若抓帧中途用户从延迟模式切回实时模式，丢弃当前未脱敏延迟帧，绝不越过实时脱敏策略落盘
                        if is_deferred_mode && !latest_is_deferred {
                            return None;
                        }
                        if !latest_cfg.enabled
                            || !latest_cfg.capture_enabled
                            || crate::screen_record::is_capture_paused_now()
                            || (!is_deferred_mode
                                && !redaction_policy_still_satisfied(
                                    latest_cfg.auto_redact_sensitive,
                                    used_auto_redact,
                                ))
                        {
                            return None;
                        }
                        let final_sample = platform::sample_active_window();
                        if privacy_guard::is_private_session_window(
                            &final_sample.exe_key,
                            &final_sample.title,
                            latest_cfg.skip_private_windows,
                        ) {
                            return None;
                        }
                        Some(storage_stats::make_new_frame_path(
                            &st.paths,
                            &latest_cfg,
                            &day_dir,
                            &file_name,
                        ))
                    },
                    |abs_path| write_frame_file_atomic_new(abs_path, &encoded_bytes),
                    |c, rel_path| {
                        let fid = repo::insert_frame_with_ocr_status(
                            c,
                            &InsertFrameParams {
                                ts_ms: captured_ts_ms,
                                session_id: job.session_id,
                                app_id: job.app_row.id,
                                title_id: job.title_id,
                                rel_path,
                                width: i64::from(image.width()),
                                height: i64::from(image.height()),
                                bytes: encoded_bytes.len() as i64,
                                dhash_hex: &dhash_hex,
                                ocr_text: &local_ocr.text,
                                ocr_blocks_json: frame_meta_json.as_deref(),
                                redactions_json: local_ocr.redactions_json.as_deref(),
                                kpm: job.kpm,
                                fts_extra: &fts_extra,
                            },
                            &local_ocr.engine_id,
                            local_ocr.confidence,
                            local_ocr.degraded,
                            frame_ocr_status,
                        )?;
                        crate::screen_record::invalidate_frame_bytes_cache();
                        Ok(fid)
                    },
                )
            },
            |frame_id| {
                // 趁截屏像素仍在内存中直接顺手写出 420px 缩略图，列表页打开零二次解码
                thumbs::write_thumb_from_rgba(&st.paths, frame_id, 1, image);
                // 延迟 OCR 帧或本地 OCR 失败帧尚未完成本地识别与脱敏，严禁投递云端 OCR 升级队列
                if is_deferred_mode || frame_ocr_status != "done" {
                    return;
                }
                // 8. 已完成本地脱敏落盘后，按用户策略投递后台单并发限速大模型 OCR 队列异步升级
                let is_key_frame = self.last_app_id != Some(job.app_row.id)
                    || self
                        .last_key_frame_at
                        .is_none_or(|t| t.elapsed() >= Duration::from_secs(30));
                self.last_app_id = Some(job.app_row.id);
                if is_key_frame {
                    self.last_key_frame_at = Some(Instant::now());
                }
                ocr_pipeline::maybe_enqueue_after_capture(
                    app,
                    frame_id,
                    local_ocr.confidence,
                    is_key_frame,
                );
            },
        );
        if committed {
            self.deduper.commit(candidate_fp);
        }
        committed
    }
}

/// 开启自动敏感脱敏且本地检查失败时，强制跳帧（禁止落盘、禁止入库、禁止入云 OCR 队列，P0-02 / Stage 6 B1）。
pub(crate) fn should_skip_frame_for_redaction(
    auto_redact: bool,
    state: ocr_pipeline::RedactionCheckState,
) -> bool {
    auto_redact && state == ocr_pipeline::RedactionCheckState::CheckFailed
}

/// 生产与回归共用：执行本地脱敏结果门禁 → 写盘/入库提交 → 云端 OCR 队列投递的完整后段控制流（Stage 6 B1-2）。
/// 若脱敏检查失败的提前返回被破坏，回归测试中的真实写盘、入库与入队回调计数将立即暴露。
pub(crate) fn finalize_captured_frame_after_local_ocr<FCommit, FEnqueue>(
    used_auto_redact: bool,
    redaction_state: ocr_pipeline::RedactionCheckState,
    commit_frame: FCommit,
    enqueue_cloud: FEnqueue,
) -> bool
where
    FCommit: FnOnce() -> Option<i64>,
    FEnqueue: FnOnce(i64),
{
    if should_skip_frame_for_redaction(used_auto_redact, redaction_state) {
        // 按 D2 / P0-02：开启敏感脱敏时若本地检查失败，跳过该帧不落盘也不入云端队列
        tracing::warn!("本地敏感信息脱敏检查失败，已跳过当前截帧以避免未脱敏落盘");
        return false;
    }
    let Some(frame_id) = commit_frame() else {
        return false;
    };
    enqueue_cloud(frame_id);
    true
}

/// 按需将选定帧序列合成为轻量化延时 GIF（复用已有 `gif` 依赖，支持 Tau 非破坏裁剪范围导出）。
/// 专项安全加固（Stage 6 专项复核 1）：导出前强制核验每条路径均已登记在 `sr_frames`、所属应用允许截帧
/// （`privacy_mode = 'capture'`）且规范化物理路径位于授权帧目录内，彻底阻断任意文件读取、目录穿越与符号链接逃逸。
pub fn export_replay_gif(
    app: &AppHandle,
    rel_paths: &[String],
    fps: u16,
    output_path: &Path,
) -> AppResult<u64> {
    let st = state(app);
    let cfg = st.screen_record_settings();
    let abs_paths = resolve_authorized_replay_frame_paths(&st.db, &st.paths, &cfg, rel_paths)?;
    encode_replay_gif_from_paths(&abs_paths, fps, output_path)
}

/// 校验并解析 GIF 导出请求的每一条帧路径：
/// 1. 拒绝空列表、空字符串与包含 `..` 的路径组件；
/// 2. 在显式只读 SQLite 事务内逐条核对 `sr_frames` 登记记录且 `COALESCE(sr_apps.privacy_mode, 'capture') = 'capture'`；
/// 3. 核对物理文件存在、为普通文件且经 `canonicalize` 后位于允许的帧目录内（防符号链接逃逸）。
pub(crate) fn resolve_authorized_replay_frame_paths(
    db: &crate::storage::Db,
    paths: &crate::paths::AppPaths,
    cfg: &crate::settings::ScreenRecordSettings,
    rel_paths: &[String],
) -> AppResult<Vec<PathBuf>> {
    if rel_paths.is_empty() {
        return Err(AppError::msg("没有可供导出的帧"));
    }

    // 预检输入并在显式 SQLite 事务快照内核验所有路径均已登记且允许截帧（Stage 6 B1）
    let db_rel_paths: Vec<String> = db.with(|c| {
        let tx = c.unchecked_transaction()?;
        let verified = {
            let mut stmt = tx.prepare(
                "SELECT f.rel_path
                 FROM sr_frames f
                 JOIN sr_apps a ON a.id = f.app_id
                 WHERE f.rel_path = ?1
                   AND a.privacy_mode = 'capture'
                   AND COALESCE(f.ocr_status, 'legacy') IN ('done', 'legacy')
                 LIMIT 1",
            )?;
            let mut out = Vec::with_capacity(rel_paths.len());
            for raw in rel_paths {
                let trimmed = raw.trim();
                if trimmed.is_empty()
                    || Path::new(trimmed)
                        .components()
                        .any(|comp| matches!(comp, std::path::Component::ParentDir))
                {
                    return Err(AppError::msg("拒绝导出非法帧路径"));
                }
                let found: Option<String> =
                    stmt.query_row([trimmed], |r| r.get(0)).optional()?;
                let Some(canonical_rel) = found else {
                    return Err(AppError::msg("拒绝导出未登记或受隐私限制的截帧路径"));
                };
                out.push(canonical_rel);
            }
            out
        };
        tx.commit()?;
        Ok(verified)
    })?;

    // 允许的规范化帧根目录：默认 `<data_root>/screen_record` 与当前自定义 `capture_dir`
    let mut allowed_roots: Vec<PathBuf> = Vec::new();
    let default_sr_root = paths.root().join("screen_record");
    if let Ok(canon) = std::fs::canonicalize(&default_sr_root) {
        allowed_roots.push(canon);
    }
    let custom_dir = cfg.capture_dir.trim();
    if !custom_dir.is_empty() {
        if let Ok(canon) = std::fs::canonicalize(Path::new(custom_dir)) {
            allowed_roots.push(canon);
        }
    }

    let mut abs_paths = Vec::with_capacity(db_rel_paths.len());
    for db_rel in &db_rel_paths {
        let resolved = storage_stats::resolve_frame_abs_path(paths, cfg, db_rel);
        let canon_file = std::fs::canonicalize(&resolved).map_err(|e| {
            AppError::msg(format!("导出 GIF 失败，帧文件不存在或不可访问：{e}"))
        })?;
        let meta = std::fs::metadata(&canon_file)?;
        if !meta.is_file() {
            return Err(AppError::msg("拒绝导出非普通文件帧路径"));
        }

        if Path::new(db_rel).is_absolute() {
            // 历史自定义绝对路径（已通过 DB 登记 + capture 权限校验）：额外验证非符号链接跳出其登记父目录
            let expected_parent = resolved
                .parent()
                .and_then(|p| std::fs::canonicalize(p).ok())
                .ok_or_else(|| AppError::msg("拒绝导出无效的自定义截帧目录"))?;
            if !canon_file.starts_with(&expected_parent) {
                return Err(AppError::msg("拒绝导出符号链接越界帧文件"));
            }
        } else if !allowed_roots.iter().any(|root| canon_file.starts_with(root)) {
            return Err(AppError::msg("拒绝导出超出屏幕时间截图目录边界的文件"));
        }

        abs_paths.push(canon_file);
    }

    Ok(abs_paths)
}

/// 纯文件级 GIF 编码核心（供生产 `export_replay_gif` 与 B4 回归测试共用）：
/// 采样帧超过 180 张时按首尾必含均匀抽样；任一采样帧不可读立即失败并清理半成品文件，绝不虚报导出帧数（B4 / P2-07）。
pub(crate) fn encode_replay_gif_from_paths(
    abs_paths: &[PathBuf],
    fps: u16,
    output_path: &Path,
) -> AppResult<u64> {
    if abs_paths.is_empty() {
        return Err(AppError::msg("没有可供导出的帧"));
    }
    let max_w: u32 = 960;
    let delay_cs = (100u16 / fps.clamp(1, 30)).max(3);

    // 读首帧确定统一画布尺寸
    let first_img = image::open(&abs_paths[0])
        .map_err(|e| AppError::msg(format!("读取首帧失败：{e}")))?
        .to_rgba8();
    let (out_w, out_h) = if first_img.width() > max_w {
        let h = ((f64::from(first_img.height()) * f64::from(max_w)) / f64::from(first_img.width()))
            .round()
            .max(1.0) as u32;
        (max_w, h)
    } else {
        (first_img.width(), first_img.height())
    };

    if let Some(parent) = output_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let file = File::create(output_path)?;
    let mut encoder = gif::Encoder::new(file, out_w as u16, out_h as u16, &[])
        .map_err(|e| AppError::msg(format!("创建 GIF 编码器失败：{e}")))?;
    encoder
        .set_repeat(gif::Repeat::Infinite)
        .map_err(|e| AppError::msg(format!("设置 GIF 循环失败：{e}")))?;

    let sampled_indices = crate::storage::screen_record::evenly_sample_indices(abs_paths.len(), 180);
    let encode_res: AppResult<()> = (|| {
        for idx in sampled_indices {
            let abs = &abs_paths[idx];
            // B4：采样帧不可读时明确失败并清理半成品 GIF，绝不静默跳过导致前端虚报导出帧数
            let dyn_img = image::open(abs).map_err(|e| {
                AppError::msg(format!("导出 GIF 失败，无法读取采样帧 {}：{e}", abs.display()))
            })?;
            let rgba = dyn_img.to_rgba8();
            let resized = if rgba.width() != out_w || rgba.height() != out_h {
                imageops::resize(&rgba, out_w, out_h, FilterType::Triangle)
            } else {
                rgba
            };
            let mut raw = resized.into_raw();
            let mut frame = gif::Frame::from_rgba_speed(out_w as u16, out_h as u16, &mut raw, 12);
            frame.delay = delay_cs;
            encoder
                .write_frame(&frame)
                .map_err(|e| AppError::msg(format!("写入 GIF 帧失败：{e}")))?;
        }
        Ok(())
    })();
    drop(encoder);
    if let Err(err) = encode_res {
        let _ = std::fs::remove_file(output_path);
        return Err(err);
    }

    let meta = std::fs::metadata(output_path)?;
    Ok(meta.len())
}

/// 排他 `create_new` 创建抓帧文件并写入刷新；返回 `Ok(())` 表示写入完整，
/// 返回 `Err((file_created, err))` 以指示是否已创建半截文件需要立即回滚清理（R2 / B3）。
pub(crate) fn write_frame_file_atomic_new(
    abs_path: &Path,
    bytes: &[u8],
) -> Result<(), (bool, std::io::Error)> {
    if let Some(parent) = abs_path.parent() {
        if let Err(err) = std::fs::create_dir_all(parent) {
            return Err((false, err));
        }
    }
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(abs_path)
        .map_err(|e| (false, e))?;
    if let Err(err) = f.write_all(bytes).and_then(|_| f.flush()) {
        drop(f);
        return Err((true, err));
    }
    Ok(())
}

/// 在 `CAPTURE_COMMIT_GATE` 保护下执行「策略/DB 隐私复核 → 写盘（期间不持 DB 锁）→ 入库 → 任意失败回滚」完整提交链（R2 / B3）。
pub(crate) fn commit_encoded_frame_under_gate<P, W, I>(
    gate: &Mutex<()>,
    db: &crate::storage::Db,
    app_id: i64,
    resolve_if_allowed: P,
    write_file: W,
    insert_row: I,
) -> Option<i64>
where
    P: Fn() -> Option<(String, PathBuf)>,
    W: FnOnce(&Path) -> Result<(), (bool, std::io::Error)>,
    I: FnOnce(&mut rusqlite::Connection, &str) -> AppResult<i64>,
{
    let _gate_guard = gate.lock();
    let (rel_path, abs_path) = resolve_if_allowed()?;
    let db_allowed = db
        .with(|c| {
            let latest_privacy: String = c
                .query_row(
                    "SELECT privacy_mode FROM sr_apps WHERE id = ?1",
                    [app_id],
                    |r| r.get(0),
                )
                .unwrap_or_else(|_| "ignore".into());
            Ok(latest_privacy == "capture")
        })
        .unwrap_or(false);
    if !db_allowed {
        return None;
    }

    if let Err((file_created, err)) = write_file(&abs_path) {
        tracing::warn!(path = %abs_path.display(), "写入抓帧图片失败：{err}");
        if file_created {
            rollback_uncommitted_frame_file(db, &abs_path);
        }
        return None;
    }

    let inserted: AppResult<Option<i64>> = db.with(|c| {
        if resolve_if_allowed().is_none() {
            return Ok(None);
        }
        let latest_privacy: String = c
            .query_row(
                "SELECT privacy_mode FROM sr_apps WHERE id = ?1",
                [app_id],
                |r| r.get(0),
            )
            .unwrap_or_else(|_| "ignore".into());
        if latest_privacy != "capture" {
            return Ok(None);
        }
        let fid = insert_row(c, &rel_path)?;
        Ok(Some(fid))
    });

    match inserted {
        Ok(Some(id)) => Some(id),
        Ok(None) => {
            rollback_uncommitted_frame_file(db, &abs_path);
            None
        }
        Err(err) => {
            tracing::warn!(rel_path = %rel_path, "抓帧写入数据库失败，回滚磁盘文件：{err}");
            rollback_uncommitted_frame_file(db, &abs_path);
            None
        }
    }
}

/// 清理未成功提交数据库的抓帧磁盘文件（R2 / B3）：
/// - 仅当确认文件所在卷在线且返回 `NotFound` 时忽略；
/// - 卷离线不可达或因杀毒/占用删盘失败，一律写入持久化待删队列等待后台与重启后回收。
pub(crate) fn rollback_uncommitted_frame_file(db: &crate::storage::Db, abs_path: &Path) {
    match std::fs::remove_file(abs_path) {
        Ok(()) => {}
        Err(err)
            if err.kind() == std::io::ErrorKind::NotFound
                && storage_stats::path_volume_online(abs_path) => {}
        Err(err) => {
            tracing::warn!(
                path = %abs_path.display(),
                "回滚未入库抓帧文件失败或目标卷离线，写入持久化待删队列等待回收：{err}"
            );
            if let Err(q_err) =
                db.with(|c| storage_stats::enqueue_pending_unlink_tx(c, abs_path).map(|_| ()))
            {
                tracing::warn!(
                    path = %abs_path.display(),
                    "写入未入库抓帧持久化待删队列失败：{q_err}"
                );
            }
        }
    }
}

/// 在已枚举显示器中唯一匹配前台窗口所在屏幕（R1 / B3）：
/// - 窗口完全离屏（`target == None`）或无命中时返回 `None` 拒绝抓帧；
/// - 精确匹配或中心点包含匹配若存在多个候选（歧义拓扑）均返回 `None`，绝不任取第一个。
fn pick_monitor_for_rect(
    monitors: &[platform::MonitorInfo],
    target: Option<platform::PhysicalRect>,
) -> Option<&platform::MonitorInfo> {
    let Some(t) = target else {
        return None;
    };
    let mut exact = monitors.iter().filter(|m| {
        m.bounds.x == t.x
            && m.bounds.y == t.y
            && m.bounds.width == t.width
            && m.bounds.height == t.height
    });
    if let Some(first) = exact.next() {
        return if exact.next().is_none() {
            Some(first)
        } else {
            None
        };
    }
    let cx = t.x + (t.width as i32) / 2;
    let cy = t.y + (t.height as i32) / 2;
    let mut containing = monitors.iter().filter(|m| {
        cx >= m.bounds.x
            && cx < m.bounds.x + m.bounds.width as i32
            && cy >= m.bounds.y
            && cy < m.bounds.y + m.bounds.height as i32
    });
    if let Some(first) = containing.next() {
        return if containing.next().is_none() {
            Some(first)
        } else {
            None
        };
    }
    None
}

/// 截后校验：使用截后重新枚举的显示器列表，确认窗口仍位于同一显示器 ID 与同一物理边界（R1 / B3）。
pub(crate) fn post_monitor_matches_captured(
    post_monitors: &[platform::MonitorInfo],
    post_rect: Option<platform::PhysicalRect>,
    captured_id: platform::MonitorId,
    captured_bounds: platform::PhysicalRect,
) -> bool {
    pick_monitor_for_rect(post_monitors, post_rect)
        .is_some_and(|m| m.id == captured_id && m.bounds == captured_bounds)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::{MonitorId, MonitorInfo, PhysicalRect};

    #[test]
    fn picks_secondary_monitor_matching_active_window() {
        let primary = MonitorInfo {
            id: MonitorId(1),
            name: "Primary".into(),
            bounds: PhysicalRect::new(0, 0, 2560, 1440),
            work_area: PhysicalRect::new(0, 0, 2560, 1400),
            scale_factor: 1.5,
            is_primary: true,
        };
        let secondary = MonitorInfo {
            id: MonitorId(2),
            name: "Secondary".into(),
            bounds: PhysicalRect::new(2560, 0, 1920, 1080),
            work_area: PhysicalRect::new(2560, 0, 1920, 1040),
            scale_factor: 1.0,
            is_primary: false,
        };
        let list = [primary.clone(), secondary.clone()];
        let hit = pick_monitor_for_rect(&list, Some(PhysicalRect::new(2560, 0, 1920, 1080)));
        assert_eq!(hit.map(|m| m.id), Some(MonitorId(2)));
        // R1：窗口完全离屏（target = None）或越界，即使单屏也保守返回 None 拒绝抓帧
        assert_eq!(pick_monitor_for_rect(&list, None).map(|m| m.id), None);
        assert_eq!(
            pick_monitor_for_rect(&list, Some(PhysicalRect::new(9000, 9000, 800, 600)))
                .map(|m| m.id),
            None
        );
        assert_eq!(pick_monitor_for_rect(&[primary.clone()], None).map(|m| m.id), None);
        // R1：同物理边界多候选（歧义拓扑）必须返回 None，绝不任取第一个
        let dup_secondary = MonitorInfo {
            id: MonitorId(3),
            name: "Dup".into(),
            bounds: secondary.bounds,
            work_area: secondary.work_area,
            scale_factor: 1.0,
            is_primary: false,
        };
        assert_eq!(
            pick_monitor_for_rect(&[secondary.clone(), dup_secondary], Some(secondary.bounds))
                .map(|m| m.id),
            None
        );
        // R1：截后重新枚举显示器拓扑变化（拔出、切换显示器或边界变动）必须拒绝
        assert!(post_monitor_matches_captured(
            &list,
            Some(secondary.bounds),
            MonitorId(2),
            secondary.bounds
        ));
        assert!(!post_monitor_matches_captured(
            &[primary.clone()],
            Some(secondary.bounds),
            MonitorId(2),
            secondary.bounds
        ));
        assert!(!post_monitor_matches_captured(
            &list,
            Some(primary.bounds),
            MonitorId(2),
            secondary.bounds
        ));
        let shifted = MonitorInfo {
            bounds: PhysicalRect::new(2560, 100, 1920, 1080),
            ..secondary.clone()
        };
        assert!(!post_monitor_matches_captured(
            &[primary, shifted],
            Some(PhysicalRect::new(2560, 100, 1920, 1080)),
            MonitorId(2),
            secondary.bounds
        ));
    }

    #[test]
    fn bounded_latest_slot_drops_stale_visual_jobs_without_blocking_sender() {
        let slot = Arc::new(BoundedLatestSlot::<u32>::default());
        let (worker_started_tx, worker_started_rx) = std::sync::mpsc::channel();
        let (release_ocr_tx, release_ocr_rx) = std::sync::mpsc::channel();
        let processed = Arc::new(Mutex::new(Vec::<u32>::new()));

        let slot_w = Arc::clone(&slot);
        let proc_w = Arc::clone(&processed);
        let handle = std::thread::spawn(move || {
            while let Some(job_id) = slot_w.take_blocking() {
                if job_id == 1 {
                    let _ = worker_started_tx.send(());
                    // 模拟本地 OCR 耗时阻塞（不阻塞主计时提交端）
                    let _ = release_ocr_rx.recv();
                }
                proc_w.lock().push(job_id);
            }
        });

        assert!(slot.submit(1));
        worker_started_rx.recv().unwrap();

        // 后台 OCR 阻塞期间，主计时线程连续投递 2、3、4 必须瞬时返回且只保留最新帧 4，丢弃过期帧 2、3
        let t0 = Instant::now();
        assert!(slot.submit(2));
        assert!(slot.submit(3));
        assert!(slot.submit(4));
        assert!(t0.elapsed() < Duration::from_millis(50));
        assert_eq!(slot.dropped_count(), 2);

        release_ocr_tx.send(()).unwrap();
        // 等待 4 被取出处理后优雅停止
        let deadline = Instant::now() + Duration::from_secs(2);
        while processed.lock().len() < 2 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
        slot.stop();
        handle.join().unwrap();

        assert_eq!(*processed.lock(), vec![1, 4]);
    }

    #[test]
    fn async_capture_guards_reject_stale_job_hwnd_mismatch_and_tightened_redaction() {
        // 1. 超过 3 秒未开始的旧任务或策略代次变化必须失效（B3）
        assert!(is_capture_job_valid(Duration::from_millis(500), 5, 5));
        assert!(!is_capture_job_valid(Duration::from_secs(4), 5, 5));
        assert!(!is_capture_job_valid(Duration::from_millis(100), 5, 6));

        // 2. 同浏览器进程（chrome.exe）切换到另一显示器上的窗口 B（HWND 或标题变化）必须拒绝错拍（B3）
        assert!(sample_matches_capture_job(
            false,
            1001,
            "chrome.exe",
            "Doc A - Chrome",
            1001,
            "chrome.exe",
            "Doc A - Chrome"
        ));
        assert!(!sample_matches_capture_job(
            false,
            2002,
            "chrome.exe",
            "Doc A - Chrome",
            1001,
            "chrome.exe",
            "Doc A - Chrome"
        ));
        assert!(!sample_matches_capture_job(
            false,
            1001,
            "chrome.exe",
            "Bank Login - Chrome",
            1001,
            "chrome.exe",
            "Doc A - Chrome"
        ));
        assert!(!sample_matches_capture_job(
            true,
            1001,
            "chrome.exe",
            "Doc A - Chrome",
            1001,
            "chrome.exe",
            "Doc A - Chrome"
        ));

        // 3. OCR 期间用户收紧脱敏开关（由关变开）必须拒绝未脱敏旧帧落盘（B3）
        assert!(redaction_policy_still_satisfied(true, true));
        assert!(redaction_policy_still_satisfied(false, false));
        assert!(redaction_policy_still_satisfied(false, true));
        assert!(!redaction_policy_still_satisfied(true, false));

        // 4. 未入库抓帧文件回滚：正常文件立即删除；若删除受阻（用目录路径模拟不可 unlink）则进入可恢复持久化待删队列（B3）
        let db = crate::storage::Db::open_in_memory().unwrap();
        let tmp_dir = std::env::temp_dir().join(format!(
            "dato-ocr-b3-rollback-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let ok_file = tmp_dir.join("ok.webp");
        std::fs::write(&ok_file, b"fake").unwrap();
        rollback_uncommitted_frame_file(&db, &ok_file);
        assert!(!ok_file.exists());

        // 对非空目录调用 remove_file 必定失败，验证其被登记到 pending_unlink 持久化队列而非静默丢失
        let blocked_dir = tmp_dir.join("locked-dir");
        std::fs::create_dir_all(&blocked_dir).unwrap();
        std::fs::write(blocked_dir.join("hold.tmp"), b"x").unwrap();
        rollback_uncommitted_frame_file(&db, &blocked_dir);
        let queued: i64 = db
            .with(|c| {
                let n: i64 = c.query_row(
                    "SELECT COUNT(*) FROM kv WHERE key LIKE 'sr:pending_unlink:%'",
                    [],
                    |r| r.get(0),
                )?;
                Ok(n)
            })
            .unwrap();
        assert_eq!(queued, 1, "failed rollback unlink must be persisted into pending_unlink queue");

        // 5. R2：CAPTURE_COMMIT_GATE 串行化 —— 隐私撤权先持门将应用改为 ignore，抓帧提交必须 0 写盘；
        //    模拟 create_new 后部分写盘报错，断言已创建半截文件被立即清理；
        //    模拟卷离线 NotFound 时不忽略而写入持久化待删队列
        let gate = std::sync::Arc::new(Mutex::new(()));
        let app_id = db
            .with(|c| {
                let a = repo::upsert_app(
                    c,
                    &repo::UpsertAppParams {
                        exe_key: "gateapp.exe",
                        display_name: "GateApp",
                        exe_path: None,
                        icon_rel_path: None,
                        dominant_color: None,
                        default_stage: "flow",
                    },
                )?;
                Ok(a.id)
            })
            .unwrap();
        let disk_writes = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (gate_held_tx, gate_held_rx) = std::sync::mpsc::channel();
        let gate_rev = std::sync::Arc::clone(&gate);
        let db_arc = std::sync::Arc::new(db);
        let db_rev = std::sync::Arc::clone(&db_arc);
        let revoker = std::thread::spawn(move || {
            let _g = gate_rev.lock();
            gate_held_tx.send(()).unwrap();
            std::thread::sleep(Duration::from_millis(20));
            db_rev
                .with(|c| {
                    c.execute("UPDATE sr_apps SET privacy_mode = 'ignore' WHERE id = ?1", [app_id])?;
                    Ok(())
                })
                .unwrap();
        });
        gate_held_rx.recv().unwrap();
        let target_path = tmp_dir.join("revoked.webp");
        let dw_c = std::sync::Arc::clone(&disk_writes);
        let res = commit_encoded_frame_under_gate(
            &gate,
            &db_arc,
            app_id,
            || Some(("screen_record/revoked.webp".into(), target_path.clone())),
            |p| {
                dw_c.fetch_add(1, Ordering::SeqCst);
                write_frame_file_atomic_new(p, b"abc")
            },
            |_c, _rel| Ok(99),
        );
        revoker.join().unwrap();
        assert_eq!(res, None, "revoked app must not commit frame");
        assert_eq!(disk_writes.load(Ordering::SeqCst), 0, "revoked app must perform 0 disk writes");
        assert!(!target_path.exists());

        // 5b. 模拟 create_new 后部分写入失败 -> 必须回滚删除半截文件
        db_arc
            .with(|c| {
                c.execute("UPDATE sr_apps SET privacy_mode = 'capture' WHERE id = ?1", [app_id])?;
                Ok(())
            })
            .unwrap();
        let partial_path = tmp_dir.join("partial.webp");
        let partial_res = commit_encoded_frame_under_gate(
            &gate,
            &db_arc,
            app_id,
            || Some(("screen_record/partial.webp".into(), partial_path.clone())),
            |p| {
                std::fs::write(p, b"half").unwrap();
                Err((true, std::io::Error::new(std::io::ErrorKind::WriteZero, "disk full")))
            },
            |_c, _rel| Ok(100),
        );
        assert_eq!(partial_res, None);
        assert!(!partial_path.exists(), "partial file created before write error must be rolled back");

        // 5c. 模拟外接盘离线路径 NotFound -> 必须保留到持久化待删队列而不静默忽略
        let offline_path = PathBuf::from(r"Z:\nonexistent-offline-drive-dato-r2\frame.webp");
        if !storage_stats::path_volume_online(&offline_path) {
            rollback_uncommitted_frame_file(&db_arc, &offline_path);
            let queued_after: i64 = db_arc
                .with(|c| {
                    let n: i64 = c.query_row(
                        "SELECT COUNT(*) FROM kv WHERE key LIKE 'sr:pending_unlink:%'",
                        [],
                        |r| r.get(0),
                    )?;
                    Ok(n)
                })
                .unwrap();
            assert_eq!(queued_after, 2, "offline volume NotFound must enqueue pending_unlink");
        }
        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn stage5_r2_b4_export_replay_gif_fails_cleanly_on_unreadable_sampled_frame() {
        let tmp_dir = std::env::temp_dir().join(format!(
            "dato-ocr-b4-gif-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let ok_img_path = tmp_dir.join("ok.png");
        let img = image::RgbaImage::from_pixel(4, 4, image::Rgba([10, 20, 30, 255]));
        img.save(&ok_img_path).unwrap();

        let missing_path = tmp_dir.join("missing.png");
        let out_gif = tmp_dir.join("out.gif");

        // 180 个采样目标中有 1 帧不可读 -> 必须返回 Err 且清理半成品 GIF，绝不虚报导出成功（B4）
        let mut paths = vec![ok_img_path.clone(); 180];
        paths[179] = missing_path;
        let err = encode_replay_gif_from_paths(&paths, 8, &out_gif);
        assert!(err.is_err(), "unreadable sampled frame must fail GIF export instead of skipping");
        assert!(!out_gif.exists(), "partial GIF output must be removed on failure");

        // 全部可读时正常生成有效 GIF
        let ok_paths = vec![ok_img_path.clone(); 3];
        let bytes = encode_replay_gif_from_paths(&ok_paths, 8, &out_gif).unwrap();
        assert!(bytes > 0 && out_gif.exists());

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn stage6_sec1_replay_gif_blocks_arbitrary_absolute_traversal_and_non_capture_paths() {
        use crate::paths::AppPaths;
        use crate::settings::ScreenRecordSettings;
        use crate::storage::screen_record::{
            insert_frame, upsert_app, InsertFrameParams, UpsertAppParams,
        };
        use crate::storage::Db;

        let tmp = std::env::temp_dir().join(format!(
            "dato_ocr_s6_sec1_{}",
            uuid::Uuid::new_v4().simple()
        ));
        let app_root = tmp.join("app_data");
        std::fs::create_dir_all(&app_root).unwrap();
        let paths = AppPaths::for_test(app_root);
        let db = Db::open_in_memory().unwrap();
        let cfg = ScreenRecordSettings::default();

        // 在数据目录之外与非 screen_record 目录写入伪装图片，确认均不得被 GIF 导出读取
        let outside_img = tmp.join("external_victim").join("outside_secret.png");
        let clipboard_img = paths.root().join("clipboard").join("clip.png");
        let valid_rel = "screen_record/frames/2026-12-14/legit.png";
        let valid_abs = paths.abs(valid_rel);
        let track_only_rel = "screen_record/frames/2026-12-14/private_track.png";
        let track_only_abs = paths.abs(track_only_rel);

        for p in [&outside_img, &clipboard_img, &valid_abs, &track_only_abs] {
            if let Some(parent) = p.parent() {
                std::fs::create_dir_all(parent).unwrap();
            }
            let img = image::RgbaImage::from_pixel(16, 16, image::Rgba([40, 120, 200, 255]));
            img.save(p).unwrap();
        }

        db.with(|c| {
            let cap_app = upsert_app(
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
            let priv_app = upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: "bank.exe",
                    display_name: "Bank",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "browse",
                },
            )?;
            c.execute(
                "UPDATE sr_apps SET privacy_mode = 'track_only' WHERE id = ?1",
                [priv_app.id],
            )?;
            insert_frame(
                c,
                &InsertFrameParams {
                    ts_ms: 1_765_000_000_000,
                    session_id: None,
                    app_id: cap_app.id,
                    title_id: None,
                    rel_path: valid_rel,
                    width: 16,
                    height: 16,
                    bytes: 128,
                    dhash_hex: "aa",
                    ocr_text: "",
                    ocr_blocks_json: None,
                    redactions_json: Some("[]"),
                    kpm: 0,
                    fts_extra: "",
                },
            )?;
            insert_frame(
                c,
                &InsertFrameParams {
                    ts_ms: 1_765_000_001_000,
                    session_id: None,
                    app_id: priv_app.id,
                    title_id: None,
                    rel_path: track_only_rel,
                    width: 16,
                    height: 16,
                    bytes: 128,
                    dhash_hex: "bb",
                    ocr_text: "",
                    ocr_blocks_json: None,
                    redactions_json: Some("[]"),
                    kpm: 0,
                    fts_extra: "",
                },
            )?;
            Ok(())
        })
        .unwrap();

        // A. 未登记绝对路径 -> 拒绝
        assert!(resolve_authorized_replay_frame_paths(
            &db,
            &paths,
            &cfg,
            &[outside_img.to_string_lossy().to_string()],
        )
        .is_err());

        // B. 数据根目录内非 screen_record 图片（剪贴板图片） -> 拒绝
        assert!(resolve_authorized_replay_frame_paths(
            &db,
            &paths,
            &cfg,
            &["clipboard/clip.png".to_string()],
        )
        .is_err());

        // C. 相对路径穿越 `../` -> 拒绝
        assert!(resolve_authorized_replay_frame_paths(
            &db,
            &paths,
            &cfg,
            &["screen_record/../../outside_secret.png".to_string()],
        )
        .is_err());

        // D. 已切换为 track_only 的隐私应用历史帧 -> 拒绝
        assert!(resolve_authorized_replay_frame_paths(
            &db,
            &paths,
            &cfg,
            &[track_only_rel.to_string()],
        )
        .is_err());

        // E. 正常登记且 privacy_mode='capture' 的帧 -> 放行并可正常编码 GIF
        let allowed = resolve_authorized_replay_frame_paths(
            &db,
            &paths,
            &cfg,
            &[valid_rel.to_string()],
        )
        .expect("registered capture frame must be authorized");
        assert_eq!(allowed.len(), 1);
        let out_gif = tmp.join("authorized.gif");
        let sz = encode_replay_gif_from_paths(&allowed, 8, &out_gif).unwrap();
        assert!(sz > 0 && out_gif.exists());

        // F. 自定义 capture_dir 下 `resolve_frame_abs_path` 绝不被 `../` 逃逸至父级真实存在的目标文件（Stage 6 B1）
        let mut custom_cfg = cfg.clone();
        let custom_dir = tmp.join("custom_cap");
        std::fs::create_dir_all(&custom_dir).unwrap();
        let sibling_secret = tmp.join("sibling_secret.png");
        image::RgbaImage::from_pixel(8, 8, image::Rgba([200, 10, 10, 255]))
            .save(&sibling_secret)
            .unwrap();
        let custom_legit = custom_dir.join("frames").join("2026-12-14").join("ok.png");
        std::fs::create_dir_all(custom_legit.parent().unwrap()).unwrap();
        image::RgbaImage::from_pixel(8, 8, image::Rgba([10, 200, 10, 255]))
            .save(&custom_legit)
            .unwrap();
        custom_cfg.capture_dir = custom_dir.to_string_lossy().to_string();

        // 若未过滤 `..`，`custom_dir.join("../sibling_secret.png")` 将精确命中真实存在的 `sibling_secret`
        assert!(custom_dir.join("../sibling_secret.png").exists());
        let resolved_trav = storage_stats::resolve_frame_abs_path(
            &paths,
            &custom_cfg,
            "../sibling_secret.png",
        );
        assert!(
            !resolved_trav.exists(),
            "traversal path must not resolve to sibling_secret outside custom_dir"
        );
        assert_ne!(
            std::fs::canonicalize(&resolved_trav).ok(),
            std::fs::canonicalize(&sibling_secret).ok(),
        );

        // 同时验证自定义目录内的合法帧路径可准确解析命中
        let resolved_ok = storage_stats::resolve_frame_abs_path(
            &paths,
            &custom_cfg,
            "screen_record/frames/2026-12-14/ok.png",
        );
        assert_eq!(
            std::fs::canonicalize(&resolved_ok).unwrap(),
            std::fs::canonicalize(&custom_legit).unwrap(),
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
