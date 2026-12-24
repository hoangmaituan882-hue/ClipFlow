//! 动态分段引擎核心枚举、传输模型与错误分类器。

use serde::{Deserialize, Serialize};

use crate::ai;
use crate::error::AppResult;
use crate::storage::screen_record::SrFrameItem;

use super::*;


/// 动态表操作目标：主表 `sr_segments` 或版本化重建暂存表 `sr_segments_staging`（B3 / P1-10）。
#[derive(Clone, Copy, Debug)]
pub(crate) enum SegmentTable<'a> {
    Main,
    Staging(&'a str),
}

impl SegmentTable<'_> {
    pub(super) fn table_name(&self) -> &'static str {
        match self {
            Self::Main => "sr_segments",
            Self::Staging(_) => "sr_segments_staging",
        }
    }
}

/// 发起动态 AI 请求前的阻断分类，确保隐私排除 / 离线撤权 / 目标缺失与真实远程失败严格区分（B5 / P1-10）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum DispatchBlockReason {
    OfflineOrRevoked(String),
    ModelUnavailable(String),
    TargetMissing(String),
    PrivacyExcluded(String),
}

impl DispatchBlockReason {
    pub(super) fn message(&self) -> &str {
        match self {
            Self::OfflineOrRevoked(m)
            | Self::ModelUnavailable(m)
            | Self::TargetMissing(m)
            | Self::PrivacyExcluded(m) => m,
        }
    }
}

/// 单段动态归纳的结构化执行结果（B4 / B5 / P1-10）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum SegmentRunOutcome {
    Completed(i64),
    SkippedNoActivityOrPrivacy(String),
    PausedOfflineOrRevoked(String),
    /// 模型配置失效或本地密钥不可读：暂停批次、保持原分段状态、零远程请求、零每日预算（B5）。
    PausedModelOrKeyUnavailable(String),
    /// 本地数据库或图片准备任务异常：绝不消耗每日远程失败预算；数据库不可写时中止批次（B5）。
    LocalFailure {
        message: String,
        abort_batch: bool,
    },
    /// 真实远程请求失败或模型返回解析失败：持久化有限退避，并计入每日自动失败预算 +1（B5）。
    RemoteOrParseFailed(String),
    TargetMissing(String),
}

/// 批次调度器对单段结果的统一状态转移决策（生产调度循环与 B5 回归测试共用同一纯逻辑）。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct BatchStepEffects {
    pub done_delta: usize,
    pub failed_delta: usize,
    pub pause_batch: bool,
    pub consume_auto_daily_budget: bool,
}

/// 自动归纳每日预算写库结果分类（B5-A）：
/// 预算持久化失败时绝不伪造达到上限并关闭 `auto_summarize`，而是暂停批次等待恢复。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum AutoBudgetUpdate {
    Continue,
    BudgetExhaustedDisableAuto,
    PauseLocalDbError,
}

pub(crate) fn evaluate_auto_daily_budget_update(res: AppResult<i64>) -> AutoBudgetUpdate {
    match res {
        Ok(daily_fails) if daily_fails >= AUTO_DAILY_FAILURE_BUDGET => {
            AutoBudgetUpdate::BudgetExhaustedDisableAuto
        }
        Ok(_) => AutoBudgetUpdate::Continue,
        Err(_) => AutoBudgetUpdate::PauseLocalDbError,
    }
}

/// 将 `ai::execute_prepared_stream_gated_typed` 的错误精确映射为 `SegmentRunOutcome`（B5-A）：
/// 本地构造失败（无效 URL/协议/请求头）与门禁拦截绝不计为远程失败、不扣每日预算。
pub(crate) fn classify_stream_dispatch_error(
    err: ai::AttemptDispatchError,
    attempts_allowed: usize,
    pre_block: Option<DispatchBlockReason>,
) -> SegmentRunOutcome {
    match err {
        ai::AttemptDispatchError::LocalPrep(e) => {
            SegmentRunOutcome::PausedModelOrKeyUnavailable(e.to_string())
        }
        ai::AttemptDispatchError::Blocked(e) => {
            if attempts_allowed == 0 {
                match pre_block {
                    Some(DispatchBlockReason::OfflineOrRevoked(m)) => {
                        SegmentRunOutcome::PausedOfflineOrRevoked(m)
                    }
                    Some(DispatchBlockReason::ModelUnavailable(m)) => {
                        SegmentRunOutcome::PausedModelOrKeyUnavailable(m)
                    }
                    Some(DispatchBlockReason::TargetMissing(m)) => {
                        SegmentRunOutcome::TargetMissing(m)
                    }
                    Some(DispatchBlockReason::PrivacyExcluded(m)) => {
                        SegmentRunOutcome::SkippedNoActivityOrPrivacy(m)
                    }
                    None => SegmentRunOutcome::PausedModelOrKeyUnavailable(e.to_string()),
                }
            } else {
                // 首请求已发出并收到 400/422 后，重试阶段遇到撤权/离线/隐私变更
                match pre_block {
                    Some(DispatchBlockReason::OfflineOrRevoked(m)) => {
                        SegmentRunOutcome::PausedOfflineOrRevoked(m)
                    }
                    Some(DispatchBlockReason::ModelUnavailable(m)) => {
                        SegmentRunOutcome::PausedModelOrKeyUnavailable(m)
                    }
                    Some(DispatchBlockReason::TargetMissing(m)) => {
                        SegmentRunOutcome::TargetMissing(m)
                    }
                    Some(DispatchBlockReason::PrivacyExcluded(m)) => {
                        SegmentRunOutcome::SkippedNoActivityOrPrivacy(m)
                    }
                    None => SegmentRunOutcome::RemoteOrParseFailed(e.to_string()),
                }
            }
        }
        ai::AttemptDispatchError::Remote(e) => SegmentRunOutcome::RemoteOrParseFailed(e.to_string()),
    }
}

