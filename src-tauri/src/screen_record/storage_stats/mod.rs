//! 「屏幕时间 · 存储与自定义图片位置」后端引擎（算法与信息架构适配自 ScreenMemoDesktop，AGPL-3.0）。
//!
//! 核心职责：
//! 1. 自定义屏幕回溯图片保存位置（`capture_dir`）的解析、可写校验、Tauri `asset:` 协议动态授权与可选旧图无损迁移；
//! 2. 全历史按日存储刻度统计、近 90 天按日×应用占用、按应用占用账本（含 30 日帧数微柱）与 7×24 打卡矩阵；
//! 3. 磁盘实际目录逐项扫描（每一个字节：原图 / 已压缩 / 数据库 / WAL / 缓存 / 导出 / 其他）与整盘容量查询；
//! 4. 历史帧二次压缩（保留 OCR 与 FTS5 全文索引）与过期清理的精准预览、执行与每日自动维护。

mod dir_ops;
mod maintenance;
mod models_paths;
mod overview;
mod recompress;
mod unlink_runtime;
#[cfg(test)]
mod tests;

pub use dir_ops::{
    clear_storage_cache, open_frames_dir, reveal_frame_in_folder, set_capture_dir,
    toggle_frame_star, update_frame_note,
};
pub use maintenance::{
    maybe_run_auto_maintenance, preview_maintenance, run_maintenance, update_maintenance_settings,
};
pub use models_paths::{
    active_frames_dir, default_frames_dir, list_historical_frame_dirs, make_new_frame_path,
    resolve_frame_abs_path, ClearCacheResult, MaintenancePolicyInput, MaintenancePreview,
    MaintenanceSettingsView, SetCaptureDirResult, StorageAppDayStat, StorageAppLedgerRow,
    StorageDayStat, StorageDiskInfo, StorageFootprint, StorageFramesSummary, StorageHourCell,
    StorageOverview,
};
pub use overview::query_storage_overview;
pub use recompress::{
    cancel_legacy_recompress, legacy_recompress_status, preview_legacy_recompress,
    start_legacy_recompress, LegacyRecompressPreview, LegacyRecompressStatus,
};
pub use unlink_runtime::{
    join_maintenance_worker, signal_stop, start_auto_maintenance_worker,
};
#[cfg(test)]
pub(crate) use maintenance::{
    select_maintenance_candidates_batched, select_maintenance_candidates_batched_cancellable,
    MAINT_SCAN_BATCH_SQL,
};
pub(crate) use unlink_runtime::{
    acquire_maint_lock_cancellable, enqueue_pending_unlink_tx, flush_pending_unlinks_cancellable,
    lock_maintenance, lock_maintenance_cancellable, path_volume_online, try_unlink_and_clear_key,
};
#[cfg(test)]
pub(crate) use unlink_runtime::flush_pending_unlinks;

use maintenance::*;
use overview::*;
use recompress::*;
use unlink_runtime::*;
