//! 可选伴侣功能插件商店与生命周期管理（`功能插件`）：
//!
//! - 主包零捆绑：插件托管在独立 GitHub 仓库（通过 GitHub Releases + `plugin.json` 拉取最新版本并下载安装），
//!   落盘在 `<数据目录>/plugins/<id>/`（托管模式），也支持直接关联本机已有可执行文件。
//! - 首个上架插件：`ftop-win`（`hoangmaituan882-hue/ftop-win`，Go + MyGo Direct3D 11 Native GPU，~15–24 MB 内存）。
//! - 实时状态：PID 追踪 + 进程表路径识别 + `GetProcessMemoryInfo` 实测工作集内存 + 优雅 `WM_CLOSE` 关闭。

use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter};

use crate::cleanup::dir_size;
use crate::error::{AppError, AppResult};
use crate::events;
use crate::net;
use crate::settings::PluginPref;
use crate::state::state;

const MAX_PLUGIN_PACKAGE_BYTES: u64 = 200 * 1024 * 1024;
const GITHUB_API_UA: &str = "ClipFlow-PluginStore/0.8";

/// 官方插件商店目录条目。后续新增插件（如 LinkDrop 下载器）只需追加一条指向其 GitHub 仓库的记录。
#[derive(Clone, Copy, Debug)]
pub struct PluginCatalogEntry {
    pub id: &'static str,
    pub name: &'static str,
    pub version: &'static str,
    /// GitHub 仓库标识，格式 `owner/repo`
    pub repo: &'static str,
    pub exe_name: &'static str,
    /// GitHub Release 中优先匹配的压缩包或可执行文件名
    pub asset_name: &'static str,
    pub icon: &'static str,
    pub accent: &'static str,
    pub tech_stack: &'static str,
    /// 未运行时的参考内存占用文案（运行中会额外通过操作系统 API 实测实时内存）
    pub memory_footprint: &'static str,
    pub description: &'static str,
    pub download_size_hint: u64,
    pub companion_args: &'static [&'static str],
    /// 本机开发/常见安装路径探测候选（离线或开发期可快捷导入）
    pub default_local_candidates: &'static [&'static str],
}

pub const CATALOG: &[PluginCatalogEntry] = &[
    PluginCatalogEntry {
        id: "day0",
        name: "Day0",
        version: "0.1.0",
        repo: "hoangmaituan882-hue/Day0",
        exe_name: "day0.exe",
        asset_name: "day0-windows-x86_64.zip",
        icon: "calendar",
        accent: "#f26b1d",
        tech_stack: "Rust · GPUI 0.3 · Direct3D 11 Native GPU",
        memory_footprint: "~65–85 MB",
        description: "纯 Rust GPU 原生极简日历与待办工作台，支持 0ms 离线自然语言排程与双向弹簧缩放，并可只读直连 ClipFlow 屏幕时间在日历中对照复盘。",
        download_size_hint: 10_504_613,
        companion_args: &[],
        default_local_candidates: &[
            r"e:\123pan\AI xianmu\2030\jtieban\day0\target\release\day0.exe",
            r"e:\123pan\AI xianmu\2030\jtieban\day0\target\debug\day0.exe",
        ],
    },
    PluginCatalogEntry {
        id: "ftop-win",
        name: "ftop-win",
        version: "0.1.0",
        repo: "hoangmaituan882-hue/ftop-win",
        exe_name: "ftop-win.exe",
        asset_name: "ftop-win-windows-x86_64.zip",
        icon: "gauge",
        accent: "#34c759",
        tech_stack: "Go · MyGo · Direct3D 11 Native GPU",
        memory_footprint: "~15–24 MB",
        description: "纯 Go + Native GPU 渲染的极轻桌面悬浮监视窗，实时展示 CPU / GPU / 内存 / 磁盘与网络速率，零 WebView 开销。",
        download_size_hint: 32_420_180,
        companion_args: &[],
        default_local_candidates: &[r"D:\2027ceshi\mygo\ftop-win.exe"],
    },
];

pub fn catalog_entry(id: &str) -> Option<&'static PluginCatalogEntry> {
    CATALOG.iter().find(|entry| entry.id == id)
}

/// 托管安装目录内的元信息清单：`<数据目录>/plugins/<id>/manifest.json`
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PluginManifest {
    pub id: String,
    pub version: String,
    pub exe_name: String,
    pub installed_at_ms: i64,
    /// `"github"` | `"local-import"` | `"staged"`
    pub source: String,
    #[serde(default)]
    pub repo: Option<String>,
}

/// 从 GitHub 仓库拉取到的最新 Release / `plugin.json` 元信息（内存缓存）。
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginRemoteInfo {
    pub latest_version: String,
    pub download_url: String,
    pub asset_name: String,
    pub download_size_bytes: u64,
    pub sha256: Option<String>,
    pub release_url: String,
    pub release_notes: Option<String>,
    pub published_at: Option<String>,
    pub tech_stack: Option<String>,
    pub memory_footprint: Option<String>,
    pub description: Option<String>,
    pub checked_at_ms: i64,
}

/// 实时下载与解压进度事件负载（`plugins-download-progress`）。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginDownloadProgress {
    pub id: String,
    /// `"fetching"` | `"downloading"` | `"verifying"` | `"extracting"` | `"done"` | `"error"`
    pub stage: String,
    pub downloaded: u64,
    pub total: Option<u64>,
    pub progress: Option<f32>,
    pub error: Option<String>,
}

/// 返回给插件商店前端展示与控制的插件完整信息。
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginInfo {
    pub id: String,
    pub name: String,
    pub repo: String,
    pub repo_url: String,
    pub version: String,
    pub latest_version: Option<String>,
    pub update_available: bool,
    pub icon: String,
    pub accent: String,
    pub tech_stack: String,
    pub memory_footprint: String,
    /// 运行中由操作系统实测的工作集内存（字节），未运行时为 None
    pub memory_bytes: Option<u64>,
    pub description: String,
    pub exe_name: String,
    pub installed: bool,
    /// `"managed"` | `"linked"` | `"none"`
    pub install_mode: String,
    pub exe_path: Option<String>,
    pub install_dir: Option<String>,
    pub size_bytes: u64,
    pub download_size_bytes: u64,
    pub release_notes: Option<String>,
    pub release_url: Option<String>,
    pub last_checked_ms: Option<i64>,
    pub running: bool,
    pub pid: Option<u32>,
    pub downloading: bool,
    pub detected_local_path: Option<String>,
    pub has_download: bool,
    pub pref: PluginPref,
}

/// 运行时伴侣插件进程与远端元信息缓存（挂在 `AppState` 上）。
#[derive(Default)]
pub struct PluginService {
    /// plugin_id -> 最近一次由 ClipFlow 启动或发现的 PID
    pids: Mutex<HashMap<String, u32>>,
    /// plugin_id -> 最近从 GitHub 拉取到的 Release / plugin.json 元信息
    remote: Mutex<HashMap<String, PluginRemoteInfo>>,
    /// 正在从 GitHub 下载安装中的插件 ID 集合（防止重复并发下载）
    downloading: Mutex<HashSet<String>>,
}

