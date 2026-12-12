//! 便签语音记录存储、云端/本地 OpenAI 兼容语音转录（ASR）与 AI 轻量润色。
//!
//! - 音频落盘：统一保存在应用数据目录 `notes/audio/YYYY/MM/<uuid>.<ext>`，绝不写 C 盘临时区；
//! - 语音转录：使用标准 OpenAI 兼容 `POST /audio/transcriptions`（multipart/form-data）：
//!   1. 优先使用「设置 → 便签」自定义的转录接口/模型；
//!   2. 否则自动复用已配置的硅基流动密钥（`FunAudioLLM/SenseVoiceSmall`，中英混说极准且快）；
//!   3. 再否则自动复用「设置 → AI 对话」中可用的 OpenAI 兼容服务商（Groq / OpenAI 等）；
//! - AI 轻润色：复用当前 AI 对话模型或硅基流动轻量模型（`Qwen/Qwen2.5-7B-Instruct`），去除口癖并补全标点，不改写原意。

use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};
use tauri::AppHandle;

use crate::error::{AppError, AppResult};
use crate::net::{self, Purpose};
use crate::ocr::siliconflow;
use crate::state::state;
use crate::{ai, storage::secrets};

pub const MAX_NOTE_AUDIO_BYTES: usize = 25 * 1024 * 1024;
const DEFAULT_SILICONFLOW_ASR_MODEL: &str = "FunAudioLLM/SenseVoiceSmall";
const DEFAULT_SILICONFLOW_POLISH_MODEL: &str = "Qwen/Qwen2.5-7B-Instruct";
const ASR_TIMEOUT: Duration = Duration::from_secs(60);
const POLISH_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceTranscribeResult {
    pub text: String,
    pub model: String,
    pub provider: String,
}

pub fn sanitize_audio_ext(raw: &str) -> Option<&'static str> {
    match raw.trim().trim_start_matches('.').to_ascii_lowercase().as_str() {
        "wav" | "wave" => Some("wav"),
        "webm" => Some("webm"),
        "mp3" | "mpeg" => Some("mp3"),
        "m4a" | "mp4" | "aac" => Some("m4a"),
        "ogg" | "opus" => Some("ogg"),
        _ => None,
    }
}

fn mime_for_ext(ext: &str) -> &'static str {
    match ext {
        "wav" => "audio/wav",
        "webm" => "audio/webm",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "ogg" => "audio/ogg",
        _ => "application/octet-stream",
    }
}

pub fn save_audio_bytes(app: &AppHandle, bytes: &[u8], raw_ext: &str) -> AppResult<String> {
    if bytes.is_empty() || bytes.len() > MAX_NOTE_AUDIO_BYTES {
        return Err(AppError::msg("语音文件为空或超过 25MB 限制"));
    }
    let ext = sanitize_audio_ext(raw_ext).unwrap_or("wav");
    let rel = state(app).paths.new_rel_file("notes/audio", ext)?;
    let abs = state(app).paths.abs(&rel);
    std::fs::write(&abs, bytes)?;
    Ok(rel)
}

pub fn delete_audio(app: &AppHandle, rel_path: &str) {
    let norm = rel_path.trim().replace('\\', "/");
    if !norm.starts_with("notes/audio/") || norm.contains("..") {
        return;
    }
    let abs = state(app).paths.abs(&norm);
    if abs.is_file() {
        let _ = std::fs::remove_file(abs);
    }
}

struct AsrTarget {
    url: String,
    model: String,
    api_key: Option<String>,
    provider_label: String,
}

fn transcriptions_url(base: &str) -> String {
    let trimmed = base.trim().trim_end_matches('/');
    if trimmed.ends_with("/audio/transcriptions") {
        trimmed.to_string()
    } else {
        format!("{trimmed}/audio/transcriptions")
    }
}

fn chat_completions_url(base: &str) -> String {
    let trimmed = base.trim().trim_end_matches('/');
    if trimmed.ends_with("/chat/completions") {
        trimmed.to_string()
    } else {
        format!("{trimmed}/chat/completions")
    }
}

