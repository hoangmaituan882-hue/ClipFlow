//! 屏幕时间多引擎 OCR 管线：可信度模型 + 有序降级链 + 隐私优先本地脱敏 + 后台单并发限速大模型补全队列。
//!
//! 关键工程边界：
//! 1. 抓帧主循环绝不阻塞网络：同步阶段仅执行本地快速通道，完成敏感信息局部涂黑与基准 FTS5 索引；
//! 2. 先本地像素涂黑再上云：后台大模型 OCR 仅读取落盘脱敏后的图片，且离线模式 / 非 `capture` 隐私应用严格跳过；
//! 3. 互联网 API 限流保护：单并发队列 + 最小间隔（默认 10s）+ 每日上限（默认 600 帧）+ 429 指数退避熔断。

use std::collections::{HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use chrono::{Local, TimeZone};
use image::RgbaImage;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use crate::ai::{self, CustomStreamOptions, Prepared};
use crate::error::{AppError, AppResult};
use crate::events;
use crate::ocr::{self, siliconflow, OcrResult};
use crate::platform;
use crate::screen_record::{ai_health, capture_worker, dedupe, privacy_guard, storage_stats};
use crate::state::state;
use crate::storage::now_ms;
use crate::storage::screen_record::{self as repo, SrFrameItem};

const MAX_QUEUE_LEN: usize = 120;
const CLOUD_OCR_TIMEOUT: Duration = Duration::from_secs(45);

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
    pub blocks: Vec<super::simple_mode::FrameOcrBox>,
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

fn effective_siliconflow_model_from_settings(st: &crate::settings::Settings) -> String {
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

fn best_local_engine(app: &AppHandle) -> String {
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

fn local_chain(app: &AppHandle) -> Vec<String> {
    let mut locals: Vec<String> = effective_chain(app)
        .into_iter()
        .filter(|e| matches!(e.as_str(), "paddle" | "rapid" | "system"))
        .collect();
    if locals.is_empty() {
        locals.push("system".into());
    }
    locals
}

fn ocr_result_to_platform_lines(res: &OcrResult) -> Vec<platform::SysOcrLine> {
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

fn avg_block_score(res: &OcrResult) -> Option<f64> {
    if res.blocks.is_empty() {
        return None;
    }
    let sum: f64 = res.blocks.iter().map(|b| b.score).sum();
    Some(sum / res.blocks.len() as f64)
}

fn filter_sensitive_text(raw: &str) -> String {
    raw.lines()
        .filter(|line| privacy_guard::detect_sensitive_kind(line).is_none())
        .collect::<Vec<_>>()
        .join("\n")
}

/// 提取经过敏感词过滤的归一化 OCR 行坐标（用于搜索结果原图 `MatchMark` 黄框精准高亮）。
fn extract_safe_ocr_blocks(
    res: &OcrResult,
    img_w: u32,
    img_h: u32,
) -> Vec<super::simple_mode::FrameOcrBox> {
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
        out.push(super::simple_mode::FrameOcrBox {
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
async fn run_cloud_or_vlm_ocr(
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

/// 已在本地完成服务商精确解析、密钥读取、HTTP 客户端构造与图片编码的云端 OCR 目标（B1 / B2）。
/// 后续通过最终门禁后直接发出 HTTP 请求，不再获取 DB 锁或重新编码图片。
pub(crate) enum PreparedCloudOcrTarget {
    SiliconFlow {
        canonical: String,
        target_fingerprint: String,
        client: reqwest::Client,
        url: String,
        api_key: String,
        model: String,
        data_url: String,
    },
    CustomAnthropic {
        canonical: String,
        target_fingerprint: String,
        prepared: ai::PreparedExplicitStream,
        img_b64: String,
    },
    CustomOpenAi {
        canonical: String,
        target_fingerprint: String,
        client: reqwest::Client,
        url: String,
        api_key: String,
        model: String,
        data_url: String,
    },
}

impl PreparedCloudOcrTarget {
    pub(crate) fn target_fingerprint(&self) -> &str {
        match self {
            Self::SiliconFlow { target_fingerprint, .. }
            | Self::CustomAnthropic { target_fingerprint, .. }
            | Self::CustomOpenAi { target_fingerprint, .. } => target_fingerprint,
        }
    }
}

/// 纯内存实时评估后台云端 OCR 最终门禁（B1-A）：
/// 基于单次 `Settings` 快照与取消标志完成全部判断，绝不调用 `ocr::status`、`availability` 或任何密钥读库，
/// 彻底消除默认 `auto` 引擎在最终门禁内重新获取 DB 锁导致的撤权/离线/取消竞态窗口。
pub(crate) fn evaluate_live_ocr_gate_in_memory(
    st: &crate::settings::Settings,
    stopped: bool,
    prepared_primary: &str,
) -> LiveOcrGate {
    let offline = st.general.offline_mode;
    let allowed = !stopped
        && background_cloud_ocr_allowed_for_cfg(
            st.screen_record.allow_cloud_ocr,
            &st.screen_record.ocr_upgrade_mode,
            offline,
        );
    let pref = st.screen_record.ocr_primary_engine.trim().to_ascii_lowercase();
    let live_primary = if !allowed {
        "local".to_string()
    } else {
        match pref.as_str() {
            "siliconflow" => "siliconflow".to_string(),
            "custom_vlm" => {
                if ai::resolve_exact_in_providers(
                    &st.ai.providers,
                    &st.screen_record.ocr_custom_model,
                )
                .is_some()
                {
                    "custom_vlm".to_string()
                } else {
                    "local".to_string()
                }
            }
            "auto" | "" => match prepared_primary {
                // 准备阶段已校验硅基流动密钥与目标；auto 模式仅走硅基流动或本地引擎，绝不放行已切离的 custom_vlm（B1-A）
                "siliconflow" => "siliconflow".to_string(),
                _ => "local".to_string(),
            },
            other => other.to_string(),
        }
    };
    let target_fingerprint = match live_primary.as_str() {
        "siliconflow" => format!(
            "siliconflow:{}/{}",
            st.ocr.siliconflow_base_url.trim(),
            effective_siliconflow_model_from_settings(st)
        ),
        "custom_vlm" => ai::resolve_explicit_in_providers(
            &st.ai.providers,
            &st.screen_record.ocr_custom_model,
        )
        .map(|(p, m)| format!("custom_vlm:{}/{}/{}", p.id, p.base_url.trim(), m))
        .unwrap_or_default(),
        other => other.to_string(),
    };
    LiveOcrGate {
        allowed,
        offline,
        primary: live_primary,
        target_fingerprint,
    }
}

/// 在预算预扣与最终外发门禁之前完成全部本地配置、密钥、模型精确校验、无重定向客户端构造与图片编码准备（B1-A / B1-B / B2）：
/// 任何本地准备错误直接拒绝，绝不扣减当日云端请求额度，也不计入共享熔断。
fn prepare_cloud_or_vlm_ocr_target(
    app: &AppHandle,
    engine_id: &str,
    model_override: Option<&str>,
    image: &RgbaImage,
) -> AppResult<PreparedCloudOcrTarget> {
    match engine_id {
        "siliconflow" => {
            let (api_key, _) = siliconflow::resolve_api_key(app).ok_or_else(|| {
                AppError::msg("未配置硅基流动 API Key（与主设置「文字识别」共用密钥）")
            })?;
            let model = model_override
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| effective_siliconflow_model(app));
            let base_url = state(app).settings.read().ocr.siliconflow_base_url.clone();
            let url = siliconflow::openai_compat_endpoint_url(&base_url);
            let data_url = siliconflow::prepare_openai_compat_data_url(image)?;
            let client = crate::net::try_client_no_redirect(app, crate::net::Purpose::Ai)?;
            Ok(PreparedCloudOcrTarget::SiliconFlow {
                canonical: format!("siliconflow:{model}"),
                target_fingerprint: format!("siliconflow:{}/{}", base_url.trim(), model),
                client,
                url,
                api_key,
                model,
                data_url,
            })
        }
        "custom_vlm" => {
            let spec = model_override
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| state(app).settings().screen_record.ocr_custom_model);
            let prepared = ai::prepare_explicit_stream(app, &spec)?;
            let target_fingerprint = format!(
                "custom_vlm:{}/{}/{}",
                prepared.provider.id,
                prepared.provider.base_url.trim(),
                prepared.model_name
            );
            let canonical = format!("custom_vlm:{spec}");
            if prepared.provider.kind == "anthropic" {
                let png = crate::imaging::encode_png(image)?;
                let img_b64 =
                    base64::Engine::encode(&base64::engine::general_purpose::STANDARD, png);
                Ok(PreparedCloudOcrTarget::CustomAnthropic {
                    canonical,
                    target_fingerprint,
                    prepared,
                    img_b64,
                })
            } else {
                let url = siliconflow::openai_compat_endpoint_url(&prepared.provider.base_url);
                let data_url = siliconflow::prepare_openai_compat_data_url(image)?;
                Ok(PreparedCloudOcrTarget::CustomOpenAi {
                    canonical,
                    target_fingerprint,
                    client: prepared.client,
                    url,
                    api_key: prepared.key.unwrap_or_default(),
                    model: prepared.model_name,
                    data_url,
                })
            }
        }
        other => Err(AppError::msg(format!("不支持的云端 OCR 引擎：{other}"))),
    }
}

async fn dispatch_prepared_cloud_ocr_manual(
    target: PreparedCloudOcrTarget,
    mut before_attempt: impl FnMut(usize) -> AppResult<()>,
) -> AppResult<(String, String, Option<f64>)> {
    match target {
        PreparedCloudOcrTarget::SiliconFlow {
            canonical,
            client,
            url,
            api_key,
            model,
            data_url,
            ..
        }
        | PreparedCloudOcrTarget::CustomOpenAi {
            canonical,
            client,
            url,
            api_key,
            model,
            data_url,
            ..
        } => {
            let request = siliconflow::build_openai_compat_request(
                &client,
                &url,
                &api_key,
                &model,
                &data_url,
            )?;
            before_attempt(0)?;
            let raw = siliconflow::execute_openai_compat_request(
                &client,
                request,
                CLOUD_OCR_TIMEOUT,
            )
            .await?;
            let cleaned = filter_sensitive_text(&raw);
            let conf = compute_ocr_confidence(tier_for_engine_id(&canonical), None, &cleaned);
            Ok((canonical, cleaned, conf))
        }
        PreparedCloudOcrTarget::CustomAnthropic {
            canonical,
            prepared,
            img_b64,
            ..
        } => {
            let msgs = vec![Prepared {
                role: "user".into(),
                text: "Transcribe every visible text in this screenshot accurately, preserving natural line breaks. Output plain text only.".into(),
                images: vec![img_b64],
            }];
            let comp = ai::execute_prepared_stream_gated(
                &prepared,
                "You are a precise OCR engine. Return only the visible text.",
                &msgs,
                CustomStreamOptions {
                    temperature: 0.0,
                    max_tokens: 4096,
                    json_object: false,
                    effort: Some("low"),
                    timeout: Some(CLOUD_OCR_TIMEOUT),
                },
                before_attempt,
                |_| {},
            )
            .await?;
            let cleaned = filter_sensitive_text(&comp.text);
            let conf = compute_ocr_confidence(OcrEngineTier::CustomVlm, None, &cleaned);
            Ok((canonical, cleaned, conf))
        }
    }
}

// ───────────────────────── 后台单并发限速大模型 OCR 补全队列 ─────────────────────────

struct UpgradeJob {
    frame_id: i64,
    priority: u8, // 2 = 收藏/极低可信，1 = 低可信/关键帧，0 = 常规后台补全
}

struct UpgradeQueueState {
    jobs: VecDeque<UpgradeJob>,
    running: bool,
    active_frame_id: Option<i64>,
    day_key: String,
    upgraded_today: u32,
    daily_cap: u32,
    last_engine: Option<String>,
    last_cloud_at: Option<Instant>,
}

impl Default for UpgradeQueueState {
    fn default() -> Self {
        Self {
            jobs: VecDeque::new(),
            running: false,
            active_frame_id: None,
            day_key: repo::today_day_key(),
            upgraded_today: 0,
            daily_cap: 600,
            last_engine: None,
            last_cloud_at: None,
        }
    }
}

/// 后台异步 OCR 工作器严格生命周期状态机（R6 / P3-04）：
/// `Stopped -> Running -> Stopping -> Stopped`；只有确认旧任务 `is_finished() == true` 后才允许回到 `Stopped`。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum WorkerLifecycle {
    Stopped,
    Running,
    Stopping,
}

struct WorkerLifecycleInner<H> {
    phase: WorkerLifecycle,
    generation: u64,
    cancel: Option<Arc<AtomicBool>>,
    handle: Option<H>,
}

pub(crate) struct WorkerLifecycleController<H> {
    inner: Mutex<WorkerLifecycleInner<H>>,
}

impl<H> Default for WorkerLifecycleController<H> {
    fn default() -> Self {
        Self {
            inner: Mutex::new(WorkerLifecycleInner {
                phase: WorkerLifecycle::Stopped,
                generation: 0,
                cancel: None,
                handle: None,
            }),
        }
    }
}

impl<H> WorkerLifecycleController<H> {
    pub(crate) fn phase(&self) -> WorkerLifecycle {
        self.inner.lock().phase
    }

    #[cfg(test)]
    pub(crate) fn has_tracked_handle(&self) -> bool {
        self.inner.lock().handle.is_some()
    }

    /// 尝试回收已结束的 `Stopping` 句柄；仅当句柄确实完成时才迁回 `Stopped`（R6）。
    #[cfg(test)]
    pub(crate) fn try_reap(&self, is_finished: impl Fn(&H) -> bool) -> WorkerLifecycle {
        let mut g = self.inner.lock();
        if g.phase == WorkerLifecycle::Stopping
            && g.handle.as_ref().is_none_or(&is_finished)
        {
            g.handle = None;
            g.cancel = None;
            g.phase = WorkerLifecycle::Stopped;
        }
        g.phase
    }

    /// 仅当状态为 `Stopped`（或旧 `Stopping` 句柄已确认完成并回收）时才允许启动新一代工作器（R6）。
    pub(crate) fn try_start<F>(
        &self,
        is_finished: impl Fn(&H) -> bool,
        spawn: F,
    ) -> Option<(u64, Arc<AtomicBool>)>
    where
        F: FnOnce(u64, Arc<AtomicBool>) -> H,
    {
        let mut g = self.inner.lock();
        if g.phase == WorkerLifecycle::Stopping
            && g.handle.as_ref().is_none_or(&is_finished)
        {
            g.handle = None;
            g.cancel = None;
            g.phase = WorkerLifecycle::Stopped;
        }
        if g.phase != WorkerLifecycle::Stopped {
            return None;
        }
        g.generation = g.generation.wrapping_add(1);
        let gen = g.generation;
        let cancel = Arc::new(AtomicBool::new(false));
        let handle = spawn(gen, Arc::clone(&cancel));
        g.handle = Some(handle);
        g.cancel = Some(Arc::clone(&cancel));
        g.phase = WorkerLifecycle::Running;
        Some((gen, cancel))
    }

    /// 第一阶段停止：永久置位本代独立 `cancel` 令牌并进入 `Stopping`（R6）。
    pub(crate) fn signal_stop(&self) {
        let mut g = self.inner.lock();
        if let Some(ref c) = g.cancel {
            c.store(true, Ordering::SeqCst);
        }
        if g.phase == WorkerLifecycle::Running {
            g.phase = WorkerLifecycle::Stopping;
        }
    }

    /// 第二阶段等待/取消：先宽限等待，超时则 `abort()` 并继续确认结束。
    /// 若仍未结束则**保留句柄并维持 `Stopping`**，绝不错误复位为 `Stopped`（R6）。
    pub(crate) fn wait_or_abort(
        &self,
        is_finished: impl Fn(&H) -> bool,
        abort: impl Fn(&H),
        grace: Duration,
        abort_wait: Duration,
    ) -> bool {
        self.signal_stop();
        let check_done = || {
            let mut g = self.inner.lock();
            if g.phase == WorkerLifecycle::Stopped {
                return true;
            }
            if g.handle.as_ref().is_none_or(&is_finished) {
                g.handle = None;
                g.cancel = None;
                g.phase = WorkerLifecycle::Stopped;
                return true;
            }
            false
        };
        if check_done() {
            return true;
        }
        let start = Instant::now();
        while start.elapsed() < grace {
            std::thread::sleep(Duration::from_millis(10));
            if check_done() {
                return true;
            }
        }
        {
            let g = self.inner.lock();
            if let Some(ref h) = g.handle {
                abort(h);
            }
        }
        let abort_start = Instant::now();
        while abort_start.elapsed() < abort_wait {
            if check_done() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        check_done()
    }
}

struct UpgradeWorkerRuntime {
    lifecycle: WorkerLifecycleController<tauri::async_runtime::JoinHandle<()>>,
    wake: tokio::sync::Notify,
    state: Mutex<UpgradeQueueState>,
}

static UPGRADE_RT: OnceLock<UpgradeWorkerRuntime> = OnceLock::new();

fn upgrade_rt() -> &'static UpgradeWorkerRuntime {
    UPGRADE_RT.get_or_init(|| UpgradeWorkerRuntime {
        lifecycle: WorkerLifecycleController::default(),
        wake: tokio::sync::Notify::new(),
        state: Mutex::new(UpgradeQueueState::default()),
    })
}

const CLOUD_OCR_REQUESTS_KV_PREFIX: &str = "sr:cloud_ocr_requests:";

fn cloud_ocr_requests_kv_key(day_key: &str) -> String {
    format!("{CLOUD_OCR_REQUESTS_KV_PREFIX}{day_key}")
}

/// 读取持久化在 SQLite `kv` 中的当日云端 OCR 请求次数（按请求尝试计数，重启不重置，P2-04 / D5）。
pub(crate) fn get_daily_cloud_ocr_requests(conn: &rusqlite::Connection, day_key: &str) -> u32 {
    crate::storage::kv_get(conn, &cloud_ocr_requests_kv_key(day_key))
        .ok()
        .flatten()
        .and_then(|s| s.trim().parse::<u32>().ok())
        .unwrap_or(0)
}

/// 在发起远程云端 OCR 请求前原子校验并预扣当日请求预算（无论成功或失败均计入，重启持久化，P2-04 / D5）。
pub(crate) fn try_consume_daily_cloud_ocr_budget(
    conn: &rusqlite::Connection,
    day_key: &str,
    daily_cap: u32,
) -> AppResult<(bool, u32)> {
    let cur = get_daily_cloud_ocr_requests(conn, day_key);
    if daily_cap > 0 && cur >= daily_cap {
        return Ok((false, cur));
    }
    let next = cur.saturating_add(1);
    crate::storage::kv_set(conn, &cloud_ocr_requests_kv_key(day_key), &next.to_string())?;
    Ok((true, next))
}

/// 若预算预留后在最终发送前被撤权/切换离线拦截，释放已预留的名额（B1）。
pub(crate) fn release_daily_cloud_ocr_budget(
    conn: &rusqlite::Connection,
    day_key: &str,
) -> AppResult<u32> {
    let cur = get_daily_cloud_ocr_requests(conn, day_key);
    let next = cur.saturating_sub(1);
    crate::storage::kv_set(conn, &cloud_ocr_requests_kv_key(day_key), &next.to_string())?;
    Ok(next)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct LiveOcrGate {
    pub allowed: bool,
    pub offline: bool,
    pub primary: String,
    /// 当前引擎与服务商/地址/模型的实时指纹（非空时用于拦截同引擎下服务商禁用或模型变更，B1）。
    pub target_fingerprint: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum AttemptGateDecision {
    Allow,
    PausedRequeue,
    Skipped,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum BackgroundOcrDispatch<T> {
    Dispatched(T),
    PausedRequeue,
    Skipped,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum BackgroundOcrOutcome {
    Upgraded(String),
    PausedRequeue,
    Skipped,
    RemoteError(String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum UpgradeWorkerAction {
    ClearAndPause,
    PauseKeepQueue,
    Run,
}

/// 统一判定后台云端 OCR 队列在当前授权/模式/离线/首选引擎下的动作（P2-04）：
/// 离线态暂停全部云端/自定义 VLM 引擎且保留队列不误耗、不触发熔断。
pub(crate) fn decide_upgrade_worker_action(
    allow_cloud_ocr: bool,
    mode: &str,
    offline: bool,
    primary: &str,
) -> UpgradeWorkerAction {
    let m = mode.trim().to_ascii_lowercase();
    if m == "manual" || m == "local_only" || !allow_cloud_ocr {
        return UpgradeWorkerAction::ClearAndPause;
    }
    if offline || !is_cloud_or_vlm_engine(primary) {
        return UpgradeWorkerAction::PauseKeepQueue;
    }
    if !background_cloud_ocr_allowed_for_cfg(allow_cloud_ocr, mode, offline) {
        return UpgradeWorkerAction::PauseKeepQueue;
    }
    UpgradeWorkerAction::Run
}

pub fn queue_stats() -> OcrQueueStats {
    let s = upgrade_rt().state.lock();
    OcrQueueStats {
        pending: s.jobs.len(),
        running: s.running,
        upgraded_today: s.upgraded_today,
        daily_cap: s.daily_cap,
        active_frame_id: s.active_frame_id,
        last_engine: s.last_engine.clone(),
    }
}

/// 两阶段退出第一阶段：立即可见置位本代取消令牌、进入 `Stopping`、清空未开始队列、取消本地延迟 OCR 补识并唤醒休眠中的异步循环（R6 / P3-04）。
pub fn signal_stop() {
    let rt = upgrade_rt();
    rt.lifecycle.signal_stop();
    rt.state.lock().jobs.clear();
    rt.wake.notify_waiters();
    local_ocr_rt().signal_stop();
}

/// 两阶段退出第二阶段：优雅等待/取消异步云端 OCR 与本地补识后台任务；仅在确认任务真正结束后才复位运行态进入 `Stopped`，
/// 超时未结束时保留旧句柄并维持 `Stopping`，禁止并发启动新 worker（R6 / P3-04）。
pub fn wait_upgrade_worker() {
    let rt = upgrade_rt();
    let finished = rt.lifecycle.wait_or_abort(
        |h| h.inner().is_finished(),
        |h| h.abort(),
        Duration::from_millis(1500),
        Duration::from_millis(1000),
    );
    if finished {
        let mut s = rt.state.lock();
        s.running = false;
        s.active_frame_id = None;
        s.jobs.clear();
    } else {
        tracing::warn!(
            "后台云端 OCR 异步任务在取消宽限期后仍未完全结束，保留句柄并保持 Stopping 状态以禁止并发重启"
        );
    }
    wait_local_ocr_backfill();
}

/// 等待本地延迟 OCR 补识后台线程退出，防止停机期间继续写盘或拉起 OCR 子进程（P1-B）。
pub fn wait_local_ocr_backfill() {
    local_ocr_rt().wait_worker();
}

pub fn notify_upgrade_worker() {
    upgrade_rt().wake.notify_one();
}

/// 启动后台低优先级单并发大模型 OCR 补全任务（在 `screen_record::start` 调用一次）。
/// 若上代任务仍处于 `Stopping` 未确认结束则严格拒绝启动（R6）。
pub fn start_upgrade_worker(app: &AppHandle) {
    local_ocr_rt().reset_for_start();
    let rt = upgrade_rt();
    let app_clone = app.clone();
    let started = rt.lifecycle.try_start(
        |h| h.inner().is_finished(),
        move |_gen, cancel| {
            tauri::async_runtime::spawn(async move {
                upgrade_loop(app_clone, cancel).await;
            })
        },
    );
    if started.is_none() && rt.lifecycle.phase() == WorkerLifecycle::Stopping {
        tracing::warn!("上代后台 OCR 任务尚未完全结束，跳过重复启动");
    }
    // 启动后延迟 2.5 秒检查上次退出前未完成的手动本地 OCR 补识断点，若非用户主动暂停则自动续跑（放到阻塞池避免占用 Tokio worker）
    let app_resume = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(2500)).await;
        let _ = tokio::task::spawn_blocking(move || {
            maybe_resume_persisted_backfill(&app_resume);
        })
        .await;
    });
}

/// 新截帧落盘（且已完成本地脱敏）后，按用户策略决定是否投递到后台慢速大模型 OCR 队列。
pub fn maybe_enqueue_after_capture(
    app: &AppHandle,
    frame_id: i64,
    local_confidence: Option<f64>,
    is_key_frame: bool,
) {
    if !is_cloud_ocr_allowed(app) {
        return;
    }
    let cfg = state(app).screen_record_settings();
    let mode = cfg.ocr_upgrade_mode.trim().to_ascii_lowercase();
    if mode == "manual" || mode == "local_only" {
        return;
    }
    let primary = resolved_primary_engine(app);
    if !is_cloud_or_vlm_engine(&primary) {
        return;
    }
    // S1：空置信度（无文字画面）不自动入队云端升级
    let Some(conf_val) = local_confidence else {
        return;
    };
    let threshold = f64::from(cfg.ocr_confidence_threshold.clamp(0.30, 0.95));
    let is_low_conf = conf_val < threshold;

    if mode == "smart_low_conf" && !is_low_conf && !is_key_frame {
        return;
    }

    let priority = if is_low_conf {
        2
    } else if is_key_frame {
        1
    } else {
        0
    };

    let mut q = upgrade_rt().state.lock();
    q.daily_cap = cfg.ocr_cloud_daily_cap;
    if q.jobs.iter().any(|j| j.frame_id == frame_id) {
        return;
    }
    while q.jobs.len() >= MAX_QUEUE_LEN {
        // 队列满时淘汰最早的低优先级任务，始终保留高优（低可信度/最新）帧
        if let Some(pos) = q.jobs.iter().position(|j| j.priority == 0) {
            q.jobs.remove(pos);
        } else {
            q.jobs.pop_front();
        }
    }
    q.jobs.push_back(UpgradeJob { frame_id, priority });
    drop(q);
    upgrade_rt().wake.notify_one();
}

/// 校验单帧是否满足外发云端 OCR / 视觉模型的前置隐私与脱敏证明（B4 / I3）：
/// 必须所属应用仍允许采集（`privacy_mode == "capture"`）且具备本地脱敏检查证明（`redactions_json.is_some()`）。
/// 未检查（`NULL`）的历史帧永远不能通过关闭当前 `auto_redact_sensitive` 开关来绕过上传限制。
pub(crate) fn frame_eligible_for_cloud_upload(
    privacy_mode: &str,
    redactions_json: Option<&str>,
) -> bool {
    privacy_mode == "capture" && redactions_json.is_some()
}

/// 将指定日期所有尚未经大模型升级的低可信/系统 OCR 截帧加入后台单并发限速升级队列，返回实际入队数量。
pub fn enqueue_day_low_conf_frames(app: &AppHandle, day_key: Option<&str>) -> AppResult<usize> {
    if !is_cloud_ocr_allowed(app) {
        return Err(AppError::msg(
            "请先在「AI 与识别」显式开启云端 OCR 授权并关闭「仅本地离线识别」模式",
        ));
    }
    let primary = resolved_primary_engine(app);
    if !is_cloud_or_vlm_engine(&primary) {
        return Err(AppError::msg("请先将首选 OCR 引擎设为「硅基流动大模型」或「自定义视觉模型」"));
    }
    let cfg = state(app).screen_record_settings();
    if cfg.ocr_upgrade_mode.trim().eq_ignore_ascii_case("manual") {
        return Err(AppError::msg(
            "当前云端 OCR 为「仅手动重新识别」模式，不会执行后台批量补扫（如需后台补扫请先切换为限速/低可信补全模式）",
        ));
    }
    let dk = day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    let (day_start, day_end) = repo::local_day_bounds(&dk)?;
    let threshold = f64::from(cfg.ocr_confidence_threshold.clamp(0.30, 0.95));

    let candidates: Vec<(i64, u8)> = state(app).db.with_read(|c| {
        let mut stmt = c.prepare(
            "SELECT f.id, f.ocr_confidence, COALESCE(f.starred, 0), COALESCE(f.ocr_degraded, 0)
             FROM sr_frames f
             JOIN sr_apps a ON a.id = f.app_id
             WHERE f.ts_ms >= ?1 AND f.ts_ms < ?2
               AND a.privacy_mode = 'capture'
               AND COALESCE(f.ocr_status, 'legacy') IN ('done', 'legacy')
               AND f.redactions_json IS NOT NULL
               AND f.ocr_upgraded_at IS NULL
               AND f.ocr_engine NOT LIKE 'siliconflow%'
               AND f.ocr_engine NOT LIKE 'custom_vlm%'
               AND f.ocr_confidence IS NOT NULL
               AND (f.ocr_confidence < ?3 OR COALESCE(f.ocr_degraded, 0) <> 0)
             ORDER BY f.ts_ms DESC
             LIMIT ?4",
        )?;
        let rows = stmt.query_map(
            rusqlite::params![day_start, day_end, threshold, MAX_QUEUE_LEN as i64],
            |r| {
                let id: i64 = r.get(0)?;
                let conf: Option<f64> = r.get(1)?;
                let starred: i64 = r.get(2)?;
                let degraded: i64 = r.get(3)?;
                let prio = if starred != 0 || degraded != 0 || conf.is_some_and(|v| v < 0.65) {
                    2
                } else {
                    1
                };
                Ok((id, prio))
            },
        )?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    })?;

    let mut q = upgrade_rt().state.lock();
    q.daily_cap = cfg.ocr_cloud_daily_cap;
    let mut added = 0usize;
    for (fid, prio) in candidates {
        if q.jobs.len() >= MAX_QUEUE_LEN {
            break;
        }
        if !q.jobs.iter().any(|j| j.frame_id == fid) {
            q.jobs.push_back(UpgradeJob {
                frame_id: fid,
                priority: prio,
            });
            added += 1;
        }
    }
    drop(q);
    if added > 0 {
        upgrade_rt().wake.notify_one();
    }
    Ok(added)
}

fn pop_next_job(q: &mut UpgradeQueueState) -> Option<UpgradeJob> {
    if q.jobs.is_empty() {
        return None;
    }
    // 按优先级挑选：高优（低可信度/收藏）优先，同优先级优先最新帧（LIFO 更有当下回溯价值）
    let mut best_idx = 0usize;
    let mut best_prio = 0u8;
    for (idx, job) in q.jobs.iter().enumerate() {
        if job.priority > best_prio || (job.priority == best_prio && idx > best_idx) {
            best_prio = job.priority;
            best_idx = idx;
        }
    }
    q.jobs.remove(best_idx)
}

async fn upgrade_loop(app: AppHandle, cancel: Arc<AtomicBool>) {
    let rt = upgrade_rt();
    let mut next_wait = Duration::from_secs(60);
    while !cancel.load(Ordering::SeqCst) {
        tokio::select! {
            _ = tokio::time::sleep(next_wait) => {}
            _ = rt.wake.notified() => {}
        }
        if cancel.load(Ordering::SeqCst) {
            break;
        }
        // 空队列时完全休眠（最长 60s 安全兜底，新任务入队或配置变更会经 `wake.notify_one()` 立即唤醒），
        // 避免空闲时每 2 秒克隆 Settings 与查询 SQLite。
        if rt.state.lock().jobs.is_empty() {
            next_wait = Duration::from_secs(60);
            continue;
        }

        let (allow_cloud_ocr, upgrade_mode, min_interval_secs, daily_cap, offline) =
            state(&app).with_settings(|s| {
                (
                    s.screen_record.allow_cloud_ocr,
                    s.screen_record.ocr_upgrade_mode.clone(),
                    s.screen_record.ocr_cloud_min_interval_secs,
                    s.screen_record.ocr_cloud_daily_cap,
                    s.general.offline_mode,
                )
            });
        let primary = resolved_primary_engine(&app);
        match decide_upgrade_worker_action(allow_cloud_ocr, &upgrade_mode, offline, &primary) {
            UpgradeWorkerAction::ClearAndPause => {
                rt.state.lock().jobs.clear();
                next_wait = Duration::from_secs(60);
                continue;
            }
            UpgradeWorkerAction::PauseKeepQueue => {
                next_wait = Duration::from_secs(10);
                continue;
            }
            UpgradeWorkerAction::Run => {}
        }
        if ai_health::cloud_ocr_cooldown().is_some() {
            next_wait = Duration::from_secs(5);
            continue;
        }

        let today = repo::today_day_key();
        let persisted_requests = state(&app)
            .db
            .with_read(|c| Ok(get_daily_cloud_ocr_requests(c, &today)))
            .unwrap_or(0);

        let min_interval = Duration::from_secs(u64::from(min_interval_secs.clamp(3, 300)));
        enum PickOutcome {
            Run(UpgradeJob),
            Wait(Duration),
        }
        let pick = {
            let mut q = rt.state.lock();
            q.day_key = today.clone();
            q.upgraded_today = persisted_requests;
            q.daily_cap = daily_cap;
            if daily_cap > 0 && persisted_requests >= daily_cap {
                PickOutcome::Wait(Duration::from_secs(60))
            } else if let Some(elapsed) = q.last_cloud_at.map(|t| t.elapsed()) {
                if elapsed < min_interval {
                    PickOutcome::Wait(
                        min_interval
                            .saturating_sub(elapsed)
                            .max(Duration::from_millis(200)),
                    )
                } else if let Some(job) = pop_next_job(&mut q) {
                    q.running = true;
                    q.active_frame_id = Some(job.frame_id);
                    PickOutcome::Run(job)
                } else {
                    PickOutcome::Wait(Duration::from_secs(60))
                }
            } else if let Some(job) = pop_next_job(&mut q) {
                q.running = true;
                q.active_frame_id = Some(job.frame_id);
                PickOutcome::Run(job)
            } else {
                PickOutcome::Wait(Duration::from_secs(60))
            }
        };

        let job = match pick {
            PickOutcome::Run(job) => job,
            PickOutcome::Wait(w) => {
                next_wait = w;
                continue;
            }
        };

        let run_res = process_background_upgrade(&app, job.frame_id, &primary, &cancel).await;
        let updated_requests = state(&app)
            .db
            .with_read(|c| Ok(get_daily_cloud_ocr_requests(c, &today)))
            .unwrap_or(persisted_requests);
        let more_jobs = {
            let mut q = rt.state.lock();
            apply_background_ocr_outcome_to_queue(&mut q, job, &primary, run_res, updated_requests);
            !q.jobs.is_empty()
        };
        next_wait = if more_jobs {
            min_interval
        } else {
            Duration::from_secs(60)
        };
    }
}

/// 将单次后台云端 OCR 执行结果应用到内存队列与熔断器（提取供 `upgrade_loop` 与 B1 回归测试直接复用）。
fn apply_background_ocr_outcome_to_queue(
    q: &mut UpgradeQueueState,
    job: UpgradeJob,
    primary: &str,
    run_res: BackgroundOcrOutcome,
    updated_requests: u32,
) {
    q.running = false;
    q.active_frame_id = None;
    q.upgraded_today = updated_requests;
    match run_res {
        BackgroundOcrOutcome::Upgraded(engine_used) => {
            q.last_cloud_at = Some(Instant::now());
            q.last_engine = Some(engine_used);
        }
        BackgroundOcrOutcome::PausedRequeue => {
            // 临时切换离线：将原任务放回队头，不消耗额度、不计入熔断（B1）
            if !q.jobs.iter().any(|j| j.frame_id == job.frame_id) && q.jobs.len() < MAX_QUEUE_LEN {
                q.jobs.push_front(job);
            }
        }
        BackgroundOcrOutcome::Skipped => {}
        BackgroundOcrOutcome::RemoteError(err_msg) => {
            q.last_cloud_at = Some(Instant::now());
            tracing::warn!(
                frame_id = job.frame_id,
                "后台大模型 OCR 远端补全失败，保留本地结果：{err_msg}"
            );
            ai_health::record_cloud_ocr_failure(primary, &err_msg);
        }
    }
}

fn gate_matches_target(
    gate: &LiveOcrGate,
    expected_primary: &str,
    expected_fingerprint: Option<&str>,
) -> bool {
    if !gate.allowed || !is_cloud_or_vlm_engine(&gate.primary) || gate.primary != expected_primary {
        return false;
    }
    if let Some(fp) = expected_fingerprint.filter(|s| !s.is_empty()) {
        if gate.target_fingerprint != fp {
            return false;
        }
    }
    true
}

/// 单次真实 HTTP 尝试前的原子门禁与日额度预留（B1 / P0-2 / P2-04）：
/// 1) 前置实时门禁检查（区分临时离线 `PausedRequeue` 与撤权/切引擎/目标指纹变化 `Skipped`）；
/// 2) 单次 SQLite 锁内同时完成帧隐私/脱敏复核 + 当次 HTTP 请求日额度预留；
/// 3) 释放 DB 锁后立即做最终实时门禁复核（之间零 DB/密钥/图片编码阻塞）：若撤权/离线/指纹失配则退回本次预留并零外发。
pub(crate) fn gate_and_reserve_single_http_attempt<FGate>(
    db: &crate::storage::Db,
    frame_id: i64,
    expected_primary: &str,
    expected_fingerprint: Option<&str>,
    budget: Option<(&str, u32)>,
    live_gate: &FGate,
) -> AppResult<AttemptGateDecision>
where
    FGate: Fn() -> LiveOcrGate,
{
    let gate_before = live_gate();
    if gate_before.offline {
        return Ok(AttemptGateDecision::PausedRequeue);
    }
    if !gate_matches_target(&gate_before, expected_primary, expected_fingerprint) {
        return Ok(AttemptGateDecision::Skipped);
    }

    let db_reserved = db.with(|c| {
        let row: Option<(String, Option<String>, String)> = c
            .query_row(
                "SELECT a.privacy_mode, f.redactions_json, COALESCE(f.ocr_status, 'legacy')
                 FROM sr_frames f
                 JOIN sr_apps a ON a.id = f.app_id
                 WHERE f.id = ?1",
                [frame_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .ok();
        let eligible = row.is_some_and(|(privacy, red, status)| {
            (status == "done" || status == "legacy")
                && frame_eligible_for_cloud_upload(&privacy, red.as_deref())
        });
        if !eligible {
            return Ok(false);
        }
        if let Some((day_key, daily_cap)) = budget {
            let (ok, _) = try_consume_daily_cloud_ocr_budget(c, day_key, daily_cap)?;
            return Ok(ok);
        }
        Ok(true)
    })?;
    if !db_reserved {
        return Ok(AttemptGateDecision::Skipped);
    }

    // DB 锁释放后、真正发起单次 HTTP 请求前立即做最终实时复核；未通过则退回本次预留名额（B1）
    let gate_after = live_gate();
    if gate_after.offline {
        if let Some((day_key, _)) = budget {
            let _ = db.with(|c| {
                let _ = release_daily_cloud_ocr_budget(c, day_key);
                Ok(())
            });
        }
        return Ok(AttemptGateDecision::PausedRequeue);
    }
    if !gate_matches_target(&gate_after, expected_primary, expected_fingerprint) {
        if let Some((day_key, _)) = budget {
            let _ = db.with(|c| {
                let _ = release_daily_cloud_ocr_budget(c, day_key);
                Ok(())
            });
        }
        return Ok(AttemptGateDecision::Skipped);
    }

    Ok(AttemptGateDecision::Allow)
}

/// 基于已完成密钥读取与图片编码的 `PreparedCloudOcrTarget`，在**每一次真实 HTTP 尝试前**（含 Anthropic 400/422 参数降级重试）
/// 执行实时授权/目标指纹复核与按次预算预扣，彻底消除锁后二次读库、图片延迟编码与隐式重试绕过（B1）。
pub(crate) async fn execute_prepared_background_ocr_gated<FGate>(
    db: &crate::storage::Db,
    frame_id: i64,
    expected_primary: &str,
    target: PreparedCloudOcrTarget,
    budget: Option<(&str, u32)>,
    live_gate: FGate,
) -> AppResult<BackgroundOcrDispatch<(String, String, Option<f64>)>>
where
    FGate: Fn() -> LiveOcrGate,
{
    let expected_fp = target.target_fingerprint().to_string();
    match target {
        PreparedCloudOcrTarget::SiliconFlow {
            canonical,
            client,
            url,
            api_key,
            model,
            data_url,
            ..
        }
        | PreparedCloudOcrTarget::CustomOpenAi {
            canonical,
            client,
            url,
            api_key,
            model,
            data_url,
            ..
        } => {
            // B5-A：先构造并校验完整 reqwest::Request（URL/协议/请求头/JSON 体），失败视为本地准备错误：零 HTTP、零扣额度、零熔断
            let request = match siliconflow::build_openai_compat_request(
                &client,
                &url,
                &api_key,
                &model,
                &data_url,
            ) {
                Ok(r) => r,
                Err(err) => {
                    tracing::warn!(frame_id, "后台云端 OCR 本地请求构造未通过（不扣额度、不计熔断）：{err}");
                    return Ok(BackgroundOcrDispatch::Skipped);
                }
            };
            match gate_and_reserve_single_http_attempt(
                db,
                frame_id,
                expected_primary,
                Some(expected_fp.as_str()),
                budget,
                &live_gate,
            )? {
                AttemptGateDecision::Allow => {}
                AttemptGateDecision::PausedRequeue => {
                    return Ok(BackgroundOcrDispatch::PausedRequeue);
                }
                AttemptGateDecision::Skipped => {
                    return Ok(BackgroundOcrDispatch::Skipped);
                }
            }
            let raw = siliconflow::execute_openai_compat_request(
                &client,
                request,
                CLOUD_OCR_TIMEOUT,
            )
            .await?;
            let cleaned = filter_sensitive_text(&raw);
            let conf = compute_ocr_confidence(tier_for_engine_id(&canonical), None, &cleaned);
            Ok(BackgroundOcrDispatch::Dispatched((canonical, cleaned, conf)))
        }
        PreparedCloudOcrTarget::CustomAnthropic {
            canonical,
            prepared,
            img_b64,
            ..
        } => {
            let msgs = vec![Prepared {
                role: "user".into(),
                text: "Transcribe every visible text in this screenshot accurately, preserving natural line breaks. Output plain text only.".into(),
                images: vec![img_b64],
            }];
            let attempts_allowed = std::sync::atomic::AtomicUsize::new(0);
            let last_block: Mutex<Option<AttemptGateDecision>> = Mutex::new(None);

            let res = ai::execute_prepared_stream_gated_typed(
                &prepared,
                "You are a precise OCR engine. Return only the visible text.",
                &msgs,
                CustomStreamOptions {
                    temperature: 0.0,
                    max_tokens: 4096,
                    json_object: false,
                    effort: Some("low"),
                    timeout: Some(CLOUD_OCR_TIMEOUT),
                },
                |_attempt_idx| {
                    match gate_and_reserve_single_http_attempt(
                        db,
                        frame_id,
                        expected_primary,
                        Some(expected_fp.as_str()),
                        budget,
                        &live_gate,
                    )? {
                        AttemptGateDecision::Allow => {
                            attempts_allowed.fetch_add(1, Ordering::SeqCst);
                            Ok(())
                        }
                        decision => {
                            *last_block.lock() = Some(decision);
                            Err(AppError::msg("后台云端 OCR 实时门禁或日额度已拦截本次 HTTP 尝试"))
                        }
                    }
                },
                |_| {},
            )
            .await;

            match res {
                Ok(comp) => {
                    let cleaned = filter_sensitive_text(&comp.text);
                    let conf = compute_ocr_confidence(OcrEngineTier::CustomVlm, None, &cleaned);
                    Ok(BackgroundOcrDispatch::Dispatched((canonical, cleaned, conf)))
                }
                Err(ai::AttemptDispatchError::LocalPrep(err)) => {
                    // 本地请求构造失败（如无效 URL/协议/请求头）：零 HTTP、零扣额度、不计共享熔断（B5-A）
                    tracing::warn!(frame_id, "后台 Anthropic OCR 本地请求构造未通过（不扣额度、不计熔断）：{err}");
                    Ok(BackgroundOcrDispatch::Skipped)
                }
                Err(ai::AttemptDispatchError::Blocked(err)) => {
                    let sent_count = attempts_allowed.load(Ordering::SeqCst);
                    if sent_count == 0 {
                        match *last_block.lock() {
                            Some(AttemptGateDecision::PausedRequeue) => {
                                return Ok(BackgroundOcrDispatch::PausedRequeue);
                            }
                            Some(AttemptGateDecision::Skipped) => {
                                return Ok(BackgroundOcrDispatch::Skipped);
                            }
                            _ => {}
                        }
                    }
                    Err(err)
                }
                Err(ai::AttemptDispatchError::Remote(err)) => Err(err),
            }
        }
    }
}

/// 后台云端 OCR 单次尝试门禁辅助（保留给单测及单次派发调用，直接复用 `gate_and_reserve_single_http_attempt`）。
#[cfg(test)]
pub(crate) async fn verify_reserve_and_dispatch_background_ocr<FGate, FCall, Fut, T>(
    db: &crate::storage::Db,
    frame_id: i64,
    expected_primary: &str,
    budget: Option<(&str, u32)>,
    live_gate: FGate,
    dispatch: FCall,
) -> AppResult<BackgroundOcrDispatch<T>>
where
    FGate: Fn() -> LiveOcrGate,
    FCall: FnOnce(String) -> Fut,
    Fut: std::future::Future<Output = AppResult<T>>,
{
    match gate_and_reserve_single_http_attempt(
        db,
        frame_id,
        expected_primary,
        None,
        budget,
        &live_gate,
    )? {
        AttemptGateDecision::Allow => {
            let res = dispatch(expected_primary.to_string()).await?;
            Ok(BackgroundOcrDispatch::Dispatched(res))
        }
        AttemptGateDecision::PausedRequeue => Ok(BackgroundOcrDispatch::PausedRequeue),
        AttemptGateDecision::Skipped => Ok(BackgroundOcrDispatch::Skipped),
    }
}

/// 兼容旧测试签名的包装入口（直接复用生产门禁 `verify_reserve_and_dispatch_background_ocr`）。
#[cfg(test)]
pub(crate) async fn verify_and_dispatch_background_ocr<FGate, FCall, Fut, T>(
    db: &crate::storage::Db,
    frame_id: i64,
    expected_primary: &str,
    live_gate: FGate,
    dispatch: FCall,
) -> AppResult<Option<T>>
where
    FGate: Fn() -> (bool, String),
    FCall: FnOnce(String) -> Fut,
    Fut: std::future::Future<Output = AppResult<T>>,
{
    match verify_reserve_and_dispatch_background_ocr(
        db,
        frame_id,
        expected_primary,
        None,
        || {
            let (allowed, primary) = live_gate();
            LiveOcrGate {
                allowed,
                offline: false,
                target_fingerprint: primary.clone(),
                primary,
            }
        },
        dispatch,
    )
    .await?
    {
        BackgroundOcrDispatch::Dispatched(v) => Ok(Some(v)),
        BackgroundOcrDispatch::PausedRequeue | BackgroundOcrDispatch::Skipped => Ok(None),
    }
}

/// 在 SQLite 连接互斥锁内部复核停止信号后再回写后台云端 OCR 结果，杜绝等锁期间已停机却仍写库（Item 8 / P3-04）。
pub(crate) fn commit_background_ocr_result_if_running(
    db: &crate::storage::Db,
    stop: &AtomicBool,
    frame_id: i64,
    text: &str,
    canonical: &str,
    conf: Option<f64>,
    upgraded_ts: i64,
) -> AppResult<bool> {
    db.with(|c| {
        if stop.load(Ordering::SeqCst) {
            return Ok(false);
        }
        repo::update_frame_ocr(
            c,
            frame_id,
            text,
            canonical,
            conf,
            false,
            Some(upgraded_ts),
        )?;
        Ok(true)
    })
}

async fn process_background_upgrade(
    app: &AppHandle,
    frame_id: i64,
    primary: &str,
    cancel: &AtomicBool,
) -> BackgroundOcrOutcome {
    let read_gate = || {
        let s = state(app).settings();
        evaluate_live_ocr_gate_in_memory(&s, cancel.load(Ordering::SeqCst), primary)
    };

    let g0 = read_gate();
    if g0.offline {
        return BackgroundOcrOutcome::PausedRequeue;
    }
    if !g0.allowed || g0.primary != primary {
        return BackgroundOcrOutcome::Skipped;
    }

    let st = state(app);
    let cfg = st.settings().screen_record;
    let frame_opt = match st.db.with(|c| {
        let Some(frame) = repo::get_frame_by_id(c, frame_id)? else {
            return Ok(None);
        };
        let privacy: String = c
            .query_row(
                "SELECT privacy_mode FROM sr_apps WHERE id = ?1",
                [frame.app_id],
                |r| r.get(0),
            )
            .unwrap_or_else(|_| "ignore".into());
        if !frame_eligible_for_cloud_upload(&privacy, frame.redactions_json.as_deref()) {
            return Ok(None);
        }
        Ok(Some(frame))
    }) {
        Ok(v) => v,
        Err(err) => {
            tracing::warn!(frame_id, "后台 OCR 读取截帧元信息失败（不扣额度）：{err}");
            return BackgroundOcrOutcome::Skipped;
        }
    };
    let Some(frame) = frame_opt else {
        return BackgroundOcrOutcome::Skipped;
    };

    // 已由大模型升级过则跳过
    if frame.ocr_upgraded_at.is_some()
        && matches!(
            tier_for_engine_id(&frame.ocr_engine),
            OcrEngineTier::SiliconFlowSpecial
                | OcrEngineTier::SiliconFlowVlm
                | OcrEngineTier::CustomVlm
        )
    {
        return BackgroundOcrOutcome::Skipped;
    }

    let abs_path = storage_stats::resolve_frame_abs_path(&st.paths, &cfg, &frame.rel_path);
    if !abs_path.exists() {
        return BackgroundOcrOutcome::Skipped;
    }

    // 读取磁盘上已完成局部涂黑的图片（本地读图失败不扣云端额度、不触发共享熔断）
    let img = match tauri::async_runtime::spawn_blocking(move || {
        image::open(&abs_path)
            .map(|i| i.to_rgba8())
            .map_err(|e| AppError::msg(format!("读取截图失败：{e}")))
    })
    .await
    {
        Ok(Ok(i)) => i,
        Ok(Err(err)) => {
            tracing::warn!(frame_id, "后台 OCR 本地读图失败（不扣额度）：{err}");
            return BackgroundOcrOutcome::Skipped;
        }
        Err(err) => {
            tracing::warn!(frame_id, "后台 OCR 读图任务异常（不扣额度）：{err}");
            return BackgroundOcrOutcome::Skipped;
        }
    };

    // 读图期间若用户切换为离线，放回队列稍后重试（B1）
    if state(app).settings.read().general.offline_mode {
        return BackgroundOcrOutcome::PausedRequeue;
    }

    // 在预算预扣与最终门禁之前完成密钥/模型精确校验、客户端构造与图片编码准备（本地准备错误绝不扣额度或触发熔断，B1 / B2）
    let prepared_target = match prepare_cloud_or_vlm_ocr_target(app, primary, None, &img) {
        Ok(t) => t,
        Err(err) => {
            if state(app).settings.read().general.offline_mode {
                return BackgroundOcrOutcome::PausedRequeue;
            }
            tracing::warn!(frame_id, "后台 OCR 本地配置准备未通过（不扣额度）：{err}");
            return BackgroundOcrOutcome::Skipped;
        }
    };

    // 每次真实 HTTP 尝试前（含 Anthropic 400/422 参数降级重试）执行单锁隐私+按次预留 → 锁后最终实时门禁复核（B1）
    let today = repo::today_day_key();
    let daily_cap = cfg.ocr_cloud_daily_cap;
    let dispatch_res = execute_prepared_background_ocr_gated(
        &st.db,
        frame_id,
        primary,
        prepared_target,
        Some((&today, daily_cap)),
        read_gate,
    )
    .await;

    let (canonical, text, conf) = match dispatch_res {
        Ok(BackgroundOcrDispatch::Dispatched(v)) => v,
        Ok(BackgroundOcrDispatch::PausedRequeue) => return BackgroundOcrOutcome::PausedRequeue,
        Ok(BackgroundOcrDispatch::Skipped) => return BackgroundOcrOutcome::Skipped,
        Err(err) => {
            // 远程发包期间若恰巧已切离线且报错为离线拦截，则不计入熔断（B1）
            if state(app).settings.read().general.offline_mode {
                return BackgroundOcrOutcome::PausedRequeue;
            }
            return BackgroundOcrOutcome::RemoteError(err.to_string());
        }
    };
    ai_health::record_cloud_ocr_success(primary);

    // 若云端返回空但本地原来有文字，避免覆盖丢失；退出阶段绝不再写库（P3-04 / R6）
    if cancel.load(Ordering::SeqCst)
        || (text.trim().is_empty() && !frame.ocr_text.trim().is_empty())
    {
        return BackgroundOcrOutcome::Skipped;
    }

    let upgraded_ts = now_ms();
    match commit_background_ocr_result_if_running(
        &st.db,
        cancel,
        frame_id,
        &text,
        &canonical,
        conf,
        upgraded_ts,
    ) {
        Ok(true) => {
            let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("frames"));
            BackgroundOcrOutcome::Upgraded(canonical)
        }
        Ok(false) => BackgroundOcrOutcome::Skipped,
        Err(err) => {
            tracing::warn!(frame_id, "回写后台 OCR 结果失败：{err}");
            BackgroundOcrOutcome::Skipped
        }
    }
}

/// 单帧按需高精度重识别（供 `FrameLightbox` 一键「重新识别」或切换模型重跑），支持自动按降级链回退。
pub async fn reocr_frame(
    app: &AppHandle,
    frame_id: i64,
    engine_override: Option<String>,
    model_override: Option<String>,
) -> AppResult<ReocrFrameResult> {
    let st = state(app);
    let cfg = st.settings().screen_record;
    let cloud_allowed = is_cloud_ocr_allowed(app);
    let (frame, app_privacy) = st.db.with(|c| {
        let Some(frame) = repo::get_frame_by_id(c, frame_id)? else {
            return Ok(None);
        };
        let privacy: String = c
            .query_row(
                "SELECT privacy_mode FROM sr_apps WHERE id = ?1",
                [frame.app_id],
                |r| r.get(0),
            )
            .unwrap_or_else(|_| "ignore".into());
        Ok(Some((frame, privacy)))
    })?
    .ok_or_else(|| AppError::msg("找不到对应的截图记录"))?;

    let explicit_override = engine_override
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase());
    if let Some(ref explicit) = explicit_override {
        if is_cloud_or_vlm_engine(explicit) {
            if !cloud_allowed {
                return Err(AppError::msg(
                    "当前处于「仅本地离线识别」或全局离线模式，已禁止将截图发送至云端 OCR",
                ));
            }
            if app_privacy != "capture" {
                return Err(AppError::msg(
                    "该应用已设为隐私排除/仅计时模式，禁止将历史截图发送至云端 OCR",
                ));
            }
            if !frame_eligible_for_cloud_upload(&app_privacy, frame.redactions_json.as_deref())
                || frame.ocr_status == "pending"
                || frame.ocr_status == "failed"
            {
                return Err(AppError::msg(
                    "该历史截图未经过本地敏感信息脱敏检查（或所属应用已排除），已禁止上传云端 OCR（可使用本地引擎重识别）",
                ));
            }
        }
    }

    // 若该帧处于延迟 OCR `pending` / `failed` 状态，且本次目标包含本地引擎，则走统一本地单并发调度器
    // 完整执行本地 OCR + 敏感像素涂黑 + 原子替换落盘，完成后直接返回最新帧（方案 Y）。
    let want_cloud_only = explicit_override
        .as_deref()
        .is_some_and(is_cloud_or_vlm_engine)
        && !cfg.ocr_auto_fallback;
    if (frame.ocr_status == "pending" || frame.ocr_status == "failed") && !want_cloud_only {
        let local_override = explicit_override
            .as_deref()
            .filter(|e| matches!(*e, "paddle" | "rapid" | "system"))
            .map(str::to_string);
        let app_c = app.clone();
        let started = Instant::now();
        let updated = tauri::async_runtime::spawn_blocking(move || {
            run_manual_local_ocr_redaction(&app_c, frame_id, local_override.as_deref())
        })
        .await
        .map_err(|e| AppError::msg(e.to_string()))??;
        let elapsed_ms = started.elapsed().as_millis() as u64;
        return Ok(ReocrFrameResult {
            engine_label: friendly_engine_label(&updated.ocr_engine),
            engine_used: updated.ocr_engine.clone(),
            confidence: updated.ocr_confidence,
            degraded: updated.ocr_degraded,
            elapsed_ms,
            fallback_reason: None,
            frame: updated,
        });
    }

    let abs_path = storage_stats::resolve_frame_abs_path(&st.paths, &cfg, &frame.rel_path);
    if !abs_path.exists() {
        return Err(AppError::msg("截图原文件已不存在"));
    }

    let img = tauri::async_runtime::spawn_blocking(move || {
        image::open(&abs_path)
            .map(|i| i.to_rgba8())
            .map_err(|e| AppError::msg(format!("读取截图失败：{e}")))
    })
    .await
    .map_err(|e| AppError::msg(e.to_string()))??;

    let started = Instant::now();
    let raw_candidates: Vec<String> = match explicit_override {
        Some(explicit) => {
            let mut list = vec![explicit];
            if cfg.ocr_auto_fallback {
                for fb in effective_chain(app) {
                    if !list.contains(&fb) {
                        list.push(fb);
                    }
                }
            }
            list
        }
        None => effective_chain(app),
    };
    let allow_remote_for_frame = cloud_allowed
        && (frame.ocr_status == "done" || frame.ocr_status == "legacy")
        && frame_eligible_for_cloud_upload(&app_privacy, frame.redactions_json.as_deref());
    let mut candidates: Vec<String> = raw_candidates
        .into_iter()
        .filter(|e| allow_remote_for_frame || !is_cloud_or_vlm_engine(e))
        .collect();
    if candidates.is_empty() {
        candidates = local_chain(app);
    }

    let mut first_error: Option<String> = None;
    for (idx, engine_id) in candidates.iter().enumerate() {
        let attempt: AppResult<(String, String, Option<f64>)> = if is_cloud_or_vlm_engine(engine_id) {
            // 实际发送前实时复核云授权、隐私模式与脱敏证明，杜绝异步读盘/降级期间撤回授权的在途竞态（B4 / I3）
            if !is_cloud_ocr_allowed(app) {
                Err(AppError::msg("云端 OCR 授权已关闭或处于离线模式"))
            } else {
                let frame_ok = st
                    .db
                    .with(|c| {
                        let row: Option<(String, Option<String>, String)> = c
                            .query_row(
                                "SELECT a.privacy_mode, f.redactions_json, COALESCE(f.ocr_status, 'legacy')
                                 FROM sr_frames f
                                 JOIN sr_apps a ON a.id = f.app_id
                                 WHERE f.id = ?1",
                                [frame_id],
                                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                            )
                            .ok();
                        Ok(row.is_some_and(|(priv_mode, red, status)| {
                            (status == "done" || status == "legacy")
                                && frame_eligible_for_cloud_upload(&priv_mode, red.as_deref())
                        }))
                    })
                    .unwrap_or(false);
                if !frame_ok {
                    Err(AppError::msg("该帧当前不满足云端 OCR 隐私或脱敏前置条件"))
                } else {
                    let ov = (idx == 0).then_some(model_override.as_deref()).flatten();
                    let res = run_cloud_or_vlm_ocr(app, engine_id, ov, &img).await;
                    match &res {
                        Ok(_) => ai_health::record_cloud_ocr_success(engine_id),
                        Err(e) => ai_health::record_cloud_ocr_failure(engine_id, &e.to_string()),
                    }
                    res
                }
            }
        } else {
            let app_c = app.clone();
            let eid = engine_id.clone();
            let img_c = img.clone();
            tauri::async_runtime::spawn_blocking(move || {
                // RAII LIFO 守卫：无论成功还是 `?` 提前报错，退出作用域后自动按序释放串行锁、递减 waiter 并在延迟模式下释放空闲引擎
                let _release = DeferredEngineReleaseGuard::new(app_c.clone());
                let _waiter = ManualOcrWaiterGuard::enter();
                let _serial = local_ocr_rt().serial_worker.lock();
                let res = ocr::recognize_single_local(&app_c, &img_c, &eid)?;
                let raw = if !res.raw_text.trim().is_empty() {
                    res.raw_text.as_str()
                } else {
                    res.plain_text.as_str()
                };
                let text = filter_sensitive_text(raw);
                let conf = compute_ocr_confidence(tier_for_engine_id(&eid), avg_block_score(&res), &text);
                Ok((eid, text, conf))
            })
            .await
            .map_err(|e| AppError::msg(e.to_string()))?
        };

        match attempt {
            Ok((canonical, text, conf)) => {
                let degraded = idx > 0;
                let elapsed_ms = started.elapsed().as_millis() as u64;
                let upgraded_at = (!degraded && is_cloud_or_vlm_engine(engine_id)).then(now_ms);
                let updated = st
                    .db
                    .with(|c| {
                        repo::update_frame_ocr(
                            c,
                            frame_id,
                            &text,
                            &canonical,
                            conf,
                            degraded,
                            upgraded_at,
                        )
                    })?
                    .ok_or_else(|| AppError::msg("更新截图 OCR 结果失败"))?;
                let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("frames"));
                return Ok(ReocrFrameResult {
                    frame: updated,
                    engine_label: friendly_engine_label(&canonical),
                    engine_used: canonical,
                    confidence: conf,
                    degraded,
                    elapsed_ms,
                    fallback_reason: if degraded { first_error } else { None },
                });
            }
            Err(err) => {
                if first_error.is_none() {
                    first_error = Some(err.to_string());
                }
            }
        }
    }

    Err(AppError::msg(
        first_error.unwrap_or_else(|| "所有 OCR 引擎均识别失败".into()),
    ))
}

// ───────────────────────── 方案 Y：统一单并发本地延迟 OCR 补识调度器 ─────────────────────────

const BACKFILL_RESUME_KV_KEY: &str = "sr_local_ocr_backfill_resume_v1";

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedBackfillState {
    /// `"running"` = 软件退出重启后自动继续；`"paused"` = 用户主动暂停，保留进度基线但不自动续跑
    state: String,
    scope: String,
    day_key: Option<String>,
    include_failed: bool,
    batch_total: usize,
}

fn load_persisted_backfill_state(conn: &rusqlite::Connection) -> Option<PersistedBackfillState> {
    crate::storage::kv_get(conn, BACKFILL_RESUME_KV_KEY)
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str::<PersistedBackfillState>(&raw).ok())
}

fn save_persisted_backfill_state(
    conn: &rusqlite::Connection,
    st: &PersistedBackfillState,
) -> AppResult<()> {
    let raw = serde_json::to_string(st)
        .map_err(|e| AppError::msg(format!("序列化本地 OCR 补识断点失败：{e}")))?;
    crate::storage::kv_set(conn, BACKFILL_RESUME_KV_KEY, &raw)
}

fn clear_persisted_backfill_state(conn: &rusqlite::Connection) {
    let _ = conn.execute("DELETE FROM kv WHERE key = ?1", [BACKFILL_RESUME_KV_KEY]);
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalOcrBackfillStatus {
    pub job_id: Option<String>,
    pub running: bool,
    pub scope: Option<String>,
    pub day_key: Option<String>,
    pub pending_count: i64,
    pub failed_count: i64,
    pub total: usize,
    pub processed: usize,
    pub succeeded: usize,
    pub failed: usize,
    pub skipped: usize,
    pub active_frame_id: Option<i64>,
    #[serde(default)]
    pub auto_idle: bool,
    #[serde(default)]
    pub paused: bool,
    #[serde(default)]
    pub batch_total: usize,
    #[serde(default)]
    pub batch_done: usize,
}

struct LocalOcrJobState {
    job_id: Option<String>,
    running: bool,
    /// 两阶段停机标志（与 `running`/`worker_handle`/`cancel` 共用同一互斥锁，彻底闭合启动与退出竞态，P1-B）
    stopping: bool,
    scope: Option<String>,
    day_key: Option<String>,
    include_failed: bool,
    persist_resume: bool,
    total: usize,
    processed: usize,
    succeeded: usize,
    failed: usize,
    skipped: usize,
    /// 跨暂停/重启保持连贯的累计进度基线
    batch_total: usize,
    batch_base_done: usize,
    paused: bool,
    active_frame_id: Option<i64>,
    cancel: Arc<AtomicBool>,
    /// 后台补识线程句柄，仅在统一 `job` 锁内发布与回收
    worker_handle: Option<std::thread::JoinHandle<()>>,
    in_flight: HashSet<(i64, i64)>,
}

impl Default for LocalOcrJobState {
    fn default() -> Self {
        Self {
            job_id: None,
            running: false,
            stopping: false,
            scope: None,
            day_key: None,
            include_failed: false,
            persist_resume: false,
            total: 0,
            processed: 0,
            succeeded: 0,
            failed: 0,
            skipped: 0,
            batch_total: 0,
            batch_base_done: 0,
            paused: false,
            active_frame_id: None,
            cancel: Arc::new(AtomicBool::new(false)),
            worker_handle: None,
            in_flight: HashSet::new(),
        }
    }
}

struct LocalOcrSchedulerRuntime {
    /// 单并发本地 OCR 执行锁：手动 `reocr_frame`、搜索补识、空闲批量补识共用此锁，绝不并发抢占引擎或写同一帧。
    serial_worker: Mutex<()>,
    /// 手动单帧重识别等待计数（优先级 1 > 搜索/批量补识）：批量循环每帧间隙看到 >0 即让路。
    manual_waiters: AtomicUsize,
    /// 统一生命周期与进度锁：串行化 `stopping` 检查、任务登记、`spawn`、`worker_handle` 发布与退出回收（P1-B）。
    job: Mutex<LocalOcrJobState>,
}

impl LocalOcrSchedulerRuntime {
    fn new() -> Self {
        Self {
            serial_worker: Mutex::new(()),
            manual_waiters: AtomicUsize::new(0),
            job: Mutex::new(LocalOcrJobState::default()),
        }
    }

    fn signal_stop(&self) {
        let mut j = self.job.lock();
        j.stopping = true;
        j.cancel.store(true, Ordering::SeqCst);
    }

    fn reset_for_start(&self) {
        self.job.lock().stopping = false;
    }

    fn wait_worker(&self) {
        let handle = {
            let mut j = self.job.lock();
            j.stopping = true;
            j.cancel.store(true, Ordering::SeqCst);
            j.worker_handle.take()
        };
        if let Some(h) = handle {
            if let Err(err) = h.join() {
                tracing::warn!("等待本地 OCR 补识线程退出时捕获异常：{err:?}");
            }
        }
    }

    /// 在单把 `job` 互斥锁内原子执行：停机检查 → 重入/旧线程收尾检查 → 登记任务 → 调用 `spawn_fn` → 发布 `worker_handle`。
    /// - 任何时刻 `signal_stop()` / `wait_worker()` 要么在启动前拦截、要么必拿到已发布的 `JoinHandle` 并完成取消与 join；
    /// - `spawn_fn` 失败时当场复位 `running = false` 且不留残留状态或伪进度（P1-B / P2-3）。
    #[allow(clippy::too_many_arguments)]
    fn try_launch_job<FSpawn>(
        &self,
        job_id: String,
        scope: String,
        day_key: Option<String>,
        max_to_process: usize,
        pending_count: i64,
        failed_count: i64,
        spawn_fn: FSpawn,
    ) -> AppResult<LocalOcrBackfillStatus>
    where
        FSpawn: FnOnce(Arc<AtomicBool>, LocalOcrBackfillStatus) -> std::io::Result<std::thread::JoinHandle<()>>,
    {
        self.try_launch_job_with_baseline(
            job_id,
            scope,
            day_key,
            false,
            false,
            max_to_process,
            max_to_process,
            0,
            pending_count,
            failed_count,
            spawn_fn,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn try_launch_job_with_baseline<FSpawn>(
        &self,
        job_id: String,
        scope: String,
        day_key: Option<String>,
        include_failed: bool,
        persist_resume: bool,
        max_to_process: usize,
        batch_total: usize,
        batch_base_done: usize,
        pending_count: i64,
        failed_count: i64,
        spawn_fn: FSpawn,
    ) -> AppResult<LocalOcrBackfillStatus>
    where
        FSpawn: FnOnce(Arc<AtomicBool>, LocalOcrBackfillStatus) -> std::io::Result<std::thread::JoinHandle<()>>,
    {
        let mut j = self.job.lock();
        if j.stopping {
            return Err(AppError::msg("屏幕时间正在停止，无法启动本地 OCR 补识"));
        }
        if j.running {
            return Err(AppError::msg(
                "已有本地 OCR 补识任务正在进行，请先等待完成或取消当前任务",
            ));
        }
        if let Some(ref existing) = j.worker_handle {
            if !existing.is_finished() {
                return Err(AppError::msg("上一轮本地 OCR 补识正在收尾，请稍后再试"));
            }
            if let Some(done) = j.worker_handle.take() {
                let _ = done.join();
            }
        }

        let cancel_flag = Arc::new(AtomicBool::new(false));
        j.job_id = Some(job_id.clone());
        j.running = true;
        j.scope = Some(scope);
        j.day_key = day_key;
        j.include_failed = include_failed;
        j.persist_resume = persist_resume;
        j.total = max_to_process;
        j.processed = 0;
        j.succeeded = 0;
        j.failed = 0;
        j.skipped = 0;
        j.batch_total = batch_total.max(max_to_process);
        j.batch_base_done = batch_base_done.min(j.batch_total);
        j.paused = false;
        j.active_frame_id = None;
        j.cancel = Arc::clone(&cancel_flag);

        let initial = status_from_job(&j, pending_count, failed_count);
        match spawn_fn(cancel_flag, initial.clone()) {
            Ok(handle) => {
                j.worker_handle = Some(handle);
                Ok(initial)
            }
            Err(e) => {
                if j.job_id.as_deref() == Some(job_id.as_str()) {
                    j.running = false;
                    j.active_frame_id = None;
                }
                Err(AppError::msg(format!("启动本地 OCR 补识线程失败：{e}")))
            }
        }
    }

    #[cfg(test)]
    fn cancel_current(&self) -> Option<String> {
        let j = self.job.lock();
        j.cancel.store(true, Ordering::SeqCst);
        j.day_key.clone()
    }

    fn build_terminal_status(
        &self,
        db_counts: Option<(i64, i64)>,
        fallback_counts: (i64, i64),
    ) -> LocalOcrBackfillStatus {
        let (p, f) = db_counts.unwrap_or(fallback_counts);
        let j = self.job.lock();
        let mut snap = status_from_job(&j, p, f);
        snap.running = false;
        snap.active_frame_id = None;
        snap
    }

    fn finish_job(&self, job_id: &str) {
        let mut j = self.job.lock();
        if j.job_id.as_deref() == Some(job_id) {
            j.running = false;
            j.active_frame_id = None;
        }
    }
}

fn status_from_job(
    j: &LocalOcrJobState,
    pending_count: i64,
    failed_count: i64,
) -> LocalOcrBackfillStatus {
    let batch_total = if j.batch_total > 0 { j.batch_total } else { j.total };
    let batch_done = if batch_total > 0 {
        j.batch_base_done.saturating_add(j.processed).min(batch_total)
    } else {
        j.processed
    };
    let rem = if j.include_failed {
        pending_count.saturating_add(failed_count)
    } else {
        pending_count
    };
    LocalOcrBackfillStatus {
        job_id: j.job_id.clone(),
        running: j.running,
        scope: j.scope.clone(),
        day_key: j.day_key.clone(),
        pending_count,
        failed_count,
        total: j.total,
        processed: j.processed,
        succeeded: j.succeeded,
        failed: j.failed,
        skipped: j.skipped,
        active_frame_id: j.active_frame_id,
        auto_idle: j.scope.as_deref() == Some("idle"),
        paused: !j.running && j.paused && rem > 0,
        batch_total,
        batch_done,
    }
}

static LOCAL_OCR_RT: OnceLock<LocalOcrSchedulerRuntime> = OnceLock::new();

fn local_ocr_rt() -> &'static LocalOcrSchedulerRuntime {
    LOCAL_OCR_RT.get_or_init(LocalOcrSchedulerRuntime::new)
}

struct ManualOcrWaiterGuard;

impl ManualOcrWaiterGuard {
    fn enter() -> Self {
        local_ocr_rt().manual_waiters.fetch_add(1, Ordering::AcqRel);
        Self
    }
}

impl Drop for ManualOcrWaiterGuard {
    fn drop(&mut self) {
        local_ocr_rt().manual_waiters.fetch_sub(1, Ordering::AcqRel);
    }
}

/// 延迟模式下手动单帧本地 OCR 结束后的 RAII 引擎释放守卫：
/// 须在 `ManualOcrWaiterGuard` 之前声明，利用 Rust LIFO drop 顺序先释放串行锁与 waiter 计数，
/// 再检查无后台补识与其他手动等待者时立即释放空闲本地 OCR 子进程（覆盖 `Ok` 与 `?` 提前错误返回）。
struct DeferredEngineReleaseGuard {
    app: AppHandle,
}

impl DeferredEngineReleaseGuard {
    fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

impl Drop for DeferredEngineReleaseGuard {
    fn drop(&mut self) {
        let is_deferred = !state(&self.app)
            .screen_record_settings()
            .capture_ocr_mode
            .trim()
            .eq_ignore_ascii_case("realtime");
        let job_running = local_ocr_rt().job.lock().running;
        if is_deferred
            && !job_running
            && local_ocr_rt().manual_waiters.load(Ordering::Acquire) == 0
        {
            let _ = ocr::release_idle_engines(&self.app);
        }
    }
}

#[derive(Clone, Copy, Debug)]
struct LocalOcrPrecondition {
    /// 批量队列预取时的 `file_rev`；若入队期间帧被手动重识/压缩更新则直接跳过（P1-3）
    expected_file_rev: Option<i64>,
    /// 手动单帧重识允许处理 `done`/`legacy`；批量补识仅允许处理 `pending`（及可选 `failed`）
    allow_done_or_legacy: bool,
    include_failed: bool,
}

fn snapshot_matches_precondition(
    snap: &repo::LocalOcrFrameSnapshot,
    pre: LocalOcrPrecondition,
) -> bool {
    if snap.privacy_mode != "capture" {
        return false;
    }
    if let Some(expected_rev) = pre.expected_file_rev {
        if snap.file_rev != expected_rev {
            return false;
        }
    }
    if !pre.allow_done_or_legacy {
        let allowed_status = if pre.include_failed {
            matches!(snap.ocr_status.as_str(), "pending" | "failed")
        } else {
            snap.ocr_status == "pending"
        };
        if !allowed_status {
            return false;
        }
    }
    true
}

/// 本地 OCR 失败统一判定（P0-2）：
/// 无论 `auto_redact_sensitive` 开关状态如何，全部本地引擎均失败时绝不可提交为 `done`；
/// 开启自动涂黑且脱敏检查失败时亦必须标为 `failed`。
pub(crate) fn evaluate_local_ocr_failure(
    used_auto_redact: bool,
    ocr_succeeded: bool,
    redaction_state: RedactionCheckState,
) -> Option<&'static str> {
    if !ocr_succeeded {
        Some("本地 OCR 引擎全部识别失败")
    } else if used_auto_redact && redaction_state == RedactionCheckState::CheckFailed {
        Some("本地敏感信息脱敏检查失败")
    } else {
        None
    }
}

struct NewFileRollbackGuard {
    path: Option<PathBuf>,
}

impl NewFileRollbackGuard {
    fn new(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }

    fn disarm(&mut self) {
        self.path = None;
    }
}

impl Drop for NewFileRollbackGuard {
    fn drop(&mut self) {
        if let Some(p) = self.path.take() {
            let _ = std::fs::remove_file(p);
        }
    }
}

enum LocalFrameProcessOutcome {
    Done {
        frame: SrFrameItem,
        was_pending: bool,
        was_failed: bool,
    },
    Skipped,
    Failed {
        msg: String,
        was_pending: bool,
    },
}

/// 生产原子提交核心（锁序严格固定为 `MAINT_LOCK → CAPTURE_COMMIT_GATE → DB`，绝不反向）：
/// 1. 短读事务获取快照并校验前置条件（`privacy_mode`、`expected_file_rev`、`ocr_status`）后立即解锁；
/// 2. 锁外读盘、本地 OCR + 敏感像素涂黑、必要时写新唯一文件名（带失败自动回滚守卫）；
/// 3. 依次获取可中断 `MAINT_LOCK`（等待期间绝不持有 `CAPTURE_COMMIT_GATE`）→ `CAPTURE_COMMIT_GATE` → `DB` 事务条件提交，
///    保护并发修改的 `starred`/`note` 并在替换文件时同事务登记旧文件到 `pending_unlink`；
/// 4. 事务提交并释放全部锁后删除旧文件并失效字节数缓存。
fn process_frame_local_atomic(
    app: &AppHandle,
    frame_id: i64,
    cancel: &AtomicBool,
    engine_override: Option<&str>,
    precondition: LocalOcrPrecondition,
) -> AppResult<LocalFrameProcessOutcome> {
    let st = state(app);
    let snap = st.db.with(|c| repo::load_frame_for_local_ocr(c, frame_id))?;
    let Some(snap) = snap else {
        return Ok(LocalFrameProcessOutcome::Skipped);
    };
    if !snapshot_matches_precondition(&snap, precondition) {
        return Ok(LocalFrameProcessOutcome::Skipped);
    }
    let was_pending = snap.ocr_status == "pending";
    let was_failed = snap.ocr_status == "failed";
    let key = (snap.id, snap.file_rev);
    {
        let mut j = local_ocr_rt().job.lock();
        if !j.in_flight.insert(key) {
            return Ok(LocalFrameProcessOutcome::Skipped);
        }
    }
    struct InFlightGuard((i64, i64));
    impl Drop for InFlightGuard {
        fn drop(&mut self) {
            local_ocr_rt().job.lock().in_flight.remove(&self.0);
        }
    }
    let _in_flight = InFlightGuard(key);

    let cfg = st.screen_record_settings();
    let old_abs = storage_stats::resolve_frame_abs_path(&st.paths, &cfg, &snap.rel_path);
    if !old_abs.is_file() {
        let _ = st.db.with(|c| {
            repo::mark_frame_local_ocr_failed(c, snap.id, snap.file_rev, "截图原文件已不存在")
        });
        return Ok(LocalFrameProcessOutcome::Failed {
            msg: "截图原文件已不存在".into(),
            was_pending,
        });
    }

    let mut img = match image::open(&old_abs) {
        Ok(i) => i.into_rgba8(),
        Err(e) => {
            let msg = format!("读取截图失败：{e}");
            let _ = st.db.with(|c| {
                repo::mark_frame_local_ocr_failed(c, snap.id, snap.file_rev, &msg)
            });
            return Ok(LocalFrameProcessOutcome::Failed { msg, was_pending });
        }
    };

    let used_auto_redact = cfg.auto_redact_sensitive;
    let local_ocr = run_local_capture_ocr_with_override(app, &mut img, used_auto_redact, engine_override);

    if let Some(msg) = evaluate_local_ocr_failure(
        used_auto_redact,
        local_ocr.ocr_succeeded,
        local_ocr.redaction_state,
    ) {
        let _ = st.db.with(|c| {
            repo::mark_frame_local_ocr_failed(c, snap.id, snap.file_rev, msg)
        });
        return Ok(LocalFrameProcessOutcome::Failed {
            msg: msg.into(),
            was_pending,
        });
    }

    // 仅当像素确实被敏感涂黑时生成新的唯一文件名；未改动像素则直接复用原文件，避免无谓磁盘重写
    let mut new_file_guard: Option<NewFileRollbackGuard> = None;
    let mut new_rel_and_bytes: Option<(String, i64)> = None;
    if local_ocr.redaction_state == RedactionCheckState::Redacted {
        let (use_target_size, target_kb) = if snap.custom_enabled {
            match snap.custom_target_kb {
                Some(0) => (false, 0),
                Some(v) => (true, v.clamp(20, 2048) as u32),
                None => (
                    cfg.target_size_enabled && cfg.target_kb > 0,
                    cfg.target_kb.clamp(20, 2048),
                ),
            }
        } else {
            (
                cfg.target_size_enabled && cfg.target_kb > 0,
                cfg.target_kb.clamp(20, 2048),
            )
        };
        let (encoded_bytes, ext) = dedupe::encode_frame_by_tier(
            &img,
            &cfg.image_quality_tier,
            &cfg.image_format,
            use_target_size,
            target_kb,
        )?;
        let day_dir = Local
            .timestamp_millis_opt(snap.ts_ms)
            .single()
            .unwrap_or_else(Local::now)
            .format("%Y-%m-%d")
            .to_string();
        let file_name = format!("{}.{ext}", uuid::Uuid::new_v4().simple());
        let (new_rel, new_abs) =
            storage_stats::make_new_frame_path(&st.paths, &cfg, &day_dir, &file_name);
        if let Err((created, err)) =
            capture_worker::write_frame_file_atomic_new(&new_abs, &encoded_bytes)
        {
            if created {
                let _ = std::fs::remove_file(&new_abs);
            }
            return Err(AppError::msg(format!("写入脱敏截帧文件失败：{err}")));
        }
        new_file_guard = Some(NewFileRollbackGuard::new(new_abs));
        new_rel_and_bytes = Some((new_rel, encoded_bytes.len() as i64));
    }

    if cancel.load(Ordering::SeqCst) {
        return Ok(LocalFrameProcessOutcome::Skipped);
    }

    // 严格锁序：MAINT_LOCK（可中断等待，此时绝不持 CAPTURE_COMMIT_GATE）→ CAPTURE_COMMIT_GATE → DB
    let Some(_maint_guard) = storage_stats::lock_maintenance_cancellable(cancel) else {
        return Ok(LocalFrameProcessOutcome::Skipped);
    };
    let _commit_gate = capture_worker::lock_capture_commit_gate();
    let latest_cfg = st.screen_record_settings();
    if !capture_worker::redaction_policy_still_satisfied(
        latest_cfg.auto_redact_sensitive,
        used_auto_redact,
    ) {
        return Ok(LocalFrameProcessOutcome::Skipped);
    }

    let commit_res = st.db.with(|c| {
        // 同门同事务内再次复核应用隐私模式（防止并发切为 ignore/track_only）
        let privacy_ok = c
            .query_row(
                "SELECT privacy_mode FROM sr_apps WHERE id = ?1",
                [snap.app_id],
                |r| r.get::<_, String>(0),
            )
            .ok()
            .as_deref()
            == Some("capture");
        if !privacy_ok {
            return Ok(None);
        }
        let updated = repo::commit_local_ocr_redaction_tx(
            c,
            snap.id,
            snap.file_rev,
            &snap.rel_path,
            new_rel_and_bytes.as_ref().map(|(r, _)| r.as_str()),
            new_rel_and_bytes.as_ref().map(|(_, b)| *b),
            &local_ocr.text,
            &local_ocr.engine_id,
            local_ocr.confidence,
            local_ocr.degraded,
            local_ocr.redactions_json.as_deref(),
            new_rel_and_bytes.as_ref().map(|_| old_abs.as_path()),
        )?;
        if updated.is_some() && !local_ocr.blocks.is_empty() {
            let _ = super::simple_mode::merge_frame_ocr_blocks(c, snap.id, &local_ocr.blocks);
        }
        Ok(updated)
    })?;

    drop(_commit_gate);
    drop(_maint_guard);

    let Some((updated_frame, pending_key)) = commit_res else {
        // 并发删除/压缩导致 file_rev 或 rel_path 不匹配：guard 自动删除未引用新文件
        return Ok(LocalFrameProcessOutcome::Skipped);
    };
    if let Some(ref mut g) = new_file_guard {
        g.disarm();
    }
    if let Some(key) = pending_key {
        let _ = storage_stats::try_unlink_and_clear_key(&st.db, &key, &old_abs);
        crate::screen_record::invalidate_frame_bytes_cache();
        // 像素已敏感涂黑且 file_rev 已递增：立即写出脱敏后的新版 420px 缩略图并移除旧版
        crate::screen_record::thumbs::write_thumb_from_rgba(
            &st.paths,
            updated_frame.id,
            updated_frame.file_rev,
            &img,
        );
    } else {
        // 像素未变但 file_rev 已递增：先 O(1) 重命名已有 420px / _w760 缩略图避免重解码与误删高清缓存，缺失时再补写
        crate::screen_record::thumbs::rename_thumb_rev(
            &st.paths,
            updated_frame.id,
            snap.file_rev,
            updated_frame.file_rev,
        );
        crate::screen_record::thumbs::write_thumb_if_missing(
            &st.paths,
            updated_frame.id,
            updated_frame.file_rev,
            &img,
        );
    }
    if was_pending && updated_frame.redactions_json.is_some() {
        // 延迟模式首次本地识字与脱敏完成后，按用户云端复识策略接通后台慢速/低可信度自动升级队列
        maybe_enqueue_after_capture(app, updated_frame.id, updated_frame.ocr_confidence, false);
    }
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("frames"));
    Ok(LocalFrameProcessOutcome::Done {
        frame: updated_frame,
        was_pending,
        was_failed,
    })
}

fn run_manual_local_ocr_redaction(
    app: &AppHandle,
    frame_id: i64,
    engine_override: Option<&str>,
) -> AppResult<SrFrameItem> {
    // RAII LIFO 守卫：先释放串行锁与 manual_waiters，最后在延迟模式下释放空闲 OCR 引擎（覆盖 Ok 与 ? Err 退出路径）
    let _release = DeferredEngineReleaseGuard::new(app.clone());
    let _waiter = ManualOcrWaiterGuard::enter();
    let _serial = local_ocr_rt().serial_worker.lock();
    let cancel = AtomicBool::new(false);
    let outcome = process_frame_local_atomic(
        app,
        frame_id,
        &cancel,
        engine_override,
        LocalOcrPrecondition {
            expected_file_rev: None,
            allow_done_or_legacy: true,
            include_failed: true,
        },
    )?;
    match outcome {
        LocalFrameProcessOutcome::Done { frame, .. } => Ok(frame),
        LocalFrameProcessOutcome::Failed { msg, .. } => Err(AppError::msg(msg)),
        LocalFrameProcessOutcome::Skipped => Err(AppError::msg("该截帧已变更、被删除或所属应用已隐私排除")),
    }
}

fn build_local_ocr_status_from_counts(
    pending_count: i64,
    failed_count: i64,
) -> LocalOcrBackfillStatus {
    let j = local_ocr_rt().job.lock();
    status_from_job(&j, pending_count, failed_count)
}

fn snapshot_local_ocr_status(app: &AppHandle, day_key: Option<&str>) -> AppResult<LocalOcrBackfillStatus> {
    let ((pending_count, failed_count), persisted_with_rem) = state(app).db.with(|c| {
        let counts = repo::pending_ocr_counts(c, day_key)?;
        let st = load_persisted_backfill_state(c);
        // 用断点自身作用域（p.day_key）核对真实剩余量，避免单日只读查询（day_key = Some(today)）误清全历史暂停断点
        let p_info = match st {
            Some(p) => {
                let (p_pend, p_fail) = if p.day_key.as_deref() == day_key {
                    counts
                } else {
                    repo::pending_ocr_counts(c, p.day_key.as_deref())?
                };
                let p_rem = if p.include_failed {
                    (p_pend + p_fail).max(0) as usize
                } else {
                    p_pend.max(0) as usize
                };
                Some((p, p_rem))
            }
            None => None,
        };
        Ok((counts, p_info))
    })?;
    let mut snap = build_local_ocr_status_from_counts(pending_count, failed_count);
    if !snap.running {
        if let Some((p, p_rem)) = persisted_with_rem {
            if p_rem == 0 {
                let _ = state(app).db.with(|c| {
                    clear_persisted_backfill_state(c);
                    Ok(())
                });
                snap.paused = false;
                snap.batch_total = 0;
                snap.batch_done = 0;
            } else if p.day_key.as_deref() == day_key {
                let bt = p.batch_total.max(p_rem);
                snap.paused = p.state == "paused";
                snap.batch_total = bt;
                snap.batch_done = bt.saturating_sub(p_rem);
                snap.scope = Some(p.scope);
                if snap.day_key.is_none() {
                    snap.day_key = p.day_key;
                }
            }
        }
    }
    Ok(snap)
}

pub fn local_ocr_status(app: &AppHandle, day_key: Option<&str>) -> AppResult<LocalOcrBackfillStatus> {
    snapshot_local_ocr_status(app, day_key)
}

pub fn cancel_local_ocr_backfill(app: &AppHandle) -> AppResult<LocalOcrBackfillStatus> {
    // 先在 job 锁内置取消位再持久化暂停断点，且仅对 persist_resume=true 的全量/单日任务写暂停态，
    // 并在 DB 闭包内复核剩余量 > 0，杜绝 worker 刚好 100% 收尾后又把僵尸 "paused" 写回 kv。
    let (day_key, pause_meta) = {
        let mut j = local_ocr_rt().job.lock();
        j.cancel.store(true, Ordering::SeqCst);
        let dk = j.day_key.clone();
        let meta = if j.running && j.persist_resume {
            j.paused = true;
            Some(PersistedBackfillState {
                state: "paused".into(),
                scope: j.scope.clone().unwrap_or_else(|| "all".into()),
                day_key: j.day_key.clone(),
                include_failed: j.include_failed,
                batch_total: j.batch_total.max(j.total),
            })
        } else {
            None
        };
        (dk, meta)
    };
    let _ = state(app).db.with(|c| {
        if let Some(meta) = pause_meta {
            let (p, f) = repo::pending_ocr_counts(c, meta.day_key.as_deref()).unwrap_or((0, 0));
            let rem = if meta.include_failed { p + f } else { p };
            if rem > 0 {
                let _ = save_persisted_backfill_state(c, &meta);
            } else {
                clear_persisted_backfill_state(c);
            }
        } else if let Some(mut cur) = load_persisted_backfill_state(c) {
            if cur.state == "running" {
                let (p, f) = repo::pending_ocr_counts(c, cur.day_key.as_deref()).unwrap_or((0, 0));
                let rem = if cur.include_failed { p + f } else { p };
                if rem > 0 {
                    cur.state = "paused".into();
                    let _ = save_persisted_backfill_state(c, &cur);
                } else {
                    clear_persisted_backfill_state(c);
                }
            }
        }
        Ok(())
    });
    // 进度事件严格由 worker 线程独占发布，取消命令仅置取消位并返回快照（P1-B）。
    snapshot_local_ocr_status(app, day_key.as_deref())
}

/// 应用重启后自动续跑上次未完成的手动本地 OCR 补识（仅当上次处于 `"running"` 而非用户主动 `"paused"`）。
fn maybe_resume_persisted_backfill(app: &AppHandle) {
    if local_ocr_rt().job.lock().stopping || is_local_ocr_backfill_running() {
        return;
    }
    if !state(app).screen_record_settings().enabled {
        return;
    }
    let persisted = state(app)
        .db
        .with(|c| Ok(load_persisted_backfill_state(c)))
        .ok()
        .flatten();
    let Some(st) = persisted else {
        return;
    };
    if st.state != "running" {
        return;
    }
    let (pending, failed) = state(app)
        .db
        .with(|c| repo::pending_ocr_counts(c, st.day_key.as_deref()))
        .unwrap_or((0, 0));
    let rem = if st.include_failed { pending + failed } else { pending };
    if rem <= 0 {
        let _ = state(app).db.with(|c| {
            clear_persisted_backfill_state(c);
            Ok(())
        });
        return;
    }
    tracing::info!(
        pending = rem,
        batch_total = st.batch_total,
        "检测到上次退出前未完成的本地 OCR 补识，正在自动继续"
    );
    let _ = start_local_ocr_backfill(app, &st.scope, st.day_key.as_deref(), st.include_failed, None);
}

/// 键鼠活动判定阈值（毫秒）：空闲自动补识期间一旦系统空闲时长低于此值（说明用户动了鼠标或按了键），立即暂停并释放内存。
const ACTIVE_INPUT_IDLE_THRESHOLD_MS: u64 = 1_500;

#[inline]
pub(crate) fn should_trigger_idle_ocr(idle_ms: u64, threshold_secs: u32) -> bool {
    threshold_secs > 0 && idle_ms >= u64::from(threshold_secs).saturating_mul(1000)
}

#[inline]
pub(crate) fn should_abort_idle_ocr(idle_ms: u64) -> bool {
    idle_ms < ACTIVE_INPUT_IDLE_THRESHOLD_MS
}

pub fn is_local_ocr_backfill_running() -> bool {
    local_ocr_rt().job.lock().running
}

/// 若当前正在跑「空闲自动本地 OCR」，立刻置取消标志让其尽快退出并释放 OCR 引擎内存；
/// 绝不打断用户手动触发的补识任务。
pub fn cancel_auto_idle_backfill_and_release() -> bool {
    let j = local_ocr_rt().job.lock();
    if j.running && j.scope.as_deref() == Some("idle") {
        j.cancel.store(true, Ordering::SeqCst);
        return true;
    }
    false
}

/// 启动空闲自动本地 OCR 与敏感脱敏任务：仅处理 `pending` 帧，键鼠一活动立即中断并释放本地 OCR 进程。
pub fn start_idle_auto_ocr_backfill(app: &AppHandle) -> AppResult<LocalOcrBackfillStatus> {
    start_local_ocr_backfill(app, "idle", None, false, None)
}

/// 启动单并发按需/空闲本地 OCR 补识任务（`scope`: `"day"` | `"all"` | `"search"` | `"idle"`）。
/// 完成后立即释放空闲本地 OCR 子进程（`RapidOCR-json.exe` / `PaddleOCR-json.exe`），不留常驻内存。
pub fn start_local_ocr_backfill(
    app: &AppHandle,
    scope: &str,
    day_key: Option<&str>,
    include_failed: bool,
    limit: Option<usize>,
) -> AppResult<LocalOcrBackfillStatus> {
    let scope_norm = match scope.trim().to_ascii_lowercase().as_str() {
        "search" => "search",
        "all" => "all",
        "idle" => "idle",
        _ => "day",
    };
    let is_auto_idle = scope_norm == "idle";
    let day_filter: Option<String> = if matches!(scope_norm, "all" | "search" | "idle") {
        day_key
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    } else {
        Some(
            day_key
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(repo::today_day_key),
        )
    };
    let (pending_count, failed_count) = state(app)
        .db
        .with(|c| repo::pending_ocr_counts(c, day_filter.as_deref()))?;
    let target_total = if include_failed {
        (pending_count + failed_count).max(0) as usize
    } else {
        pending_count.max(0) as usize
    };
    let max_to_process = limit.map(|l| l.min(target_total)).unwrap_or(target_total);

    if max_to_process == 0 {
        if !is_auto_idle {
            let _ = state(app).db.with(|c| {
                clear_persisted_backfill_state(c);
                Ok(())
            });
        }
        return snapshot_local_ocr_status(app, day_filter.as_deref());
    }

    // 若用户点击手动补识时恰好有空闲自动补识在退场，先触发其取消并短暂让路，避免误报「已有任务正在进行」
    if !is_auto_idle && cancel_auto_idle_backfill_and_release() {
        let wait_started = Instant::now();
        while is_local_ocr_backfill_running() && wait_started.elapsed() < Duration::from_millis(1500) {
            std::thread::sleep(Duration::from_millis(40));
        }
    }

    let persist_resume = !is_auto_idle && limit.is_none();
    let prev_persisted = if persist_resume {
        state(app)
            .db
            .with(|c| Ok(load_persisted_backfill_state(c)))
            .ok()
            .flatten()
    } else {
        None
    };
    let (batch_total, batch_base_done) = if persist_resume {
        let bt = match prev_persisted.as_ref() {
            Some(p)
                if p.scope == scope_norm
                    && p.day_key == day_filter
                    && p.include_failed == include_failed
                    && p.batch_total > max_to_process =>
            {
                p.batch_total
            }
            _ => max_to_process,
        };
        let done_base = bt.saturating_sub(max_to_process);
        if !is_local_ocr_backfill_running() {
            let _ = state(app).db.with(|c| {
                save_persisted_backfill_state(
                    c,
                    &PersistedBackfillState {
                        state: "running".into(),
                        scope: scope_norm.to_string(),
                        day_key: day_filter.clone(),
                        include_failed,
                        batch_total: bt,
                    },
                )
            });
        }
        (bt, done_base)
    } else {
        (max_to_process, 0)
    };

    let job_id = uuid::Uuid::new_v4().simple().to_string();
    let app_bg = app.clone();
    let job_id_bg = job_id.clone();
    let day_bg = day_filter.clone();

    let launch_res = local_ocr_rt().try_launch_job_with_baseline(
        job_id,
        scope_norm.to_string(),
        day_filter,
        include_failed,
        persist_resume,
        max_to_process,
        batch_total,
        batch_base_done,
        pending_count,
        failed_count,
        move |cancel_flag, initial_status| {
            std::thread::Builder::new()
                .name("sr-local-ocr-backfill".into())
                .spawn(move || {
                    // RAII 兜底：无论正常完成还是异常 unwind，仅在全部收尾（释放引擎、广播终态事件）之后才将 running 复位为 false，
                    // 杜绝旧线程未完全退出时被新任务抢占覆盖 worker_handle（P1-B）。
                    struct WorkerFinishGuard {
                        job_id: String,
                    }
                    impl Drop for WorkerFinishGuard {
                        fn drop(&mut self) {
                            local_ocr_rt().finish_job(&self.job_id);
                        }
                    }
                    let _finish_guard = WorkerFinishGuard {
                        job_id: job_id_bg.clone(),
                    };

                    // 空闲自动模式挂载 150ms 轻量键鼠看门狗：鼠标一动或键盘一按立刻置取消位并退出，
                    // 退出后立刻释放 RapidOCR/PaddleOCR 子进程内存，绝不抢占用户前台体验。
                    let watchdog_stop = Arc::new(AtomicBool::new(false));
                    struct WatchdogStopGuard {
                        stop: Arc<AtomicBool>,
                        handle: Option<std::thread::JoinHandle<()>>,
                    }
                    impl Drop for WatchdogStopGuard {
                        fn drop(&mut self) {
                            self.stop.store(true, Ordering::SeqCst);
                            if let Some(h) = self.handle.take() {
                                let _ = h.join();
                            }
                        }
                    }
                    let _watchdog = if is_auto_idle {
                        let stop_c = Arc::clone(&watchdog_stop);
                        let cancel_c = Arc::clone(&cancel_flag);
                        let h = std::thread::Builder::new()
                            .name("sr-idle-ocr-watchdog".into())
                            .spawn(move || {
                                while !stop_c.load(Ordering::SeqCst) && !cancel_c.load(Ordering::SeqCst) {
                                    if should_abort_idle_ocr(crate::platform::system_idle_ms()) {
                                        cancel_c.store(true, Ordering::SeqCst);
                                        break;
                                    }
                                    std::thread::sleep(Duration::from_millis(150));
                                }
                            })
                            .ok();
                        Some(WatchdogStopGuard {
                            stop: watchdog_stop,
                            handle: h,
                        })
                    } else {
                        None
                    };

                    // 初始 running=true 事件由成功启动的 worker 线程发出，确保 spawn 失败绝不广播假运行态，且事件严格有序（P2-3）
                    if !cancel_flag.load(Ordering::SeqCst) {
                        let _ = app_bg.emit(events::SCREEN_RECORD_LOCAL_OCR_PROGRESS, &initial_status);
                    }

                    let mut cursor: Option<(i64, i64)> = None;
                    let mut processed_total = 0usize;
                    let mut est_pending = pending_count;
                    let mut est_failed = failed_count;
                    let mut since_sync = 0usize;

                    'outer: while processed_total < max_to_process
                        && !cancel_flag.load(Ordering::SeqCst)
                    {
                        let batch_lim = (max_to_process - processed_total).min(32) as i64;
                        let batch = match state(&app_bg).db.with(|c| {
                            repo::list_pending_ocr_frame_ids_cursor(
                                c,
                                day_bg.as_deref(),
                                include_failed,
                                cursor,
                                batch_lim,
                            )
                        }) {
                            Ok(v) if !v.is_empty() => v,
                            _ => break,
                        };

                        for (fid, ts_ms, expected_rev) in batch {
                            cursor = Some((ts_ms, fid));
                            if is_auto_idle && should_abort_idle_ocr(crate::platform::system_idle_ms()) {
                                cancel_flag.store(true, Ordering::SeqCst);
                            }
                            if cancel_flag.load(Ordering::SeqCst)
                                || processed_total >= max_to_process
                            {
                                break 'outer;
                            }
                            // 若有高优先级手动单帧重识别在等待，先短暂让出串行执行锁
                            while local_ocr_rt().manual_waiters.load(Ordering::Acquire) > 0
                                && !cancel_flag.load(Ordering::SeqCst)
                            {
                                std::thread::sleep(Duration::from_millis(25));
                            }
                            if cancel_flag.load(Ordering::SeqCst) {
                                break 'outer;
                            }

                            {
                                let mut j = local_ocr_rt().job.lock();
                                if j.job_id.as_deref() == Some(job_id_bg.as_str()) {
                                    j.active_frame_id = Some(fid);
                                }
                            }

                            let outcome = {
                                let _serial = local_ocr_rt().serial_worker.lock();
                                process_frame_local_atomic(
                                    &app_bg,
                                    fid,
                                    &cancel_flag,
                                    None,
                                    LocalOcrPrecondition {
                                        expected_file_rev: Some(expected_rev),
                                        allow_done_or_legacy: false,
                                        include_failed,
                                    },
                                )
                            };

                            processed_total += 1;
                            since_sync += 1;
                            {
                                let mut j = local_ocr_rt().job.lock();
                                if j.job_id.as_deref() == Some(job_id_bg.as_str()) {
                                    j.processed = processed_total;
                                    j.active_frame_id = None;
                                    match &outcome {
                                        Ok(LocalFrameProcessOutcome::Done {
                                            was_pending,
                                            was_failed,
                                            ..
                                        }) => {
                                            j.succeeded += 1;
                                            if *was_pending {
                                                est_pending = (est_pending - 1).max(0);
                                            } else if *was_failed {
                                                est_failed = (est_failed - 1).max(0);
                                            }
                                        }
                                        Ok(LocalFrameProcessOutcome::Skipped) => j.skipped += 1,
                                        Ok(LocalFrameProcessOutcome::Failed {
                                            was_pending,
                                            ..
                                        }) => {
                                            j.failed += 1;
                                            if *was_pending {
                                                est_pending = (est_pending - 1).max(0);
                                                est_failed += 1;
                                            }
                                        }
                                        Err(_) => j.failed += 1,
                                    }
                                }
                            }
                            // 仅每 20 帧从 SQLite 重同步一次准确计数，避免每帧全量 COUNT 聚合造成 O(N²) 扫描
                            if since_sync >= 20 {
                                since_sync = 0;
                                if let Ok((p, f)) = state(&app_bg)
                                    .db
                                    .with(|c| repo::pending_ocr_counts(c, day_bg.as_deref()))
                                {
                                    est_pending = p;
                                    est_failed = f;
                                }
                            }
                            let snap = build_local_ocr_status_from_counts(est_pending, est_failed);
                            let _ = app_bg.emit(events::SCREEN_RECORD_LOCAL_OCR_PROGRESS, &snap);
                        }
                    }

                    if is_auto_idle && cancel_flag.load(Ordering::SeqCst) {
                        tracing::info!(
                            processed = processed_total,
                            "检测到键鼠活动，已立即暂停空闲本地 OCR 并释放引擎内存"
                        );
                    }
                    // 补识结束或取消后：先释放空闲 OCR 子进程（470MB -> 0MB），再由 worker 独占广播终态事件；
                    // 即使最终 DB 计数查询失败，亦回退使用内存中已跟踪的 `(est_pending, est_failed)` 确保必发 running=false 终态（P1-B）。
                    if local_ocr_rt().manual_waiters.load(Ordering::Acquire) == 0 {
                        let _ = ocr::release_idle_engines(&app_bg);
                    }
                    let final_counts = state(&app_bg)
                        .db
                        .with(|c| repo::pending_ocr_counts(c, day_bg.as_deref()))
                        .ok();
                    let (final_p, final_f) = final_counts.unwrap_or((est_pending, est_failed));
                    let remaining_after = if include_failed {
                        (final_p + final_f).max(0)
                    } else {
                        final_p.max(0)
                    };
                    if persist_resume {
                        let is_stopping = local_ocr_rt().job.lock().stopping;
                        let was_cancelled = cancel_flag.load(Ordering::SeqCst);
                        if remaining_after == 0 || (!was_cancelled && !is_stopping) {
                            // 正常跑完本批（即使期间新抓拍了帧，或重试失败帧仍有坏图）必须清除 "running" 断点，防止下次重启无限自启
                            local_ocr_rt().job.lock().paused = false;
                            let _ = state(&app_bg).db.with(|c| {
                                clear_persisted_backfill_state(c);
                                Ok(())
                            });
                        } else if was_cancelled && !is_stopping {
                            local_ocr_rt().job.lock().paused = true;
                            let _ = state(&app_bg).db.with(|c| {
                                if let Some(mut cur) = load_persisted_backfill_state(c) {
                                    if cur.state == "running" {
                                        cur.state = "paused".into();
                                        let _ = save_persisted_backfill_state(c, &cur);
                                    }
                                }
                                Ok(())
                            });
                        }
                        // 仅当 is_stopping == true && remaining_after > 0（软件退出中断）时保留 kv 中 state="running" 供下次启动续跑
                    } else if is_auto_idle && final_p <= 0 {
                        let _ = state(&app_bg).db.with(|c| {
                            if load_persisted_backfill_state(c)
                                .is_some_and(|p| !p.include_failed && p.day_key.is_none())
                            {
                                clear_persisted_backfill_state(c);
                            }
                            Ok(())
                        });
                    }
                    let mut final_snap = local_ocr_rt()
                        .build_terminal_status(final_counts, (est_pending, est_failed));
                    // 空闲自动补识结束时，若 kv 中存在用户之前手动暂停的全局补识断点，保留其暂停进度避免覆盖设置/搜索页 UI
                    if is_auto_idle {
                        if let Ok(Some(p)) = state(&app_bg)
                            .db
                            .with(|c| Ok(load_persisted_backfill_state(c)))
                        {
                            if p.state == "paused" && p.day_key.is_none() {
                                let p_rem = if p.include_failed {
                                    (final_p + final_f).max(0) as usize
                                } else {
                                    final_p.max(0) as usize
                                };
                                if p_rem > 0 {
                                    let bt = p.batch_total.max(p_rem);
                                    final_snap.paused = true;
                                    final_snap.auto_idle = false;
                                    final_snap.scope = Some(p.scope);
                                    final_snap.batch_total = bt;
                                    final_snap.batch_done = bt.saturating_sub(p_rem);
                                }
                            }
                        }
                    }
                    let _ = app_bg.emit(events::SCREEN_RECORD_LOCAL_OCR_PROGRESS, &final_snap);
                    let _ = app_bg.emit(events::SCREEN_RECORD_CHANGED, Some("frames"));
                })
        },
    );
    if launch_res.is_err() && persist_resume && !is_local_ocr_backfill_running() {
        let _ = state(app).db.with(|c| {
            if let Some(prev) = prev_persisted {
                let _ = save_persisted_backfill_state(c, &prev);
            } else {
                clear_persisted_backfill_state(c);
            }
            Ok(())
        });
    }
    launch_res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn siliconflow_ocr_scores_higher_than_local_and_system() {
        let sample = "屏幕时间设置\n自动录制与隐私保护\n每 5 秒截取一帧并建立全文索引";
        let sf = compute_ocr_confidence(OcrEngineTier::SiliconFlowSpecial, None, sample).unwrap();
        let paddle = compute_ocr_confidence(OcrEngineTier::Paddle, Some(0.92), sample).unwrap();
        let rapid = compute_ocr_confidence(OcrEngineTier::Rapid, Some(0.86), sample).unwrap();
        let sys = compute_ocr_confidence(OcrEngineTier::System, Some(1.0), sample).unwrap();
        assert!(sf > paddle, "sf={sf} paddle={paddle}");
        assert!(paddle > rapid, "paddle={paddle} rapid={rapid}");
        assert!(rapid > sys, "rapid={rapid} sys={sys}");
        assert!(sf >= 0.94);
    }

    #[test]
    fn fragmented_system_ocr_receives_penalty_and_empty_is_none() {
        let clean = "这是正常完整的一行中文说明文字\n第二行也是完整的产品界面内容";
        let fragmented = "设\n置\n0\nG\n用\n中\n+\n界\n12";
        let c_clean = compute_ocr_confidence(OcrEngineTier::System, None, clean).unwrap();
        let c_frag = compute_ocr_confidence(OcrEngineTier::System, None, fragmented).unwrap();
        assert!(c_clean - c_frag >= 0.12, "clean={c_clean} frag={c_frag}");
        assert!(compute_ocr_confidence(OcrEngineTier::System, None, "   \n  ").is_none());
    }

    #[test]
    fn local_only_and_offline_mode_block_cloud_ocr() {
        // 旧配置即使为 background_slow，未显式开启 allow_cloud_ocr 时一律禁止（B1）
        assert!(!cloud_ocr_allowed_for_cfg(false, "background_slow", false));
        assert!(!cloud_ocr_allowed_for_cfg(false, "manual", false));
        // 空字符串或未知模式即使 allow_cloud_ocr=true 也 fail-closed 拒绝（B1）
        assert!(!cloud_ocr_allowed_for_cfg(true, "", false));
        assert!(!cloud_ocr_allowed_for_cfg(true, "unknown_mode", false));
        // local_only 与 offline_mode 强制拒绝
        assert!(!cloud_ocr_allowed_for_cfg(true, "local_only", false));
        assert!(!cloud_ocr_allowed_for_cfg(true, "LOCAL_ONLY", false));
        assert!(!cloud_ocr_allowed_for_cfg(true, "background_slow", true));
        assert!(!cloud_ocr_allowed_for_cfg(true, "manual", true));
        // 仅显式授权 + 合法模式 + 在线才放行
        assert!(cloud_ocr_allowed_for_cfg(true, "background_slow", false));
        assert!(cloud_ocr_allowed_for_cfg(true, "smart_low_conf", false));
        assert!(cloud_ocr_allowed_for_cfg(true, "manual", false));
    }

    #[test]
    fn idle_ocr_trigger_and_active_input_abort_predicates() {
        assert!(!should_trigger_idle_ocr(300_000, 0));
        assert!(!should_trigger_idle_ocr(119_999, 120));
        assert!(should_trigger_idle_ocr(120_000, 120));
        assert!(should_trigger_idle_ocr(60_000, 60));

        assert!(should_abort_idle_ocr(0));
        assert!(should_abort_idle_ocr(800));
        assert!(!should_abort_idle_ocr(2_000));
        assert!(!should_abort_idle_ocr(120_000));
    }

    #[test]
    fn stage4_offline_pauses_custom_vlm_and_persists_daily_ocr_budget() {
        // 1. 离线态暂停全部云端/自定义 VLM 引擎且保留队列不误耗（P2-04）
        assert_eq!(
            decide_upgrade_worker_action(true, "smart_low_conf", true, "custom_vlm"),
            UpgradeWorkerAction::PauseKeepQueue
        );
        assert_eq!(
            decide_upgrade_worker_action(true, "background_slow", true, "siliconflow"),
            UpgradeWorkerAction::PauseKeepQueue
        );
        assert_eq!(
            decide_upgrade_worker_action(true, "manual", false, "custom_vlm"),
            UpgradeWorkerAction::ClearAndPause
        );
        assert_eq!(
            decide_upgrade_worker_action(true, "smart_low_conf", false, "custom_vlm"),
            UpgradeWorkerAction::Run
        );

        // 2. 日额度按请求持久化在 SQLite kv，重读/重启不重置，达上限立即拦截（P2-04 / D5）
        let db = crate::storage::Db::open_in_memory().unwrap();
        let dk = "2026-12-12";
        db.with(|c| {
            assert_eq!(get_daily_cloud_ocr_requests(c, dk), 0);
            assert_eq!(try_consume_daily_cloud_ocr_budget(c, dk, 2)?, (true, 1));
            assert_eq!(try_consume_daily_cloud_ocr_budget(c, dk, 2)?, (true, 2));
            assert_eq!(try_consume_daily_cloud_ocr_budget(c, dk, 2)?, (false, 2));
            assert_eq!(get_daily_cloud_ocr_requests(c, dk), 2);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn stage4_r2_b1_budget_refund_on_revoke_offline_requeue_and_disk_persistence() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::sync::{mpsc, Arc};

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();

        let tmp_dir = std::env::temp_dir().join(format!(
            "dato-ocr-b1-budget-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let db_path = tmp_dir.join("ocr_budget.db");
        let dk = "2026-12-12";

        let db = Arc::new(crate::storage::Db::open(&db_path).unwrap());
        let frame_id: i64 = db
            .with(|c| {
                let app = repo::upsert_app(
                    c,
                    &repo::UpsertAppParams {
                        exe_key: "code.exe",
                        display_name: "VS Code",
                        exe_path: None,
                        icon_rel_path: None,
                        dominant_color: None,
                        default_stage: "flow",
                    },
                )?;
                c.execute(
                    "INSERT INTO sr_frames (ts_ms, app_id, rel_path, width, height, bytes, dhash_hex, ocr_text, redactions_json, ocr_engine, ocr_confidence)
                     VALUES (1000000, ?1, 'f1.jpg', 100, 100, 1000, '00', 'hi', '[]', 'system', 0.45)",
                    [app.id],
                )?;
                Ok(c.last_insert_rowid())
            })
            .unwrap();

        // 场景 1：DB 锁阻塞期间撤权/切 local_only -> 锁后复核拦截，远程调用 0 次，日额度完整退回 0（B1）
        {
            let allowed = Arc::new(AtomicBool::new(true));
            let remote_calls = Arc::new(AtomicUsize::new(0));
            let (locked_tx, locked_rx) = mpsc::channel();
            let (release_tx, release_rx) = mpsc::channel();
            let db_bg = db.clone();
            let allowed_bg = allowed.clone();

            let holder = std::thread::spawn(move || {
                db_bg
                    .with(|_| {
                        locked_tx.send(()).unwrap();
                        release_rx.recv().unwrap();
                        // 在释放 DB 锁前撤权，确保调用方拿锁预留后在锁外最终复核命中撤权
                        allowed_bg.store(false, Ordering::SeqCst);
                        Ok(())
                    })
                    .unwrap();
            });
            locked_rx.recv().unwrap();

            let db_for_task = db.clone();
            let allowed_for_gate = allowed.clone();
            let calls_for_dispatch = remote_calls.clone();
            let release_after_first_gate = Arc::new(AtomicUsize::new(0));
            let release_tx_opt = Arc::new(parking_lot::Mutex::new(Some(release_tx)));

            let outcome = rt.block_on(verify_reserve_and_dispatch_background_ocr(
                &db_for_task,
                frame_id,
                "siliconflow",
                Some((dk, 2)),
                move || {
                    let n = release_after_first_gate.fetch_add(1, Ordering::SeqCst);
                    if n == 0 {
                        // 首次锁前门禁通过后释放后台持锁线程（后台线程会在解锁前把 allowed 改为 false）
                        if let Some(tx) = release_tx_opt.lock().take() {
                            let _ = tx.send(());
                        }
                    }
                    LiveOcrGate {
                        allowed: allowed_for_gate.load(Ordering::SeqCst),
                        offline: false,
                        primary: "siliconflow".into(),
                        target_fingerprint: "siliconflow".into(),
                    }
                },
                move |_| {
                    let c = calls_for_dispatch.clone();
                    async move {
                        c.fetch_add(1, Ordering::SeqCst);
                        Ok::<_, AppError>(("siliconflow".to_string(), "ok".to_string(), Some(0.95)))
                    }
                },
            ));
            holder.join().unwrap();

            assert!(matches!(outcome, Ok(BackgroundOcrDispatch::Skipped)));
            assert_eq!(remote_calls.load(Ordering::SeqCst), 0, "revoked auth must trigger 0 remote calls");
            let used_after_revoke = db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap();
            assert_eq!(used_after_revoke, 0, "reserved budget must be refunded when revoked");
        }

        // 场景 2：取任务/预算预留后切离线 -> 返回 PausedRequeue，零外发，额度退回 0，熔断器不计失败（B1）
        {
            let gate_calls = Arc::new(AtomicUsize::new(0));
            let remote_calls = Arc::new(AtomicUsize::new(0));
            let calls_for_dispatch = remote_calls.clone();

            let outcome = rt.block_on(verify_reserve_and_dispatch_background_ocr(
                &db,
                frame_id,
                "siliconflow",
                Some((dk, 2)),
                move || {
                    let n = gate_calls.fetch_add(1, Ordering::SeqCst);
                    let offline = n >= 1; // 预留后立即切离线
                    LiveOcrGate {
                        allowed: !offline,
                        offline,
                        primary: "siliconflow".into(),
                        target_fingerprint: "siliconflow".into(),
                    }
                },
                move |_| {
                    let c = calls_for_dispatch.clone();
                    async move {
                        c.fetch_add(1, Ordering::SeqCst);
                        Ok::<_, AppError>(("siliconflow".to_string(), "ok".to_string(), Some(0.95)))
                    }
                },
            ));
            assert!(matches!(outcome, Ok(BackgroundOcrDispatch::PausedRequeue)));
            assert_eq!(remote_calls.load(Ordering::SeqCst), 0, "offline switch must trigger 0 remote calls");
            let used_after_offline = db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap();
            assert_eq!(used_after_offline, 0, "reserved budget must be refunded on offline pause");
            assert_eq!(
                ai_health::breaker_snapshot().consecutive_failures,
                0,
                "offline pause must not trip shared circuit breaker"
            );
        }

        // 场景 3：真实远程失败（429/timeout）各消耗 1 次持久化额度，重开磁盘库仍为 2，第 3 次在发包前被拦截（B1 / D5）
        {
            let remote_calls = Arc::new(AtomicUsize::new(0));
            for err_msg in ["HTTP 429 rate limit", "request timeout"] {
                let c_ref = remote_calls.clone();
                let res = rt.block_on(verify_reserve_and_dispatch_background_ocr(
                    &db,
                    frame_id,
                    "siliconflow",
                    Some((dk, 2)),
                    || LiveOcrGate {
                        allowed: true,
                        offline: false,
                        primary: "siliconflow".into(),
                        target_fingerprint: "siliconflow".into(),
                    },
                    move |_| {
                        let c_ref = c_ref.clone();
                        async move {
                            c_ref.fetch_add(1, Ordering::SeqCst);
                            Err::<(String, String, Option<f64>), AppError>(AppError::msg(err_msg))
                        }
                    },
                ));
                assert!(res.is_err(), "remote error must propagate");
            }
            assert_eq!(remote_calls.load(Ordering::SeqCst), 2);

            // 模拟应用重启：关闭句柄后重新打开同一磁盘库
            drop(db);
            let reopened = crate::storage::Db::open(&db_path).unwrap();
            let persisted = reopened
                .with(|c| Ok(get_daily_cloud_ocr_requests(c, dk)))
                .unwrap();
            assert_eq!(persisted, 2, "persisted daily cloud OCR budget must survive DB reopen");

            // 第 3 次达到日上限，必须在发包前被跳过（零新增远程调用）
            let c_ref = remote_calls.clone();
            let third = rt.block_on(verify_reserve_and_dispatch_background_ocr(
                &reopened,
                frame_id,
                "siliconflow",
                Some((dk, 2)),
                || LiveOcrGate {
                    allowed: true,
                    offline: false,
                    primary: "siliconflow".into(),
                    target_fingerprint: "siliconflow".into(),
                },
                move |_| {
                    let c_ref = c_ref.clone();
                    async move {
                        c_ref.fetch_add(1, Ordering::SeqCst);
                        Ok::<_, AppError>(("siliconflow".to_string(), "ok".to_string(), Some(0.95)))
                    }
                },
            ));
            assert!(matches!(third, Ok(BackgroundOcrDispatch::Skipped)));
            assert_eq!(remote_calls.load(Ordering::SeqCst), 2, "exhausted daily cap must block 3rd remote call");
        }

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn stage4_r3_b1_real_http_per_attempt_gate_retry_budget_fingerprint_and_requeue() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::sync::{mpsc, Arc};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();

        let tmp_dir = std::env::temp_dir().join(format!(
            "dato-ocr-r3-b1-http-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let db_path = tmp_dir.join("ocr_r3_http.db");

        let db = Arc::new(crate::storage::Db::open(&db_path).unwrap());
        let frame_id: i64 = db
            .with(|c| {
                let app = repo::upsert_app(
                    c,
                    &repo::UpsertAppParams {
                        exe_key: "code.exe",
                        display_name: "VS Code",
                        exe_path: None,
                        icon_rel_path: None,
                        dominant_color: None,
                        default_stage: "flow",
                    },
                )?;
                c.execute(
                    "INSERT INTO sr_frames (ts_ms, app_id, rel_path, width, height, bytes, dhash_hex, ocr_text, redactions_json, ocr_engine, ocr_confidence)
                     VALUES (1000000, ?1, 'f1.jpg', 100, 100, 1000, '00', 'hi', '[]', 'system', 0.45)",
                    [app.id],
                )?;
                Ok(c.last_insert_rowid())
            })
            .unwrap();

        // 构造真实本地回环 HTTP 模拟服务器（按 scripted responses 逐次响应并精确计数）
        let spawn_mock_http = |responses: Vec<(u16, String, Option<Arc<AtomicBool>>)>| -> (String, Arc<AtomicUsize>) {
            let hits = Arc::new(AtomicUsize::new(0));
            let hits_srv = hits.clone();
            let listener = rt.block_on(TcpListener::bind("127.0.0.1:0")).unwrap();
            let addr = listener.local_addr().unwrap();
            rt.spawn(async move {
                for (status, body, revoke_on_hit) in responses {
                    let Ok((mut sock, _)) = listener.accept().await else {
                        break;
                    };
                    let mut buf = [0u8; 4096];
                    let _ = sock.read(&mut buf).await;
                    hits_srv.fetch_add(1, Ordering::SeqCst);
                    if let Some(flag) = revoke_on_hit {
                        flag.store(false, Ordering::SeqCst);
                    }
                    let reason = match status {
                        200 => "OK",
                        400 => "Bad Request",
                        422 => "Unprocessable Entity",
                        _ => "Error",
                    };
                    let content_type = if status == 200 {
                        "text/event-stream"
                    } else {
                        "application/json"
                    };
                    let resp = format!(
                        "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                    let _ = sock.shutdown().await;
                }
            });
            (format!("http://{addr}"), hits)
        };

        let mk_anthropic_target = |base_url: &str| PreparedCloudOcrTarget::CustomAnthropic {
            canonical: "custom_vlm:prov_a/claude-vision".into(),
            target_fingerprint: format!("custom_vlm:prov_a/{base_url}/claude-vision"),
            prepared: ai::PreparedExplicitStream {
                provider: crate::settings::AiProvider {
                    id: "prov_a".into(),
                    name: "Anthropic Mock".into(),
                    kind: "anthropic".into(),
                    base_url: base_url.to_string(),
                    models: vec!["claude-vision".into()],
                    enabled: true,
                },
                model_name: "claude-vision".into(),
                key: Some("test-key".into()),
                client: reqwest::Client::builder().no_proxy().build().unwrap(),
            },
            img_b64: "iVBORw0KGgo=".into(),
        };

        let anthropic_ok_sse = "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"OCR OK 2026\"}}\n\ndata: {\"type\":\"message_stop\"}\n\n".to_string();

        // 1. Anthropic DB 锁阻塞期间撤权 -> HTTP 0 次、额度 0、熔断 0
        {
            let dk = "2026-12-01";
            let (base_url, hits) = spawn_mock_http(vec![(200, anthropic_ok_sse.clone(), None)]);
            let target = mk_anthropic_target(&base_url);
            let fp = target.target_fingerprint().to_string();

            let allowed = Arc::new(AtomicBool::new(true));
            let (locked_tx, locked_rx) = mpsc::channel();
            let (release_tx, release_rx) = mpsc::channel();
            let db_bg = db.clone();
            let allowed_bg = allowed.clone();
            let holder = std::thread::spawn(move || {
                db_bg
                    .with(|_| {
                        locked_tx.send(()).unwrap();
                        release_rx.recv().unwrap();
                        allowed_bg.store(false, Ordering::SeqCst);
                        Ok(())
                    })
                    .unwrap();
            });
            locked_rx.recv().unwrap();

            let gate_calls = Arc::new(AtomicUsize::new(0));
            let release_opt = Arc::new(Mutex::new(Some(release_tx)));
            let allowed_gate = allowed.clone();
            let res = rt.block_on(execute_prepared_background_ocr_gated(
                &db,
                frame_id,
                "custom_vlm",
                target,
                Some((dk, 5)),
                move || {
                    if gate_calls.fetch_add(1, Ordering::SeqCst) == 0 {
                        if let Some(tx) = release_opt.lock().take() {
                            let _ = tx.send(());
                        }
                    }
                    LiveOcrGate {
                        allowed: allowed_gate.load(Ordering::SeqCst),
                        offline: false,
                        primary: "custom_vlm".into(),
                        target_fingerprint: fp.clone(),
                    }
                },
            ));
            holder.join().unwrap();

            assert!(matches!(res, Ok(BackgroundOcrDispatch::Skipped)));
            assert_eq!(hits.load(Ordering::SeqCst), 0);
            assert_eq!(db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap(), 0);
            assert_eq!(ai_health::breaker_snapshot().consecutive_failures, 0);
        }

        // 2. SiliconFlow 预编码完成后切离线 -> HTTP 0、额度 0，驱动真实队列更新把任务放回队头且熔断 0
        {
            let dk = "2026-12-02";
            let (base_url, hits) = spawn_mock_http(vec![(200, "{}".into(), None)]);
            let img = siliconflow::make_probe_image();
            let data_url = siliconflow::prepare_openai_compat_data_url(&img).unwrap();
            let target = PreparedCloudOcrTarget::SiliconFlow {
                canonical: "siliconflow:ocr-m".into(),
                target_fingerprint: format!("siliconflow:{base_url}/ocr-m"),
                client: reqwest::Client::builder().no_proxy().build().unwrap(),
                url: siliconflow::openai_compat_endpoint_url(&base_url),
                api_key: "sk-test".into(),
                model: "ocr-m".into(),
                data_url,
            };
            let fp = target.target_fingerprint().to_string();
            let n = Arc::new(AtomicUsize::new(0));
            let res = rt.block_on(execute_prepared_background_ocr_gated(
                &db,
                frame_id,
                "siliconflow",
                target,
                Some((dk, 5)),
                move || {
                    let offline = n.fetch_add(1, Ordering::SeqCst) >= 1;
                    LiveOcrGate {
                        allowed: !offline,
                        offline,
                        primary: "siliconflow".into(),
                        target_fingerprint: fp.clone(),
                    }
                },
            ));
            assert!(matches!(res, Ok(BackgroundOcrDispatch::PausedRequeue)));
            assert_eq!(hits.load(Ordering::SeqCst), 0);
            let used = db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap();
            assert_eq!(used, 0);

            let mut q = UpgradeQueueState::default();
            let job = UpgradeJob { frame_id, priority: 2 };
            apply_background_ocr_outcome_to_queue(
                &mut q,
                job,
                "siliconflow",
                BackgroundOcrOutcome::PausedRequeue,
                used,
            );
            assert_eq!(q.jobs.front().map(|j| j.frame_id), Some(frame_id), "offline pause must requeue job at front");
            assert_eq!(ai_health::breaker_snapshot().consecutive_failures, 0);
        }

        // 3. 同为 custom_vlm，准备后禁用服务商或移除模型（target_fingerprint 失效）-> 0 请求、0 额度
        {
            let dk = "2026-12-03";
            let (base_url, hits) = spawn_mock_http(vec![(200, "{}".into(), None)]);
            let target = PreparedCloudOcrTarget::CustomOpenAi {
                canonical: "custom_vlm:prov_a/m1".into(),
                target_fingerprint: format!("custom_vlm:prov_a/{base_url}/m1"),
                client: reqwest::Client::builder().no_proxy().build().unwrap(),
                url: siliconflow::openai_compat_endpoint_url(&base_url),
                api_key: "k".into(),
                model: "m1".into(),
                data_url: "data:image/png;base64,iVBORw0KGgo=".into(),
            };
            let res = rt.block_on(execute_prepared_background_ocr_gated(
                &db,
                frame_id,
                "custom_vlm",
                target,
                Some((dk, 5)),
                || LiveOcrGate {
                    allowed: true,
                    offline: false,
                    primary: "custom_vlm".into(),
                    // 服务商被禁用或模型被移除后指纹变为空/其他目标
                    target_fingerprint: String::new(),
                },
            ));
            assert!(matches!(res, Ok(BackgroundOcrDispatch::Skipped)));
            assert_eq!(hits.load(Ordering::SeqCst), 0);
            assert_eq!(db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap(), 0);
        }

        // 4. 日额度为 1，首个 Anthropic 请求返回 400 -> 仅发 1 次 HTTP，第 2 次降级重试被日额度拦截，持久计数 = 1
        {
            let dk = "2026-12-04";
            let (base_url, hits) = spawn_mock_http(vec![
                (400, r#"{"error":{"message":"effort unsupported"}}"#.into(), None),
                (200, anthropic_ok_sse.clone(), None),
            ]);
            let target = mk_anthropic_target(&base_url);
            let fp = target.target_fingerprint().to_string();
            let res = rt.block_on(execute_prepared_background_ocr_gated(
                &db,
                frame_id,
                "custom_vlm",
                target,
                Some((dk, 1)),
                move || LiveOcrGate {
                    allowed: true,
                    offline: false,
                    primary: "custom_vlm".into(),
                    target_fingerprint: fp.clone(),
                },
            ));
            assert!(res.is_err(), "2nd fallback attempt must be blocked by daily_cap=1");
            assert_eq!(hits.load(Ordering::SeqCst), 1, "HTTP calls must be strictly 1");
            assert_eq!(db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap(), 1);
        }

        // 5. 首次请求在等待响应期间被撤权，随后返回 400 -> 严禁发出第 2 次降级重试，HTTP 总计 1 次，计数 = 1
        {
            let dk = "2026-12-05";
            let allowed = Arc::new(AtomicBool::new(true));
            let (base_url, hits) = spawn_mock_http(vec![
                (400, r#"{"error":{"message":"effort unsupported"}}"#.into(), Some(allowed.clone())),
                (200, anthropic_ok_sse.clone(), None),
            ]);
            let target = mk_anthropic_target(&base_url);
            let fp = target.target_fingerprint().to_string();
            let allowed_gate = allowed.clone();
            let res = rt.block_on(execute_prepared_background_ocr_gated(
                &db,
                frame_id,
                "custom_vlm",
                target,
                Some((dk, 5)),
                move || LiveOcrGate {
                    allowed: allowed_gate.load(Ordering::SeqCst),
                    offline: false,
                    primary: "custom_vlm".into(),
                    target_fingerprint: fp.clone(),
                },
            ));
            assert!(res.is_err(), "revoked auth before 400 retry must block 2nd upload");
            assert_eq!(hits.load(Ordering::SeqCst), 1, "total HTTP calls must be 1");
            assert_eq!(db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap(), 1);
        }

        // 6. 日额度为 2，首个请求返回 422，第 2 个成功 -> HTTP = 2，重开磁盘库持久计数仍为 2
        {
            let dk = "2026-12-06";
            let (base_url, hits) = spawn_mock_http(vec![
                (422, r#"{"error":{"message":"thinking invalid"}}"#.into(), None),
                (200, anthropic_ok_sse, None),
            ]);
            let target = mk_anthropic_target(&base_url);
            let fp = target.target_fingerprint().to_string();
            let res = rt.block_on(execute_prepared_background_ocr_gated(
                &db,
                frame_id,
                "custom_vlm",
                target,
                Some((dk, 2)),
                move || LiveOcrGate {
                    allowed: true,
                    offline: false,
                    primary: "custom_vlm".into(),
                    target_fingerprint: fp.clone(),
                },
            ));
            match res {
                Ok(BackgroundOcrDispatch::Dispatched((_, text, _))) => {
                    assert_eq!(text.trim(), "OCR OK 2026");
                }
                other => panic!("expected Dispatched after 422 fallback, got {other:?}"),
            }
            assert_eq!(hits.load(Ordering::SeqCst), 2, "must count both 422 attempt and retry attempt");
            drop(db);
            let reopened = crate::storage::Db::open(&db_path).unwrap();
            assert_eq!(
                reopened.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap(),
                2,
                "persisted budget=2 must survive DB reopen"
            );
        }

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn stage4_r4_b1a_b1b_b5a_auto_in_memory_gate_no_redirect_and_bad_request_prep() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::sync::Arc;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();

        let tmp_dir = std::env::temp_dir().join(format!(
            "dato-ocr-r4-b1-b5-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let db_path = tmp_dir.join("ocr_r4.db");
        let db = Arc::new(crate::storage::Db::open(&db_path).unwrap());
        let frame_id: i64 = db
            .with(|c| {
                let app = repo::upsert_app(
                    c,
                    &repo::UpsertAppParams {
                        exe_key: "code.exe",
                        display_name: "VS Code",
                        exe_path: None,
                        icon_rel_path: None,
                        dominant_color: None,
                        default_stage: "flow",
                    },
                )?;
                c.execute(
                    "INSERT INTO sr_frames (ts_ms, app_id, rel_path, width, height, bytes, dhash_hex, ocr_text, redactions_json, ocr_engine, ocr_confidence)
                     VALUES (2000000, ?1, 'f2.jpg', 100, 100, 1000, '00', 'hi', '[]', 'system', 0.40)",
                    [app.id],
                )?;
                Ok(c.last_insert_rowid())
            })
            .unwrap();

        let spawn_raw_http = |responses: Vec<(u16, String, String, Option<Arc<AtomicBool>>)>| -> (String, Arc<AtomicUsize>) {
            let hits = Arc::new(AtomicUsize::new(0));
            let hits_srv = hits.clone();
            let listener = rt.block_on(TcpListener::bind("127.0.0.1:0")).unwrap();
            let addr = listener.local_addr().unwrap();
            rt.spawn(async move {
                for (status, extra_headers, body, revoke_flag) in responses {
                    let Ok((mut sock, _)) = listener.accept().await else {
                        break;
                    };
                    let mut buf = [0u8; 4096];
                    let _ = sock.read(&mut buf).await;
                    hits_srv.fetch_add(1, Ordering::SeqCst);
                    if let Some(f) = revoke_flag {
                        f.store(false, Ordering::SeqCst);
                    }
                    let reason = match status {
                        200 => "OK",
                        307 => "Temporary Redirect",
                        308 => "Permanent Redirect",
                        _ => "Error",
                    };
                    let resp = format!(
                        "HTTP/1.1 {status} {reason}\r\n{extra_headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                    let _ = sock.shutdown().await;
                }
            });
            (format!("http://{addr}"), hits)
        };

        let openai_ok_json = r#"{"choices":[{"message":{"content":"OCR OK 2026"}}]}"#.to_string();
        let mk_auto_settings = |base_url: &str| {
            let mut s = crate::settings::Settings::default();
            s.general.offline_mode = false;
            s.screen_record.allow_cloud_ocr = true;
            s.screen_record.ocr_upgrade_mode = "smart_low_conf".into();
            s.screen_record.ocr_primary_engine = "auto".into();
            s.screen_record.ocr_siliconflow_model = "ocr-m".into();
            s.ocr.siliconflow_base_url = base_url.to_string();
            s
        };
        let mk_sf_target = |base_url: &str| PreparedCloudOcrTarget::SiliconFlow {
            canonical: "siliconflow:ocr-m".into(),
            target_fingerprint: format!("siliconflow:{base_url}/ocr-m"),
            client: crate::net::test_no_redirect_client(),
            url: siliconflow::openai_compat_endpoint_url(base_url),
            api_key: "sk-test".into(),
            model: "ocr-m".into(),
            data_url: "data:image/png;base64,iVBORw0KGgo=".into(),
        };

        // ── B1-A：默认 auto + SiliconFlow 走真实生产纯内存门禁 evaluate_live_ocr_gate_in_memory ──

        // A1：准备/门禁阶段撤权 -> HTTP 0、额度 0、熔断 0
        {
            let dk = "2026-12-20";
            let (base_url, hits) = spawn_raw_http(vec![(200, "Content-Type: application/json\r\n".into(), openai_ok_json.clone(), None)]);
            let mut s = mk_auto_settings(&base_url);
            s.screen_record.allow_cloud_ocr = false;
            let res = rt.block_on(execute_prepared_background_ocr_gated(
                &db,
                frame_id,
                "siliconflow",
                mk_sf_target(&base_url),
                Some((dk, 5)),
                || evaluate_live_ocr_gate_in_memory(&s, false, "siliconflow"),
            ));
            assert!(matches!(res, Ok(BackgroundOcrDispatch::Skipped)));
            assert_eq!(hits.load(Ordering::SeqCst), 0);
            assert_eq!(db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap(), 0);
            assert_eq!(ai_health::breaker_snapshot().consecutive_failures, 0);
        }

        // A2：auto + SiliconFlow，预算预留后切离线 -> HTTP 0、额度退回 0、原任务放回队头
        {
            let dk = "2026-12-21";
            let (base_url, hits) = spawn_raw_http(vec![(200, "Content-Type: application/json\r\n".into(), openai_ok_json.clone(), None)]);
            let s_online = mk_auto_settings(&base_url);
            let mut s_offline = s_online.clone();
            s_offline.general.offline_mode = true;
            let call_n = Arc::new(AtomicUsize::new(0));
            let res = rt.block_on(execute_prepared_background_ocr_gated(
                &db,
                frame_id,
                "siliconflow",
                mk_sf_target(&base_url),
                Some((dk, 5)),
                move || {
                    if call_n.fetch_add(1, Ordering::SeqCst) == 0 {
                        evaluate_live_ocr_gate_in_memory(&s_online, false, "siliconflow")
                    } else {
                        evaluate_live_ocr_gate_in_memory(&s_offline, false, "siliconflow")
                    }
                },
            ));
            assert!(matches!(res, Ok(BackgroundOcrDispatch::PausedRequeue)));
            assert_eq!(hits.load(Ordering::SeqCst), 0);
            let used = db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap();
            assert_eq!(used, 0);
            let mut q = UpgradeQueueState::default();
            apply_background_ocr_outcome_to_queue(
                &mut q,
                UpgradeJob { frame_id, priority: 2 },
                "siliconflow",
                BackgroundOcrOutcome::PausedRequeue,
                used,
            );
            assert_eq!(q.jobs.front().map(|j| j.frame_id), Some(frame_id));
        }

        // A3：auto + SiliconFlow，最终检查前取消 -> HTTP 0、额度 0
        {
            let dk = "2026-12-22";
            let (base_url, hits) = spawn_raw_http(vec![(200, "Content-Type: application/json\r\n".into(), openai_ok_json.clone(), None)]);
            let s = mk_auto_settings(&base_url);
            let call_n = Arc::new(AtomicUsize::new(0));
            let res = rt.block_on(execute_prepared_background_ocr_gated(
                &db,
                frame_id,
                "siliconflow",
                mk_sf_target(&base_url),
                Some((dk, 5)),
                move || {
                    let stopped = call_n.fetch_add(1, Ordering::SeqCst) >= 1;
                    evaluate_live_ocr_gate_in_memory(&s, stopped, "siliconflow")
                },
            ));
            assert!(matches!(res, Ok(BackgroundOcrDispatch::Skipped)));
            assert_eq!(hits.load(Ordering::SeqCst), 0);
            assert_eq!(db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap(), 0);
        }

        // A4：auto 正常授权且目标有效 -> HTTP 1、持久计数 1
        {
            let dk = "2026-12-23";
            let (base_url, hits) = spawn_raw_http(vec![(200, "Content-Type: application/json\r\n".into(), openai_ok_json.clone(), None)]);
            let s = mk_auto_settings(&base_url);
            let res = rt.block_on(execute_prepared_background_ocr_gated(
                &db,
                frame_id,
                "siliconflow",
                mk_sf_target(&base_url),
                Some((dk, 5)),
                || evaluate_live_ocr_gate_in_memory(&s, false, "siliconflow"),
            ));
            assert!(matches!(res, Ok(BackgroundOcrDispatch::Dispatched((_, ref text, _))) if text.trim() == "OCR OK 2026"));
            assert_eq!(hits.load(Ordering::SeqCst), 1);
            assert_eq!(db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap(), 1);
        }

        // ── B1-B：双回环监听器 A/B 验证 307/308 严禁自动重定向（覆盖 Anthropic 与 SiliconFlow/OpenAI-compat）──

        // B1：Anthropic + 307 重定向到 B（日额度 1，且响应前撤权）-> A=1、B=0、磁盘计数=1
        {
            let dk = "2026-12-24";
            let (base_b, hits_b) = spawn_raw_http(vec![(200, "Content-Type: text/event-stream\r\n".into(), "data: {\"type\":\"message_stop\"}\n\n".into(), None)]);
            let allowed = Arc::new(AtomicBool::new(true));
            let (base_a, hits_a) = spawn_raw_http(vec![(
                307,
                format!("Location: {base_b}/v1/messages\r\nContent-Type: application/json\r\n"),
                r#"{"error":{"message":"redirect"}}"#.into(),
                Some(allowed.clone()),
            )]);
            let target = PreparedCloudOcrTarget::CustomAnthropic {
                canonical: "custom_vlm:prov_a/claude-vision".into(),
                target_fingerprint: format!("custom_vlm:prov_a/{base_a}/claude-vision"),
                prepared: ai::PreparedExplicitStream {
                    provider: crate::settings::AiProvider {
                        id: "prov_a".into(),
                        name: "Anthropic".into(),
                        kind: "anthropic".into(),
                        base_url: base_a.clone(),
                        models: vec!["claude-vision".into()],
                        enabled: true,
                    },
                    model_name: "claude-vision".into(),
                    key: Some("k".into()),
                    client: crate::net::test_no_redirect_client(),
                },
                img_b64: "iVBORw0KGgo=".into(),
            };
            let fp = target.target_fingerprint().to_string();
            let allowed_g = allowed.clone();
            let res = rt.block_on(execute_prepared_background_ocr_gated(
                &db,
                frame_id,
                "custom_vlm",
                target,
                Some((dk, 1)),
                move || LiveOcrGate {
                    allowed: allowed_g.load(Ordering::SeqCst),
                    offline: false,
                    primary: "custom_vlm".into(),
                    target_fingerprint: fp.clone(),
                },
            ));
            assert!(res.is_err(), "307 redirect must fail as single attempt without auto-following");
            assert_eq!(hits_a.load(Ordering::SeqCst), 1);
            assert_eq!(hits_b.load(Ordering::SeqCst), 0, "redirect target B must receive 0 requests");
            assert_eq!(db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap(), 1);
        }

        // B2：SiliconFlow/OpenAI 兼容 + 308 重定向到 B（日额度 1）-> A=1、B=0、磁盘计数=1
        {
            let dk = "2026-12-25";
            let (base_b, hits_b) = spawn_raw_http(vec![(200, "Content-Type: application/json\r\n".into(), openai_ok_json.clone(), None)]);
            let (base_a, hits_a) = spawn_raw_http(vec![(
                308,
                format!("Location: {base_b}/chat/completions\r\nContent-Type: application/json\r\n"),
                r#"{"error":{"message":"permanent redirect"}}"#.into(),
                None,
            )]);
            let s = mk_auto_settings(&base_a);
            let res = rt.block_on(execute_prepared_background_ocr_gated(
                &db,
                frame_id,
                "siliconflow",
                mk_sf_target(&base_a),
                Some((dk, 1)),
                || evaluate_live_ocr_gate_in_memory(&s, false, "siliconflow"),
            ));
            assert!(res.is_err(), "308 redirect must fail as single attempt without auto-following");
            assert_eq!(hits_a.load(Ordering::SeqCst), 1);
            assert_eq!(hits_b.load(Ordering::SeqCst), 0, "redirect target B must receive 0 requests");
            assert_eq!(db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap(), 1);
        }

        // ── B5-A：云 OCR 本地请求构造失败（错误 URL / 非 HTTP 协议 / 非法请求头）-> HTTP 0、额度 0、熔断 0 ──
        {
            let dk = "2026-12-26";
            let bad_cases = [
                ("https://bad host/v1", "sk-ok"),
                ("ftp://bad.local/v1", "sk-ok"),
                ("http://127.0.0.1:9/v1", "bad\r\nheader"),
            ];
            for (bad_url, bad_key) in bad_cases {
                // SiliconFlow / OpenAI 兼容分支
                let sf_target = PreparedCloudOcrTarget::SiliconFlow {
                    canonical: "siliconflow:ocr-m".into(),
                    target_fingerprint: format!("siliconflow:{bad_url}/ocr-m"),
                    client: crate::net::test_no_redirect_client(),
                    url: siliconflow::openai_compat_endpoint_url(bad_url),
                    api_key: bad_key.into(),
                    model: "ocr-m".into(),
                    data_url: "data:image/png;base64,iVBORw0KGgo=".into(),
                };
                let fp = sf_target.target_fingerprint().to_string();
                let r1 = rt.block_on(execute_prepared_background_ocr_gated(
                    &db,
                    frame_id,
                    "siliconflow",
                    sf_target,
                    Some((dk, 5)),
                    move || LiveOcrGate {
                        allowed: true,
                        offline: false,
                        primary: "siliconflow".into(),
                        target_fingerprint: fp.clone(),
                    },
                ));
                assert!(matches!(r1, Ok(BackgroundOcrDispatch::Skipped)), "bad OpenAI OCR request must skip before budget");

                // Anthropic 分支
                let ant_target = PreparedCloudOcrTarget::CustomAnthropic {
                    canonical: "custom_vlm:p/m".into(),
                    target_fingerprint: format!("custom_vlm:p/{bad_url}/m"),
                    prepared: ai::PreparedExplicitStream {
                        provider: crate::settings::AiProvider {
                            id: "p".into(),
                            name: "A".into(),
                            kind: "anthropic".into(),
                            base_url: bad_url.into(),
                            models: vec!["m".into()],
                            enabled: true,
                        },
                        model_name: "m".into(),
                        key: Some(bad_key.into()),
                        client: crate::net::test_no_redirect_client(),
                    },
                    img_b64: "iVBORw0KGgo=".into(),
                };
                let fp2 = ant_target.target_fingerprint().to_string();
                let r2 = rt.block_on(execute_prepared_background_ocr_gated(
                    &db,
                    frame_id,
                    "custom_vlm",
                    ant_target,
                    Some((dk, 5)),
                    move || LiveOcrGate {
                        allowed: true,
                        offline: false,
                        primary: "custom_vlm".into(),
                        target_fingerprint: fp2.clone(),
                    },
                ));
                assert!(matches!(r2, Ok(BackgroundOcrDispatch::Skipped)), "bad Anthropic OCR request must skip before budget");
            }
            assert_eq!(db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap(), 0);
            assert_eq!(ai_health::breaker_snapshot().consecutive_failures, 0);
        }

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn stage4_r5_b1a_custom_vlm_switch_to_auto_blocks_upload_refunds_and_stops_retry() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::sync::Arc;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let breaker_before = ai_health::breaker_snapshot().consecutive_failures;
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();

        let tmp_dir = std::env::temp_dir().join(format!(
            "dato-ocr-r5-b1a-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let db_path = tmp_dir.join("ocr_r5.db");
        let db = Arc::new(crate::storage::Db::open(&db_path).unwrap());
        let frame_id: i64 = db
            .with(|c| {
                let app = repo::upsert_app(
                    c,
                    &repo::UpsertAppParams {
                        exe_key: "code.exe",
                        display_name: "VS Code",
                        exe_path: None,
                        icon_rel_path: None,
                        dominant_color: None,
                        default_stage: "flow",
                    },
                )?;
                c.execute(
                    "INSERT INTO sr_frames (ts_ms, app_id, rel_path, width, height, bytes, dhash_hex, ocr_text, redactions_json, ocr_engine, ocr_confidence)
                     VALUES (3000000, ?1, 'f3.jpg', 100, 100, 1000, '00', 'hi', '[]', 'system', 0.40)",
                    [app.id],
                )?;
                Ok(c.last_insert_rowid())
            })
            .unwrap();

        let spawn_raw_http =
            |responses: Vec<(u16, String, String, Option<Arc<AtomicBool>>)>| -> (String, Arc<AtomicUsize>) {
                let hits = Arc::new(AtomicUsize::new(0));
                let hits_srv = hits.clone();
                let listener = rt.block_on(TcpListener::bind("127.0.0.1:0")).unwrap();
                let addr = listener.local_addr().unwrap();
                rt.spawn(async move {
                    for (status, extra_headers, body, flip_flag) in responses {
                        let Ok((mut sock, _)) = listener.accept().await else {
                            break;
                        };
                        let mut buf = [0u8; 4096];
                        let _ = sock.read(&mut buf).await;
                        hits_srv.fetch_add(1, Ordering::SeqCst);
                        if let Some(f) = flip_flag {
                            f.store(true, Ordering::SeqCst);
                        }
                        let reason = match status {
                            200 => "OK",
                            400 => "Bad Request",
                            _ => "Error",
                        };
                        let resp = format!(
                            "HTTP/1.1 {status} {reason}\r\n{extra_headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = sock.write_all(resp.as_bytes()).await;
                        let _ = sock.shutdown().await;
                    }
                });
                (format!("http://{addr}"), hits)
            };

        let mk_vlm_settings = |base_url: &str, primary_engine: &str| {
            let mut s = crate::settings::Settings::default();
            s.general.offline_mode = false;
            s.screen_record.allow_cloud_ocr = true;
            s.screen_record.ocr_upgrade_mode = "smart_low_conf".into();
            s.screen_record.ocr_primary_engine = primary_engine.into();
            // 故意保留合法的 ocr_custom_model 与 provider，验证切到 auto 后依然拦截 custom_vlm
            s.screen_record.ocr_custom_model = "prov_vlm/claude-vision".into();
            s.ai.providers.push(crate::settings::AiProvider {
                id: "prov_vlm".into(),
                name: "Anthropic".into(),
                kind: "anthropic".into(),
                base_url: base_url.to_string(),
                models: vec!["claude-vision".into()],
                enabled: true,
            });
            s
        };

        let mk_vlm_target = |base_url: &str| PreparedCloudOcrTarget::CustomAnthropic {
            canonical: "custom_vlm:prov_vlm/claude-vision".into(),
            target_fingerprint: format!("custom_vlm:prov_vlm/{base_url}/claude-vision"),
            prepared: ai::PreparedExplicitStream {
                provider: crate::settings::AiProvider {
                    id: "prov_vlm".into(),
                    name: "Anthropic".into(),
                    kind: "anthropic".into(),
                    base_url: base_url.to_string(),
                    models: vec!["claude-vision".into()],
                    enabled: true,
                },
                model_name: "claude-vision".into(),
                key: Some("k".into()),
                client: crate::net::test_no_redirect_client(),
            },
            img_b64: "iVBORw0KGgo=".into(),
        };

        let sse_ok = concat!(
            "event: content_block_delta\n",
            "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"OK\"}}\n\n",
            "event: message_stop\n",
            "data: {\"type\":\"message_stop\"}\n\n"
        )
        .to_string();

        // 场景 1：已准备 custom_vlm，在首次门禁前将 ocr_primary_engine 切回 auto（ocr_custom_model 仍有效）
        // -> Skipped、HTTP 0、持久化预算 0、熔断计数 0
        {
            let dk = "2026-12-27";
            let (base_url, hits) = spawn_raw_http(vec![(
                200,
                "Content-Type: text/event-stream\r\n".into(),
                sse_ok.clone(),
                None,
            )]);
            let s_auto = mk_vlm_settings(&base_url, "auto");
            let res = rt.block_on(execute_prepared_background_ocr_gated(
                &db,
                frame_id,
                "custom_vlm",
                mk_vlm_target(&base_url),
                Some((dk, 5)),
                || evaluate_live_ocr_gate_in_memory(&s_auto, false, "custom_vlm"),
            ));
            assert!(
                matches!(res, Ok(BackgroundOcrDispatch::Skipped)),
                "custom_vlm switched to auto before gate must skip, got {res:?}"
            );
            assert_eq!(hits.load(Ordering::SeqCst), 0);
            assert_eq!(db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap(), 0);
            assert_eq!(ai_health::breaker_snapshot().consecutive_failures, breaker_before);
        }

        // 场景 2：已准备 custom_vlm，DB 锁前门禁仍为 custom_vlm，预算预留后切回 auto
        // -> 退回预留额度、Skipped、HTTP 0、持久化预算 0、熔断计数 0
        {
            let dk = "2026-12-28";
            let (base_url, hits) = spawn_raw_http(vec![(
                200,
                "Content-Type: text/event-stream\r\n".into(),
                sse_ok.clone(),
                None,
            )]);
            let s_vlm = mk_vlm_settings(&base_url, "custom_vlm");
            let s_auto = mk_vlm_settings(&base_url, "auto");
            let call_n = Arc::new(AtomicUsize::new(0));
            let res = rt.block_on(execute_prepared_background_ocr_gated(
                &db,
                frame_id,
                "custom_vlm",
                mk_vlm_target(&base_url),
                Some((dk, 5)),
                move || {
                    if call_n.fetch_add(1, Ordering::SeqCst) == 0 {
                        evaluate_live_ocr_gate_in_memory(&s_vlm, false, "custom_vlm")
                    } else {
                        evaluate_live_ocr_gate_in_memory(&s_auto, false, "custom_vlm")
                    }
                },
            ));
            assert!(
                matches!(res, Ok(BackgroundOcrDispatch::Skipped)),
                "custom_vlm switched to auto after budget reserve must refund and skip, got {res:?}"
            );
            assert_eq!(hits.load(Ordering::SeqCst), 0);
            assert_eq!(db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap(), 0);
            assert_eq!(ai_health::breaker_snapshot().consecutive_failures, breaker_before);
        }

        // 场景 3：Anthropic custom_vlm 首次 400 响应前将 ocr_primary_engine 切回 auto
        // -> 第二次降级重试被真实 evaluate_live_ocr_gate_in_memory 阻断，HTTP 仅 1 次、持久化预算 1
        {
            let dk = "2026-12-29";
            let switched_to_auto = Arc::new(AtomicBool::new(false));
            let (base_url, hits) = spawn_raw_http(vec![
                (
                    400,
                    "Content-Type: application/json\r\n".into(),
                    r#"{"error":{"message":"unsupported effort"}}"#.into(),
                    Some(switched_to_auto.clone()),
                ),
                (
                    200,
                    "Content-Type: text/event-stream\r\n".into(),
                    sse_ok,
                    None,
                ),
            ]);
            let s_vlm = mk_vlm_settings(&base_url, "custom_vlm");
            let s_auto = mk_vlm_settings(&base_url, "auto");
            let switched_g = switched_to_auto.clone();
            let res = rt.block_on(execute_prepared_background_ocr_gated(
                &db,
                frame_id,
                "custom_vlm",
                mk_vlm_target(&base_url),
                Some((dk, 5)),
                move || {
                    if switched_g.load(Ordering::SeqCst) {
                        evaluate_live_ocr_gate_in_memory(&s_auto, false, "custom_vlm")
                    } else {
                        evaluate_live_ocr_gate_in_memory(&s_vlm, false, "custom_vlm")
                    }
                },
            ));
            assert!(
                res.is_err(),
                "second Anthropic fallback attempt must be blocked after switch to auto, got {res:?}"
            );
            assert_eq!(hits.load(Ordering::SeqCst), 1, "must not send 2nd HTTP retry after switching to auto");
            assert_eq!(db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap(), 1);
        }

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn stage6_sec2_split_block_credential_fails_closed_instead_of_checked_clean() {
        use crate::ocr::reflow::{reflow, OcrBlock};
        use crate::ocr::OcrResult;
        use crate::screen_record::capture_worker::{
            commit_encoded_frame_under_gate, finalize_captured_frame_after_local_ocr,
            write_frame_file_atomic_new,
        };
        use crate::storage::screen_record::{
            insert_frame_with_ocr, upsert_app, InsertFrameParams, UpsertAppParams,
        };
        use crate::storage::Db;
        use parking_lot::Mutex;

        // 严格经由生产 `ocr::reflow::reflow` 重排文本生成 `OcrResult`（不手工伪造 plain_text/raw_text）
        let build_via_reflow = |blocks: Vec<OcrBlock>| -> OcrResult {
            let r = reflow(&blocks);
            OcrResult {
                blocks,
                paragraphs: r.paragraphs,
                plain_text: r.plain_text,
                raw_text: r.raw_text,
                engine: "paddle".into(),
                elapsed_ms: 10,
            }
        };

        let db = Db::open_in_memory().unwrap();
        let app_id = db
            .with(|c| {
                Ok(upsert_app(
                    c,
                    &UpsertAppParams {
                        exe_key: "code.exe",
                        display_name: "VS Code",
                        exe_path: None,
                        icon_rel_path: None,
                        dominant_color: None,
                        default_stage: "flow",
                    },
                )?
                .id)
            })
            .unwrap();
        let gate = Mutex::new(());
        let tmp_dir = std::env::temp_dir().join(format!(
            "dato-ocr-s6-sec2-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp_dir).unwrap();

        // 共用生产后段控制流 `finalize_captured_frame_after_local_ocr` + 真实写盘 + 真实入库 + 入云回调，
        // 返回 `(redactions_json, state, committed, (disk_writes, db_inserts, cloud_enqueues))`（Stage 6 B1-2）
        let run_production_pipeline =
            |tag: &str, img: &mut image::RgbaImage, res: &OcrResult, ts_ms: i64| {
                let (redactions_json, state) = evaluate_local_redaction_and_mask(img, res, true);
                let mut disk_writes = 0usize;
                let mut db_inserts = 0usize;
                let mut cloud_enqueues = 0usize;
                let rel_path = format!("screen_record/frames/2026-12-14/{tag}.png");
                let abs_path = tmp_dir.join(format!("{tag}.png"));
                let committed = finalize_captured_frame_after_local_ocr(
                    true,
                    state,
                    || {
                        commit_encoded_frame_under_gate(
                            &gate,
                            &db,
                            app_id,
                            || Some((rel_path.clone(), abs_path.clone())),
                            |p| {
                                disk_writes += 1;
                                write_frame_file_atomic_new(p, b"png-bytes")
                            },
                            |c, rel| {
                                db_inserts += 1;
                                insert_frame_with_ocr(
                                    c,
                                    &InsertFrameParams {
                                        ts_ms,
                                        session_id: None,
                                        app_id,
                                        title_id: None,
                                        rel_path: rel,
                                        width: i64::from(img.width()),
                                        height: i64::from(img.height()),
                                        bytes: 9,
                                        dhash_hex: tag,
                                        ocr_text: "",
                                        ocr_blocks_json: None,
                                        redactions_json: redactions_json.as_deref(),
                                        kpm: 0,
                                        fts_extra: "VS Code",
                                    },
                                    "paddle",
                                    Some(0.95),
                                    false,
                                )
                            },
                        )
                    },
                    |_fid| {
                        cloud_enqueues += 1;
                    },
                );
                (
                    redactions_json,
                    state,
                    committed,
                    (disk_writes, db_inserts, cloud_enqueues),
                    abs_path,
                )
            };

        // 1. 零面积退化敏感四点框 -> CheckFailed，(写盘, 入库, 入云) == (0, 0, 0)
        let mut img_zero = image::RgbaImage::from_pixel(200, 60, image::Rgba([255, 255, 255, 255]));
        let zero_res = build_via_reflow(vec![OcrBlock {
            text: "ghp_1234567890abcdef1234567890".into(),
            score: 0.95,
            quad: [[50.0, 20.0], [50.0, 20.0], [50.0, 20.0], [50.0, 20.0]],
        }]);
        let (j_zero, s_zero, c_zero, cnt_zero, p_zero) =
            run_production_pipeline("zero", &mut img_zero, &zero_res, 1_765_000_000_000);
        assert_eq!(s_zero, RedactionCheckState::CheckFailed);
        assert_eq!(j_zero, None);
        assert!(!c_zero);
        assert_eq!(cnt_zero, (0, 0, 0));
        assert!(!p_zero.exists());

        // 2. 完全右越界敏感四点框（x=220..280 超出 200px 宽）-> CheckFailed，边缘像素(199,20)未被伪涂黑，(0,0,0)（Stage 6 B1-1）
        let mut img_right =
            image::RgbaImage::from_pixel(200, 60, image::Rgba([255, 255, 255, 255]));
        let right_res = build_via_reflow(vec![OcrBlock {
            text: "ghp_1234567890abcdef1234567890".into(),
            score: 0.95,
            quad: [[220.0, 10.0], [280.0, 10.0], [280.0, 30.0], [220.0, 30.0]],
        }]);
        let (j_right, s_right, c_right, cnt_right, p_right) =
            run_production_pipeline("oob_right", &mut img_right, &right_res, 1_765_000_001_000);
        assert_eq!(s_right, RedactionCheckState::CheckFailed);
        assert_eq!(j_right, None);
        assert!(!c_right);
        assert_eq!(cnt_right, (0, 0, 0));
        assert!(!p_right.exists());
        assert_eq!(
            img_right.get_pixel(199, 20).0,
            [255, 255, 255, 255],
            "right-edge pixel must not be falsely masked for fully out-of-bounds box"
        );

        // 3. 完全下越界敏感四点框（y=70..90 超出 60px 高）-> CheckFailed，底边像素(20,59)未被伪涂黑，(0,0,0)（Stage 6 B1-1）
        let mut img_bottom =
            image::RgbaImage::from_pixel(200, 60, image::Rgba([255, 255, 255, 255]));
        let bottom_res = build_via_reflow(vec![OcrBlock {
            text: "ghp_1234567890abcdef1234567890".into(),
            score: 0.95,
            quad: [[10.0, 70.0], [180.0, 70.0], [180.0, 90.0], [10.0, 90.0]],
        }]);
        let (j_bot, s_bot, c_bot, cnt_bot, p_bot) =
            run_production_pipeline("oob_bottom", &mut img_bottom, &bottom_res, 1_765_000_002_000);
        assert_eq!(s_bot, RedactionCheckState::CheckFailed);
        assert_eq!(j_bot, None);
        assert!(!c_bot);
        assert_eq!(cnt_bot, (0, 0, 0));
        assert!(!p_bot.exists());
        assert_eq!(
            img_bottom.get_pixel(20, 59).0,
            [255, 255, 255, 255],
            "bottom-edge pixel must not be falsely masked for fully out-of-bounds box"
        );

        // 4. 跨块拆分敏感文本经生产 reflow 重排合并 -> CheckFailed，(0, 0, 0)
        let mut img_split =
            image::RgbaImage::from_pixel(220, 60, image::Rgba([255, 255, 255, 255]));
        let split_res = build_via_reflow(vec![
            OcrBlock {
                text: "OPENAI_API_KEY=sk-proj-".into(),
                score: 0.95,
                quad: [[10.0, 10.0], [90.0, 10.0], [90.0, 30.0], [10.0, 30.0]],
            },
            OcrBlock {
                text: "1234567890abcdef1234".into(),
                score: 0.95,
                quad: [[90.5, 10.0], [190.0, 10.0], [190.0, 30.0], [90.5, 30.0]],
            },
        ]);
        assert!(
            split_res.raw_text.contains("sk-proj-1234567890abcdef1234"),
            "production reflow must join adjacent same-line blocks, got: {:?}",
            split_res.raw_text
        );
        let (j_split, s_split, c_split, cnt_split, p_split) =
            run_production_pipeline("split", &mut img_split, &split_res, 1_765_000_003_000);
        assert_eq!(s_split, RedactionCheckState::CheckFailed);
        assert_eq!(j_split, None);
        assert!(!c_split);
        assert_eq!(cnt_split, (0, 0, 0));
        assert!(!p_split.exists());

        // 确认前 4 组失败场景后 DB 中真实帧数严格为 0
        let db_count_after_fails: i64 = db
            .with(|c| Ok(c.query_row("SELECT COUNT(*) FROM sr_frames", [], |r| r.get(0))?))
            .unwrap();
        assert_eq!(db_count_after_fails, 0);

        // 5. 部分越界敏感四点框（x=180..240 与 [0,200) 有有效交集 [180,200)）-> 正确涂黑有效交集且允许提交入队 (1,1,1)（Stage 6 B1-1）
        let mut img_partial =
            image::RgbaImage::from_pixel(200, 60, image::Rgba([255, 255, 255, 255]));
        let partial_res = build_via_reflow(vec![OcrBlock {
            text: "OPENAI_API_KEY=sk-proj-1234567890abcdef1234".into(),
            score: 0.95,
            quad: [[180.0, 10.0], [240.0, 10.0], [240.0, 30.0], [180.0, 30.0]],
        }]);
        let (j_part, s_part, c_part, cnt_part, p_part) =
            run_production_pipeline("partial_oob", &mut img_partial, &partial_res, 1_765_000_004_000);
        assert_eq!(s_part, RedactionCheckState::Redacted);
        assert!(j_part.is_some());
        assert!(c_part);
        assert_eq!(cnt_part, (1, 1, 1));
        assert!(p_part.exists());
        assert_eq!(img_partial.get_pixel(190, 20).0, [18, 18, 22, 255]);
        assert_eq!(img_partial.get_pixel(100, 20).0, [255, 255, 255, 255]);

        // 6. 合法完整框 -> 像素涂黑成功，且生产提交与入队观测链路实际返回 (1, 1, 1)（Stage 6 B1-2）
        let mut img_ok = image::RgbaImage::from_pixel(220, 60, image::Rgba([255, 255, 255, 255]));
        let full_res = build_via_reflow(vec![OcrBlock {
            text: "OPENAI_API_KEY=sk-proj-1234567890abcdef1234".into(),
            score: 0.95,
            quad: [[10.0, 10.0], [190.0, 10.0], [190.0, 30.0], [10.0, 30.0]],
        }]);
        let (j_ok, s_ok, c_ok, cnt_ok, p_ok) =
            run_production_pipeline("full_ok", &mut img_ok, &full_res, 1_765_000_005_000);
        assert_eq!(s_ok, RedactionCheckState::Redacted);
        assert!(j_ok.is_some());
        assert!(c_ok);
        assert_eq!(cnt_ok, (1, 1, 1));
        assert!(p_ok.exists());
        assert_eq!(img_ok.get_pixel(20, 20).0, [18, 18, 22, 255]);

        // 确认仅 2 组合法场景实际落库
        let db_count_final: i64 = db
            .with(|c| Ok(c.query_row("SELECT COUNT(*) FROM sr_frames", [], |r| r.get(0))?))
            .unwrap();
        assert_eq!(db_count_final, 2);

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn option_y_deferred_ocr_blocks_all_exports_and_commits_atomically_preserving_user_metadata() {
        use crate::storage::screen_record::{
            assert_frame_export_ready, commit_local_ocr_redaction_tx, insert_frame_with_ocr_status,
            list_frames_in_range_capture_only, list_pending_ocr_frame_ids_cursor,
            mark_frame_local_ocr_failed, pending_ocr_counts, sample_ambient_frames,
            search_frames_fts_capture_only, upsert_app, InsertFrameParams, UpsertAppParams,
        };
        use crate::storage::Db;

        let tmp_dir = std::env::temp_dir().join(format!(
            "clipflow-option-y-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let db = Db::open(&tmp_dir.join("test.db")).unwrap();

        let (app_id, pending_id, done_id, failed_id) = db
            .with(|c| {
                let app = upsert_app(
                    c,
                    &UpsertAppParams {
                        exe_key: "code.exe",
                        display_name: "VS Code",
                        exe_path: None,
                        icon_rel_path: None,
                        dominant_color: None,
                        default_stage: "flow",
                    },
                )?;
                let old_ts = 1_700_000_000_000i64;
                let p_id = insert_frame_with_ocr_status(
                    c,
                    &InsertFrameParams {
                        ts_ms: old_ts,
                        session_id: None,
                        app_id: app.id,
                        title_id: None,
                        rel_path: "2026-12-15/pending.webp",
                        width: 1920,
                        height: 1080,
                        bytes: 80_000,
                        dhash_hex: "00",
                        ocr_text: "",
                        ocr_blocks_json: None,
                        redactions_json: None,
                        kpm: 0,
                        fts_extra: "VS Code AlphaSecret",
                    },
                    "pending",
                    None,
                    false,
                    "pending",
                )?;
                let d_id = insert_frame_with_ocr_status(
                    c,
                    &InsertFrameParams {
                        ts_ms: old_ts + 1_000,
                        session_id: None,
                        app_id: app.id,
                        title_id: None,
                        rel_path: "2026-12-15/done.webp",
                        width: 1920,
                        height: 1080,
                        bytes: 80_000,
                        dhash_hex: "11",
                        ocr_text: "AlphaSecret ready text",
                        ocr_blocks_json: None,
                        redactions_json: Some("[]"),
                        kpm: 0,
                        fts_extra: "VS Code",
                    },
                    "rapid",
                    Some(0.88),
                    false,
                    "done",
                )?;
                let f_id = insert_frame_with_ocr_status(
                    c,
                    &InsertFrameParams {
                        ts_ms: old_ts + 2_000,
                        session_id: None,
                        app_id: app.id,
                        title_id: None,
                        rel_path: "2026-12-15/failed.webp",
                        width: 1920,
                        height: 1080,
                        bytes: 80_000,
                        dhash_hex: "22",
                        ocr_text: "",
                        ocr_blocks_json: None,
                        redactions_json: None,
                        kpm: 0,
                        fts_extra: "VS Code AlphaSecret",
                    },
                    "pending",
                    None,
                    false,
                    "pending",
                )?;
                mark_frame_local_ocr_failed(c, f_id, 1, "simulated local ocr fail")?;
                // 模拟用户在待补识期间给 pending 帧加星标和备注
                c.execute(
                    "UPDATE sr_frames SET starred = 1, note = 'keep-my-note' WHERE id = ?1",
                    [p_id],
                )?;
                Ok((app.id, p_id, d_id, f_id))
            })
            .unwrap();
        assert!(app_id > 0);

        // 1. 待补识/失败计数与游标分页校验
        let (p_cnt, f_cnt) = db.with(|c| pending_ocr_counts(c, None)).unwrap();
        assert_eq!((p_cnt, f_cnt), (1, 1));
        let only_pending = db
            .with(|c| list_pending_ocr_frame_ids_cursor(c, None, false, None, 10))
            .unwrap();
        assert_eq!(only_pending.len(), 1);
        assert_eq!(only_pending[0].0, pending_id);
        let with_failed = db
            .with(|c| list_pending_ocr_frame_ids_cursor(c, None, true, None, 10))
            .unwrap();
        assert_eq!(with_failed.len(), 2);

        // 2. MCP / AI FTS / AI 范围帧 / Ambient 帧 / 文件导出门禁均严格屏蔽 pending 与 failed
        let fts_hits = db
            .with(|c| search_frames_fts_capture_only(c, "AlphaSecret", None, None, false, 10))
            .unwrap();
        assert_eq!(fts_hits.iter().map(|f| f.id).collect::<Vec<_>>(), vec![done_id]);

        let range_hits = db
            .with(|c| {
                list_frames_in_range_capture_only(
                    c,
                    1_699_999_000_000,
                    1_700_001_000_000,
                    None,
                    20,
                )
            })
            .unwrap();
        assert_eq!(range_hits.iter().map(|f| f.id).collect::<Vec<_>>(), vec![done_id]);

        let ambient_hits = db.with(|c| sample_ambient_frames(c, &[], 10)).unwrap();
        assert_eq!(
            ambient_hits.iter().map(|f| f.id).collect::<Vec<_>>(),
            vec![done_id]
        );

        assert!(db.with(|c| assert_frame_export_ready(c, pending_id)).is_err());
        assert!(db.with(|c| assert_frame_export_ready(c, failed_id)).is_err());
        assert!(db.with(|c| assert_frame_export_ready(c, done_id)).is_ok());

        // 3. 维护压缩候选列表严格跳过 pending 与 failed（仅选中 done_id）
        let (_exp, to_compress) = storage_stats::select_maintenance_candidates_batched(
            &db,
            None,
            Some(1_800_000_000_000),
            false,
        )
        .unwrap();
        assert_eq!(
            to_compress.iter().map(|(id, _)| *id).collect::<Vec<_>>(),
            vec![done_id]
        );

        // 4. 过期 file_rev 乐观锁保护：提交被拒绝，状态不变
        let stale_res = db
            .with(|c| {
                commit_local_ocr_redaction_tx(
                    c,
                    pending_id,
                    999,
                    "2026-12-15/pending.webp",
                    None,
                    None,
                    "should not write",
                    "rapid",
                    Some(0.9),
                    false,
                    Some("[]"),
                    None,
                )
            })
            .unwrap();
        assert!(stale_res.is_none());

        // 5. 原子提交脱敏新文件：保留并发 starred/note、登记 old_abs 到 pending_unlink、更新 FTS 并放行导出
        let old_abs = tmp_dir.join("pending.webp");
        std::fs::write(&old_abs, b"old-unredacted").unwrap();
        let (committed_frame, pending_key) = db
            .with(|c| {
                commit_local_ocr_redaction_tx(
                    c,
                    pending_id,
                    1,
                    "2026-12-15/pending.webp",
                    Some("2026-12-15/pending_redacted.webp"),
                    Some(72_000),
                    "PostBackfillKeyword hello",
                    "rapid",
                    Some(0.91),
                    false,
                    Some("[{\"x\":0,\"y\":0,\"w\":10,\"h\":10}]"),
                    Some(&old_abs),
                )
            })
            .unwrap()
            .unwrap();
        assert_eq!(committed_frame.ocr_status, "done");
        assert!(committed_frame.starred, "must preserve concurrent starred=1");
        assert_eq!(committed_frame.note, "keep-my-note", "must preserve concurrent note");
        assert_eq!(committed_frame.rel_path, "2026-12-15/pending_redacted.webp");
        assert!(pending_key.is_some());

        // 现已允许导出且可被 MCP/AI 检索命中
        assert!(db.with(|c| assert_frame_export_ready(c, pending_id)).is_ok());
        let after_fts = db
            .with(|c| search_frames_fts_capture_only(c, "PostBackfillKeyword", None, None, false, 10))
            .unwrap();
        assert_eq!(after_fts.iter().map(|f| f.id).collect::<Vec<_>>(), vec![pending_id]);

        // 冲刷 pending_unlink 删除旧未脱敏原图
        let (cleaned, failed) = storage_stats::flush_pending_unlinks(&db);
        assert_eq!((cleaned, failed), (1, 0));
        assert!(!old_abs.exists());

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn p0_2_total_local_ocr_failure_marks_failed_even_without_auto_redact() {
        // auto_redact_sensitive = false 且全部本地引擎失败：必须判为失败，严禁落盘为 done
        assert!(evaluate_local_ocr_failure(false, false, RedactionCheckState::Disabled).is_some());
        assert!(evaluate_local_ocr_failure(true, false, RedactionCheckState::CheckFailed).is_some());
        // 引擎成功运行（即使画面空白 0 文字）允许提交 done
        assert!(evaluate_local_ocr_failure(false, true, RedactionCheckState::Disabled).is_none());
        assert!(evaluate_local_ocr_failure(true, true, RedactionCheckState::CheckedClean).is_none());
        assert!(evaluate_local_ocr_failure(true, true, RedactionCheckState::Redacted).is_none());
        // 开启脱敏且脱敏检查失败必须拦截
        assert!(evaluate_local_ocr_failure(true, true, RedactionCheckState::CheckFailed).is_some());

        // 真实 DB 校验：标记 failed 后被全部导出/检索/压缩门禁拦截
        let db = crate::storage::Db::open_in_memory().unwrap();
        let fid = db
            .with(|c| {
                let app = repo::upsert_app(
                    c,
                    &repo::UpsertAppParams {
                        exe_key: "code.exe",
                        display_name: "VS Code",
                        exe_path: None,
                        icon_rel_path: None,
                        dominant_color: None,
                        default_stage: "flow",
                    },
                )?;
                repo::insert_frame_with_ocr_status(
                    c,
                    &repo::InsertFrameParams {
                        ts_ms: 1_700_000_000_000,
                        session_id: None,
                        app_id: app.id,
                        title_id: None,
                        rel_path: "2026-12-15/fail_case.webp",
                        width: 1920,
                        height: 1080,
                        bytes: 50_000,
                        dhash_hex: "00112233",
                        ocr_text: "",
                        ocr_blocks_json: None,
                        redactions_json: None,
                        kpm: 0,
                        fts_extra: "VS Code",
                    },
                    "pending",
                    None,
                    false,
                    "pending",
                )
            })
            .unwrap();

        let msg = evaluate_local_ocr_failure(false, false, RedactionCheckState::Disabled).unwrap();
        let marked = db
            .with(|c| repo::mark_frame_local_ocr_failed(c, fid, 1, msg))
            .unwrap();
        assert!(marked);
        assert!(db.with(|c| repo::assert_frame_export_ready(c, fid)).is_err());
        let snap = db
            .with(|c| repo::load_frame_for_local_ocr(c, fid))
            .unwrap()
            .unwrap();
        assert_eq!(snap.ocr_status, "failed");
    }

    #[test]
    fn p1_3_batch_precondition_skips_frame_after_manual_reocr_updates_status_or_rev() {
        let db = crate::storage::Db::open_in_memory().unwrap();
        let fid = db
            .with(|c| {
                let app = repo::upsert_app(
                    c,
                    &repo::UpsertAppParams {
                        exe_key: "code.exe",
                        display_name: "VS Code",
                        exe_path: None,
                        icon_rel_path: None,
                        dominant_color: None,
                        default_stage: "flow",
                    },
                )?;
                repo::insert_frame_with_ocr_status(
                    c,
                    &repo::InsertFrameParams {
                        ts_ms: 1_700_000_000_000,
                        session_id: None,
                        app_id: app.id,
                        title_id: None,
                        rel_path: "2026-12-15/batch_race.webp",
                        width: 1920,
                        height: 1080,
                        bytes: 40_000,
                        dhash_hex: "aabbccdd",
                        ocr_text: "",
                        ocr_blocks_json: None,
                        redactions_json: None,
                        kpm: 0,
                        fts_extra: "VS Code",
                    },
                    "pending",
                    None,
                    false,
                    "pending",
                )
            })
            .unwrap();

        // 批处理队列在 rev=1 时预取到该帧
        let batch_pre = LocalOcrPrecondition {
            expected_file_rev: Some(1),
            allow_done_or_legacy: false,
            include_failed: false,
        };
        let snap_before = db
            .with(|c| repo::load_frame_for_local_ocr(c, fid))
            .unwrap()
            .unwrap();
        assert!(snapshot_matches_precondition(&snap_before, batch_pre));

        // 排队期间用户手动完成了高精重识（状态变为 done，file_rev 推进至 2）
        let committed = db
            .with(|c| {
                repo::commit_local_ocr_redaction_tx(
                    c,
                    fid,
                    1,
                    "2026-12-15/batch_race.webp",
                    None,
                    None,
                    "Manual high quality OCR result",
                    "paddle",
                    Some(0.95),
                    false,
                    Some("[]"),
                    None,
                )
            })
            .unwrap();
        assert!(committed.is_some());

        // 轮到批处理拿锁复核时：无论检查 file_rev 还是 ocr_status，都必须直接跳过，绝不覆盖手动结果
        let snap_after = db
            .with(|c| repo::load_frame_for_local_ocr(c, fid))
            .unwrap()
            .unwrap();
        assert_eq!(snap_after.ocr_status, "done");
        assert_eq!(snap_after.file_rev, 2);
        assert!(!snapshot_matches_precondition(&snap_after, batch_pre));

        // 即使仅状态变 done 而 file_rev 未变（如手工单帧 update_frame_ocr），批量前置条件仍跳过
        let mut done_same_rev = snap_before.clone();
        done_same_rev.ocr_status = "done".into();
        assert!(!snapshot_matches_precondition(&done_same_rev, batch_pre));
    }

    #[test]
    fn p1_b_local_ocr_lifecycle_serializes_start_stop_wait_and_spawn_failure() {
        use std::sync::mpsc;

        // 1. 先 signal_stop 再启动：必须直接拒绝且 spawn_fn 一次也不调用
        let rt_stopped = Arc::new(LocalOcrSchedulerRuntime::new());
        rt_stopped.signal_stop();
        let mut spawn_called = false;
        let res = rt_stopped.try_launch_job(
            "job-after-stop".into(),
            "day".into(),
            Some("2026-12-15".into()),
            5,
            5,
            0,
            |_, _| {
                spawn_called = true;
                Err(std::io::Error::other("should never run"))
            },
        );
        assert!(res.is_err());
        assert!(!spawn_called);
        assert!(!rt_stopped.job.lock().running);
        assert!(rt_stopped.job.lock().worker_handle.is_none());

        // 2. 启动后与两阶段停机交错：确定性通道验证 worker 已被启动、重复启动被拒、wait_worker 必取消并完整 join
        let rt = Arc::new(LocalOcrSchedulerRuntime::new());
        let (entered_tx, entered_rx) = mpsc::channel::<()>();
        let (allow_exit_tx, allow_exit_rx) = mpsc::channel::<()>();
        let exited_cleanly = Arc::new(AtomicBool::new(false));
        let exited_bg = Arc::clone(&exited_cleanly);
        let rt_bg = Arc::clone(&rt);

        let launched = rt
            .try_launch_job(
                "job-live".into(),
                "day".into(),
                Some("2026-12-15".into()),
                3,
                3,
                0,
                move |cancel, initial| {
                    assert!(initial.running);
                    std::thread::Builder::new().spawn(move || {
                        let _ = entered_tx.send(());
                        // 等取消信号到达
                        while !cancel.load(Ordering::SeqCst) {
                            std::thread::yield_now();
                        }
                        // 等测试放行退出，确定性验证 wait_worker 真在阻塞等待 join
                        let _ = allow_exit_rx.recv();
                        exited_bg.store(true, Ordering::SeqCst);
                        rt_bg.finish_job("job-live");
                    })
                },
            )
            .unwrap();
        assert!(launched.running);
        entered_rx.recv_timeout(Duration::from_secs(2)).unwrap();

        // 运行期间并发二次启动必须被拒绝，且不能覆盖已有 worker_handle
        let dup = rt.try_launch_job(
            "job-dup".into(),
            "day".into(),
            None,
            1,
            1,
            0,
            |_, _| Err(std::io::Error::other("must not spawn duplicate")),
        );
        assert!(dup.is_err());
        assert!(rt.job.lock().worker_handle.is_some());

        // 启动两阶段退出：signal_stop 置停机标志与 cancel，wait_worker 阻塞直至 worker 退出
        rt.signal_stop();
        let rt_wait = Arc::clone(&rt);
        let wait_done = Arc::new(AtomicBool::new(false));
        let wait_done_bg = Arc::clone(&wait_done);
        let waiter = std::thread::spawn(move || {
            rt_wait.wait_worker();
            wait_done_bg.store(true, Ordering::SeqCst);
        });
        // 放行 worker 退出并等待 wait_worker 完成
        allow_exit_tx.send(()).unwrap();
        waiter.join().unwrap();

        assert!(wait_done.load(Ordering::SeqCst));
        assert!(exited_cleanly.load(Ordering::SeqCst), "wait_worker must join worker to completion");
        assert!(!rt.job.lock().running);
        assert!(rt.job.lock().worker_handle.is_none());

        // wait_worker 返回后仍处于 stopping，不可再拉起新任务；reset_for_start 后恢复可启动
        assert!(rt
            .try_launch_job("job-still-stopped".into(), "all".into(), None, 1, 1, 0, |_, _| {
                Err(std::io::Error::other("still stopped"))
            })
            .is_err());
        rt.reset_for_start();

        // 3. spawn 失败必须立即复位 running=false 且不阻塞后续重试（P2-3）
        let fail_res = rt.try_launch_job(
            "job-spawn-fail".into(),
            "all".into(),
            None,
            2,
            2,
            0,
            |_, _| Err(std::io::Error::other("os thread limit")),
        );
        assert!(fail_res.is_err());
        assert!(!rt.job.lock().running);
        assert!(rt.job.lock().worker_handle.is_none());

        // 失败后立即可重新成功启动
        let rt_retry = Arc::clone(&rt);
        let ok_retry = rt
            .try_launch_job("job-retry-ok".into(), "all".into(), None, 1, 1, 0, move |_, _| {
                std::thread::Builder::new().spawn(move || {
                    rt_retry.finish_job("job-retry-ok");
                })
            })
            .unwrap();
        assert!(ok_retry.running);
        rt.wait_worker();
        assert!(!rt.job.lock().running);
    }

    #[test]
    fn p1_b_worker_owns_event_sequence_on_cancel_interleave_and_db_count_failure() {
        use std::sync::mpsc;

        let rt = Arc::new(LocalOcrSchedulerRuntime::new());
        let events: Arc<Mutex<Vec<LocalOcrBackfillStatus>>> = Arc::new(Mutex::new(Vec::new()));
        let (entered_tx, entered_rx) = mpsc::channel::<()>();
        let (proceed_finish_tx, proceed_finish_rx) = mpsc::channel::<()>();

        let rt_bg = Arc::clone(&rt);
        let events_bg = Arc::clone(&events);
        rt.try_launch_job(
            "job-evt-seq".into(),
            "day".into(),
            Some("2026-12-15".into()),
            4,
            4,
            0,
            move |cancel, initial| {
                std::thread::Builder::new().spawn(move || {
                    if !cancel.load(Ordering::SeqCst) {
                        events_bg.lock().push(initial);
                    }
                    let _ = entered_tx.send(());
                    while !cancel.load(Ordering::SeqCst) {
                        std::thread::yield_now();
                    }
                    let _ = proceed_finish_rx.recv();
                    // 模拟最终 DB 计数查询失败（None）：仍必须使用内存估计值 (2, 1) 发送 running=false 终态
                    let terminal = rt_bg.build_terminal_status(None, (2, 1));
                    events_bg.lock().push(terminal);
                    rt_bg.finish_job("job-evt-seq");
                })
            },
        )
        .unwrap();

        entered_rx.recv_timeout(Duration::from_secs(2)).unwrap();

        // 模拟取消命令并发执行：先设置取消位并拿到一个当时仍为 running=true 的快照，
        // 随后 worker 广播终态 running=false 并退出；由于取消命令不广播进度事件，
        // 事件总线最后一个事件严格保持 running=false，不会被旧快照覆盖（P1-B）。
        let cancel_day = rt.cancel_current();
        assert_eq!(cancel_day.as_deref(), Some("2026-12-15"));
        let stale_cancel_snapshot = status_from_job(&rt.job.lock(), 4, 0);
        assert!(stale_cancel_snapshot.running);

        proceed_finish_tx.send(()).unwrap();
        rt.wait_worker();

        let emitted = events.lock().clone();
        assert_eq!(emitted.len(), 2, "must emit exactly [initial(running=true), terminal(running=false)]");
        assert!(emitted[0].running);
        assert!(!emitted[1].running);
        assert_eq!(emitted[1].active_frame_id, None);
        assert_eq!(emitted[1].pending_count, 2, "must fall back to in-memory pending count when DB count fails");
        assert_eq!(emitted[1].failed_count, 1, "must fall back to in-memory failed count when DB count fails");
    }
}
