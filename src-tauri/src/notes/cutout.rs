//! 可选本地 ONNX 一键主体抠图（复用 `ort` 动态加载机制，模型按需下载，不增大安装包）：
//! - 模型已下载时：使用 `u2netp.onnx`（320×320 RGB 归一化输入）生成高精度主体 Alpha 蒙版；
//! - 模型未下载时：自动回退至纯 Rust 边界连通背景抠图算法（带羽化边缘），离线开箱可用。

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use image::{imageops::FilterType, DynamicImage, Rgba, RgbaImage};
use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::error::{AppError, AppResult};
use crate::events;
use crate::state::state;

const MODEL_FILE: &str = "u2netp.onnx";
const MODEL_URL: &str =
    "https://github.com/danielgatis/rembg/releases/download/v0.0.0/u2netp.onnx";
const MAX_MODEL_BYTES: u64 = 20 * 1024 * 1024;
const ONNX_INPUT_SIZE: u32 = 320;

static DOWNLOADING: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CutoutStatus {
    pub model_ready: bool,
    pub runtime_ready: bool,
    pub downloading: bool,
    pub model_size_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CutoutDownloadProgress {
    pub stage: String,
    pub downloaded: u64,
    pub total: u64,
}

fn runtime_lib_name() -> &'static str {
    if std::env::consts::OS == "macos" {
        "libonnxruntime.dylib"
    } else if std::env::consts::OS == "linux" {
        "libonnxruntime.so"
    } else {
        "onnxruntime.dll"
    }
}

pub fn model_dir(app: &AppHandle) -> PathBuf {
    state(app).paths.root().join("models").join("sticker-cutout")
}

pub fn model_path(app: &AppHandle) -> PathBuf {
    model_dir(app).join(MODEL_FILE)
}

/// 查找已下载的 ONNX Runtime 动态库（优先复用公式识别下载好的运行库）。
pub fn find_onnx_runtime(app: &AppHandle) -> Option<PathBuf> {
    let lib = runtime_lib_name();
    let root = state(app).paths.root().join("models");
    let candidates = [
        root.join("sticker-cutout").join(lib),
        root.join("latex").join(lib),
        root.join(lib),
    ];
    candidates.into_iter().find(|p| p.is_file())
}

pub fn status(app: &AppHandle) -> CutoutStatus {
    let mp = model_path(app);
    let model_size_bytes = std::fs::metadata(&mp).map(|m| m.len()).unwrap_or(0);
    let model_ready = model_size_bytes > 512 * 1024;
    let runtime_ready = find_onnx_runtime(app).is_some();
    CutoutStatus {
        model_ready,
        runtime_ready,
        downloading: DOWNLOADING.load(Ordering::Acquire),
        model_size_bytes,
    }
}

/// 按需下载轻量主体抠图模型 `u2netp.onnx`（~4.5 MB），原子写入并校验基本大小。
pub async fn download_model(app: &AppHandle) -> AppResult<CutoutStatus> {
    if DOWNLOADING.swap(true, Ordering::AcqRel) {
        return Err(AppError::msg("抠图模型正在下载中"));
    }
    let res = download_model_inner(app).await;
    DOWNLOADING.store(false, Ordering::Release);
    res?;
    Ok(status(app))
}

async fn download_model_inner(app: &AppHandle) -> AppResult<()> {
    let dir = model_dir(app);
    std::fs::create_dir_all(&dir)?;
    let target = dir.join(MODEL_FILE);
    let tmp = dir.join(format!("{MODEL_FILE}.part"));

    let _ = app.emit(
        events::NOTES_CUTOUT_DOWNLOAD,
        CutoutDownloadProgress {
            stage: "downloading".into(),
            downloaded: 0,
            total: 0,
        },
    );

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(180))
        .build()?;
    let resp = client.get(MODEL_URL).send().await?.error_for_status()?;
    let total = resp.content_length().unwrap_or(0);
    if total > MAX_MODEL_BYTES {
        return Err(AppError::msg("模型文件大小超出预期"));
    }
    let bytes = resp.bytes().await?;
    if bytes.len() < 512 * 1024 {
        return Err(AppError::msg("下载的模型文件不完整"));
    }
    std::fs::write(&tmp, &bytes)?;
    std::fs::rename(&tmp, &target)?;

    let _ = app.emit(
        events::NOTES_CUTOUT_DOWNLOAD,
        CutoutDownloadProgress {
            stage: "done".into(),
            downloaded: bytes.len() as u64,
            total: bytes.len() as u64,
        },
    );
    Ok(())
}

