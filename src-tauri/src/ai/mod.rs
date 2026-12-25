//! AI 对话。
//!
//! - 服务商、模型都由用户配置（设置 → AI 对话）：填接口地址和密钥，点"检测模型"拉出
//!   服务商的模型列表，再挑要用的加进来。密钥用 DPAPI 加密存在数据库里，不进 settings.json
//! - 两种接口格式：OpenAI 兼容（市面上绝大多数服务和本地 Ollama）、Anthropic Messages
//! - 回答是流式的，通过 Tauri Channel 一段段推给前端；前端随时可以停（`cancel`）
//! - 上下文可以带图片（截图）：从内存图库或文件读出，长边超过 2000 像素先缩小，编 PNG 发出去
//!
//! 入口：划词翻译面板里展开、识字窗口、截图工具条、独立的 AI 窗口。各入口只是给对话组件
//! 不同的初始上下文（`AiContext`），对话本身是同一套。

pub mod anthropic;
pub mod openai;

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use base64::Engine as _;
use image::RgbaImage;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager};

use crate::error::{AppError, AppResult};
use crate::net::{self, Purpose};
use crate::settings::AiProvider;
use crate::state::state;
use crate::storage::secrets;
use crate::{events, imaging, wm};

pub const WINDOW: &str = "ai";
/// 发给模型的图片长边上限
const MAX_IMAGE_SIDE: u32 = 2000;

fn secret_key(provider_id: &str) -> String {
    format!("ai_key:{provider_id}")
}

pub fn key_of(app: &AppHandle, provider_id: &str) -> Option<String> {
    state(app)
        .db
        .with(|c| secrets::get(c, &secret_key(provider_id)))
        .ok()
        .flatten()
        .filter(|k| !k.trim().is_empty())
}

/// 发请求用的密钥。存过密钥却解不开（钥匙串授权被拒绝、换了电脑或用户）时直接报错：
/// 不带密钥发出去只会得到一个"密钥无效（401）"，让人以为是密钥本身坏了。
fn request_key(app: &AppHandle, provider_id: &str) -> AppResult<Option<String>> {
    if let Some(key) = key_of(app, provider_id) {
        return Ok(Some(key));
    }
    let stored = state(app)
        .db
        .with(|c| secrets::exists(c, &secret_key(provider_id)))
        .unwrap_or(false);
    if stored {
        return Err(AppError::msg(
            "读不到 AI 密钥：钥匙串授权被拒绝，或换了电脑 / 用户。请重试并在系统弹窗里点\"允许\"，或在设置里重新填写密钥",
        ));
    }
    Ok(None)
}

pub fn set_key(app: &AppHandle, provider_id: &str, key: Option<&str>) -> AppResult<()> {
    let key = key.map(str::trim).filter(|k| !k.is_empty());
    state(app)
        .db
        .with(|c| secrets::set(c, &secret_key(provider_id), key))
}

/// 每个服务商的密钥（打码后的），没设置的不在表里。
pub fn masked_keys(app: &AppHandle) -> HashMap<String, String> {
    let providers = state(app).settings.read().ai.providers.clone();
    providers
        .iter()
        .filter_map(|p| key_of(app, &p.id).map(|k| (p.id.clone(), secrets::masked(&k))))
        .collect()
}

