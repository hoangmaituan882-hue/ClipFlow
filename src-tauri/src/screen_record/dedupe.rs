//! 纯 Rust `256-bit dHash` 帧差去重与多格式（WebP 无损 / PNG / JPEG 目标体积二分）图像编码引擎。
//!
//! 版权致谢：256-bit dHash 算法（17×16 灰度 Lanczos3 缩放 + 逐行相邻像素比较 + Hamming 距离去重）
//! 移植自 ScreenMemoDesktop (https://github.com/woijfwefw/ScreenMemoDesktop, AGPL-3.0)。

use std::io::Cursor;

use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::{CompressionType, FilterType as PngFilterType, PngEncoder};
use image::codecs::webp::WebPEncoder;
use image::imageops::{self, FilterType};
use image::{ColorType, DynamicImage, ImageEncoder, RgbaImage};

use crate::error::{AppError, AppResult};

/// 将设置里的去重档位映射为 256-bit dHash 汉明距离阈值（0 表示关闭去重）。
pub fn dedupe_threshold_for(sensitivity: &str) -> u32 {
    match sensitivity.trim().to_ascii_lowercase().as_str() {
        "off" | "none" => 0,
        "loose" | "low" => 6,
        "strict" | "high" => 24,
        _ => 12,
    }
}

/// 计算一帧画面的 256-bit dHash（32 字节）：去 Alpha 灰度 → 17×16 Lanczos3 → 16×16 水平差分比较。
pub fn compute_dhash256(img: &RgbaImage) -> [u8; 32] {
    let gray = DynamicImage::ImageRgba8(img.clone()).into_luma8();
    let resized = imageops::resize(&gray, 17, 16, FilterType::Lanczos3);
    let mut hash = [0u8; 32];
    for row in 0..16u32 {
        for col in 0..16u32 {
            let left = resized.get_pixel(col, row).0[0];
            let right = resized.get_pixel(col + 1, row).0[0];
            if left < right {
                let bit = (row * 16 + col) as usize;
                hash[bit >> 3] |= 1u8 << (bit & 7);
            }
        }
    }
    hash
}

