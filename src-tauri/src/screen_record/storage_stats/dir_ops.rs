use std::collections::HashSet;
use std::path::PathBuf;

use rusqlite::params;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_opener::OpenerExt;

use crate::error::{AppError, AppResult};
use crate::events;
use crate::state::state;
use crate::storage::screen_record as repo;

use super::*;

// ── 自定义图片保存位置 + 可选旧图迁移 ──

pub fn set_capture_dir(
    app: &AppHandle,
    dir: Option<String>,
    migrate_existing: bool,
) -> AppResult<SetCaptureDirResult> {
    let _maint_guard = MAINT_LOCK.lock();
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
            if same_physical_path(&candidate, &default_dir) {
                (default_dir.clone(), false, String::new())
            } else {
                (candidate, true, raw)
            }
        }
    };

    // 校验目录可创建且可写（使用唯一文件名 + 排他创建，绝不覆盖或误删目标目录里已有同名文件，Important 3）
    std::fs::create_dir_all(&target_dir)
        .map_err(|e| AppError::msg(format!("无法创建目录 {}：{e}", target_dir.display())))?;
    let probe = target_dir.join(format!(
        ".clipflow-write-probe-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
        .and_then(|mut f| {
            use std::io::Write;
            f.write_all(b"ok")
        })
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
            match migrate_frame_in_db(
                &st.db,
                &st.paths,
                &old_cfg,
                &next_cfg_preview,
                id,
                &old_rel,
                ts_ms,
            ) {
                FrameOpOutcome::Done { .. } => migrated_count += 1,
                FrameOpOutcome::Partial { .. } => migrated_count += 1,
                FrameOpOutcome::Skipped => {}
                FrameOpOutcome::Failed => failed_count += 1,
            }
        }
    }

    crate::commands::system::update_settings_with(app, |next| {
        next.screen_record.capture_dir = next_setting;
    })?;
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("storage"));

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
    if kind == "thumbs" {
        let (bytes_freed, failed) = crate::screen_record::thumbs::clear_all_thumbs(&st.paths);
        let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("storage"));
        return Ok(ClearCacheResult {
            bytes_freed,
            failed,
        });
    }
    let target = match kind {
        "temp" => st.paths.temp(),
        "exports" => st.paths.root().join("screen_record").join("exports"),
        "icons" => st.paths.app_icons(),
        _ => return Err(AppError::msg("未知的缓存清理类型")),
    };
    // 清理共享图标目录时保留仍被屏幕时间、剪贴板与键鼠统计引用的图标；查询失败时中止清理绝不误删（I4）
    let referenced_icons: HashSet<String> = if kind == "icons" {
        st.db.with(|c| collect_referenced_icon_names(c))?
    } else {
        HashSet::new()
    };

    let mut bytes_freed = 0u64;
    let mut failed = 0usize;
    if let Ok(entries) = std::fs::read_dir(&target) {
        for entry in entries.flatten() {
            let p = entry.path();
            if kind == "icons" {
                if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                    if referenced_icons.contains(&name.to_ascii_lowercase()) {
                        continue;
                    }
                }
            }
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
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("storage"));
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
        let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("frames"));
    }
    Ok(ok)
}

/// 更新单帧个人备注并同步全文索引（供全屏时间线「有备注」筛选与详情页编辑）。
pub fn update_frame_note(app: &AppHandle, frame_id: i64, note: &str) -> AppResult<bool> {
    let ok = state(app)
        .db
        .with(|c| repo::update_frame_note(c, frame_id, note))?;
    if ok {
        let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("frames"));
    }
    Ok(ok)
}

/// 在系统文件管理器中打开并选中该截图文件。
pub fn reveal_frame_in_folder(app: &AppHandle, frame_id: i64) -> AppResult<()> {
    let st = state(app);
    let cfg = st.settings().screen_record;
    let Some(frame) = st.db.with(|c| repo::get_frame_by_id(c, frame_id))? else {
        return Err(AppError::msg("未找到对应的截图记录"));
    };
    let abs = resolve_frame_abs_path(&st.paths, &cfg, &frame.rel_path);
    if !abs.exists() {
        return Err(AppError::msg("截图文件不存在或已被移动"));
    }
    if crate::platform::reveal_in_file_manager(&abs) {
        return Ok(());
    }
    let target = abs.parent().unwrap_or(abs.as_path());
    app.opener()
        .open_path(target.to_string_lossy(), None::<&str>)
        .map_err(|e| AppError::msg(e.to_string()))
}
