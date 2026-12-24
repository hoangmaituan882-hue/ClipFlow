//! 灵动岛天气数据源、定位、城市搜索与本地磁盘缓存。
//!
//! 多源路由、小米天气 + 中国天气网格点融合、Open-Meteo 降级与中英文城市搜索策略参考自
//! MoFeng2223/BrimDeck（Apache-2.0）：
//! - 中国大陆地点（9 位中国天气网区县编码 `101...` 或坐标反查命中 `weathercn:*`）：
//!   默认走小米天气公开接口（实况、15 天逐日、昨日高低、23 小时逐时与降水概率、国标 AQI、
//!   官方预警、2 小时 5 分钟降水条），并按经纬度叠加中国天气网网格点实况（温度、湿度、风、
//!   天气代码，体感按差值平移），失败自动暂停 30 分钟并无缝降级到 Open-Meteo。
//! - 海外 / 港澳台或降级期间：走免费免 Key 的 Open-Meteo（实况 + 逐小时 + 14 天 + AQI）。
//! - 严格遵循离线模式与系统/自定义代理设置，磁盘原子缓存（15 分钟 TTL），仅开启收起态天气
//!   且启用天气组件时才按 20 分钟低频后台刷新，其余情况后台零网络开销。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::LazyLock;
use std::time::Duration;

use chrono::{DateTime, Datelike, Duration as ChronoDuration, FixedOffset, NaiveDate, NaiveDateTime, Utc};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter};
use tokio::sync::Mutex as AsyncMutex;

use crate::error::{AppError, AppResult};
use crate::events;
use crate::net::{self, Purpose};
use crate::settings::WeatherCity;
use crate::state::state;

const XIAOMI_BASE: &str = "https://weatherapi.market.xiaomi.com/wtr-v3/";
const XIAOMI_FIXED: &str =
    "appKey=weather20151024&sign=zUFJoAR2ZVrDy1vF3D07&isGlobal=false&locale=zh_cn";
const WEATHER_CN_REFERER: &str = "https://www.weather.com.cn/";
const WEATHER_CN_MOBILE_REFERER: &str = "https://m.weather.com.cn/";

const SNAPSHOT_TTL_MS: i64 = 15 * 60 * 1000;
const AUTO_LOC_TTL_MS: i64 = 6 * 3600 * 1000;
const XIAOMI_PAUSE_MS: i64 = 30 * 60 * 1000;
const MAX_CACHED_SITES: usize = 16;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WeatherPlace {
    pub name: String,
    pub subtitle: String,
    pub city: WeatherCity,
    /// `city` | `county` | `street` | `town` | `abroad`
    pub kind: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WeatherHourPoint {
    /// 城市当地时间 `yyyy-MM-ddTHH:00`
    pub time: String,
    pub temperature: Option<f64>,
    pub feels_like: Option<f64>,
    /// 统一 WMO 天气代码
    pub code: Option<i32>,
    pub rain_prob: Option<i32>,
    pub precip_mm: Option<f64>,
    pub wind_kmh: Option<f64>,
    pub wind_dir_deg: Option<f64>,
    pub humidity: Option<i32>,
    pub uv: Option<f64>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WeatherDayPoint {
    /// `yyyy-MM-dd`
    pub date: String,
    pub code: Option<i32>,
    pub night_code: Option<i32>,
    pub high_c: Option<f64>,
    pub low_c: Option<f64>,
    pub rain_prob: Option<i32>,
    /// 城市当地时间 `yyyy-MM-ddTHH:mm`
    pub sunrise: Option<String>,
    pub sunset: Option<String>,
    pub uv_max: Option<f64>,
    pub wind_max_kmh: Option<f64>,
    pub wind_dir_deg: Option<f64>,
    pub humidity: Option<i32>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WeatherMinutePoint {
    /// ISO8601 时间戳（含时区偏移或本地时间）
    pub time: String,
    /// 该时间片内的累计降水量（毫米）
    pub precip: f64,
    pub span_minutes: i32,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WeatherAir {
    pub aqi: Option<i32>,
    /// `cn-mee` | `us-aqi`
    pub standard: String,
    /// 1（优）..= 6（严重）
    pub level: i32,
    pub pm25: Option<i32>,
    pub pm10: Option<i32>,
    pub primary: Option<String>,
    pub advice: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WeatherWarning {
    pub id: String,
    pub title: String,
    /// `blue` | `yellow` | `orange` | `red`
    pub level: String,
    pub text: String,
    pub instruction: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WeatherSnapshot {
    pub city: WeatherCity,
    pub is_auto: bool,
    pub display_name: String,
    pub display_parent: String,
    pub time_zone: String,
    pub utc_offset_secs: i32,
    pub fetched_at_ms: i64,
    pub source_id: String,
    pub source_name: String,
    pub stale: bool,
    pub offline_error: Option<String>,
    pub temperature: Option<f64>,
    pub feels_like: Option<f64>,
    pub humidity: Option<i32>,
    pub weather_code: Option<i32>,
    pub is_day: bool,
    pub wind_kmh: Option<f64>,
    pub wind_dir_deg: Option<f64>,
    pub wind_dir: Option<String>,
    pub wind_scale: Option<i32>,
    pub pressure_hpa: Option<f64>,
    pub visibility_km: Option<f64>,
    pub uv: Option<f64>,
    pub summary: Option<String>,
    pub minute_summary: Option<String>,
    pub minutes: Vec<WeatherMinutePoint>,
    pub hours: Vec<WeatherHourPoint>,
    pub days: Vec<WeatherDayPoint>,
    pub air: Option<WeatherAir>,
    pub warnings: Vec<WeatherWarning>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WeatherAlertPayload {
    /// `rain` | `warning`
    pub kind: String,
    /// `blue` | `yellow` | `orange` | `red`
    pub level: String,
    pub title: String,
    pub body: String,
    pub city: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct DiskCache {
    auto_city: Option<WeatherCity>,
    auto_located_at_ms: i64,
    /// site_key -> weathercn:xxx or accu:xxx
    xiaomi_keys: HashMap<String, String>,
    /// site_key -> pause until unix ms
    xiaomi_paused_until: HashMap<String, i64>,
    /// site_key -> latest WeatherSnapshot
    snapshots: HashMap<String, WeatherSnapshot>,
    /// 已查验过历史预警的地点集合（首次查看某城市时不轰炸已生效旧预警）
    alerted_places: HashSet<String>,
    /// 已弹出过的预警 key -> 过期时间（Unix ms）
    alerted_warnings: HashMap<String, i64>,
    /// 当前降水过程已提醒过的地点集合（待未来 2 小时转干后重置）
    alerted_rain_places: HashSet<String>,
}

struct RuntimeStore {
    loaded_from: Option<PathBuf>,
    cache: DiskCache,
}

static STORE: LazyLock<Mutex<RuntimeStore>> = LazyLock::new(|| {
    Mutex::new(RuntimeStore {
        loaded_from: None,
        cache: DiskCache::default(),
    })
});
static LATEST_SNAPSHOT: Mutex<Option<WeatherSnapshot>> = Mutex::new(None);
static FETCH_LOCK: std::sync::OnceLock<AsyncMutex<()>> = std::sync::OnceLock::new();
static POLL_STARTED: AtomicBool = AtomicBool::new(false);
static WEATHER_WAKE: LazyLock<tokio::sync::Notify> = LazyLock::new(tokio::sync::Notify::new);

fn selected_city_from_settings(app: &AppHandle) -> Option<WeatherCity> {
    let st = state(app);
    let s = st.settings.read();
    let idx = s.island.weather_selected;
    if idx >= 0 {
        s.island.weather_cities.get(idx as usize).cloned()
    } else {
        None
    }
}

/// 按当前选中城市（或自动定位城市）返回本地磁盘/内存缓存中的天气快照（零网络开销，供原生灵动岛静息药丸渲染）。
pub fn latest_snapshot(app: &AppHandle, selected_city: Option<&WeatherCity>) -> Option<WeatherSnapshot> {
    ensure_loaded(&cache_path(app));
    if let Some(city) = selected_city {
        let key = site_key(city);
        if let Some(snap) = STORE.lock().cache.snapshots.get(&key).cloned() {
            return Some(snap);
        }
        return LATEST_SNAPSHOT
            .lock()
            .as_ref()
            .filter(|snap| site_key(&snap.city) == key)
            .cloned();
    }
    let guard = STORE.lock();
    if let Some(auto_city) = guard.cache.auto_city.as_ref() {
        let key = site_key(auto_city);
        if let Some(snap) = guard.cache.snapshots.get(&key).cloned() {
            return Some(snap);
        }
    }
    let fallback = guard
        .cache
        .snapshots
        .values()
        .max_by_key(|s| s.fetched_at_ms)
        .cloned();
    drop(guard);
    LATEST_SNAPSHOT.lock().clone().or(fallback)
}

fn record_latest_snapshot(snap: &WeatherSnapshot) {
    *LATEST_SNAPSHOT.lock() = Some(snap.clone());
}

/// 灵动岛或天气设置变更时唤醒休眠中的天气后台任务，使其立即重新评估启停策略。
pub fn notify_reconfigured() {
    WEATHER_WAKE.notify_one();
}

fn fetch_lock() -> &'static AsyncMutex<()> {
    FETCH_LOCK.get_or_init(|| AsyncMutex::new(()))
}

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

fn cache_path(app: &AppHandle) -> PathBuf {
    state(app).paths.abs("weather-cache.json")
}

fn ensure_loaded(path: &Path) {
    let mut guard = STORE.lock();
    if guard.loaded_from.as_deref() == Some(path) {
        return;
    }
    guard.loaded_from = Some(path.to_path_buf());
    if let Ok(raw) = std::fs::read_to_string(path) {
        if let Ok(parsed) = serde_json::from_str::<DiskCache>(&raw) {
            let newest = parsed
                .snapshots
                .values()
                .max_by_key(|s| s.fetched_at_ms)
                .cloned();
            guard.cache = parsed;
            drop(guard);
            if let Some(snap) = newest {
                let mut slot = LATEST_SNAPSHOT.lock();
                if slot.is_none() {
                    *slot = Some(snap);
                }
            }
        }
    }
}

fn save_cache(path: &Path) {
    let json = {
        let mut guard = STORE.lock();
        if guard.cache.snapshots.len() > MAX_CACHED_SITES {
            let mut entries: Vec<(String, i64)> = guard
                .cache
                .snapshots
                .iter()
                .map(|(k, v)| (k.clone(), v.fetched_at_ms))
                .collect();
            entries.sort_by(|a, b| b.1.cmp(&a.1));
            let keep: HashSet<String> = entries
                .into_iter()
                .take(MAX_CACHED_SITES)
                .map(|(k, _)| k)
                .collect();
            guard.cache.snapshots.retain(|k, _| keep.contains(k));
        }
        serde_json::to_vec(&guard.cache).ok()
    };
    let Some(bytes) = json else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, &bytes).is_ok() {
        let _ = std::fs::rename(&tmp, path);
    }
}

fn site_key(city: &WeatherCity) -> String {
    if is_cn_county_id(&city.location_id) {
        format!("id:{}", city.location_id)
    } else {
        format!("{:.2},{:.2}", city.latitude, city.longitude)
    }
}

fn coord_key(lat: f64, lon: f64) -> String {
    format!("{lat:.2},{lon:.2}")
}

fn is_cn_county_id(id: &str) -> bool {
    id.len() == 9 && id.starts_with("101") && id.bytes().all(|b| b.is_ascii_digit())
}

fn has_cjk(text: &str) -> bool {
    text.chars().any(|c| ('\u{3400}'..='\u{9FFF}').contains(&c))
}

/// 拆分完整层级地名（例如「五常街道 · 余杭区 · 杭州市 · 浙江省 · 中国」→ `("五常街道", "余杭区")`）。
pub fn split_place_names(full: &str) -> (String, String) {
    let levels: Vec<&str> = full
        .split('·')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if levels.is_empty() {
        return (String::new(), String::new());
    }
    let name = levels[0];
    let limit = levels.len().saturating_sub(1);
    for &lvl in levels.iter().skip(1).take(limit.saturating_sub(1).max(1)) {
        if lvl.eq_ignore_ascii_case("中国")
            || lvl.eq_ignore_ascii_case("China")
            || lvl.eq_ignore_ascii_case(name)
        {
            continue;
        }
        if !lvl.to_lowercase().starts_with(&name.to_lowercase()) {
            return (name.to_string(), lvl.to_string());
        }
    }
    (name.to_string(), String::new())
}

fn full_province_name(name: &str) -> String {
    let t = name.trim();
    if t.is_empty()
        || !has_cjk(t)
        || t.ends_with('省')
        || t.ends_with("自治区")
        || t.ends_with("行政区")
        || t.ends_with('市')
    {
        return t.to_string();
    }
    match t {
        "北京" | "天津" | "上海" | "重庆" => format!("{t}市"),
        "内蒙古" => "内蒙古自治区".into(),
        "广西" => "广西壮族自治区".into(),
        "西藏" => "西藏自治区".into(),
        "宁夏" => "宁夏回族自治区".into(),
        "新疆" => "新疆维吾尔自治区".into(),
        "香港" | "澳门" => format!("{t}特别行政区"),
        _ => format!("{t}省"),
    }
}

/// 启动低功耗后台天气刷新线程：仅当灵动岛开启且启用了收起态温度、降雨提醒或气象预警任一项时每 15 分钟检查一次；
/// 关闭时通过 `tokio::sync::Notify` 无限期挂起，零定时唤醒。
pub fn start(app: &AppHandle) {
    if POLL_STARTED
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        WEATHER_WAKE.notify_one();
        return;
    }
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        // 尽早加载本地磁盘天气缓存，确保冷启动原生灵动岛即可读取上次天气
        ensure_loaded(&cache_path(&handle));
        let chosen = selected_city_from_settings(&handle);
        if latest_snapshot(&handle, chosen.as_ref()).is_some() {
            crate::island::refresh_native_island_pill(&handle);
        }
        // 启动后稍等 3 秒再做首帧静默刷新，不抢启动冷帧
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(3)) => {}
            _ = WEATHER_WAKE.notified() => {}
        }
        loop {
            let (feature_enabled, offline_mode) = {
                let st = state(&handle);
                let s = st.settings.read();
                let feat = s.island.enabled
                    && (s.island.weather_compact
                        || s.island.weather_rain_alerts
                        || s.island.weather_warnings)
                    && s.island.widgets.iter().any(|w| w == "weather");
                (feat, s.general.offline_mode)
            };
            if !feature_enabled || offline_mode {
                WEATHER_WAKE.notified().await;
                continue;
            }
            if let Ok(snap) = get_weather(&handle, false).await {
                let _ = handle.emit_to(super::WINDOW, events::ISLAND_WEATHER, &snap);
            }
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(15 * 60)) => {}
                _ = WEATHER_WAKE.notified() => {}
            }
        }
    });
}

