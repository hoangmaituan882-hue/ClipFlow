//! MCP 的 HTTP 端点（Streamable HTTP 传输：POST JSON-RPC，回 JSON；不开 SSE 推流）。
//!
//! 完整实现 MCP 2025-06-18 / 2025-03-26 / 2024-11-05 核心能力：
//! - `initialize` / `ping` / `notifications/*`
//! - `tools/list` / `tools/call`（带耗时与结果审计记录）
//! - `resources/list` / `resources/templates/list` / `resources/read`
//! - `prompts/list` / `prompts/get`

use std::sync::Arc;
use std::time::Instant;

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::Router;
use parking_lot::RwLock;
use serde_json::{json, Value};
use tauri::AppHandle;
use tokio::sync::oneshot;

use super::tools;
use crate::error::{AppError, AppResult};

/// 支持的协议版本：客户端要哪个就回哪个，不认识的回最新的
const VERSIONS: [&str; 3] = ["2025-06-18", "2025-03-26", "2024-11-05"];
pub(super) const LATEST_PROTOCOL_VERSION: &str = VERSIONS[0];

struct Shared {
    app: AppHandle,
    token: RwLock<String>,
}

pub struct Server {
    shared: Arc<Shared>,
    shutdown: Option<oneshot::Sender<()>>,
}

impl Server {
    pub fn start(app: AppHandle, port: u16, token: &str) -> AppResult<Self> {
        let listener = std::net::TcpListener::bind(("127.0.0.1", port)).map_err(|e| {
            AppError::msg(format!("端口 {port} 打不开（可能被别的程序占用了）：{e}"))
        })?;
        listener.set_nonblocking(true)?;
        let shared = Arc::new(Shared {
            app,
            token: RwLock::new(token.to_string()),
        });
        let router = Router::new()
            .route("/mcp", post(handle).get(no_stream).delete(no_stream))
            .with_state(shared.clone());
        let (tx, rx) = oneshot::channel::<()>();
        tauri::async_runtime::spawn(async move {
            let listener = match tokio::net::TcpListener::from_std(listener) {
                Ok(l) => l,
                Err(err) => {
                    tracing::error!("MCP 服务启动失败：{err}");
                    return;
                }
            };
            let serve = axum::serve(listener, router).with_graceful_shutdown(async {
                let _ = rx.await;
            });
            if let Err(err) = serve.await {
                tracing::warn!("MCP 服务退出：{err}");
            }
        });
        Ok(Self {
            shared,
            shutdown: Some(tx),
        })
    }

    pub fn set_token(&self, token: &str) {
        *self.shared.token.write() = token.to_string();
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
    }
}

/// 不开服务器推流（GET 打开 SSE）、也不管会话（DELETE）
async fn no_stream() -> StatusCode {
    StatusCode::METHOD_NOT_ALLOWED
}

fn header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

/// 恒定时间字节比较，避免 Bearer 令牌在本地回环上暴露时序差异。
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn is_local_origin(origin: &str) -> bool {
    [
        "http://127.0.0.1",
        "http://localhost",
        "https://127.0.0.1",
        "https://localhost",
    ]
    .iter()
    .any(|p| origin == *p || origin.starts_with(&format!("{p}:")))
}

async fn handle(State(shared): State<Arc<Shared>>, headers: HeaderMap, body: Bytes) -> Response {
    // 网页里的脚本（DNS 重绑定之类）不许连：带了 Origin 的只认本机
    if let Some(origin) = header(&headers, "origin") {
        if !is_local_origin(origin) {
            return (StatusCode::FORBIDDEN, "origin not allowed").into_response();
        }
    }
    let expected = format!("Bearer {}", shared.token.read());
    let authorized = header(&headers, "authorization")
        .is_some_and(|got| constant_time_eq(got.as_bytes(), expected.as_bytes()));
    if !authorized {
        return (StatusCode::UNAUTHORIZED, "missing or wrong token").into_response();
    }
    let Ok(msg) = serde_json::from_slice::<Value>(&body) else {
        return json_response(rpc_error(Value::Null, -32700, "Parse error"));
    };
    let responses: Vec<Value> = match msg {
        Value::Array(batch) => {
            if batch.is_empty() {
                return json_response(rpc_error(Value::Null, -32600, "Invalid Request"));
            }
            let mut out = Vec::new();
            for m in batch {
                if let Some(r) = dispatch(&shared.app, m).await {
                    out.push(r);
                }
            }
            out
        }
        m => dispatch(&shared.app, m).await.into_iter().collect(),
    };
    match responses.len() {
        // 只有通知（notifications/initialized 之类）：不用回体，回 202 Accepted
        0 => StatusCode::ACCEPTED.into_response(),
        1 => json_response(responses.into_iter().next().unwrap_or(Value::Null)),
        _ => json_response(Value::Array(responses)),
    }
}