impl PluginService {
    fn record_pid(&self, id: &str, pid: u32) {
        self.pids.lock().insert(id.to_string(), pid);
    }

    fn tracked_pid(&self, id: &str) -> Option<u32> {
        self.pids.lock().get(id).copied()
    }

    fn clear_pid(&self, id: &str, expected: Option<u32>) {
        let mut map = self.pids.lock();
        match expected {
            Some(pid) if map.get(id).copied() == Some(pid) => {
                map.remove(id);
            }
            None => {
                map.remove(id);
            }
            _ => {}
        }
    }

    fn get_remote(&self, id: &str) -> Option<PluginRemoteInfo> {
        self.remote.lock().get(id).cloned()
    }

    fn set_remote(&self, id: &str, info: PluginRemoteInfo) {
        self.remote.lock().insert(id.to_string(), info);
    }

    fn begin_download(&self, id: &str) -> bool {
        self.downloading.lock().insert(id.to_string())
    }

    fn end_download(&self, id: &str) {
        self.downloading.lock().remove(id);
    }

    fn is_downloading(&self, id: &str) -> bool {
        self.downloading.lock().contains(id)
    }
}

struct DownloadGuard<'a> {
    svc: &'a PluginService,
    id: String,
}

impl Drop for DownloadGuard<'_> {
    fn drop(&mut self) {
        self.svc.end_download(&self.id);
    }
}

fn emit_download_progress(
    app: &AppHandle,
    id: &str,
    stage: &str,
    downloaded: u64,
    total: Option<u64>,
    error: Option<String>,
) {
    let progress = total
        .filter(|&t| t > 0)
        .map(|t| (downloaded as f64 / t as f64).clamp(0.0, 1.0) as f32);
    let _ = app.emit(
        events::PLUGINS_DOWNLOAD_PROGRESS,
        PluginDownloadProgress {
            id: id.to_string(),
            stage: stage.to_string(),
            downloaded,
            total,
            progress,
            error,
        },
    );
}

fn require_catalog(id: &str) -> AppResult<&'static PluginCatalogEntry> {
    if !is_safe_plugin_id(id) {
        return Err(AppError::msg("非法的插件标识"));
    }
    catalog_entry(id).ok_or_else(|| AppError::msg(format!("未知插件：{id}")))
}

/// 严格校验插件 ID，防止任何路径穿越。
pub fn is_safe_plugin_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
}

fn read_manifest(dir: &Path) -> Option<PluginManifest> {
    let raw = std::fs::read_to_string(dir.join("manifest.json")).ok()?;
    serde_json::from_str(&raw).ok()
}

fn write_manifest(dir: &Path, manifest: &PluginManifest) -> AppResult<()> {
    let json = serde_json::to_string_pretty(manifest)?;
    std::fs::write(dir.join("manifest.json"), json)?;
    Ok(())
}

/// 解析插件当前生效的安装形态与可执行文件路径。
fn resolve_installation(
    app: &AppHandle,
    entry: &PluginCatalogEntry,
    pref: &PluginPref,
) -> (String, Option<PathBuf>, Option<PluginManifest>) {
    // 1. 优先检查托管目录 `<data>/plugins/<id>/`
    let managed_dir = state(app).paths.plugin_dir(entry.id);
    let manifest = read_manifest(&managed_dir);
    let managed_exe_name = manifest
        .as_ref()
        .map(|m| m.exe_name.as_str())
        .unwrap_or(entry.exe_name);
    let managed_exe = managed_dir.join(managed_exe_name);
    if managed_exe.is_file() {
        return ("managed".into(), Some(managed_exe), manifest);
    }

    // 2. 其次检查用户关联的外部可执行文件
    if let Some(linked) = pref.linked_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let path = PathBuf::from(linked);
        if path.is_file() {
            return ("linked".into(), Some(path), None);
        }
    }

    ("none".into(), None, None)
}

fn detect_local_candidate(entry: &PluginCatalogEntry) -> Option<String> {
    entry
        .default_local_candidates
        .iter()
        .map(Path::new)
        .find(|p| p.is_file())
        .map(|p| p.display().to_string())
}

fn current_running_pid(
    app: &AppHandle,
    entry: &PluginCatalogEntry,
    exe: Option<&Path>,
) -> Option<u32> {
    let svc = &state(app).plugins;
    if let Some(pid) = svc.tracked_pid(entry.id) {
        if os::is_process_alive(pid) {
            return Some(pid);
        }
        svc.clear_pid(entry.id, Some(pid));
    }
    if let Some(exe_path) = exe {
        if let Some(pid) = os::find_process_by_exe(exe_path) {
            svc.record_pid(entry.id, pid);
            return Some(pid);
        }
    }
    None
}

/// 列出全部官方商店插件的实时安装、内存占用与 GitHub 远端版本状态。
pub fn list(app: &AppHandle) -> Vec<PluginInfo> {
    let st = state(app);
    let prefs = st.with_settings(|s| s.plugins.items.clone());
    CATALOG
        .iter()
        .map(|entry| {
            let pref = prefs.get(entry.id).cloned().unwrap_or_default();
            let (install_mode, exe_path, manifest) = resolve_installation(app, entry, &pref);
            let installed = exe_path.is_some();
            let pid = current_running_pid(app, entry, exe_path.as_deref());
            let memory_bytes = pid.and_then(os::process_working_set_bytes);
            let remote = st.plugins.get_remote(entry.id);
            let install_dir = exe_path
                .as_ref()
                .and_then(|p| p.parent())
                .map(|p| p.display().to_string());
            let size_bytes = match (install_mode.as_str(), exe_path.as_ref()) {
                ("managed", Some(exe)) => exe
                    .parent()
                    .map(dir_size)
                    .unwrap_or_else(|| std::fs::metadata(exe).map(|m| m.len()).unwrap_or(0)),
                ("linked", Some(exe)) => std::fs::metadata(exe).map(|m| m.len()).unwrap_or(0),
                _ => 0,
            };
            let version = manifest
                .as_ref()
                .map(|m| m.version.clone())
                .unwrap_or_else(|| {
                    remote
                        .as_ref()
                        .map(|r| r.latest_version.clone())
                        .unwrap_or_else(|| entry.version.to_string())
                });
            let latest_version = remote.as_ref().map(|r| r.latest_version.clone());
            let update_available = installed
                && latest_version
                    .as_deref()
                    .is_some_and(|latest| crate::update::is_newer(latest, &version));
            let tech_stack = remote
                .as_ref()
                .and_then(|r| r.tech_stack.clone())
                .unwrap_or_else(|| entry.tech_stack.to_string());
            let memory_footprint = remote
                .as_ref()
                .and_then(|r| r.memory_footprint.clone())
                .unwrap_or_else(|| entry.memory_footprint.to_string());
            let description = remote
                .as_ref()
                .and_then(|r| r.description.clone())
                .unwrap_or_else(|| entry.description.to_string());
            let download_size_bytes = remote
                .as_ref()
                .map(|r| r.download_size_bytes)
                .filter(|&n| n > 0)
                .unwrap_or(entry.download_size_hint);
            let detected_local_path = if installed {
                None
            } else {
                detect_local_candidate(entry)
            };

            PluginInfo {
                id: entry.id.to_string(),
                name: entry.name.to_string(),
                repo: entry.repo.to_string(),
                repo_url: format!("https://github.com/{}", entry.repo),
                version,
                latest_version,
                update_available,
                icon: entry.icon.to_string(),
                accent: entry.accent.to_string(),
                tech_stack,
                memory_footprint,
                memory_bytes,
                description,
                exe_name: entry.exe_name.to_string(),
                installed,
                install_mode,
                exe_path: exe_path.map(|p| p.display().to_string()),
                install_dir,
                size_bytes,
                download_size_bytes,
                release_notes: remote.as_ref().and_then(|r| r.release_notes.clone()),
                release_url: remote.as_ref().map(|r| r.release_url.clone()),
                last_checked_ms: remote.as_ref().map(|r| r.checked_at_ms),
                running: pid.is_some(),
                pid,
                downloading: st.plugins.is_downloading(entry.id),
                detected_local_path,
                has_download: !entry.repo.is_empty(),
                pref,
            }
        })
        .collect()
}

