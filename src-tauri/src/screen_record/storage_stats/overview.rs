use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};

use chrono::{Datelike, Duration as ChronoDuration, Local, TimeZone, Timelike};
use rusqlite::Connection;
use tauri::AppHandle;

use crate::error::AppResult;
use crate::paths::AppPaths;
use crate::platform;
use crate::state::state;
use crate::storage::now_ms;
use crate::storage::screen_record::{self as repo, today_day_key};

use super::*;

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

pub(super) fn query_db_storage_stats(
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

pub(super) fn dir_size(path: &Path) -> u64 {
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

pub(super) fn file_size(path: &Path) -> u64 {
    std::fs::metadata(path).map(|m| m.len()).unwrap_or(0)
}

fn scan_footprint(paths: &AppPaths, raw_bytes: u64, compressed_bytes: u64) -> StorageFootprint {
    let db_file = paths.db_file();
    let database_bytes = file_size(&db_file);
    let database_wal_bytes = file_size(&PathBuf::from(format!("{}-wal", db_file.display())))
        .saturating_add(file_size(&PathBuf::from(format!("{}-shm", db_file.display()))));
    let icons_cache_bytes = dir_size(&paths.app_icons());
    let thumbs_cache_bytes = crate::screen_record::thumbs::thumbs_cache_bytes(paths);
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
        .saturating_add(thumbs_cache_bytes)
        .saturating_add(exports_bytes)
        .saturating_add(temp_bytes)
        .saturating_add(other_bytes);

    StorageFootprint {
        raw_bytes,
        compressed_bytes,
        database_bytes,
        database_wal_bytes,
        icons_cache_bytes,
        thumbs_cache_bytes,
        exports_bytes,
        temp_bytes,
        other_bytes,
        total_bytes,
    }
}