fn resolve_asr_target(app: &AppHandle) -> AppResult<AsrTarget> {
    let st = state(app);
    let (notes_cfg, ai_cfg) = {
        let s = st.settings.read();
        (s.notes.clone(), s.ai.clone())
    };
    let custom_url = notes_cfg.voice_asr_base_url.trim().to_string();
    let custom_model = notes_cfg.voice_asr_model.trim().to_string();

    // 1. 用户自定义了语音转录接口（支持本地 whisper.cpp / Faster-Whisper 或自定义中转）
    if !custom_url.is_empty() {
        let lower = custom_url.to_ascii_lowercase();
        let matched_key = if lower.contains("siliconflow") {
            siliconflow::resolve_api_key(app).map(|(k, _)| k)
        } else {
            ai_cfg
                .providers
                .iter()
                .find(|p| {
                    !p.base_url.trim().is_empty()
                        && lower.contains(&p.base_url.trim().to_ascii_lowercase())
                })
                .and_then(|p| ai::key_of(app, &p.id))
                .or_else(|| siliconflow::resolve_api_key(app).map(|(k, _)| k))
        };
        let model = if !custom_model.is_empty() {
            custom_model
        } else if lower.contains("siliconflow") {
            DEFAULT_SILICONFLOW_ASR_MODEL.to_string()
        } else {
            "whisper-1".to_string()
        };
        return Ok(AsrTarget {
            url: transcriptions_url(&custom_url),
            model,
            api_key: matched_key,
            provider_label: "自定义语音服务".to_string(),
        });
    }

    // 2. 优先复用硅基流动密钥（SenseVoiceSmall 对中文/中英混说极准且延迟低）
    if let Some((key, _)) = siliconflow::resolve_api_key(app) {
        let model = if !custom_model.is_empty() {
            custom_model
        } else {
            DEFAULT_SILICONFLOW_ASR_MODEL.to_string()
        };
        return Ok(AsrTarget {
            url: transcriptions_url(siliconflow::DEFAULT_BASE_URL),
            model,
            api_key: Some(key),
            provider_label: "SiliconFlow".to_string(),
        });
    }

    // 3. 退回「设置 → AI 对话」里已配置的 OpenAI 兼容服务商（优先 Groq / OpenAI）
    let mut openai_candidates: Vec<_> = ai_cfg
        .providers
        .iter()
        .filter(|p| p.enabled && p.kind == "openai" && !p.base_url.trim().is_empty())
        .filter_map(|p| ai::key_of(app, &p.id).map(|key| (p, key)))
        .collect();
    openai_candidates.sort_by_key(|(p, _)| {
        let u = p.base_url.to_ascii_lowercase();
        if u.contains("groq.com") {
            0
        } else if u.contains("api.openai.com") {
            1
        } else {
            2
        }
    });
    if let Some((p, key)) = openai_candidates.into_iter().next() {
        let u = p.base_url.to_ascii_lowercase();
        let model = if !custom_model.is_empty() {
            custom_model
        } else if u.contains("groq.com") {
            "whisper-large-v3-turbo".to_string()
        } else {
            "whisper-1".to_string()
        };
        return Ok(AsrTarget {
            url: transcriptions_url(&p.base_url),
            model,
            api_key: Some(key),
            provider_label: if p.name.trim().is_empty() {
                "OpenAI".to_string()
            } else {
                p.name.clone()
            },
        });
    }

    // 4. 退回翻译里单独填过的 OpenAI 密钥
    if let Ok(Some(key)) = st.db.with(|c| secrets::get(c, crate::translate::SECRET_OPENAI)) {
        let k = key.trim().to_string();
        if !k.is_empty() {
            return Ok(AsrTarget {
                url: transcriptions_url("https://api.openai.com/v1"),
                model: if !custom_model.is_empty() {
                    custom_model
                } else {
                    "whisper-1".to_string()
                },
                api_key: Some(k),
                provider_label: "OpenAI".to_string(),
            });
        }
    }

    Err(AppError::msg(
        "未配置语音转录密钥，请在「设置 → OCR / AI」填写后重试",
    ))
}

/// 组装标准 RFC 7578 `multipart/form-data` 请求体（零额外 crate 依赖）。
fn build_multipart_audio(
    boundary: &str,
    model: &str,
    filename: &str,
    mime: &str,
    audio_bytes: &[u8],
) -> Vec<u8> {
    let mut body = Vec::with_capacity(audio_bytes.len() + 512);
    body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
    body.extend_from_slice(b"Content-Disposition: form-data; name=\"model\"\r\n\r\n");
    body.extend_from_slice(model.as_bytes());
    body.extend_from_slice(b"\r\n");

    body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
    body.extend_from_slice(
        format!(
            "Content-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\nContent-Type: {mime}\r\n\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(audio_bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    body
}

/// 清理 SenseVoice 等模型可能返回的情感/语种控制标签（如 `<|zh|><|NEUTRAL|><|Speech|><|woitn|>`）。
pub fn clean_transcript_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(start) = rest.find("<|") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        if let Some(end) = after.find("|>") {
            rest = &after[end + 2..];
        } else {
            out.push_str("<|");
            rest = after;
            break;
        }
    }
    out.push_str(rest);
    out.trim().to_string()
}

