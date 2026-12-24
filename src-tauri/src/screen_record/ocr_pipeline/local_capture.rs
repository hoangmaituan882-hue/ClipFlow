//! 本地 OCR 置信度模型、引擎降级链、本地像素脱敏与抓帧同步识字。

use image::RgbaImage;
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::error::{AppError, AppResult};
use crate::ocr::{self, siliconflow, OcrResult};
use crate::platform;
use crate::screen_record::{ai_health, privacy_guard};
use crate::state::state;
use crate::storage::screen_record::SrFrameItem;

use super::*;


#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OcrEngineTier {
    /// 硅基流动专用 OCR 大模型（DeepSeek-OCR / PaddleOCR-VL / GLM-OCR 等）
    SiliconFlowSpecial,
    /// 硅基流动通用视觉大模型（Qwen-VL / GLM-V 等）
    SiliconFlowVlm,
    /// 自定义视觉模型（Ollama VL / OpenAI 兼容 / Anthropic 等）
    CustomVlm,
    /// 本地高精度 PaddleOCR
    Paddle,
    /// 本地轻量 RapidOCR
    Rapid,
    /// 系统原生 OCR（Windows.Media.Ocr / macOS Vision）
    System,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrQueueStats {
    pub pending: usize,
    pub running: bool,
    pub upgraded_today: u32,
    pub daily_cap: u32,
    pub active_frame_id: Option<i64>,
    pub last_engine: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReocrFrameResult {
    pub frame: SrFrameItem,
    pub engine_used: String,
    pub engine_label: String,
    pub confidence: Option<f64>,
    pub degraded: bool,
    pub elapsed_ms: u64,
    pub fallback_reason: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RedactionCheckState {
    /// 已完成本地识别并确认无敏感凭证
    CheckedClean,
    /// 已完成本地识别并涂黑敏感区域
    Redacted,
    /// 开启自动涂黑但本地识别失败/不可用，无法确认画面已脱敏
    CheckFailed,
    /// 用户未开启自动涂黑
    Disabled,
}

pub struct LocalCaptureOcr {
    pub text: String,
    pub engine_id: String,
    pub confidence: Option<f64>,
    pub degraded: bool,
    /// 至少有一个本地 OCR 引擎成功执行识别（即使画面本身无文字也为 `true`；全部引擎失败/不可用时为 `false`，P0-2）
    pub ocr_succeeded: bool,
    pub redactions_json: Option<String>,
    pub redaction_state: RedactionCheckState,
    /// 脱敏过滤后的归一化行坐标（供简洁模式原图 `MatchMark` 黄框高亮；敏感行一律剔除）
    pub blocks: Vec<crate::screen_record::simple_mode::FrameOcrBox>,
}

/// 根据引擎规范 ID 判断其能力层级。
pub fn tier_for_engine_id(engine_id: &str) -> OcrEngineTier {
    let lower = engine_id.trim().to_ascii_lowercase();
    if lower.starts_with("siliconflow") {
        if lower.contains("deepseek-ocr")
            || lower.contains("paddleocr-vl")
            || lower.contains("glm-ocr")
            || lower == "siliconflow"
        {
            OcrEngineTier::SiliconFlowSpecial
        } else {
            OcrEngineTier::SiliconFlowVlm
        }
    } else if lower.starts_with("custom_vlm") {
        OcrEngineTier::CustomVlm
    } else if lower.starts_with("paddle") {
        OcrEngineTier::Paddle
    } else if lower.starts_with("rapid") {
        OcrEngineTier::Rapid
    } else {
        OcrEngineTier::System
    }
}

pub fn engine_group_label(engine_id: &str) -> &'static str {
    match tier_for_engine_id(engine_id) {
        OcrEngineTier::SiliconFlowSpecial | OcrEngineTier::SiliconFlowVlm => "硅基流动大模型 OCR",
        OcrEngineTier::CustomVlm => "自定义视觉 OCR",
        OcrEngineTier::Paddle => "本地 PaddleOCR",
        OcrEngineTier::Rapid => "本地 RapidOCR",
        OcrEngineTier::System => "系统自带 OCR",
    }
}

pub fn friendly_engine_label(engine_id: &str) -> String {
    if let Some(model) = engine_id.strip_prefix("siliconflow:") {
        return format!("硅基流动 · {}", siliconflow::short_model_name(model));
    }
    if let Some(spec) = engine_id.strip_prefix("custom_vlm:") {
        return format!("视觉模型 · {}", siliconflow::short_model_name(spec));
    }
    match engine_id.trim().to_ascii_lowercase().as_str() {
        "siliconflow" => "硅基流动 OCR".into(),
        "custom_vlm" => "自定义视觉 OCR".into(),
        "paddle" => "PaddleOCR".into(),
        "rapid" => "RapidOCR".into(),
        _ => "系统 OCR".into(),
    }
}

/// 透明、可解释的综合可信度算法（返回 `None` 表示无文字画面，不误判为低可信）。
///
/// 设计原则：
/// - 硅基流动专用 OCR / 视觉大模型具备语义纠错与版面理解，基础能力先验最高（0.92–0.96）；
/// - 本地 PaddleOCR（0.86）与 RapidOCR（0.80）融合其逐块识别得分；
/// - 系统 OCR（0.68）不信任 Windows API 固定返回的 1.0，完全以文本结构与碎片率校正；
/// - 对高碎片单字行（常见于系统 OCR 拆碎中文 UI）与乱码/控制字符施加真实惩罚。
pub fn compute_ocr_confidence(
    tier: OcrEngineTier,
    blocks_avg_score: Option<f64>,
    text: &str,
) -> Option<f64> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }

    let base_prior: f64 = match tier {
        OcrEngineTier::SiliconFlowSpecial => 0.96,
        OcrEngineTier::SiliconFlowVlm => 0.92,
        OcrEngineTier::CustomVlm => 0.91,
        OcrEngineTier::Paddle => match blocks_avg_score {
            Some(s) if s > 0.0 => 0.55 * 0.86 + 0.45 * s.clamp(0.2, 0.99),
            _ => 0.86,
        },
        OcrEngineTier::Rapid => match blocks_avg_score {
            Some(s) if s > 0.0 => 0.55 * 0.80 + 0.45 * s.clamp(0.2, 0.99),
            _ => 0.80,
        },
        OcrEngineTier::System => 0.68,
    };

    let lines: Vec<&str> = trimmed
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    let total_lines = lines.len().max(1);
    let total_chars: usize = lines.iter().map(|l| l.chars().count()).sum();
    if total_chars == 0 {
        return None;
    }

    let short_frag_lines = lines.iter().filter(|l| l.chars().count() <= 2).count();
    let frag_ratio = short_frag_lines as f64 / total_lines as f64;
    let avg_line_len = total_chars as f64 / total_lines as f64;

    let mut bad_chars = 0usize;
    let mut valid_chars = 0usize;
    for ch in trimmed.chars() {
        if ch.is_whitespace() {
            continue;
        }
        if ch == '\u{FFFD}' || ch.is_control() {
            bad_chars += 1;
        } else if ch.is_alphanumeric() || is_cjk(ch) {
            valid_chars += 1;
        }
    }
    let non_ws = trimmed.chars().filter(|c| !c.is_whitespace()).count().max(1);
    let bad_ratio = bad_chars as f64 / non_ws as f64;
    let valid_ratio = valid_chars as f64 / non_ws as f64;

    let mut multiplier: f64 = 1.0;

    // 碎片行惩罚（大量 1–2 字孤立短行是系统 OCR 典型硬伤）
    if total_lines >= 6 && frag_ratio > 0.42 {
        multiplier -= ((frag_ratio - 0.42) * 0.42).min(0.24);
    }
    // 乱码与低有效字符率惩罚
    if bad_ratio > 0.01 {
        multiplier -= (bad_ratio * 2.0).min(0.30);
    }
    if valid_ratio < 0.45 && total_chars >= 12 {
        multiplier -= ((0.45 - valid_ratio) * 0.45).min(0.18);
    }
    // 结构完整连贯行轻度加权
    if avg_line_len >= 7.0 && valid_ratio >= 0.72 && frag_ratio < 0.25 {
        multiplier += 0.025;
    }

    let score = (base_prior * multiplier.clamp(0.55, 1.03)).clamp(0.15, 0.99);
    Some((score * 100.0).round() / 100.0)
}