// ───────────────────────── GitHub 仓库拉取与下载安装 ─────────────────────────

#[derive(Deserialize)]
struct GhRelease {
    tag_name: String,
    html_url: String,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    assets: Vec<GhAsset>,
}

#[derive(Deserialize)]
struct GhAsset {
    name: String,
    browser_download_url: String,
    #[serde(default)]
    size: u64,
    #[serde(default)]
    digest: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RepoPluginJson {
    #[serde(default)]
    version: Option<String>,
    #[serde(default)]
    tech_stack: Option<String>,
    #[serde(default)]
    memory_footprint: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    asset_name: Option<String>,
    #[serde(default)]
    download_url: Option<String>,
    #[serde(default)]
    size_bytes: Option<u64>,
    #[serde(default)]
    sha256: Option<String>,
}

fn normalize_version_tag(tag: &str) -> String {
    tag.trim().trim_start_matches(['v', 'V']).to_string()
}

fn parse_sha256_digest(digest: Option<&str>) -> Option<String> {
    let raw = digest?.trim();
    let hex = raw
        .strip_prefix("sha256:")
        .or_else(|| raw.strip_prefix("SHA256:"))
        .unwrap_or(raw)
        .trim();
    if hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(hex.to_ascii_lowercase())
    } else {
        None
    }
}

fn pick_release_asset<'a>(
    assets: &'a [GhAsset],
    entry: &PluginCatalogEntry,
) -> Option<&'a GhAsset> {
    assets
        .iter()
        .find(|a| a.name.eq_ignore_ascii_case(entry.asset_name))
        .or_else(|| {
            assets.iter().find(|a| {
                let lower = a.name.to_ascii_lowercase();
                lower.ends_with(".zip") && (lower.contains("win") || lower.contains("x86_64"))
            })
        })
        .or_else(|| assets.iter().find(|a| a.name.eq_ignore_ascii_case(entry.exe_name)))
        .or_else(|| assets.iter().find(|a| a.name.to_ascii_lowercase().ends_with(".zip")))
}

async fn fetch_repo_plugin_json(
    client: &reqwest::Client,
    repo: &str,
) -> Option<RepoPluginJson> {
    let urls = [
        format!("https://cdn.jsdelivr.net/gh/{repo}@main/plugin.json"),
        format!("https://raw.githubusercontent.com/{repo}/main/plugin.json"),
    ];
    for url in urls {
        let Ok(resp) = client.get(&url).header("User-Agent", GITHUB_API_UA).send().await else {
            continue;
        };
        if !resp.status().is_success() {
            continue;
        }
        if let Ok(parsed) = resp.json::<RepoPluginJson>().await {
            return Some(parsed);
        }
    }
    None
}

async fn fetch_remote_for_entry(
    app: &AppHandle,
    entry: &PluginCatalogEntry,
) -> AppResult<PluginRemoteInfo> {
    if state(app).with_settings(|s| s.general.offline_mode) {
        return Err(AppError::msg("当前处于离线模式，无法从 GitHub 拉取插件信息"));
    }
    let client = net::client(app, net::Purpose::Update);
    let api_url = format!("https://api.github.com/repos/{}/releases/latest", entry.repo);

    // 并行/顺序拉取 GitHub latest release 与仓库 plugin.json（任一可用都能正常工作）
    let plugin_meta = fetch_repo_plugin_json(&client, entry.repo).await;

    let gh_result: Option<GhRelease> = match client
        .get(&api_url)
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", GITHUB_API_UA)
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => resp.json::<GhRelease>().await.ok(),
        Ok(resp) => {
            tracing::warn!(
                plugin = entry.id,
                status = %resp.status(),
                "GitHub Releases API 不可用，尝试回退 plugin.json"
            );
            None
        }
        Err(err) => {
            tracing::warn!(plugin = entry.id, "请求 GitHub Releases 失败：{err}");
            None
        }
    };

    let now_ms = chrono::Utc::now().timestamp_millis();

    if let Some(rel) = gh_result {
        if let Some(asset) = pick_release_asset(&rel.assets, entry) {
            let latest_version = normalize_version_tag(&rel.tag_name);
            let meta_sha = plugin_meta
                .as_ref()
                .filter(|m| {
                    m.version
                        .as_deref()
                        .map(normalize_version_tag)
                        .is_none_or(|v| v == latest_version)
                })
                .and_then(|m| parse_sha256_digest(m.sha256.as_deref()));
            let sha256 = parse_sha256_digest(asset.digest.as_deref()).or(meta_sha);
            return Ok(PluginRemoteInfo {
                latest_version,
                download_url: asset.browser_download_url.clone(),
                asset_name: asset.name.clone(),
                download_size_bytes: asset.size,
                sha256,
                release_url: rel.html_url,
                release_notes: rel.body.filter(|s| !s.trim().is_empty()),
                published_at: rel.published_at,
                tech_stack: plugin_meta.as_ref().and_then(|m| m.tech_stack.clone()),
                memory_footprint: plugin_meta
                    .as_ref()
                    .and_then(|m| m.memory_footprint.clone()),
                description: plugin_meta.as_ref().and_then(|m| m.description.clone()),
                checked_at_ms: now_ms,
            });
        }
    }

    if let Some(meta) = plugin_meta {
        let ver = meta
            .version
            .as_deref()
            .map(normalize_version_tag)
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| entry.version.to_string());
        let asset_name = meta
            .asset_name
            .unwrap_or_else(|| entry.asset_name.to_string());
        let download_url = meta.download_url.unwrap_or_else(|| {
            format!(
                "https://github.com/{}/releases/download/v{ver}/{asset_name}",
                entry.repo
            )
        });
        return Ok(PluginRemoteInfo {
            latest_version: ver.clone(),
            download_url,
            asset_name,
            download_size_bytes: meta.size_bytes.unwrap_or(entry.download_size_hint),
            sha256: parse_sha256_digest(meta.sha256.as_deref()),
            release_url: format!("https://github.com/{}/releases/tag/v{ver}", entry.repo),
            release_notes: None,
            published_at: None,
            tech_stack: meta.tech_stack,
            memory_footprint: meta.memory_footprint,
            description: meta.description,
            checked_at_ms: now_ms,
        });
    }

    Err(AppError::Network(format!(
        "无法连接 GitHub 仓库 {}，请检查网络或代理设置",
        entry.repo
    )))
}