/// 获取当前选中城市（或自动定位城市）的天气快照。
/// - `force = false`：命中 15 分钟内本地缓存时零网络开销直接返回；
/// - 网络失败或离线模式时，若已有本地旧缓存则自动返回并标注 `stale = true`。
pub async fn get_weather(app: &AppHandle, force: bool) -> AppResult<WeatherSnapshot> {
    let path = cache_path(app);
    ensure_loaded(&path);

    let (offline, selected_city, is_auto) = {
        let st = state(app);
        let s = st.settings.read();
        let idx = s.island.weather_selected;
        let chosen = if idx >= 0 {
            s.island.weather_cities.get(idx as usize).cloned()
        } else {
            None
        };
        (s.general.offline_mode, chosen.clone(), chosen.is_none())
    };

    // 非强制刷新且已有新鲜缓存：快速返回（不争抢 fetch 锁）
    if !force {
        if let Some(ref city) = selected_city {
            let key = site_key(city);
            if let Some(mut snap) = cached_snapshot(&key) {
                let age = now_ms() - snap.fetched_at_ms;
                if offline || age < SNAPSHOT_TTL_MS {
                    snap.is_auto = false;
                    snap.stale = offline && age >= SNAPSHOT_TTL_MS;
                    if offline {
                        snap.offline_error = Some("offline".into());
                    }
                    record_latest_snapshot(&snap);
                    return Ok(snap);
                }
            }
        } else if let Some(auto_city) = cached_auto_city(offline) {
            let key = site_key(&auto_city);
            if let Some(mut snap) = cached_snapshot(&key) {
                let age = now_ms() - snap.fetched_at_ms;
                if offline || age < SNAPSHOT_TTL_MS {
                    snap.is_auto = true;
                    snap.stale = offline && age >= SNAPSHOT_TTL_MS;
                    if offline {
                        snap.offline_error = Some("offline".into());
                    }
                    record_latest_snapshot(&snap);
                    return Ok(snap);
                }
            }
        }
    }

    let _guard = fetch_lock().lock().await;

    // 拿到锁后二次检查，防止并发重复请求
    let city = match selected_city {
        Some(c) => c,
        None => {
            if offline {
                if let Some(c) = cached_auto_city(true) {
                    c
                } else {
                    return Err(AppError::msg("离线模式下无法自动定位城市"));
                }
            } else {
                resolve_auto_city(app, force).await?
            }
        }
    };

    let key = site_key(&city);
    if !force {
        if let Some(mut snap) = cached_snapshot(&key) {
            let age = now_ms() - snap.fetched_at_ms;
            if offline || age < SNAPSHOT_TTL_MS {
                snap.is_auto = is_auto;
                snap.stale = offline && age >= SNAPSHOT_TTL_MS;
                record_latest_snapshot(&snap);
                return Ok(snap);
            }
        }
    }

    if offline {
        if let Some(mut old) = cached_snapshot(&key) {
            old.is_auto = is_auto;
            old.stale = true;
            old.offline_error = Some("offline".into());
            record_latest_snapshot(&old);
            return Ok(old);
        }
        return Err(AppError::msg("已开启离线模式，暂无天气缓存"));
    }

    match fetch_city_weather(app, &city, is_auto).await {
        Ok(snap) => {
            record_latest_snapshot(&snap);
            let alerts = {
                let (want_rain, want_warn) = {
                    let st = state(app);
                    let s = st.settings.read();
                    (
                        s.island.enabled && s.island.weather_rain_alerts,
                        s.island.enabled && s.island.weather_warnings,
                    )
                };
                let mut st = STORE.lock();
                st.cache.snapshots.insert(key.clone(), snap.clone());
                collect_new_alerts(&mut st.cache, &key, &snap, now_ms(), want_rain, want_warn)
            };
            save_cache(&path);
            let _ = app.emit_to(super::WINDOW, events::ISLAND_WEATHER, &snap);
            for alert in alerts {
                let _ = app.emit_to(super::WINDOW, events::ISLAND_WEATHER_ALERT, &alert);
            }
            Ok(snap)
        }
        Err(err) => {
            if let Some(mut old) = cached_snapshot(&key) {
                old.is_auto = is_auto;
                old.stale = true;
                old.offline_error = Some(err.to_string());
                return Ok(old);
            }
            Err(err)
        }
    }
}

fn cached_snapshot(key: &str) -> Option<WeatherSnapshot> {
    STORE.lock().cache.snapshots.get(key).cloned()
}

fn cached_auto_city(allow_expired: bool) -> Option<WeatherCity> {
    let guard = STORE.lock();
    let city = guard.cache.auto_city.clone()?;
    if allow_expired || (now_ms() - guard.cache.auto_located_at_ms) < AUTO_LOC_TTL_MS {
        Some(city)
    } else {
        None
    }
}

