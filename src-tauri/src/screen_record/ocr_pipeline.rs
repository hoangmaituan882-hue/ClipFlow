//! 屏幕时间多引擎 OCR 管线：可信度模型 + 有序降级链 + 隐私优先本地脱敏 + 后台单并发限速大模型补全队列。
//!
//! 关键工程边界：
//! 1. 抓帧主循环绝不阻塞网络：同步阶段仅执行本地快速通道，完成敏感信息局部涂黑与基准 FTS5 索引；
//! 2. 先本地像素涂黑再上云：后台大模型 OCR 仅读取落盘脱敏后的图片，且离线模式 / 非 `capture` 隐私应用严格跳过；
//! 3. 互联网 API 限流保护：单并发队列 + 最小间隔（默认 10s）+ 每日上限（默认 600 帧）+ 429 指数退避熔断。

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use image::RgbaImage;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use crate::ai::{self, CustomStreamOptions, Prepared};
use crate::error::{AppError, AppResult};
use crate::events;
use crate::ocr::{self, siliconflow, OcrResult};
use crate::platform;
use crate::screen_record::{ai_health, privacy_guard, storage_stats};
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
    pub redactions_json: Option<String>,
    pub redaction_state: RedactionCheckState,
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
    let primary = resolved_primary_engine(app);
    let cfg = state(app).settings().screen_record;
    let eng_status = ocr::status(app);
    let locals = local_chain(app);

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
            redactions_json: None,
            redaction_state: if auto_redact {
                RedactionCheckState::CheckFailed
            } else {
                RedactionCheckState::Disabled
            },
        };
    };

    let (redactions_json, redaction_state) =
        evaluate_local_redaction_and_mask(image, &res, auto_redact);

    let text = if !res.raw_text.trim().is_empty() {
        filter_sensitive_text(&res.raw_text)
    } else {
        filter_sensitive_text(&res.plain_text)
    };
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
        redactions_json,
        redaction_state,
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

/// 两阶段退出第一阶段：立即可见置位本代取消令牌、进入 `Stopping`、清空未开始队列并唤醒休眠中的异步循环（R6 / P3-04）。
pub fn signal_stop() {
    let rt = upgrade_rt();
    rt.lifecycle.signal_stop();
    rt.state.lock().jobs.clear();
    rt.wake.notify_waiters();
}

/// 两阶段退出第二阶段：优雅等待/取消异步 OCR 后台任务；仅在确认任务真正结束后才复位运行态进入 `Stopped`，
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
}

/// 启动后台低优先级单并发大模型 OCR 补全任务（在 `screen_record::start` 调用一次）。
/// 若上代任务仍处于 `Stopping` 未确认结束则严格拒绝启动（R6）。
pub fn start_upgrade_worker(app: &AppHandle) {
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
    let cfg = state(app).settings().screen_record;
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
    let cfg = state(app).settings().screen_record;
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

    let candidates: Vec<(i64, u8)> = state(app).db.with(|c| {
        let mut stmt = c.prepare(
            "SELECT f.id, f.ocr_confidence, COALESCE(f.starred, 0), COALESCE(f.ocr_degraded, 0)
             FROM sr_frames f
             JOIN sr_apps a ON a.id = f.app_id
             WHERE f.ts_ms >= ?1 AND f.ts_ms < ?2
               AND a.privacy_mode = 'capture'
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
    while !cancel.load(Ordering::SeqCst) {
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(2)) => {}
            _ = rt.wake.notified() => {}
        }
        if cancel.load(Ordering::SeqCst) {
            break;
        }

        let (cfg, offline) = {
            let s = state(&app).settings();
            (s.screen_record, s.general.offline_mode)
        };
        let primary = resolved_primary_engine(&app);
        match decide_upgrade_worker_action(
            cfg.allow_cloud_ocr,
            &cfg.ocr_upgrade_mode,
            offline,
            &primary,
        ) {
            UpgradeWorkerAction::ClearAndPause => {
                rt.state.lock().jobs.clear();
                continue;
            }
            UpgradeWorkerAction::PauseKeepQueue => {
                continue;
            }
            UpgradeWorkerAction::Run => {}
        }
        if ai_health::cloud_ocr_cooldown().is_some() {
            continue;
        }

        let today = repo::today_day_key();
        let persisted_requests = state(&app)
            .db
            .with(|c| Ok(get_daily_cloud_ocr_requests(c, &today)))
            .unwrap_or(0);

        let min_interval = Duration::from_secs(u64::from(cfg.ocr_cloud_min_interval_secs.clamp(3, 300)));
        let next_job = {
            let mut q = rt.state.lock();
            q.day_key = today.clone();
            q.upgraded_today = persisted_requests;
            q.daily_cap = cfg.ocr_cloud_daily_cap;
            if cfg.ocr_cloud_daily_cap > 0 && persisted_requests >= cfg.ocr_cloud_daily_cap {
                None
            } else if q
                .last_cloud_at
                .is_some_and(|t| t.elapsed() < min_interval)
            {
                None
            } else {
                let job = pop_next_job(&mut q);
                if let Some(ref j) = job {
                    q.running = true;
                    q.active_frame_id = Some(j.frame_id);
                }
                job
            }
        };

        let Some(job) = next_job else {
            continue;
        };

        let run_res = process_background_upgrade(&app, job.frame_id, &primary, &cancel).await;
        let updated_requests = state(&app)
            .db
            .with(|c| Ok(get_daily_cloud_ocr_requests(c, &today)))
            .unwrap_or(persisted_requests);
        {
            let mut q = rt.state.lock();
            apply_background_ocr_outcome_to_queue(&mut q, job, &primary, run_res, updated_requests);
        }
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
        let row: Option<(String, Option<String>)> = c
            .query_row(
                "SELECT a.privacy_mode, f.redactions_json FROM sr_frames f JOIN sr_apps a ON a.id = f.app_id WHERE f.id = ?1",
                [frame_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .ok();
        let eligible = row.is_some_and(|(privacy, red)| {
            frame_eligible_for_cloud_upload(&privacy, red.as_deref())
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
            if !frame_eligible_for_cloud_upload(&app_privacy, frame.redactions_json.as_deref()) {
                return Err(AppError::msg(
                    "该历史截图未经过本地敏感信息脱敏检查（或所属应用已排除），已禁止上传云端 OCR（可使用本地引擎重识别）",
                ));
            }
        }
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
                        let row: Option<(String, Option<String>)> = c
                            .query_row(
                                "SELECT a.privacy_mode, f.redactions_json FROM sr_frames f JOIN sr_apps a ON a.id = f.app_id WHERE f.id = ?1",
                                [frame_id],
                                |r| Ok((r.get(0)?, r.get(1)?)),
                            )
                            .ok();
                        Ok(row.is_some_and(|(priv_mode, red)| {
                            frame_eligible_for_cloud_upload(&priv_mode, red.as_deref())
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
}
