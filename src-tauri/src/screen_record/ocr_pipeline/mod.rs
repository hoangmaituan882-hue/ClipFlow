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

pub use backfill_atomic::*;
pub use backfill_scheduler::*;
pub(crate) use cloud_target::*;
pub use local_capture::*;
pub use reocr::*;
pub use upgrade_queue::*;
pub(crate) use upgrade_worker::*;

const MAX_QUEUE_LEN: usize = 120;
const CLOUD_OCR_TIMEOUT: Duration = Duration::from_secs(45);

use backfill_atomic::{
    clear_persisted_backfill_state, load_persisted_backfill_state, local_ocr_rt,
    process_frame_local_atomic, save_persisted_backfill_state, status_from_job,
    DeferredEngineReleaseGuard, LocalFrameProcessOutcome, LocalOcrPrecondition,
    ManualOcrWaiterGuard, PersistedBackfillState,
};
#[cfg(test)]
use backfill_atomic::{snapshot_matches_precondition, LocalOcrSchedulerRuntime};
use backfill_scheduler::{maybe_resume_persisted_backfill, run_manual_local_ocr_redaction};
use cloud_target::{dispatch_prepared_cloud_ocr_manual, prepare_cloud_or_vlm_ocr_target};
use local_capture::{
    avg_block_score, effective_siliconflow_model_from_settings, filter_sensitive_text, local_chain,
    run_cloud_or_vlm_ocr,
};
use reocr::process_background_upgrade;
use upgrade_queue::{upgrade_rt, UpgradeJob, UpgradeQueueState};
use upgrade_worker::upgrade_loop;
#[cfg(test)]
use upgrade_worker::apply_background_ocr_outcome_to_queue;
