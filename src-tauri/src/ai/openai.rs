//! OpenAI 兼容接口（OpenAI / DeepSeek / 通义 / Kimi / 智谱 / 硅基流动 / OpenRouter / Ollama …）。
//!
//! `base_url` 填到版本号为止，例如 `https://api.openai.com/v1`，后面拼 `/models`、`/chat/completions`。

use serde_json::{json, Value};

use super::{
    api_error, dedup_bodies, fixed_sampling, Params, Piece, Prepared, Sse, NOTICE_NO_THINKING,
};
use crate::error::{AppError, AppResult};

pub async fn list_models(
    client: &reqwest::Client,
    base: &str,
    key: Option<&str>,
) -> AppResult<Vec<String>> {
    let mut req = client.get(format!("{base}/models"));
    if let Some(key) = key {
        req = req.bearer_auth(key);
    }
    let resp = req.send().await?;
    if !resp.status().is_success() {
        return Err(api_error(resp).await);
    }
    let body: Value = resp.json().await?;
    let mut ids: Vec<String> = body["data"]
        .as_array()
        .or_else(|| body["models"].as_array())
        .ok_or_else(|| AppError::msg("模型列表格式无法识别"))?
        .iter()
        .filter_map(|m| {
            m["id"]
                .as_str()
                .or_else(|| m["name"].as_str())
                .map(String::from)
        })
        .collect();
    ids.sort();
    ids.dedup();
    Ok(ids)
}

fn message(m: &Prepared) -> Value {
    if m.images.is_empty() {
        return json!({ "role": m.role, "content": m.text });
    }
    let mut parts: Vec<Value> = m
        .images
        .iter()
        .map(|b64| json!({ "type": "image_url", "image_url": { "url": format!("data:image/png;base64,{b64}") } }))
        .collect();
    parts.push(json!({ "type": "text", "text": m.text }));
    json!({ "role": m.role, "content": parts })
}

/// 拼请求体。按从激进到保守排好几份：服务不认某个参数时退到下一份（见 `send_first_ok`）。
fn bodies(params: &Params, messages: &[Prepared]) -> Vec<Value> {
    let mut list = Vec::with_capacity(messages.len() + 1);
    if !params.system.trim().is_empty() {
        list.push(json!({ "role": "system", "content": params.system }));
    }
    list.extend(messages.iter().map(message));
    let minimal = json!({
        "model": params.model,
        "messages": list,
        "stream": true,
    });
    let mut full = minimal.clone();
    if params.max_tokens > 0 {
        full["max_tokens"] = json!(params.max_tokens);
    }
    let mut out = Vec::with_capacity(4);
    match params.effort {
        Some(effort) => {
            // 推理模型不收温度；最深一档 xhigh 只有较新的模型认，不认就退回 high
            let level = if effort == "max" { "xhigh" } else { effort };
            if params.json_object {
                let mut with_json = full.clone();
                with_json["reasoning_effort"] = json!(level);
                with_json["response_format"] = json!({ "type": "json_object" });
                out.push(with_json);
            }
            full["reasoning_effort"] = json!(level);
            out.push(full.clone());
            if level == "xhigh" {
                full["reasoning_effort"] = json!("high");
                out.push(full.clone());
            }
            // 若接口不支持 reasoning_effort，但仍支持 max_tokens + temperature（如非推理模型），保留一档保守体
            let mut plain = minimal.clone();
            if params.max_tokens > 0 {
                plain["max_tokens"] = json!(params.max_tokens);
            }
            if !fixed_sampling(&params.model) {
                plain["temperature"] = json!(params.temperature);
            }
            if params.json_object {
                let mut plain_json = plain.clone();
                plain_json["response_format"] = json!({ "type": "json_object" });
                out.push(plain_json);
            }
            out.push(plain);
        }
        None => {
            if !fixed_sampling(&params.model) {
                full["temperature"] = json!(params.temperature);
            }
            if params.json_object {
                let mut with_json = full.clone();
                with_json["response_format"] = json!({ "type": "json_object" });
                out.push(with_json);
            }
            out.push(full);
        }
    }
    out.push(minimal);
    dedup_bodies(out)
}

