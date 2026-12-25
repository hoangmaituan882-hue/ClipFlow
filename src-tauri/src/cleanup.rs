//! 存储清理：设置 → 存储里的"清理"（一键全清 / 展开后按类单独清）和定时自动清理。
//!
//! 四类：剪贴板历史、截图库、识字记录、日志。用户特意留下的不删：剪贴板置顶 / 收藏 / 有备注 /
//! 已分组的，截图库收藏 / 有备注的（和剪贴板面板里"清空"的规则一样）。

use std::path::Path;
use std::time::{Duration, SystemTime};

use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::error::{AppError, AppResult};
use crate::events;
use crate::state::state;
use crate::storage::{now_ms, ocr, screenshots};

pub const TARGETS: &[&str] = &["clipboard", "screenshots", "ocr", "logs"];

/// 定时清理多久跑一次（启动后先等一会儿，之后每 6 小时）
const SCHEDULE_INTERVAL: Duration = Duration::from_secs(6 * 3600);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub key: String,
    pub bytes: u64,
    /// 记录条数（日志是文件数）
    pub count: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanResult {
    /// 删掉的记录 / 文件数
    pub removed: usize,
    pub freed_bytes: u64,
}

pub fn dir_size(path: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(path) else {
        return 0;
    };
    entries
        .flatten()
        .map(|e| {
            let Ok(ft) = e.file_type() else {
                return 0;
            };
            if ft.is_symlink() {
                tracing::warn!(path = %e.path().display(), "统计目录大小跳过符号链接/联接点");
                return 0;
            }
            if ft.is_dir() {
                dir_size(&e.path())
            } else {
                e.metadata().map(|m| m.len()).unwrap_or(0)
            }
        })
        .sum()
}

/// 计算目录总字节数，跳过指定的顶层文件名/子目录名（如 `webview`、`temp`、`data-location.json`）。
pub fn dir_size_excluding(path: &Path, skip_top_names: &[&str]) -> u64 {
    let Ok(entries) = std::fs::read_dir(path) else {
        return 0;
    };
    entries
        .flatten()
        .filter(|e| {
            let name = e.file_name();
            !name.to_str().is_some_and(|s| {
                skip_top_names
                    .iter()
                    .any(|skip| s.eq_ignore_ascii_case(skip))
            })
        })
        .map(|e| {
            let Ok(ft) = e.file_type() else {
                return 0;
            };
            if ft.is_symlink() {
                tracing::warn!(path = %e.path().display(), "统计目录大小跳过符号链接/联接点");
                return 0;
            }
            if ft.is_dir() {
                dir_size(&e.path())
            } else {
                e.metadata().map(|m| m.len()).unwrap_or(0)
            }
        })
        .sum()
}

/// 计算目录总字节数，并在递归过程中跳过与 `skip` 规范化等价的子树（防止父目录重复统计 `root`）。
fn dir_size_skipping_path(path: &Path, skip: &Path) -> u64 {
    if crate::paths::same_path(path, skip) {
        return 0;
    }
    let Ok(entries) = std::fs::read_dir(path) else {
        return 0;
    };
    entries
        .flatten()
        .map(|e| {
            let Ok(ft) = e.file_type() else {
                return 0;
            };
            if ft.is_symlink() {
                tracing::warn!(path = %e.path().display(), "统计目录大小跳过符号链接/联接点");
                return 0;
            }
            let p = e.path();
            if crate::paths::same_path(&p, skip) {
                return 0;
            }
            if ft.is_dir() {
                dir_size_skipping_path(&p, skip)
            } else {
                e.metadata().map(|m| m.len()).unwrap_or(0)
            }
        })
        .sum()
}

fn file_count(path: &Path) -> u64 {
    std::fs::read_dir(path)
        .map(|d| {
            d.flatten()
                .filter(|e| match e.file_type() {
                    Ok(ft) if ft.is_symlink() => {
                        tracing::warn!(path = %e.path().display(), "统计文件数跳过符号链接/联接点");
                        false
                    }
                    Ok(ft) => ft.is_file(),
                    Err(_) => false,
                })
                .count() as u64
        })
        .unwrap_or(0)
}

