//! 屏幕时间多引擎 OCR 管线：可信度模型 + 有序降级链 + 隐私优先本地脱敏 + 后台单并发限速大模型补全队列。
//!
//! 关键工程边界：
//! 1. 抓帧主循环绝不阻塞网络：同步阶段仅执行本地快速通道，完成敏感信息局部涂黑与基准 FTS5 索引；
//! 2. 先本地像素涂黑再上云：后台大模型 OCR 仅读取落盘脱敏后的图片，且离线模式 / 非 `capture` 隐私应用严格跳过；
//! 3. 互联网 API 限流保护：单并发队列 + 最小间隔（默认 10s）+ 每日上限（默认 600 帧）+ 429 指数退避熔断。

use std::time::Duration;

mod backfill_atomic;
mod backfill_scheduler;
mod cloud_target;
mod local_capture;
mod reocr;
mod upgrade_queue;
mod upgrade_worker;
#[cfg(test)]
mod tests_backfill;
#[cfg(test)]
mod tests_cloud;
#[cfg(test)]
mod tests_gate;
#[cfg(test)]
mod tests_security;

pub use backfill_atomic::LocalOcrBackfillStatus;
pub use backfill_scheduler::{
    cancel_auto_idle_backfill_and_release, cancel_local_ocr_backfill,
    is_local_ocr_backfill_running, local_ocr_status, start_idle_auto_ocr_backfill,
    start_local_ocr_backfill,
};
pub use local_capture::{
    background_cloud_ocr_allowed_for_cfg, compute_ocr_confidence, effective_chain,
    effective_siliconflow_model, engine_group_label, friendly_engine_label, is_cloud_ocr_allowed,
    is_cloud_or_vlm_engine, resolved_primary_engine, run_local_capture_ocr, tier_for_engine_id,
    LocalCaptureOcr, OcrEngineTier, OcrQueueStats, RedactionCheckState, ReocrFrameResult,
};
#[cfg(test)]
pub(crate) use local_capture::cloud_ocr_allowed_for_cfg;
pub use reocr::reocr_frame;
pub use upgrade_queue::{
    enqueue_day_low_conf_frames, maybe_enqueue_after_capture, notify_upgrade_worker, queue_stats,
    signal_stop, start_upgrade_worker, wait_upgrade_worker,
};
pub(crate) use backfill_scheduler::{should_abort_idle_ocr, should_trigger_idle_ocr};
#[cfg(test)]
pub(crate) use reocr::commit_background_ocr_result_if_running;
pub(crate) use upgrade_queue::frame_eligible_for_cloud_upload;
#[cfg(test)]
pub(crate) use upgrade_queue::{WorkerLifecycle, WorkerLifecycleController};
#[cfg(test)]
pub(crate) use upgrade_worker::verify_and_dispatch_background_ocr;

const MAX_QUEUE_LEN: usize = 120;
const CLOUD_OCR_TIMEOUT: Duration = Duration::from_secs(45);

use backfill_atomic::{
    clear_persisted_backfill_state, load_persisted_backfill_state, local_ocr_rt,
    process_frame_local_atomic, save_persisted_backfill_state, status_from_job,
    DeferredEngineReleaseGuard, LocalFrameProcessOutcome, LocalOcrPrecondition,
    ManualOcrWaiterGuard, PersistedBackfillState,
};
#[cfg(test)]
use backfill_atomic::{
    evaluate_local_ocr_failure, snapshot_matches_precondition, LocalOcrSchedulerRuntime,
};
use backfill_scheduler::{maybe_resume_persisted_backfill, run_manual_local_ocr_redaction};
use cloud_target::{
    dispatch_prepared_cloud_ocr_manual, evaluate_live_ocr_gate_in_memory,
    prepare_cloud_or_vlm_ocr_target, PreparedCloudOcrTarget,
};
use local_capture::{
    avg_block_score, effective_siliconflow_model_from_settings, filter_sensitive_text, local_chain,
    run_cloud_or_vlm_ocr, run_local_capture_ocr_with_override,
};
#[cfg(test)]
use local_capture::evaluate_local_redaction_and_mask;
use reocr::process_background_upgrade;
use upgrade_queue::{
    decide_upgrade_worker_action, get_daily_cloud_ocr_requests, release_daily_cloud_ocr_budget,
    try_consume_daily_cloud_ocr_budget, upgrade_rt, AttemptGateDecision, BackgroundOcrDispatch,
    BackgroundOcrOutcome, LiveOcrGate, UpgradeJob, UpgradeQueueState, UpgradeWorkerAction,
};
use upgrade_worker::{execute_prepared_background_ocr_gated, upgrade_loop};
#[cfg(test)]
use upgrade_worker::{
    apply_background_ocr_outcome_to_queue, verify_reserve_and_dispatch_background_ocr,
};