/// 流式剥离部分中转站 / 本地推理服务内嵌在 `delta.content` 里的 `<think>...</think>` 思考块，
/// 即使标签被拆在相邻 SSE 分片里也能无损分流至 `Piece::Reasoning`。
#[derive(Default)]
struct ThinkSplitter {
    in_think: bool,
    pending: String,
}

impl ThinkSplitter {
    fn trailing_prefix_len(lower: &str, tag: &str) -> usize {
        let max_k = lower.len().min(tag.len().saturating_sub(1));
        for k in (1..=max_k).rev() {
            if lower.ends_with(&tag[..k]) {
                return k;
            }
        }
        0
    }

    fn push(&mut self, chunk: &str, on_piece: &mut impl FnMut(Piece)) {
        if chunk.is_empty() {
            return;
        }
        self.pending.push_str(chunk);
        loop {
            // 仅 ASCII 小写映射，保证字节偏移与 `self.pending` 严格一一对应
            let lower = self.pending.to_ascii_lowercase();
            if !self.in_think {
                if let Some(pos) = lower.find("<think>") {
                    if pos > 0 {
                        on_piece(Piece::Text(&self.pending[..pos]));
                    }
                    self.pending.drain(..pos + "<think>".len());
                    self.in_think = true;
                    continue;
                }
                let keep = Self::trailing_prefix_len(&lower, "<think>");
                let emit_len = self.pending.len().saturating_sub(keep);
                if emit_len > 0 {
                    on_piece(Piece::Text(&self.pending[..emit_len]));
                    self.pending.drain(..emit_len);
                }
                break;
            } else {
                if let Some(pos) = lower.find("</think>") {
                    if pos > 0 {
                        on_piece(Piece::Reasoning(&self.pending[..pos]));
                    }
                    self.pending.drain(..pos + "</think>".len());
                    self.in_think = false;
                    continue;
                }
                let keep = Self::trailing_prefix_len(&lower, "</think>");
                let emit_len = self.pending.len().saturating_sub(keep);
                if emit_len > 0 {
                    on_piece(Piece::Reasoning(&self.pending[..emit_len]));
                    self.pending.drain(..emit_len);
                }
                break;
            }
        }
    }

    fn finish(&mut self, on_piece: &mut impl FnMut(Piece)) {
        if !self.pending.is_empty() {
            if self.in_think {
                on_piece(Piece::Reasoning(&self.pending));
            } else {
                on_piece(Piece::Text(&self.pending));
            }
            self.pending.clear();
        }
    }
}

pub async fn stream(
    client: &reqwest::Client,
    base: &str,
    key: Option<&str>,
    params: &Params,
    messages: &[Prepared],
    on_piece: impl FnMut(Piece),
) -> AppResult<Option<String>> {
    stream_gated_typed(client, base, key, params, messages, |_| Ok(()), on_piece)
        .await
        .map_err(super::AttemptDispatchError::into_app_error)
}