/// 检查指定插件或全部商店插件在 GitHub 上的最新版本与元信息。
pub async fn check_remote(app: &AppHandle, id: Option<&str>) -> AppResult<Vec<PluginInfo>> {
    let entries: Vec<&'static PluginCatalogEntry> = match id {
        Some(target) => vec![require_catalog(target)?],
        None => CATALOG.iter().collect(),
    };

    let mut first_err: Option<AppError> = None;
    let mut any_ok = false;
    for entry in entries {
        match fetch_remote_for_entry(app, entry).await {
            Ok(info) => {
                state(app).plugins.set_remote(entry.id, info);
                any_ok = true;
            }
            Err(err) => {
                tracing::warn!(plugin = entry.id, "拉取 GitHub 插件信息失败：{err}");
                if first_err.is_none() {
                    first_err = Some(err);
                }
            }
        }
    }

    if !any_ok {
        if let Some(err) = first_err {
            return Err(err);
        }
    }

    let _ = app.emit(events::PLUGINS_CHANGED, ());
    Ok(list(app))
}

/// 从 GitHub Release 拉取、校验 SHA-256 并解压安装（或原地更新）指定插件。
pub async fn download_and_install(app: &AppHandle, id: &str) -> AppResult<PluginInfo> {
    let entry = require_catalog(id)?;
    let st = state(app);
    if !st.plugins.begin_download(entry.id) {
        return Err(AppError::msg("该插件正在下载安装中，请稍候"));
    }
    let _guard = DownloadGuard {
        svc: &st.plugins,
        id: entry.id.to_string(),
    };
    let _ = app.emit(events::PLUGINS_CHANGED, ());

    let res = download_and_install_inner(app, entry).await;
    if let Err(ref err) = res {
        emit_download_progress(app, entry.id, "error", 0, None, Some(err.to_string()));
    }
    let _ = app.emit(events::PLUGINS_CHANGED, ());
    res
}

async fn download_and_install_inner(
    app: &AppHandle,
    entry: &'static PluginCatalogEntry,
) -> AppResult<PluginInfo> {
    emit_download_progress(app, entry.id, "fetching", 0, None, None);
    let remote = fetch_remote_for_entry(app, entry).await?;
    state(app).plugins.set_remote(entry.id, remote.clone());

    if !remote.download_url.starts_with("https://") {
        return Err(AppError::msg("拒绝不安全的非 HTTPS 插件下载地址"));
    }

    let client = net::client(app, net::Purpose::Download);
    let resp = client
        .get(&remote.download_url)
        .header("User-Agent", GITHUB_API_UA)
        .send()
        .await
        .map_err(|e| AppError::Network(format!("下载插件失败：{e}")))?;

    if !resp.status().is_success() {
        return Err(AppError::Network(format!(
            "GitHub 下载返回异常状态：HTTP {}",
            resp.status().as_u16()
        )));
    }

    let total = resp
        .content_length()
        .or_else(|| (remote.download_size_bytes > 0).then_some(remote.download_size_bytes));
    if total.is_some_and(|t| t > MAX_PLUGIN_PACKAGE_BYTES) {
        return Err(AppError::msg("插件安装包超过体积上限（200 MB）"));
    }

    let tmp_path = state(app)
        .paths
        .temp()
        .join(format!("plugin-{}-{}.part", entry.id, uuid::Uuid::new_v4().simple()));
    if let Some(parent) = tmp_path.parent() {
        std::fs::create_dir_all(parent)?;
    }

    let mut file = std::fs::File::create(&tmp_path)?;
    let mut hasher = Sha256::new();
    let mut downloaded: u64 = 0;
    let mut last_emit = Instant::now();
    let mut stream = resp.bytes_stream();

    emit_download_progress(app, entry.id, "downloading", 0, total, None);

    while let Some(chunk) = stream.next().await {
        let bytes = match chunk {
            Ok(b) => b,
            Err(e) => {
                drop(file);
                let _ = std::fs::remove_file(&tmp_path);
                return Err(AppError::Network(format!("下载中断：{e}")));
            }
        };
        downloaded = downloaded.saturating_add(bytes.len() as u64);
        if downloaded > MAX_PLUGIN_PACKAGE_BYTES {
            drop(file);
            let _ = std::fs::remove_file(&tmp_path);
            return Err(AppError::msg("插件安装包超过体积上限（200 MB）"));
        }
        file.write_all(&bytes)?;
        hasher.update(&bytes);
        if last_emit.elapsed() >= Duration::from_millis(120) {
            emit_download_progress(app, entry.id, "downloading", downloaded, total, None);
            last_emit = Instant::now();
        }
    }
    file.flush()?;
    drop(file);

    emit_download_progress(app, entry.id, "verifying", downloaded, total.or(Some(downloaded)), None);
    let actual_sha = format!("{:x}", hasher.finalize());
    if let Some(expected_sha) = remote.sha256.as_deref() {
        if !actual_sha.eq_ignore_ascii_case(expected_sha) {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(AppError::msg(
                "安装包 SHA-256 校验未通过，文件可能已损坏或被篡改，请重试",
            ));
        }
    }

    emit_download_progress(app, entry.id, "extracting", downloaded, total.or(Some(downloaded)), None);

    let app_clone = app.clone();
    let remote_clone = remote.clone();
    let tmp_clone = tmp_path.clone();
    let installed_info = tauri::async_runtime::spawn_blocking(move || {
        let result = install_downloaded_artifact(&app_clone, entry, &tmp_clone, &remote_clone);
        let _ = std::fs::remove_file(&tmp_clone);
        result
    })
    .await
    .map_err(|e| AppError::msg(format!("安装任务失败：{e}")))??;

    emit_download_progress(
        app,
        entry.id,
        "done",
        downloaded,
        total.or(Some(downloaded)),
        None,
    );
    tracing::info!(
        plugin = entry.id,
        version = %remote.latest_version,
        sha256 = %actual_sha,
        "已从 GitHub 下载并安装伴侣插件"
    );
    Ok(installed_info)
}

