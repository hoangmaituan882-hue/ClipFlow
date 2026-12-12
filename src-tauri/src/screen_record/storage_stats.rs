//! 「屏幕时间 · 存储与自定义图片位置」后端引擎（算法与信息架构适配自 ScreenMemoDesktop，AGPL-3.0）。
//!
//! 核心职责：
//! 1. 自定义屏幕回溯图片保存位置（`capture_dir`）的解析、可写校验、Tauri `asset:` 协议动态授权与可选旧图无损迁移；
//! 2. 全历史按日存储刻度统计、近 90 天按日×应用占用、按应用占用账本（含 30 日帧数微柱）与 7×24 打卡矩阵；
//! 3. 磁盘实际目录逐项扫描（每一个字节：原图 / 已压缩 / 数据库 / WAL / 缓存 / 导出 / 其他）与整盘容量查询；
//! 4. 历史帧二次压缩（保留 OCR 与 FTS5 全文索引）与过期清理的精准预览、执行与每日自动维护。

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};

use chrono::{Datelike, Duration as ChronoDuration, Local, TimeZone, Timelike};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_opener::OpenerExt;

use crate::error::{AppError, AppResult};
use crate::events;
use crate::paths::AppPaths;
use crate::platform;
use crate::screen_record::dedupe;
use crate::settings::{ScreenRecordMaintenanceRun, ScreenRecordSettings};
use crate::state::state;
use crate::storage::now_ms;
use crate::storage::screen_record::{self as repo, today_day_key};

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
        let candidate = PathBuf::from(custom).join(trimmed);
        if candidate.exists() {
            return candidate;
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

// ── 查询与聚合 ──

pub fn query_storage_overview(app: &AppHandle) -> AppResult<StorageOverview> {
    let st = state(app);
    let cfg = st.settings().screen_record;
    let frames_dir = active_frames_dir(&st.paths, &cfg);
    let default_dir = default_frames_dir(&st.paths);
    let is_custom = !cfg.capture_dir.trim().is_empty();

    let (frames, days, app_days, apps, hours) = st
        .db
        .with(|c| query_db_storage_stats(c, &today_day_key()))?;

    let footprint = scan_footprint(&st.paths, frames.raw_bytes.max(0) as u64, frames.compressed_bytes.max(0) as u64);
    let disk = platform::disk_space_bytes(&frames_dir).map(|(total_bytes, free_bytes)| StorageDiskInfo {
        total_bytes,
        free_bytes,
    });

    let device_name = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "本机".into());
    let platform_label = if cfg!(target_os = "macos") {
        "macOS".to_string()
    } else if cfg!(windows) {
        "Windows".to_string()
    } else {
        "Desktop".to_string()
    };

    Ok(StorageOverview {
        generated_at: now_ms(),
        frames,
        days,
        app_days,
        apps,
        hours,
        footprint,
        disk,
        device_name,
        platform_label,
        data_dir: st.paths.root().display().to_string(),
        frames_dir: frames_dir.display().to_string(),
        default_frames_dir: default_dir.display().to_string(),
        is_custom_frames_dir: is_custom,
        maintenance: MaintenanceSettingsView {
            compress_after_days: cfg.compress_after_days,
            compress_target_kb: cfg.compress_target_kb.clamp(40, 1000),
            expire_after_days: cfg.expire_after_days,
            keep_starred: cfg.keep_starred,
            auto_maintenance: cfg.auto_maintenance,
            last_run: cfg.last_maintenance,
        },
    })
}

