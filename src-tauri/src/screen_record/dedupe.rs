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

/// 计算一帧画面的 17×16 网格平均亮度（栈上 `[u8; 272]`，零堆分配、零整图克隆）。
///
/// 对每个网格采用最多 8×8 分层等距采样直接读取 `&RgbaImage` 原始切片并用 BT.601 定点公式求灰度：
/// `(77 * R + 150 * G + 29 * B) >> 8`。小图（宽 < 17 或高 < 16）自动退化为最近邻/全像素覆盖，永不越界或溢出。
pub fn compute_luma_grid_17x16(img: &RgbaImage) -> [u8; 272] {
    let mut grid = [0u8; 272];
    let w = img.width() as usize;
    let h = img.height() as usize;
    if w == 0 || h == 0 {
        return grid;
    }
    let raw = img.as_raw();
    let row_stride = w.saturating_mul(4);

    for row in 0..16usize {
        let y0 = (row * h) / 16;
        let y1 = (((row + 1) * h) / 16).max(y0 + 1).min(h);
        let cell_h = y1 - y0;
        let sy_count = cell_h.min(8);

        for col in 0..17usize {
            let x0 = (col * w) / 17;
            let x1 = (((col + 1) * w) / 17).max(x0 + 1).min(w);
            let cell_w = x1 - x0;
            let sx_count = cell_w.min(8);

            let mut sum: u32 = 0;
            let mut count: u32 = 0;
            for sy in 0..sy_count {
                let y = y0 + (sy * cell_h + cell_h / (2 * sy_count)) / sy_count;
                let y_clamped = y.min(h - 1);
                let row_off = y_clamped * row_stride;
                for sx in 0..sx_count {
                    let x = x0 + (sx * cell_w + cell_w / (2 * sx_count)) / sx_count;
                    let x_clamped = x.min(w - 1);
                    let off = row_off + x_clamped * 4;
                    if let Some(px) = raw.get(off..off + 3) {
                        let luma = (77u32 * u32::from(px[0])
                            + 150u32 * u32::from(px[1])
                            + 29u32 * u32::from(px[2]))
                            >> 8;
                        sum += luma;
                        count += 1;
                    }
                }
            }
            grid[row * 17 + col] = if count > 0 { (sum / count) as u8 } else { 0 };
        }
    }
    grid
}

fn dhash_from_grid(grid: &[u8; 272]) -> [u8; 32] {
    let mut hash = [0u8; 32];
    for row in 0..16usize {
        let base = row * 17;
        for col in 0..16usize {
            let left = grid[base + col];
            let right = grid[base + col + 1];
            if left < right {
                let bit = row * 16 + col;
                hash[bit >> 3] |= 1u8 << (bit & 7);
            }
        }
    }
    hash
}

