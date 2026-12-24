//! 给 AI 工具用的 MCP 服务（Model Context Protocol，参照 Paste 的 MCP 并扩展至截图识字、边缘便签与屏幕时间）。
//!
//! 接上之后 Claude Code、Codex、Cursor、Claude Desktop 等客户端可以：
//! - 检索、读取、整理剪贴板历史与分组（验证码一律不给 AI 看）
//! - 检索并查看 OCR 识字记录与截图库原图
//! - 读写与整理边缘便签和笔记本
//! - 在显式授权后，检索屏幕时间视觉记忆、活动时间线、日报/周期报告与本地 Life 手记
//! - 通过 MCP Resources 与 Prompts 直接挂载近期上下文或发起标准工作流
//!
//! 安全边界：
//! - 只在本机：服务绑 `127.0.0.1`，常时间比较 `Authorization: Bearer …`，拒绝一切非本机 `Origin`
//! - 写操作统一受 `allow_write` 管控；屏幕时间与手记统一受 `allow_screen_memory` + `privacy_mode = 'capture'` 管控
//! - 命令行桥接（`--mcp`）通过数据目录的 `mcp.json` 自动发现端口与令牌，换令牌免改客户端配置

pub mod bridge;
mod server;
mod tools;

use std::collections::VecDeque;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{json, Value};
use tauri::AppHandle;

use crate::state::state;

const KV_TOKEN: &str = "mcp.token";
const DEFAULT_PORT: u16 = 47390;
const MAX_RECENT_CALLS: usize = 12;

struct Running {
    server: server::Server,
    port: u16,
}

static RUNNING: Mutex<Option<Running>> = Mutex::new(None);
static SHUTTING_DOWN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static LAST_ERROR: Mutex<Option<String>> = Mutex::new(None);
static RECENT_CALLS: Mutex<VecDeque<McpRecentCall>> = Mutex::new(VecDeque::new());

pub(crate) fn effective_port(port: u16) -> u16 {
    if port < 1024 {
        DEFAULT_PORT
    } else {
        port
    }
}

pub fn token(app: &AppHandle) -> String {
    let db = &state(app).db;
    if let Ok(Some(t)) = db.kv_get(KV_TOKEN) {
        if t.len() >= 32 {
            return t;
        }
    }
    regenerate_token(app)
}

/// 换一个令牌：之前配好的客户端（填了旧令牌的）要重新配置，命令行桥接不受影响。
pub fn regenerate_token(app: &AppHandle) -> String {
    let t = uuid::Uuid::new_v4().simple().to_string() + &uuid::Uuid::new_v4().simple().to_string();
    let _ = state(app).db.kv_set(KV_TOKEN, &t);
    if let Some(r) = RUNNING.lock().as_ref() {
        r.server.set_token(&t);
        write_discovery(app, r.port, &t);
    }
    t
}

fn write_discovery(app: &AppHandle, port: u16, token: &str) {
    let body = json!({ "port": port, "token": token, "path": "/mcp" });
    if let Err(err) = std::fs::write(state(app).paths.mcp_file(), body.to_string()) {
        tracing::warn!("写 mcp.json 失败：{err}");
    }
}

pub(crate) fn record_call(tool: &str, ok: bool, elapsed_ms: u64, error: Option<String>) {
    let at_ms = chrono::Utc::now().timestamp_millis();
    let error_brief = error.map(|s| s.chars().take(160).collect::<String>());
    let mut ring = RECENT_CALLS.lock();
    ring.push_front(McpRecentCall {
        tool: tool.to_string(),
        ok,
        elapsed_ms,
        at_ms,
        error_brief,
    });
    while ring.len() > MAX_RECENT_CALLS {
        ring.pop_back();
    }
}