fn query_db_storage_stats(
    conn: &Connection,
    today_key: &str,
) -> AppResult<(
    StorageFramesSummary,
    Vec<StorageDayStat>,
    Vec<StorageAppDayStat>,
    Vec<StorageAppLedgerRow>,
    Vec<StorageHourCell>,
)> {
    let today_date = repo::parse_day_key(today_key)?;
    let cutoff_90d = (today_date - ChronoDuration::days(89))
        .format("%Y-%m-%d")
        .to_string();
    let spark_days: Vec<String> = (0..30)
        .map(|i| {
            (today_date - ChronoDuration::days(29 - i))
                .format("%Y-%m-%d")
                .to_string()
        })
        .collect();
    let spark_idx: HashMap<&str, usize> = spark_days
        .iter()
        .enumerate()
        .map(|(i, k)| (k.as_str(), i))
        .collect();

    let mut summary = StorageFramesSummary {
        count: 0,
        bytes: 0,
        raw_count: 0,
        raw_bytes: 0,
        compressed_count: 0,
        compressed_bytes: 0,
        starred_count: 0,
    };

    let mut days_map: BTreeMap<String, StorageDayStat> = BTreeMap::new();
    let mut app_days_map: HashMap<(String, i64), StorageAppDayStat> = HashMap::new();
    let mut apps_map: HashMap<i64, StorageAppLedgerRow> = HashMap::new();
    let mut hours_map: HashMap<(u32, u32), (i64, i64)> = HashMap::new();

    let mut stmt = conn.prepare(
        "SELECT f.ts_ms, f.app_id, f.bytes, f.compressed, f.starred,
                a.display_name, a.icon_rel_path, a.dominant_color, a.default_stage
         FROM sr_frames f
         JOIN sr_apps a ON a.id = f.app_id
         ORDER BY f.ts_ms ASC",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, i64>(1)?,
            r.get::<_, i64>(2)?,
            r.get::<_, i64>(3)? != 0,
            r.get::<_, i64>(4)? != 0,
            r.get::<_, String>(5)?,
            r.get::<_, Option<String>>(6)?,
            r.get::<_, Option<String>>(7)?,
            r.get::<_, String>(8)?,
        ))
    })?;

    for row in rows {
        let (ts_ms, app_id, bytes, compressed, starred, app_name, app_icon, app_color, default_stage) =
            row?;
        let bytes = bytes.max(0);
        let dt = Local
            .timestamp_millis_opt(ts_ms)
            .single()
            .unwrap_or_else(Local::now);
        let dk = dt.format("%Y-%m-%d").to_string();
        let wd = dt.weekday().num_days_from_monday(); // 0..6 (Mon..Sun)
        let hr = dt.hour();

        summary.count += 1;
        summary.bytes += bytes;
        if compressed {
            summary.compressed_count += 1;
            summary.compressed_bytes += bytes;
        } else {
            summary.raw_count += 1;
            summary.raw_bytes += bytes;
        }
        if starred {
            summary.starred_count += 1;
        }

        let d = days_map.entry(dk.clone()).or_insert_with(|| StorageDayStat {
            day: dk.clone(),
            count: 0,
            bytes: 0,
            raw_count: 0,
            raw_bytes: 0,
            compressed_count: 0,
            compressed_bytes: 0,
            starred_count: 0,
        });
        d.count += 1;
        d.bytes += bytes;
        if compressed {
            d.compressed_count += 1;
            d.compressed_bytes += bytes;
        } else {
            d.raw_count += 1;
            d.raw_bytes += bytes;
        }
        if starred {
            d.starred_count += 1;
        }

        if dk >= cutoff_90d {
            let ad = app_days_map
                .entry((dk.clone(), app_id))
                .or_insert_with(|| StorageAppDayStat {
                    day: dk.clone(),
                    app_id,
                    app_name: app_name.clone(),
                    app_icon: app_icon.clone(),
                    app_color: app_color.clone(),
                    count: 0,
                    bytes: 0,
                });
            ad.count += 1;
            ad.bytes += bytes;
        }

        let app_row = apps_map.entry(app_id).or_insert_with(|| StorageAppLedgerRow {
            app_id,
            display_name: app_name,
            icon_rel_path: app_icon,
            dominant_color: app_color,
            default_stage,
            count: 0,
            bytes: 0,
            last_ts_ms: 0,
            spark30d: vec![0; 30],
        });
        app_row.count += 1;
        app_row.bytes += bytes;
        if ts_ms > app_row.last_ts_ms {
            app_row.last_ts_ms = ts_ms;
        }
        if let Some(&idx) = spark_idx.get(dk.as_str()) {
            app_row.spark30d[idx] += 1;
        }

        let hslot = hours_map.entry((wd, hr)).or_insert((0, 0));
        hslot.0 += 1;
        hslot.1 += bytes;
    }

    let days: Vec<StorageDayStat> = days_map.into_values().collect();
    let mut app_days: Vec<StorageAppDayStat> = app_days_map.into_values().collect();
    app_days.sort_by(|a, b| a.day.cmp(&b.day).then_with(|| b.bytes.cmp(&a.bytes)));

    let mut apps: Vec<StorageAppLedgerRow> = apps_map.into_values().collect();
    apps.sort_by(|a, b| b.bytes.cmp(&a.bytes).then_with(|| b.count.cmp(&a.count)));

    let hours: Vec<StorageHourCell> = hours_map
        .into_iter()
        .map(|((weekday, hour), (count, bytes))| StorageHourCell {
            weekday,
            hour,
            count,
            bytes,
        })
        .collect();

    Ok((summary, days, app_days, apps, hours))
}