/// 按 IP 自动定位所在城市：优先中国天气网 IP 库（国内直连极快且准确），失败退回 `ipwho.is`。
async fn resolve_auto_city(app: &AppHandle, force: bool) -> AppResult<WeatherCity> {
    if !force {
        if let Some(city) = cached_auto_city(false) {
            return Ok(city);
        }
    }

    let client = net::client(app, Purpose::Update);
    let mut located: Option<WeatherCity> = None;

    // 1. 中国天气网 IP 定位（返回 9 位区县 ID 与省/市/区县）
    if let Ok(resp) = client
        .get("https://wgeo.weather.com.cn/ip/")
        .header(reqwest::header::REFERER, WEATHER_CN_REFERER)
        .timeout(Duration::from_secs(5))
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(body) = resp.text().await {
                if let Some((code, prov, city_name, county)) = parse_weathercn_ip(&body) {
                    // 用小米城市搜索补齐经纬度与完整行政层级
                    let query = if !county.is_empty() { &county } else { &city_name };
                    let mut best_lat = 0.0;
                    let mut best_lon = 0.0;
                    let mut full_name = build_cn_full_name(&county, &city_name, &prov);
                    if let Ok(places) = search_xiaomi(&client, query, false).await {
                        if let Some(hit) = places
                            .iter()
                            .find(|p| p.city.location_id == code)
                            .or_else(|| {
                                places.iter().find(|p| {
                                    p.city.country_code == "CN"
                                        && (p.name.contains(query) || p.city.name.contains(&city_name))
                                })
                            })
                        {
                            best_lat = hit.city.latitude;
                            best_lon = hit.city.longitude;
                            full_name = hit.city.name.clone();
                        }
                    }
                    located = Some(WeatherCity {
                        name: full_name,
                        latitude: best_lat,
                        longitude: best_lon,
                        location_id: code,
                        country_code: "CN".into(),
                        time_zone: "Asia/Shanghai".into(),
                    });
                }
            }
        }
    }

    // 2. 全球 IP 定位兜底（ipwho.is）
    if located.is_none() {
        if let Ok(resp) = client
            .get("https://ipwho.is/?lang=en")
            .timeout(Duration::from_secs(7))
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(val) = resp.json::<Value>().await {
                    if val.get("success").and_then(Value::as_bool).unwrap_or(false) {
                        let lat = val.get("latitude").and_then(Value::as_f64);
                        let lon = val.get("longitude").and_then(Value::as_f64);
                        if let (Some(lat), Some(lon)) = (lat, lon) {
                            let cc = json_str(&val, "country_code").unwrap_or_default();
                            let tz = val
                                .get("timezone")
                                .and_then(|t| json_str(t, "id"))
                                .unwrap_or_default();
                            let city_n = json_str(&val, "city").unwrap_or_default();
                            let region = json_str(&val, "region").unwrap_or_default();
                            let country = json_str(&val, "country").unwrap_or_default();
                            let mut name_parts = Vec::new();
                            if !city_n.is_empty() {
                                name_parts.push(city_n);
                            }
                            if !region.is_empty()
                                && !name_parts.iter().any(|x| x.eq_ignore_ascii_case(&region))
                            {
                                name_parts.push(region);
                            }
                            if !country.is_empty() {
                                name_parts.push(country);
                            }
                            let mut candidate = WeatherCity {
                                name: name_parts.join(" · "),
                                latitude: lat,
                                longitude: lon,
                                location_id: String::new(),
                                country_code: cc.clone(),
                                time_zone: tz,
                            };
                            // 若落在国内，顺带反查小米中文区县名与 weathercn 编号
                            if cc.eq_ignore_ascii_case("CN") {
                                if let Some(rev) = reverse_xiaomi(&client, lat, lon).await {
                                    candidate.name = rev.city.name;
                                    candidate.location_id = rev.city.location_id;
                                    candidate.time_zone = "Asia/Shanghai".into();
                                }
                            }
                            located = Some(candidate);
                        }
                    }
                }
            }
        }
    }

    if let Some(city) = located {
        {
            let mut st = STORE.lock();
            st.cache.auto_city = Some(city.clone());
            st.cache.auto_located_at_ms = now_ms();
        }
        save_cache(&cache_path(app));
        return Ok(city);
    }

    if let Some(old) = cached_auto_city(true) {
        return Ok(old);
    }
    Err(AppError::msg("无法自动定位当前城市，请手动搜索选择"))
}

fn build_cn_full_name(county: &str, city: &str, prov: &str) -> String {
    let mut parts = Vec::new();
    let p_full = full_province_name(prov);
    if !county.is_empty() {
        parts.push(county.to_string());
    }
    if !city.is_empty() && city != county {
        parts.push(city.to_string());
    }
    if !p_full.is_empty() && !parts.iter().any(|x| x == &p_full || p_full.starts_with(x.as_str())) {
        parts.push(p_full);
    }
    parts.push("中国".into());
    parts.join(" · ")
}

/// 城市搜索（支持中文街道/区县/城市与英文全球城市）。
pub async fn search_cities(app: &AppHandle, query: &str) -> AppResult<Vec<WeatherPlace>> {
    let q = query.trim();
    if q.is_empty() {
        return Ok(Vec::new());
    }
    {
        let st = state(app);
        if st.settings.read().general.offline_mode {
            return Err(AppError::msg("离线模式下无法搜索城市"));
        }
    }
    let client = net::client(app, Purpose::Update);
    let mut results = Vec::new();
    let mut seen = HashSet::new();

    if has_cjk(q) {
        let (xm_res, cn_res) = tokio::join!(
            search_xiaomi(&client, q, false),
            search_weathercn_towns(&client, q),
        );
        let xm_places = xm_res.unwrap_or_default();
        // 建立区县编码 -> 坐标映射，方便给中国天气网搜出的乡镇/街道补齐经纬度
        let mut county_coords: HashMap<String, (f64, f64)> = HashMap::new();
        for p in &xm_places {
            if !p.city.location_id.is_empty() {
                county_coords.insert(p.city.location_id.clone(), (p.city.latitude, p.city.longitude));
            }
            let dedup_key = format!("{}|{}", p.name, p.subtitle);
            if seen.insert(dedup_key) {
                results.push(p.clone());
            }
        }
        // 补入街道 / 乡镇结果（若小米搜索已含对应区县坐标则直接附坐标；否则用区县名查一次）
        let towns = cn_res.unwrap_or_default();
        for (mut place, county_name) in towns.into_iter().take(6) {
            let dedup_key = format!("{}|{}", place.name, place.subtitle);
            if !seen.insert(dedup_key) {
                continue;
            }
            if let Some(&(lat, lon)) = county_coords.get(&place.city.location_id) {
                place.city.latitude = lat;
                place.city.longitude = lon;
                results.push(place);
            } else if !county_name.is_empty() && results.len() < 10 {
                if let Ok(extra) = search_xiaomi(&client, &county_name, false).await {
                    if let Some(hit) = extra
                        .iter()
                        .find(|h| h.city.location_id == place.city.location_id)
                        .or_else(|| extra.first())
                    {
                        county_coords.insert(
                            place.city.location_id.clone(),
                            (hit.city.latitude, hit.city.longitude),
                        );
                        place.city.latitude = hit.city.latitude;
                        place.city.longitude = hit.city.longitude;
                        results.push(place);
                    }
                }
            }
        }
    } else {
        // 英文 / 拉丁文：优先 Open-Meteo 全球地名搜索
        if let Ok(om) = search_open_meteo(&client, q).await {
            for p in om {
                let dedup_key = format!("{}|{}", p.name.to_lowercase(), p.subtitle.to_lowercase());
                if seen.insert(dedup_key) {
                    results.push(p);
                }
            }
        }
        if results.is_empty() {
            if let Ok(xm) = search_xiaomi(&client, q, true).await {
                for p in xm {
                    let dedup_key =
                        format!("{}|{}", p.name.to_lowercase(), p.subtitle.to_lowercase());
                    if seen.insert(dedup_key) {
                        results.push(p);
                    }
                }
            }
        }
    }

    results.truncate(12);
    Ok(results)
}

async fn search_xiaomi(
    client: &reqwest::Client,
    query: &str,
    english: bool,
) -> AppResult<Vec<WeatherPlace>> {
    let url = format!("{XIAOMI_BASE}location/city/search");
    let locale = if english { "en_us" } else { "zh_cn" };
    let resp = client
        .get(&url)
        .query(&[("name", query), ("locale", locale)])
        .timeout(Duration::from_secs(7))
        .send()
        .await
        .map_err(|e| AppError::msg(e.to_string()))?;
    if !resp.status().is_success() {
        return Ok(Vec::new());
    }
    let body = resp.text().await.unwrap_or_default();
    Ok(parse_xiaomi_places(&body))
}

async fn reverse_xiaomi(client: &reqwest::Client, lat: f64, lon: f64) -> Option<WeatherPlace> {
    let url = format!(
        "{XIAOMI_BASE}location/city/geo?latitude={lat:.4}&longitude={lon:.4}&locale=zh_cn"
    );
    let resp = client
        .get(&url)
        .timeout(Duration::from_secs(6))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body = resp.text().await.ok()?;
    parse_xiaomi_places(&body).into_iter().next()
}

async fn search_weathercn_towns(
    client: &reqwest::Client,
    query: &str,
) -> AppResult<Vec<(WeatherPlace, String)>> {
    let resp = client
        .get("https://toy1.weather.com.cn/search")
        .query(&[("cityname", query)])
        .header(reqwest::header::REFERER, WEATHER_CN_REFERER)
        .timeout(Duration::from_secs(6))
        .send()
        .await
        .map_err(|e| AppError::msg(e.to_string()))?;
    if !resp.status().is_success() {
        return Ok(Vec::new());
    }
    let body = resp.text().await.unwrap_or_default();
    Ok(parse_weathercn_towns(&body))
}

async fn search_open_meteo(client: &reqwest::Client, query: &str) -> AppResult<Vec<WeatherPlace>> {
    let resp = client
        .get("https://geocoding-api.open-meteo.com/v1/search")
        .query(&[
            ("count", "10"),
            ("format", "json"),
            ("language", "en"),
            ("name", query),
        ])
        .timeout(Duration::from_secs(7))
        .send()
        .await
        .map_err(|e| AppError::msg(e.to_string()))?;
    if !resp.status().is_success() {
        return Ok(Vec::new());
    }
    let body = resp.text().await.unwrap_or_default();
    Ok(parse_open_meteo_places(&body))
}

/* ───────────────────────── 智能多源拉取 ───────────────────────── */

async fn fetch_city_weather(
    app: &AppHandle,
    city: &WeatherCity,
    is_auto: bool,
) -> AppResult<WeatherSnapshot> {
    let client = net::client(app, Purpose::Update);
    let sk = site_key(city);

    let xiaomi_paused = {
        let st = STORE.lock();
        st.cache
            .xiaomi_paused_until
            .get(&sk)
            .is_some_and(|&until| until > now_ms())
    };

    if !xiaomi_paused {
        if let Some(xm_key) = resolve_xiaomi_key(&client, city).await {
            if xm_key.starts_with("weathercn:") {
                match fetch_xiaomi(&client, city, &xm_key, is_auto).await {
                    Ok(snap) => return Ok(snap),
                    Err(err) => {
                        tracing::warn!("小米天气拉取失败，暂时降级到 Open-Meteo：{err}");
                        let mut st = STORE.lock();
                        st.cache
                            .xiaomi_paused_until
                            .insert(sk.clone(), now_ms() + XIAOMI_PAUSE_MS);
                    }
                }
            }
        }
    }

    fetch_open_meteo(&client, city, is_auto).await
}

async fn resolve_xiaomi_key(client: &reqwest::Client, city: &WeatherCity) -> Option<String> {
    if is_cn_county_id(&city.location_id) {
        return Some(format!("weathercn:{}", city.location_id));
    }
    let cc = city.country_code.to_uppercase();
    if !cc.is_empty() && !matches!(cc.as_str(), "CN" | "HK" | "MO" | "TW") {
        return None;
    }
    if city.latitude == 0.0 && city.longitude == 0.0 {
        return None;
    }
    let ck = coord_key(city.latitude, city.longitude);
    if let Some(known) = STORE.lock().cache.xiaomi_keys.get(&ck).cloned() {
        return (!known.is_empty()).then_some(known);
    }
    let url = format!(
        "{XIAOMI_BASE}location/city/geo?latitude={:.4}&longitude={:.4}&locale=zh_cn",
        city.latitude, city.longitude
    );
    let key = match client.get(&url).timeout(Duration::from_secs(6)).send().await {
        Ok(resp) if resp.status().is_success() => resp
            .json::<Value>()
            .await
            .ok()
            .and_then(|v| {
                v.as_array()?.iter().find_map(|item| {
                    json_str(item, "locationKey")
                        .or_else(|| json_str(item, "key"))
                        .filter(|s| !s.is_empty())
                })
            })
            .unwrap_or_default(),
        _ => return None,
    };
    STORE.lock().cache.xiaomi_keys.insert(ck, key.clone());
    (!key.is_empty()).then_some(key)
}

