//! `ClipFlow --mcp`（旧称 `DATO OCR --mcp`）：给只会起子进程的 MCP 客户端（Claude Desktop、Codex 等）用的命令行桥接。
//!
//! 一行一条 JSON-RPC 从标准输入读进来，转给正在运行的 ClipFlow 里的 MCP 服务，回复写到标准输出。
//! 端口和令牌每次都从数据目录的 `mcp.json` 现读（应用重启、换了令牌也不用改客户端配置）。
//! 不启动界面；应用没开或没开启 MCP 时，对带 `id` 的请求返回清晰英文错误。

use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::time::Duration;

use serde_json::{json, Value};

use crate::paths::AppPaths;

struct Target {
    url: String,
    token: String,
}

fn discovery_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(root) = AppPaths::guess_root() {
        out.push(root.join("mcp.json"));
    }
    // 兜底：若用户尚未完成旧目录迁移（非绿色版/非测试目录），顺带检查旧品牌目录
    if std::env::var_os("CHENOCR_TEST_DATA_DIR").is_none() && crate::paths::portable_dir().is_none()
    {
        if let Some(base) = std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .or_else(|| {
                std::env::var_os("HOME")
                    .map(|h| PathBuf::from(h).join("Library/Application Support"))
            })
        {
            for legacy in ["DATO OCR", "DATO COR", "CHENOCR"] {
                let p = base.join(legacy).join("mcp.json");
                if !out.contains(&p) {
                    out.push(p);
                }
            }
        }
    }
    out
}

fn target() -> Result<Target, String> {
    let candidates = discovery_candidates();
    let file = candidates
        .into_iter()
        .find(|p| p.is_file())
        .ok_or_else(|| {
            "ClipFlow (DATO OCR) is not running, or Settings → AI Tools (MCP) → \"Allow AI tools to connect\" is off"
                .to_string()
        })?;
    let raw = std::fs::read_to_string(&file).map_err(|_| {
        "ClipFlow (DATO OCR) is not running, or Settings → AI Tools (MCP) → \"Allow AI tools to connect\" is off"
            .to_string()
    })?;
    let v: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    let port = v["port"].as_u64().ok_or("mcp.json is malformed")?;
    Ok(Target {
        url: format!(
            "http://127.0.0.1:{port}{}",
            v["path"].as_str().unwrap_or("/mcp")
        ),
        token: v["token"].as_str().unwrap_or_default().to_string(),
    })
}

fn error_reply(id: Value, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32000, "message": message } })
}

pub fn run() {
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(60))
        .build()
        .unwrap_or_default();
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let id = serde_json::from_str::<Value>(&line)
            .ok()
            .and_then(|v| v.get("id").cloned());
        let reply: Option<String> = match target() {
            Ok(t) => {
                let sent = tauri::async_runtime::block_on(async {
                    let resp = client
                        .post(&t.url)
                        .bearer_auth(&t.token)
                        .header("content-type", "application/json")
                        .header("accept", "application/json, text/event-stream")
                        .body(line.clone())
                        .send()
                        .await?;
                    let status = resp.status();
                    let body = resp.text().await?;
                    Ok::<_, reqwest::Error>((status, body))
                });
                match sent {
                    Ok((status, body)) if status.is_success() => {
                        Some(body).filter(|b| !b.trim().is_empty())
                    }
                    Ok((status, body)) => id.map(|id| {
                        error_reply(
                            id,
                            &format!("ClipFlow rejected the request ({status}): {body}"),
                        )
                        .to_string()
                    }),
                    Err(err) => id.map(|id| {
                        error_reply(
                            id,
                            &format!("cannot reach ClipFlow ({err}); make sure it is running and AI tools are enabled in Settings → AI Tools (MCP)"),
                        )
                        .to_string()
                    }),
                }
            }
            Err(msg) => id.map(|id| error_reply(id, &msg).to_string()),
        };
        if let Some(reply) = reply {
            // stdio 传输规范：每条 JSON-RPC 消息独占一行，不可夹杂裸 CR/LF
            let one_line = reply.replace(['\r', '\n'], " ");
            if writeln!(stdout, "{one_line}")
                .and_then(|_| stdout.flush())
                .is_err()
            {
                break;
            }
        }
    }
}
