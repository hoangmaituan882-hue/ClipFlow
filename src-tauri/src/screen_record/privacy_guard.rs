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

/// 判断进程名是否属于密码管理器或系统凭据界面。
pub fn is_password_manager(exe_key: &str) -> bool {
    let exe = exe_key.trim().to_ascii_lowercase();
    !exe.is_empty() && PASSWORD_MANAGERS.iter().any(|p| exe == *p || exe.contains(p))
}

/// 判断当前前台窗口是否属于隐私窗口（开启 `skip_private_windows` 时覆盖密码管理器与浏览器无痕窗）。
/// 按 D1 策略：命中隐私窗口时不记录会话、标题、域名与截图，也不向灵动岛暴露明文窗口信息。
pub fn is_private_session_window(
    exe_key: &str,
    window_title: &str,
    skip_private_windows: bool,
) -> bool {
    skip_private_windows
        && (is_password_manager(exe_key) || is_private_window_title(window_title))
}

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

    if is_password_manager(exe_key) {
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
        " - inprivate",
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

fn is_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')
}

/// 在整行文本中查找以指定前缀起始于词边界、且紧跟至少 `min_tail` 个凭证字符的 Token。
fn has_prefixed_token(haystack: &str, prefix: &str, min_tail: usize, case_sensitive: bool) -> bool {
    let hay_bytes = haystack.as_bytes();
    let pat_bytes = prefix.as_bytes();
    if pat_bytes.is_empty() || hay_bytes.len() < pat_bytes.len() + min_tail {
        return false;
    }
    for start in 0..=(hay_bytes.len() - pat_bytes.len()) {
        // 要求前缀位于字符串开头或非字母数字边界（避免 `task-` / `disk-` / `mask-` 等普通词误匹配 `sk-`）
        if start > 0 && hay_bytes[start - 1].is_ascii_alphanumeric() {
            continue;
        }
        let matched = if case_sensitive {
            &hay_bytes[start..start + pat_bytes.len()] == pat_bytes
        } else {
            hay_bytes[start..start + pat_bytes.len()].eq_ignore_ascii_case(pat_bytes)
        };
        if !matched {
            continue;
        }
        let mut tail_len = 0usize;
        let mut idx = start + pat_bytes.len();
        while idx < hay_bytes.len() && is_token_char(hay_bytes[idx]) {
            tail_len += 1;
            idx += 1;
        }
        if tail_len >= min_tail {
            return true;
        }
    }
    false
}

/// 在单行中扫描连续（允许空格/短横分隔）的 16–19 位并通过 Luhn 校验的银行卡号，
/// 避免同行附带日期/价格数字时整行拼接导致漏检或误检。
fn has_luhn_card_number(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if !bytes[i].is_ascii_digit() {
            i += 1;
            continue;
        }
        let mut run = String::new();
        let mut j = i;
        while j < bytes.len() {
            let b = bytes[j];
            if b.is_ascii_digit() {
                run.push(b as char);
                j += 1;
            } else if matches!(b, b' ' | b'-')
                && j + 1 < bytes.len()
                && bytes[j + 1].is_ascii_digit()
            {
                j += 1;
            } else {
                break;
            }
        }
        if (16..=19).contains(&run.len()) && luhn_valid(&run) {
            return true;
        }
        i = j.max(i + 1);
    }
    false
}

/// 检测独立 JWT（3 段 Base64URL，头与载荷均以 `eyJ` 开头且具备合理长度，无需 `Bearer ` 前缀；Stage 6 专项复核 2）。
fn has_jwt_token(text: &str) -> bool {
    let bytes = text.as_bytes();
    let is_b64url = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-');
    let mut i = 0usize;
    while i + 30 <= bytes.len() {
        if &bytes[i..i + 3] == b"eyJ"
            && (i == 0 || !bytes[i - 1].is_ascii_alphanumeric())
        {
            let mut p = i + 3;
            while p < bytes.len() && is_b64url(bytes[p]) {
                p += 1;
            }
            let seg1_len = p - i;
            if seg1_len >= 10 && p + 4 < bytes.len() && &bytes[p..p + 4] == b".eyJ" {
                let s2 = p + 1;
                let mut q = s2 + 3;
                while q < bytes.len() && is_b64url(bytes[q]) {
                    q += 1;
                }
                let seg2_len = q - s2;
                if seg2_len >= 10 && q + 9 <= bytes.len() && bytes[q] == b'.' {
                    let s3 = q + 1;
                    let mut r = s3;
                    while r < bytes.len() && is_b64url(bytes[r]) {
                        r += 1;
                    }
                    if r - s3 >= 8 {
                        return true;
                    }
                }
            }
        }
        i += 1;
    }
    false
}

/// 检测含内嵌密码/令牌的协议 URL（如 `postgres://user:pass@host`、`redis://:pass@host`、`https://user:token@host`；Stage 6 专项复核 2）。
fn has_url_credentials(text: &str) -> bool {
    const SCHEMES: &[&str] = &[
        "https://",
        "http://",
        "postgres://",
        "postgresql://",
        "mysql://",
        "mongodb://",
        "mongodb+srv://",
        "redis://",
        "rediss://",
        "amqp://",
        "amqps://",
        "ftp://",
        "sftp://",
    ];
    let lower = text.to_ascii_lowercase();
    for scheme in SCHEMES {
        let mut search_from = 0usize;
        while let Some(rel) = lower[search_from..].find(scheme) {
            let auth_start = search_from + rel + scheme.len();
            let tail = &text[auth_start..];
            let authority_end = tail
                .find(|c: char| c.is_whitespace() || matches!(c, '/' | '?' | '#' | '"' | '\'' | ')' | '>' | ']'))
                .unwrap_or(tail.len());
            let authority = &tail[..authority_end];
            if let Some(at_pos) = authority.rfind('@') {
                let userinfo = &authority[..at_pos];
                let host = &authority[at_pos + 1..];
                if !host.is_empty() {
                    if let Some(colon_pos) = userinfo.find(':') {
                        let pass = &userinfo[colon_pos + 1..];
                        if pass.len() >= 4 {
                            return true;
                        }
                    }
                }
            }
            search_from = auth_start;
        }
    }
    false
}

