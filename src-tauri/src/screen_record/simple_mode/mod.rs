//! 屏幕时间「简洁模式（Screencap 风格）」共享后端聚合与主题纠偏服务。
//!
//! 设计原则：
//! - 100% 复用现有 `sr_sessions`、`sr_frames`、`sr_frames_fts`、`sr_apps`、`sr_projects` SQLite 数据，
//!   零额外后台常驻线程、零重复存图、零 schema 破坏；
//! - 用户的主题重命名 / 合并 / 分类 / 时刻改派保存在 `kv` 表的 `sr_simple_threads_v1` 中，
//!   而拆分时段、删除时刻直接作用于共享的 `sr_sessions` / `sr_frames`，与完整模式实时一致。

const KV_KEY: &str = "sr_simple_threads_v1";
const HEADLINE_KV_KEY: &str = "sr_simple_headlines_v1";

mod day_queries;
mod detail_search;
mod episodes;
mod models;
mod mutations;
mod prefs_titles;
mod resume_ai;
mod threads_frames;

#[cfg(test)]
mod tests;

pub use day_queries::{query_day, query_threads_week};
pub use detail_search::{query_canvas, query_moment_detail, query_thread_detail, search};
pub use models::{
    compute_window_crop, merge_frame_ocr_blocks, parse_frame_meta, serialize_frame_meta,
    FrameMetaJson, FrameOcrBox, SimpleAwayGap, SimpleCanvasCluster, SimpleCanvasDayStub,
    SimpleCanvasPayload, SimpleCanvasPlace, SimpleDayPayload, SimpleDayThread, SimpleFrameRef,
    SimpleMoment, SimpleMomentDetailPayload, SimplePlaceBreakdown, SimpleResumeOutcome,
    SimpleResumePayload, SimpleResumePlace, SimpleResumeRow, SimpleSearchHit,
    SimpleSearchPayload, SimpleStripSegment, SimpleThreadDetailDay, SimpleThreadDetailPayload,
    SimpleThreadOption, SimpleThreadTile, SimpleThreadsPayload,
};
pub use mutations::{
    cleanup_deleted_sessions, merge_thread, move_moment, not_this_thread, open_place,
    rename_thread, set_thread_category, split_moment,
};
pub use resume_ai::{
    execute_resume_targets, polish_day_headline, query_resume_palette, resolve_resume_targets,
};

use day_queries::*;
use episodes::*;
use models::*;
use prefs_titles::*;
use threads_frames::*;