/// 计算一帧画面的 256-bit dHash（32 字节）：零拷贝 17×16 分层网格灰度 → 16×16 水平差分比较。
#[cfg(test)]
pub fn compute_dhash256(img: &RgbaImage) -> [u8; 32] {
    let grid = compute_luma_grid_17x16(img);
    dhash_from_grid(&grid)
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

/// 候选帧指纹：先 `evaluate()` 判定变化，待真正落盘入库成功后再 `commit()` 推进基线，
/// 避免 OCR 失败、脱敏跳帧或权限撤回污染上一帧基线导致后续有效画面被误判为重复。
#[derive(Clone, Copy, Debug)]
pub struct FrameFingerprint {
    pub hash: [u8; 32],
    grid: [u8; 272],
}

pub struct FrameDeduper {
    previous: Option<FrameFingerprint>,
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

    /// 仅评估当前帧相对已提交基线是否发生显著变化，不提前修改 `previous`。
    /// - `threshold == 0`（关闭去重）时每帧均返回 `Some`；
    /// - 除整体 256-bit dHash Hamming 距离外，额外检测局部网格显著亮度变化，避免小弹窗/局部文字翻页漏抓。
    pub fn evaluate(&self, img: &RgbaImage) -> Option<FrameFingerprint> {
        let grid = compute_luma_grid_17x16(img);
        let hash = dhash_from_grid(&grid);
        let fp = FrameFingerprint { hash, grid };
        if self.threshold == 0 {
            return Some(fp);
        }
        let changed = match self.previous {
            None => true,
            Some(prev) => {
                if hamming_distance(&prev.hash, &hash) > self.threshold {
                    true
                } else {
                    // 局部变化补偿：小弹窗/通知/侧边栏翻页往往只改少数网格
                    let (delta_min, min_cells) = if self.threshold <= 6 {
                        (32u8, 2usize)
                    } else if self.threshold >= 24 {
                        (64u8, 4usize)
                    } else {
                        (48u8, 3usize)
                    };
                    let mut changed_cells = 0usize;
                    for i in 0..272 {
                        if prev.grid[i].abs_diff(grid[i]) >= delta_min {
                            changed_cells += 1;
                            if changed_cells >= min_cells {
                                break;
                            }
                        }
                    }
                    changed_cells >= min_cells
                }
            }
        };
        changed.then_some(fp)
    }

    /// 仅在帧已成功持久化后调用，推进去重基线。
    pub fn commit(&mut self, fp: FrameFingerprint) {
        self.previous = Some(fp);
    }

    /// 若与上一帧相比发生变化则返回 `Some(hash)` 并推进状态；静止画面返回 `None`。
    /// 当 `threshold == 0`（关闭去重）时每帧均保留。
    #[cfg(test)]
    pub fn accept_if_changed(&mut self, img: &RgbaImage) -> Option<[u8; 32]> {
        let fp = self.evaluate(img)?;
        self.commit(fp);
        Some(fp.hash)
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

    #[test]
    fn zero_copy_dhash_handles_degenerate_and_small_dimensions() {
        let empty = RgbaImage::new(0, 0);
        assert_eq!(compute_dhash256(&empty), [0u8; 32]);

        let tiny = RgbaImage::from_pixel(1, 1, Rgba([200, 100, 50, 255]));
        assert_eq!(compute_dhash256(&tiny), [0u8; 32]);

        let mut small = RgbaImage::new(9, 7);
        for y in 0..7 {
            for x in 0..9 {
                small.put_pixel(x, y, Rgba([(x * 28) as u8, (y * 32) as u8, 80, 255]));
            }
        }
        let h = compute_dhash256(&small);
        assert_ne!(h, [0u8; 32]);
    }

    #[test]
    fn evaluate_does_not_mutate_baseline_until_commit_and_catches_small_popup() {
        let base = RgbaImage::from_pixel(1920, 1080, Rgba([24, 28, 36, 255]));
        let mut with_popup = base.clone();
        // 角落弹出 360x220 亮色通知弹窗（仅占全屏 ~3.8% 面积）
        for y in 780..1000 {
            for x in 1500..1860 {
                with_popup.put_pixel(x, y, Rgba([245, 247, 250, 255]));
            }
        }

        let mut deduper = FrameDeduper::new(dedupe_threshold_for("balanced"));
        let fp1 = deduper.evaluate(&base).unwrap();
        // 未 commit 前再次 evaluate 相同帧仍应放行（说明未提前污染基线）
        assert!(deduper.evaluate(&base).is_some());
        deduper.commit(fp1);
        // commit 后静止帧被去重
        assert!(deduper.evaluate(&base).is_none());
        // 小弹窗帧被局部网格亮度变化捕获
        let fp2 = deduper.evaluate(&with_popup);
        assert!(fp2.is_some(), "small bright popup should not be dropped");
    }

    #[test]
    fn bench_zero_copy_dhash_4k_vs_legacy_lanczos3() {
        let mut img = RgbaImage::new(3840, 2160);
        let raw = img.as_mut();
        for (idx, chunk) in raw.chunks_exact_mut(4).enumerate() {
            let x = (idx % 3840) as u8;
            let y = ((idx / 3840) % 256) as u8;
            chunk[0] = x.wrapping_add(y);
            chunk[1] = x ^ y;
            chunk[2] = y.wrapping_mul(3);
            chunk[3] = 255;
        }

        let t0 = std::time::Instant::now();
        let h_fast = compute_dhash256(&img);
        let fast_us = t0.elapsed().as_micros();

        let t1 = std::time::Instant::now();
        let gray = DynamicImage::ImageRgba8(img.clone()).into_luma8();
        let resized = imageops::resize(&gray, 17, 16, FilterType::Lanczos3);
        let mut h_legacy = [0u8; 32];
        for row in 0..16u32 {
            for col in 0..16u32 {
                if resized.get_pixel(col, row).0[0] < resized.get_pixel(col + 1, row).0[0] {
                    let bit = (row * 16 + col) as usize;
                    h_legacy[bit >> 3] |= 1u8 << (bit & 7);
                }
            }
        }
        let legacy_us = t1.elapsed().as_micros();
        let dist = hamming_distance(&h_fast, &h_legacy);
        eprintln!(
            "[A2 bench 4K] zero_copy={fast_us}us, legacy_lanczos3={legacy_us}us, speedup={:.1}x, hamming_vs_legacy={dist}",
            (legacy_us as f64) / (fast_us.max(1) as f64)
        );
        assert_ne!(h_fast, [0u8; 32]);
        assert!(fast_us < legacy_us, "zero-copy dHash should beat Lanczos3 on 4K");
    }
}
