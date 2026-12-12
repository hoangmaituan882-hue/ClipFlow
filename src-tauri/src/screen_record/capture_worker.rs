//! 视觉回溯抓帧管线（256-bit dHash 去重 + 截前/截后双检隐私守卫 + 敏感区域自动涂黑 + 磁盘余量熔断 + 按需 GIF 延时导出）。

use std::fs::File;
use std::path::Path;
use std::time::{Duration, Instant};

use chrono::Local;
use image::imageops::{self, FilterType};
use tauri::AppHandle;

use crate::error::{AppError, AppResult};
use crate::platform;
use crate::screen_record::dedupe::{self, FrameDeduper};
use crate::screen_record::privacy_guard;
use crate::screen_record::storage_stats;
use crate::state::state;
use crate::storage::now_ms;
use crate::storage::screen_record::{self as repo, InsertFrameParams, SrApp};

/// 目标卷剩余空间低于 500 MB 时自动熔断截屏（计时仍继续），绝不把硬盘写满。
const MIN_FREE_DISK_BYTES: u64 = 500 * 1024 * 1024;
const DHASH_THRESHOLD: u32 = 12;

pub struct CaptureWorker {
    deduper: FrameDeduper,
    last_capture_at: Option<Instant>,
    last_prune_at: Instant,
    low_disk_warned: bool,
}

impl Default for CaptureWorker {
    fn default() -> Self {
        Self {
            deduper: FrameDeduper::new(DHASH_THRESHOLD),
            last_capture_at: None,
            last_prune_at: Instant::now(),
            low_disk_warned: false,
        }
    }
}

pub struct CaptureContext<'a> {
    pub app_row: &'a SrApp,
    pub hwnd: u64,
    pub session_id: Option<i64>,
    pub title_id: Option<i64>,
    pub raw_title: &'a str,
    pub subwindow_name: &'a str,
    pub domain: Option<&'a str>,
    pub kpm: i64,
}