pub(crate) fn recursive_file_count(path: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(path) else {
        return 0;
    };
    entries
        .flatten()
        .map(|e| {
            let Ok(ft) = e.file_type() else {
                return 0;
            };
            if ft.is_symlink() {
                tracing::warn!(path = %e.path().display(), "统计文件数跳过符号链接/联接点");
                return 0;
            }
            if ft.is_dir() {
                recursive_file_count(&e.path())
            } else if ft.is_file() {
                1
            } else {
                0
            }
        })
        .sum()
}

fn subdir_count(path: &Path) -> u64 {
    std::fs::read_dir(path)
        .map(|d| {
            d.flatten()
                .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
                .count() as u64
        })
        .unwrap_or(0)
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct StorageCategoryItem {
    pub id: String,
    pub bytes: u64,
    pub count: u64,
    pub count_kind: String, // "items" | "files" | "frames" | "none"
    pub cleanable: bool,
    pub clean_target: Option<String>,
    pub open_key: Option<String>,
    pub external_path: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct StorageBreakdown {
    pub data_dir: String,
    pub default_data_dir: String,
    pub is_portable: bool,
    pub relocate_error: Option<String>,
    pub total_bytes: u64,
    pub disk_total_bytes: Option<u64>,
    pub disk_free_bytes: Option<u64>,
    pub categories: Vec<StorageCategoryItem>,
}

fn norm_path_parts(p: &Path) -> Vec<String> {
    let stripped = crate::paths::strip_verbatim_path(p.to_path_buf());
    let mut has_prefix = false;
    let mut root_len = 0usize;
    let mut parts = Vec::new();
    for c in stripped.components() {
        match c {
            std::path::Component::Prefix(pre) => {
                has_prefix = true;
                parts.push(pre.as_os_str().to_string_lossy().to_ascii_lowercase());
                root_len = parts.len();
            }
            std::path::Component::RootDir => {
                parts.push("/".into());
                root_len = parts.len();
            }
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                if parts.len() > root_len && parts.last().is_some_and(|s| s != "..") {
                    parts.pop();
                } else if root_len == 0 {
                    parts.push("..".into());
                }
            }
            std::path::Component::Normal(n) => {
                let s = n.to_string_lossy();
                parts.push(if has_prefix {
                    s.to_ascii_lowercase()
                } else {
                    s.into_owned()
                });
            }
        }
    }
    parts
}

pub(crate) fn path_is_within(child: &Path, parent: &Path) -> bool {
    let cc = norm_path_parts(child);
    let cp = norm_path_parts(parent);
    !cp.is_empty() && cc.len() >= cp.len() && cc[..cp.len()] == cp[..]
}

#[derive(Default)]
struct RootBuckets {
    screen_record: u64,
    screenshots: u64,
    clipboard: u64,
    notes: u64,
    ocr: u64,
    engines: u64,
    database: u64,
    logs: u64,
    other: u64,
}

fn classify_root(root: &Path) -> RootBuckets {
    let mut b = RootBuckets::default();
    let Ok(entries) = std::fs::read_dir(root) else {
        return b;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let lower = name.to_string_lossy().to_ascii_lowercase();
        if lower == "webview" || lower == "data-location.json" || lower == "mcp.json" {
            continue;
        }
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            tracing::warn!(path = %entry.path().display(), "统计存储分布跳过符号链接/联接点");
            continue;
        }
        let path = entry.path();
        if lower == "cache" && ft.is_dir() {
            if let Ok(cache_entries) = std::fs::read_dir(&path) {
                for ce in cache_entries.flatten() {
                    let Ok(cft) = ce.file_type() else {
                        continue;
                    };
                    if cft.is_symlink() {
                        tracing::warn!(path = %ce.path().display(), "统计缓存分布跳过符号链接/联接点");
                        continue;
                    }
                    let cname = ce.file_name().to_string_lossy().to_ascii_lowercase();
                    let cbytes = if cft.is_dir() {
                        dir_size(&ce.path())
                    } else {
                        ce.metadata().map(|m| m.len()).unwrap_or(0)
                    };
                    if cname == "sr_thumbs" {
                        b.screen_record = b.screen_record.saturating_add(cbytes);
                    } else {
                        b.logs = b.logs.saturating_add(cbytes);
                    }
                }
            }
            continue;
        }
        let bytes = if ft.is_dir() {
            dir_size(&path)
        } else {
            entry.metadata().map(|m| m.len()).unwrap_or(0)
        };
        match lower.as_str() {
            "screen_record" => b.screen_record = b.screen_record.saturating_add(bytes),
            "screenshots" => b.screenshots = b.screenshots.saturating_add(bytes),
            "clipboard" | "app-icons" => b.clipboard = b.clipboard.saturating_add(bytes),
            "notes" => b.notes = b.notes.saturating_add(bytes),
            "ocr" => b.ocr = b.ocr.saturating_add(bytes),
            "engines" | "models" => b.engines = b.engines.saturating_add(bytes),
            "chenocr.db"
            | "chenocr.db-wal"
            | "chenocr.db-shm"
            | "settings.json"
            | "categories.json" => b.database = b.database.saturating_add(bytes),
            s if s.starts_with("chenocr.db.bak.") || s.starts_with("chenocr.db.broken.") => {
                b.database = b.database.saturating_add(bytes);
            }
            "logs" | "temp" | "weather-cache.json" | "cache" => {
                b.logs = b.logs.saturating_add(bytes);
            }
            _ => b.other = b.other.saturating_add(bytes),
        }
    }
    b
}

