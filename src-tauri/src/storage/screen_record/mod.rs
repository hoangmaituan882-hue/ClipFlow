//! 屏幕时间 · 视觉回溯 · 规则引擎 SQLite 存储仓库。
//!
//! 设计原则：
//! - 所有跨午夜（`00:00:00.000` 本地时间）会话在入库时自动拆分为逐日切片，保证每日总时长永不超过 24h；
//! - 严禁出现负时长或倒拨时长（单调差保护）；
//! - 窗口标题走 Patina 风格的 `sr_title_dict` 归一化字典去重；
//! - 所有查询全部命中复合索引，持锁时间控制在毫秒级，绝不在锁内做图像/IO 操作。


use chrono::{Duration, Local, TimeZone};

mod apps_query;
mod day_query;
mod events_standup;
mod frames;
mod frames_search;
mod manual_sessions;
mod memory_stats;
mod models;
mod period_query;
mod rules_projects;
mod sessions;
#[cfg(test)]
mod tests_advanced;
#[cfg(test)]
mod tests_core;

pub use apps_query::*;
pub use day_query::*;
pub use events_standup::*;
pub use frames::*;
pub use frames_search::*;
pub use manual_sessions::*;
pub use memory_stats::*;
pub use models::*;
pub use period_query::*;
pub use rules_projects::*;
pub use sessions::*;

use day_query::{
    add_to_totals, calc_focus_pct, distribute_session_to_hours, dominant_stage_from_map,
    load_companions_in_range, stage_totals_in_range,
};
use frames::row_to_frame;
use frames_search::list_frames_in_range_inner;
use sessions::{carve_away_sessions_in_range, row_to_app, SavepointGuard};

pub const BRIEF_GLANCE_MS: i64 = 45_000;
pub(super) const MERGE_GAP_MS: i64 = 2_500;
pub(super) const COMPANION_MERGE_GAP_MS: i64 = 16_000;

/// 将任意 `[start_ms, end_ms]` 按本地午夜 `00:00:00.000` 切分为若干不跨日的片段（无 26h 上限，供周/月跨日并集聚合读取使用，B7）。
pub(crate) fn split_across_local_midnights_unbounded(start_ms: i64, end_ms: i64) -> Vec<(i64, i64)> {
    if end_ms <= start_ms {
        return Vec::new();
    }
    let mut slices = Vec::new();
    let mut cur = start_ms;

    // 上限 400 天防异常输入死循环，完整覆盖周/月乃至全年聚合窗口
    for _ in 0..400 {
        if cur >= end_ms {
            break;
        }
        let Some(local_dt) = Local.timestamp_millis_opt(cur).earliest() else {
            slices.push((cur, end_ms));
            break;
        };
        let next_date = local_dt.date_naive() + Duration::days(1);
        let next_midnight = next_date
            .and_hms_opt(0, 0, 0)
            .and_then(|n| {
                Local
                    .from_local_datetime(&n)
                    .earliest()
                    .or_else(|| Local.from_local_datetime(&n).latest())
            })
            .map(|dt| dt.timestamp_millis())
            .unwrap_or(end_ms);

        let seg_end = end_ms.min(next_midnight);
        if seg_end > cur {
            slices.push((cur, seg_end));
        }
        if seg_end >= end_ms || next_midnight <= cur {
            break;
        }
        cur = next_midnight;
    }

    slices
}

/// 将任意 `[start_ms, end_ms]` 按本地午夜 `00:00:00.000` 切分为若干不跨日的片段。
/// 拒绝 `end_ms <= start_ms` 或超长脏数据（单次写入上限 26 小时，完整容纳 25 小时夏令时回拨日，P2-10）。
pub fn split_across_local_midnights(start_ms: i64, end_ms: i64) -> Vec<(i64, i64)> {
    if end_ms <= start_ms {
        return Vec::new();
    }
    let capped_end = end_ms.min(start_ms.saturating_add(MAX_SINGLE_WRITE_SPAN_MS));
    split_across_local_midnights_unbounded(start_ms, capped_end)
}

pub fn normalize_stage(stage: &str) -> &'static str {
    match stage.trim().to_ascii_lowercase().as_str() {
        "flow" => "flow",
        "create" => "create",
        "distract" => "distract",
        "away" => "away",
        _ => "browse",
    }
}