async fn fetch_xiaomi(
    client: &reqwest::Client,
    city: &WeatherCity,
    location_key: &str,
    is_auto: bool,
) -> AppResult<WeatherSnapshot> {
    let loc_params = format!(
        "latitude={:.4}&longitude={:.4}&locationKey={}",
        city.latitude, city.longitude, location_key
    );
    let all_url = format!("{XIAOMI_BASE}weather/all?{loc_params}&days=15&{XIAOMI_FIXED}");
    let hourly_url = format!("{XIAOMI_BASE}weather/forecast/hourly?{loc_params}&{XIAOMI_FIXED}");
    let has_coords = city.latitude.abs() > 0.01 || city.longitude.abs() > 0.01;
    let grid_url = format!(
        "https://forecast.weather.com.cn/town/api/v1/sk?lat={:.4}&lng={:.4}",
        city.latitude, city.longitude
    );

    let all_fut = async {
        let resp = client
            .get(&all_url)
            .timeout(Duration::from_secs(9))
            .send()
            .await
            .map_err(|e| AppError::msg(e.to_string()))?;
        if !resp.status().is_success() {
            return Err(AppError::msg(format!("xiaomi all status {}", resp.status())));
        }
        resp.text().await.map_err(|e| AppError::msg(e.to_string()))
    };
    let hourly_fut = async {
        let resp = client
            .get(&hourly_url)
            .timeout(Duration::from_secs(8))
            .send()
            .await
            .ok()?;
        if !resp.status().is_success() {
            return None;
        }
        resp.text().await.ok()
    };
    let grid_fut = async {
        if !has_coords {
            return None;
        }
        let resp = client
            .get(&grid_url)
            .header(reqwest::header::REFERER, WEATHER_CN_MOBILE_REFERER)
            .timeout(Duration::from_secs(5))
            .send()
            .await
            .ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let body = resp.text().await.ok()?;
        parse_weathercn_grid(&body)
    };

    let (all_res, hourly_body, grid_part) = tokio::join!(all_fut, hourly_fut, grid_fut);
    let all_body = all_res?;
    parse_xiaomi_snapshot(
        city,
        is_auto,
        &all_body,
        hourly_body.as_deref(),
        grid_part.as_ref(),
        now_ms(),
    )
    .ok_or_else(|| AppError::msg("小米天气响应解析失败"))
}

#[derive(Clone, Debug)]
struct GridCurrent {
    temperature: f64,
    humidity: Option<i32>,
    code: Option<i32>,
    is_day: Option<bool>,
    wind_scale: Option<i32>,
    wind_kmh: Option<f64>,
    wind_dir: Option<String>,
    wind_dir_deg: Option<f64>,
}

fn parse_weathercn_grid(body: &str) -> Option<GridCurrent> {
    let root: Value = serde_json::from_str(body).ok()?;
    let temp = json_num(&root, "temp")?;
    let raw_code = json_str(&root, "weathercode");
    let is_day = raw_code.as_deref().and_then(|c| {
        if c.starts_with('d') {
            Some(true)
        } else if c.starts_with('n') {
            Some(false)
        } else {
            None
        }
    });
    let code = raw_code.as_deref().and_then(xiaomi_code_to_wmo);
    let wind_dir = json_str(&root, "WD").filter(|s| !s.is_empty());
    let wind_dir_deg = wind_dir.as_deref().and_then(cn_wind_dir_to_deg);
    let wind_scale = json_str(&root, "WS").and_then(|s| parse_wind_scale(&s));
    let wind_kmh = wind_scale.map(wind_scale_to_kmh);
    Some(GridCurrent {
        temperature: temp,
        humidity: json_i32(&root, "humidity"),
        code,
        is_day,
        wind_scale,
        wind_kmh,
        wind_dir,
        wind_dir_deg,
    })
}

fn parse_xiaomi_snapshot(
    city: &WeatherCity,
    is_auto: bool,
    all_body: &str,
    hourly_body: Option<&str>,
    grid: Option<&GridCurrent>,
    fetched_at_ms: i64,
) -> Option<WeatherSnapshot> {
    let root: Value = serde_json::from_str(all_body).ok()?;
    let cur = root.get("current")?.as_object()?;
    let val_num = |name: &str| cur.get(name).and_then(|v| json_num(v, "value"));

    let mut temperature = val_num("temperature");
    let mut feels_like = val_num("feelsLike");
    let mut humidity = val_num("humidity").map(|v| v.round() as i32);
    let pressure_hpa = val_num("pressure");
    let visibility_km = val_num("visibility");
    let uv = cur.get("uvIndex").and_then(val_as_f64);
    let mut weather_code = cur
        .get("weather")
        .and_then(val_as_string)
        .as_deref()
        .and_then(xiaomi_code_to_wmo);
    let mut wind_kmh = cur
        .get("wind")
        .and_then(|w| w.get("speed"))
        .and_then(|s| json_num(s, "value"));
    let mut wind_dir_deg = cur
        .get("wind")
        .and_then(|w| w.get("direction"))
        .and_then(|d| json_num(d, "value"));
    let mut wind_dir: Option<String> = None;
    let mut wind_scale: Option<i32> = None;
    let mut is_day_opt: Option<bool> = None;

    // 融合中国天气网网格点实况：温度/湿度/天气/风取网格点，体感按差值平移避免倒挂
    let mut used_grid = false;
    if let Some(g) = grid {
        used_grid = true;
        if let (Some(fl), Some(own)) = (feels_like, temperature) {
            feels_like = Some(fl + (g.temperature - own));
        }
        temperature = Some(g.temperature);
        if g.humidity.is_some() {
            humidity = g.humidity;
        }
        if g.code.is_some() {
            weather_code = g.code;
        }
        is_day_opt = g.is_day;
        if g.wind_scale.is_some() || g.wind_dir.is_some() {
            wind_scale = g.wind_scale;
            wind_kmh = g.wind_kmh;
            wind_dir = g.wind_dir.clone();
            wind_dir_deg = g.wind_dir_deg;
        }
    }

    if temperature.is_none() {
        return None;
    }

    // 15 天逐日 + 昨天
    let days = parse_xiaomi_days(&root);

    // 逐小时：优先独立的 hourly 响应（带降水概率和一句话 desc），失败退回 all 里的 forecastHourly
    let (hours, summary) = if let Some(hb) = hourly_body {
        if let Ok(hroot) = serde_json::from_str::<Value>(hb) {
            let hs = parse_xiaomi_hours(&hroot, false);
            let desc = json_str(&hroot, "desc").filter(|s| !s.is_empty());
            if !hs.is_empty() {
                (hs, desc)
            } else {
                let fallback = root
                    .get("forecastHourly")
                    .map(|fh| parse_xiaomi_hours(fh, true))
                    .unwrap_or_default();
                (fallback, desc)
            }
        } else {
            let fallback = root
                .get("forecastHourly")
                .map(|fh| parse_xiaomi_hours(fh, true))
                .unwrap_or_default();
            (fallback, None)
        }
    } else {
        let fallback = root
            .get("forecastHourly")
            .map(|fh| parse_xiaomi_hours(fh, true))
            .unwrap_or_default();
        (fallback, None)
    };

    let air = parse_xiaomi_air(&root);
    let warnings = parse_xiaomi_warnings(&root);
    let (minutes, minute_summary) = parse_xiaomi_minutes(&root);

    // 判定白天/黑夜：优先网格点 d/n，其次按当天日出日落，再退回 06:00..18:00
    let utc_offset_secs = 8 * 3600;
    let is_day = is_day_opt.unwrap_or_else(|| infer_is_day(&days, utc_offset_secs));

    let (display_name, display_parent) = split_place_names(&city.name);
    let source_name = if used_grid {
        "中国天气网 + 小米天气".into()
    } else {
        "小米天气".into()
    };

    Some(WeatherSnapshot {
        city: city.clone(),
        is_auto,
        display_name,
        display_parent,
        time_zone: "Asia/Shanghai".into(),
        utc_offset_secs,
        fetched_at_ms,
        source_id: "xiaomi".into(),
        source_name,
        stale: false,
        offline_error: None,
        temperature,
        feels_like,
        humidity,
        weather_code,
        is_day,
        wind_kmh,
        wind_dir_deg,
        wind_dir,
        wind_scale,
        pressure_hpa,
        visibility_km,
        uv,
        summary,
        minute_summary,
        minutes,
        hours,
        days,
        air,
        warnings,
    })
}