/// 将自定义屏幕时间抓帧目录 `custom_sr` 合并进分桶结果且杜绝重复计费（支持 `root` 子目录、父目录及外部路径）。
fn apply_custom_capture_dir(root: &Path, b: &mut RootBuckets, custom_sr: &str) -> Option<String> {
    let trimmed = custom_sr.trim();
    if trimmed.is_empty() {
        return None;
    }
    let ext = std::path::PathBuf::from(trimmed);
    if crate::paths::same_path(&ext, root) {
        return None;
    }
    if path_is_within(&ext, root) {
        let sr_dir = root.join("screen_record");
        let sr_thumbs = root.join("cache").join("sr_thumbs");
        if path_is_within(&ext, &sr_dir) || path_is_within(&ext, &sr_thumbs) {
            return None;
        }
        let cc = norm_path_parts(&ext);
        let cp = norm_path_parts(root);
        let top = cc.get(cp.len()).map(|s| s.to_ascii_lowercase()).unwrap_or_default();
        let bytes = if crate::paths::same_path(&ext, &root.join("cache")) {
            dir_size_skipping_path(&ext, &sr_thumbs)
        } else {
            dir_size(&ext)
        };
        b.screen_record = b.screen_record.saturating_add(bytes);
        match top.as_str() {
            "screenshots" => b.screenshots = b.screenshots.saturating_sub(bytes),
            "clipboard" | "app-icons" => b.clipboard = b.clipboard.saturating_sub(bytes),
            "notes" => b.notes = b.notes.saturating_sub(bytes),
            "ocr" => b.ocr = b.ocr.saturating_sub(bytes),
            "engines" | "models" => b.engines = b.engines.saturating_sub(bytes),
            "logs" | "temp" | "cache" => b.logs = b.logs.saturating_sub(bytes),
            "webview" => {}
            _ => b.other = b.other.saturating_sub(bytes),
        }
        None
    } else if path_is_within(root, &ext) {
        b.screen_record = b.screen_record.saturating_add(dir_size_skipping_path(&ext, root));
        Some(trimmed.to_string())
    } else {
        b.screen_record = b.screen_record.saturating_add(dir_size(&ext));
        Some(trimmed.to_string())
    }
}