/// 按设置开 / 关。启动时和改了 MCP 设置时调用。
pub fn reconfigure(app: &AppHandle) {
    if SHUTTING_DOWN.load(std::sync::atomic::Ordering::Acquire) {
        return;
    }
    let s = state(app).settings.read().mcp.clone();
    let port = effective_port(s.port);
    // 先拿令牌：第一次要生成，生成时会锁 RUNNING，不能在下面锁住之后再拿
    let token = token(app);
    let mut running = RUNNING.lock();
    if SHUTTING_DOWN.load(std::sync::atomic::Ordering::Acquire) {
        return;
    }
    let same = running.as_ref().is_some_and(|r| r.port == port);
    if s.enabled && same {
        return;
    }
    *running = None;
    *LAST_ERROR.lock() = None;
    let _ = std::fs::remove_file(state(app).paths.mcp_file());
    if !s.enabled {
        return;
    }
    match server::Server::start(app.clone(), port, &token) {
        Ok(server) => {
            write_discovery(app, port, &token);
            tracing::info!(port, "MCP 服务已启动");
            *running = Some(Running { server, port });
        }
        Err(err) => {
            tracing::warn!("MCP 服务启动失败：{err}");
            *LAST_ERROR.lock() = Some(crate::i18n::text(&err));
        }
    }
}