fn parse_xiaomi_days(root: &Value) -> Vec<WeatherDayPoint> {
    let mut days = Vec::new();
    let Some(daily) = root.get("forecastDaily") else {
        return days;
    };
    let start_date = json_str(daily, "pubTime")
        .as_deref()
        .and_then(parse_iso_dt)
        .map(|dt| dt.date_naive());
    let temps = xiaomi_value_array(daily, "temperature");
    let weathers = xiaomi_value_array(daily, "weather");
    let suns = xiaomi_value_array(daily, "sunRiseSet");
    let rains = xiaomi_value_array(daily, "precipitationProbability");
    let wind_speeds = daily
        .get("wind")
        .map(|w| xiaomi_value_array(w, "speed"))
        .unwrap_or_default();
    let wind_dirs = daily
        .get("wind")
        .map(|w| xiaomi_value_array(w, "direction"))
        .unwrap_or_default();

    let count = temps.len().max(weathers.len()).max(suns.len());
    for i in 0..count {
        let rise_dt = suns
            .get(i)
            .and_then(|s| json_str(s, "from"))
            .as_deref()
            .and_then(parse_iso_dt);
        let set_dt = suns
            .get(i)
            .and_then(|s| json_str(s, "to"))
            .as_deref()
            .and_then(parse_iso_dt);
        let Some(date) = rise_dt
            .map(|d| d.date_naive())
            .or_else(|| start_date.map(|s| s + ChronoDuration::days(i as i64)))
        else {
            continue;
        };
        let high_c = temps.get(i).and_then(|t| json_num(t, "from"));
        let low_c = temps.get(i).and_then(|t| json_num(t, "to"));
        let code = weathers
            .get(i)
            .and_then(|w| json_str(w, "from"))
            .as_deref()
            .and_then(xiaomi_code_to_wmo);
        let night_code = weathers
            .get(i)
            .and_then(|w| json_str(w, "to"))
            .as_deref()
            .and_then(xiaomi_code_to_wmo);
        let rain_prob = rains.get(i).and_then(val_as_f64).map(|v| v.round() as i32);
        let wind_max_kmh = wind_speeds.get(i).and_then(|w| json_num(w, "from"));
        let wind_dir_deg = wind_dirs.get(i).and_then(|w| json_num(w, "from"));
        days.push(WeatherDayPoint {
            date: format!("{:04}-{:02}-{:02}", date.year(), date.month(), date.day()),
            code,
            night_code,
            high_c,
            low_c,
            rain_prob,
            sunrise: rise_dt.map(|d| d.format("%Y-%m-%dT%H:%M").to_string()),
            sunset: set_dt.map(|d| d.format("%Y-%m-%dT%H:%M").to_string()),
            uv_max: None,
            wind_max_kmh,
            wind_dir_deg,
            humidity: None,
        });
    }

    // 补入昨日高低与天气（用于计算「比昨天高/低 X°C」）
    if let Some(yest) = root.get("yesterday").and_then(Value::as_object) {
        if let Some(dt) = yest
            .get("date")
            .and_then(Value::as_str)
            .and_then(parse_iso_dt)
        {
            let high_c = yest.get("tempMax").and_then(val_as_f64);
            let low_c = yest.get("tempMin").and_then(val_as_f64);
            if high_c.is_some() || low_c.is_some() {
                let date = dt.date_naive();
                days.insert(
                    0,
                    WeatherDayPoint {
                        date: format!("{:04}-{:02}-{:02}", date.year(), date.month(), date.day()),
                        code: yest
                            .get("weatherStart")
                            .and_then(val_as_string)
                            .as_deref()
                            .and_then(xiaomi_code_to_wmo),
                        night_code: yest
                            .get("weatherEnd")
                            .and_then(val_as_string)
                            .as_deref()
                            .and_then(xiaomi_code_to_wmo),
                        high_c,
                        low_c,
                        rain_prob: None,
                        sunrise: yest
                            .get("sunRise")
                            .and_then(Value::as_str)
                            .and_then(parse_iso_dt)
                            .map(|d| d.format("%Y-%m-%dT%H:%M").to_string()),
                        sunset: yest
                            .get("sunSet")
                            .and_then(Value::as_str)
                            .and_then(parse_iso_dt)
                            .map(|d| d.format("%Y-%m-%dT%H:%M").to_string()),
                        uv_max: None,
                        wind_max_kmh: None,
                        wind_dir_deg: None,
                        humidity: None,
                    },
                );
            }
        }
    }

    days
}

fn parse_xiaomi_hours(root: &Value, compact: bool) -> Vec<WeatherHourPoint> {
    let mut out = Vec::new();
    let Some(temp_obj) = root.get("temperature") else {
        return out;
    };
    let Some(start) = json_str(temp_obj, "pubTime").as_deref().and_then(parse_iso_dt) else {
        return out;
    };
    let temps = xiaomi_value_array(root, "temperature");
    let codes = xiaomi_value_array(root, "weather");
    let chances = if compact {
        Vec::new()
    } else {
        xiaomi_value_array(root, "precipitationProbability")
    };
    let winds = if compact {
        Vec::new()
    } else {
        xiaomi_value_array(root, "wind")
    };

    for i in 0..temps.len() {
        let at = winds
            .get(i)
            .and_then(|w| json_str(w, "datetime"))
            .as_deref()
            .and_then(parse_iso_dt)
            .unwrap_or_else(|| start + ChronoDuration::hours(i as i64));
        out.push(WeatherHourPoint {
            time: at.format("%Y-%m-%dT%H:00").to_string(),
            temperature: temps.get(i).and_then(val_as_f64),
            feels_like: None,
            code: codes
                .get(i)
                .and_then(val_as_string)
                .as_deref()
                .and_then(xiaomi_code_to_wmo),
            rain_prob: chances
                .get(i)
                .and_then(val_as_f64)
                .map(|v| v.round() as i32),
            precip_mm: None,
            wind_kmh: winds.get(i).and_then(|w| json_num(w, "speed")),
            wind_dir_deg: winds.get(i).and_then(|w| json_num(w, "direction")),
            humidity: None,
            uv: None,
        });
    }
    out
}

fn parse_xiaomi_air(root: &Value) -> Option<WeatherAir> {
    let air = root.get("aqi")?.as_object()?;
    let aqi = air.get("aqi").and_then(val_as_i32)?;
    Some(WeatherAir {
        aqi: Some(aqi),
        standard: "cn-mee".into(),
        level: aqi_band(aqi),
        pm25: air.get("pm25").and_then(val_as_i32),
        pm10: air.get("pm10").and_then(val_as_i32),
        primary: air
            .get("primary")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "NA")
            .map(String::from),
        advice: air
            .get("suggest")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from),
    })
}

fn parse_xiaomi_warnings(root: &Value) -> Vec<WeatherWarning> {
    let mut out = Vec::new();
    let Some(list) = root.get("alerts").and_then(Value::as_array) else {
        return out;
    };
    for item in list {
        let raw_level = json_str(item, "level").unwrap_or_default();
        let level = match raw_level.trim() {
            "蓝色" => "blue",
            "黄色" => "yellow",
            "橙色" => "orange",
            "红色" => "red",
            other => other,
        }
        .to_string();
        let advice: Vec<String> = item
            .get("defense")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|d| json_str(d, "defenseText"))
                    .map(|s| s.trim().trim_end_matches(['。', '；']).to_string())
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        let instruction = if advice.is_empty() {
            String::new()
        } else {
            format!("{}。", advice.join("；"))
        };
        let title = json_str(item, "title").unwrap_or_default();
        if title.is_empty() {
            continue;
        }
        out.push(WeatherWarning {
            id: json_str(item, "alertId").unwrap_or_default(),
            title,
            level,
            text: json_str(item, "detail").unwrap_or_default(),
            instruction,
        });
    }
    out
}

fn parse_xiaomi_minutes(root: &Value) -> (Vec<WeatherMinutePoint>, Option<String>) {
    let Some(precip) = root.get("minutely").and_then(|m| m.get("precipitation")) else {
        return (Vec::new(), None);
    };
    if let Some(status) = json_i32(precip, "status") {
        if status != 0 {
            return (Vec::new(), None);
        }
    }
    let Some(start) = json_str(precip, "pubTime")
        .as_deref()
        .and_then(parse_iso_dt)
    else {
        return (Vec::new(), None);
    };
    let Some(values) = precip.get("value").and_then(Value::as_array) else {
        return (Vec::new(), None);
    };
    let nums: Vec<Option<f64>> = values.iter().map(val_as_f64).collect();
    let mut points = Vec::new();
    for (chunk_idx, chunk) in nums.chunks_exact(5).enumerate() {
        let sum: Option<f64> = chunk.iter().try_fold(0.0, |acc, v| v.map(|x| acc + x.max(0.0)));
        if let Some(val) = sum {
            let at = start + ChronoDuration::minutes((chunk_idx * 5) as i64);
            points.push(WeatherMinutePoint {
                time: at.to_rfc3339(),
                precip: val,
                span_minutes: 5,
            });
        }
    }
    if points.is_empty() {
        return (Vec::new(), None);
    }
    let words = json_str(precip, "description")
        .map(|s| s.trim().trim_end_matches(['~', '～']).trim().to_string())
        .filter(|s| !s.is_empty());
    (points, words)
}

/* ───────────────────────── Open-Meteo 全球 / 降级源 ───────────────────────── */

async fn fetch_open_meteo(
    client: &reqwest::Client,
    city: &WeatherCity,
    is_auto: bool,
) -> AppResult<WeatherSnapshot> {
    let loc = format!(
        "latitude={:.4}&longitude={:.4}&timezone=auto",
        city.latitude, city.longitude
    );
    let forecast_url = format!(
        "https://api.open-meteo.com/v1/forecast?{loc}\
        &current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,pressure_msl,wind_speed_10m,wind_direction_10m,visibility,is_day\
        &hourly=temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,precipitation_probability,weather_code,wind_speed_10m,wind_direction_10m,uv_index\
        &daily=weather_code,temperature_2m_max,temperature_2m_min,sunrise,sunset,uv_index_max,precipitation_probability_max,wind_speed_10m_max,wind_direction_10m_dominant,relative_humidity_2m_mean\
        &past_days=1&forecast_days=10"
    );
    let air_url = format!(
        "https://air-quality-api.open-meteo.com/v1/air-quality?{loc}&current=pm2_5,pm10,us_aqi"
    );

    let fc_fut = async {
        let resp = client
            .get(&forecast_url)
            .timeout(Duration::from_secs(10))
            .send()
            .await
            .map_err(|e| AppError::msg(e.to_string()))?;
        if !resp.status().is_success() {
            return Err(AppError::msg(format!(
                "open-meteo status {}",
                resp.status()
            )));
        }
        resp.text().await.map_err(|e| AppError::msg(e.to_string()))
    };
    let air_fut = async {
        let resp = client
            .get(&air_url)
            .timeout(Duration::from_secs(6))
            .send()
            .await
            .ok()?;
        if !resp.status().is_success() {
            return None;
        }
        resp.text().await.ok()
    };

    let (fc_res, air_body) = tokio::join!(fc_fut, air_fut);
    let fc_body = fc_res?;
    parse_open_meteo_snapshot(city, is_auto, &fc_body, air_body.as_deref(), now_ms())
        .ok_or_else(|| AppError::msg("Open-Meteo 响应解析失败"))
}

fn parse_open_meteo_snapshot(
    city: &WeatherCity,
    is_auto: bool,
    fc_body: &str,
    air_body: Option<&str>,
    fetched_at_ms: i64,
) -> Option<WeatherSnapshot> {
    let root: Value = serde_json::from_str(fc_body).ok()?;
    let cur = root.get("current")?;
    let temperature = json_num(cur, "temperature_2m")?;
    let time_zone = json_str(&root, "timezone").unwrap_or_else(|| city.time_zone.clone());
    let utc_offset_secs = json_i32(&root, "utc_offset_seconds").unwrap_or(0);

    let hours = parse_open_meteo_hours(&root);
    let days = parse_open_meteo_days(&root);
    let air = air_body.and_then(parse_open_meteo_air);

    // current 不带 UV，从当前整点补齐
    let uv = FixedOffset::east_opt(utc_offset_secs)
        .map(|off| Utc::now().with_timezone(&off).format("%Y-%m-%dT%H:00").to_string())
        .and_then(|now_key| {
            hours
                .iter()
                .find(|h| h.time == now_key && h.uv.is_some())
                .and_then(|h| h.uv)
        });

    let (display_name, display_parent) = split_place_names(&city.name);

    Some(WeatherSnapshot {
        city: city.clone(),
        is_auto,
        display_name,
        display_parent,
        time_zone,
        utc_offset_secs,
        fetched_at_ms,
        source_id: "openmeteo".into(),
        source_name: "Open-Meteo".into(),
        stale: false,
        offline_error: None,
        temperature: Some(temperature),
        feels_like: json_num(cur, "apparent_temperature"),
        humidity: json_i32(cur, "relative_humidity_2m"),
        weather_code: json_i32(cur, "weather_code"),
        is_day: json_i32(cur, "is_day").map(|v| v != 0).unwrap_or(true),
        wind_kmh: json_num(cur, "wind_speed_10m"),
        wind_dir_deg: json_num(cur, "wind_direction_10m"),
        wind_dir: None,
        wind_scale: None,
        pressure_hpa: json_num(cur, "pressure_msl"),
        visibility_km: json_num(cur, "visibility").map(|m| m / 1000.0),
        uv,
        summary: None,
        minute_summary: None,
        minutes: Vec::new(),
        hours,
        days,
        air,
        warnings: Vec::new(),
    })
}