/// 对输入 RGBA 图像执行主体抠图：
/// 1. 若已安装 `u2netp.onnx` 与 ONNX Runtime，执行神经网络显著主体分割；
/// 2. 否则执行零依赖边界连通背景抠图（自动估计背景色 + 平滑边缘羽化）。
pub fn cutout_subject(app: Option<&AppHandle>, src: &RgbaImage) -> RgbaImage {
    if let Some(app_handle) = app {
        let mp = model_path(app_handle);
        if mp.is_file() {
            if let Some(rt_lib) = find_onnx_runtime(app_handle) {
                if let Ok(out) = run_onnx_cutout(&mp, &rt_lib, src) {
                    return out;
                }
            }
        }
    }
    fallback_border_cutout(src)
}

fn run_onnx_cutout(model_file: &Path, runtime_lib: &Path, src: &RgbaImage) -> AppResult<RgbaImage> {
    use ort::session::builder::GraphOptimizationLevel;
    use ort::session::Session;
    use ort::value::Tensor;

    let _ = ort::init_from(runtime_lib.to_string_lossy().as_ref())
        .map(|b| b.commit());

    let ort_err = |e: ort::Error| AppError::msg(e.to_string());
    let mut session = Session::builder()
        .map_err(|e| AppError::msg(e.to_string()))?
        .with_optimization_level(GraphOptimizationLevel::Level3)
        .map_err(|e| AppError::msg(e.to_string()))?
        .with_intra_threads(2)
        .map_err(|e| AppError::msg(e.to_string()))?
        .commit_from_file(model_file)
        .map_err(|e| AppError::msg(e.to_string()))?;

    let resized = DynamicImage::ImageRgba8(src.clone())
        .resize_exact(ONNX_INPUT_SIZE, ONNX_INPUT_SIZE, FilterType::Triangle)
        .to_rgb8();

    let side = ONNX_INPUT_SIZE as usize;
    let plane = side * side;
    let mut input = vec![0f32; 3 * plane];
    let mean = [0.485f32, 0.456, 0.406];
    let std_dev = [0.229f32, 0.224, 0.225];
    for (idx, px) in resized.pixels().enumerate() {
        input[idx] = (f32::from(px[0]) / 255.0 - mean[0]) / std_dev[0];
        input[plane + idx] = (f32::from(px[1]) / 255.0 - mean[1]) / std_dev[1];
        input[2 * plane + idx] = (f32::from(px[2]) / 255.0 - mean[2]) / std_dev[2];
    }

    let tensor = Tensor::from_array(([1usize, 3, side, side], input)).map_err(ort_err)?;
    let input_name = session
        .inputs()
        .first()
        .map(|i| i.name().to_string())
        .unwrap_or_else(|| "input.1".to_string());
    let outputs = session
        .run(ort::inputs![input_name.as_str() => tensor])
        .map_err(ort_err)?;
    let (_, raw_mask) = outputs[0].try_extract_tensor::<f32>().map_err(ort_err)?;
    if raw_mask.len() < plane {
        return Err(AppError::msg("ONNX 输出蒙版尺寸不匹配"));
    }

    let mut min_v = f32::INFINITY;
    let mut max_v = f32::NEG_INFINITY;
    for &v in &raw_mask[..plane] {
        if v < min_v {
            min_v = v;
        }
        if v > max_v {
            max_v = v;
        }
    }
    let span = (max_v - min_v).max(1e-5);
    let mut mask_img = image::GrayImage::new(ONNX_INPUT_SIZE, ONNX_INPUT_SIZE);
    for (idx, p) in mask_img.pixels_mut().enumerate() {
        let norm = ((raw_mask[idx] - min_v) / span).clamp(0.0, 1.0);
        // 柔和 S 曲线提纯主体边缘
        let clean = if norm < 0.14 {
            0.0
        } else if norm > 0.72 {
            1.0
        } else {
            (norm - 0.14) / (0.72 - 0.14)
        };
        p[0] = (clean * 255.0).round() as u8;
    }

    let up_mask = image::imageops::resize(&mask_img, src.width(), src.height(), FilterType::Triangle);
    let mut out = src.clone();
    for (dst_px, m_px) in out.pixels_mut().zip(up_mask.pixels()) {
        let alpha = ((u16::from(dst_px[3]) * u16::from(m_px[0])) / 255) as u8;
        dst_px[3] = alpha;
    }
    Ok(trim_transparent_padding(&out, 4))
}