/// 设置 → 存储：按 9 类真实字节拆分统计（不重叠覆盖整个数据目录及外置屏幕时间目录）。
pub fn breakdown(app: &AppHandle) -> StorageBreakdown {
    let st = state(app);
    let root = st.paths.root().to_path_buf();
    let mut b = classify_root(&root);

    let custom_sr = st.settings.read().screen_record.capture_dir.trim().to_string();
    let external_path = apply_custom_capture_dir(&root, &mut b, &custom_sr);

    let mut ordered: Vec<(usize, StorageCategoryItem)> = vec![
        (
            0,
            StorageCategoryItem {
                id: "screen_record".into(),
                bytes: b.screen_record,
                count: table_count(app, "sr_frames"),
                count_kind: "frames".into(),
                cleanable: false,
                clean_target: None,
                open_key: Some("screen_record".into()),
                external_path,
            },
        ),
        (
            1,
            StorageCategoryItem {
                id: "screenshots".into(),
                bytes: b.screenshots,
                count: table_count(app, "screenshots"),
                count_kind: "items".into(),
                cleanable: true,
                clean_target: Some("screenshots".into()),
                open_key: Some("screenshots".into()),
                external_path: None,
            },
        ),
        (
            2,
            StorageCategoryItem {
                id: "clipboard".into(),
                bytes: b.clipboard,
                count: table_count(app, "clipboard_items"),
                count_kind: "items".into(),
                cleanable: true,
                clean_target: Some("clipboard".into()),
                open_key: Some("clipboard".into()),
                external_path: None,
            },
        ),
        (
            3,
            StorageCategoryItem {
                id: "notes".into(),
                bytes: b.notes,
                count: recursive_file_count(&root.join("notes")),
                count_kind: "files".into(),
                cleanable: false,
                clean_target: None,
                open_key: Some("notes".into()),
                external_path: None,
            },
        ),
        (
            4,
            StorageCategoryItem {
                id: "ocr".into(),
                bytes: b.ocr,
                count: table_count(app, "ocr_records"),
                count_kind: "items".into(),
                cleanable: true,
                clean_target: Some("ocr".into()),
                open_key: Some("ocr".into()),
                external_path: None,
            },
        ),
        (
            5,
            StorageCategoryItem {
                id: "engines".into(),
                bytes: b.engines,
                count: subdir_count(&root.join("engines")) + subdir_count(&root.join("models")),
                count_kind: "items".into(),
                cleanable: false,
                clean_target: None,
                open_key: Some("engines".into()),
                external_path: None,
            },
        ),
        (
            6,
            StorageCategoryItem {
                id: "database".into(),
                bytes: b.database,
                count: 0,
                count_kind: "none".into(),
                cleanable: false,
                clean_target: None,
                open_key: Some("data".into()),
                external_path: None,
            },
        ),
        (
            7,
            StorageCategoryItem {
                id: "logs".into(),
                bytes: b.logs,
                count: file_count(&root.join("logs")),
                count_kind: "files".into(),
                cleanable: true,
                clean_target: Some("logs".into()),
                open_key: Some("logs".into()),
                external_path: None,
            },
        ),
        (
            8,
            StorageCategoryItem {
                id: "other".into(),
                bytes: b.other,
                count: 0,
                count_kind: "none".into(),
                cleanable: false,
                clean_target: None,
                open_key: Some("data".into()),
                external_path: None,
            },
        ),
    ];

    ordered.sort_by(|(ao, a), (bo, b)| b.bytes.cmp(&a.bytes).then_with(|| ao.cmp(bo)));
    let categories: Vec<StorageCategoryItem> = ordered.into_iter().map(|(_, item)| item).collect();
    let total_bytes: u64 = categories.iter().map(|c| c.bytes).sum();
    let (disk_total_bytes, disk_free_bytes) = crate::platform::disk_space_bytes(&root).unzip();

    StorageBreakdown {
        data_dir: root.display().to_string(),
        default_data_dir: st.paths.default_root.display().to_string(),
        is_portable: crate::paths::portable_dir().is_some(),
        relocate_error: st
            .paths
            .relocated
            .as_ref()
            .and_then(|r| r.as_ref().err().cloned()),
        total_bytes,
        disk_total_bytes,
        disk_free_bytes,
        categories,
    }
}