fn parse_open_meteo_hours(root: &Value) -> Vec<WeatherHourPoint> {
    let mut out = Vec::new();
    let Some(h) = root.get("hourly") else {
        return out;
    };
    let Some(times) = h.get("time").and_then(Value::as_array) else {
        return out;
    };
    let arr = |k: &str| h.get(k).and_then(Value::as_array);
    let num_at = |k: &str, i: usize| arr(k).and_then(|a| a.get(i)).and_then(val_as_f64);
    let i32_at = |k: &str, i: usize| arr(k).and_then(|a| a.get(i)).and_then(val_as_i32);

    // Open-Meteo 4 天逐小时（含昨天 24 小时），截取最近 72h 左右即可
    let limit = times.len().min(96);
    for (i, t) in times.iter().take(limit).enumerate() {
        let Some(time) = t.as_str() else { continue };
        out.push(WeatherHourPoint {
            time: time.to_string(),
            temperature: num_at("temperature_2m", i),
            feels_like: num_at("apparent_temperature", i),
            code: i32_at("weather_code", i),
            rain_prob: i32_at("precipitation_probability", i),
            precip_mm: num_at("precipitation", i),
            wind_kmh: num_at("wind_speed_10m", i),
            wind_dir_deg: num_at("wind_direction_10m", i),
            humidity: i32_at("relative_humidity_2m", i),
            uv: num_at("uv_index", i),
        });
    }
    out
}

fn parse_open_meteo_days(root: &Value) -> Vec<WeatherDayPoint> {
    let mut out = Vec::new();
    let Some(d) = root.get("daily") else {
        return out;
    };
    let Some(times) = d.get("time").and_then(Value::as_array) else {
        return out;
    };
    let arr = |k: &str| d.get(k).and_then(Value::as_array);
    let num_at = |k: &str, i: usize| arr(k).and_then(|a| a.get(i)).and_then(val_as_f64);
    let i32_at = |k: &str, i: usize| arr(k).and_then(|a| a.get(i)).and_then(val_as_i32);
    let str_at = |k: &str, i: usize| {
        arr(k)
            .and_then(|a| a.get(i))
            .and_then(Value::as_str)
            .map(String::from)
    };

    for (i, t) in times.iter().enumerate() {
        let Some(date) = t.as_str().and_then(|s| s.get(..10)) else {
            continue;
        };
        out.push(WeatherDayPoint {
            date: date.to_string(),
            code: i32_at("weather_code", i),
            night_code: None,
            high_c: num_at("temperature_2m_max", i),
            low_c: num_at("temperature_2m_min", i),
            rain_prob: i32_at("precipitation_probability_max", i),
            sunrise: str_at("sunrise", i),
            sunset: str_at("sunset", i),
            uv_max: num_at("uv_index_max", i),
            wind_max_kmh: num_at("wind_speed_10m_max", i),
            wind_dir_deg: num_at("wind_direction_10m_dominant", i),
            humidity: i32_at("relative_humidity_2m_mean", i),
        });
    }
    out
}

fn parse_open_meteo_air(body: &str) -> Option<WeatherAir> {
    let root: Value = serde_json::from_str(body).ok()?;
    let cur = root.get("current")?;
    let aqi = json_i32(cur, "us_aqi");
    let pm25 = json_i32(cur, "pm2_5");
    let pm10 = json_i32(cur, "pm10");
    if aqi.is_none() && pm25.is_none() && pm10.is_none() {
        return None;
    }
    Some(WeatherAir {
        aqi,
        standard: "us-aqi".into(),
        level: aqi.map(aqi_band).unwrap_or(1),
        pm25,
        pm10,
        primary: None,
        advice: None,
    })
}

/* ───────────────────────── 地名与天气代码解析 ───────────────────────── */

/// 中国天气网 IP 脚本：`var ip="…";var id="101281601";var addr="广东,东莞,东莞";`
fn parse_weathercn_ip(body: &str) -> Option<(String, String, String, String)> {
    let extract = |name: &str| -> Option<String> {
        let needle = format!("var {name}=\"");
        let start = body.find(&needle)? + needle.len();
        let end = body[start..].find('"')?;
        Some(body[start..start + end].trim().to_string())
    };
    let id = extract("id")?;
    if !is_cn_county_id(&id) {
        return None;
    }
    let addr = extract("addr")?;
    let parts: Vec<&str> = addr.split(',').map(str::trim).collect();
    if parts.len() < 3 || parts.iter().take(3).any(|p| p.is_empty()) {
        return None;
    }
    Some((
        id,
        parts[0].to_string(),
        parts[1].to_string(),
        parts[2].to_string(),
    ))
}

fn parse_xiaomi_places(json: &str) -> Vec<WeatherPlace> {
    let Ok(Value::Array(items)) = serde_json::from_str::<Value>(json) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in items {
        let name = json_str(&item, "name").unwrap_or_default();
        let Some(lat) = json_num(&item, "latitude") else {
            continue;
        };
        let Some(lon) = json_num(&item, "longitude") else {
            continue;
        };
        if name.is_empty() {
            continue;
        }
        let mut levels: Vec<String> = json_str(&item, "affiliation")
            .unwrap_or_default()
            .split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        if levels.is_empty() {
            continue;
        }
        let country = levels.pop().unwrap_or_default();
        levels.reverse();
        let key = json_str(&item, "locationKey")
            .or_else(|| json_str(&item, "key"))
            .unwrap_or_default();
        let in_china = country == "中国" || country.eq_ignore_ascii_case("China");

        if in_china {
            levels.retain(|l| !l.eq_ignore_ascii_case(&name));
            if let Some(first) = levels.first_mut() {
                *first = full_province_name(first);
            }
            let loc_id = key
                .strip_prefix("weathercn:")
                .filter(|s| is_cn_county_id(s))
                .unwrap_or("")
                .to_string();
            let region = levels.first().map(String::as_str).unwrap_or("");
            let (cc, tz) = if region.starts_with("香港") {
                ("HK", "Asia/Hong_Kong")
            } else if region.starts_with("澳门") {
                ("MO", "Asia/Macau")
            } else if region.starts_with("台湾") {
                ("TW", "Asia/Taipei")
            } else {
                ("CN", "Asia/Shanghai")
            };
            let is_county = levels.len() >= 2
                || name.ends_with('区')
                || name.ends_with('县')
                || name.ends_with('旗');
            let subtitle = levels.join(" · ");
            let mut full_parts = vec![name.clone()];
            full_parts.extend(levels.iter().rev().cloned());
            full_parts.push(country);
            out.push(WeatherPlace {
                name,
                subtitle,
                city: WeatherCity {
                    name: full_parts.join(" · "),
                    latitude: lat,
                    longitude: lon,
                    location_id: loc_id,
                    country_code: cc.into(),
                    time_zone: tz.into(),
                },
                kind: if is_county { "county" } else { "city" }.into(),
            });
        } else {
            levels.retain(|l| !l.eq_ignore_ascii_case(&name));
            let state = levels.first().cloned().unwrap_or_default();
            let subtitle = if state.is_empty() {
                country.clone()
            } else {
                format!("{state}, {country}")
            };
            let mut full_parts = vec![name.clone()];
            if !state.is_empty() {
                full_parts.push(state);
            }
            full_parts.push(country);
            out.push(WeatherPlace {
                name,
                subtitle,
                city: WeatherCity {
                    name: full_parts.join(" · "),
                    latitude: lat,
                    longitude: lon,
                    location_id: String::new(),
                    country_code: String::new(),
                    time_zone: String::new(),
                },
                kind: "abroad".into(),
            });
        }
    }
    out
}

/// 中国天气网搜索（仅保留 12 位乡镇 / 街道条目，前 9 位为所属区县编号）。
fn parse_weathercn_towns(body: &str) -> Vec<(WeatherPlace, String)> {
    let (Some(from), Some(to)) = (body.find('['), body.rfind(']')) else {
        return Vec::new();
    };
    if to <= from {
        return Vec::new();
    }
    let Ok(Value::Array(items)) = serde_json::from_str::<Value>(&body[from..=to]) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in items {
        let Some(raw) = json_str(&item, "ref") else {
            continue;
        };
        let fields: Vec<&str> = raw.split('~').collect();
        if fields.len() < 10 {
            continue;
        }
        let id = fields[0].trim();
        let name = fields[2].trim();
        let county = fields[4].trim();
        let prov = full_province_name(fields[fields.len() - 1].trim());
        if id.len() != 12 || !id.bytes().all(|b| b.is_ascii_digit()) || name.is_empty() {
            continue;
        }
        let kind = if name.ends_with("街道") || name.ends_with("办事处") {
            "street"
        } else if name.ends_with('镇') || name.ends_with('乡') || name.ends_with("苏木") {
            "town"
        } else {
            continue;
        };
        let county_id = id[..9].to_string();
        let mut above = Vec::new();
        if !prov.is_empty() {
            above.push(prov.clone());
        }
        if !county.is_empty() {
            above.push(county.to_string());
        }
        let subtitle = above.join(" · ");
        let mut full = vec![name.to_string()];
        if !county.is_empty() {
            full.push(county.to_string());
        }
        if !prov.is_empty() {
            full.push(prov);
        }
        full.push("中国".into());
        out.push((
            WeatherPlace {
                name: name.to_string(),
                subtitle,
                city: WeatherCity {
                    name: full.join(" · "),
                    latitude: 0.0,
                    longitude: 0.0,
                    location_id: county_id,
                    country_code: "CN".into(),
                    time_zone: "Asia/Shanghai".into(),
                },
                kind: kind.into(),
            },
            county.to_string(),
        ));
    }
    out
}