pub fn dhash_to_hex(hash: &[u8; 32]) -> String {
    let mut out = String::with_capacity(64);
    for b in hash {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn hamming_distance(a: &[u8; 32], b: &[u8; 32]) -> u32 {
    let mut dist = 0u32;
    for i in 0..32 {
        dist += (a[i] ^ b[i]).count_ones();
    }
    dist
}

pub struct FrameDeduper {
    previous: Option<[u8; 32]>,
    threshold: u32,
}

impl FrameDeduper {
    pub fn new(threshold: u32) -> Self {
        Self {
            previous: None,
            threshold,
        }
    }

    pub fn set_threshold(&mut self, threshold: u32) {
        self.threshold = threshold;
    }

    /// 若与上一帧的 Hamming 距离超过阈值则返回 `Some(hash)` 并推进状态；静止画面返回 `None`。
    /// 当 `threshold == 0`（关闭去重）时每帧均保留。
    pub fn accept_if_changed(&mut self, img: &RgbaImage) -> Option<[u8; 32]> {
        let hash = compute_dhash256(img);
        if self.threshold == 0 {
            self.previous = Some(hash);
            return Some(hash);
        }
        let changed = match self.previous {
            None => true,
            Some(prev) => hamming_distance(&prev, &hash) > self.threshold,
        };
        if changed {
            self.previous = Some(hash);
            Some(hash)
        } else {
            None
        }
    }
}

/// 按设置编码截屏图像：
/// - 开启目标体积（`target_size_enabled && target_kb > 0`）时走 JPEG 二分压到目标 KB；
/// - 否则保留原生分辨率，按 `format`（`webp` 无损 / `png` 无损 / `jpeg` 86%）输出，返回 `(字节, 扩展名)`。
pub fn encode_frame_image(
    img: &RgbaImage,
    format: &str,
    target_size_enabled: bool,
    target_kb: u32,
) -> AppResult<(Vec<u8>, &'static str)> {
    if target_size_enabled && target_kb > 0 {
        let bytes = encode_jpeg_target_kb(img, target_kb)?;
        return Ok((bytes, "jpg"));
    }

    match format.trim().to_ascii_lowercase().as_str() {
        "png" => {
            let mut buf = Vec::with_capacity(256 * 1024);
            let enc = PngEncoder::new_with_quality(
                Cursor::new(&mut buf),
                CompressionType::Fast,
                PngFilterType::Adaptive,
            );
            enc.write_image(img.as_raw(), img.width(), img.height(), ColorType::Rgba8.into())
                .map_err(|e| AppError::msg(format!("PNG 编码失败：{e}")))?;
            Ok((buf, "png"))
        }
        "jpeg" | "jpg" => {
            let rgb = DynamicImage::ImageRgba8(img.clone()).into_rgb8();
            let mut buf = Vec::with_capacity(128 * 1024);
            let mut enc = JpegEncoder::new_with_quality(Cursor::new(&mut buf), 86);
            enc.encode_image(&rgb)
                .map_err(|e| AppError::msg(format!("JPEG 编码失败：{e}")))?;
            Ok((buf, "jpg"))
        }
        _ => {
            // 默认 WebP 无损原图（体积约为 PNG 的一半，文字与代码边缘锐利无伪影）
            let mut buf = Vec::with_capacity(192 * 1024);
            let enc = WebPEncoder::new_lossless(Cursor::new(&mut buf));
            enc.encode(img.as_raw(), img.width(), img.height(), ColorType::Rgba8.into())
                .map_err(|e| AppError::msg(format!("WebP 编码失败：{e}")))?;
            Ok((buf, "webp"))
        }
    }
}

/// 压缩并按每帧目标 KB 上限做 JPEG 质量二分搜索（`target_kb == 0` 表示不限体积，默认品质 82）。
pub fn encode_jpeg_target_kb(img: &RgbaImage, target_kb: u32) -> AppResult<Vec<u8>> {
    // 超过 1920 宽时温和等比缩放以控内存与磁盘占用，保持文字清晰可读
    let rgb = if img.width() > 1920 {
        let new_h = ((img.height() as f64) * (1920.0 / img.width() as f64)).round().max(1.0) as u32;
        let scaled = imageops::resize(img, 1920, new_h, FilterType::Triangle);
        DynamicImage::ImageRgba8(scaled).into_rgb8()
    } else {
        DynamicImage::ImageRgba8(img.clone()).into_rgb8()
    };

    let encode_q = |q: u8| -> AppResult<Vec<u8>> {
        let mut buf = Vec::with_capacity(64 * 1024);
        let mut enc = JpegEncoder::new_with_quality(Cursor::new(&mut buf), q);
        enc.encode_image(&rgb)
            .map_err(|e| AppError::msg(format!("JPEG 编码失败：{e}")))?;
        Ok(buf)
    };

    if target_kb == 0 {
        return encode_q(82);
    }

    let max_bytes = (target_kb as usize).saturating_mul(1024);
    let mut lo: u8 = 28;
    let mut hi: u8 = 90;
    let mut best: Option<Vec<u8>> = None;

    // 最多 5 次二分即可把文件大小压到目标 KB 附近且画质最优
    for _ in 0..5 {
        let mid = lo + (hi - lo) / 2;
        let bytes = encode_q(mid)?;
        if bytes.len() <= max_bytes {
            best = Some(bytes);
            if mid >= hi {
                break;
            }
            lo = mid.saturating_add(1);
        } else {
            if mid <= lo {
                if best.is_none() {
                    best = Some(bytes);
                }
                break;
            }
            hi = mid.saturating_sub(1);
        }
    }

    match best {
        Some(b) => Ok(b),
        None => encode_q(lo),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    #[test]
    fn identical_frames_are_deduped_and_distinct_frames_pass() {
        let mut img_a = RgbaImage::new(64, 64);
        for y in 0..64 {
            for x in 0..64 {
                img_a.put_pixel(x, y, Rgba([(x * 4) as u8, (y * 4) as u8, 128, 255]));
            }
        }
        let mut img_b = RgbaImage::new(64, 64);
        for y in 0..64 {
            for x in 0..64 {
                img_b.put_pixel(x, y, Rgba([(255 - x * 4) as u8, 40, (y * 3) as u8, 255]));
            }
        }

        let mut deduper = FrameDeduper::new(12);
        assert!(deduper.accept_if_changed(&img_a).is_some());
        assert!(deduper.accept_if_changed(&img_a).is_none());
        assert!(deduper.accept_if_changed(&img_b).is_some());
    }

    #[test]
    fn jpeg_target_kb_binary_search_converges() {
        let mut img = RgbaImage::new(640, 360);
        for y in 0..360 {
            for x in 0..640 {
                img.put_pixel(x, y, Rgba([(x % 255) as u8, (y % 255) as u8, ((x ^ y) % 255) as u8, 255]));
            }
        }
        let bytes = encode_jpeg_target_kb(&img, 24).unwrap();
        assert!(bytes.len() <= 28 * 1024, "got {} bytes", bytes.len());
    }

    #[test]
    fn dedupe_off_accepts_identical_frames_and_sensitivity_maps_correctly() {
        assert_eq!(dedupe_threshold_for("off"), 0);
        assert_eq!(dedupe_threshold_for("loose"), 6);
        assert_eq!(dedupe_threshold_for("balanced"), 12);
        assert_eq!(dedupe_threshold_for("strict"), 24);

        let img = RgbaImage::new(48, 48);
        let mut deduper = FrameDeduper::new(dedupe_threshold_for("off"));
        assert!(deduper.accept_if_changed(&img).is_some());
        assert!(deduper.accept_if_changed(&img).is_some());
    }

    #[test]
    fn encode_frame_image_supports_webp_png_jpeg_and_target_kb() {
        let mut img = RgbaImage::new(160, 100);
        for y in 0..100 {
            for x in 0..160 {
                img.put_pixel(x, y, Rgba([(x * 2) as u8, (y * 2) as u8, 180, 255]));
            }
        }
        let (webp, ext_w) = encode_frame_image(&img, "webp", false, 240).unwrap();
        assert_eq!(ext_w, "webp");
        assert_eq!(&webp[0..4], b"RIFF");

        let (png, ext_p) = encode_frame_image(&img, "png", false, 240).unwrap();
        assert_eq!(ext_p, "png");
        assert_eq!(&png[0..4], b"\x89PNG");

        let (jpg, ext_j) = encode_frame_image(&img, "jpeg", false, 240).unwrap();
        assert_eq!(ext_j, "jpg");
        assert_eq!(&jpg[0..2], &[0xFF, 0xD8]);

        let (capped, ext_c) = encode_frame_image(&img, "webp", true, 32).unwrap();
        assert_eq!(ext_c, "jpg");
        assert!(capped.len() <= 36 * 1024);
    }
}