fn table_count(app: &AppHandle, table: &str) -> u64 {
    state(app)
        .db
        .with(|c| {
            Ok(c.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| {
                r.get::<_, i64>(0)
            })?)
        })
        .map(|n| n.max(0) as u64)
        .unwrap_or(0)
}

pub fn usage(app: &AppHandle) -> Vec<Usage> {
    let root = state(app).paths.root().to_path_buf();
    TARGETS
        .iter()
        .map(|&key| {
            let (bytes, count) = match key {
                "clipboard" => (dir_size(&root.join("clipboard")), table_count(app, "clipboard_items")),
                "screenshots" => (dir_size(&root.join("screenshots")), table_count(app, "screenshots")),
                "ocr" => (dir_size(&root.join("ocr")), table_count(app, "ocr_records")),
                _ => (dir_size(&root.join("logs")), file_count(&root.join("logs"))),
            };
            Usage {
                key: key.into(),
                bytes,
                count,
            }
        })
        .collect()
}

fn ids(app: &AppHandle, sql: &str, cutoff: i64) -> AppResult<Vec<i64>> {
    state(app).db.with(|c| {
        let mut stmt = c.prepare(sql)?;
        let ids = stmt
            .query_map([cutoff], |r| r.get(0))?
            .collect::<Result<_, _>>()?;
        Ok(ids)
    })
}

fn clean_clipboard(app: &AppHandle, cutoff: i64) -> AppResult<usize> {
    let ids = ids(
        app,
        "SELECT id FROM clipboard_items
          WHERE pinned = 0 AND favorite = 0 AND note IS NULL AND group_id IS NULL
            AND last_used_at < ?1",
        cutoff,
    )?;
    if !ids.is_empty() {
        crate::clipboard::delete(app, &ids)?;
    }
    Ok(ids.len())
}

fn clean_screenshots(app: &AppHandle, cutoff: i64) -> AppResult<usize> {
    let ids = ids(
        app,
        "SELECT id FROM screenshots WHERE favorite = 0 AND note IS NULL AND created_at < ?1",
        cutoff,
    )?;
    if ids.is_empty() {
        return Ok(0);
    }
    let st = state(app);
    let files = st.db.with(|c| {
        let mut files = Vec::new();
        for id in &ids {
            files.extend(screenshots::delete(c, *id)?);
        }
        Ok(files)
    })?;
    for f in files {
        let _ = std::fs::remove_file(st.paths.abs(&f));
    }
    let _ = app.emit(events::LIBRARY_CHANGED, ());
    Ok(ids.len())
}

fn clean_ocr(app: &AppHandle, cutoff: i64) -> AppResult<usize> {
    let ids = ids(app, "SELECT id FROM ocr_records WHERE created_at < ?1", cutoff)?;
    if ids.is_empty() {
        return Ok(0);
    }
    let st = state(app);
    let files = st.db.with(|c| {
        let mut files = Vec::new();
        for id in &ids {
            files.extend(ocr::delete(c, *id)?);
        }
        Ok(files)
    })?;
    for f in files {
        let _ = std::fs::remove_file(st.paths.abs(&f));
    }
    let _ = app.emit(events::OCR_HISTORY_CHANGED, ());
    Ok(ids.len())
}

fn logs_aux_bytes(root: &Path) -> u64 {
    let temp = dir_size(&root.join("temp"));
    let weather = root
        .join("weather-cache.json")
        .symlink_metadata()
        .ok()
        .filter(|m| m.is_file())
        .map(|m| m.len())
        .unwrap_or(0);
    let cache = dir_size_excluding(&root.join("cache"), &["sr_thumbs"]);
    temp.saturating_add(weather).saturating_add(cache)
}