fn parse_open_meteo_places(json: &str) -> Vec<WeatherPlace> {
    let Ok(root) = serde_json::from_str::<Value>(json) else {
        return Vec::new();
    };
    let Some(list) = root.get("results").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in list {
        let name = json_str(item, "name").unwrap_or_default();
        let Some(lat) = json_num(item, "latitude") else {
            continue;
        };
        let Some(lon) = json_num(item, "longitude") else {
            continue;
        };
        if name.is_empty() {
            continue;
        }
        let cc = json_str(item, "country_code").unwrap_or_default();
        let country = json_str(item, "country").unwrap_or_else(|| cc.clone());
        let state = json_str(item, "admin1").unwrap_or_default();
        let tz = json_str(item, "timezone").unwrap_or_default();
        let show_state = !state.is_empty() && !state.eq_ignore_ascii_case(&name);
        let subtitle = if show_state {
            format!("{state}, {country}")
        } else {
            country.clone()
        };
        let mut full = vec![name.clone()];
        if show_state {
            full.push(state);
        }
        if !country.is_empty() {
            full.push(country);
        }
        out.push(WeatherPlace {
            name,
            subtitle,
            city: WeatherCity {
                name: full.join(" · "),
                latitude: lat,
                longitude: lon,
                location_id: String::new(),
                country_code: cc,
                time_zone: tz,
            },
            kind: "abroad".into(),
        });
    }
    out
}

/// 中国天气网 / 小米天气代码 → 统一 WMO 代码。
pub fn xiaomi_code_to_wmo(text: &str) -> Option<i32> {
    let mut s = text.trim();
    if let Some(rest) = s.strip_prefix('d').or_else(|| s.strip_prefix('n')) {
        s = rest;
    }
    let code: i32 = s.parse().ok()?;
    match code {
        0 => Some(0),                                        // 晴
        1 => Some(2),                                        // 多云
        2 => Some(3),                                        // 阴
        3 => Some(80),                                       // 阵雨
        4 => Some(95),                                       // 雷阵雨
        5 => Some(96),                                       // 雷阵雨伴冰雹
        6 => Some(68),                                       // 雨夹雪
        7 => Some(61),                                       // 小雨
        8 | 21 => Some(63),                                  // 中雨 / 小到中雨
        9..=12 | 22..=25 => Some(65),                        // 大雨 / 暴雨
        13 => Some(85),                                      // 阵雪
        14 => Some(71),                                      // 小雪
        15 | 26 => Some(73),                                 // 中雪
        16 | 17 | 27 | 28 => Some(75),                       // 大雪 / 暴雪
        18 | 32 | 49 | 57 => Some(45),                       // 雾
        19 => Some(66),                                      // 冻雨
        20 | 29..=31 => Some(7),                             // 沙尘 / 浮尘 / 扬沙
        53..=56 => Some(5),                                  // 霾
        _ => None,
    }
}

fn aqi_band(aqi: i32) -> i32 {
    match aqi {
        i32::MIN..=50 => 1,
        51..=100 => 2,
        101..=150 => 3,
        151..=200 => 4,
        201..=300 => 5,
        _ => 6,
    }
}

fn cn_wind_dir_to_deg(dir: &str) -> Option<f64> {
    match dir.trim() {
        "北风" | "北" => Some(0.0),
        "东北风" | "东北" => Some(45.0),
        "东风" | "东" => Some(90.0),
        "东南风" | "东南" => Some(135.0),
        "南风" | "南" => Some(180.0),
        "西南风" | "西南" => Some(225.0),
        "西风" | "西" => Some(270.0),
        "西北风" | "西北" => Some(315.0),
        _ => None,
    }
}

fn parse_wind_scale(power: &str) -> Option<i32> {
    let mut nums = Vec::new();
    let mut cur = String::new();
    for ch in power.chars() {
        if ch.is_ascii_digit() {
            cur.push(ch);
        } else if !cur.is_empty() {
            if let Ok(v) = cur.parse::<i32>() {
                nums.push(v);
            }
            cur.clear();
        }
    }
    if !cur.is_empty() {
        if let Ok(v) = cur.parse::<i32>() {
            nums.push(v);
        }
    }
    if nums.is_empty() {
        return None;
    }
    let avg = nums.iter().sum::<i32>() as f64 / nums.len() as f64;
    Some(avg.round() as i32)
}

fn wind_scale_to_kmh(scale: i32) -> f64 {
    match scale {
        ..=0 => 0.5,
        1 => 3.0,
        2 => 8.5,
        3 => 15.5,
        4 => 24.0,
        5 => 33.5,
        6 => 44.0,
        7 => 55.5,
        8 => 68.0,
        9 => 81.5,
        10 => 95.5,
        11 => 110.0,
        _ => 125.0,
    }
}

fn infer_is_day(days: &[WeatherDayPoint], utc_offset_secs: i32) -> bool {
    let Some(off) = FixedOffset::east_opt(utc_offset_secs) else {
        return true;
    };
    let local = Utc::now().with_timezone(&off);
    let today_str = format!("{:04}-{:02}-{:02}", local.year(), local.month(), local.day());
    let local_naive = local.naive_local();
    if let Some(today) = days.iter().find(|d| d.date == today_str) {
        if let (Some(r), Some(s)) = (
            today
                .sunrise
                .as_deref()
                .and_then(|x| NaiveDateTime::parse_from_str(x, "%Y-%m-%dT%H:%M").ok()),
            today
                .sunset
                .as_deref()
                .and_then(|x| NaiveDateTime::parse_from_str(x, "%Y-%m-%dT%H:%M").ok()),
        ) {
            return local_naive >= r && local_naive < s;
        }
    }
    let h = local.format("%H").to_string().parse::<u32>().unwrap_or(12);
    (6..18).contains(&h)
}

/* ───────────────────────── JSON 工具函数 ───────────────────────── */

