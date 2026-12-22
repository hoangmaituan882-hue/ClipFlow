//! 视觉回溯隐私守卫与落盘前局部敏感信息自动涂黑。
//!
//! 版权致谢：浏览器无痕窗识别与截前/截后双检护栏思路参考
//! ScreenMemoDesktop (https://github.com/woijfwefw/ScreenMemoDesktop, AGPL-3.0)；
//! 落盘前银行卡 / API Key / 凭证局部涂黑策略参考 LUCI 视觉隐私设计。

use image::{Rgba, RgbaImage};
use serde::{Deserialize, Serialize};

use crate::platform::SysOcrLine;

pub use clipflow_core::privacy::{
    check_capture_allowed, detect_sensitive_kind, is_password_manager, is_private_session_window,
};
#[cfg(test)]
pub use clipflow_core::privacy::PrivacyBlockReason;

/// 归一化敏感涂黑框（0..100 百分比坐标，跨异构 DPI 严丝合缝）。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RedactionBox {
    pub x_pct: f64,
    pub y_pct: f64,
    pub w_pct: f64,
    pub h_pct: f64,
    pub kind: String,
}

/// 扫描 OCR 行，对包含 API Key / 银行卡号 / Bearer Token / JWT / URL 密码的画面区域在落盘前原地涂黑，
/// 返回 `(归一化坐标列表, 是否存在无法涂黑的敏感行)`（当敏感行缺失有效像素框时返回 `had_unmaskable = true`，
/// 供调用方保守判为脱敏检查失败、防止未涂黑落盘，Stage 6 专项复核 2）。
pub fn redact_sensitive_ocr_regions_checked(
    img: &mut RgbaImage,
    lines: &[SysOcrLine],
) -> (Vec<RedactionBox>, bool) {
    let (iw, ih) = (f64::from(img.width().max(1)), f64::from(img.height().max(1)));
    let mut boxes = Vec::new();
    let mut had_unmaskable = false;

    for line in lines {
        let Some(kind) = detect_sensitive_kind(&line.text) else {
            continue;
        };
        if !line.x.is_finite()
            || !line.y.is_finite()
            || !line.width.is_finite()
            || !line.height.is_finite()
            || line.width <= 0.0
            || line.height <= 0.0
        {
            had_unmaskable = true;
            continue;
        }
        let iw_f = f64::from(img.width());
        let ih_f = f64::from(img.height());
        // 与图像半开区间 [0, width) × [0, height) 求交；完全越界导致交集为空时上报 had_unmaskable，绝不钳制到边缘伪涂黑（Stage 6 B1-1）
        let inter_x0 = line.x.max(0.0);
        let inter_y0 = line.y.max(0.0);
        let inter_x1 = (line.x + line.width).min(iw_f);
        let inter_y1 = (line.y + line.height).min(ih_f);
        if inter_x1 <= inter_x0 || inter_y1 <= inter_y0 {
            had_unmaskable = true;
            continue;
        }
        let x0 = (inter_x0.floor() as u32).min(img.width());
        let y0 = (inter_y0.floor() as u32).min(img.height());
        let x1 = (inter_x1.ceil() as u32).min(img.width());
        let y1 = (inter_y1.ceil() as u32).min(img.height());
        if x1 <= x0 || y1 <= y0 {
            had_unmaskable = true;
            continue;
        }
        for py in y0..y1 {
            for px in x0..x1 {
                img.put_pixel(px, py, Rgba([18, 18, 22, 255]));
            }
        }
        boxes.push(RedactionBox {
            x_pct: (f64::from(x0) / iw) * 100.0,
            y_pct: (f64::from(y0) / ih) * 100.0,
            w_pct: (f64::from(x1 - x0) / iw) * 100.0,
            h_pct: (f64::from(y1 - y0) / ih) * 100.0,
            kind: kind.to_string(),
        });
    }

    (boxes, had_unmaskable)
}

/// 扫描 OCR 行并原地涂黑敏感区域（兼容旧调用方）。
#[allow(dead_code)]
pub fn redact_sensitive_ocr_regions(
    img: &mut RgbaImage,
    lines: &[SysOcrLine],
) -> Vec<RedactionBox> {
    redact_sensitive_ocr_regions_checked(img, lines).0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_password_managers_and_incognito() {
        assert_eq!(
            check_capture_allowed("1password.exe", "Vault", "capture", true),
            Err(PrivacyBlockReason::PasswordManager)
        );
        assert_eq!(
            check_capture_allowed("msedge.exe", "Search - [InPrivate] - Microsoft Edge", "capture", true),
            Err(PrivacyBlockReason::PrivateBrowserWindow)
        );
        assert!(check_capture_allowed("chrome.exe", "GitHub - Google Chrome", "capture", true).is_ok());
    }

    #[test]
    fn detects_api_keys_and_masks_pixels() {
        assert_eq!(detect_sensitive_kind("OPENAI_API_KEY=sk-proj-1234567890abcdef"), Some("api_key"));
        let mut img = RgbaImage::from_pixel(100, 100, Rgba([255, 255, 255, 255]));
        let boxes = redact_sensitive_ocr_regions(
            &mut img,
            &[SysOcrLine {
                text: "ghp_1234567890abcdef1234567890".into(),
                x: 10.0,
                y: 20.0,
                width: 40.0,
                height: 10.0,
            }],
        );
        assert_eq!(boxes.len(), 1);
        assert_eq!(img.get_pixel(15, 25).0, [18, 18, 22, 255]);
    }

    #[test]
    fn unmaskable_zero_area_sensitive_box_sets_flag() {
        // 零面积敏感框必须上报 had_unmaskable = true
        let mut img = RgbaImage::from_pixel(40, 40, Rgba([255, 255, 255, 255]));
        let (boxes, had_unmaskable) = redact_sensitive_ocr_regions_checked(
            &mut img,
            &[SysOcrLine {
                text: "ghp_1234567890abcdef1234567890".into(),
                x: 5.0,
                y: 5.0,
                width: 0.0,
                height: 0.0,
            }],
        );
        assert!(boxes.is_empty());
        assert!(had_unmaskable);
    }

    #[test]
    fn out_of_bounds_sensitive_box_sets_unmaskable_flag() {
        let mut img = RgbaImage::from_pixel(40, 40, Rgba([255, 255, 255, 255]));
        let (boxes, had_unmaskable) = redact_sensitive_ocr_regions_checked(
            &mut img,
            &[SysOcrLine {
                text: "ghp_1234567890abcdef1234567890".into(),
                x: 100.0,
                y: 100.0,
                width: 20.0,
                height: 10.0,
            }],
        );
        assert!(boxes.is_empty());
        assert!(had_unmaskable);
    }
}