fn dir_size(path: &Path) -> u64 {
    if !path.exists() {
        return 0;
    }
    let mut total = 0u64;
    let Ok(entries) = std::fs::read_dir(path) else {
        return 0;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if let Ok(meta) = entry.metadata() {
            if meta.is_dir() {
                total = total.saturating_add(dir_size(&p));
            } else {
                total = total.saturating_add(meta.len());
            }
        }
    }
    total
}

fn file_size(path: &Path) -> u64 {
    std::fs::metadata(path).map(|m| m.len()).unwrap_or(0)
}

fn scan_footprint(paths: &AppPaths, raw_bytes: u64, compressed_bytes: u64) -> StorageFootprint {
    let db_file = paths.db_file();
    let database_bytes = file_size(&db_file);
    let database_wal_bytes = file_size(&PathBuf::from(format!("{}-wal", db_file.display())))
        .saturating_add(file_size(&PathBuf::from(format!("{}-shm", db_file.display()))));
    let icons_cache_bytes = dir_size(&paths.app_icons());
    let exports_bytes = dir_size(&paths.root().join("screen_record").join("exports"));
    let temp_bytes = dir_size(&paths.temp());
    let logs_bytes = dir_size(&paths.logs());
    let settings_bytes = file_size(&paths.settings_file());
    let memory_bytes = file_size(&paths.root().join("screen_record").join("Memory.md"));
    let other_bytes = logs_bytes
        .saturating_add(settings_bytes)
        .saturating_add(memory_bytes);

    let total_bytes = raw_bytes
        .saturating_add(compressed_bytes)
        .saturating_add(database_bytes)
        .saturating_add(database_wal_bytes)
        .saturating_add(icons_cache_bytes)
        .saturating_add(exports_bytes)
        .saturating_add(temp_bytes)
        .saturating_add(other_bytes);

    StorageFootprint {
        raw_bytes,
        compressed_bytes,
        database_bytes,
        database_wal_bytes,
        icons_cache_bytes,
        exports_bytes,
        temp_bytes,
        other_bytes,
        total_bytes,
    }
}

// ── 维护策略持久化、预览与执行 ──

pub fn update_maintenance_settings(
    app: &AppHandle,
    policy: MaintenancePolicyInput,
) -> AppResult<MaintenanceSettingsView> {
    let st = state(app);
    let mut next = st.settings();
    next.screen_record.compress_after_days = policy.compress_after_days.min(3650);
    next.screen_record.compress_target_kb = policy.compress_target_kb.clamp(40, 1000);
    next.screen_record.expire_after_days = policy.expire_after_days.min(3650);
    next.screen_record.keep_starred = policy.keep_starred;
    next.screen_record.auto_maintenance = policy.auto_maintenance;
    let saved = st.update_settings(app, next)?;
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, ());
    Ok(MaintenanceSettingsView {
        compress_after_days: saved.screen_record.compress_after_days,
        compress_target_kb: saved.screen_record.compress_target_kb,
        expire_after_days: saved.screen_record.expire_after_days,
        keep_starred: saved.screen_record.keep_starred,
        auto_maintenance: saved.screen_record.auto_maintenance,
        last_run: saved.screen_record.last_maintenance,
    })
}

pub fn preview_maintenance(
    app: &AppHandle,
    policy: MaintenancePolicyInput,
) -> AppResult<MaintenancePreview> {
    let now = now_ms();
    state(app)
        .db
        .with(|c| preview_maintenance_from_db(c, &policy, now))
}