fn xiaomi_value_array(parent: &Value, key: &str) -> Vec<Value> {
    parent
        .get(key)
        .and_then(|o| o.get("value"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

fn json_str(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(val_as_string)
}

fn val_as_string(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => Some(s.trim().to_string()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn json_num(v: &Value, key: &str) -> Option<f64> {
    v.get(key).and_then(val_as_f64)
}

fn val_as_f64(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64().filter(|x| x.is_finite()),
        Value::String(s) => s.trim().parse::<f64>().ok().filter(|x| x.is_finite()),
        _ => None,
    }
}

fn json_i32(v: &Value, key: &str) -> Option<i32> {
    v.get(key).and_then(val_as_i32)
}

fn val_as_i32(v: &Value) -> Option<i32> {
    val_as_f64(v).map(|x| x.round() as i32)
}

fn parse_iso_dt(s: &str) -> Option<DateTime<FixedOffset>> {
    let trimmed = s.trim();
    if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
        return Some(dt);
    }
    if let Ok(dt) = DateTime::parse_from_str(trimmed, "%Y-%m-%dT%H:%M:%S%z") {
        return Some(dt);
    }
    if let Ok(dt) = DateTime::parse_from_str(trimmed, "%Y-%m-%d %H:%M:%S%z") {
        return Some(dt);
    }
    if let Ok(naive) = NaiveDateTime::parse_from_str(trimmed, "%Y-%m-%dT%H:%M:%S")
        .or_else(|_| NaiveDateTime::parse_from_str(trimmed, "%Y-%m-%d %H:%M:%S"))
        .or_else(|_| NaiveDateTime::parse_from_str(trimmed, "%Y-%m-%dT%H:%M"))
    {
        let off = FixedOffset::east_opt(8 * 3600)?;
        return naive.and_local_timezone(off).single();
    }
    if let Ok(d) = NaiveDate::parse_from_str(trimmed, "%Y-%m-%d") {
        let off = FixedOffset::east_opt(8 * 3600)?;
        return d.and_hms_opt(0, 0, 0)?.and_local_timezone(off).single();
    }
    None
}

/* ───────────────────────── 单次去重气象提醒（2 小时短临降水 & 新预警） ───────────────────────── */

/// 检查本次拉取是否有「新发布的气象预警」或「未来 2 小时即将开始的短临降水」。
/// 规则参考 BrimDeck `WeatherNotices.cs`：
/// - 首次查看某城市时，记录当下已在生效的旧预警但不轰炸弹窗；只对之后新增或升级的预警弹出一次；
/// - 未来 2 小时内即将开始降水（当前尚未下、且分钟序列覆盖当前时刻）时弹出一次，直到未来 2 小时完全转干才重置。
fn collect_new_alerts(
    cache: &mut DiskCache,
    site: &str,
    snap: &WeatherSnapshot,
    now_ms: i64,
    want_rain: bool,
    want_warn: bool,
) -> Vec<WeatherAlertPayload> {
    let mut out = Vec::new();
    let city_label = if !snap.display_name.is_empty() {
        snap.display_name.clone()
    } else {
        snap.city.name.clone()
    };

    // 1. 清理过期预警记录（24 小时）
    cache.alerted_warnings.retain(|_, exp| *exp > now_ms);

    // 2. 分级气象预警检查
    let first_visit = cache.alerted_places.insert(site.to_string());
    let expire_at = now_ms + 24 * 3600 * 1000;
    for w in &snap.warnings {
        let id_key = if !w.id.trim().is_empty() {
            format!("{site}|id:{}", w.id.trim())
        } else {
            format!("{site}|t:{}|{}", w.title.trim(), w.level.trim())
        };
        let is_new = !cache.alerted_warnings.contains_key(&id_key);
        cache.alerted_warnings.insert(id_key, expire_at);
        if want_warn && is_new && !first_visit {
            let body = if !w.instruction.is_empty() {
                w.instruction.clone()
            } else {
                w.text.clone()
            };
            out.push(WeatherAlertPayload {
                kind: "warning".into(),
                level: if w.level.is_empty() {
                    "yellow".into()
                } else {
                    w.level.clone()
                },
                title: w.title.clone(),
                body,
                city: city_label.clone(),
            });
        }
    }

    // 3. 未来 2 小时短临降水检查（需分钟序列覆盖当前时刻）
    if !snap.minutes.is_empty() {
        let mut pts: Vec<(i64, i64, f64)> = snap
            .minutes
            .iter()
            .filter_map(|m| {
                let dt = parse_iso_dt(&m.time)?;
                let span_ms = i64::from(m.span_minutes.max(5)) * 60_000;
                Some((dt.timestamp_millis(), span_ms, m.precip.max(0.0)))
            })
            .collect();
        pts.sort_by_key(|p| p.0);
        if !pts.is_empty() {
            let span_min = (pts[0].1 / 60_000).clamp(5, 15);
            let span_ms = span_min * 60_000;
            let count = (120 / span_min) as usize;
            let mut covered_now = false;
            let mut covered_all = true;
            let mut bars = Vec::with_capacity(count);
            for i in 0..count {
                let mid = now_ms + (i as i64) * span_ms + span_ms / 2;
                if let Some(&(_, len_ms, precip)) =
                    pts.iter().find(|&&(at, len, _)| mid >= at && mid < at + len)
                {
                    if i == 0 {
                        covered_now = true;
                    }
                    bars.push(precip * (span_ms as f64) / (len_ms as f64));
                } else {
                    covered_all = false;
                    bars.push(0.0);
                }
            }
            if covered_now {
                let start_idx = bars.iter().position(|&v| v > 0.005);
                match start_idx {
                    None => {
                        if covered_all {
                            cache.alerted_rain_places.remove(site);
                        }
                    }
                    Some(0) => {
                        // 已经在下了：记录本次过程已知名，不再弹出“即将下雨”
                        cache.alerted_rain_places.insert(site.to_string());
                    }
                    Some(idx) => {
                        let newly_alerted = cache.alerted_rain_places.insert(site.to_string());
                        if want_rain && newly_alerted {
                            let mins = (idx as i64) * span_min;
                            let is_snow = matches!(
                                snap.weather_code,
                                Some(71..=77 | 85 | 86)
                            );
                            let title = if is_snow {
                                format!("{mins} 分钟后有雪")
                            } else {
                                format!("{mins} 分钟后有雨")
                            };
                            let body = snap
                                .minute_summary
                                .clone()
                                .unwrap_or_else(|| title.clone());
                            out.push(WeatherAlertPayload {
                                kind: "rain".into(),
                                level: "blue".into(),
                                title,
                                body,
                                city: city_label,
                            });
                        }
                    }
                }
            }
        }
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_xiaomi_codes_and_splits_place_names() {
        assert_eq!(xiaomi_code_to_wmo("0"), Some(0));
        assert_eq!(xiaomi_code_to_wmo("n00"), Some(0));
        assert_eq!(xiaomi_code_to_wmo("d07"), Some(61));
        assert_eq!(xiaomi_code_to_wmo("53"), Some(5));
        assert_eq!(xiaomi_code_to_wmo("99"), None);

        assert_eq!(
            split_place_names("五常街道 · 余杭区 · 杭州市 · 浙江省 · 中国"),
            ("五常街道".into(), "余杭区".into())
        );
        assert_eq!(
            split_place_names("Tokyo · Japan"),
            ("Tokyo".into(), "Japan".into())
        );
    }

    #[test]
    fn parses_weathercn_ip_and_town_results() {
        let ip = r#"var ip="1.2.3.4";var id="101210106";var addr="浙江,杭州,余杭";"#;
        let parsed = parse_weathercn_ip(ip).unwrap();
        assert_eq!(parsed.0, "101210106");
        assert_eq!(parsed.3, "余杭");

        let towns = r#"([{"ref":"101210106015~zhejiang~五常街道~wuchangjiedao~余杭~yuhang~0571~311100~zhejiang~浙江"},{"ref":"101210106999~zhejiang~西溪湿地公园~xixi~余杭~yuhang~0571~311100~zhejiang~浙江"}])"#;
        let hits = parse_weathercn_towns(towns);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].0.name, "五常街道");
        assert_eq!(hits[0].0.city.location_id, "101210106");
    }

    #[test]
    fn parses_xiaomi_with_grid_merge_and_feels_shift() {
        let all = r#"{
            "current": {
                "temperature": {"value": "10"},
                "feelsLike": {"value": "12"},
                "humidity": {"value": "70"},
                "pressure": {"value": "1015"},
                "visibility": {"value": "12.5"},
                "uvIndex": "3",
                "weather": "1",
                "wind": {"speed": {"value": "14"}, "direction": {"value": "45"}}
            },
            "aqi": {"aqi": "32", "pm25": "14", "pm10": "26", "primary": "PM2.5", "suggest": "空气清新"},
            "forecastDaily": {
                "pubTime": "2026-12-10T08:00:00+08:00",
                "temperature": {"value": [{"from": "15", "to": "7"}]},
                "weather": {"value": [{"from": "2", "to": "7"}]},
                "sunRiseSet": {"value": [{"from": "2026-12-10T06:45:00+08:00", "to": "2026-12-10T17:01:00+08:00"}]},
                "precipitationProbability": {"value": ["60"]}
            },
            "minutely": {
                "precipitation": {
                    "status": 0,
                    "pubTime": "2026-12-10T14:00:00+08:00",
                    "description": "25分钟后有小雨~",
                    "value": [0,0,0,0,0, 0.1,0.2,0.2,0.1,0.1]
                }
            }
        }"#;
        let hourly = r#"{
            "desc": "下午转小雨，注意带伞",
            "temperature": {"pubTime": "2026-12-10T14:00:00+08:00", "value": [12, 11]},
            "weather": {"value": [2, 7]},
            "precipitationProbability": {"value": [30, 80]},
            "wind": {"value": [{"datetime": "2026-12-10T14:00:00+08:00", "speed": 15, "direction": 45}, {"datetime": "2026-12-10T15:00:00+08:00", "speed": 18, "direction": 45}]}
        }"#;
        let grid = parse_weathercn_grid(
            r#"{"temp":"12.5","humidity":"86","weathercode":"d02","WD":"东北风","WS":"4级"}"#,
        )
        .unwrap();
        let city = WeatherCity {
            name: "五常街道 · 余杭区 · 杭州市 · 浙江省 · 中国".into(),
            latitude: 30.274,
            longitude: 120.025,
            location_id: "101210106".into(),
            country_code: "CN".into(),
            time_zone: "Asia/Shanghai".into(),
        };
        let snap = parse_xiaomi_snapshot(&city, true, all, Some(hourly), Some(&grid), 123456).unwrap();
        assert_eq!(snap.temperature, Some(12.5));
        // feels_like shifts by (12.5 - 10) => 14.5
        assert_eq!(snap.feels_like, Some(14.5));
        assert_eq!(snap.humidity, Some(86));
        assert_eq!(snap.weather_code, Some(3)); // d02 -> 阴 (3)
        assert_eq!(snap.wind_scale, Some(4));
        assert_eq!(snap.minutes.len(), 2);
        assert_eq!(snap.minute_summary.as_deref(), Some("25分钟后有小雨"));
        assert_eq!(snap.hours.len(), 2);
        assert_eq!(snap.hours[1].rain_prob, Some(80));
        assert_eq!(snap.air.as_ref().and_then(|a| a.aqi), Some(32));
    }

    #[test]
    fn parses_open_meteo_snapshot() {
        let fc = r#"{
            "timezone": "Asia/Tokyo",
            "utc_offset_seconds": 32400,
            "current": {
                "temperature_2m": 16.4,
                "apparent_temperature": 15.1,
                "relative_humidity_2m": 58,
                "weather_code": 2,
                "pressure_msl": 1018.2,
                "wind_speed_10m": 11.2,
                "wind_direction_10m": 135,
                "visibility": 20000,
                "is_day": 1
            },
            "hourly": {
                "time": ["2026-12-10T14:00", "2026-12-10T15:00"],
                "temperature_2m": [16.4, 15.8],
                "precipitation_probability": [10, 45],
                "weather_code": [2, 61]
            },
            "daily": {
                "time": ["2026-12-10"],
                "weather_code": [2],
                "temperature_2m_max": [18.0],
                "temperature_2m_min": [9.5],
                "sunrise": ["2026-12-10T06:38"],
                "sunset": ["2026-12-10T16:29"],
                "precipitation_probability_max": [45],
                "wind_speed_10m_max": [24.0],
                "wind_direction_10m_dominant": [45.0]
            }
        }"#;
        let air = r#"{"current": {"us_aqi": 28, "pm2_5": 6, "pm10": 11}}"#;
        let city = WeatherCity {
            name: "Tokyo · Japan".into(),
            latitude: 35.68,
            longitude: 139.76,
            location_id: String::new(),
            country_code: "JP".into(),
            time_zone: "Asia/Tokyo".into(),
        };
        let snap = parse_open_meteo_snapshot(&city, false, fc, Some(air), 999).unwrap();
        assert_eq!(snap.source_id, "openmeteo");
        assert_eq!(snap.temperature, Some(16.4));
        assert_eq!(snap.hours.len(), 2);
        assert_eq!(snap.days.len(), 1);
        assert_eq!(snap.days[0].wind_dir_deg, Some(45.0));
        assert_eq!(snap.air.as_ref().and_then(|a| a.aqi), Some(28));
    }

    #[test]
    fn deduplicates_rain_and_warning_alerts_across_fetches() {
        let base_dt = parse_iso_dt("2026-12-10T14:00:00+08:00").unwrap();
        let base_ms = base_dt.timestamp_millis();
        let mins: Vec<WeatherMinutePoint> = (0..24)
            .map(|i| WeatherMinutePoint {
                time: (base_dt + ChronoDuration::minutes(i * 5)).to_rfc3339(),
                precip: if (4..10).contains(&i) { 0.3 } else { 0.0 },
                span_minutes: 5,
            })
            .collect();
        let mut snap = WeatherSnapshot {
            city: WeatherCity {
                name: "五常街道 · 余杭区 · 中国".into(),
                latitude: 30.27,
                longitude: 120.02,
                location_id: "101210106".into(),
                country_code: "CN".into(),
                time_zone: "Asia/Shanghai".into(),
            },
            is_auto: true,
            display_name: "五常街道".into(),
            display_parent: "余杭区".into(),
            time_zone: "Asia/Shanghai".into(),
            utc_offset_secs: 28800,
            fetched_at_ms: base_ms,
            source_id: "xiaomi".into(),
            source_name: "小米天气".into(),
            stale: false,
            offline_error: None,
            temperature: Some(12.0),
            feels_like: Some(11.0),
            humidity: Some(80),
            weather_code: Some(3),
            is_day: true,
            wind_kmh: Some(18.0),
            wind_dir_deg: Some(45.0),
            wind_dir: None,
            wind_scale: Some(3),
            pressure_hpa: None,
            visibility_km: None,
            uv: None,
            summary: None,
            minute_summary: Some("20 分钟后有小雨".into()),
            minutes: mins,
            hours: Vec::new(),
            days: Vec::new(),
            air: None,
            warnings: vec![WeatherWarning {
                id: "w1".into(),
                title: "大风蓝色预警".into(),
                level: "blue".into(),
                text: "阵风 7 级".into(),
                instruction: "关好门窗。".into(),
            }],
        };

        let mut cache = DiskCache::default();
        // 首次查看：已生效的旧预警不轰炸，但即将开始的短临降水提醒 1 次
        let first = collect_new_alerts(&mut cache, "id:101210106", &snap, base_ms, true, true);
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].kind, "rain");
        assert!(first[0].title.contains("20"));

        // 同场雨第二次刷新：绝不重复弹
        let second = collect_new_alerts(&mut cache, "id:101210106", &snap, base_ms + 60_000, true, true);
        assert!(second.is_empty());

        // 发布一条新预警：弹出 1 次
        snap.warnings.push(WeatherWarning {
            id: "w2".into(),
            title: "暴雨黄色预警".into(),
            level: "yellow".into(),
            text: "短时强降水".into(),
            instruction: "减少外出。".into(),
        });
        let third = collect_new_alerts(&mut cache, "id:101210106", &snap, base_ms + 120_000, true, true);
        assert_eq!(third.len(), 1);
        assert_eq!(third[0].kind, "warning");
        assert_eq!(third[0].level, "yellow");
    }
}