fn is_cjk(ch: char) -> bool {
    matches!(
        ch as u32,
        0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0x3040..=0x30FF | 0xAC00..=0xD7AF
    )
}

pub(super) fn effective_siliconflow_model_from_settings(st: &crate::settings::Settings) -> String {
    let sr_m = st.screen_record.ocr_siliconflow_model.trim();
    if !sr_m.is_empty() {
        return sr_m.to_string();
    }
    let main_m = st.ocr.siliconflow_model.trim();
    if !main_m.is_empty() {
        return main_m.to_string();
    }
    siliconflow::DEFAULT_MODEL.to_string()
}

pub fn effective_siliconflow_model(app: &AppHandle) -> String {
    effective_siliconflow_model_from_settings(&state(app).settings())
}

/// 统一判断当前设置是否允许任意屏幕时间 OCR 路径调用远程/云端视觉引擎（B1 / D2）。
/// 要求：全局非离线 + 用户显式开启 `allow_cloud_ocr` + 升级模式属于已声明的云端模式（空值或未知模式一律拒绝）。
pub fn cloud_ocr_allowed_for_cfg(
    allow_cloud_ocr: bool,
    upgrade_mode: &str,
    offline_mode: bool,
) -> bool {
    if offline_mode || !allow_cloud_ocr {
        return false;
    }
    matches!(
        upgrade_mode.trim().to_ascii_lowercase().as_str(),
        "background_slow" | "smart_low_conf" | "manual"
    )
}

