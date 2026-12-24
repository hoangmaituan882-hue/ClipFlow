//! 时脉（Pulse Timeline）多轨遥测调度、SQLite 持久化与跨日区间降采样查询引擎。
//!
//! 关键工程特性：
//! - 独立 2 秒轻量后台线程（`pulse-telemetry`），Condvar 立即响应配置切换或退出；
//! - 睡眠/断档保护：步长超过 10 秒时自动重置 delta 传感器基线，防止唤醒后网络/CPU 出现尖峰；
//! - **缺失读数不记为 0**：写入 SQLite 及按桶降采样时均独立维护每项指标的 `Option<f64>` 与有效覆盖时长 `coverage_ms`，
//!   无有效样本的桶或关闭的指标严格返回 `None`。

mod control;
mod query;
mod retention;
mod worker;
#[cfg(test)]
mod tests;

pub use control::{
    activity_and_idle_enabled, ensure_media_bridge, get_config, is_media_tracking_active,
    join_worker, load_config_from_db_strict, on_system_resume, set_config, set_master_enabled,
    signal_stop, start,
};
pub use query::{query_range, PulseRangeSnapshot};
pub use retention::{preview_retention, PulseRetentionPreview};
#[cfg(test)]
use control::save_config_to_db;
#[cfg(test)]
use query::query_pulse_range;
#[cfg(test)]
use retention::{preview_telemetry_retention, preview_telemetry_retention_detail};
#[cfg(test)]
use worker::upsert_media_span;

use control::*;
use retention::*;
use worker::*;
