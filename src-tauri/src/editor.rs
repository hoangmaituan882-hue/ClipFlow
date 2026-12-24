//! 图片编辑窗口：长截图完成后、或从截图库里打开一张图时用（规格 03 §7）。
//!
//! 复用截图遮罩里那套标注工具，但工具条固定在窗口底部，图片可滚动查看。

use std::sync::Arc;

use image::RgbaImage;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::error::{AppError, AppResult};
use crate::platform::ClipboardPayload;
use crate::state::state;
use crate::{capture, events, imaging, ocr, pin, platform, wm};

pub const WINDOW: &str = "editor";

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorDoc {
    pub id: String,
    pub image_id: String,
    pub width: u32,
    pub height: u32,
    pub screenshot_id: Option<i64>,
}

static CURRENT: Mutex<Option<EditorDoc>> = Mutex::new(None);

pub fn current() -> Option<EditorDoc> {
    CURRENT.lock().clone()
}

pub fn is_open() -> bool {
    CURRENT.lock().is_some()
}

/// 图片入库晚于打开窗口时（长截图：先让用户看到图，再慢慢编码入库），补上库记录 id。
pub fn attach_screenshot(doc_id: &str, screenshot_id: i64) {
    if let Some(doc) = CURRENT.lock().as_mut().filter(|d| d.id == doc_id) {
        doc.screenshot_id = Some(screenshot_id);
    }
}

/// 默认打开的最小逻辑宽度：保证默认 20 键标注工具栏（~745px + 24px 留边）以 100% 原比例完整展示不裁切
const DEFAULT_MIN_WIDTH: f64 = 780.0;
/// 允许用户手动拖拽缩窄的最小逻辑尺寸（窄于工具栏时前端底栏自动等比缩放）
const WINDOW_MIN_WIDTH: f64 = 640.0;
const WINDOW_MIN_HEIGHT: f64 = 420.0;

fn compute_window_size(
    doc_w: u32,
    doc_h: u32,
    work_w: u32,
    work_h: u32,
    scale: f64,
) -> (f64, f64) {
    let s = scale.max(0.5);
    let max_w = (f64::from(work_w) / s * 0.85).max(WINDOW_MIN_WIDTH);
    let max_h = (f64::from(work_h) / s * 0.88).max(WINDOW_MIN_HEIGHT);
    let min_w = DEFAULT_MIN_WIDTH.min(max_w);
    let ww = (f64::from(doc_w) / s + 64.0).clamp(min_w, max_w);
    let wh = (f64::from(doc_h) / s + 160.0).clamp(WINDOW_MIN_HEIGHT, max_h);
    (ww, wh)
}

fn place_for_doc(window: &tauri::WebviewWindow, doc: &EditorDoc) {
    if let Some(monitor) = wm::monitor_under_cursor() {
        let (ww, wh) = compute_window_size(
            doc.width,
            doc.height,
            monitor.work_area.width,
            monitor.work_area.height,
            monitor.scale_factor,
        );
        let _ = wm::place_on_monitor(window, &monitor, ww, wh, wm::Anchor::Center);
    }
}

fn create_editor_window(app: &AppHandle) {
    match crate::webview_env::check(crate::webview_env::build_with_retry(|| {
        wm::framed_builder(app, WINDOW)
            .title(crate::i18n::localize("编辑图片 - ClipFlow"))
            .resizable(true)
            .transparent(true)
            .shadow(true)
            .min_inner_size(WINDOW_MIN_WIDTH, WINDOW_MIN_HEIGHT)
            .inner_size(960.0, 720.0)
            .build()
    })) {
        Ok(w) => {
            wm::apply_window_effects(app, &w);
            if let Some(doc) = current() {
                place_for_doc(&w, &doc);
            }
        }
        Err(err) => tracing::error!("创建编辑窗口失败：{err}"),
    }
}