pub fn is_cloud_ocr_allowed(app: &AppHandle) -> bool {
    let s = state(app).settings();
    cloud_ocr_allowed_for_cfg(
        s.screen_record.allow_cloud_ocr,
        &s.screen_record.ocr_upgrade_mode,
        s.general.offline_mode,
    )
}

/// 后台自动/队列云端 OCR 专用授权判断（P0-2）：仅允许 `background_slow` / `smart_low_conf`，
/// 绝不允许 `manual` 模式下已出队的后台任务继续上传。
pub fn background_cloud_ocr_allowed_for_cfg(
    allow_cloud_ocr: bool,
    upgrade_mode: &str,
    offline_mode: bool,
) -> bool {
    if offline_mode || !allow_cloud_ocr {
        return false;
    }
    matches!(
        upgrade_mode.trim().to_ascii_lowercase().as_str(),
        "background_slow" | "smart_low_conf"
    )
}

pub(super) fn best_local_engine(app: &AppHandle) -> String {
    let eng = ocr::status(app);
    if eng.paddle {
        "paddle".into()
    } else if eng.rapid && eng.avx {
        "rapid".into()
    } else {
        "system".into()
    }
}

/// 解析屏幕时间当前生效的首选 OCR 引擎。
/// 在 `local_only` 或全局离线模式下，统一收口为本地引擎链，不允许返回远程引擎。
pub fn resolved_primary_engine(app: &AppHandle) -> String {
    let cfg = state(app).settings().screen_record;
    let cloud_allowed = is_cloud_ocr_allowed(app);
    let pref = cfg.ocr_primary_engine.trim().to_ascii_lowercase();
    match pref.as_str() {
        "siliconflow" | "custom_vlm" => {
            if cloud_allowed {
                pref
            } else {
                best_local_engine(app)
            }
        }
        "paddle" | "rapid" | "system" => pref,
        _ => {
            let eng = ocr::status(app);
            if cloud_allowed && eng.siliconflow {
                "siliconflow".into()
            } else {
                best_local_engine(app)
            }
        }
    }
}

pub fn is_cloud_or_vlm_engine(engine_id: &str) -> bool {
    matches!(engine_id, "siliconflow" | "custom_vlm")
}