fn preview_maintenance_from_db(
    conn: &Connection,
    policy: &MaintenancePolicyInput,
    now: i64,
) -> AppResult<MaintenancePreview> {
    let expire_cutoff = if policy.expire_after_days > 0 {
        Some(now - i64::from(policy.expire_after_days) * 86_400_000)
    } else {
        None
    };
    let compress_cutoff = if policy.compress_after_days > 0 {
        Some(now - i64::from(policy.compress_after_days) * 86_400_000)
    } else {
        None
    };

    let mut expire_count = 0i64;
    let mut expire_bytes = 0i64;
    let mut expire_starred_kept = 0i64;
    let mut compress_count = 0i64;
    let mut compress_bytes = 0i64;

    let mut stmt = conn.prepare("SELECT ts_ms, bytes, compressed, starred FROM sr_frames")?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, i64>(1)?.max(0),
            r.get::<_, i64>(2)? != 0,
            r.get::<_, i64>(3)? != 0,
        ))
    })?;

    for r in rows {
        let (ts_ms, bytes, compressed, starred) = r?;
        if let Some(ec) = expire_cutoff {
            if ts_ms < ec {
                if policy.keep_starred && starred {
                    expire_starred_kept += 1;
                } else {
                    expire_count += 1;
                    expire_bytes += bytes;
                }
                continue;
            }
        }
        if let Some(cc) = compress_cutoff {
            if ts_ms < cc && !compressed && !(policy.keep_starred && starred) {
                compress_count += 1;
                compress_bytes += bytes;
            }
        }
    }

    Ok(MaintenancePreview {
        compress_count,
        compress_bytes,
        expire_count,
        expire_bytes,
        expire_starred_kept,
    })
}

pub fn run_maintenance(
    app: &AppHandle,
    policy: MaintenancePolicyInput,
) -> AppResult<ScreenRecordMaintenanceRun> {
    let st = state(app);
    let cfg_now = st.settings().screen_record;
    let target_kb = policy.compress_target_kb.clamp(40, 1000);
    let now = now_ms();

    let expire_cutoff = if policy.expire_after_days > 0 {
        Some(now - i64::from(policy.expire_after_days) * 86_400_000)
    } else {
        None
    };
    let compress_cutoff = if policy.compress_after_days > 0 {
        Some(now - i64::from(policy.compress_after_days) * 86_400_000)
    } else {
        None
    };

    let mut to_expire: Vec<(i64, String, i64)> = Vec::new();
    let mut to_compress: Vec<(i64, String, i64)> = Vec::new();

    st.db.with(|c| {
        let mut stmt =
            c.prepare("SELECT id, rel_path, ts_ms, bytes, compressed, starred FROM sr_frames")?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, i64>(3)?.max(0),
                r.get::<_, i64>(4)? != 0,
                r.get::<_, i64>(5)? != 0,
            ))
        })?;
        for r in rows {
            let (id, rel, ts_ms, bytes, compressed, starred) = r?;
            if let Some(ec) = expire_cutoff {
                if ts_ms < ec {
                    if !(policy.keep_starred && starred) {
                        to_expire.push((id, rel, bytes));
                    }
                    continue;
                }
            }
            if let Some(cc) = compress_cutoff {
                if ts_ms < cc && !compressed && !(policy.keep_starred && starred) {
                    to_compress.push((id, rel, bytes));
                }
            }
        }
        Ok(())
    })?;

    let mut deleted_count = 0usize;
    let mut compressed_count = 0usize;
    let mut bytes_freed = 0u64;
    let mut failed_count = 0usize;

    // 1. 删除过期帧（保留收藏，同步清 FTS5 与磁盘文件）
    for (id, rel, old_bytes) in to_expire {
        let abs = resolve_frame_abs_path(&st.paths, &cfg_now, &rel);
        let del_ok = st.db.with(|c| {
            let _ = c.execute("DELETE FROM sr_frames_fts WHERE rowid = ?1", [id]);
            let changed = c.execute("DELETE FROM sr_frames WHERE id = ?1", [id])?;
            Ok(changed > 0)
        });
        match del_ok {
            Ok(true) => {
                let _ = std::fs::remove_file(&abs);
                deleted_count += 1;
                bytes_freed = bytes_freed.saturating_add(old_bytes.max(0) as u64);
            }
            _ => failed_count += 1,
        }
    }

    // 2. 压缩历史原图（绝不丢 OCR 文字与 FTS5 索引；只有压缩后确实变小才覆盖写盘）
    for (id, rel, old_bytes) in to_compress {
        let abs = resolve_frame_abs_path(&st.paths, &cfg_now, &rel);
        let Ok(dyn_img) = image::open(&abs) else {
            failed_count += 1;
            continue;
        };
        let rgba = dyn_img.to_rgba8();
        let Ok(encoded) = dedupe::encode_jpeg_target_kb(&rgba, target_kb) else {
            failed_count += 1;
            continue;
        };
        let new_bytes = encoded.len() as i64;
        if new_bytes < old_bytes {
            let tmp = abs.with_extension("jpg.tmp");
            if std::fs::write(&tmp, &encoded).is_err() || std::fs::rename(&tmp, &abs).is_err() {
                let _ = std::fs::remove_file(&tmp);
                failed_count += 1;
                continue;
            }
            let _ = st.db.with(|c| {
                c.execute(
                    "UPDATE sr_frames SET bytes = ?1, compressed = 1 WHERE id = ?2",
                    params![new_bytes, id],
                )?;
                Ok(())
            });
            compressed_count += 1;
            bytes_freed = bytes_freed.saturating_add((old_bytes - new_bytes).max(0) as u64);
        } else {
            // 原图已小于目标体积：仅标记为已压缩，避免重复扫描
            let _ = st.db.with(|c| {
                c.execute("UPDATE sr_frames SET compressed = 1 WHERE id = ?1", [id])?;
                Ok(())
            });
            compressed_count += 1;
        }
    }

    let summary = ScreenRecordMaintenanceRun {
        finished_at_ms: now_ms(),
        compressed_count,
        deleted_count,
        bytes_freed,
        failed_count,
        compress_target_kb: target_kb,
    };

    let mut next = st.settings();
    next.screen_record.compress_after_days = policy.compress_after_days.min(3650);
    next.screen_record.compress_target_kb = target_kb;
    next.screen_record.expire_after_days = policy.expire_after_days.min(3650);
    next.screen_record.keep_starred = policy.keep_starred;
    next.screen_record.auto_maintenance = policy.auto_maintenance;
    next.screen_record.last_maintenance = Some(summary.clone());
    let _ = st.update_settings(app, next);
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, ());

    Ok(summary)
}