/// 日志与临时缓存：最新的日志文件正在写，留着；其余早于截止时间的删掉。
/// 当 `clear_all`（即 `older_than_days == 0`）时，一并清空 `temp/`、`weather-cache.json` 与 `cache/`（不含 `sr_thumbs`），
/// 与 `breakdown` 中 `logs` 分桶严格对齐。
fn clean_logs(app: &AppHandle, cutoff: SystemTime, clear_all: bool) -> usize {
    let st = state(app);
    let dir = st.paths.logs();
    let mut removed = if let Ok(entries) = std::fs::read_dir(&dir) {
        let mut files: Vec<(SystemTime, std::path::PathBuf)> = entries
            .flatten()
            .filter_map(|e| {
                let ft = e.file_type().ok()?;
                if ft.is_symlink() || !ft.is_file() {
                    return None;
                }
                let m = e.metadata().ok()?;
                Some((m.modified().unwrap_or(SystemTime::UNIX_EPOCH), e.path()))
            })
            .collect();
        files.sort_by_key(|(t, _)| *t);
        files.pop();
        files
            .into_iter()
            .filter(|(t, _)| *t < cutoff)
            .filter(|(_, p)| std::fs::remove_file(p).is_ok())
            .count()
    } else {
        0
    };

    if clear_all {
        let temp_count = recursive_file_count(&st.paths.temp()) as usize;
        if st.paths.reset_temp().is_ok() {
            removed += temp_count;
        }
        let weather = st.paths.root().join("weather-cache.json");
        if weather.symlink_metadata().is_ok_and(|m| m.is_file())
            && std::fs::remove_file(&weather).is_ok()
        {
            removed += 1;
        }
        let cache_dir = st.paths.root().join("cache");
        if let Ok(entries) = std::fs::read_dir(&cache_dir) {
            for e in entries.flatten() {
                if e.file_name()
                    .to_str()
                    .is_some_and(|s| s.eq_ignore_ascii_case("sr_thumbs"))
                {
                    continue;
                }
                let Ok(ft) = e.file_type() else { continue };
                if ft.is_symlink() {
                    continue;
                }
                let p = e.path();
                if ft.is_dir() {
                    let n = (recursive_file_count(&p) as usize).max(1);
                    if std::fs::remove_dir_all(&p).is_ok() {
                        removed += n;
                    }
                } else if ft.is_file() && std::fs::remove_file(&p).is_ok() {
                    removed += 1;
                }
            }
        }
    }

    removed
}

/// 清理 `targets` 里的几类；`older_than_days` = 0 表示不论新旧全清（受保护的除外）
pub fn clean(app: &AppHandle, targets: &[String], older_than_days: u32) -> AppResult<CleanResult> {
    if let Some(bad) = targets.iter().find(|t| !TARGETS.contains(&t.as_str())) {
        return Err(AppError::msg(format!("未知的清理项 {bad}")));
    }
    let span_ms = i64::from(older_than_days) * 86_400_000;
    let cutoff = if older_than_days == 0 { i64::MAX } else { now_ms() - span_ms };
    let cutoff_time = if older_than_days == 0 {
        SystemTime::now() + Duration::from_secs(3600)
    } else {
        SystemTime::now() - Duration::from_secs(u64::from(older_than_days) * 86_400)
    };
    let clean_logs_all = older_than_days == 0 && targets.iter().any(|t| t == "logs");
    let before: u64 = usage(app).iter().map(|u| u.bytes).sum::<u64>()
        + if clean_logs_all { logs_aux_bytes(state(app).paths.root()) } else { 0 };
    let mut removed = 0usize;
    for t in targets {
        removed += match t.as_str() {
            "clipboard" => clean_clipboard(app, cutoff)?,
            "screenshots" => clean_screenshots(app, cutoff)?,
            "ocr" => clean_ocr(app, cutoff)?,
            _ => clean_logs(app, cutoff_time, older_than_days == 0),
        };
    }
    // 删了一大批记录后把 WAL 收回来（数据库文件本身的空洞留给每月一次的 VACUUM）
    let _ = state(app).db.with(|c| {
        c.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")?;
        Ok(())
    });
    let after: u64 = usage(app).iter().map(|u| u.bytes).sum::<u64>()
        + if clean_logs_all { logs_aux_bytes(state(app).paths.root()) } else { 0 };
    let freed_bytes = before.saturating_sub(after);
    tracing::info!(removed, freed_bytes, ?targets, older_than_days, "存储清理");
    Ok(CleanResult {
        removed,
        freed_bytes,
    })
}

