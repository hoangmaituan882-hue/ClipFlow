//! 屏幕时间 AI 可用性与多模态能力真探针 + 云端 OCR 运行时熔断冷却器。
//!
//! 原则：
//! - 拒绝「配置了就亮绿灯」的假状态，每个用途槽位均通过限时轻量端到端实测返回延迟、能力验证与精确诊断；
//! - 动态归纳（视觉）槽位真实发送 216×52 (<700B) 测试图，第一时间识别用户误选纯文本模型的问题；
//! - 云端 OCR 连续失败或遇 429 限流时自动触发指数退避冷却，保护互联网接口与抓帧流畅度。

use std::sync::OnceLock;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::ai::{self, CustomStreamOptions, Prepared};
use crate::ocr::{self, siliconflow};
use crate::screen_record::dynamics;
use crate::screen_record::ocr_pipeline::{self, OcrQueueStats};
use crate::state::state;
use crate::storage::now_ms;
use crate::storage::screen_record::{self as repo, OcrDayQualityStats};

const CHAT_PROBE_TIMEOUT: Duration = Duration::from_secs(15);
const VISION_PROBE_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeSlotStatus {
    pub slot: String,
    /// `idle` | `ready` | `degraded` | `error` | `unconfigured` | `offline`
    pub state: String,
    pub model: Option<String>,
    pub provider: Option<String>,
    pub latency_ms: Option<u64>,
    pub supports_vision: Option<bool>,
    pub preview: Option<String>,
    pub message: String,
    pub checked_at_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrChainNodeStatus {
    pub engine: String,
    pub label: String,
    pub available: bool,
    /// `ready` | `degraded` | `error` | `unconfigured` | `offline` | `cooling`
    pub state: String,
    pub latency_ms: Option<u64>,
    pub detail: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CircuitBreakerSnapshot {
    pub tripped: bool,
    pub consecutive_failures: u32,
    pub cooldown_remaining_secs: u64,
    pub last_error: Option<String>,
    pub last_engine: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SrAiHealthReport {
    pub offline: bool,
    pub chat: ProbeSlotStatus,
    pub moments: ProbeSlotStatus,
    pub ocr: ProbeSlotStatus,
    pub ocr_chain: Vec<OcrChainNodeStatus>,
    pub ocr_queue: OcrQueueStats,
    pub circuit_breaker: CircuitBreakerSnapshot,
    #[serde(default)]
    pub today_quality: OcrDayQualityStats,
    pub checked_at_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderProbeResult {
    pub provider_id: String,
    pub ok: bool,
    pub latency_ms: u64,
    pub model_tested: Option<String>,
    pub message: String,
}

#[derive(Default)]
struct BreakerState {
    consecutive_failures: u32,
    cooldown_until: Option<Instant>,
    last_error: Option<String>,
    last_engine: Option<String>,
}

impl BreakerState {
    fn snapshot(&self, now: Instant) -> CircuitBreakerSnapshot {
        let remaining = self
            .cooldown_until
            .and_then(|until| until.checked_duration_since(now))
            .map(|d| d.as_secs().max(1))
            .unwrap_or(0);
        CircuitBreakerSnapshot {
            tripped: remaining > 0,
            consecutive_failures: self.consecutive_failures,
            cooldown_remaining_secs: remaining,
            last_error: self.last_error.clone(),
            last_engine: self.last_engine.clone(),
        }
    }

    fn record_success(&mut self, engine: &str) {
        self.consecutive_failures = 0;
        self.cooldown_until = None;
        self.last_error = None;
        self.last_engine = Some(engine.to_string());
    }

    fn record_failure(&mut self, engine: &str, err: &str, rate_limited: bool, now: Instant) {
        self.consecutive_failures = self.consecutive_failures.saturating_add(1);
        self.last_engine = Some(engine.to_string());
        self.last_error = Some(err.chars().take(160).collect());
        if rate_limited {
            // 429 限流立即指数退避冷却：60s → 180s → 300s
            let secs = match self.consecutive_failures {
                1 => 60,
                2 => 180,
                _ => 300,
            };
            self.cooldown_until = Some(now + Duration::from_secs(secs));
        } else if self.consecutive_failures >= 3 {
            // 连续 3 次网络/鉴权/超时失败触发 5 分钟冷却，自动走本地降级
            self.cooldown_until = Some(now + Duration::from_secs(300));
        }
    }
}

struct HealthRuntime {
    breaker: Mutex<BreakerState>,
    last_report: Mutex<Option<SrAiHealthReport>>,
}

static HEALTH_RT: OnceLock<HealthRuntime> = OnceLock::new();

fn rt() -> &'static HealthRuntime {
    HEALTH_RT.get_or_init(|| HealthRuntime {
        breaker: Mutex::new(BreakerState::default()),
        last_report: Mutex::new(None),
    })
}

pub fn record_cloud_ocr_success(engine: &str) {
    rt().breaker.lock().record_success(engine);
}

pub fn record_cloud_ocr_failure(engine: &str, err: &str) {
    let lower = err.to_ascii_lowercase();
    let rate_limited = lower.contains("429")
        || lower.contains("rate limit")
        || lower.contains("too many requests")
        || err.contains("频率超限");
    rt().breaker
        .lock()
        .record_failure(engine, err, rate_limited, Instant::now());
}

pub fn cloud_ocr_cooldown() -> Option<(u64, String)> {
    let snap = rt().breaker.lock().snapshot(Instant::now());
    if snap.tripped {
        Some((
            snap.cooldown_remaining_secs,
            snap.last_error.unwrap_or_else(|| "云端 OCR 冷却中".into()),
        ))
    } else {
        None
    }
}

pub fn breaker_snapshot() -> CircuitBreakerSnapshot {
    rt().breaker.lock().snapshot(Instant::now())
}

fn idle_slot(slot: &str, model: Option<String>, provider: Option<String>, message: String) -> ProbeSlotStatus {
    let state = if model.is_some() { "idle" } else { "unconfigured" };
    ProbeSlotStatus {
        slot: slot.into(),
        state: state.into(),
        model,
        provider,
        latency_ms: None,
        supports_vision: None,
        preview: None,
        message,
        checked_at_ms: 0,
    }
}

fn query_today_quality(app: &AppHandle) -> OcrDayQualityStats {
    let day_key = repo::today_day_key();
    let threshold = f64::from(
        state(app)
            .settings()
            .screen_record
            .ocr_confidence_threshold
            .clamp(0.30, 0.95),
    );
    state(app)
        .db
        .with(|c| repo::query_day_ocr_quality_stats(c, &day_key, threshold))
        .unwrap_or_else(|_| OcrDayQualityStats {
            day_key,
            ..Default::default()
        })
}

/// 立即返回当前内存健康快照（不发起网络请求），用于页面首屏无阻塞渲染。
pub fn health_snapshot(app: &AppHandle) -> SrAiHealthReport {
    let offline = state(app).settings.read().general.offline_mode;
    let queue = ocr_pipeline::queue_stats();
    let cb = breaker_snapshot();
    let today_quality = query_today_quality(app);
    if let Some(mut cached) = rt().last_report.lock().clone() {
        cached.offline = offline;
        cached.ocr_queue = queue;
        cached.circuit_breaker = cb;
        cached.today_quality = today_quality;
        return cached;
    }

    let chat_info = dynamics::effective_chat_model_spec(app)
        .and_then(|s| ai::resolve_model_info(app, Some(&s)));
    let moments_info = dynamics::effective_moments_model_spec(app)
        .and_then(|s| ai::resolve_model_info(app, Some(&s)));

    let chat = match chat_info {
        Some((_, p, m)) => idle_slot("chat", Some(m), Some(p), "尚未检测，点击「检测可用性」实测".into()),
        None => idle_slot("chat", None, None, "未配置对话模型".into()),
    };
    let moments = match moments_info {
        Some((_, p, m)) => idle_slot("moments", Some(m), Some(p), "尚未检测，点击「测试看图」验证视觉能力".into()),
        None => idle_slot("moments", None, None, "未配置动态归纳模型".into()),
    };
    let (ocr, ocr_chain) = build_static_ocr_snapshot(app, offline, &cb);

    SrAiHealthReport {
        offline,
        chat,
        moments,
        ocr,
        ocr_chain,
        ocr_queue: queue,
        circuit_breaker: cb,
        today_quality,
        checked_at_ms: 0,
    }
}

fn build_static_ocr_snapshot(
    app: &AppHandle,
    offline: bool,
    cb: &CircuitBreakerSnapshot,
) -> (ProbeSlotStatus, Vec<OcrChainNodeStatus>) {
    let eng_status = ocr::status(app);
    let primary = ocr_pipeline::resolved_primary_engine(app);
    let chain_ids = ocr_pipeline::effective_chain(app);
    let mut nodes = Vec::new();
    for id in &chain_ids {
        nodes.push(static_node_status(app, id, &eng_status, offline, cb));
    }
    let primary_node = nodes
        .first()
        .cloned()
        .unwrap_or_else(|| static_node_status(app, &primary, &eng_status, offline, cb));
    let ocr_slot = ProbeSlotStatus {
        slot: "ocr".into(),
        state: if primary_node.state == "cooling" {
            "degraded".into()
        } else if primary_node.available {
            "idle".into()
        } else {
            primary_node.state.clone()
        },
        model: Some(primary_node.label.clone()),
        provider: Some(ocr_pipeline::engine_group_label(&primary).into()),
        latency_ms: None,
        supports_vision: None,
        preview: None,
        message: primary_node.detail,
        checked_at_ms: 0,
    };
    (ocr_slot, nodes)
}

fn static_node_status(
    app: &AppHandle,
    engine_id: &str,
    eng_status: &ocr::EngineStatus,
    offline: bool,
    cb: &CircuitBreakerSnapshot,
) -> OcrChainNodeStatus {
    match engine_id {
        "siliconflow" => {
            let model = ocr_pipeline::effective_siliconflow_model(app);
            let label = format!("硅基流动 · {}", siliconflow::short_model_name(&model));
            if offline {
                return OcrChainNodeStatus {
                    engine: "siliconflow".into(),
                    label,
                    available: false,
                    state: "offline".into(),
                    latency_ms: None,
                    detail: "离线模式已开启，将自动降级到本地引擎".into(),
                };
            }
            if !eng_status.siliconflow {
                return OcrChainNodeStatus {
                    engine: "siliconflow".into(),
                    label,
                    available: false,
                    state: "unconfigured".into(),
                    latency_ms: None,
                    detail: "未配置硅基流动 API Key（与主设置共用密钥）".into(),
                };
            }
            if cb.tripped {
                return OcrChainNodeStatus {
                    engine: "siliconflow".into(),
                    label,
                    available: false,
                    state: "cooling".into(),
                    latency_ms: None,
                    detail: format!(
                        "冷却保护中（{} 秒后恢复），当前由本地后备引擎接管",
                        cb.cooldown_remaining_secs
                    ),
                };
            }
            let detail = if eng_status.siliconflow_from_ai {
                "已复用 AI 服务商密钥，点击测试验证连通性".into()
            } else {
                "已配置共享 OCR 密钥，点击测试验证连通性".into()
            };
            OcrChainNodeStatus {
                engine: "siliconflow".into(),
                label,
                available: true,
                state: "ready".into(),
                latency_ms: None,
                detail,
            }
        }
        "custom_vlm" => {
            let spec = state(app).settings().screen_record.ocr_custom_model;
            match ai::resolve_explicit_model(app, &spec) {
                Ok((p, m)) => {
                    let label = format!("{} · {}", p.name, siliconflow::short_model_name(&m));
                    // 按 D2 / P2-05：全局离线模式与实际调用保持一致，统一禁止全部模型请求
                    if offline {
                        OcrChainNodeStatus {
                            engine: "custom_vlm".into(),
                            label,
                            available: false,
                            state: "offline".into(),
                            latency_ms: None,
                            detail: "离线模式已开启，已暂停模型请求".into(),
                        }
                    } else {
                        OcrChainNodeStatus {
                            engine: "custom_vlm".into(),
                            label,
                            available: true,
                            state: "ready".into(),
                            latency_ms: None,
                            detail: "自定义视觉模型已绑定，点击测试验证识字能力".into(),
                        }
                    }
                }
                Err(err) => OcrChainNodeStatus {
                    engine: "custom_vlm".into(),
                    label: "自定义视觉 OCR".into(),
                    available: false,
                    state: "unconfigured".into(),
                    latency_ms: None,
                    detail: err.to_string(),
                },
            }
        }
        "paddle" => OcrChainNodeStatus {
            engine: "paddle".into(),
            label: "本地 PaddleOCR".into(),
            available: eng_status.paddle,
            state: if eng_status.paddle { "ready" } else { "unconfigured" }.into(),
            latency_ms: None,
            detail: if eng_status.paddle {
                "本地离线高精度引擎已就绪".into()
            } else {
                "未下载 PaddleOCR 引擎包（可在主设置 → 文字识别中下载）".into()
            },
        },
        "rapid" => OcrChainNodeStatus {
            engine: "rapid".into(),
            label: "本地 RapidOCR".into(),
            available: eng_status.rapid && eng_status.avx,
            state: if eng_status.rapid && eng_status.avx {
                "ready"
            } else {
                "unconfigured"
            }
            .into(),
            latency_ms: None,
            detail: if !eng_status.avx {
                "当前 CPU 不支持 AVX 指令集".into()
            } else if eng_status.rapid {
                "本地离线快速引擎已就绪".into()
            } else {
                "未检测到内置 RapidOCR 引擎文件".into()
            },
        },
        _ => OcrChainNodeStatus {
            engine: "system".into(),
            label: format!("系统 OCR（{}）", eng_status.system),
            available: true,
            state: "ready".into(),
            latency_ms: None,
            detail: "系统原生离线兜底引擎".into(),
        },
    }
}

/// 判断 OCR 探针返回文本是否确实认出了 `"OCR OK 2026"` 测试图（S3）：
/// 拒绝包含明显拒答/不支持短语的文本，并要求命中至少 2 个预期标记，避免 `"I cannot perform OCR"` 误判通过。
pub(crate) fn probe_preview_recognized(preview: &str) -> bool {
    let cleaned = dynamics::strip_reasoning_text(preview);
    let lower = cleaned.to_ascii_lowercase();
    if lower.contains("cannot")
        || lower.contains("can't")
        || lower.contains("unable to")
        || lower.contains("not able to")
        || cleaned.contains("无法")
        || cleaned.contains("不支持")
        || cleaned.contains("看不到")
    {
        return false;
    }
    let up = cleaned.to_ascii_uppercase();
    let mut hits = 0u8;
    if up.contains("OCR") {
        hits += 1;
    }
    if up.contains("2026") {
        hits += 1;
    }
    if up.contains("OK") {
        hits += 1;
    }
    hits >= 2
}

/// 根据视觉探针报错内容推断 `supports_vision`（P2-05）：
/// 仅当报错明确提示不支持图片/多模态时才返回 `Some(false)`；普通 401/429/500/超时返回 `None`（未知），绝不误判为支持看图。
pub(crate) fn vision_support_from_probe_error(err: &str) -> Option<bool> {
    if looks_like_vision_unsupported(err) {
        Some(false)
    } else {
        None
    }
}

fn looks_like_vision_unsupported(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("image_url")
        || lower.contains("vision")
        || lower.contains("multimodal")
        || lower.contains("image input")
        || lower.contains("does not support image")
        || lower.contains("unsupported content type")
        || lower.contains("unknown variant `image_url`")
        || lower.contains("not a multimodal")
        || err.contains("不支持图片")
        || err.contains("不支持看图")
}

async fn probe_chat_slot(app: &AppHandle, offline: bool) -> ProbeSlotStatus {
    let now = now_ms();
    if offline {
        return ProbeSlotStatus {
            slot: "chat".into(),
            state: "offline".into(),
            model: None,
            provider: None,
            latency_ms: None,
            supports_vision: None,
            preview: None,
            message: "已开启全局离线模式，已禁用全部 AI 模型请求".into(),
            checked_at_ms: now,
        };
    }
    let Some(spec) = dynamics::effective_chat_model_spec(app) else {
        return ProbeSlotStatus {
            slot: "chat".into(),
            state: "unconfigured".into(),
            model: None,
            provider: None,
            latency_ms: None,
            supports_vision: None,
            preview: None,
            message: "尚未配置对话模型，请先在下方添加模型服务".into(),
            checked_at_ms: now,
        };
    };
    let (_pid, pname, mname) = ai::resolve_model_info(app, Some(&spec))
        .unwrap_or_else(|| (String::new(), "AI".into(), spec.clone()));
    let msgs = vec![Prepared {
        role: "user".into(),
        text: "Reply with OK only.".into(),
        images: Vec::new(),
    }];
    let res = ai::stream_explicit_opts(
        app,
        &spec,
        "You are a connectivity check. Reply with OK.",
        &msgs,
        CustomStreamOptions {
            temperature: 0.0,
            max_tokens: 24,
            json_object: false,
            effort: Some("low"),
            timeout: Some(CHAT_PROBE_TIMEOUT),
        },
        |_| {},
    )
    .await;
    match res {
        Ok(comp) => {
            let preview: String = comp
                .text
                .trim()
                .replace('\n', " ")
                .chars()
                .take(36)
                .collect();
            let msg = if preview.is_empty() && !comp.reasoning.trim().is_empty() {
                format!("已连通（{} ms），注意该模型偏向长思考输出", comp.elapsed_ms)
            } else {
                format!("连接正常 · {} ms", comp.elapsed_ms)
            };
            ProbeSlotStatus {
                slot: "chat".into(),
                state: "ready".into(),
                model: Some(comp.model),
                provider: Some(comp.provider_name),
                latency_ms: Some(comp.elapsed_ms),
                supports_vision: None,
                preview: (!preview.is_empty()).then_some(preview),
                message: msg,
                checked_at_ms: now,
            }
        }
        Err(err) => ProbeSlotStatus {
            slot: "chat".into(),
            state: "error".into(),
            model: Some(mname),
            provider: Some(pname),
            latency_ms: None,
            supports_vision: None,
            preview: None,
            message: err.to_string(),
            checked_at_ms: now,
        },
    }
}

async fn probe_moments_slot(app: &AppHandle, offline: bool) -> ProbeSlotStatus {
    let now = now_ms();
    if offline {
        return ProbeSlotStatus {
            slot: "moments".into(),
            state: "offline".into(),
            model: None,
            provider: None,
            latency_ms: None,
            supports_vision: None,
            preview: None,
            message: "已开启全局离线模式，已禁用全部动态模型请求".into(),
            checked_at_ms: now,
        };
    }
    let Some(spec) = dynamics::effective_moments_model_spec(app) else {
        return ProbeSlotStatus {
            slot: "moments".into(),
            state: "unconfigured".into(),
            model: None,
            provider: None,
            latency_ms: None,
            supports_vision: None,
            preview: None,
            message: "尚未配置动态归纳模型，请先添加支持看图的视觉模型".into(),
            checked_at_ms: now,
        };
    };
    let (_pid, pname, mname) = ai::resolve_model_info(app, Some(&spec))
        .unwrap_or_else(|| (String::new(), "AI".into(), spec.clone()));
    let img_b64 = match siliconflow::make_probe_image_png_base64() {
        Ok(b) => b,
        Err(err) => {
            return ProbeSlotStatus {
                slot: "moments".into(),
                state: "error".into(),
                model: Some(mname),
                provider: Some(pname),
                latency_ms: None,
                supports_vision: None,
                preview: None,
                message: err.to_string(),
                checked_at_ms: now,
            };
        }
    };
    let msgs = vec![Prepared {
        role: "user".into(),
        text: "Read the text in this image and reply with ONLY that text.".into(),
        images: vec![img_b64],
    }];
    let res = ai::stream_explicit_opts(
        app,
        &spec,
        "You are a vision capability check. Output the exact text in the image only.",
        &msgs,
        CustomStreamOptions {
            temperature: 0.0,
            max_tokens: 48,
            json_object: false,
            effort: Some("low"),
            timeout: Some(VISION_PROBE_TIMEOUT),
        },
        |_| {},
    )
    .await;
    match res {
        Ok(comp) => {
            let preview: String = dynamics::strip_reasoning_text(&comp.text)
                .replace('\n', " ")
                .trim()
                .chars()
                .take(40)
                .collect();
            let recognized = probe_preview_recognized(&preview);
            let is_reasoning_heavy =
                !comp.reasoning.trim().is_empty() && comp.text.trim().is_empty();
            if is_reasoning_heavy {
                return ProbeSlotStatus {
                    slot: "moments".into(),
                    state: "degraded".into(),
                    model: Some(comp.model),
                    provider: Some(comp.provider_name),
                    latency_ms: Some(comp.elapsed_ms),
                    supports_vision: None,
                    preview: None,
                    message: format!(
                        "可连通（{} ms），但该模型思考输出偏长未产出识图正文，建议改选快思考视觉模型",
                        comp.elapsed_ms
                    ),
                    checked_at_ms: now,
                };
            }
            if recognized {
                ProbeSlotStatus {
                    slot: "moments".into(),
                    state: "ready".into(),
                    model: Some(comp.model),
                    provider: Some(comp.provider_name),
                    latency_ms: Some(comp.elapsed_ms),
                    supports_vision: Some(true),
                    preview: Some(preview),
                    message: format!("支持看图 · {} ms", comp.elapsed_ms),
                    checked_at_ms: now,
                }
            } else {
                ProbeSlotStatus {
                    slot: "moments".into(),
                    state: "degraded".into(),
                    model: Some(comp.model),
                    provider: Some(comp.provider_name),
                    latency_ms: Some(comp.elapsed_ms),
                    supports_vision: Some(false),
                    preview: (!preview.is_empty()).then_some(preview),
                    message: format!(
                        "已响应（{} ms），但未能准确读出测试图文字，请确认该模型支持视觉看图",
                        comp.elapsed_ms
                    ),
                    checked_at_ms: now,
                }
            }
        }
        Err(err) => {
            let err_str = err.to_string();
            let supports_vision = vision_support_from_probe_error(&err_str);
            ProbeSlotStatus {
                slot: "moments".into(),
                state: "error".into(),
                model: Some(mname),
                provider: Some(pname),
                latency_ms: None,
                supports_vision,
                preview: None,
                message: if supports_vision == Some(false) {
                    "当前所选模型不支持看图，请更换为视觉模型（如 Qwen-VL / GLM-V / GPT-4o）".into()
                } else {
                    err_str
                },
                checked_at_ms: now,
            }
        }
    }
}

async fn probe_ocr_slot(app: &AppHandle, offline: bool) -> (ProbeSlotStatus, Vec<OcrChainNodeStatus>) {
    let now = now_ms();
    let eng_status = ocr::status(app);
    let cb = breaker_snapshot();
    let primary = ocr_pipeline::resolved_primary_engine(app);
    let chain = ocr_pipeline::effective_chain(app);

    let mut nodes: Vec<OcrChainNodeStatus> = Vec::with_capacity(chain.len());
    let mut primary_preview: Option<String> = None;
    let mut primary_latency: Option<u64> = None;

    for (idx, engine_id) in chain.iter().enumerate() {
        let node = match engine_id.as_str() {
            "siliconflow" => {
                let model = ocr_pipeline::effective_siliconflow_model(app);
                let label = format!("硅基流动 · {}", siliconflow::short_model_name(&model));
                if offline {
                    OcrChainNodeStatus {
                        engine: "siliconflow".into(),
                        label,
                        available: false,
                        state: "offline".into(),
                        latency_ms: None,
                        detail: "已开启全局离线模式，已跳过远程检测".into(),
                    }
                } else {
                    let res = siliconflow::probe_model(app, Some(model.clone()), None).await;
                    if res.ok {
                        let matched = probe_preview_recognized(&res.preview);
                        if matched {
                            record_cloud_ocr_success("siliconflow");
                        }
                        if idx == 0 {
                            primary_preview = (!res.preview.is_empty()).then_some(res.preview.clone());
                            primary_latency = Some(res.latency_ms);
                        }
                        OcrChainNodeStatus {
                            engine: "siliconflow".into(),
                            label,
                            available: matched,
                            state: if matched { "ready" } else { "degraded" }.into(),
                            latency_ms: Some(res.latency_ms),
                            detail: if matched {
                                format!("实测可用 · {} ms（识别：{}）", res.latency_ms, res.preview)
                            } else {
                                format!("已连通（{} ms），但未准确识别测试图文字：{}", res.latency_ms, res.preview)
                            },
                        }
                    } else {
                        let err_msg = res.error.unwrap_or_else(|| "硅基流动检测失败".into());
                        let state_str = if !eng_status.siliconflow {
                            "unconfigured"
                        } else {
                            "error"
                        };
                        OcrChainNodeStatus {
                            engine: "siliconflow".into(),
                            label,
                            available: false,
                            state: state_str.into(),
                            latency_ms: (res.latency_ms > 0).then_some(res.latency_ms),
                            detail: err_msg,
                        }
                    }
                }
            }
            "custom_vlm" => {
                let spec = state(app).settings().screen_record.ocr_custom_model;
                match ai::resolve_explicit_model(app, &spec) {
                    Ok((p, m)) => {
                        let label = format!("{} · {}", p.name, siliconflow::short_model_name(&m));
                        if offline {
                            OcrChainNodeStatus {
                                engine: "custom_vlm".into(),
                                label,
                                available: false,
                                state: "offline".into(),
                                latency_ms: None,
                                detail: "已开启全局离线模式，已跳过模型检测".into(),
                            }
                        } else if p.kind == "anthropic" {
                            // Anthropic 走通用视觉接口实测并严格校验测试图文字识别（P2-05）
                            let started = Instant::now();
                            let img_b64 = siliconflow::make_probe_image_png_base64().unwrap_or_default();
                            let msgs = vec![Prepared {
                                role: "user".into(),
                                text: "Transcribe all text in this image verbatim.".into(),
                                images: vec![img_b64],
                            }];
                            match ai::stream_explicit_opts(
                                app,
                                &spec,
                                "OCR assistant. Output only visible text.",
                                &msgs,
                                CustomStreamOptions {
                                    temperature: 0.0,
                                    max_tokens: 64,
                                    json_object: false,
                                    effort: Some("low"),
                                    timeout: Some(VISION_PROBE_TIMEOUT),
                                },
                                |_| {},
                            )
                            .await
                            {
                                Ok(comp) => {
                                    let lat = started.elapsed().as_millis() as u64;
                                    let preview: String = dynamics::strip_reasoning_text(&comp.text)
                                        .trim()
                                        .replace('\n', " ")
                                        .chars()
                                        .take(40)
                                        .collect();
                                    let matched = probe_preview_recognized(&preview);
                                    if matched {
                                        record_cloud_ocr_success("custom_vlm");
                                    }
                                    if idx == 0 {
                                        primary_preview = (!preview.is_empty()).then_some(preview.clone());
                                        primary_latency = Some(lat);
                                    }
                                    OcrChainNodeStatus {
                                        engine: "custom_vlm".into(),
                                        label,
                                        available: matched,
                                        state: if matched { "ready" } else { "degraded" }.into(),
                                        latency_ms: Some(lat),
                                        detail: if matched {
                                            format!("实测可用 · {lat} ms（识别：{preview}）")
                                        } else {
                                            format!("已连通（{lat} ms），但未准确识别测试图文字（返回：{preview}）")
                                        },
                                    }
                                }
                                Err(err) => OcrChainNodeStatus {
                                    engine: "custom_vlm".into(),
                                    label,
                                    available: false,
                                    state: "error".into(),
                                    latency_ms: None,
                                    detail: err.to_string(),
                                },
                            }
                        } else {
                            let key = ai::provider_request_key(app, &p.id).ok().flatten();
                            let res = siliconflow::probe_openai_compat(app, &p.base_url, key.as_deref(), &m).await;
                            if res.ok {
                                let matched = probe_preview_recognized(&res.preview);
                                if matched {
                                    record_cloud_ocr_success("custom_vlm");
                                }
                                if idx == 0 {
                                    primary_preview = (!res.preview.is_empty()).then_some(res.preview.clone());
                                    primary_latency = Some(res.latency_ms);
                                }
                                OcrChainNodeStatus {
                                    engine: "custom_vlm".into(),
                                    label,
                                    available: matched,
                                    state: if matched { "ready" } else { "degraded" }.into(),
                                    latency_ms: Some(res.latency_ms),
                                    detail: if matched {
                                        format!("实测可用 · {} ms（识别：{}）", res.latency_ms, res.preview)
                                    } else {
                                        format!("已连通（{} ms），但未准确识别测试图文字（返回：{}）", res.latency_ms, res.preview)
                                    },
                                }
                            } else {
                                OcrChainNodeStatus {
                                    engine: "custom_vlm".into(),
                                    label,
                                    available: false,
                                    state: "error".into(),
                                    latency_ms: (res.latency_ms > 0).then_some(res.latency_ms),
                                    detail: res.error.unwrap_or_else(|| "自定义视觉 OCR 检测失败".into()),
                                }
                            }
                        }
                    }
                    Err(err) => OcrChainNodeStatus {
                        engine: "custom_vlm".into(),
                        label: "自定义视觉 OCR".into(),
                        available: false,
                        state: "unconfigured".into(),
                        latency_ms: None,
                        detail: err.to_string(),
                    },
                }
            }
            "paddle" | "rapid" | "system" => {
                let mut st_node = static_node_status(app, engine_id, &eng_status, offline, &cb);
                // 仅对主选本地引擎或就绪的系统引擎做一次超轻本地自检（< 80ms）
                if st_node.available && (idx == 0 || engine_id == "system") {
                    let app_c = app.clone();
                    let eid = engine_id.clone();
                    let probe = tauri::async_runtime::spawn_blocking(move || {
                        let img = siliconflow::make_probe_image();
                        ocr::recognize_single_local(&app_c, &img, &eid)
                    })
                    .await;
                    match probe {
                        Ok(Ok(res)) => {
                            let preview = res.plain_text.replace('\n', " ").trim().to_string();
                            st_node.latency_ms = Some(res.elapsed_ms);
                            st_node.detail = format!("实测就绪 · {} ms（{}）", res.elapsed_ms, preview);
                            if idx == 0 {
                                primary_preview = (!preview.is_empty()).then_some(preview);
                                primary_latency = Some(res.elapsed_ms);
                            }
                        }
                        Ok(Err(err)) => {
                            st_node.available = false;
                            st_node.state = "error".into();
                            st_node.detail = err.to_string();
                        }
                        Err(err) => {
                            st_node.available = false;
                            st_node.state = "error".into();
                            st_node.detail = err.to_string();
                        }
                    }
                }
                st_node
            }
            _ => static_node_status(app, engine_id, &eng_status, offline, &cb),
        };
        nodes.push(node);
    }

    let first_ok = nodes.iter().find(|n| n.available);
    let primary_node = nodes.first();
    let (slot_state, message, model_name) = match (primary_node, first_ok) {
        (Some(p), _) if p.available => (
            if p.state == "degraded" { "degraded" } else { "ready" },
            p.detail.clone(),
            Some(p.label.clone()),
        ),
        (Some(p), Some(fb)) => (
            "degraded",
            format!("首选不可用（{}），已自动降级至 {}", p.detail, fb.label),
            Some(format!("{} → {}", p.label, fb.label)),
        ),
        (Some(p), None) => (p.state.as_str(), p.detail.clone(), Some(p.label.clone())),
        (None, _) => ("error", "未检测到任何可用 OCR 引擎".into(), None),
    };

    let slot = ProbeSlotStatus {
        slot: "ocr".into(),
        state: slot_state.into(),
        model: model_name,
        provider: Some(ocr_pipeline::engine_group_label(&primary).into()),
        latency_ms: primary_latency,
        supports_vision: None,
        preview: primary_preview,
        message,
        checked_at_ms: now,
    };
    (slot, nodes)
}

/// 执行真实 AI 可用性检测（`all` | `chat` | `moments` | `ocr`），并更新内存缓存。
pub async fn probe_ai(app: &AppHandle, scope: Option<&str>) -> SrAiHealthReport {
    let scope = scope.unwrap_or("all").trim().to_ascii_lowercase();
    let offline = state(app).settings.read().general.offline_mode;
    let mut report = health_snapshot(app);
    report.offline = offline;

    match scope.as_str() {
        "chat" => {
            report.chat = probe_chat_slot(app, offline).await;
        }
        "moments" => {
            report.moments = probe_moments_slot(app, offline).await;
        }
        "ocr" => {
            let (ocr_slot, chain) = probe_ocr_slot(app, offline).await;
            report.ocr = ocr_slot;
            report.ocr_chain = chain;
        }
        _ => {
            let (chat, moments, (ocr_slot, chain)) = tokio::join!(
                probe_chat_slot(app, offline),
                probe_moments_slot(app, offline),
                probe_ocr_slot(app, offline),
            );
            report.chat = chat;
            report.moments = moments;
            report.ocr = ocr_slot;
            report.ocr_chain = chain;
        }
    }

    report.ocr_queue = ocr_pipeline::queue_stats();
    report.circuit_breaker = breaker_snapshot();
    report.today_quality = query_today_quality(app);
    report.checked_at_ms = now_ms();
    *rt().last_report.lock() = Some(report.clone());
    report
}

/// 单独测试某一个已配置模型服务商的真实连通性（延迟 + 首选模型探活或拉取模型列表）。
pub async fn probe_provider(app: &AppHandle, provider_id: &str) -> ProviderProbeResult {
    let offline = state(app).settings.read().general.offline_mode;
    let p = match ai::provider_by_id(app, provider_id) {
        Ok(p) => p,
        Err(err) => {
            return ProviderProbeResult {
                provider_id: provider_id.into(),
                ok: false,
                latency_ms: 0,
                model_tested: None,
                message: err.to_string(),
            };
        }
    };
    if offline {
        return ProviderProbeResult {
            provider_id: provider_id.into(),
            ok: false,
            latency_ms: 0,
            model_tested: None,
            message: "已开启全局离线模式，已暂停全部模型检测".into(),
        };
    }
    let started = Instant::now();
    if let Some(first_model) = p.models.first() {
        let spec = format!("{}/{first_model}", p.id);
        let msgs = vec![Prepared {
            role: "user".into(),
            text: "Reply with OK.".into(),
            images: Vec::new(),
        }];
        match ai::stream_explicit_opts(
            app,
            &spec,
            "Connectivity test.",
            &msgs,
            CustomStreamOptions {
                temperature: 0.0,
                max_tokens: 16,
                json_object: false,
                effort: Some("low"),
                timeout: Some(CHAT_PROBE_TIMEOUT),
            },
            |_| {},
        )
        .await
        {
            Ok(comp) => ProviderProbeResult {
                provider_id: provider_id.into(),
                ok: true,
                latency_ms: comp.elapsed_ms,
                model_tested: Some(first_model.clone()),
                message: format!("连通正常 · {} ms", comp.elapsed_ms),
            },
            Err(err) => ProviderProbeResult {
                provider_id: provider_id.into(),
                ok: false,
                latency_ms: started.elapsed().as_millis() as u64,
                model_tested: Some(first_model.clone()),
                message: err.to_string(),
            },
        }
    } else {
        match ai::list_models(app, &p.id).await {
            Ok(list) => {
                let ms = started.elapsed().as_millis() as u64;
                ProviderProbeResult {
                    provider_id: provider_id.into(),
                    ok: true,
                    latency_ms: ms,
                    model_tested: None,
                    message: format!("接口可达（检测到 {} 个模型）· {ms} ms", list.len()),
                }
            }
            Err(err) => ProviderProbeResult {
                provider_id: provider_id.into(),
                ok: false,
                latency_ms: started.elapsed().as_millis() as u64,
                model_tested: None,
                message: err.to_string(),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn circuit_breaker_trips_on_rate_limit_and_three_failures() {
        let mut cb = BreakerState::default();
        let t0 = Instant::now();
        assert!(!cb.snapshot(t0).tripped);

        cb.record_failure("siliconflow", "timeout", false, t0);
        cb.record_failure("siliconflow", "timeout", false, t0);
        assert!(!cb.snapshot(t0).tripped);

        cb.record_failure("siliconflow", "timeout", false, t0);
        let snap = cb.snapshot(t0);
        assert!(snap.tripped);
        assert!(snap.cooldown_remaining_secs >= 299);

        cb.record_success("siliconflow");
        assert!(!cb.snapshot(t0).tripped);
        assert_eq!(cb.consecutive_failures, 0);

        cb.record_failure("siliconflow", "HTTP 429 rate limit", true, t0);
        let snap_rl = cb.snapshot(t0);
        assert!(snap_rl.tripped);
        assert!(snap_rl.cooldown_remaining_secs >= 59);
    }

    #[test]
    fn probe_preview_detector_accepts_expected_tokens() {
        assert!(probe_preview_recognized("OCR OK 2026"));
        assert!(probe_preview_recognized("ocr 2026"));
        assert!(probe_preview_recognized("<think>reading image</think>OCR OK 2026"));
        assert!(!probe_preview_recognized("I cannot see images."));
        // S3：拒绝回答短语即便复述了 OCR / 2026 也不误判通过
        assert!(!probe_preview_recognized("I cannot perform OCR on this image."));
        assert!(!probe_preview_recognized("抱歉，我无法识别图片中的 OCR 2026 文字"));
        assert!(!probe_preview_recognized("OCR"));
    }

    #[test]
    fn stage4_http_auth_or_rate_error_never_claims_vision_supported() {
        assert_eq!(vision_support_from_probe_error("HTTP 401 Unauthorized"), None);
        assert_eq!(vision_support_from_probe_error("HTTP 429 Too Many Requests"), None);
        assert_eq!(vision_support_from_probe_error("HTTP 500 Internal Server Error"), None);
        assert_eq!(
            vision_support_from_probe_error("model does not support image input"),
            Some(false)
        );
    }
}