pub(crate) fn classify_batch_step_outcome(
    outcome: &SegmentRunOutcome,
    auto_triggered: bool,
) -> BatchStepEffects {
    match outcome {
        SegmentRunOutcome::Completed(_) => BatchStepEffects {
            done_delta: 1,
            ..Default::default()
        },
        SegmentRunOutcome::SkippedNoActivityOrPrivacy(_) | SegmentRunOutcome::TargetMissing(_) => {
            BatchStepEffects::default()
        }
        SegmentRunOutcome::PausedOfflineOrRevoked(_)
        | SegmentRunOutcome::PausedModelOrKeyUnavailable(_) => BatchStepEffects {
            pause_batch: true,
            ..Default::default()
        },
        SegmentRunOutcome::LocalFailure { abort_batch, .. } => BatchStepEffects {
            done_delta: 0,
            failed_delta: 1,
            pause_batch: *abort_batch,
            consume_auto_daily_budget: false,
        },
        SegmentRunOutcome::RemoteOrParseFailed(_) => BatchStepEffects {
            done_delta: 0,
            failed_delta: 1,
            pause_batch: false,
            consume_auto_daily_budget: auto_triggered,
        },
    }
}

// ───────────────────────── 对外传输结构 ─────────────────────────

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentAppShare {
    pub app_id: Option<i64>,
    pub exe_key: String,
    pub display_name: String,
    pub icon_rel_path: Option<String>,
    pub dominant_color: Option<String>,
    pub frames: i64,
    pub duration_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentTitleItem {
    pub app_id: Option<i64>,
    pub title: String,
    pub domain: Option<String>,
    pub frames: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentUsageSummary {
    pub requests: i64,
    pub input_chars: i64,
    pub output_chars: i64,
    pub elapsed_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DynamicsSegmentRow {
    pub id: i64,
    pub day_key: String,
    pub start_ms: i64,
    pub end_ms: i64,
    pub status: String,
    pub error: Option<String>,
    pub frame_count: i64,
    pub samples_total: i64,
    pub samples: Vec<SrFrameItem>,
    pub apps: Vec<SegmentAppShare>,
    pub titles: Vec<SegmentTitleItem>,
    pub ai_provider: Option<String>,
    pub ai_model: Option<String>,
    pub output_text: Option<String>,
    pub structured_json: Option<String>,
    pub categories: Vec<String>,
    pub merged: bool,
    pub merge_attempted: bool,
    pub merge_forced: bool,
    pub merge_prev_id: Option<i64>,
    pub merge_decision_reason: Option<String>,
    pub usage: SegmentUsageSummary,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DynamicsBatchStatus {
    pub running: bool,
    pub mode: String,
    pub day_key: Option<String>,
    pub active_segment_id: Option<i64>,
    pub stage: String,
    pub done: usize,
    pub total: usize,
    pub failed: usize,
    pub streaming_text: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DynamicsDaySnapshot {
    pub day_key: String,
    pub segments: Vec<DynamicsSegmentRow>,
    pub recorded_days: Vec<String>,
    pub ai_ready: bool,
    pub moments_model_label: Option<String>,
    pub chat_model_label: Option<String>,
    pub batch: DynamicsBatchStatus,
    /// 当日疑似历史思考链泄露或解析异常的伪成功片段数量（供界面提示一键重置重跑）
    #[serde(default)]
    pub malformed_count: usize,
}