fn install_downloaded_artifact(
    app: &AppHandle,
    entry: &PluginCatalogEntry,
    downloaded_file: &Path,
    remote: &PluginRemoteInfo,
) -> AppResult<PluginInfo> {
    // 停止旧进程，避免替换 exe 时文件被占锁
    let _ = stop(app, entry.id);

    let target_dir = state(app).paths.plugin_dir(entry.id);
    std::fs::create_dir_all(&target_dir)?;

    let is_zip = remote.asset_name.to_ascii_lowercase().ends_with(".zip");
    if is_zip {
        extract_zip_safe(downloaded_file, &target_dir)?;
    } else {
        let target_exe = target_dir.join(entry.exe_name);
        std::fs::copy(downloaded_file, &target_exe)
            .map_err(|e| AppError::msg(format!("写入插件程序失败：{e}")))?;
    }

    if !target_dir.join(entry.exe_name).is_file() {
        return Err(AppError::msg(format!(
            "安装完成但未在包内找到 {}",
            entry.exe_name
        )));
    }

    let manifest = PluginManifest {
        id: entry.id.to_string(),
        version: remote.latest_version.clone(),
        exe_name: entry.exe_name.to_string(),
        installed_at_ms: chrono::Utc::now().timestamp_millis(),
        source: "github".to_string(),
        repo: Some(entry.repo.to_string()),
    };
    write_manifest(&target_dir, &manifest)?;

    let mut next = state(app).settings();
    let pref = next.plugins.items.entry(entry.id.to_string()).or_default();
    pref.linked_path = None;
    state(app).update_settings(app, next)?;

    list(app)
        .into_iter()
        .find(|p| p.id == entry.id)
        .ok_or_else(|| AppError::msg("插件状态刷新失败"))
}

/// 纯 Rust 安全解压标准 ZIP（Store / Deflate + CRC32 校验 + 防 Zip-Slip 路径穿越）。
/// 若目标目录已存在用户修改过的 `config.json`，自动保留不覆盖。
pub fn extract_zip_safe(zip_path: &Path, target_dir: &Path) -> AppResult<()> {
    let data = std::fs::read(zip_path)?;
    if data.len() < 22 {
        return Err(AppError::msg("ZIP 压缩包不完整"));
    }

    let le16 = |off: usize| -> AppResult<u16> {
        let slice = data
            .get(off..off + 2)
            .ok_or_else(|| AppError::msg("ZIP 格式损坏"))?;
        Ok(u16::from_le_bytes([slice[0], slice[1]]))
    };
    let le32 = |off: usize| -> AppResult<u32> {
        let slice = data
            .get(off..off + 4)
            .ok_or_else(|| AppError::msg("ZIP 格式损坏"))?;
        Ok(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
    };

    // 定位 End of Central Directory (PK\x05\x06)
    let search_start = data.len().saturating_sub(65_557);
    let mut eocd_off = None;
    for i in (search_start..=data.len() - 22).rev() {
        if data[i..i + 4] == [0x50, 0x4b, 0x05, 0x06] {
            eocd_off = Some(i);
            break;
        }
    }
    let eocd = eocd_off.ok_or_else(|| AppError::msg("找不到 ZIP 目录尾记录"))?;
    let total_entries = usize::from(le16(eocd + 10)?);
    let cd_size = le32(eocd + 12)? as usize;
    let cd_offset = le32(eocd + 16)? as usize;
    if cd_offset.saturating_add(cd_size) > data.len() {
        return Err(AppError::msg("ZIP 中央目录越界"));
    }

    let mut pos = cd_offset;
    for _ in 0..total_entries {
        if pos + 46 > data.len() || data[pos..pos + 4] != [0x50, 0x4b, 0x01, 0x02] {
            return Err(AppError::msg("ZIP 中央目录条目损坏"));
        }
        let method = le16(pos + 10)?;
        let expected_crc = le32(pos + 16)?;
        let comp_size = le32(pos + 20)? as usize;
        let uncomp_size = le32(pos + 24)? as usize;
        let name_len = usize::from(le16(pos + 28)?);
        let extra_len = usize::from(le16(pos + 30)?);
        let comment_len = usize::from(le16(pos + 32)?);
        let local_offset = le32(pos + 42)? as usize;

        let name_bytes = data
            .get(pos + 46..pos + 46 + name_len)
            .ok_or_else(|| AppError::msg("ZIP 条目名越界"))?;
        let raw_name = String::from_utf8_lossy(name_bytes).replace('\\', "/");
        pos += 46 + name_len + extra_len + comment_len;

        if raw_name.is_empty() || raw_name.ends_with('/') {
            continue;
        }

        let rel = sanitize_zip_rel_path(&raw_name)?;
        let dest = target_dir.join(&rel);

        // 保留用户已存在的 config.json，防止更新插件把个性化布局重置
        if rel == Path::new("config.json") && dest.is_file() {
            continue;
        }

        if local_offset + 30 > data.len()
            || data[local_offset..local_offset + 4] != [0x50, 0x4b, 0x03, 0x04]
        {
            return Err(AppError::msg("ZIP 本地文件头损坏"));
        }
        let lh_name_len = usize::from(le16(local_offset + 26)?);
        let lh_extra_len = usize::from(le16(local_offset + 28)?);
        let payload_start = local_offset + 30 + lh_name_len + lh_extra_len;
        let payload_end = payload_start.saturating_add(comp_size);
        let compressed = data
            .get(payload_start..payload_end)
            .ok_or_else(|| AppError::msg("ZIP 文件内容越界"))?;

        let unpacked = match method {
            0 => compressed.to_vec(),
            8 => {
                let mut out = Vec::with_capacity(uncomp_size);
                flate2::read::DeflateDecoder::new(compressed).read_to_end(&mut out)?;
                out
            }
            other => {
                return Err(AppError::msg(format!("不支持的 ZIP 压缩算法：{other}")));
            }
        };

        if unpacked.len() != uncomp_size || crc32fast::hash(&unpacked) != expected_crc {
            return Err(AppError::msg(format!("ZIP 文件校验失败：{raw_name}")));
        }

        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&dest, &unpacked)?;
    }

    Ok(())
}

fn sanitize_zip_rel_path(name: &str) -> AppResult<PathBuf> {
    let mut clean = PathBuf::new();
    for comp in Path::new(name).components() {
        match comp {
            Component::Normal(seg) => clean.push(seg),
            Component::CurDir => {}
            _ => {
                return Err(AppError::msg(format!("拒绝包含非法路径的 ZIP 条目：{name}")));
            }
        }
    }
    if clean.as_os_str().is_empty() {
        return Err(AppError::msg("ZIP 条目路径为空"));
    }
    Ok(clean)
}

// ───────────────────────── 本地导入、关联与进程控制 ─────────────────────────

fn resolve_source_exe(source: &Path, expected_exe_name: &str) -> AppResult<PathBuf> {
    if source.is_file() {
        #[cfg(target_os = "windows")]
        {
            let is_exe = source
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("exe"));
            if !is_exe {
                return Err(AppError::msg("请选择可执行文件（.exe）"));
            }
        }
        return Ok(source.to_path_buf());
    }
    if source.is_dir() {
        let candidate = source.join(expected_exe_name);
        if candidate.is_file() {
            return Ok(candidate);
        }
        return Err(AppError::msg(format!(
            "所选目录中未找到 {expected_exe_name}"
        )));
    }
    Err(AppError::msg(format!("路径不存在：{}", source.display())))
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> AppResult<()> {
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if from.is_dir() {
            copy_dir_recursive(&from, &to)?;
        } else if from.is_file() {
            std::fs::copy(&from, &to)?;
        }
    }
    Ok(())
}