/// 计算去重后的完整有序降级链：`[首选引擎, ...后备引擎]`。
/// 当不允许云端 OCR 时自动过滤远程节点，保证仅本地模式不会通过降级链外发图片。
pub fn effective_chain(app: &AppHandle) -> Vec<String> {
    let cfg = state(app).settings().screen_record;
    let cloud_allowed = is_cloud_ocr_allowed(app);
    let primary = resolved_primary_engine(app);
    let mut chain = vec![primary];
    if cfg.ocr_auto_fallback {
        let fallback_src = if cfg.ocr_fallback_chain.is_empty() {
            vec!["paddle".into(), "rapid".into(), "system".into()]
        } else {
            cfg.ocr_fallback_chain
        };
        for item in fallback_src {
            let clean = item.trim().to_ascii_lowercase();
            let valid = matches!(
                clean.as_str(),
                "siliconflow" | "custom_vlm" | "paddle" | "rapid" | "system"
            );
            if valid
                && (cloud_allowed || !is_cloud_or_vlm_engine(&clean))
                && !chain.contains(&clean)
            {
                chain.push(clean);
            }
        }
        if !chain.contains(&"system".to_string()) {
            chain.push("system".into());
        }
    }
    chain
}

pub(super) fn local_chain(app: &AppHandle) -> Vec<String> {
    let mut locals: Vec<String> = effective_chain(app)
        .into_iter()
        .filter(|e| matches!(e.as_str(), "paddle" | "rapid" | "system"))
        .collect();
    if locals.is_empty() {
        locals.push("system".into());
    }
    locals
}

pub(super) fn ocr_result_to_platform_lines(res: &OcrResult) -> Vec<platform::SysOcrLine> {
    res.blocks
        .iter()
        .map(|b| {
            let xs = [b.quad[0][0], b.quad[1][0], b.quad[2][0], b.quad[3][0]];
            let ys = [b.quad[0][1], b.quad[1][1], b.quad[2][1], b.quad[3][1]];
            // 保留非有限坐标与零面积/越界退化框（绝不伪造 .max(1.0)），使 redact_sensitive_ocr_regions_checked 触发 had_unmaskable -> CheckFailed（Stage 6 B1）
            if xs.iter().chain(ys.iter()).any(|v| !v.is_finite()) {
                return platform::SysOcrLine {
                    text: b.text.clone(),
                    x: f64::NAN,
                    y: f64::NAN,
                    width: 0.0,
                    height: 0.0,
                };
            }
            let min_x = xs.into_iter().fold(f64::INFINITY, f64::min);
            let max_x = xs.into_iter().fold(f64::NEG_INFINITY, f64::max);
            let min_y = ys.into_iter().fold(f64::INFINITY, f64::min);
            let max_y = ys.into_iter().fold(f64::NEG_INFINITY, f64::max);
            let raw_w = (max_x - min_x).max(0.0);
            let raw_h = (max_y - min_y).max(0.0);
            let clamped_x0 = min_x.max(0.0);
            let clamped_y0 = min_y.max(0.0);
            let clamped_x1 = max_x.max(0.0);
            let clamped_y1 = max_y.max(0.0);
            platform::SysOcrLine {
                text: b.text.clone(),
                x: clamped_x0,
                y: clamped_y0,
                width: if raw_w <= 0.0 {
                    0.0
                } else {
                    (clamped_x1 - clamped_x0).max(0.0)
                },
                height: if raw_h <= 0.0 {
                    0.0
                } else {
                    (clamped_y1 - clamped_y0).max(0.0)
                },
            }
        })
        .collect()
}

pub(super) fn avg_block_score(res: &OcrResult) -> Option<f64> {
    if res.blocks.is_empty() {
        return None;
    }
    let sum: f64 = res.blocks.iter().map(|b| b.score).sum();
    Some(sum / res.blocks.len() as f64)
}

pub(super) fn filter_sensitive_text(raw: &str) -> String {
    raw.lines()
        .filter(|line| privacy_guard::detect_sensitive_kind(line).is_none())
        .collect::<Vec<_>>()
        .join("\n")
}

