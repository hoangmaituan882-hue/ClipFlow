//! 纯 Rust `256-bit dHash` 帧差去重与自动质量二分 JPEG 压缩引擎。
//!
//! 版权致谢：256-bit dHash 算法（17×16 灰度 Lanczos3 缩放 + 逐行相邻像素比较 + Hamming 距离去重）
//! 移植自 ScreenMemoDesktop (https://github.com/woijfwefw/ScreenMemoDesktop, AGPL-3.0)。

use std::io::Cursor;

use image::codecs::jpeg::JpegEncoder;
use image::imageops::{self, FilterType};
use image::{DynamicImage, RgbaImage};

use crate::error::{AppError, AppResult};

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

    /// 若与上一帧的 Hamming 距离超过阈值则返回 `Some(hash)` 并推进状态；静止画面返回 `None`。
    pub fn accept_if_changed(&mut self, img: &RgbaImage) -> Option<[u8; 32]> {
        let hash = compute_dhash256(img);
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
}