/// 打开编辑窗口，返回文档 id。
pub fn open(app: &AppHandle, image: RgbaImage, screenshot_id: Option<i64>) -> AppResult<String> {
    let st = state(app);
    let id = uuid::Uuid::new_v4().simple().to_string()[..12].to_string();
    let image_id = format!("editor-{id}");
    let (w, h) = image.dimensions();
    st.images.remove_prefix("editor-");
    st.images.put(image_id.clone(), Arc::new(image));
    let doc = EditorDoc {
        id,
        image_id,
        width: w,
        height: h,
        screenshot_id,
    };
    *CURRENT.lock() = Some(doc.clone());
    let doc_id = doc.id.clone();

    let ui_app = app.clone();
    app.run_on_main_thread(move || {
        // 首次建窗等前端报到再显示，避免 WebView 初始化期白屏与尺寸跳闪
        crate::lifecycle::when_ready(&ui_app, WINDOW, create_editor_window, move |app, window| {
            let Some(latest) = current() else {
                return;
            };
            place_for_doc(&window, &latest);
            let _ = app.emit_to(WINDOW, events::EDITOR_OPEN, &latest);
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        });
    })?;
    Ok(doc_id)
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum EditorAction {
    Copy,
    Save,
    Pin,
    Ocr,
    Translate,
    Ai,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EditorCrop {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorFinish {
    pub doc_id: String,
    pub action: EditorAction,
    /// 标注层 PNG 左上角（图片像素坐标）
    pub annotation_at: Option<(i32, i32)>,
    /// 可选非破坏式裁切区域（图片像素坐标）：先合成标注，再按此区域裁切输出
    #[serde(default)]
    pub crop: Option<EditorCrop>,
}

fn apply_editor_crop(image: RgbaImage, crop: EditorCrop) -> RgbaImage {
    let (img_w, img_h) = image.dimensions();
    if img_w == 0 || img_h == 0 || crop.width == 0 || crop.height == 0 {
        return image;
    }
    let x = crop.x.min(img_w.saturating_sub(1));
    let y = crop.y.min(img_h.saturating_sub(1));
    let w = crop.width.min(img_w - x).max(1);
    let h = crop.height.min(img_h - y).max(1);
    if x == 0 && y == 0 && w == img_w && h == img_h {
        return image;
    }
    image::imageops::crop_imm(&image, x, y, w, h).to_image()
}

pub fn finish(app: &AppHandle, meta: EditorFinish, annotation_png: Vec<u8>) -> AppResult<()> {
    let doc = current()
        .filter(|d| d.id == meta.doc_id)
        .ok_or_else(|| AppError::msg("图片已关闭"))?;
    let st = state(app);
    let base = st
        .images
        .get(&doc.image_id)
        .ok_or_else(|| AppError::msg("图片已释放"))?;
    let mut image = (*base).clone();
    if let Some((x, y)) = meta.annotation_at.filter(|_| !annotation_png.is_empty()) {
        imaging::composite_png(&mut image, &annotation_png, i64::from(x), i64::from(y))?;
    }
    if let Some(crop) = meta.crop {
        image = apply_editor_crop(image, crop);
    }
    let settings = st.settings.read().capture.clone();
    match meta.action {
        EditorAction::Copy => {
            if image.height() > 8000 {
                // 超大图很多程序粘贴不了，提示一下但照样复制
                wm::toast(app, "info", "图片很长，部分程序可能无法粘贴，建议保存");
            }
            platform::clipboard_write(&ClipboardPayload::Image { image, png: None })?;
            wm::toast(app, "success", "已复制到剪贴板");
        }
        EditorAction::Save => {
            if let Some(path) = capture::ask_save_path(app, &settings)? {
                capture::write_image_file(&image, &path, &settings)?;
                wm::toast(app, "success", "已保存");
            }
        }
        EditorAction::Pin => {
            let monitor = wm::monitor_under_cursor().ok_or_else(|| AppError::msg("没有显示器"))?;
            let wa = monitor.work_area;
            let x = wa.x + (wa.width as i32 - image.width() as i32).max(0) / 2;
            let y = wa.y + (wa.height as i32 - image.height() as i32).max(0) / 2;
            pin::create(app, Arc::new(image), (x, y), monitor.scale_factor, None)?;
        }
        EditorAction::Ai => {
            let attached = crate::ai::store_image(app, Arc::new(image));
            crate::ai::open_window(
                app,
                crate::ai::AiContext {
                    images: vec![attached],
                    source: "capture".into(),
                    ..Default::default()
                },
            );
        }
        EditorAction::Ocr | EditorAction::Translate => {
            ocr::open_job(
                app,
                image,
                doc.screenshot_id,
                meta.action == EditorAction::Translate,
            )?;
        }
    }
    Ok(())
}

pub fn close(app: &AppHandle) {
    if let Some(doc) = CURRENT.lock().take() {
        state(app).images.remove(&doc.image_id);
    }
    if let Some(w) = app.get_webview_window(WINDOW) {
        let _ = w.hide();
    }
    // 窗口隐藏后重置前端文档，避免下次复用编辑窗时先闪现上一张图 1-2 帧
    let _ = app.emit_to(WINDOW, events::EDITOR_OPEN, Option::<EditorDoc>::None);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn narrow_portrait_image_opens_wide_enough_for_default_toolbar() {
        // 540×744 竖图在 1920×1032 @ 150% 屏上，默认宽度达到 780px 完整展示 20 键工具栏，高度受 88% 工作区钳制
        let (ww, wh) = compute_window_size(540, 744, 1920, 1032, 1.5);
        assert_eq!(ww, DEFAULT_MIN_WIDTH);
        assert!((wh - (1032.0 / 1.5 * 0.88)).abs() < 0.01);

        // 2560×1392 @ 150% 屏上高度空间充裕，宽度仍为 780px，高度按原图逻辑高度 + 160px 展开
        let (ww_2k, wh_2k) = compute_window_size(540, 744, 2560, 1392, 1.5);
        assert_eq!(ww_2k, DEFAULT_MIN_WIDTH);
        assert!((wh_2k - (744.0 / 1.5 + 160.0)).abs() < 0.01);
    }

    #[test]
    fn wide_image_and_small_monitor_stay_clamped_to_work_area() {
        // 宽图在 1920×1032 @ 150% 屏上受 85% 工作区宽度限制
        let (ww, _) = compute_window_size(2400, 900, 1920, 1032, 1.5);
        assert!((ww - (1920.0 / 1.5 * 0.85)).abs() < 0.01);

        // 极小屏（800×600 @ 100%）不超过可用宽度上限，由前端底栏等比缩放适配
        let (tiny_w, _) = compute_window_size(540, 744, 800, 600, 1.0);
        assert!((tiny_w - 680.0).abs() < 0.01);
    }

    #[test]
    fn editor_crop_clamps_to_image_bounds_safely() {
        let img = RgbaImage::from_fn(100, 80, |x, y| {
            image::Rgba([x as u8, y as u8, 255, 255])
        });
        let cropped = apply_editor_crop(
            img,
            EditorCrop {
                x: 60,
                y: 50,
                width: 90,
                height: 90,
            },
        );
        assert_eq!(cropped.dimensions(), (40, 30));
        assert_eq!(cropped.get_pixel(0, 0).0, [60, 50, 255, 255]);
    }
}