impl CaptureWorker {
    /// 按全局与单应用自定义间隔尝试抓取一帧。返回 `true` 表示落盘了新帧，`false` 表示跳过/去重/隐私避让。
    pub fn maybe_capture(&mut self, app: &AppHandle, ctx: &CaptureContext<'_>) -> bool {
        let st = state(app);
        let cfg = st.settings().screen_record;
        if !cfg.capture_enabled {
            return false;
        }

        // 单应用自定义间隔覆盖全局间隔
        let interval_secs = if ctx.app_row.custom_enabled {
            ctx.app_row
                .custom_interval_s
                .map(|v| v.clamp(2, 600) as u64)
                .unwrap_or(u64::from(cfg.capture_interval_secs.clamp(2, 300)))
        } else {
            u64::from(cfg.capture_interval_secs.clamp(2, 300))
        };

        if let Some(prev) = self.last_capture_at {
            if prev.elapsed() < Duration::from_secs(interval_secs) {
                return false;
            }
        }

        // 1. 磁盘余量熔断检查（< 500 MB 停止写帧，针对实际图片保存目录所在磁盘）
        let frames_dir = storage_stats::active_frames_dir(&st.paths, &cfg);
        if let Some(free) = platform::available_disk_bytes(&frames_dir) {
            if free < MIN_FREE_DISK_BYTES {
                if !self.low_disk_warned {
                    self.low_disk_warned = true;
                    tracing::warn!(free_mb = free / (1024 * 1024), "磁盘空间不足 500 MB，已暂停视觉回溯抓帧");
                    crate::wm::toast(app, "warn", "磁盘剩余空间不足 500 MB，已自动暂停视觉回溯抓帧");
                }
                return false;
            }
            self.low_disk_warned = false;
        }

        // 2. 截前隐私守卫检查
        if privacy_guard::check_capture_allowed(
            &ctx.app_row.exe_key,
            ctx.raw_title,
            &ctx.app_row.privacy_mode,
            cfg.skip_private_windows,
        )
        .is_err()
        {
            return false;
        }

        // 3. 多屏精准匹配：通过前台窗口 HWND 所在显示器矩形锁定目标屏，再回落至主屏
        let Ok(monitors) = platform::list_monitors() else {
            return false;
        };
        let target_rect = platform::monitor_rect_for_window(ctx.hwnd);
        let Some(monitor) = pick_monitor_for_rect(&monitors, target_rect) else {
            return false;
        };
        let Ok(mut image) = platform::capture_monitor(monitor.id) else {
            return false;
        };

        // 4. 截后二次校验：截屏耗时期间若切到了无痕窗/密码软件/别的应用，立刻丢弃绝不落盘
        let post_sample = platform::sample_active_window();
        if post_sample.is_locked_or_inactive || post_sample.exe_key != ctx.app_row.exe_key {
            return false;
        }
        if privacy_guard::check_capture_allowed(
            &post_sample.exe_key,
            &post_sample.title,
            &ctx.app_row.privacy_mode,
            cfg.skip_private_windows,
        )
        .is_err()
        {
            return false;
        }

        self.last_capture_at = Some(Instant::now());

        // 5. 256-bit dHash 帧差去重（静止画面零写入）
        let Some(hash) = self.deduper.accept_if_changed(&image) else {
            return false;
        };
        let dhash_hex = dedupe::dhash_to_hex(&hash);

        // 6. 可选系统 OCR + 落盘前敏感凭证局部涂黑
        let mut ocr_text = String::new();
        let mut redactions_json: Option<String> = None;
        if let Ok(lines) = platform::system_ocr(&image) {
            if cfg.auto_redact_sensitive {
                let boxes = privacy_guard::redact_sensitive_ocr_regions(&mut image, &lines);
                if !boxes.is_empty() {
                    redactions_json = serde_json::to_string(&boxes).ok();
                }
            }
            ocr_text = lines
                .into_iter()
                .filter(|l| privacy_guard::detect_sensitive_kind(&l.text).is_none())
                .map(|l| l.text)
                .collect::<Vec<_>>()
                .join(" ");
        }

        // 7. 单应用目标 KB 二分质量压缩
        let target_kb = if ctx.app_row.custom_enabled {
            ctx.app_row
                .custom_target_kb
                .map(|v| v.clamp(0, 2048) as u32)
                .unwrap_or(cfg.target_kb)
        } else {
            cfg.target_kb
        };
        let Ok(jpeg_bytes) = dedupe::encode_jpeg_target_kb(&image, target_kb) else {
            return false;
        };

        let day_dir = Local::now().format("%Y-%m-%d").to_string();
        let file_name = format!("{}.jpg", uuid::Uuid::new_v4().simple());
        let (rel_path, abs_path) =
            storage_stats::make_new_frame_path(&st.paths, &cfg, &day_dir, &file_name);
        if let Some(parent) = abs_path.parent() {
            if std::fs::create_dir_all(parent).is_err() {
                return false;
            }
        }
        if std::fs::write(&abs_path, &jpeg_bytes).is_err() {
            return false;
        }

        let fts_extra = format!(
            "{} {} {}",
            ctx.app_row.display_name,
            ctx.subwindow_name,
            ctx.domain.unwrap_or("")
        );

        let inserted = st.db.with(|c| {
            repo::insert_frame(
                c,
                &InsertFrameParams {
                    ts_ms: now_ms(),
                    session_id: ctx.session_id,
                    app_id: ctx.app_row.id,
                    title_id: ctx.title_id,
                    rel_path: &rel_path,
                    width: i64::from(image.width()),
                    height: i64::from(image.height()),
                    bytes: jpeg_bytes.len() as i64,
                    dhash_hex: &dhash_hex,
                    ocr_text: &ocr_text,
                    ocr_blocks_json: None,
                    redactions_json: redactions_json.as_deref(),
                    kpm: ctx.kpm,
                    fts_extra: &fts_extra,
                },
            )
        });

        if inserted.is_err() {
            let _ = std::fs::remove_file(&abs_path);
            return false;
        }

        // 每 10 分钟执行一次 FIFO 配额清理与每日自动维护检查
        if self.last_prune_at.elapsed() >= Duration::from_secs(600) {
            self.last_prune_at = Instant::now();
            storage_stats::maybe_run_auto_maintenance(app);
            let quota_bytes = i64::from(cfg.storage_quota_mb.clamp(100, 10_000)) * 1024 * 1024;
            if let Ok(stale) = st
                .db
                .with(|c| repo::prune_frames_by_quota_and_age(c, quota_bytes, cfg.retention_days))
            {
                for rel in stale {
                    let abs = storage_stats::resolve_frame_abs_path(&st.paths, &cfg, &rel);
                    let _ = std::fs::remove_file(abs);
                }
            }
        }

        true
    }
}