fn json_response(v: Value) -> Response {
    (
        [
            (axum::http::header::CONTENT_TYPE, "application/json"),
            (
                axum::http::header::HeaderName::from_static("mcp-protocol-version"),
                LATEST_PROTOCOL_VERSION,
            ),
        ],
        v.to_string(),
    )
        .into_response()
}

fn rpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

/// 处理一条消息；通知（没有 id）返回 None。
pub(super) async fn dispatch(app: &AppHandle, msg: Value) -> Option<Value> {
    let id = msg.get("id").cloned()?;
    let method = msg
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let params = msg.get("params").cloned().unwrap_or(Value::Null);
    let result = match method {
        "initialize" => {
            let wanted = params
                .get("protocolVersion")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let version = VERSIONS
                .iter()
                .find(|v| **v == wanted)
                .unwrap_or(&VERSIONS[0]);
            json!({
                "protocolVersion": version,
                "capabilities": {
                    "tools": { "listChanged": false },
                    "resources": { "subscribe": false, "listChanged": false },
                    "prompts": { "listChanged": false }
                },
                "serverInfo": {
                    "name": "dato-ocr",
                    "title": "ClipFlow (DATO OCR)",
                    "version": env!("CARGO_PKG_VERSION"),
                },
                "instructions": tools::INSTRUCTIONS,
            })
        }
        "ping" => json!({}),
        "tools/list" => json!({ "tools": tools::definitions() }),
        "tools/call" => {
            let name = params
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let args = params.get("arguments").cloned().unwrap_or(json!({}));
            let app = app.clone();
            let call_name = name.clone();
            let started = Instant::now();
            let outcome =
                tauri::async_runtime::spawn_blocking(move || tools::call(&app, &name, &args)).await;
            let elapsed_ms = started.elapsed().as_millis() as u64;
            match outcome {
                Ok(Ok(content)) => {
                    super::record_call(&call_name, true, elapsed_ms, None);
                    json!({ "content": content, "isError": false })
                }
                Ok(Err(err)) => {
                    let msg = crate::i18n::text(&err);
                    super::record_call(&call_name, false, elapsed_ms, Some(msg.clone()));
                    json!({
                        "content": [{ "type": "text", "text": msg }],
                        "isError": true,
                    })
                }
                Err(err) => {
                    let msg = err.to_string();
                    super::record_call(&call_name, false, elapsed_ms, Some(msg.clone()));
                    json!({
                        "content": [{ "type": "text", "text": msg }],
                        "isError": true,
                    })
                }
            }
        }
        "resources/list" => json!({ "resources": tools::list_resources(app) }),
        "resources/templates/list" => {
            json!({ "resourceTemplates": tools::list_resource_templates() })
        }
        "resources/read" => {
            let uri = params
                .get("uri")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            if uri.is_empty() {
                return Some(rpc_error(id, -32602, "uri is required"));
            }
            let app = app.clone();
            let outcome =
                tauri::async_runtime::spawn_blocking(move || tools::read_resource(&app, &uri))
                    .await;
            match outcome {
                Ok(Ok(contents)) => json!({ "contents": contents }),
                Ok(Err(err)) => return Some(rpc_error(id, -32002, &crate::i18n::text(&err))),
                Err(err) => return Some(rpc_error(id, -32603, &err.to_string())),
            }
        }
        "prompts/list" => json!({ "prompts": tools::list_prompts() }),
        "prompts/get" => {
            let name = params
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let args = params.get("arguments").cloned().unwrap_or(json!({}));
            if name.is_empty() {
                return Some(rpc_error(id, -32602, "name is required"));
            }
            let app = app.clone();
            let outcome =
                tauri::async_runtime::spawn_blocking(move || tools::get_prompt(&app, &name, &args))
                    .await;
            match outcome {
                Ok(Ok(prompt)) => prompt,
                Ok(Err(err)) => return Some(rpc_error(id, -32602, &crate::i18n::text(&err))),
                Err(err) => return Some(rpc_error(id, -32603, &err.to_string())),
            }
        }
        _ => return Some(rpc_error(id, -32601, "Method not found")),
    };
    Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origin_check_allows_only_loopback() {
        assert!(is_local_origin("http://127.0.0.1"));
        assert!(is_local_origin("http://127.0.0.1:47390"));
        assert!(is_local_origin("http://localhost:5173"));
        assert!(is_local_origin("https://localhost"));
        assert!(!is_local_origin("https://evil.example"));
        assert!(!is_local_origin("http://localhost.evil.com"));
        assert!(!is_local_origin("http://127.0.0.1.evil.com"));
    }

    #[test]
    fn constant_time_compare_checks_exact_equality() {
        assert!(constant_time_eq(b"Bearer secret-123", b"Bearer secret-123"));
        assert!(!constant_time_eq(b"Bearer secret-123", b"Bearer secret-124"));
        assert!(!constant_time_eq(b"Bearer short", b"Bearer longer"));
    }
}
