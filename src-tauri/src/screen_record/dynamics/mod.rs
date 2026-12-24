//! 「屏幕时间 · 动态」底层引擎（分段规划、视觉 AI v2 归纳与跨段语义合并）。
//!
//! 版权与设计来源：分段贪心规划、Schema v2 归纳提示词与向后语义合并机制适配自
//! ScreenMemoDesktop (`woijfwefw/ScreenMemoDesktop`, AGPL-3.0-only)。
//! 所有 AI 请求统一复用 ClipFlow 的 `crate::ai`（共用服务商配置、DPAPI 加密密钥与网络代理）。

mod batch_scheduler;
mod dispatch;
mod merge;
mod models;
mod planner;
mod prompt_parse;
mod queries;
mod staging;
mod summarize;
#[cfg(test)]
mod tests_core;
#[cfg(test)]
mod tests_rebuild;

pub use batch_scheduler::{start_auto_batch_run, start_batch_run};
pub use dispatch::{
    cancel_batch, current_batch_status, effective_chat_model_spec, effective_moments_model_spec,
    segment_is_capture_clean,
};
pub use merge::try_merge_with_previous;
pub use models::{
    DynamicsBatchStatus, DynamicsDaySnapshot, DynamicsSegmentRow, SegmentAppShare,
    SegmentTitleItem, SegmentUsageSummary,
};
pub use planner::plan_day_segments_in;
pub use prompt_parse::is_segment_malformed;
pub use queries::{
    delete_segment, latest_island_activity, list_segment_frames, plan_day_segments,
    query_day_dynamics, reset_malformed_segments, IslandActivity,
};
pub(crate) use prompt_parse::{extract_json_object, strip_reasoning_text};

const UI_SAMPLE_LIMIT: usize = 20;
const AI_MAX_IMAGES: usize = 8;
const AI_IMAGE_MAX_SIDE: u32 = 960;
const DAY_MS: i64 = 24 * 3_600_000;
/// 单个失败分段允许自动归纳的最大重试次数（超过后仅由用户手动触发，P1-10 / D5）。
const MAX_AUTO_SEGMENT_RETRIES: i64 = 3;
/// 自动归纳每日总失败预算（达到上限后自动关闭 `auto_summarize` 转手动，P1-10 / D5）。
const AUTO_DAILY_FAILURE_BUDGET: i64 = 6;
const AUTO_FAIL_BUDGET_KV_PREFIX: &str = "sr:dynamics_auto_fail:";
const LEGACY_REBUILD_BACKUP_KV_PREFIX: &str = "sr:dynamics_rebuild_backup:";

use dispatch::{
    batch_rt, emit_batch_update, filter_attached_frames_with_images, model_label_for_spec,
    segment_params, select_auto_batch_queue, verify_moments_dispatch_in,
};
#[cfg(test)]
use dispatch::pick_first_valid_model_spec;
#[cfg(test)]
use merge::can_merge_same_day;
use merge::try_merge_with_previous_locked_in;
use models::{
    classify_batch_step_outcome, classify_stream_dispatch_error, evaluate_auto_daily_budget_update,
    AutoBudgetUpdate, DispatchBlockReason, SegmentRunOutcome, SegmentTable,
};
use planner::{
    compute_window_activity, list_recorded_days_in, load_frames_by_ids, load_window_frames,
    plan_day_segments_into,
};
use prompt_parse::{
    build_segment_system_prompt, extract_stream_preview, fmt_hm_local, fmt_hms_local,
    is_malformed_summary_text, normalize_v2_result,
};
#[cfg(test)]
use queries::read_segment_row_from_db;
use queries::read_segment_row_from_table;
use staging::{
    abort_staged_rebuild, cleanup_orphaned_staging, commit_staged_rebuild, dynamics_mutation_lock,
    get_auto_daily_failures, has_unrecovered_legacy_backup_for_day, increment_auto_daily_failures,
    mark_segment_skipped_in_table, prepare_staged_rebuild, record_segment_failure_in_table,
    recover_legacy_rebuild_backups, BatchRunningGuard,
};
#[cfg(test)]
use staging::{
    compute_retry_backoff_ms, legacy_rebuild_backup_kv_key, mark_segment_skipped_in_db,
    record_segment_failure_in_db, LegacySegmentBackupRow,
};
use summarize::summarize_segment_once_in;
#[cfg(test)]
use summarize::{precheck_segment_in_db, SegmentPrecheckResult};