/// 后台每日自动维护检查：开启 `auto_maintenance` 且距上次维护 >= 20 小时时静默执行一次。
pub fn maybe_run_auto_maintenance(app: &AppHandle) {
    let cfg = state(app).settings().screen_record;
    if !cfg.auto_maintenance || (cfg.compress_after_days == 0 && cfg.expire_after_days == 0) {
        return;
    }
    let last_at = cfg
        .last_maintenance
        .as_ref()
        .map(|r| r.finished_at_ms)
        .unwrap_or(0);
    if now_ms() - last_at < 20 * 3_600_000 {
        return;
    }
    let policy = MaintenancePolicyInput {
        compress_after_days: cfg.compress_after_days,
        compress_target_kb: cfg.compress_target_kb,
        expire_after_days: cfg.expire_after_days,
        keep_starred: cfg.keep_starred,
        auto_maintenance: cfg.auto_maintenance,
    };
    let _ = run_maintenance(app, policy);
}

// ── 自定义图片保存位置 + 可选旧图迁移 ──

pub fn set_capture_dir(
    app: &AppHandle,
    dir: Option<String>,
    migrate_existing: bool,
) -> AppResult<SetCaptureDirResult> {
    let st = state(app);
    let old_cfg = st.settings().screen_record;
    let default_dir = default_frames_dir(&st.paths);

    let cleaned = dir
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let (target_dir, is_custom, next_setting) = match cleaned {
        None => (default_dir.clone(), false, String::new()),
        Some(raw) => {
            let candidate = PathBuf::from(&raw);
            if !candidate.is_absolute() {
                return Err(AppError::msg("请选择有效的绝对路径文件夹"));
            }
            if candidate == default_dir {
                (default_dir.clone(), false, String::new())
            } else {
                (candidate, true, raw)
            }
        }
    };

    // 校验目录可创建且可写
    std::fs::create_dir_all(&target_dir)
        .map_err(|e| AppError::msg(format!("无法创建目录 {}：{e}", target_dir.display())))?;
    let probe = target_dir.join(".clipflow-write-probe");
    std::fs::write(&probe, b"ok")
        .map_err(|e| AppError::msg(format!("该目录不可写入 {}：{e}", target_dir.display())))?;
    let _ = std::fs::remove_file(&probe);

    // 立即向 Tauri asset: 协议动态放行新目录（无需重启即可直接渲染 <img>）
    let _ = app
        .asset_protocol_scope()
        .allow_directory(&target_dir, true);

    let mut migrated_count = 0usize;
    let mut failed_count = 0usize;

    if migrate_existing {
        let frames: Vec<(i64, String, i64)> = st.db.with(|c| {
            let mut stmt = c.prepare("SELECT id, rel_path, ts_ms FROM sr_frames")?;
            let rows = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                ))
            })?;
            let mut out = Vec::new();
            for r in rows {
                out.push(r?);
            }
            Ok(out)
        })?;

        let mut next_cfg_preview = old_cfg.clone();
        next_cfg_preview.capture_dir = next_setting.clone();

        for (id, old_rel, ts_ms) in frames {
            let src_abs = resolve_frame_abs_path(&st.paths, &old_cfg, &old_rel);
            if !src_abs.exists() {
                continue;
            }
            let dt = Local
                .timestamp_millis_opt(ts_ms)
                .single()
                .unwrap_or_else(Local::now);
            let day_dir = dt.format("%Y-%m-%d").to_string();
            let file_name = src_abs
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_else(|| format!("{id}.jpg"));
            let (new_stored, dst_abs) =
                make_new_frame_path(&st.paths, &next_cfg_preview, &day_dir, &file_name);

            if src_abs == dst_abs {
                continue;
            }
            if let Some(parent) = dst_abs.parent() {
                if std::fs::create_dir_all(parent).is_err() {
                    failed_count += 1;
                    continue;
                }
            }
            // 先同盘 rename，跨盘回退 copy + 更新 DB + 删源文件
            let moved = if std::fs::rename(&src_abs, &dst_abs).is_ok() {
                true
            } else if std::fs::copy(&src_abs, &dst_abs).is_ok() {
                let _ = std::fs::remove_file(&src_abs);
                true
            } else {
                false
            };
            if !moved {
                failed_count += 1;
                continue;
            }
            let db_ok = st.db.with(|c| {
                c.execute(
                    "UPDATE sr_frames SET rel_path = ?1 WHERE id = ?2",
                    params![new_stored, id],
                )?;
                Ok(())
            });
            if db_ok.is_ok() {
                migrated_count += 1;
            } else {
                failed_count += 1;
            }
        }
    }

    let mut next = st.settings();
    next.screen_record.capture_dir = next_setting;
    st.update_settings(app, next)?;
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, ());

    Ok(SetCaptureDirResult {
        frames_dir: target_dir.display().to_string(),
        is_custom,
        migrated_count,
        failed_count,
    })
}

