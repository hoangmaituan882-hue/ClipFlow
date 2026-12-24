//! 云端 / VLM OCR 目标预构造与纯内存实时门禁校验。

use image::RgbaImage;
use tauri::AppHandle;

use crate::ai::{self, CustomStreamOptions, Prepared};
use crate::error::{AppError, AppResult};
use crate::ocr::siliconflow;
use crate::state::state;

use super::*;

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
pub(super) fn prepare_cloud_or_vlm_ocr_target(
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

pub(super) async fn dispatch_prepared_cloud_ocr_manual(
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