// ───────────────────────── 请求 / 事件 ─────────────────────────

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum ChatImage {
    /// 内存图库里的图（截图）
    Store { id: String },
    /// 磁盘上的图（识字记录、截图库）
    File { path: String },
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    /// user | assistant
    pub role: String,
    pub content: String,
    #[serde(default)]
    pub images: Vec<ChatImage>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatRequest {
    /// 前端生成的请求 id，停止时用
    pub id: String,
    /// `服务商id/模型名`；空 = 默认模型
    pub model: Option<String>,
    pub messages: Vec<ChatMessage>,
    /// 思考深度（对话框里的滑杆）；空 = 用设置里的
    #[serde(default)]
    pub thinking: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase", tag = "type")]
pub enum ChatEvent {
    /// 开始回答了（告诉前端实际用的是哪个模型）
    Start {
        model: String,
    },
    Delta {
        text: String,
    },
    /// 模型的思考过程（服务给了才有：Claude 的思考摘要、DeepSeek / 通义等的 reasoning_content）
    Reasoning {
        text: String,
    },
    /// 一句提示，不影响回答（比如"这个模型不支持调思考深度，已按默认回答"）
    Notice {
        message: String,
    },
    Done,
    Error {
        message: String,
    },
}

/// 发给接口适配层的参数。
pub struct Params {
    pub model: String,
    pub system: String,
    pub temperature: f64,
    pub max_tokens: u32,
    /// 思考深度 low | medium | high | max；None = 不指定，用模型自己的默认
    pub effort: Option<&'static str>,
    /// 是否请求结构化 JSON 对象输出（OpenAI 兼容接口附带 `response_format: json_object`，不支持时自动回退）
    pub json_object: bool,
}

/// 流里解析出来的一段。
pub enum Piece<'a> {
    Text(&'a str),
    Reasoning(&'a str),
    Notice(&'a str),
}

/// 去掉 OpenRouter 这类聚合服务加的 `厂商/` 前缀，转小写，方便按名字认模型。
fn bare_model(model: &str) -> String {
    model
        .rsplit('/')
        .next()
        .unwrap_or(model)
        .to_ascii_lowercase()
}

/// 不接受自定义采样温度的模型：OpenAI 推理模型、新一代 Claude。发了温度会直接 400。
pub(crate) fn fixed_sampling(model: &str) -> bool {
    let m = bare_model(model);
    [
        "opus-4-7", "opus-4-8", "opus-5", "sonnet-5", "haiku-5", "fable", "mythos",
    ]
    .iter()
    .any(|k| m.contains(k))
        || ["o1", "o3", "o4", "gpt-5"].iter().any(|k| m.starts_with(k))
}

/// 老一代 Claude（4.5 及更早）：思考要用 `budget_tokens`，不认自适应思考和 effort。
pub(crate) fn legacy_claude(model: &str) -> bool {
    let m = bare_model(model);
    m.contains("claude-3")
        || ["-4-5", "-4-1", "-4-0", "opus-4-2025", "sonnet-4-2025"]
            .iter()
            .any(|k| m.contains(k))
}

/// 单次受门禁保护的 HTTP 尝试错误分类：严格区分本地请求构造失败、门禁拦截与真实远端失败（B1-B / B5-A）。
#[derive(Debug)]
pub enum AttemptDispatchError {
    /// URL 解析、非 http/https 协议、请求头或请求体序列化等本地构造失败（零 HTTP 请求，绝不扣预算/熔断）
    LocalPrep(AppError),
    /// 实时门禁拦截（撤权 / 离线 / 目标变更 / 预算耗尽）
    Blocked(AppError),
    /// 真实已发起 HTTP 请求后的网络或服务端错误（含 3xx 重定向拒绝、4xx/5xx、超时）
    Remote(AppError),
}

impl AttemptDispatchError {
    pub fn into_app_error(self) -> AppError {
        match self {
            Self::LocalPrep(e) | Self::Blocked(e) | Self::Remote(e) => e,
        }
    }
}

/// 依次试几份请求体：服务不认某个参数（400 / 422）就退到下一份，越往后越保守。
/// 每轮严格按「先构造并校验完整 `reqwest::Request`（URL/协议/请求头/JSON 体）→ 再执行 `before_attempt(i)` 门禁与计费 → 最后 `client.execute(request)`」顺序执行，
/// 彻底消除本地构造失败消耗预算或被误记为远程失败的缺陷（B1-B / B5-A）。
pub(crate) async fn send_first_ok_gated(
    bodies: &[serde_json::Value],
    mut before_attempt: impl FnMut(usize) -> AppResult<()>,
    send: impl Fn(&serde_json::Value) -> reqwest::RequestBuilder,
) -> Result<(reqwest::Response, usize), AttemptDispatchError> {
    let mut i = 0;
    loop {
        let (client, req_res) = send(&bodies[i]).build_split();
        let request = req_res.map_err(|e| {
            AttemptDispatchError::LocalPrep(AppError::msg(format!(
                "构造 AI 请求失败（请检查接口地址或请求头）：{e}"
            )))
        })?;
        if !matches!(request.url().scheme(), "http" | "https") {
            return Err(AttemptDispatchError::LocalPrep(AppError::msg(format!(
                "无效的 AI 接口协议「{}」，仅支持 http/https",
                request.url().scheme()
            ))));
        }
        before_attempt(i).map_err(AttemptDispatchError::Blocked)?;
        let resp = client
            .execute(request)
            .await
            .map_err(|e| AttemptDispatchError::Remote(AppError::from(e)))?;
        if resp.status().is_success() {
            return Ok((resp, i));
        }
        let code = resp.status().as_u16();
        let err = api_error(resp).await;
        if !matches!(code, 400 | 422) || i + 1 >= bodies.len() {
            return Err(AttemptDispatchError::Remote(err));
        }
        tracing::info!("AI 请求参数被拒，换一组更保守的参数重试：{err}");
        i += 1;
    }
}

/// 请求体去重（相邻两份一样就只留一份），免得白重试。
pub(crate) fn dedup_bodies(mut bodies: Vec<serde_json::Value>) -> Vec<serde_json::Value> {
    bodies.dedup();
    bodies
}

pub(crate) const NOTICE_NO_THINKING: &str = "这个模型不支持调节思考深度，已按默认方式回答";

/// 编码好的一条消息：图片已转成 base64 PNG。
pub struct Prepared {
    pub role: String,
    pub text: String,
    pub images: Vec<String>,
}

/// 把服务的错误回复整理成一句人话。
pub(crate) async fn api_error(resp: reqwest::Response) -> AppError {
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    let detail = serde_json::from_str::<serde_json::Value>(&text)
        .ok()
        .and_then(|v| {
            v["error"]["message"]
                .as_str()
                .or_else(|| v["error"].as_str())
                .or_else(|| v["message"].as_str())
                .map(String::from)
        })
        .unwrap_or_else(|| text.chars().take(200).collect());
    let hint = match status.as_u16() {
        401 | 403 => "密钥无效或没有权限",
        404 => "接口地址或模型名不对",
        429 => "请求太频繁或额度用完了",
        _ => "服务返回错误",
    };
    AppError::Network(format!("{hint}（{status}）：{detail}"))
}

/// Server-Sent Events 的 `data:` 行。按字节攒，凑够一整行再解码（多字节字符可能被拆在两块里）。
#[derive(Default)]
pub(crate) struct Sse {
    buf: Vec<u8>,
}

impl Sse {
    pub fn feed(&mut self, chunk: &[u8]) -> Vec<String> {
        self.buf.extend_from_slice(chunk);
        let mut out = Vec::new();
        while let Some(pos) = self.buf.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = self.buf.drain(..=pos).collect();
            let line = String::from_utf8_lossy(&line);
            if let Some(data) = line.trim_end().strip_prefix("data:") {
                out.push(data.trim_start().to_string());
            }
        }
        out
    }
}

// ───────────────────────── 模型 ─────────────────────────

fn provider(app: &AppHandle, id: &str) -> AppResult<AiProvider> {
    state(app)
        .settings
        .read()
        .ai
        .providers
        .iter()
        .find(|p| p.id == id)
        .cloned()
        .ok_or_else(|| AppError::msg("找不到这个服务商"))
}

/// 向服务商要模型列表（"检测模型"按钮）。
pub async fn list_models(app: &AppHandle, provider_id: &str) -> AppResult<Vec<String>> {
    let p = provider(app, provider_id)?;
    if p.base_url.is_empty() {
        return Err(AppError::msg("先填写接口地址"));
    }
    let key = request_key(app, &p.id)?;
    let client = net::client(app, Purpose::Ai);
    match p.kind.as_str() {
        "anthropic" => anthropic::list_models(&client, &p.base_url, key.as_deref()).await,
        _ => openai::list_models(&client, &p.base_url, key.as_deref()).await,
    }
}

/// 按 `服务商id/模型名` 找模型；找不到就用默认模型，再找不到用第一个可用的。
fn resolve(app: &AppHandle, wanted: Option<&str>) -> AppResult<(AiProvider, String)> {
    let ai = state(app).settings.read().ai.clone();
    let pick = |spec: &str| {
        let (pid, model) = spec.split_once('/')?;
        ai.providers
            .iter()
            .find(|p| p.enabled && p.id == pid && p.models.iter().any(|m| m == model))
            .map(|p| (p.clone(), model.to_string()))
    };
    wanted
        .filter(|s| !s.is_empty())
        .and_then(pick)
        .or_else(|| pick(&ai.default_model))
        .or_else(|| {
            ai.providers
                .iter()
                .find(|p| p.enabled && !p.models.is_empty())
                .and_then(|p| p.models.first().map(|m| (p.clone(), m.clone())))
        })
        .ok_or_else(|| {
            AppError::msg("还没有可用的 AI 模型：请先在 设置 → AI 对话 里添加服务商和模型")
        })
}

// ───────────────────────── 对话 ─────────────────────────

static RUNNING: Mutex<Option<HashMap<String, tauri::async_runtime::JoinHandle<()>>>> =
    Mutex::new(None);

fn load_image(app: &AppHandle, image: &ChatImage) -> AppResult<Arc<RgbaImage>> {
    match image {
        ChatImage::Store { id } => state(app)
            .images
            .get(id)
            .ok_or_else(|| AppError::msg("图片已经释放，请重新截图")),
        ChatImage::File { path } => {
            let path = std::path::Path::new(path);
            let path = if path.is_absolute() {
                path.to_path_buf()
            } else {
                state(app).paths.abs(&path.to_string_lossy())
            };
            Ok(Arc::new(image::open(path)?.into_rgba8()))
        }
    }
}

fn encode_image(img: &RgbaImage) -> AppResult<String> {
    let (w, h) = img.dimensions();
    let long = w.max(h);
    let png = if long > MAX_IMAGE_SIDE {
        let s = f64::from(MAX_IMAGE_SIDE) / f64::from(long);
        let small = image::imageops::resize(
            img,
            ((f64::from(w) * s).round() as u32).max(1),
            ((f64::from(h) * s).round() as u32).max(1),
            image::imageops::FilterType::Triangle,
        );
        imaging::encode_png(&small)?
    } else {
        imaging::encode_png(img)?
    };
    Ok(base64::engine::general_purpose::STANDARD.encode(png))
}

fn prepare(app: &AppHandle, messages: &[ChatMessage]) -> AppResult<Vec<Prepared>> {
    messages
        .iter()
        .filter(|m| matches!(m.role.as_str(), "user" | "assistant"))
        .map(|m| {
            let images = m
                .images
                .iter()
                .map(|i| load_image(app, i).and_then(|img| encode_image(&img)))
                .collect::<AppResult<Vec<_>>>()?;
            Ok(Prepared {
                role: m.role.clone(),
                text: m.content.clone(),
                images,
            })
        })
        .collect()
}

/// 开始一次对话请求。回答通过 `channel` 推回去，函数本身立即返回。
pub async fn chat(app: AppHandle, req: ChatRequest, channel: Channel<ChatEvent>) -> AppResult<()> {
    if state(&app).settings.read().general.offline_mode {
        return Err(AppError::msg("已开启离线模式，AI 对话不可用"));
    }
    let (provider, model) = resolve(&app, req.model.as_deref())?;
    let ai = state(&app).settings.read().ai.clone();
    let messages = req.messages.clone();
    let prep_app = app.clone();
    let prepared = tauri::async_runtime::spawn_blocking(move || prepare(&prep_app, &messages))
        .await
        .map_err(|e| AppError::msg(e.to_string()))??;
    let key = request_key(&app, &provider.id)?;
    let client = net::client(&app, Purpose::Ai);
    let thinking = req
        .thinking
        .as_deref()
        .filter(|t| !t.is_empty())
        .unwrap_or(&ai.thinking);
    let params = Params {
        model: model.clone(),
        system: ai.system_prompt.clone(),
        temperature: ai.temperature,
        max_tokens: ai.max_tokens,
        effort: crate::settings::THINKING_LEVELS
            .iter()
            .copied()
            .find(|l| *l == thinking && *l != "auto"),
        json_object: false,
    };
    let id = req.id.clone();
    let _ = channel.send(ChatEvent::Start {
        model: format!("{} · {model}", provider.name),
    });
    // 先拿住 RUNNING 再起任务：请求马上就失败（比如地址填错）的话，任务会在登记之前就跑完、
    // 先删后加，留下一条再也清不掉的记录。拿着锁起任务，任务结尾的删除会等到登记完再做
    let mut running = RUNNING.lock();
    let handle = tauri::async_runtime::spawn(async move {
        let delta = |piece: Piece| {
            let _ = channel.send(match piece {
                Piece::Text(text) => ChatEvent::Delta {
                    text: text.to_string(),
                },
                Piece::Reasoning(text) => ChatEvent::Reasoning {
                    text: text.to_string(),
                },
                Piece::Notice(message) => ChatEvent::Notice {
                    message: crate::i18n::text(message),
                },
            });
        };
        let result = match provider.kind.as_str() {
            "anthropic" => {
                anthropic::stream(
                    &client,
                    &provider.base_url,
                    key.as_deref(),
                    &params,
                    &prepared,
                    delta,
                )
                .await
            }
            _ => {
                openai::stream(
                    &client,
                    &provider.base_url,
                    key.as_deref(),
                    &params,
                    &prepared,
                    delta,
                )
                .await
            }
        };
        let _ = channel.send(match result {
            Ok(_) => ChatEvent::Done,
            Err(err) => {
                // 日志只记模型和错误，不记对话内容
                tracing::warn!(model = %params.model, "AI 对话失败：{err}");
                ChatEvent::Error {
                    message: crate::i18n::text(&err),
                }
            }
        });
        if let Some(map) = RUNNING.lock().as_mut() {
            map.remove(&id);
        }
    });
    running
        .get_or_insert_with(HashMap::new)
        .insert(req.id, handle);
    Ok(())
}

/// 不显示在界面上的一问一答（剪贴板的智能推荐用）：用指定的模型（没指定或用不了就用默认模型）、不带图片，
/// 等整段回答回来再返回。
/// 温度压到 0、不开思考，要的是稳定、快。
pub async fn complete(
    app: &AppHandle,
    model: Option<&str>,
    system: &str,
    user: &str,
    max_tokens: u32,
) -> AppResult<String> {
    complete_inner(app, model, system, user, Vec::new(), max_tokens).await
}

/// 同 `complete`，带一张图（表格、公式识别用）。模型得能看图，不能的话服务商会报错。
pub async fn complete_with_image(
    app: &AppHandle,
    system: &str,
    user: &str,
    image: &RgbaImage,
    max_tokens: u32,
) -> AppResult<String> {
    let encoded = encode_image(image)?;
    // 设置里单独选了看图识别用的模型就用它（没选或者已经删掉了，退回默认模型）
    let model = state(app).settings.read().ai.vision_model.clone();
    complete_inner(app, Some(&model), system, user, vec![encoded], max_tokens).await
}

async fn complete_inner(
    app: &AppHandle,
    model: Option<&str>,
    system: &str,
    user: &str,
    images: Vec<String>,
    max_tokens: u32,
) -> AppResult<String> {
    if state(app).settings.read().general.offline_mode {
        return Err(AppError::msg("已开启离线模式，AI 对话不可用"));
    }
    let (provider, model) = resolve(app, model)?;
    let key = request_key(app, &provider.id)?;
    let client = net::client(app, Purpose::Ai);
    let params = Params {
        model,
        system: system.to_string(),
        temperature: 0.0,
        max_tokens,
        effort: None,
        json_object: false,
    };
    let messages = [Prepared {
        role: "user".into(),
        text: user.to_string(),
        images,
    }];
    let mut out = String::new();
    let started = std::time::Instant::now();
    // 第一个字什么时候来的：慢的话分得清是等模型开口（中转、大模型），还是字多写得久
    let mut first: Option<u64> = None;
    let collect = |piece: Piece| {
        if let Piece::Text(t) = piece {
            first.get_or_insert_with(|| started.elapsed().as_millis() as u64);
            out.push_str(t);
        }
    };
    match provider.kind.as_str() {
        "anthropic" => {
            let _ = anthropic::stream(
                &client,
                &provider.base_url,
                key.as_deref(),
                &params,
                &messages,
                collect,
            )
            .await?;
        }
        _ => {
            let _ = openai::stream(
                &client,
                &provider.base_url,
                key.as_deref(),
                &params,
                &messages,
                collect,
            )
            .await?;
        }
    }
    tracing::info!(
        model = %params.model,
        first_text_ms = first,
        total_ms = started.elapsed().as_millis() as u64,
        chars = out.chars().count(),
        "AI 单次回答"
    );
    Ok(out)
}

/// 屏幕记忆动态归纳 / AI 助手复用的通用流式补全结果。
#[derive(Clone, Debug)]
pub struct CustomCompletion {
    pub text: String,
    pub reasoning: String,
    pub finish_reason: Option<String>,
    pub provider_name: String,
    pub model: String,
    pub elapsed_ms: u64,
}

/// 供结构化 JSON、健康探针与动态归纳使用的扩展流式参数。
#[derive(Clone, Debug)]
pub struct CustomStreamOptions {
    pub temperature: f64,
    pub max_tokens: u32,
    pub json_object: bool,
    pub effort: Option<&'static str>,
    pub timeout: Option<std::time::Duration>,
}

/// 按服务商 ID 读取配置（供健康探针与自定义 OCR 复用）。
pub fn provider_by_id(app: &AppHandle, id: &str) -> AppResult<AiProvider> {
    provider(app, id)
}

/// 读取指定服务商的请求密钥（供健康探针与自定义 OCR 复用）。
pub fn provider_request_key(app: &AppHandle, provider_id: &str) -> AppResult<Option<String>> {
    request_key(app, provider_id)
}

/// 解析某个用途指定的模型（`服务商id/模型名`），返回 `(provider_id, provider_name, model)`；无可用模型返回 `None`。
pub fn resolve_model_info(
    app: &AppHandle,
    wanted: Option<&str>,
) -> Option<(String, String, String)> {
    resolve(app, wanted)
        .ok()
        .map(|(p, m)| (p.id, p.name, m))
}

/// 严格校验显式 `服务商id/模型名` 是否指向已启用、配置完整且包含该模型的服务商，绝不静默回退默认模型（P1-11）。
pub(crate) fn resolve_exact_in_providers(
    providers: &[AiProvider],
    spec: &str,
) -> Option<(String, String, String)> {
    let trimmed = spec.trim();
    let (pid, model) = trimmed.split_once('/')?;
    let model = model.trim();
    if pid.is_empty() || model.is_empty() {
        return None;
    }
    providers
        .iter()
        .find(|p| {
            p.enabled
                && !p.base_url.trim().is_empty()
                && p.id == pid
                && p.models.iter().any(|m| m == model)
        })
        .map(|p| (p.id.clone(), p.name.clone(), model.to_string()))
}

/// 仅按显式 `服务商id/模型名` 解析（不回退到默认模型），严格校验服务商启用、接口地址非空且该模型仍在服务商模型列表中（B2 / P1-11 / P2-05）。
pub fn resolve_explicit_model(
    app: &AppHandle,
    spec: &str,
) -> AppResult<(AiProvider, String)> {
    let ai = state(app).settings.read().ai.clone();
    resolve_explicit_in_providers(&ai.providers, spec)
}

pub(crate) fn resolve_explicit_in_providers(
    providers: &[AiProvider],
    spec: &str,
) -> AppResult<(AiProvider, String)> {
    let trimmed = spec.trim();
    let Some((pid, model)) = trimmed.split_once('/') else {
        return Err(AppError::msg("模型格式应为「服务商/模型名」"));
    };
    let pid = pid.trim();
    let model = model.trim();
    if pid.is_empty() || model.is_empty() {
        return Err(AppError::msg("未指定有效的服务商或模型名称"));
    }
    let p = providers
        .iter()
        .find(|p| p.id == pid)
        .cloned()
        .ok_or_else(|| AppError::msg(format!("找不到指定的模型服务商「{pid}」，请重新选择模型")))?;
    if !p.enabled {
        return Err(AppError::msg(format!("服务商「{}」当前未启用，请重新选择模型", p.name)));
    }
    if p.base_url.trim().is_empty() {
        return Err(AppError::msg(format!("服务商「{}」未填写接口地址", p.name)));
    }
    if !p.models.iter().any(|m| m == model) {
        return Err(AppError::msg(format!(
            "模型「{model}」已从服务商「{}」移除或不存在，请重新选择模型",
            p.name
        )));
    }
    Ok((p, model.to_string()))
}

/// 将磁盘上的截图文件按指定最大边缩放并编码为 base64 PNG（兼容 OpenAI / Anthropic 视觉接口）。
pub fn encode_image_file_sized(path: &std::path::Path, max_side: u32) -> AppResult<String> {
    let img = image::open(path)?.to_rgba8();
    let (w, h) = img.dimensions();
    let long = w.max(h);
    let limit = max_side.clamp(320, MAX_IMAGE_SIDE);
    let png = if long > limit {
        let s = f64::from(limit) / f64::from(long);
        let small = image::imageops::resize(
            &img,
            ((f64::from(w) * s).round() as u32).max(1),
            ((f64::from(h) * s).round() as u32).max(1),
            image::imageops::FilterType::Triangle,
        );
        imaging::encode_png(&small)?
    } else {
        imaging::encode_png(&img)?
    };
    Ok(base64::engine::general_purpose::STANDARD.encode(png))
}

/// 已在本地完成严格解析、密钥读取与 HTTP 客户端构造的显式流式调用目标（B1 / B5）。
/// 后续真正发起 HTTP 请求时不再访问数据库或读取密钥，确保最终门禁紧贴每次真实 HTTP 尝试。
pub struct PreparedExplicitStream {
    pub provider: AiProvider,
    pub model_name: String,
    pub key: Option<String>,
    pub client: reqwest::Client,
}

/// 本地准备阶段：检查离线态、严格解析显式 `服务商/模型`、读取 DPAPI 密钥并构造禁止自动重定向的 HTTP 客户端（B1-B / B5-A）。
/// 任何失败均为本地准备错误，绝未发出任何 HTTP 请求。
pub fn prepare_explicit_stream(app: &AppHandle, spec: &str) -> AppResult<PreparedExplicitStream> {
    if state(app).settings.read().general.offline_mode {
        return Err(AppError::msg("已开启离线模式，AI 对话不可用"));
    }
    let (provider, model_name) = resolve_explicit_model(app, spec)?;
    let key = request_key(app, &provider.id)?;
    let client = net::try_client_no_redirect(app, Purpose::Ai)?;
    Ok(PreparedExplicitStream {
        provider,
        model_name,
        key,
        client,
    })
}

/// 基于已准备好的 `PreparedExplicitStream` 执行带每次 HTTP 尝试前门禁的流式补全（结构化区分本地构造/门禁/远端错误，B1-B / B5-A）。
/// 整个函数内部零 DB 锁、零密钥查询；每次尝试均先构造并校验请求，再执行 `before_attempt`，再 `execute`。
pub async fn execute_prepared_stream_gated_typed(
    prepared: &PreparedExplicitStream,
    system: &str,
    messages: &[Prepared],
    opts: CustomStreamOptions,
    before_attempt: impl FnMut(usize) -> AppResult<()>,
    mut on_piece: impl FnMut(Piece<'_>),
) -> Result<CustomCompletion, AttemptDispatchError> {
    let params = Params {
        model: prepared.model_name.clone(),
        system: system.to_string(),
        temperature: opts.temperature,
        max_tokens: opts.max_tokens,
        effort: opts.effort,
        json_object: opts.json_object,
    };
    let mut text = String::new();
    let mut reasoning = String::new();
    let started = std::time::Instant::now();
    let collect = |piece: Piece<'_>| {
        match piece {
            Piece::Text(t) => text.push_str(t),
            Piece::Reasoning(r) => reasoning.push_str(r),
            Piece::Notice(_) => {}
        }
        on_piece(piece);
    };
    let fut = async {
        match prepared.provider.kind.as_str() {
            "anthropic" => {
                anthropic::stream_gated_typed(
                    &prepared.client,
                    &prepared.provider.base_url,
                    prepared.key.as_deref(),
                    &params,
                    messages,
                    before_attempt,
                    collect,
                )
                .await
            }
            _ => {
                openai::stream_gated_typed(
                    &prepared.client,
                    &prepared.provider.base_url,
                    prepared.key.as_deref(),
                    &params,
                    messages,
                    before_attempt,
                    collect,
                )
                .await
            }
        }
    };
    let finish_reason = if let Some(limit) = opts.timeout {
        tokio::time::timeout(limit, fut)
            .await
            .map_err(|_| {
                AttemptDispatchError::Remote(AppError::Network(format!(
                    "AI 请求超时（{} 秒），请检查网络或切换响应更快的模型",
                    limit.as_secs()
                )))
            })??
    } else {
        fut.await?
    };
    Ok(CustomCompletion {
        text,
        reasoning,
        finish_reason,
        provider_name: prepared.provider.name.clone(),
        model: prepared.model_name.clone(),
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

/// 基于已准备好的 `PreparedExplicitStream` 执行带每次 HTTP 尝试前门禁的流式补全（便捷 `AppResult` 包装）。
pub async fn execute_prepared_stream_gated(
    prepared: &PreparedExplicitStream,
    system: &str,
    messages: &[Prepared],
    opts: CustomStreamOptions,
    before_attempt: impl FnMut(usize) -> AppResult<()>,
    on_piece: impl FnMut(Piece<'_>),
) -> AppResult<CustomCompletion> {
    execute_prepared_stream_gated_typed(prepared, system, messages, opts, before_attempt, on_piece)
        .await
        .map_err(AttemptDispatchError::into_app_error)
}

/// 精确指定 `服务商id/模型名` 并附带每次 HTTP 尝试前门禁执行流式补全（B1 / B2 / B5）。
pub async fn stream_explicit_opts_gated(
    app: &AppHandle,
    spec: &str,
    system: &str,
    messages: &[Prepared],
    opts: CustomStreamOptions,
    before_attempt: impl FnMut(usize) -> AppResult<()>,
    on_piece: impl FnMut(Piece<'_>),
) -> AppResult<CustomCompletion> {
    let prepared = prepare_explicit_stream(app, spec)?;
    execute_prepared_stream_gated(&prepared, system, messages, opts, before_attempt, on_piece).await
}

/// 精确指定 `服务商id/模型名` 执行流式补全：绝不静默回退到默认模型或其他服务商，并在每次 HTTP 重试前复核离线态（B1 / B2 / P1-11 / P2-05）。
pub async fn stream_explicit_opts(
    app: &AppHandle,
    spec: &str,
    system: &str,
    messages: &[Prepared],
    opts: CustomStreamOptions,
    on_piece: impl FnMut(Piece<'_>),
) -> AppResult<CustomCompletion> {
    let app_gate = app.clone();
    stream_explicit_opts_gated(
        app,
        spec,
        system,
        messages,
        opts,
        move |_| {
            if state(&app_gate).settings.read().general.offline_mode {
                return Err(AppError::msg("已开启离线模式，AI 对话不可用"));
            }
            Ok(())
        },
        on_piece,
    )
    .await
}

/// 停止一次进行中的回答。
pub fn cancel(id: &str) {
    if let Some(handle) = RUNNING.lock().as_mut().and_then(|m| m.remove(id)) {
        handle.abort();
    }
}

// ───────────────────────── 独立窗口 ─────────────────────────

/// 打开对话时带进去的东西：一段文字（选中的字 / 识字结果）、几张图（截图）。
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AiContext {
    pub text: Option<String>,
    pub images: Vec<ChatImage>,
    /// selection | ocr | capture | free
    pub source: String,
    /// 已有的对话（从划词面板挪到独立窗口时带过去接着聊）。前端的格式，这里原样转交
    pub history: Vec<serde_json::Value>,
    /// 每次打开加一，前端据此开新对话
    pub seq: u64,
}

static CONTEXT: Mutex<Option<AiContext>> = Mutex::new(None);
static KEPT_IMAGES: Mutex<Vec<String>> = Mutex::new(Vec::new());
static SEQ: AtomicU64 = AtomicU64::new(0);

pub fn current_context() -> Option<AiContext> {
    CONTEXT.lock().clone()
}

/// 统计 AI 对话内存图库中当前缓存的临时原图字节数（非阻塞只读）。
pub(crate) fn stored_images_memory_bytes(app: &AppHandle) -> u64 {
    let Some(kept) = KEPT_IMAGES.try_lock() else {
        return 0;
    };
    if kept.is_empty() {
        return 0;
    }
    let ids = kept.clone();
    drop(kept);
    let st = state(app);
    ids.iter()
        .filter_map(|id| st.images.get(id))
        .map(|img| img.as_raw().len() as u64)
        .sum()
}

/// 清理 AI 对话缓存的临时原图（窗口销毁或主动内存回收时调用，避免数张 4K RgbaImage 常驻内存）。
pub(crate) fn clear_stored_images(app: &AppHandle) {
    let ids: Vec<String> = {
        let mut kept = KEPT_IMAGES.lock();
        std::mem::take(&mut *kept)
    };
    if !ids.is_empty() {
        let st = state(app);
        for id in ids {
            st.images.remove(&id);
        }
    }
}

/// 截图带进 AI：图放进内存图库，只留最近几张。
pub fn store_image(app: &AppHandle, image: Arc<RgbaImage>) -> ChatImage {
    let id = format!("ai-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
    let st = state(app);
    st.images.put(id.clone(), image);
    let mut kept = KEPT_IMAGES.lock();
    kept.push(id.clone());
    while kept.len() > 6 {
        let old = kept.remove(0);
        st.images.remove(&old);
    }
    ChatImage::Store { id }
}

/// 打开（或换上新上下文）独立的 AI 对话窗口。
pub fn open_window(app: &AppHandle, mut context: AiContext) {
    context.seq = SEQ.fetch_add(1, Ordering::SeqCst) + 1;
    *CONTEXT.lock() = Some(context.clone());
    let panel = state(app).settings.read().ai.panel.clone();
    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        let window = match ui.get_webview_window(WINDOW) {
            Some(w) => w,
            None => match crate::webview_env::check(crate::webview_env::build_with_retry(|| {
                wm::framed_builder(&ui, WINDOW)
                    .title(crate::i18n::localize("AI 对话 - DATO OCR"))
                    .resizable(true)
                    .transparent(true)
                    .shadow(true)
                    .min_inner_size(380.0, 420.0)
                    .inner_size(f64::from(panel.width), f64::from(panel.height))
                    // 图片拖进输入框由页面自己接（拿得到图片内容）；系统那套拖放只给文件路径，页面读不了
                    .disable_drag_drop_handler()
                    .build()
            })) {
                Ok(w) => {
                    wm::apply_window_effects(&ui, &w);
                    if let Some(monitor) = wm::monitor_under_cursor() {
                        let _ = wm::place_on_monitor(
                            &w,
                            &monitor,
                            f64::from(panel.width),
                            f64::from(panel.height),
                            wm::Anchor::Center,
                        );
                    }
                    w
                }
                Err(err) => {
                    tracing::error!("创建 AI 窗口失败：{err}");
                    return;
                }
            },
        };
        let _ = ui.emit_to(WINDOW, events::AI_CONTEXT, &context);
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stage4_r2_b2_explicit_model_rejects_removed_or_disabled_without_fallback() {
        let mut providers = vec![
            AiProvider {
                id: "prov_anthropic".into(),
                name: "Anthropic A".into(),
                kind: "anthropic".into(),
                base_url: "https://api.anthropic.com".into(),
                models: vec!["claude-vision".into()],
                enabled: true,
            },
            AiProvider {
                id: "prov_default".into(),
                name: "OpenAI Default B".into(),
                kind: "openai".into(),
                base_url: "https://api.openai.com/v1".into(),
                models: vec!["gpt-4o-mini".into()],
                enabled: true,
            },
        ];

        // 1. 存在且启用时精准命中 A
        let (p, m) = resolve_explicit_in_providers(&providers, "prov_anthropic/claude-vision")
            .expect("explicit anthropic model resolves");
        assert_eq!(p.id, "prov_anthropic");
        assert_eq!(m, "claude-vision");

        // 2. 从 A 删除该模型后必须明确报错，绝不静默回退到 B（default_model）
        providers[0].models.clear();
        let err = resolve_explicit_in_providers(&providers, "prov_anthropic/claude-vision")
            .expect_err("removed model must return explicit error without fallback");
        assert!(err.to_string().contains("claude-vision"));
        assert!(resolve_exact_in_providers(&providers, "prov_anthropic/claude-vision").is_none());

        // 3. 禁用 A 后同样拒绝回退到 B
        providers[0].models.push("claude-vision".into());
        providers[0].enabled = false;
        assert!(resolve_explicit_in_providers(&providers, "prov_anthropic/claude-vision").is_err());
        assert!(resolve_exact_in_providers(&providers, "prov_anthropic/claude-vision").is_none());
    }
}