pub fn open_frames_dir(app: &AppHandle) -> AppResult<()> {
    let st = state(app);
    let cfg = st.settings().screen_record;
    let dir = active_frames_dir(&st.paths, &cfg);
    std::fs::create_dir_all(&dir)?;
    app.opener()
        .open_path(dir.to_string_lossy(), None::<&str>)
        .map_err(|e| AppError::msg(e.to_string()))
}

pub fn clear_storage_cache(app: &AppHandle, kind: &str) -> AppResult<ClearCacheResult> {
    let st = state(app);
    let target = match kind {
        "temp" => st.paths.temp(),
        "exports" => st.paths.root().join("screen_record").join("exports"),
        "icons" => st.paths.app_icons(),
        _ => return Err(AppError::msg("未知的缓存清理类型")),
    };
    let mut bytes_freed = 0u64;
    let mut failed = 0usize;
    if let Ok(entries) = std::fs::read_dir(&target) {
        for entry in entries.flatten() {
            let p = entry.path();
            let sz = if p.is_dir() {
                dir_size(&p)
            } else {
                file_size(&p)
            };
            let res = if p.is_dir() {
                std::fs::remove_dir_all(&p)
            } else {
                std::fs::remove_file(&p)
            };
            if res.is_ok() {
                bytes_freed = bytes_freed.saturating_add(sz);
            } else {
                failed += 1;
            }
        }
    }
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, ());
    Ok(ClearCacheResult {
        bytes_freed,
        failed,
    })
}