/// 定时清理：按设置里的天数和勾选的类别，删掉早于那个天数的
fn run_scheduled(app: &AppHandle) {
    let s = state(app).settings.read().storage.clone();
    if s.auto_clean_days == 0 || s.auto_clean_targets.is_empty() {
        return;
    }
    if let Err(err) = clean(app, &s.auto_clean_targets, s.auto_clean_days) {
        tracing::warn!("定时清理失败：{err}");
    }
}

pub fn spawn_schedule(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        // 让出启动高峰（后台维护在 15 秒，错开）
        std::thread::sleep(Duration::from_secs(60));
        loop {
            run_scheduled(&app);
            std::thread::sleep(SCHEDULE_INTERVAL);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_root_covers_all_non_excluded_bytes_without_overlap() {
        let root = std::env::temp_dir().join(format!(
            "clipflow-cleanup-breakdown-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(root.join("screen_record/2026-12-25")).unwrap();
        std::fs::create_dir_all(root.join("cache/sr_thumbs")).unwrap();
        std::fs::create_dir_all(root.join("cache/misc")).unwrap();
        std::fs::create_dir_all(root.join("screenshots")).unwrap();
        std::fs::create_dir_all(root.join("clipboard")).unwrap();
        std::fs::create_dir_all(root.join("app-icons")).unwrap();
        std::fs::create_dir_all(root.join("notes")).unwrap();
        std::fs::create_dir_all(root.join("ocr")).unwrap();
        std::fs::create_dir_all(root.join("engines/paddle")).unwrap();
        std::fs::create_dir_all(root.join("models/latex")).unwrap();
        std::fs::create_dir_all(root.join("logs")).unwrap();
        std::fs::create_dir_all(root.join("temp")).unwrap();
        std::fs::create_dir_all(root.join("plugins")).unwrap();
        std::fs::create_dir_all(root.join("exports")).unwrap();
        std::fs::create_dir_all(root.join("webview")).unwrap();

        std::fs::write(root.join("screen_record/2026-12-25/f.webp"), vec![0u8; 100]).unwrap();
        std::fs::write(root.join("cache/sr_thumbs/t.jpg"), vec![0u8; 25]).unwrap();
        std::fs::write(root.join("cache/misc/c.bin"), vec![0u8; 15]).unwrap();
        std::fs::write(root.join("screenshots/a.png"), vec![0u8; 80]).unwrap();
        std::fs::write(root.join("clipboard/b.png"), vec![0u8; 60]).unwrap();
        std::fs::write(root.join("app-icons/i.png"), vec![0u8; 10]).unwrap();
        std::fs::write(root.join("notes/n.md"), vec![0u8; 40]).unwrap();
        std::fs::write(root.join("ocr/o.png"), vec![0u8; 30]).unwrap();
        std::fs::write(root.join("engines/paddle/e.bin"), vec![0u8; 50]).unwrap();
        std::fs::write(root.join("models/latex/m.bin"), vec![0u8; 20]).unwrap();
        std::fs::write(root.join("chenocr.db"), vec![0u8; 90]).unwrap();
        std::fs::write(root.join("chenocr.db-wal"), vec![0u8; 12]).unwrap();
        std::fs::write(root.join("settings.json"), vec![0u8; 8]).unwrap();
        std::fs::write(root.join("logs/app.log"), vec![0u8; 35]).unwrap();
        std::fs::write(root.join("temp/x.tmp"), vec![0u8; 5]).unwrap();
        std::fs::write(root.join("plugins/p.bin"), vec![0u8; 18]).unwrap();
        std::fs::write(root.join("exports/e.png"), vec![0u8; 22]).unwrap();
        // 下面三项不计入统计
        std::fs::write(root.join("webview/cache.dat"), vec![0u8; 999]).unwrap();
        std::fs::write(root.join("data-location.json"), vec![0u8; 77]).unwrap();
        std::fs::write(root.join("mcp.json"), vec![0u8; 44]).unwrap();

        let b = classify_root(&root);
        assert_eq!(b.screen_record, 125);
        assert_eq!(b.screenshots, 80);
        assert_eq!(b.clipboard, 70);
        assert_eq!(b.notes, 40);
        assert_eq!(b.ocr, 30);
        assert_eq!(b.engines, 70);
        assert_eq!(b.database, 110);
        assert_eq!(b.logs, 55);
        assert_eq!(b.other, 40);

        let sum = b.screen_record
            + b.screenshots
            + b.clipboard
            + b.notes
            + b.ocr
            + b.engines
            + b.database
            + b.logs
            + b.other;
        assert_eq!(
            sum,
            dir_size_excluding(&root, &["webview", "data-location.json", "mcp.json"])
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn path_is_within_guards_root_against_parent_dir_underflow() {
        assert!(path_is_within(Path::new(r"C:\..\..\foo"), Path::new(r"C:\")));
        assert!(path_is_within(Path::new(r"C:\a\..\..\b"), Path::new(r"c:\")));
        assert!(!path_is_within(Path::new(r"C:\a\..\b"), Path::new(r"C:\a")));
        assert!(path_is_within(Path::new("/../../tmp/x"), Path::new("/")));
        assert!(path_is_within(Path::new("/a/b/.."), Path::new("/a")));
    }

    #[test]
    fn custom_capture_dir_inside_or_parent_of_root_never_double_counts() {
        let base = std::env::temp_dir().join(format!(
            "clipflow-custom-sr-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let root = base.join("ClipFlow");
        std::fs::create_dir_all(root.join("screen_record")).unwrap();
        std::fs::create_dir_all(root.join("exports/custom_sr")).unwrap();
        std::fs::write(root.join("screen_record/a.webp"), vec![0u8; 100]).unwrap();
        std::fs::write(root.join("exports/other.png"), vec![0u8; 30]).unwrap();
        std::fs::write(root.join("exports/custom_sr/b.webp"), vec![0u8; 50]).unwrap();
        std::fs::write(base.join("sibling.webp"), vec![0u8; 70]).unwrap();

        // 1) capture_dir 位于 root 内非 screen_record 目录（exports/custom_sr）：从 other 扣减并计入 screen_record
        let mut b1 = classify_root(&root);
        let ext1 = apply_custom_capture_dir(&root, &mut b1, &root.join("exports/custom_sr").display().to_string());
        assert!(ext1.is_none());
        assert_eq!(b1.screen_record, 150);
        assert_eq!(b1.other, 30);

        // 2) capture_dir 是 root 的父目录（base）：跳过 root 子树，只计入 base 下除 root 外的 sibling.webp
        let mut b2 = classify_root(&root);
        let ext2 = apply_custom_capture_dir(&root, &mut b2, &base.display().to_string());
        assert!(ext2.is_some());
        assert_eq!(b2.screen_record, 170);
        assert_eq!(b2.other, 80);

        // 3) capture_dir 就是 root/screen_record：不重复计费
        let mut b3 = classify_root(&root);
        let ext3 = apply_custom_capture_dir(&root, &mut b3, &root.join("screen_record").display().to_string());
        assert!(ext3.is_none());
        assert_eq!(b3.screen_record, 100);

        let _ = std::fs::remove_dir_all(&base);
    }
}