pub async fn stream_gated_typed(
    client: &reqwest::Client,
    base: &str,
    key: Option<&str>,
    params: &Params,
    messages: &[Prepared],
    before_attempt: impl FnMut(usize) -> AppResult<()>,
    mut on_piece: impl FnMut(Piece),
) -> Result<Option<String>, super::AttemptDispatchError> {
    let url = format!("{base}/chat/completions");
    let bodies = bodies(params, messages);
    let (mut resp, used) = super::send_first_ok_gated(&bodies, before_attempt, |body| {
        let req = client.post(&url).json(body);
        match key {
            Some(key) => req.bearer_auth(key),
            None => req,
        }
    })
    .await?;
    if params.effort.is_some() && bodies[used].get("reasoning_effort").is_none() {
        on_piece(Piece::Notice(NOTICE_NO_THINKING));
    }
    let mut sse = Sse::default();
    let mut think_splitter = ThinkSplitter::default();
    let mut finish_reason: Option<String> = None;
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| super::AttemptDispatchError::Remote(AppError::from(e)))?
    {
        for data in sse.feed(&chunk) {
            if data == "[DONE]" {
                think_splitter.finish(&mut on_piece);
                return Ok(finish_reason);
            }
            let Ok(event) = serde_json::from_str::<Value>(&data) else {
                continue;
            };
            if let Some(msg) = event["error"]["message"].as_str() {
                return Err(super::AttemptDispatchError::Remote(AppError::msg(
                    msg.to_string(),
                )));
            }
            let choice = &event["choices"][0];
            if let Some(fr) = choice["finish_reason"].as_str().filter(|s| !s.is_empty()) {
                finish_reason = Some(fr.to_string());
            }
            let delta = &choice["delta"];
            // 思考过程：DeepSeek / 通义 / 硅基流动叫 reasoning_content，OpenRouter / Ollama 叫 reasoning
            if let Some(text) = delta["reasoning_content"]
                .as_str()
                .or_else(|| delta["reasoning"].as_str())
                .filter(|t| !t.is_empty())
            {
                on_piece(Piece::Reasoning(text));
            }
            if let Some(text) = delta["content"].as_str().filter(|t| !t.is_empty()) {
                think_splitter.push(text, &mut on_piece);
            }
        }
    }
    think_splitter.finish(&mut on_piece);
    Ok(finish_reason)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn params(model: &str, effort: Option<&'static str>) -> Params {
        Params {
            model: model.into(),
            system: "sys".into(),
            temperature: 0.7,
            max_tokens: 0,
            effort,
            json_object: false,
        }
    }

    #[test]
    fn effort_falls_back_from_xhigh_to_high_to_nothing() {
        let b = bodies(&params("gpt-5.2", Some("max")), &[]);
        assert_eq!(b.len(), 3);
        assert_eq!(b[0]["reasoning_effort"], "xhigh");
        assert_eq!(b[1]["reasoning_effort"], "high");
        assert!(b[2].get("reasoning_effort").is_none());
        assert!(b.iter().all(|x| x.get("temperature").is_none()));
        assert_eq!(b[2]["messages"][0]["role"], "system");
    }

    #[test]
    fn plain_chat_keeps_temperature_except_reasoning_models() {
        let b = bodies(&params("deepseek-chat", None), &[]);
        assert_eq!(b[0]["temperature"], 0.7);
        assert!(b[1].get("temperature").is_none());
        let b = bodies(&params("openai/o3-mini", None), &[]);
        assert_eq!(b.len(), 1);
    }

    #[test]
    fn json_object_mode_adds_response_format_with_safe_fallback() {
        let mut p = params("deepseek-chat", None);
        p.json_object = true;
        let b = bodies(&p, &[]);
        assert_eq!(b[0]["response_format"]["type"], "json_object");
        assert!(b[1].get("response_format").is_none());
    }

    #[test]
    fn think_splitter_handles_split_tags_and_unclosed_think() {
        let mut sp = ThinkSplitter::default();
        let mut text = String::new();
        let mut reasoning = String::new();
        let mut emit = |piece: Piece<'_>| match piece {
            Piece::Text(t) => text.push_str(t),
            Piece::Reasoning(r) => reasoning.push_str(r),
            Piece::Notice(_) => {}
        };
        sp.push("前言<thi", &mut emit);
        sp.push("nk>先思考", &mut emit);
        sp.push("中文</th", &mut emit);
        sp.push("ink>{\"title\":\"ok\"}", &mut emit);
        sp.finish(&mut emit);
        assert_eq!(reasoning, "先思考中文");
        assert_eq!(text, "前言{\"title\":\"ok\"}");

        let mut sp2 = ThinkSplitter::default();
        text.clear();
        reasoning.clear();
        let mut emit2 = |piece: Piece<'_>| match piece {
            Piece::Text(t) => text.push_str(t),
            Piece::Reasoning(r) => reasoning.push_str(r),
            Piece::Notice(_) => {}
        };
        sp2.push("<think>截断的思考过程未闭合", &mut emit2);
        sp2.finish(&mut emit2);
        assert_eq!(text, "");
        assert_eq!(reasoning, "截断的思考过程未闭合");
    }
}