/// 应用退出时停止本地 MCP HTTP 服务并清理 `mcp.json` 发现文件。
pub fn shutdown(app: &AppHandle) {
    SHUTTING_DOWN.store(true, std::sync::atomic::Ordering::Release);
    let mut running = RUNNING.lock();
    *running = None;
    let _ = std::fs::remove_file(state(app).paths.mcp_file());
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolInfo {
    pub name: String,
    pub title: String,
    /// `clipboard` | `ocr` | `notes` | `screen_memory`
    pub category: String,
    pub read_only: bool,
    pub requires_screen_memory: bool,
    pub enabled: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpRecentCall {
    pub tool: String,
    pub ok: bool,
    pub elapsed_ms: u64,
    pub at_ms: i64,
    pub error_brief: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpStatus {
    pub running: bool,
    pub port: u16,
    pub url: String,
    pub token: String,
    pub error: Option<String>,
    /// 命令行桥接要用的程序路径（Claude Desktop / Codex 的配置里填它）
    pub command: String,
    pub tool_count: usize,
    pub resource_count: usize,
    pub prompt_count: usize,
    pub tools: Vec<McpToolInfo>,
    pub recent_calls: Vec<McpRecentCall>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSelfTestResult {
    pub ok: bool,
    pub protocol_version: String,
    pub server_name: String,
    pub tool_count: usize,
    pub resource_count: usize,
    pub prompt_count: usize,
    pub latency_ms: u64,
    pub error: Option<String>,
}

pub fn status(app: &AppHandle) -> McpStatus {
    let cfg = state(app).settings.read().mcp.clone();
    let port = effective_port(cfg.port);
    // 先拿令牌再看 RUNNING：令牌缺了会重新生成，生成时要锁 RUNNING。写在结构体字面量里的话，
    // `RUNNING.lock()` 的临时锁要到整句结束才放开，这时再生成令牌就会自己卡死自己
    let token = token(app);
    let running = RUNNING.lock().is_some();
    let catalog = tools::tool_catalog(cfg.allow_write, cfg.allow_screen_memory);
    let recent_calls: Vec<McpRecentCall> = RECENT_CALLS.lock().iter().cloned().collect();
    McpStatus {
        running,
        port,
        url: format!("http://127.0.0.1:{port}/mcp"),
        token,
        error: LAST_ERROR.lock().clone(),
        command: std::env::current_exe()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default(),
        tool_count: catalog.len(),
        resource_count: tools::RESOURCE_COUNT,
        prompt_count: tools::PROMPT_COUNT,
        tools: catalog,
        recent_calls,
    }
}

/// 真实走本地 HTTP 回路执行 MCP `initialize` + `tools/list` 握手自检，验证端口监听、令牌认证与协议响应。
pub async fn self_test(app: &AppHandle) -> McpSelfTestResult {
    let started = Instant::now();
    let cfg = state(app).settings.read().mcp.clone();
    let port = effective_port(cfg.port);
    let url = format!("http://127.0.0.1:{port}/mcp");
    let bearer = token(app);

    let fail = |msg: String| McpSelfTestResult {
        ok: false,
        protocol_version: String::new(),
        server_name: String::new(),
        tool_count: 0,
        resource_count: 0,
        prompt_count: 0,
        latency_ms: started.elapsed().as_millis() as u64,
        error: Some(msg),
    };

    if RUNNING.lock().is_none() {
        return fail("MCP 服务未运行，请先开启「允许 AI 工具连接」".to_string());
    }

    let client = match reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()
    {
        Ok(c) => c,
        Err(err) => return fail(err.to_string()),
    };

    let init_req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": server::LATEST_PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": { "name": "clipflow-self-test", "version": env!("CARGO_PKG_VERSION") }
        }
    });
    let init_resp = match client
        .post(&url)
        .bearer_auth(&bearer)
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .json(&init_req)
        .send()
        .await
    {
        Ok(r) => r,
        Err(err) => return fail(format!("无法连接 {url}：{err}")),
    };
    if !init_resp.status().is_success() {
        let code = init_resp.status();
        let txt = init_resp.text().await.unwrap_or_default();
        return fail(format!("握手被拒绝 ({code})：{txt}"));
    }
    let init_json: Value = match init_resp.json().await {
        Ok(v) => v,
        Err(err) => return fail(format!("握手响应解析失败：{err}")),
    };
    if let Some(err_msg) = init_json.pointer("/error/message").and_then(Value::as_str) {
        return fail(err_msg.to_string());
    }
    let protocol_version = init_json
        .pointer("/result/protocolVersion")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let server_name = init_json
        .pointer("/result/serverInfo/title")
        .or_else(|| init_json.pointer("/result/serverInfo/name"))
        .and_then(Value::as_str)
        .unwrap_or("ClipFlow")
        .to_string();

    // 批量查询 tools/list + resources/list + prompts/list，一次回路测齐全部能力端点
    let batch_req = json!([
        { "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} },
        { "jsonrpc": "2.0", "id": 3, "method": "resources/list", "params": {} },
        { "jsonrpc": "2.0", "id": 4, "method": "prompts/list", "params": {} }
    ]);
    let batch_resp = match client
        .post(&url)
        .bearer_auth(&bearer)
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .json(&batch_req)
        .send()
        .await
    {
        Ok(r) => r,
        Err(err) => return fail(format!("拉取能力清单失败：{err}")),
    };
    if !batch_resp.status().is_success() {
        return fail(format!("拉取能力清单失败 ({})", batch_resp.status()));
    }
    let batch_json: Value = match batch_resp.json().await {
        Ok(v) => v,
        Err(err) => return fail(format!("能力清单解析失败：{err}")),
    };
    let arr = batch_json.as_array();
    let tool_count = arr
        .and_then(|a| a.iter().find(|r| r["id"] == 2))
        .and_then(|r| r.pointer("/result/tools"))
        .and_then(Value::as_array)
        .map(Vec::len)
        .unwrap_or(0);
    let resource_count = arr
        .and_then(|a| a.iter().find(|r| r["id"] == 3))
        .and_then(|r| r.pointer("/result/resources"))
        .and_then(Value::as_array)
        .map(Vec::len)
        .unwrap_or(0);
    let prompt_count = arr
        .and_then(|a| a.iter().find(|r| r["id"] == 4))
        .and_then(|r| r.pointer("/result/prompts"))
        .and_then(Value::as_array)
        .map(Vec::len)
        .unwrap_or(0);

    McpSelfTestResult {
        ok: tool_count > 0,
        protocol_version,
        server_name,
        tool_count,
        resource_count,
        prompt_count,
        latency_ms: started.elapsed().as_millis() as u64,
        error: None,
    }
}
