//! 视觉回溯隐私守卫与落盘前局部敏感信息自动涂黑。
//!
//! 版权致谢：浏览器无痕窗识别与截前/截后双检护栏思路参考
//! ScreenMemoDesktop (https://github.com/woijfwefw/ScreenMemoDesktop, AGPL-3.0)；
//! 落盘前银行卡 / API Key / 凭证局部涂黑策略参考 LUCI 视觉隐私设计。

use image::{Rgba, RgbaImage};
use serde::{Deserialize, Serialize};

use crate::platform::SysOcrLine;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PrivacyBlockReason {
    PasswordManager,
    PrivateBrowserWindow,
    AppExcluded,
}

/// 密码管理器与敏感凭证软件黑名单（默认不落盘任何截图）。
const PASSWORD_MANAGERS: &[&str] = &[
    "1password.exe",
    "bitwarden.exe",
    "keepass.exe",
    "keepassxc.exe",
    "enpass.exe",
    "lastpass.exe",
    "dashlane.exe",
    "nordpass.exe",
    "protonpass.exe",
    "roboform.exe",
    "keychain",
    "credentialuibroker.exe",
];

/// 判断当前前台窗口是否应跳过截屏（截前与截后各调一次，杜绝竞态误拍）。
pub fn check_capture_allowed(
    exe_key: &str,
    window_title: &str,
    privacy_mode: &str,
    skip_private_windows: bool,
) -> Result<(), PrivacyBlockReason> {
    if privacy_mode != "capture" {
        return Err(PrivacyBlockReason::AppExcluded);
    }

    let exe = exe_key.trim().to_ascii_lowercase();
    if PASSWORD_MANAGERS.iter().any(|p| exe == *p || exe.contains(p)) {
        return Err(PrivacyBlockReason::PasswordManager);
    }

    if skip_private_windows && is_private_window_title(window_title) {
        return Err(PrivacyBlockReason::PrivateBrowserWindow);
    }

    Ok(())
}

/// 精准识别 Edge `[InPrivate]`、Chrome/Brave/Arc 无痕/隐身与 Firefox Private Browsing 标题。
pub fn is_private_window_title(title: &str) -> bool {
    let t = title.trim();
    if t.is_empty() {
        return false;
    }
    let lower = t.to_ascii_lowercase();
    const MARKERS: &[&str] = &[
        "[inprivate]",
        "[in private]",
        "(incognito)",
        "- incognito",
        "（无痕）",
        "(无痕)",
        "- 无痕",
        "无痕浏览",
        "隐身窗口",
        "private browsing",
        "inprivate browsing",
        "プライベート ブラウズ",
        "シークレット",
    ];
    MARKERS.iter().any(|m| lower.contains(m))
}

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

/// 扫描 OCR 行，对包含 API Key / 银行卡号 / Bearer Token / 密码标签的画面区域在落盘前原地涂黑，
/// 返回归一化坐标列表（写入 `sr_frames.redactions_json`）。
pub fn redact_sensitive_ocr_regions(
    img: &mut RgbaImage,
    lines: &[SysOcrLine],
) -> Vec<RedactionBox> {
    let (iw, ih) = (f64::from(img.width().max(1)), f64::from(img.height().max(1)));
    let mut boxes = Vec::new();

    for line in lines {
        let Some(kind) = detect_sensitive_kind(&line.text) else {
            continue;
        };
        let x0 = (line.x.floor().max(0.0) as u32).min(img.width().saturating_sub(1));
        let y0 = (line.y.floor().max(0.0) as u32).min(img.height().saturating_sub(1));
        let x1 = ((line.x + line.width).ceil().max(0.0) as u32).min(img.width());
        let y1 = ((line.y + line.height).ceil().max(0.0) as u32).min(img.height());
        if x1 <= x0 || y1 <= y0 {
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

    boxes
}

/// 检测单行文本是否包含高风险凭证（API Key / Token / 银行卡 / 私钥）。
pub fn detect_sensitive_kind(text: &str) -> Option<&'static str> {
    let trimmed = text.trim();
    if trimmed.len() < 8 {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();

    // 1. 常见云服务与大模型 API Key / Token 前缀
    const KEY_PREFIXES: &[&str] = &[
        "sk-",
        "sk_live_",
        "sk_test_",
        "ghp_",
        "gho_",
        "github_pat_",
        "aiza",
        "akia",
        "xoxb-",
        "xoxp-",
        "glpat-",
        "bearer eyj",
        "begin rsa private key",
        "begin openssh private key",
    ];
    if KEY_PREFIXES.iter().any(|p| lower.contains(p)) {
        return Some("api_key");
    }

    // 2. 连续或空格/短横分隔的 16-19 位银行卡号
    let digits: String = trimmed.chars().filter(|c| c.is_ascii_digit()).collect();
    if (16..=19).contains(&digits.len()) && luhn_valid(&digits) {
        return Some("card_number");
    }

    None
}

fn luhn_valid(digits: &str) -> bool {
    let mut sum = 0u32;
    let mut alt = false;
    for ch in digits.chars().rev() {
        let Some(mut d) = ch.to_digit(10) else {
            return false;
        };
        if alt {
            d *= 2;
            if d > 9 {
                d -= 9;
            }
        }
        sum += d;
        alt = !alt;
    }
    sum > 0 && sum % 10 == 0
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
}
