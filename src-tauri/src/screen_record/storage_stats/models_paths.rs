use std::collections::HashSet;
use std::path::{Path, PathBuf};

use rusqlite::Connection;
use serde::{Deserialize, Serialize};

use crate::error::AppResult;
use crate::paths::AppPaths;
use crate::settings::{ScreenRecordMaintenanceRun, ScreenRecordSettings};


/// 枚举存量绝对路径截图所在的根目录（供启动时向 Tauri `asset:` 协议授权，确保不迁移旧图跨重启后仍可预览，P2-02）。
pub fn list_historical_frame_dirs(conn: &mut Connection) -> AppResult<Vec<PathBuf>> {
    // 直接在 SQLite 过滤掉 99.9%+ 的默认相对路径 `screen_record/...`，避免启动期为数十万帧分配 String
    let mut stmt = conn.prepare(
        "SELECT DISTINCT rel_path FROM sr_frames WHERE rel_path NOT LIKE 'screen_record/%'",
    )?;
    let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
    let mut dirs: HashSet<PathBuf> = HashSet::new();
    for r in rows {
        let rel = r?;
        let p = Path::new(&rel);
        if p.is_absolute() {
            if let Some(day_dir) = p.parent() {
                // 形如 `<custom_dir>/YYYY-MM-DD/<uuid>.webp`，授权 `<custom_dir>` 或其直接父目录
                if let Some(root_dir) = day_dir.parent() {
                    dirs.insert(root_dir.to_path_buf());
                } else {
                    dirs.insert(day_dir.to_path_buf());
                }
            }
        }
    }
    Ok(dirs.into_iter().collect())
}

// ── 路径解析（同时兼容默认相对路径 `screen_record/YYYY-MM-DD/x.jpg` 与自定义绝对路径） ──

pub fn default_frames_dir(paths: &AppPaths) -> PathBuf {
    paths.root().join("screen_record")
}

pub fn active_frames_dir(paths: &AppPaths, cfg: &ScreenRecordSettings) -> PathBuf {
    let custom = cfg.capture_dir.trim();
    if custom.is_empty() {
        default_frames_dir(paths)
    } else {
        PathBuf::from(custom)
    }
}

/// 生成新抓帧的 `(入库路径 rel_path, 磁盘绝对路径)`。
/// 默认目录时保持相对路径，便携与搬迁零耦合；自定义目录时写绝对正斜杠路径，确保换回默认后旧图仍可读。
pub fn make_new_frame_path(
    paths: &AppPaths,
    cfg: &ScreenRecordSettings,
    day_dir: &str,
    file_name: &str,
) -> (String, PathBuf) {
    let custom = cfg.capture_dir.trim();
    if custom.is_empty() {
        let rel = format!("screen_record/{day_dir}/{file_name}");
        let abs = paths.abs(&rel);
        (rel, abs)
    } else {
        let abs = PathBuf::from(custom).join(day_dir).join(file_name);
        let stored = abs.to_string_lossy().replace('\\', "/");
        (stored, abs)
    }
}

/// 把数据库中 `sr_frames.rel_path` 解析为真实存在的绝对路径。
pub fn resolve_frame_abs_path(
    paths: &AppPaths,
    cfg: &ScreenRecordSettings,
    stored_path: &str,
) -> PathBuf {
    let p = Path::new(stored_path);
    if p.is_absolute() {
        return p.to_path_buf();
    }
    let under_root = paths.abs(stored_path);
    if under_root.exists() {
        return under_root;
    }
    let custom = cfg.capture_dir.trim();
    if !custom.is_empty() {
        let trimmed = stored_path
            .strip_prefix("screen_record/")
            .or_else(|| stored_path.strip_prefix("screen_record\\"))
            .unwrap_or(stored_path);
        // 专项安全加固：过滤掉 `..` / 根路径前缀，防止相对路径逃逸自定义截图目录（Stage 6 专项复核 1）
        let clean: PathBuf = Path::new(trimmed)
            .components()
            .filter(|c| matches!(c, std::path::Component::Normal(_)))
            .collect();
        if !clean.as_os_str().is_empty() {
            let candidate = PathBuf::from(custom).join(clean);
            if candidate.exists() {
                return candidate;
            }
        }
    }
    under_root
}

// ── 序列化数据结构（严格对齐 ScreenMemo 存储页模型） ──

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageFramesSummary {
    pub count: i64,
    pub bytes: i64,
    pub raw_count: i64,
    pub raw_bytes: i64,
    pub compressed_count: i64,
    pub compressed_bytes: i64,
    pub starred_count: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageDayStat {
    pub day: String,
    pub count: i64,
    pub bytes: i64,
    pub raw_count: i64,
    pub raw_bytes: i64,
    pub compressed_count: i64,
    pub compressed_bytes: i64,
    pub starred_count: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageAppDayStat {
    pub day: String,
    pub app_id: i64,
    pub app_name: String,
    pub app_icon: Option<String>,
    pub app_color: Option<String>,
    pub count: i64,
    pub bytes: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageAppLedgerRow {
    pub app_id: i64,
    pub display_name: String,
    pub icon_rel_path: Option<String>,
    pub dominant_color: Option<String>,
    pub default_stage: String,
    pub count: i64,
    pub bytes: i64,
    pub last_ts_ms: i64,
    pub spark30d: Vec<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageHourCell {
    /// 0 = 周一 … 6 = 周日
    pub weekday: u32,
    pub hour: u32,
    pub count: i64,
    pub bytes: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageFootprint {
    pub raw_bytes: u64,
    pub compressed_bytes: u64,
    pub database_bytes: u64,
    pub database_wal_bytes: u64,
    pub icons_cache_bytes: u64,
    #[serde(default)]
    pub thumbs_cache_bytes: u64,
    pub exports_bytes: u64,
    pub temp_bytes: u64,
    pub other_bytes: u64,
    pub total_bytes: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageDiskInfo {
    pub total_bytes: u64,
    pub free_bytes: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaintenancePolicyInput {
    pub compress_after_days: u32,
    pub compress_target_kb: u32,
    pub expire_after_days: u32,
    pub keep_starred: bool,
    pub auto_maintenance: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaintenanceSettingsView {
    pub compress_after_days: u32,
    pub compress_target_kb: u32,
    pub expire_after_days: u32,
    pub keep_starred: bool,
    pub auto_maintenance: bool,
    pub last_run: Option<ScreenRecordMaintenanceRun>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaintenancePreview {
    pub compress_count: i64,
    pub compress_bytes: i64,
    pub expire_count: i64,
    pub expire_bytes: i64,
    pub expire_starred_kept: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageOverview {
    pub generated_at: i64,
    pub frames: StorageFramesSummary,
    pub days: Vec<StorageDayStat>,
    pub app_days: Vec<StorageAppDayStat>,
    pub apps: Vec<StorageAppLedgerRow>,
    pub hours: Vec<StorageHourCell>,
    pub footprint: StorageFootprint,
    pub disk: Option<StorageDiskInfo>,
    pub device_name: String,
    pub platform_label: String,
    pub data_dir: String,
    pub frames_dir: String,
    pub default_frames_dir: String,
    pub is_custom_frames_dir: bool,
    pub maintenance: MaintenanceSettingsView,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetCaptureDirResult {
    pub frames_dir: String,
    pub is_custom: bool,
    pub migrated_count: usize,
    pub failed_count: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClearCacheResult {
    pub bytes_freed: u64,
    pub failed: usize,
}