/// 零依赖离线兜底抠图：从图像四边采样背景色，做边界连通泛洪去除纯色/浅渐变背景，并做 1px 边缘羽化。
pub fn fallback_border_cutout(src: &RgbaImage) -> RgbaImage {
    let (w, h) = src.dimensions();
    if w < 4 || h < 4 {
        return src.clone();
    }
    // 若原图本身已有足够透明像素，直接裁剪多余留白返回
    let already_alpha = src.pixels().filter(|p| p[3] < 20).count();
    if already_alpha * 10 > (w as usize * h as usize) {
        return trim_transparent_padding(src, 4);
    }

    let mut samples: Vec<[f32; 3]> = Vec::new();
    let step_x = (w / 16).max(1);
    let step_y = (h / 16).max(1);
    for x in (0..w).step_by(step_x as usize) {
        let top = src.get_pixel(x, 0);
        let bot = src.get_pixel(x, h - 1);
        samples.push([f32::from(top[0]), f32::from(top[1]), f32::from(top[2])]);
        samples.push([f32::from(bot[0]), f32::from(bot[1]), f32::from(bot[2])]);
    }
    for y in (0..h).step_by(step_y as usize) {
        let l = src.get_pixel(0, y);
        let r = src.get_pixel(w - 1, y);
        samples.push([f32::from(l[0]), f32::from(l[1]), f32::from(l[2])]);
        samples.push([f32::from(r[0]), f32::from(r[1]), f32::from(r[2])]);
    }

    let bg = median_rgb(&samples);
    let len = (w as usize) * (h as usize);
    let mut visited = vec![false; len];
    let mut is_bg = vec![false; len];
    let mut queue: VecDeque<(u32, u32)> = VecDeque::new();

    let color_dist = |p: &Rgba<u8>| -> f32 {
        let dr = f32::from(p[0]) - bg[0];
        let dg = f32::from(p[1]) - bg[1];
        let db = f32::from(p[2]) - bg[2];
        (dr * dr + dg * dg + db * db).sqrt()
    };

    const BG_THRESH: f32 = 46.0;
    const FEATHER_END: f32 = 72.0;

    let mut try_seed = |x: u32, y: u32| {
        let idx = (y as usize) * (w as usize) + (x as usize);
        if !visited[idx] && color_dist(src.get_pixel(x, y)) <= BG_THRESH {
            visited[idx] = true;
            is_bg[idx] = true;
            queue.push_back((x, y));
        }
    };
    for x in 0..w {
        try_seed(x, 0);
        try_seed(x, h - 1);
    }
    for y in 0..h {
        try_seed(0, y);
        try_seed(w - 1, y);
    }

    while let Some((x, y)) = queue.pop_front() {
        let cur = src.get_pixel(x, y);
        let neighbors = [
            x.checked_sub(1).map(|nx| (nx, y)),
            (x + 1 < w).then_some((x + 1, y)),
            y.checked_sub(1).map(|ny| (x, ny)),
            (y + 1 < h).then_some((x, y + 1)),
        ];
        for (nx, ny) in neighbors.into_iter().flatten() {
            let nidx = (ny as usize) * (w as usize) + (nx as usize);
            if visited[nidx] {
                continue;
            }
            let np = src.get_pixel(nx, ny);
            let d_bg = color_dist(np);
            let d_step = ((f32::from(np[0]) - f32::from(cur[0])).powi(2)
                + (f32::from(np[1]) - f32::from(cur[1])).powi(2)
                + (f32::from(np[2]) - f32::from(cur[2])).powi(2))
            .sqrt();
            if d_bg <= BG_THRESH || (d_bg <= FEATHER_END && d_step <= 18.0) {
                visited[nidx] = true;
                is_bg[nidx] = true;
                queue.push_back((nx, ny));
            }
        }
    }

    let mut out = src.clone();
    for y in 0..h {
        for x in 0..w {
            let idx = (y as usize) * (w as usize) + (x as usize);
            if is_bg[idx] {
                out.get_pixel_mut(x, y)[3] = 0;
            } else {
                // 紧邻背景的边界像素做柔化抗锯齿
                let touches_bg = (x > 0 && is_bg[idx - 1])
                    || (x + 1 < w && is_bg[idx + 1])
                    || (y > 0 && is_bg[idx - w as usize])
                    || (y + 1 < h && is_bg[idx + w as usize]);
                if touches_bg {
                    let px = out.get_pixel_mut(x, y);
                    let d = color_dist(px);
                    if d < FEATHER_END {
                        let ratio = ((d - BG_THRESH * 0.5) / (FEATHER_END - BG_THRESH * 0.5))
                            .clamp(0.18, 1.0);
                        px[3] = (f32::from(px[3]) * ratio).round() as u8;
                    }
                }
            }
        }
    }

    trim_transparent_padding(&out, 4)
}