/// 检测单行文本是否包含高风险凭证（API Key / Token / JWT / URL 密码 / 银行卡 / 私钥）。
pub fn detect_sensitive_kind(text: &str) -> Option<&'static str> {
    let trimmed = text.trim();
    if trimmed.len() < 8 {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();

    // 1. PEM 私钥 / Bearer JWT 标记
    const PHRASE_MARKERS: &[&str] = &[
        "bearer eyj",
        "begin rsa private key",
        "begin openssh private key",
        "begin private key",
        "begin ec private key",
        "begin dsa private key",
        "begin encrypted private key",
        "begin pgp private key block",
    ];
    if PHRASE_MARKERS.iter().any(|p| lower.contains(p)) {
        return Some("api_key");
    }

    // 2. 常见云服务与大模型 API Key / Token 前缀（必须命中词边界 + 足够长度的凭证体，杜绝 task-/disk-/mask- 误杀）
    const BOUNDARY_KEY_SPECS: &[(&str, usize, bool)] = &[
        ("sk-ant-", 12, false),
        ("sk-proj-", 12, false),
        ("sk_live_", 10, false),
        ("sk_test_", 10, false),
        ("rk_live_", 10, false),
        ("rk_test_", 10, false),
        ("sk-", 16, false),
        ("ghp_", 16, false),
        ("gho_", 16, false),
        ("ghs_", 16, false),
        ("ghu_", 16, false),
        ("ghr_", 16, false),
        ("github_pat_", 16, false),
        ("glpat-", 12, false),
        ("xoxb-", 12, false),
        ("xoxp-", 12, false),
        ("hf_", 20, true),
        ("npm_", 20, true),
        ("pypi-", 20, false),
        ("AIza", 20, true),
        ("AKIA", 16, true),
        ("ASIA", 16, true),
    ];
    if BOUNDARY_KEY_SPECS
        .iter()
        .any(|(prefix, min_tail, cs)| has_prefixed_token(trimmed, prefix, *min_tail, *cs))
    {
        return Some("api_key");
    }

    // 3. 独立 JWT 或带密码协议 URL
    if has_jwt_token(trimmed) || has_url_credentials(trimmed) {
        return Some("api_key");
    }

    // 4. 连续或空格/短横分隔的 16-19 位银行卡号
    if has_luhn_card_number(trimmed) {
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

    #[test]
    fn ordinary_words_with_sk_dash_are_not_falsely_redacted() {
        for benign in [
            "task-runner-worker-1234567890",
            "disk-space-usage-threshold",
            "mask-image: linear-gradient(black, transparent);",
            "desk-lamp-brightness-control",
            "flask-sqlalchemy-migration-script",
            "ask-memory-question-handler",
            "aizawa-sensei-note-12345678901234567890",
        ] {
            assert_eq!(
                detect_sensitive_kind(benign),
                None,
                "should not redact benign text: {benign}"
            );
        }
        assert_eq!(
            detect_sensitive_kind("API_KEY=sk-1234567890abcdef1234"),
            Some("api_key")
        );
        assert_eq!(
            detect_sensitive_kind("Card: 4532 0151 1283 0366 exp 12/28"),
            Some("card_number")
        );
        assert!(is_private_session_window("1password.exe", "Vault", true));
        assert!(is_private_session_window(
            "msedge.exe",
            "Page - [InPrivate]",
            true
        ));
        assert!(!is_private_session_window("1password.exe", "Vault", false));
    }

    #[test]
    fn stage6_sec2_detects_standalone_jwt_url_creds_and_cloud_tokens_without_benign_false_positives() {
        // 高风险凭证必须检出
        for sensitive in [
            "token=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
            "DATABASE_URL=postgres://admin:S3cr3tPass@prod-db.internal:5432/app",
            "redis://:myRedisSecret@127.0.0.1:6379/0",
            "AWS_ACCESS_KEY_ID=ASIAIOSFODNN7EXAMPLE",
            "ghs_1234567890abcdef1234567890",
            "hf_AbCdEfGhIjKlMnOpQrStUvWxYz",
            "npm_1234567890abcdef1234567890",
            "-----BEGIN ENCRYPTED PRIVATE KEY-----",
        ] {
            assert_eq!(
                detect_sensitive_kind(sensitive),
                Some("api_key"),
                "must detect sensitive credential: {sensitive}"
            );
        }

        // 普通开发文本/无密码 URL 绝不误杀
        for benign in [
            "https://github.com/org/repo/issues/123",
            "mailto:alice@example.com",
            "ssh://git@github.com/org/repo.git",
            "postgres://localhost:5432/dev_db",
            "const ASIA_TIMEZONE = 'Asia/Shanghai';",
            "hf_cache_dir = './models'",
            "npm_config_registry=https://registry.npmjs.org/",
        ] {
            assert_eq!(
                detect_sensitive_kind(benign),
                None,
                "must not falsely redact benign line: {benign}"
            );
        }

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
}