/// 按需将选定帧序列合成为轻量化延时 GIF（复用已有 `gif` 依赖，支持 Tau 非破坏裁剪范围导出）。
pub fn export_replay_gif(
    app: &AppHandle,
    rel_paths: &[String],
    fps: u16,
    output_path: &Path,
) -> AppResult<u64> {
    if rel_paths.is_empty() {
        return Err(AppError::msg("没有可供导出的帧"));
    }
    let st = state(app);
    let cfg = st.settings().screen_record;
    let max_w: u32 = 960;
    let delay_cs = (100u16 / fps.clamp(1, 30)).max(3);

    // 读首帧确定统一画布尺寸
    let first_abs = storage_stats::resolve_frame_abs_path(&st.paths, &cfg, &rel_paths[0]);
    let first_img = image::open(first_abs)
        .map_err(|e| AppError::msg(format!("读取首帧失败：{e}")))?
        .to_rgba8();
    let (out_w, out_h) = if first_img.width() > max_w {
        let h = ((f64::from(first_img.height()) * f64::from(max_w)) / f64::from(first_img.width()))
            .round()
            .max(1.0) as u32;
        (max_w, h)
    } else {
        (first_img.width(), first_img.height())
    };

    if let Some(parent) = output_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let file = File::create(output_path)?;
    let mut encoder = gif::Encoder::new(file, out_w as u16, out_h as u16, &[])
        .map_err(|e| AppError::msg(format!("创建 GIF 编码器失败：{e}")))?;
    encoder
        .set_repeat(gif::Repeat::Infinite)
        .map_err(|e| AppError::msg(format!("设置 GIF 循环失败：{e}")))?;

    for rel in rel_paths.iter().take(180) {
        let abs = storage_stats::resolve_frame_abs_path(&st.paths, &cfg, rel);
        let Ok(dyn_img) = image::open(abs) else {
            continue;
        };
        let rgba = dyn_img.to_rgba8();
        let resized = if rgba.width() != out_w || rgba.height() != out_h {
            imageops::resize(&rgba, out_w, out_h, FilterType::Triangle)
        } else {
            rgba
        };
        let mut raw = resized.into_raw();
        let mut frame = gif::Frame::from_rgba_speed(out_w as u16, out_h as u16, &mut raw, 12);
        frame.delay = delay_cs;
        encoder
            .write_frame(&frame)
            .map_err(|e| AppError::msg(format!("写入 GIF 帧失败：{e}")))?;
    }

    let meta = std::fs::metadata(output_path)?;
    Ok(meta.len())
}

/// 在已枚举显示器中匹配前台窗口所在屏幕：先精确匹配坐标与尺寸，再按中心点包含匹配，最后回落主屏。
fn pick_monitor_for_rect(
    monitors: &[platform::MonitorInfo],
    target: Option<platform::PhysicalRect>,
) -> Option<&platform::MonitorInfo> {
    if let Some(t) = target {
        if let Some(exact) = monitors.iter().find(|m| {
            m.bounds.x == t.x
                && m.bounds.y == t.y
                && m.bounds.width == t.width
                && m.bounds.height == t.height
        }) {
            return Some(exact);
        }
        let cx = t.x + (t.width as i32) / 2;
        let cy = t.y + (t.height as i32) / 2;
        if let Some(containing) = monitors.iter().find(|m| {
            cx >= m.bounds.x
                && cx < m.bounds.x + m.bounds.width as i32
                && cy >= m.bounds.y
                && cy < m.bounds.y + m.bounds.height as i32
        }) {
            return Some(containing);
        }
    }
    monitors.iter().find(|m| m.is_primary).or_else(|| monitors.first())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::{MonitorId, MonitorInfo, PhysicalRect};

    #[test]
    fn picks_secondary_monitor_matching_active_window() {
        let primary = MonitorInfo {
            id: MonitorId(1),
            name: "Primary".into(),
            bounds: PhysicalRect::new(0, 0, 2560, 1440),
            work_area: PhysicalRect::new(0, 0, 2560, 1400),
            scale_factor: 1.5,
            is_primary: true,
        };
        let secondary = MonitorInfo {
            id: MonitorId(2),
            name: "Secondary".into(),
            bounds: PhysicalRect::new(2560, 0, 1920, 1080),
            work_area: PhysicalRect::new(2560, 0, 1920, 1040),
            scale_factor: 1.0,
            is_primary: false,
        };
        let list = [primary, secondary];
        let hit = pick_monitor_for_rect(&list, Some(PhysicalRect::new(2560, 0, 1920, 1080)));
        assert_eq!(hit.map(|m| m.id), Some(MonitorId(2)));
        let fallback = pick_monitor_for_rect(&list, None);
        assert_eq!(fallback.map(|m| m.id), Some(MonitorId(1)));
    }
}