/// 提取经过敏感词过滤的归一化 OCR 行坐标（用于搜索结果原图 `MatchMark` 黄框精准高亮）。
pub(super) fn extract_safe_ocr_blocks(
    res: &OcrResult,
    img_w: u32,
    img_h: u32,
) -> Vec<crate::screen_record::simple_mode::FrameOcrBox> {
    if res.blocks.is_empty() || img_w == 0 || img_h == 0 {
        return Vec::new();
    }
    let iw = f64::from(img_w);
    let ih = f64::from(img_h);
    let lines = ocr_result_to_platform_lines(res);
    let mut out = Vec::new();
    for line in lines {
        let trimmed = line.text.trim();
        if trimmed.is_empty() || privacy_guard::detect_sensitive_kind(trimmed).is_some() {
            continue;
        }
        if !line.x.is_finite()
            || !line.y.is_finite()
            || !line.width.is_finite()
            || !line.height.is_finite()
            || line.width <= 1.0
            || line.height <= 1.0
        {
            continue;
        }
        let nx = (line.x / iw).clamp(0.0, 1.0) as f32;
        let ny = (line.y / ih).clamp(0.0, 1.0) as f32;
        let nw = (line.width / iw).clamp(0.0, 1.0 - nx as f64) as f32;
        let nh = (line.height / ih).clamp(0.0, 1.0 - ny as f64) as f32;
        if nw <= 0.002 || nh <= 0.002 {
            continue;
        }
        let text: String = trimmed.chars().take(160).collect();
        out.push(crate::screen_record::simple_mode::FrameOcrBox {
            t: text,
            b: [
                (nx * 10000.0).round() / 10000.0,
                (ny * 10000.0).round() / 10000.0,
                (nw * 10000.0).round() / 10000.0,
                (nh * 10000.0).round() / 10000.0,
            ],
        });
        if out.len() >= 180 {
            break;
        }
    }
    out
}

/// 本地脱敏与像素涂黑统一评估（供 `run_local_capture_ocr` 与专项安全测试共用，Stage 6 专项复核 2）：
/// - 若存在零面积/越界敏感框，或单个 block 未命中但合并后的 `raw_text`/`plain_text` 检出敏感凭证（跨块拆分），
///   一律保守判为 `CheckFailed`，防止未涂黑原图落盘或进入云端队列。
pub(crate) fn evaluate_local_redaction_and_mask(
    image: &mut RgbaImage,
    res: &OcrResult,
    auto_redact: bool,
) -> (Option<String>, RedactionCheckState) {
    if !auto_redact {
        return (None, RedactionCheckState::Disabled);
    }
    let raw_any = if !res.raw_text.trim().is_empty() {
        res.raw_text.as_str()
    } else {
        res.plain_text.as_str()
    };
    let merged_has_sensitive = raw_any
        .lines()
        .any(|l| privacy_guard::detect_sensitive_kind(l).is_some());

    if !res.blocks.is_empty() {
        let lines = ocr_result_to_platform_lines(res);
        let (boxes, had_unmaskable) =
            privacy_guard::redact_sensitive_ocr_regions_checked(image, &lines);
        if had_unmaskable {
            return (None, RedactionCheckState::CheckFailed);
        }
        if !boxes.is_empty() {
            return (serde_json::to_string(&boxes).ok(), RedactionCheckState::Redacted);
        }
        if merged_has_sensitive {
            // 凭证跨多个 OCR block 拆分导致逐块未涂黑：保守判为检查失败，宁可跳帧也不落盘未涂黑图像
            return (None, RedactionCheckState::CheckFailed);
        }
        // 用 `"[]"` 明确记录已完成本地脱敏检查且无敏感区域，与未检查/关闭脱敏的 `NULL` 可证明区分（I3）
        return (Some("[]".to_string()), RedactionCheckState::CheckedClean);
    }

    if merged_has_sensitive {
        // 识别出了敏感文本但缺少坐标框，无法完成局部涂黑：保守判为检查失败
        (None, RedactionCheckState::CheckFailed)
    } else {
        (Some("[]".to_string()), RedactionCheckState::CheckedClean)
    }
}