pub fn toggle_frame_star(app: &AppHandle, frame_id: i64, starred: bool) -> AppResult<bool> {
    let ok = state(app).db.with(|c| {
        let changed = c.execute(
            "UPDATE sr_frames SET starred = ?1 WHERE id = ?2",
            params![if starred { 1 } else { 0 }, frame_id],
        )?;
        Ok(changed > 0)
    })?;
    if ok {
        let _ = app.emit(events::SCREEN_RECORD_CHANGED, ());
    }
    Ok(ok)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::screen_record::{insert_frame, upsert_app, InsertFrameParams, UpsertAppParams};
    use crate::storage::Db;

    #[test]
    fn storage_stats_and_maintenance_preview_respect_starred_and_compressed() {
        let db = Db::open_in_memory().unwrap();
        let now = now_ms();
        let day_40_ago = now - 40 * 86_400_000;
        let day_100_ago = now - 100 * 86_400_000;

        db.with(|c| {
            let app = upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: "code.exe",
                    display_name: "VS Code",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: Some("#2f6fe4"),
                    default_stage: "flow",
                },
            )?;

            // 1. 今日原图（不压缩不过期）
            insert_frame(
                c,
                &InsertFrameParams {
                    ts_ms: now - 30_000,
                    session_id: None,
                    app_id: app.id,
                    title_id: None,
                    rel_path: "screen_record/today/1.jpg",
                    width: 1920,
                    height: 1080,
                    bytes: 400_000,
                    dhash_hex: "aa",
                    ocr_text: "hello",
                    ocr_blocks_json: None,
                    redactions_json: None,
                    kpm: 10,
                    fts_extra: "VS Code",
                },
            )?;
            // 2. 40 天前原图（应进入待压缩）
            insert_frame(
                c,
                &InsertFrameParams {
                    ts_ms: day_40_ago,
                    session_id: None,
                    app_id: app.id,
                    title_id: None,
                    rel_path: "screen_record/old/2.jpg",
                    width: 1920,
                    height: 1080,
                    bytes: 500_000,
                    dhash_hex: "bb",
                    ocr_text: "",
                    ocr_blocks_json: None,
                    redactions_json: None,
                    kpm: 0,
                    fts_extra: "VS Code",
                },
            )?;
            // 3. 100 天前普通原图（应进入待删除）
            insert_frame(
                c,
                &InsertFrameParams {
                    ts_ms: day_100_ago,
                    session_id: None,
                    app_id: app.id,
                    title_id: None,
                    rel_path: "screen_record/ancient/3.jpg",
                    width: 1920,
                    height: 1080,
                    bytes: 600_000,
                    dhash_hex: "cc",
                    ocr_text: "",
                    ocr_blocks_json: None,
                    redactions_json: None,
                    kpm: 0,
                    fts_extra: "VS Code",
                },
            )?;
            // 4. 100 天前已收藏原图（keep_starred=true 时必须保留）
            let starred_id = insert_frame(
                c,
                &InsertFrameParams {
                    ts_ms: day_100_ago - 10_000,
                    session_id: None,
                    app_id: app.id,
                    title_id: None,
                    rel_path: "screen_record/ancient/4.jpg",
                    width: 1920,
                    height: 1080,
                    bytes: 700_000,
                    dhash_hex: "dd",
                    ocr_text: "",
                    ocr_blocks_json: None,
                    redactions_json: None,
                    kpm: 0,
                    fts_extra: "VS Code",
                },
            )?;
            c.execute("UPDATE sr_frames SET starred = 1 WHERE id = ?1", [starred_id])?;

            let (summary, days, _app_days, apps, _hours) =
                query_db_storage_stats(c, &today_day_key())?;
            assert_eq!(summary.count, 4);
            assert_eq!(summary.starred_count, 1);
            assert_eq!(summary.bytes, 2_200_000);
            assert_eq!(days.len(), 3);
            assert_eq!(apps.len(), 1);
            assert_eq!(apps[0].spark30d.len(), 30);

            let pv = preview_maintenance_from_db(
                c,
                &MaintenancePolicyInput {
                    compress_after_days: 30,
                    compress_target_kb: 240,
                    expire_after_days: 90,
                    keep_starred: true,
                    auto_maintenance: false,
                },
                now,
            )?;
            assert_eq!(pv.compress_count, 1);
            assert_eq!(pv.compress_bytes, 500_000);
            assert_eq!(pv.expire_count, 1);
            assert_eq!(pv.expire_bytes, 600_000);
            assert_eq!(pv.expire_starred_kept, 1);
            Ok(())
        })
        .unwrap();
    }
}