/// 将已保存的便签语音文件发送到 ASR 接口完成转录。
pub async fn transcribe_audio(app: &AppHandle, rel_path: &str) -> AppResult<VoiceTranscribeResult> {
    let norm = rel_path.trim().replace('\\', "/");
    if !norm.starts_with("notes/audio/") || norm.contains("..") {
        return Err(AppError::msg("非法的便签语音路径"));
    }
    let abs = state(app).paths.abs(&norm);
    if !abs.is_file() {
        return Err(AppError::msg("语音文件不存在"));
    }
    let ext = abs
        .extension()
        .and_then(|e| e.to_str())
        .and_then(sanitize_audio_ext)
        .unwrap_or("wav");
    let audio_bytes = tokio::fs::read(&abs)
        .await
        .map_err(|e| AppError::msg(format!("读取语音文件失败：{e}")))?;
    if audio_bytes.is_empty() || audio_bytes.len() > MAX_NOTE_AUDIO_BYTES {
        return Err(AppError::msg("语音文件为空或过大"));
    }

    let target = resolve_asr_target(app)?;
    let boundary = format!("----ClipFlowVoice{}", uuid::Uuid::new_v4().simple());
    let filename = format!("note.{ext}");
    let body = build_multipart_audio(
        &boundary,
        &target.model,
        &filename,
        mime_for_ext(ext),
        &audio_bytes,
    );

    let client = net::client(app, Purpose::Ai);
    let mut req = client
        .post(&target.url)
        .timeout(ASR_TIMEOUT)
        .header(
            reqwest::header::CONTENT_TYPE,
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(body);
    if let Some(ref key) = target.api_key {
        req = req.bearer_auth(key);
    }

    let resp = req
        .send()
        .await
        .map_err(|e| AppError::msg(format!("语音转录请求失败：{e}")))?;
    let status = resp.status();
    let resp_text = resp
        .text()
        .await
        .map_err(|e| AppError::msg(format!("读取转录响应失败：{e}")))?;

    if !status.is_success() {
        return Err(AppError::msg(format_http_error(
            "语音转录",
            status.as_u16(),
            &resp_text,
        )));
    }

    let extracted = if let Ok(v) = serde_json::from_str::<Value>(&resp_text) {
        v.get("text")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| resp_text.clone())
    } else {
        resp_text
    };

    Ok(VoiceTranscribeResult {
        text: clean_transcript_text(&extracted),
        model: target.model,
        provider: target.provider_label,
    })
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PolishProtocol {
    OpenAi,
    Anthropic,
}

struct PolishTarget {
    protocol: PolishProtocol,
    url: String,
    model: String,
    api_key: Option<String>,
}

fn anthropic_messages_url(base: &str) -> String {
    let trimmed = base.trim().trim_end_matches('/');
    if trimmed.ends_with("/messages") {
        trimmed.to_string()
    } else if trimmed.ends_with("/v1") {
        format!("{trimmed}/messages")
    } else {
        format!("{trimmed}/v1/messages")
    }
}

fn format_http_error(action: &str, code: u16, body: &str) -> String {
    if code == 401 || code == 403 {
        return format!("{action}鉴权失败（{code}）：请在设置中检查 API 密钥");
    }
    if code == 429 {
        return format!("{action}请求过于频繁（429），请稍后重试");
    }
    let extracted = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| {
            v.pointer("/error/message")
                .or_else(|| v.get("message"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
        })
        .unwrap_or_else(|| body.chars().take(120).collect());
    format!("{action}失败（{code}）：{}", extracted.trim())
}

fn strip_wrapping_quotes(raw: &str) -> String {
    let s = raw.trim();
    for (open, close) in [("\"", "\""), ("「", "」"), ("“", "”")] {
        if s.starts_with(open) && s.ends_with(close) && s.len() > open.len() + close.len() {
            return s[open.len()..s.len() - close.len()].trim().to_string();
        }
    }
    s.to_string()
}

fn resolve_polish_target(app: &AppHandle) -> AppResult<PolishTarget> {
    let ai_cfg = state(app).settings.read().ai.clone();

    let build_from_provider = |p: &crate::settings::AiProvider, model: String| -> Option<PolishTarget> {
        if !p.enabled || p.base_url.trim().is_empty() {
            return None;
        }
        let key = ai::key_of(app, &p.id);
        match p.kind.as_str() {
            "anthropic" => Some(PolishTarget {
                protocol: PolishProtocol::Anthropic,
                url: anthropic_messages_url(&p.base_url),
                model,
                api_key: key,
            }),
            _ => Some(PolishTarget {
                protocol: PolishProtocol::OpenAi,
                url: chat_completions_url(&p.base_url),
                model,
                api_key: key,
            }),
        }
    };

    // 1. 优先使用用户在「AI 对话」设定的默认模型（同时支持 OpenAI 兼容与 Anthropic）
    if let Some((pid, model)) = ai_cfg.default_model.split_once('/') {
        if let Some(p) = ai_cfg.providers.iter().find(|p| p.id == pid) {
            if let Some(target) = build_from_provider(p, model.to_string()) {
                return Ok(target);
            }
        }
    }

    // 2. 退回任一已启用且有模型与密钥的服务商
    for p in &ai_cfg.providers {
        if let Some(model) = p.models.first() {
            if ai::key_of(app, &p.id).is_some() {
                if let Some(target) = build_from_provider(p, model.clone()) {
                    return Ok(target);
                }
            }
        }
    }

    // 3. 退回硅基流动免费/轻量通用文本模型
    if let Some((key, _)) = siliconflow::resolve_api_key(app) {
        return Ok(PolishTarget {
            protocol: PolishProtocol::OpenAi,
            url: chat_completions_url(siliconflow::DEFAULT_BASE_URL),
            model: DEFAULT_SILICONFLOW_POLISH_MODEL.to_string(),
            api_key: Some(key),
        });
    }

    Err(AppError::msg(
        "未配置 AI 密钥，请在「设置 → AI 对话」或「OCR」填写后再润色",
    ))
}

const POLISH_SYSTEM_PROMPT: &str = "你是桌面便签的语音文字轻整理助手。请对用户口述转录的文字做轻量润色：去除口头禅（如嗯、啊、那个、就是说）、修正明显同音错字和标点、让语句简洁通顺。严格忠实原意，不要扩写、不要添加标题或解释，直接输出整理后的文本。";

/// 对语音转录文本做轻量 AI 整理：去口癖、修同音字与标点、理顺语序，严格忠实原意。
pub async fn polish_transcript(app: &AppHandle, raw_text: &str) -> AppResult<String> {
    let trimmed = raw_text.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    let target = resolve_polish_target(app)?;
    let client = net::client(app, Purpose::Ai);

    let (status, resp_text) = match target.protocol {
        PolishProtocol::OpenAi => {
            let payload = json!({
                "model": target.model,
                "temperature": 0.2,
                "messages": [
                    { "role": "system", "content": POLISH_SYSTEM_PROMPT },
                    { "role": "user", "content": trimmed }
                ]
            });
            let mut req = client.post(&target.url).timeout(POLISH_TIMEOUT).json(&payload);
            if let Some(ref key) = target.api_key {
                req = req.bearer_auth(key);
            }
            let resp = req
                .send()
                .await
                .map_err(|e| AppError::msg(format!("AI 润色请求失败：{e}")))?;
            let st = resp.status();
            let txt = resp
                .text()
                .await
                .map_err(|e| AppError::msg(format!("读取润色结果失败：{e}")))?;
            (st, txt)
        }
        PolishProtocol::Anthropic => {
            let payload = json!({
                "model": target.model,
                "max_tokens": 1024,
                "temperature": 0.2,
                "system": POLISH_SYSTEM_PROMPT,
                "messages": [
                    { "role": "user", "content": trimmed }
                ]
            });
            let mut req = client
                .post(&target.url)
                .timeout(POLISH_TIMEOUT)
                .header("anthropic-version", "2023-06-01")
                .json(&payload);
            if let Some(ref key) = target.api_key {
                req = req.header("x-api-key", key);
            }
            let resp = req
                .send()
                .await
                .map_err(|e| AppError::msg(format!("AI 润色请求失败：{e}")))?;
            let st = resp.status();
            let txt = resp
                .text()
                .await
                .map_err(|e| AppError::msg(format!("读取润色结果失败：{e}")))?;
            (st, txt)
        }
    };

    if !status.is_success() {
        return Err(AppError::msg(format_http_error(
            "AI 润色",
            status.as_u16(),
            &resp_text,
        )));
    }

    let v: Value = serde_json::from_str(&resp_text)
        .map_err(|e| AppError::msg(format!("解析润色结果失败：{e}")))?;
    let content = match target.protocol {
        PolishProtocol::OpenAi => v.pointer("/choices/0/message/content").and_then(Value::as_str),
        PolishProtocol::Anthropic => v.pointer("/content/0/text").and_then(Value::as_str),
    }
    .map(strip_wrapping_quotes)
    .filter(|s| !s.is_empty())
    .ok_or_else(|| AppError::msg("AI 润色未返回有效文本"))?;
    Ok(content)
}

/// 提取便签正文中引用的本地图片与语音附件相对路径（供删除便签时精准清理孤儿文件，防止 E 盘残留堆积）。
pub fn extract_referenced_media_paths(body: &str) -> Vec<String> {
    let mut out = Vec::new();
    for (scheme, prefix) in [
        ("clipflow-audio://", "notes/audio/"),
        ("clipflow-note://", "notes/"),
    ] {
        let mut rest = body;
        while let Some(idx) = rest.find(scheme) {
            let after = &rest[idx + scheme.len()..];
            let end = after
                .find(|c: char| c == ')' || c.is_whitespace())
                .unwrap_or(after.len());
            let rel = after[..end].trim().replace('\\', "/");
            if rel.starts_with(prefix) && !rel.contains("..") && !out.contains(&rel) {
                out.push(rel);
            }
            rest = &after[end..];
        }
    }
    out
}

/// 清理已删除便签遗留且不再被任何活跃/归档便签引用的图片与语音文件。
pub fn cleanup_orphaned_media(app: &AppHandle, candidate_paths: &[String]) {
    if candidate_paths.is_empty() {
        return;
    }
    let remaining_bodies: Vec<String> = state(app)
        .db
        .with(|c| {
            let all = crate::storage::notes::list(
                c,
                &crate::storage::notes::NoteQuery {
                    status: None,
                    keyword: None,
                    folder_id: None,
                },
            )?;
            Ok(all.into_iter().map(|n| n.body).collect())
        })
        .unwrap_or_default();

    for rel in candidate_paths {
        let still_used = remaining_bodies.iter().any(|b| b.contains(rel));
        if !still_used {
            let abs = state(app).paths.abs(rel);
            if abs.is_file() {
                let _ = std::fs::remove_file(abs);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clean_transcript_strips_sensevoice_tags() {
        assert_eq!(
            clean_transcript_text("<|zh|><|NEUTRAL|><|Speech|><|woitn|>下午三点提醒我交方案。"),
            "下午三点提醒我交方案。"
        );
        assert_eq!(clean_transcript_text("  普通文本  "), "普通文本");
    }

    #[test]
    fn multipart_body_contains_model_and_file() {
        let body = build_multipart_audio("BOUND", "SenseVoiceSmall", "note.wav", "audio/wav", b"RIFF");
        let text = String::from_utf8_lossy(&body);
        assert!(text.contains("--BOUND\r\n"));
        assert!(text.contains("name=\"model\"\r\n\r\nSenseVoiceSmall"));
        assert!(text.contains("filename=\"note.wav\""));
        assert!(text.contains("Content-Type: audio/wav\r\n\r\nRIFF\r\n--BOUND--\r\n"));
    }

    #[test]
    fn extract_media_paths_handles_audio_and_images_safely() {
        let body = "正文\n![img](clipflow-note://notes/2026/12/a.png)\n[🎙 0:04|dur=4](clipflow-audio://notes/audio/2026/12/b.wav)\n![](clipflow-note://../evil.png)";
        let paths = extract_referenced_media_paths(body);
        assert_eq!(
            paths,
            vec![
                "notes/audio/2026/12/b.wav".to_string(),
                "notes/2026/12/a.png".to_string(),
            ]
        );
        assert_eq!(strip_wrapping_quotes("「明天见」"), "明天见");
        assert_eq!(
            format_http_error("语音转录", 401, "{}"),
            "语音转录鉴权失败（401）：请在设置中检查 API 密钥"
        );
    }
}