/// 抓帧主循环同步调用的本地快速 OCR + 敏感凭证像素涂黑通道（绝不触网、绝不阻塞 1s 截屏）。
pub fn run_local_capture_ocr(
    app: &AppHandle,
    image: &mut RgbaImage,
    auto_redact: bool,
) -> LocalCaptureOcr {
    run_local_capture_ocr_with_override(app, image, auto_redact, None)
}

pub(crate) fn run_local_capture_ocr_with_override(
    app: &AppHandle,
    image: &mut RgbaImage,
    auto_redact: bool,
    preferred_local_override: Option<&str>,
) -> LocalCaptureOcr {
    let primary = resolved_primary_engine(app);
    let cfg = state(app).settings().screen_record;
    let eng_status = ocr::status(app);
    let mut locals = local_chain(app);
    if let Some(ov) = preferred_local_override
        .map(str::trim)
        .filter(|s| matches!(*s, "paddle" | "rapid" | "system"))
    {
        locals.retain(|x| x != ov);
        locals.insert(0, ov.to_string());
    }

    let mut chosen_res: Option<(String, OcrResult)> = None;
    for local_id in &locals {
        let ready = match local_id.as_str() {
            "paddle" => eng_status.paddle,
            "rapid" => eng_status.rapid && eng_status.avx,
            "system" => true,
            _ => false,
        };
        if !ready {
            continue;
        }
        if let Ok(res) = ocr::recognize_single_local(app, image, local_id) {
            chosen_res = Some((local_id.clone(), res));
            break;
        }
    }

    let Some((used_id, res)) = chosen_res else {
        return LocalCaptureOcr {
            text: String::new(),
            engine_id: "system".into(),
            confidence: None,
            degraded: true,
            ocr_succeeded: false,
            redactions_json: None,
            redaction_state: if auto_redact {
                RedactionCheckState::CheckFailed
            } else {
                RedactionCheckState::Disabled
            },
            blocks: Vec::new(),
        };
    };

    let (redactions_json, redaction_state) =
        evaluate_local_redaction_and_mask(image, &res, auto_redact);

    let text = if !res.raw_text.trim().is_empty() {
        filter_sensitive_text(&res.raw_text)
    } else {
        filter_sensitive_text(&res.plain_text)
    };
    let blocks = extract_safe_ocr_blocks(&res, image.width(), image.height());
    let tier = tier_for_engine_id(&used_id);
    let confidence = compute_ocr_confidence(tier, avg_block_score(&res), &text);

    // 若用户主选了某个本地引擎但实际落到后备引擎，或主选云端但当前离线/冷却中，记为已降级
    let degraded = if is_cloud_or_vlm_engine(&primary) {
        cfg.ocr_upgrade_mode != "local_only"
            && (state(app).settings.read().general.offline_mode
                || ai_health::cloud_ocr_cooldown().is_some())
    } else {
        used_id != primary
    };

    LocalCaptureOcr {
        text,
        engine_id: used_id,
        confidence,
        degraded,
        ocr_succeeded: true,
        redactions_json,
        redaction_state,
        blocks,
    }
}

/// 执行单次云端 / 自定义视觉大模型 OCR（用于手动按需重识别；同样在每次 HTTP 尝试前复核离线态与云 OCR 授权，B1）。
pub(super) async fn run_cloud_or_vlm_ocr(
    app: &AppHandle,
    engine_id: &str,
    model_override: Option<&str>,
    image: &RgbaImage,
) -> AppResult<(String, String, Option<f64>)> {
    let prepared = prepare_cloud_or_vlm_ocr_target(app, engine_id, model_override, image)?;
    let app_gate = app.clone();
    dispatch_prepared_cloud_ocr_manual(prepared, move |_| {
        let s = state(&app_gate).settings();
        if s.general.offline_mode
            || !cloud_ocr_allowed_for_cfg(
                s.screen_record.allow_cloud_ocr,
                &s.screen_record.ocr_upgrade_mode,
                s.general.offline_mode,
            )
        {
            return Err(AppError::msg("云端 OCR 授权已关闭或已切换至离线模式，已中止发送"));
        }
        Ok(())
    })
    .await
}