/// 从本机文件或目录导入插件到 `<数据目录>/plugins/<id>/`。
pub fn import_local(app: &AppHandle, id: &str, source_path: &str) -> AppResult<PluginInfo> {
    let entry = require_catalog(id)?;
    let src_exe = resolve_source_exe(Path::new(source_path.trim()), entry.exe_name)?;
    let src_dir = src_exe
        .parent()
        .ok_or_else(|| AppError::msg("无法确定源文件所在目录"))?;

    let _ = stop(app, id);

    let target_dir = state(app).paths.plugin_dir(entry.id);
    std::fs::create_dir_all(&target_dir)?;

    let target_exe = target_dir.join(entry.exe_name);
    if !same_path(&src_exe, &target_exe) {
        std::fs::copy(&src_exe, &target_exe)
            .map_err(|e| AppError::msg(format!("复制插件程序失败：{e}")))?;
    }

    let src_cfg = src_dir.join("config.json");
    let dst_cfg = target_dir.join("config.json");
    if src_cfg.is_file() && !dst_cfg.exists() {
        let _ = std::fs::copy(&src_cfg, &dst_cfg);
    }

    let src_fonts = src_dir.join("fonts");
    let dst_fonts = target_dir.join("fonts");
    if src_fonts.is_dir() && !same_path(&src_fonts, &dst_fonts) {
        copy_dir_recursive(&src_fonts, &dst_fonts)
            .map_err(|e| AppError::msg(format!("复制插件字体目录失败：{e}")))?;
    }

    let manifest = PluginManifest {
        id: entry.id.to_string(),
        version: entry.version.to_string(),
        exe_name: entry.exe_name.to_string(),
        installed_at_ms: chrono::Utc::now().timestamp_millis(),
        source: "local-import".to_string(),
        repo: Some(entry.repo.to_string()),
    };
    write_manifest(&target_dir, &manifest)?;

    let mut next = state(app).settings();
    let pref = next.plugins.items.entry(entry.id.to_string()).or_default();
    pref.linked_path = None;
    state(app).update_settings(app, next)?;

    let _ = app.emit(events::PLUGINS_CHANGED, ());
    tracing::info!(plugin = entry.id, target = %target_exe.display(), "已导入伴侣插件");
    list(app)
        .into_iter()
        .find(|p| p.id == entry.id)
        .ok_or_else(|| AppError::msg("插件状态刷新失败"))
}

/// 关联本机已有可执行文件（零拷贝，直接在原目录启动，保留原配置与字体）。
pub fn link_local(app: &AppHandle, id: &str, exe_path: &str) -> AppResult<PluginInfo> {
    let entry = require_catalog(id)?;
    let resolved = resolve_source_exe(Path::new(exe_path.trim()), entry.exe_name)?;
    let canonical = std::fs::canonicalize(&resolved).unwrap_or(resolved);
    let cleaned = strip_verbatim_str(&canonical);

    let mut next = state(app).settings();
    let pref = next.plugins.items.entry(entry.id.to_string()).or_default();
    pref.linked_path = Some(cleaned.clone());
    state(app).update_settings(app, next)?;

    let _ = app.emit(events::PLUGINS_CHANGED, ());
    tracing::info!(plugin = entry.id, path = %cleaned, "已关联本机伴侣插件");
    list(app)
        .into_iter()
        .find(|p| p.id == entry.id)
        .ok_or_else(|| AppError::msg("插件状态刷新失败"))
}

/// 启动插件；若已在运行则将已有窗口拉到前台（避免重复多开）。
pub fn launch(app: &AppHandle, id: &str) -> AppResult<PluginInfo> {
    let entry = require_catalog(id)?;
    let pref = state(app).with_settings(|s| s.plugins.items.get(id).cloned().unwrap_or_default());
    let (_, exe_path, _) = resolve_installation(app, entry, &pref);
    let exe = exe_path.ok_or_else(|| AppError::msg("插件尚未安装，请先从 GitHub 下载或关联本地程序"))?;

    if let Some(pid) = current_running_pid(app, entry, Some(&exe)) {
        os::focus_process_window(pid);
        return list(app)
            .into_iter()
            .find(|p| p.id == entry.id)
            .ok_or_else(|| AppError::msg("插件状态刷新失败"));
    }

    let mut cmd = Command::new(&exe);
    if let Some(dir) = exe.parent() {
        cmd.current_dir(dir);
    }
    let st = state(app);
    cmd.env("CLIPFLOW_DATA_DIR", st.paths.root());
    cmd.env("CLIPFLOW_DB_PATH", st.paths.db_file());
    if !entry.companion_args.is_empty() {
        cmd.args(entry.companion_args);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| AppError::msg(format!("启动 {} 失败：{e}", entry.name)))?;
    let pid = child.id();
    state(app).plugins.record_pid(entry.id, pid);
    let _ = app.emit(events::PLUGINS_CHANGED, ());
    tracing::info!(plugin = entry.id, pid, exe = %exe.display(), "已启动伴侣插件");

    let app_handle = app.clone();
    let plugin_id = entry.id.to_string();
    std::thread::Builder::new()
        .name(format!("plugin-wait-{plugin_id}"))
        .spawn(move || {
            let _ = child.wait();
            state(&app_handle).plugins.clear_pid(&plugin_id, Some(pid));
            let _ = app_handle.emit(events::PLUGINS_CHANGED, ());
            tracing::info!(plugin = %plugin_id, pid, "伴侣插件已退出");
        })
        .ok();

    list(app)
        .into_iter()
        .find(|p| p.id == entry.id)
        .ok_or_else(|| AppError::msg("插件状态刷新失败"))
}

/// 停止正在运行的插件（优先发送 `WM_CLOSE` 让其优雅清理托盘图标，超时后强退）。
pub fn stop(app: &AppHandle, id: &str) -> AppResult<PluginInfo> {
    let entry = require_catalog(id)?;
    let pref = state(app).with_settings(|s| s.plugins.items.get(id).cloned().unwrap_or_default());
    let (_, exe_path, _) = resolve_installation(app, entry, &pref);

    if let Some(pid) = current_running_pid(app, entry, exe_path.as_deref()) {
        os::stop_process(pid);
        state(app).plugins.clear_pid(entry.id, Some(pid));
        let _ = app.emit(events::PLUGINS_CHANGED, ());
        tracing::info!(plugin = entry.id, pid, "已停止伴侣插件");
    }

    list(app)
        .into_iter()
        .find(|p| p.id == entry.id)
        .ok_or_else(|| AppError::msg("插件状态刷新失败"))
}