fn median_rgb(samples: &[[f32; 3]]) -> [f32; 3] {
    if samples.is_empty() {
        return [255.0, 255.0, 255.0];
    }
    let mut out = [0.0f32; 3];
    for ch in 0..3 {
        let mut vals: Vec<f32> = samples.iter().map(|s| s[ch]).collect();
        vals.sort_by(|a, b| a.total_cmp(b));
        out[ch] = vals[vals.len() / 2];
    }
    out
}

pub fn trim_transparent_padding(img: &RgbaImage, pad: u32) -> RgbaImage {
    let (w, h) = img.dimensions();
    let (mut min_x, mut min_y, mut max_x, mut max_y) = (w, h, 0u32, 0u32);
    for (x, y, p) in img.enumerate_pixels() {
        if p[3] > 12 {
            min_x = min_x.min(x);
            min_y = min_y.min(y);
            max_x = max_x.max(x);
            max_y = max_y.max(y);
        }
    }
    if min_x > max_x || min_y > max_y {
        return img.clone();
    }
    let sx = min_x.saturating_sub(pad);
    let sy = min_y.saturating_sub(pad);
    let ex = (max_x + pad + 1).min(w);
    let ey = (max_y + pad + 1).min(h);
    image::imageops::crop_imm(img, sx, sy, ex - sx, ey - sy).to_image()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fallback_cutout_removes_solid_background_and_preserves_center_subject() {
        let mut img = RgbaImage::from_pixel(40, 40, Rgba([245, 245, 245, 255]));
        for y in 12..28 {
            for x in 12..28 {
                img.put_pixel(x, y, Rgba([196, 74, 61, 255]));
            }
        }
        let out = fallback_border_cutout(&img);
        // 裁剪了多余透明边距，中心主体完整不透明
        assert!(out.width() <= 26 && out.height() <= 26);
        let center = out.get_pixel(out.width() / 2, out.height() / 2);
        assert_eq!(center[3], 255);
        assert_eq!(out.get_pixel(0, 0)[3], 0);
    }
}