/// 卸载插件（关联模式仅解除关联；托管模式删除程序，可选保留配置与数据）。
pub fn uninstall(app: &AppHandle, id: &str, keep_data: bool) -> AppResult<PluginInfo> {
    let entry = require_catalog(id)?;
    let _ = stop(app, id);

    let pref = state(app).with_settings(|s| s.plugins.items.get(id).cloned().unwrap_or_default());
    let (install_mode, _, _) = resolve_installation(app, entry, &pref);

    if install_mode == "managed" {
        let dir = state(app).paths.plugin_dir(entry.id);
        if keep_data {
            let _ = std::fs::remove_file(dir.join(entry.exe_name));
            let _ = std::fs::remove_file(dir.join("manifest.json"));
            let fonts = dir.join("fonts");
            if fonts.is_dir() {
                let _ = std::fs::remove_dir_all(&fonts);
            }
        } else if dir.is_dir() {
            std::fs::remove_dir_all(&dir)
                .map_err(|e| AppError::msg(format!("删除插件目录失败：{e}")))?;
        }
    }

    let mut next = state(app).settings();
    if let Some(p) = next.plugins.items.get_mut(entry.id) {
        p.linked_path = None;
        p.auto_start = false;
    }
    state(app).update_settings(app, next)?;
    let _ = app.emit(events::PLUGINS_CHANGED, ());
    tracing::info!(plugin = entry.id, install_mode, keep_data, "已卸载/解除关联伴侣插件");

    list(app)
        .into_iter()
        .find(|p| p.id == entry.id)
        .ok_or_else(|| AppError::msg("插件状态刷新失败"))
}

/// 获取插件当前所在目录（供「打开目录」使用）。
pub fn install_dir(app: &AppHandle, id: &str) -> AppResult<PathBuf> {
    let entry = require_catalog(id)?;
    let pref = state(app).with_settings(|s| s.plugins.items.get(id).cloned().unwrap_or_default());
    let (_, exe_path, _) = resolve_installation(app, entry, &pref);
    exe_path
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .ok_or_else(|| AppError::msg("插件尚未安装"))
}

/// ClipFlow 启动就绪后，按用户配置自动拉起开启了「随 ClipFlow 启动」的伴侣插件。
pub fn start(app: &AppHandle) {
    let ui = app.clone();
    std::thread::Builder::new()
        .name("plugins-autostart".into())
        .spawn(move || {
            let prefs = state(&ui).with_settings(|s| s.plugins.items.clone());
            for entry in CATALOG {
                let pref = prefs.get(entry.id).cloned().unwrap_or_default();
                if !pref.auto_start {
                    continue;
                }
                let (_, exe, _) = resolve_installation(&ui, entry, &pref);
                if exe.is_some() {
                    if let Err(err) = launch(&ui, entry.id) {
                        tracing::warn!(plugin = entry.id, "伴侣插件自动启动失败：{err}");
                    }
                }
            }
        })
        .ok();
}

/// ClipFlow 退出时，仅关闭用户明确勾选「退出 ClipFlow 时一并关闭」的伴侣插件。
pub fn shutdown(app: &AppHandle) {
    let prefs = state(app).with_settings(|s| s.plugins.items.clone());
    for entry in CATALOG {
        let pref = prefs.get(entry.id).cloned().unwrap_or_default();
        if pref.stop_on_exit {
            let _ = stop(app, entry.id);
        }
    }
}

fn same_path(a: &Path, b: &Path) -> bool {
    let ca = std::fs::canonicalize(a).unwrap_or_else(|_| a.to_path_buf());
    let cb = std::fs::canonicalize(b).unwrap_or_else(|_| b.to_path_buf());
    #[cfg(target_os = "windows")]
    {
        ca.to_string_lossy().eq_ignore_ascii_case(&cb.to_string_lossy())
    }
    #[cfg(not(target_os = "windows"))]
    {
        ca == cb
    }
}

fn strip_verbatim_str(p: &Path) -> String {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        s.into_owned()
    }
}

#[cfg(target_os = "windows")]
mod os {
    use std::path::Path;
    use std::time::{Duration, Instant};

    use windows::core::{BOOL, PWSTR};
    use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, RECT, STILL_ACTIVE, WPARAM};
    use windows::Win32::System::ProcessStatus::{
        EnumProcesses, GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS,
    };
    use windows::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, QueryFullProcessImageNameW, TerminateProcess,
        PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindowRect, GetWindowThreadProcessId, IsIconic, PostMessageW,
        SetForegroundWindow, ShowWindow, SW_RESTORE, SW_SHOW, WM_CLOSE,
    };

    pub fn is_process_alive(pid: u32) -> bool {
        if pid == 0 {
            return false;
        }
        unsafe {
            let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
                return false;
            };
            let mut code: u32 = 0;
            let alive = GetExitCodeProcess(handle, &mut code).is_ok()
                && code == STILL_ACTIVE.0 as u32;
            let _ = CloseHandle(handle);
            alive
        }
    }

    /// 查询正在运行的伴侣插件的实测工作集内存（字节）。
    pub fn process_working_set_bytes(pid: u32) -> Option<u64> {
        if pid == 0 {
            return None;
        }
        unsafe {
            let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
                return None;
            };
            let mut pmc = PROCESS_MEMORY_COUNTERS {
                cb: std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
                ..Default::default()
            };
            let ok = GetProcessMemoryInfo(handle, &mut pmc, pmc.cb).is_ok();
            let _ = CloseHandle(handle);
            ok.then_some(pmc.WorkingSetSize as u64)
        }
    }

    pub fn find_process_by_exe(target_exe: &Path) -> Option<u32> {
        let target = std::fs::canonicalize(target_exe)
            .ok()
            .map(|p| super::strip_verbatim_str(&p))
            .unwrap_or_else(|| target_exe.to_string_lossy().into_owned());

        let mut pids = vec![0u32; 1024];
        let mut bytes_returned = 0u32;
        unsafe {
            if EnumProcesses(
                pids.as_mut_ptr(),
                (pids.len() * std::mem::size_of::<u32>()) as u32,
                &mut bytes_returned,
            )
            .is_err()
            {
                return None;
            }
        }
        let count = (bytes_returned as usize) / std::mem::size_of::<u32>();
        let mut buf = vec![0u16; 512];
        for &pid in &pids[..count] {
            if pid == 0 {
                continue;
            }
            unsafe {
                let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
                    continue;
                };
                let mut len = buf.len() as u32;
                let ok = QueryFullProcessImageNameW(
                    handle,
                    PROCESS_NAME_WIN32,
                    PWSTR(buf.as_mut_ptr()),
                    &mut len,
                )
                .is_ok();
                let _ = CloseHandle(handle);
                if ok && len > 0 {
                    let path = String::from_utf16_lossy(&buf[..len as usize]);
                    if path.eq_ignore_ascii_case(&target) {
                        return Some(pid);
                    }
                }
            }
        }
        None
    }

    struct EnumTarget {
        pid: u32,
        hwnds: Vec<HWND>,
    }

    unsafe extern "system" fn collect_pid_windows(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let target = &mut *(lparam.0 as *mut EnumTarget);
        let mut win_pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut win_pid));
        if win_pid == target.pid {
            target.hwnds.push(hwnd);
        }
        BOOL(1)
    }

    fn windows_of_pid(pid: u32) -> Vec<HWND> {
        let mut target = EnumTarget {
            pid,
            hwnds: Vec::new(),
        };
        unsafe {
            let _ = EnumWindows(
                Some(collect_pid_windows),
                LPARAM(&mut target as *mut EnumTarget as isize),
            );
        }
        target.hwnds
    }

    /// 聚焦已有插件窗口：只唤起有实际尺寸的主窗（跳过 0×0 隐形托盘辅助窗）。
    pub fn focus_process_window(pid: u32) {
        let hwnds = windows_of_pid(pid);
        for hwnd in hwnds {
            unsafe {
                let mut rect = RECT::default();
                if GetWindowRect(hwnd, &mut rect).is_err() {
                    continue;
                }
                let w = rect.right - rect.left;
                let h = rect.bottom - rect.top;
                if w < 60 || h < 40 {
                    continue;
                }
                if IsIconic(hwnd).as_bool() {
                    let _ = ShowWindow(hwnd, SW_RESTORE);
                } else {
                    let _ = ShowWindow(hwnd, SW_SHOW);
                }
                let _ = SetForegroundWindow(hwnd);
                break;
            }
        }
    }

    /// 先向插件窗口发 `WM_CLOSE` 让其优雅清理托盘并保存配置；超时后再 `TerminateProcess`。
    pub fn stop_process(pid: u32) {
        for hwnd in windows_of_pid(pid) {
            unsafe {
                let _ = PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0));
            }
        }
        let deadline = Instant::now() + Duration::from_millis(1200);
        while Instant::now() < deadline {
            if !is_process_alive(pid) {
                return;
            }
            std::thread::sleep(Duration::from_millis(60));
        }
        unsafe {
            if let Ok(handle) = OpenProcess(PROCESS_TERMINATE, false, pid) {
                let _ = TerminateProcess(handle, 0);
                let _ = CloseHandle(handle);
            }
        }
    }
}

#[cfg(not(target_os = "windows"))]
mod os {
    use std::path::Path;

    pub fn is_process_alive(_pid: u32) -> bool {
        false
    }

    pub fn process_working_set_bytes(_pid: u32) -> Option<u64> {
        None
    }

    pub fn find_process_by_exe(_target_exe: &Path) -> Option<u32> {
        None
    }

    pub fn focus_process_window(_pid: u32) {}

    pub fn stop_process(_pid: u32) {}
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::DeflateEncoder;
    use flate2::Compression;

    fn build_test_zip(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut out = Vec::new();
        let mut central = Vec::new();

        for &(name, content) in files {
            let local_offset = out.len() as u32;
            let crc = crc32fast::hash(content);
            let mut enc = DeflateEncoder::new(Vec::new(), Compression::default());
            enc.write_all(content).unwrap();
            let comp = enc.finish().unwrap();
            let name_bytes = name.as_bytes();

            // Local file header
            out.extend_from_slice(&[0x50, 0x4b, 0x03, 0x04]);
            out.extend_from_slice(&20u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&8u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&crc.to_le_bytes());
            out.extend_from_slice(&(comp.len() as u32).to_le_bytes());
            out.extend_from_slice(&(content.len() as u32).to_le_bytes());
            out.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(name_bytes);
            out.extend_from_slice(&comp);

            // Central directory header
            central.extend_from_slice(&[0x50, 0x4b, 0x01, 0x02]);
            central.extend_from_slice(&20u16.to_le_bytes());
            central.extend_from_slice(&20u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&8u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&crc.to_le_bytes());
            central.extend_from_slice(&(comp.len() as u32).to_le_bytes());
            central.extend_from_slice(&(content.len() as u32).to_le_bytes());
            central.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u32.to_le_bytes());
            central.extend_from_slice(&local_offset.to_le_bytes());
            central.extend_from_slice(name_bytes);
        }

        let cd_offset = out.len() as u32;
        let cd_size = central.len() as u32;
        out.extend_from_slice(&central);

        // End of central directory
        out.extend_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&(files.len() as u16).to_le_bytes());
        out.extend_from_slice(&(files.len() as u16).to_le_bytes());
        out.extend_from_slice(&cd_size.to_le_bytes());
        out.extend_from_slice(&cd_offset.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out
    }

    #[test]
    fn catalog_contains_ftop_win_with_github_repo() {
        let entry = catalog_entry("ftop-win").expect("ftop-win should exist in catalog");
        assert_eq!(entry.repo, "hoangmaituan882-hue/ftop-win");
        assert_eq!(entry.exe_name, "ftop-win.exe");
        assert_eq!(entry.memory_footprint, "~15–24 MB");
    }

    #[test]
    fn plugin_id_validation_rejects_traversal() {
        assert!(is_safe_plugin_id("ftop-win"));
        assert!(is_safe_plugin_id("linkdrop_v2"));
        assert!(!is_safe_plugin_id(""));
        assert!(!is_safe_plugin_id("../escape"));
        assert!(!is_safe_plugin_id("a/b"));
        assert!(!is_safe_plugin_id("A-Upper"));
    }

    #[test]
    fn sha256_digest_parsing_handles_prefix() {
        let hex = "6e8d5ae213893fcb99bb0f5a35ff1ec923acf165ffbd408a21b6c9585ec78b47";
        assert_eq!(
            parse_sha256_digest(Some(&format!("sha256:{hex}"))).as_deref(),
            Some(hex)
        );
        assert_eq!(parse_sha256_digest(Some("short")), None);
    }

    #[test]
    fn extract_zip_safe_unpacks_and_preserves_existing_config() {
        let dir = std::env::temp_dir().join(format!(
            "clipflow-plugin-zip-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("config.json"), b"{\"user\":true}").unwrap();

        let zip_bytes = build_test_zip(&[
            ("ftop-win.exe", b"MZ-FAKE-BINARY"),
            ("config.json", b"{\"default\":true}"),
            ("fonts/Yozai.ttf", b"FONT-DATA"),
        ]);
        let zip_file = dir.join("pkg.zip");
        std::fs::write(&zip_file, &zip_bytes).unwrap();

        extract_zip_safe(&zip_file, &dir).unwrap();
        assert_eq!(std::fs::read(dir.join("ftop-win.exe")).unwrap(), b"MZ-FAKE-BINARY");
        assert_eq!(std::fs::read(dir.join("fonts/Yozai.ttf")).unwrap(), b"FONT-DATA");
        // 用户原有 config.json 不被覆盖
        assert_eq!(std::fs::read(dir.join("config.json")).unwrap(), b"{\"user\":true}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn extract_zip_safe_rejects_zip_slip() {
        let dir = std::env::temp_dir().join(format!(
            "clipflow-plugin-slip-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let zip_bytes = build_test_zip(&[("../evil.txt", b"bad")]);
        let zip_file = dir.join("evil.zip");
        std::fs::write(&zip_file, &zip_bytes).unwrap();

        assert!(extract_zip_safe(&zip_file, &dir).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
