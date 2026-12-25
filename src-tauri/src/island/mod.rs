//! 屏幕顶部「灵动岛」窗口控制器。
//!
//! 外形、命中区裁剪与悬停判定思路移植自 Bloom（little-systems/bloom，GPL-3.0）的
//! `window_region.rs` / `windowRegion.ts`：一个覆盖顶部中央的大透明窗口，前端每次形变后上报
//! 它真正画出来的矩形，后端用 `SetWindowRgn` 把窗口裁到这些矩形——区域外内核级点击穿透，
//! 不吞桌面和其他程序的点击。窗口永久 `WS_EX_NOACTIVATE`，展开、点击都不抢焦点。
//!
//! 悬停判定沿用 ClipFlow 边缘便签的做法：由 Rust 线程轮询光标，绕开 WebView2 在裁剪区变化时
//! 丢失 mouseenter / mouseleave 的问题。光标远离屏幕顶部时自动退避，后台几乎不占 CPU。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine as _;
use chrono::{Datelike, Timelike};
use parking_lot::{Condvar, Mutex};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Listener, Manager, WebviewWindow};

use crate::events;
use crate::notes::LogicalRect;
use crate::platform::{
    self, FloatingKind, ForegroundWatchGuard, IslandPillEvent, MonitorInfo, NativeIslandOrbit,
    NativeIslandPillSpec, NativeIslandTickerSlot, NativeIslandVolumeSpec, PhysicalRect,
    WindowHandle,
};
use crate::state::state;
use crate::wm;

pub mod artwork;
pub mod controls;
pub mod files;
pub mod live;
pub mod lyrics;
pub mod mixer;
pub mod osd_suppress;
pub mod weather;

pub const WINDOW: &str = "island";

/// 灵动岛透明画布的逻辑尺寸：覆盖大屏自适应与手动拖拽放大（最大 820×440）+ 凹形肩部 + 伴随小圆泡 + 柔光投影
pub const LOGICAL_W: f64 = 920.0;
pub const LOGICAL_H: f64 = 560.0;

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IslandHoverPayload {
    pub inside: bool,
    pub x: f64,
    pub y: f64,
}

const ISLAND_DEV_ACTION_EVENT: &str = "island-dev-action";

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct IslandWakePayload {
    intent: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    ticker_key: Option<String>,
}

/// 前端切入原生灵动岛静息药丸时交接的即时 UI 状态。
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IslandNativePillHandoff {
    pub ticker_key: Option<String>,
    #[serde(default)]
    pub pending_todo_count: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum WakeIntent {
    Hover,
    Expand,
    Ask,
    Drag,
    Banner,
}

impl WakeIntent {
    fn as_event_str(self) -> &'static str {
        match self {
            Self::Hover => "hover",
            Self::Expand => "expand",
            Self::Ask => "ask",
            Self::Drag => "drag",
            Self::Banner => "banner",
        }
    }
}

struct IslandState {
    monitor_bounds: PhysicalRect,
    origin: (i32, i32),
    size: (u32, u32),
    scale: f64,
    rects: Vec<LogicalRect>,
    toolbar: Vec<LogicalRect>,
    pointer_inside: bool,
    hidden_for_fullscreen: bool,
    hidden_for_capture: bool,
    memory_low: bool,
    prev_foreground: Option<WindowHandle>,
    native_pill_active: bool,
    waking: bool,
    focusable: bool,
    handoff_gen: u64,
    destroy_gen: u64,
    active_ticker_key: Option<String>,
    pending_todo_count: u32,
    pending_replays: Vec<(&'static str, serde_json::Value)>,
}

static ISLAND: Mutex<IslandState> = Mutex::new(IslandState {
    monitor_bounds: PhysicalRect::new(0, 0, 0, 0),
    origin: (0, 0),
    size: (0, 0),
    scale: 1.0,
    rects: Vec::new(),
    toolbar: Vec::new(),
    pointer_inside: false,
    hidden_for_fullscreen: false,
    hidden_for_capture: false,
    memory_low: false,
    prev_foreground: None,
    native_pill_active: false,
    waking: false,
    focusable: false,
    handoff_gen: 0,
    destroy_gen: 0,
    active_ticker_key: None,
    pending_todo_count: 0,
    pending_replays: Vec::new(),
});

static WATCHER_STARTED: AtomicBool = AtomicBool::new(false);
static NATIVE_LISTENERS_STARTED: AtomicBool = AtomicBool::new(false);
static WATCHER_WAKE_LOCK: Mutex<u64> = Mutex::new(0);
static WATCHER_WAKE_CV: Condvar = Condvar::new();
static NATIVE_FS_SYNC_LOCK: Mutex<()> = Mutex::new(());
static NATIVE_FS_GUARD: OnceLock<Mutex<Option<ForegroundWatchGuard>>> = OnceLock::new();
static ART_BGRA_CACHE: Mutex<Option<(String, Option<Vec<u8>>)>> = Mutex::new(None);

fn native_fs_guard() -> &'static Mutex<Option<ForegroundWatchGuard>> {
    NATIVE_FS_GUARD.get_or_init(|| Mutex::new(None))
}

fn wake_watcher() {
    let mut seq = WATCHER_WAKE_LOCK.lock();
    *seq = seq.wrapping_add(1);
    WATCHER_WAKE_CV.notify_all();
}

fn rects_close(a: &[LogicalRect], b: &[LogicalRect]) -> bool {
    a.len() == b.len()
        && a.iter().zip(b.iter()).all(|(l, r)| {
            (l.x - r.x).abs() < 0.25
                && (l.y - r.y).abs() < 0.25
                && (l.width - r.width).abs() < 0.25
                && (l.height - r.height).abs() < 0.25
        })
}

fn primary_monitor() -> Option<MonitorInfo> {
    let monitors = platform::list_monitors().ok()?;
    monitors
        .iter()
        .find(|m| m.is_primary)
        .cloned()
        .or_else(|| monitors.into_iter().next())
}

// ───────────────────────── 原生灵动岛静息药丸生命周期（Windows M3） ─────────────────────────

fn decode_art_bgra_20(art_key: &str) -> Option<Vec<u8>> {
    if art_key.is_empty() {
        return None;
    }
    if let Some((cached_key, cached_val)) = ART_BGRA_CACHE.lock().as_ref() {
        if cached_key == art_key {
            return cached_val.clone();
        }
    }
    let decoded = live::current_art().and_then(|url| {
        let (_, b64) = url.split_once(',')?;
        let raw = base64::engine::general_purpose::STANDARD.decode(b64.trim()).ok()?;
        let img = image::load_from_memory(&raw).ok()?;
        let rgba = img
            .resize_to_fill(20, 20, image::imageops::FilterType::Triangle)
            .to_rgba8();
        let mut out = vec![0u8; 20 * 20 * 4];
        for y in 0..20u32 {
            for x in 0..20u32 {
                let dx = x as f32 + 0.5 - 10.0;
                let dy = y as f32 + 0.5 - 10.0;
                let cov = (10.0 - (dx * dx + dy * dy).sqrt()).clamp(0.0, 1.0);
                let px = rgba.get_pixel(x, y).0;
                let a = (f32::from(px[3]) * cov).round() as u32;
                let idx = ((y * 20 + x) * 4) as usize;
                out[idx] = ((u32::from(px[2]) * a + 127) / 255) as u8;
                out[idx + 1] = ((u32::from(px[1]) * a + 127) / 255) as u8;
                out[idx + 2] = ((u32::from(px[0]) * a + 127) / 255) as u8;
                out[idx + 3] = a as u8;
            }
        }
        Some(out)
    });
    *ART_BGRA_CACHE.lock() = Some((art_key.to_string(), decoded.clone()));
    decoded
}

fn format_temp_short(temp_c: f64, unit: &str) -> String {
    if unit.eq_ignore_ascii_case("f") {
        format!("{}°", (temp_c * 9.0 / 5.0 + 32.0).round() as i32)
    } else {
        format!("{}°", temp_c.round() as i32)
    }
}

fn weather_accent(temp_c: f64) -> (u8, u8, u8) {
    if temp_c <= 6.0 {
        (0x60, 0xA5, 0xFA)
    } else if temp_c <= 16.0 {
        (0x38, 0xBD, 0xF8)
    } else if temp_c <= 26.0 {
        (0xFB, 0xBF, 0x24)
    } else {
        (0xFF, 0x78, 0x49)
    }
}

fn format_duration_short(ms: i64) -> String {
    let mins = (ms.max(0) / 60_000) as u64;
    if mins < 60 {
        format!("{}m", mins.max(1))
    } else {
        let h = mins / 60;
        let m = mins % 60;
        if m == 0 { format!("{h}h") } else { format!("{h}h{m:02}m") }
    }
}

fn scene_accent(scene: &str) -> (u8, u8, u8) {
    match scene {
        "flow" => (0x14, 0xD4, 0xC8),
        "create" => (0xA8, 0x55, 0xF7),
        "distract" => (0xFF, 0x9F, 0x0A),
        "video_learn" => (0x38, 0xBD, 0xF8),
        "call" => (0x30, 0xD1, 0x58),
        "rest" => (0x60, 0xA5, 0xFA),
        _ => (0x8E, 0x8E, 0x93),
    }
}

fn build_clock_ticker_slot() -> NativeIslandTickerSlot {
    let now = chrono::Local::now();
    let wd = match now.weekday() {
        chrono::Weekday::Mon => "周一",
        chrono::Weekday::Tue => "周二",
        chrono::Weekday::Wed => "周三",
        chrono::Weekday::Thu => "周四",
        chrono::Weekday::Fri => "周五",
        chrono::Weekday::Sat => "周六",
        chrono::Weekday::Sun => "周日",
    };
    let day_secs = f32::from(now.hour() as u16) * 3600.0 + f32::from(now.minute() as u16) * 60.0;
    let prog = (day_secs / 86_400.0).clamp(0.04, 1.0);
    NativeIslandTickerSlot {
        key: "clock".into(),
        icon_kind: 0,
        label: format!("{}月{}日 {wd}\t{:02}:{:02}", now.month(), now.day(), now.hour(), now.minute()),
        accent_rgb: (0xE5, 0xE5, 0xEA),
        progress: Some(prog),
    }
}

fn next_upcoming_trigger(app: &AppHandle) -> Option<crate::storage::note_triggers::NoteTrigger> {
    let list = state(app)
        .db
        .with_read(|c| crate::storage::note_triggers::list_all(c))
        .ok()?;
    let now = crate::storage::now_ms();
    list.into_iter()
        .filter(|tr| {
            tr.kind != "app"
                && !tr.paused
                && matches!(tr.status.as_str(), "armed" | "snoozed")
                && tr.fire_at_ms.is_some_and(|at| at >= now - 60_000)
        })
        .min_by_key(|tr| tr.fire_at_ms.unwrap_or(i64::MAX))
}

fn build_native_pill_spec(app: &AppHandle) -> Option<(NativeIslandPillSpec, MonitorInfo)> {
    let monitor = primary_monitor()?;
    let (cfg, sr_sync, show_focus_on_island, dark) = {
        let st = state(app);
        let s = st.settings.read();
        let v = *st.visuals.read();
        let dark = match s.appearance.theme.as_str() {
            "dark" => true,
            "light" => false,
            _ => v.dark_mode,
        };
        let show_focus_on_island =
            !matches!(s.focus.display_mode.as_str(), "floating" | "none");
        (
            s.island.clone(),
            s.screen_record.enabled && s.screen_record.island_sync,
            show_focus_on_island,
            dark,
        )
    };
    let (active_key, pending_todos) = {
        let st = ISLAND.lock();
        (st.active_ticker_key.clone(), st.pending_todo_count)
    };
    let clock_text = chrono::Local::now().format("%H:%M").to_string();
    let floating = cfg.style == "floating";
    let is_ticker = cfg.collapsed_mode != "classic";
    let has_widget = |id: &str| cfg.widgets.iter().any(|w| w == id);

    let selected_weather_city = if cfg.weather_selected >= 0 {
        cfg.weather_cities.get(cfg.weather_selected as usize)
    } else {
        None
    };
    let media = cfg.show_media.then(live::current_media).flatten().filter(|m| m.active);
    let weather = has_widget("weather")
        .then(|| weather::latest_snapshot(app, selected_weather_city))
        .flatten();
    let screen_time = (sr_sync && has_widget("screentime"))
        .then(crate::screen_record::island_bridge::latest_payload)
        .flatten();
    let (_, _, keep_awake) = live::fast_volume_and_awake();
    let upcoming = has_widget("calendar").then(|| next_upcoming_trigger(app)).flatten();

    let mut ticker_slots = Vec::new();
    let mut left_orbit = None;
    let mut right_orbit = None;

    if is_ticker {
        let items: Vec<&str> = if cfg.ticker_items.is_empty() {
            vec!["clock", "weather", "screentime", "media", "calendar"]
        } else {
            cfg.ticker_items.iter().map(String::as_str).collect()
        };
        for item in items {
            match item {
                "clock" => ticker_slots.push(build_clock_ticker_slot()),
                "weather" => {
                    if let Some(ref w) = weather {
                        if let Some(temp) = w.temperature {
                            let temp_s = format_temp_short(temp, &cfg.weather_unit);
                            let name = if w.display_name.is_empty() { "天气" } else { w.display_name.as_str() };
                            let prog = w.days.first().and_then(|d| {
                                let (lo, hi) = (d.low_c?, d.high_c?);
                                Some(((temp - lo) / (hi - lo).max(2.0)).clamp(0.14, 0.95) as f32)
                            });
                            ticker_slots.push(NativeIslandTickerSlot {
                                key: "weather".into(),
                                icon_kind: 1,
                                label: format!("{name}\t{temp_s}"),
                                accent_rgb: weather_accent(temp),
                                progress: prog.or(Some(0.5)),
                            });
                        }
                    }
                }
                "screentime" => {
                    if let Some(ref st) = screen_time {
                        let hidden = st.capture_paused || st.privacy_blur || st.privacy_shield || st.scene == "privacy";
                        let title = if hidden || st.app_name.is_empty() { "屏幕时间" } else { st.app_name.as_str() };
                        let val = if hidden {
                            "隐私".into()
                        } else if st.today_active_ms > 0 {
                            format_duration_short(st.today_active_ms)
                        } else {
                            format!("{}%", st.today_focus_pct.round() as i32)
                        };
                        ticker_slots.push(NativeIslandTickerSlot {
                            key: "screentime".into(),
                            icon_kind: 2,
                            label: format!("{title}\t{val}"),
                            accent_rgb: scene_accent(&st.scene),
                            progress: Some((st.focus_progress as f32).clamp(0.06, 1.0)),
                        });
                    }
                }
                "media" => {
                    if let Some(ref m) = media {
                        if m.playing {
                            let prog = if m.duration_ms > 0 {
                                (m.position_ms as f32 / m.duration_ms as f32).clamp(0.05, 1.0)
                            } else {
                                0.45
                            };
                            let title = if !m.title.is_empty() { m.title.as_str() } else { m.artist.as_str() };
                            ticker_slots.push(NativeIslandTickerSlot {
                                key: "media".into(),
                                icon_kind: 3,
                                label: format!("{title}\t♪"),
                                accent_rgb: (0xFF, 0x45, 0x60),
                                progress: Some(prog),
                            });
                        }
                    }
                }
                "calendar" => {
                    if let Some(ref tr) = upcoming {
                        let rem = tr.fire_at_ms.unwrap_or(0) - crate::storage::now_ms();
                        let title = if tr.line_preview.trim().is_empty() {
                            tr.raw_token.as_str()
                        } else {
                            tr.line_preview.trim()
                        };
                        ticker_slots.push(NativeIslandTickerSlot {
                            key: format!("calendar:{}", tr.id),
                            icon_kind: 4,
                            label: format!("{title}\t{}", format_duration_short(rem)),
                            accent_rgb: (0x30, 0xD1, 0x58),
                            progress: Some(0.5),
                        });
                    }
                }
                "year" => {
                    let now = chrono::Local::now();
                    let days_in_year = if chrono::NaiveDate::from_ymd_opt(now.year(), 2, 29).is_some() { 366.0 } else { 365.0 };
                    let pct = (now.ordinal() as f32 / days_in_year * 100.0).clamp(0.0, 100.0);
                    ticker_slots.push(NativeIslandTickerSlot {
                        key: "year".into(),
                        icon_kind: 6,
                        label: format!("{} · W{}\t{pct:.1}%", now.year(), now.iso_week().week()),
                        accent_rgb: (0xAF, 0x52, 0xDE),
                        progress: Some((pct / 100.0).clamp(0.05, 1.0)),
                    });
                }
                _ => {}
            }
        }
        if ticker_slots.is_empty() {
            ticker_slots.push(build_clock_ticker_slot());
        }
    } else {
        // 经典模式：主胶囊默认显示时钟（或紧致天气温度），左右圆泡按优先级展示媒体封面 / 天气 / 屏幕时间 / 防息屏 / 待办数
        if let Some(ref w) = weather {
            if cfg.weather_compact {
                if let Some(temp) = w.temperature {
                    ticker_slots.push(NativeIslandTickerSlot {
                        key: "weather".into(),
                        icon_kind: 1,
                        label: format_temp_short(temp, &cfg.weather_unit),
                        accent_rgb: weather_accent(temp),
                        progress: None,
                    });
                }
            }
        }
        let mut orbits: Vec<NativeIslandOrbit> = Vec::new();
        if let Some(ref m) = media {
            orbits.push(NativeIslandOrbit {
                icon_kind: 1,
                accent_rgb: (0xFF, 0x45, 0x60),
                label: if m.has_art { String::new() } else { "♪".into() },
                art_bgra: m.has_art.then(|| decode_art_bgra_20(&m.art_key)).flatten(),
            });
        }
        if let Some(ref st) = screen_time {
            if !st.capture_paused && !st.privacy_blur && !st.privacy_shield && st.scene != "privacy" {
                orbits.push(NativeIslandOrbit {
                    icon_kind: 3,
                    accent_rgb: scene_accent(&st.scene),
                    label: format!("{}%", st.today_focus_pct.round() as i32),
                    art_bgra: None,
                });
            }
        }
        if keep_awake && orbits.len() < 2 {
            orbits.push(NativeIslandOrbit {
                icon_kind: 6,
                accent_rgb: (0xFF, 0x9F, 0x0A),
                label: String::new(),
                art_bgra: None,
            });
        }
        if pending_todos > 0 && orbits.len() < 2 {
            orbits.push(NativeIslandOrbit {
                icon_kind: 4,
                accent_rgb: (0x30, 0xD1, 0x58),
                label: pending_todos.min(99).to_string(),
                art_bgra: None,
            });
        }
        let mut it = orbits.into_iter();
        left_orbit = it.next();
        right_orbit = it.next();
    }

    let focus_slot = (show_focus_on_island && !crate::focus::widget::is_visible())
        .then(crate::focus::active_island_slot)
        .flatten();
    let spec = NativeIslandPillSpec {
        floating,
        glass: cfg.glass,
        dark,
        width_dp: 228.0,
        height_dp: 34.0,
        top_offset_dp: if floating { 10.0 } else { 0.0 },
        is_ticker,
        clock_text,
        left_orbit,
        right_orbit,
        ticker_slots,
        active_ticker_key: active_key,
        ticker_interval_sec: cfg.ticker_interval_sec.min(60),
        focus_slot,
        monitor_bounds: monitor.bounds,
        scale: monitor.scale_factor.max(0.5) as f32,
        capturable: true,
    };
    Some((spec, monitor))
}

fn sync_native_fullscreen_watch_blocking(app: &AppHandle) {
    if !platform::uses_native_island_pill() {
        return;
    }
    let _sync_guard = NATIVE_FS_SYNC_LOCK.lock();
    let native_active = ISLAND.lock().native_pill_active;
    let want = native_active && state(app).settings.read().island.enabled;
    if !want {
        let old = native_fs_guard().lock().take();
        drop(old);
        return;
    }
    if native_fs_guard().lock().is_some() {
        return;
    }
    let app_cb = app.clone();
    if let Some(guard) = platform::watch_foreground_changes(Arc::new(move |_| {
        check_native_pill_fullscreen(&app_cb);
    })) {
        *native_fs_guard().lock() = Some(guard);
    }
}

fn sync_native_fullscreen_watch(app: &AppHandle) {
    if !platform::uses_native_island_pill() {
        return;
    }
    let app_bg = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        sync_native_fullscreen_watch_blocking(&app_bg);
    });
}

fn check_native_pill_fullscreen(app: &AppHandle) {
    let hide_in_fs = state(app).settings.read().island.hide_in_fullscreen;
    let (active, bounds, was_hidden, hidden_cap) = {
        let st = ISLAND.lock();
        (
            st.native_pill_active,
            st.monitor_bounds,
            st.hidden_for_fullscreen,
            st.hidden_for_capture,
        )
    };
    if !active {
        return;
    }
    let rect_fs = !bounds.is_empty() && platform::is_fullscreen_on_monitor(bounds);
    crate::screen_record::reminders::set_island_fullscreen_hint(app, rect_fs);
    if hidden_cap || (!hide_in_fs && !was_hidden) {
        return;
    }
    let should_hide = hide_in_fs && rect_fs;
    if should_hide == was_hidden {
        return;
    }
    ISLAND.lock().hidden_for_fullscreen = should_hide;
    if should_hide {
        let _ = app.run_on_main_thread(platform::hide_native_island_pill);
    } else {
        refresh_native_island_pill(app);
    }
    crate::focus::widget::sync_current(app);
}

fn make_pill_event_handler(app: AppHandle) -> Arc<dyn Fn(IslandPillEvent) + Send + Sync> {
    Arc::new(move |ev| match ev {
        IslandPillEvent::Hover { x, y } => {
            wake_island_from_native_pill(&app, WakeIntent::Hover, Some((x, y)), None);
        }
        IslandPillEvent::Click => {
            wake_island_from_native_pill(&app, WakeIntent::Expand, None, None);
        }
        IslandPillEvent::RightClick => {
            wake_island_from_native_pill(&app, WakeIntent::Ask, None, None);
        }
        IslandPillEvent::DragOver => {
            wake_island_from_native_pill(&app, WakeIntent::Drag, None, None);
        }
        IslandPillEvent::TickerStepped { key } => {
            ISLAND.lock().active_ticker_key = Some(key);
        }
    })
}

fn push_pending_replay(
    replays: &mut Vec<(&'static str, serde_json::Value)>,
    event_name: &'static str,
    val: serde_json::Value,
) {
    let replace_same = matches!(
        event_name,
        events::ISLAND_MEDIA
            | events::SCREEN_RECORD_ISLAND
            | events::GIF_STATE
            | events::LONGSHOT_STATE
            | events::OCR_ENGINE_DOWNLOAD
            | events::OCR_LATEX_DOWNLOAD
            | events::UPDATE_STATUS
    );
    if replace_same {
        if let Some(existing) = replays.iter_mut().find(|(n, _)| *n == event_name) {
            existing.1 = val;
            return;
        }
    }
    if replays.len() >= 8 {
        replays.remove(0);
    }
    replays.push((event_name, val));
}

fn wake_or_queue_banner(app: &AppHandle, event_name: &'static str, val: serde_json::Value) {
    let wake_val = {
        let mut st = ISLAND.lock();
        if st.native_pill_active {
            Some(val)
        } else {
            if st.waking || !crate::lifecycle::is_ready(WINDOW) {
                push_pending_replay(&mut st.pending_replays, event_name, val);
            }
            None
        }
    };
    if let Some(val) = wake_val {
        wake_island_from_native_pill(app, WakeIntent::Banner, None, Some((event_name, val)));
    }
}

fn listen_wake_banner(app: &AppHandle, event_name: &'static str, require_hud: bool) {
    let app_cb = app.clone();
    app.listen_any(event_name, move |ev| {
        {
            let st = state(&app_cb);
            let s = st.settings.read();
            if !s.island.enabled || (require_hud && !s.island.show_hud) {
                return;
            }
        }
        let Ok(val) = serde_json::from_str::<serde_json::Value>(ev.payload()) else {
            return;
        };
        wake_or_queue_banner(&app_cb, event_name, val);
    });
}

fn download_event_active(val: &serde_json::Value) -> bool {
    let has_stage = val
        .get("stage")
        .and_then(serde_json::Value::as_str)
        .is_some_and(|s| !s.is_empty());
    let has_error = val
        .get("error")
        .is_some_and(|e| !e.is_null() && e.as_str() != Some(""));
    has_stage && !has_error
}

fn ensure_native_island_listeners(app: &AppHandle) {
    if !platform::uses_native_island_pill() {
        return;
    }
    if NATIVE_LISTENERS_STARTED.swap(true, Ordering::AcqRel) {
        return;
    }

    // 音量变更：静息原生药丸直接绘制 1.2s 紧凑音量条（零 WebView2 唤醒）
    let app_vol = app.clone();
    app.listen_any(events::ISLAND_VOLUME, move |ev| {
        let (active, hidden_fs, hidden_cap) = {
            let st = ISLAND.lock();
            (st.native_pill_active, st.hidden_for_fullscreen, st.hidden_for_capture)
        };
        if !active || hidden_fs || hidden_cap {
            return;
        }
        {
            let st = state(&app_vol);
            let s = st.settings.read();
            if !s.island.enabled || !s.island.show_hud {
                return;
            }
        }
        let Ok(val) = serde_json::from_str::<serde_json::Value>(ev.payload()) else {
            return;
        };
        let level = val.get("level").and_then(serde_json::Value::as_f64).unwrap_or(0.0);
        let muted = val.get("muted").and_then(serde_json::Value::as_bool).unwrap_or(false);
        let percent = (level.clamp(0.0, 1.0) * 100.0).round() as u8;
        platform::show_native_island_volume(NativeIslandVolumeSpec { percent, muted });
    });

    // 媒体状态：若开启同步滚动歌词胶囊且正在播放则按需唤醒 WebView2，否则仅原位刷新封面/圆泡
    let app_media = app.clone();
    app.listen_any(events::ISLAND_MEDIA, move |ev| {
        let (enabled, want_lyric_wake) = {
            let st = state(&app_media);
            let s = st.settings.read();
            (s.island.enabled, s.island.show_media && s.island.lyric_pill)
        };
        if !enabled {
            return;
        }
        if want_lyric_wake {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(ev.payload()) {
                let playing = val.get("playing").and_then(serde_json::Value::as_bool).unwrap_or(false);
                if playing {
                    wake_or_queue_banner(&app_media, events::ISLAND_MEDIA, val);
                    return;
                }
            }
        }
        if ISLAND.lock().native_pill_active {
            refresh_native_island_pill(&app_media);
        }
    });

    // 后台数据更新：原位刷新原生药丸（绝不重置 40s WebView2 销毁计时器）
    for ev_name in [
        events::ISLAND_WEATHER,
        events::NOTES_TRIGGERS_CHANGED,
        events::NOTES_CHANGED,
    ] {
        let app_ref = app.clone();
        app.listen_any(ev_name, move |_| {
            if ISLAND.lock().native_pill_active {
                refresh_native_island_pill(&app_ref);
            }
        });
    }

    // 屏幕时间联动：仅在跨过分心轻提阈值弹横幅时唤醒 WebView2（含 waking 期间补队），其余静默原位刷新原生药丸
    let app_sr = app.clone();
    app.listen_any(events::SCREEN_RECORD_ISLAND, move |ev| {
        if !state(&app_sr).settings.read().island.enabled {
            return;
        }
        let Ok(val) = serde_json::from_str::<serde_json::Value>(ev.payload()) else {
            if ISLAND.lock().native_pill_active {
                refresh_native_island_pill(&app_sr);
            }
            return;
        };
        if val.get("triggerDriftBanner").and_then(serde_json::Value::as_bool).unwrap_or(false) {
            wake_or_queue_banner(&app_sr, events::SCREEN_RECORD_ISLAND, val);
        } else if ISLAND.lock().native_pill_active {
            refresh_native_island_pill(&app_sr);
        }
    });

    // 强提醒横幅：唤醒 WebView2 并可靠重放（覆盖 8s–40s 挂起与冷启动区间）
    listen_wake_banner(app, events::ISLAND_WEATHER_ALERT, false);
    listen_wake_banner(app, events::ISLAND_HEALTH_REMINDER, false);
    listen_wake_banner(app, events::ISLAND_DEVICE, true);
    listen_wake_banner(app, events::ISLAND_POWER, true);

    // 录屏、长截图、模型下载、应用更新等长耗时实时任务：激活时唤醒 WebView2 展示进度环
    let app_gif = app.clone();
    app.listen_any(events::GIF_STATE, move |ev| {
        if !state(&app_gif).settings.read().island.enabled {
            return;
        }
        let Ok(val) = serde_json::from_str::<serde_json::Value>(ev.payload()) else {
            return;
        };
        let active = val.get("active").and_then(serde_json::Value::as_bool).unwrap_or(false)
            || val.get("recording").and_then(serde_json::Value::as_bool).unwrap_or(false);
        if active {
            wake_or_queue_banner(&app_gif, events::GIF_STATE, val);
        }
    });

    let app_ls = app.clone();
    app.listen_any(events::LONGSHOT_STATE, move |ev| {
        if !state(&app_ls).settings.read().island.enabled {
            return;
        }
        let Ok(val) = serde_json::from_str::<serde_json::Value>(ev.payload()) else {
            return;
        };
        if val.get("active").and_then(serde_json::Value::as_bool).unwrap_or(false) {
            wake_or_queue_banner(&app_ls, events::LONGSHOT_STATE, val);
        }
    });

    for ev_name in [events::OCR_ENGINE_DOWNLOAD, events::OCR_LATEX_DOWNLOAD] {
        let app_dl = app.clone();
        app.listen_any(ev_name, move |ev| {
            if !state(&app_dl).settings.read().island.enabled {
                return;
            }
            let Ok(val) = serde_json::from_str::<serde_json::Value>(ev.payload()) else {
                return;
            };
            if download_event_active(&val) {
                wake_or_queue_banner(&app_dl, ev_name, val);
            }
        });
    }

    let app_upd = app.clone();
    app.listen_any(events::UPDATE_STATUS, move |ev| {
        if !state(&app_upd).settings.read().island.enabled {
            return;
        }
        let Ok(val) = serde_json::from_str::<serde_json::Value>(ev.payload()) else {
            return;
        };
        if matches!(
            val.get("stage").and_then(serde_json::Value::as_str),
            Some("downloading" | "verifying" | "installing")
        ) {
            wake_or_queue_banner(&app_upd, events::UPDATE_STATUS, val);
        }
    });

    // 灵动岛开发者实验室快捷调试指令：无条件唤醒并重放
    let app_dev = app.clone();
    app.listen_any(ISLAND_DEV_ACTION_EVENT, move |ev| {
        if !state(&app_dev).settings.read().island.enabled {
            return;
        }
        let Ok(val) = serde_json::from_str::<serde_json::Value>(ev.payload()) else {
            return;
        };
        wake_or_queue_banner(&app_dev, ISLAND_DEV_ACTION_EVENT, val);
    });

    // 便签定时触发器：使用 app.listen 仅订阅全局广播（忽略 notes-deck 的 emit_to 重放），按需唤醒灵动岛播报横幅
    let app_trig = app.clone();
    app.listen(events::NOTES_TRIGGER_FIRED, move |ev| {
        {
            let st = state(&app_trig);
            let s = st.settings.read();
            if !s.island.enabled || !s.island.replace_toasts {
                return;
            }
        }
        let Ok(val) = serde_json::from_str::<serde_json::Value>(ev.payload()) else {
            return;
        };
        wake_or_queue_banner(&app_trig, events::NOTES_TRIGGER_FIRED, val);
    });
}

/// 刷新原生灵动岛药丸（仅在 `native_pill_active == true` 时生效；保留 `destroy_gen` 不重置 40s 销毁倒计时）。
pub fn refresh_native_island_pill(app: &AppHandle) {
    if !platform::uses_native_island_pill() || !ISLAND.lock().native_pill_active {
        return;
    }
    let app_bg = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        refresh_native_island_pill_blocking(&app_bg, true);
    });
}

/// 专注计时状态变更时即时原位刷新原生灵动岛药丸（零 WebView2 唤醒，不重置静息销毁计时器）。
pub fn refresh_native_pill_for_focus(app: &AppHandle) {
    if !is_native_pill_active() {
        return;
    }
    refresh_native_island_pill(app);
}

fn refresh_native_island_pill_blocking(app: &AppHandle, allow_show: bool) {
    let Some((spec, monitor)) = build_native_pill_spec(app) else {
        return;
    };
    let hide_in_fs = state(app).settings.read().island.hide_in_fullscreen;
    let rect_fs = platform::is_fullscreen_on_monitor(monitor.bounds);
    crate::screen_record::reminders::set_island_fullscreen_hint(app, rect_fs);
    let is_fs = hide_in_fs && rect_fs;

    let (active, hidden_cap) = {
        let mut st = ISLAND.lock();
        if !st.native_pill_active {
            return;
        }
        st.monitor_bounds = monitor.bounds;
        st.scale = monitor.scale_factor.max(0.5);
        st.hidden_for_fullscreen = is_fs;
        (st.native_pill_active, st.hidden_for_capture)
    };
    if !active {
        return;
    }

    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        if !ISLAND.lock().native_pill_active {
            return;
        }
        if is_fs {
            platform::hide_native_island_pill();
            return;
        }
        if hidden_cap {
            platform::update_native_island_pill(spec);
            return;
        }
        if allow_show && !platform::is_native_island_pill_visible() {
            let _ = platform::show_native_island_pill(spec, make_pill_event_handler(ui));
        } else {
            platform::update_native_island_pill(spec);
        }
    });
}

/// 前端收起态稳定静置 3 秒后调用：切入原生分层灵动岛药丸，挂起轮询线程并 40 秒后销毁 WebView2。
pub fn enter_native_pill(app: &AppHandle, handoff: Option<IslandNativePillHandoff>) {
    if !platform::uses_native_island_pill() {
        return;
    }
    let cfg = state(app).settings.read().island.clone();
    if !cfg.enabled || cfg.toolbar_enabled {
        return;
    }
    if let Some(h) = handoff {
        let mut st = ISLAND.lock();
        if let Some(k) = h.ticker_key {
            st.active_ticker_key = Some(k);
        }
        st.pending_todo_count = h.pending_todo_count;
    }
    let start_handoff_gen = {
        let st = ISLAND.lock();
        if st.pointer_inside
            || st.focusable
            || st.hidden_for_capture
            || st.native_pill_active
            || st.waking
        {
            return;
        }
        st.handoff_gen
    };
    let Some((spec, monitor)) = build_native_pill_spec(app) else {
        return;
    };
    let rect_fs = platform::is_fullscreen_on_monitor(monitor.bounds);
    crate::screen_record::reminders::set_island_fullscreen_hint(app, rect_fs);
    let is_fs = cfg.hide_in_fullscreen && rect_fs;

    let gen = {
        let mut st = ISLAND.lock();
        if st.pointer_inside
            || st.focusable
            || st.hidden_for_capture
            || st.native_pill_active
            || st.waking
            || st.handoff_gen != start_handoff_gen
        {
            return;
        }
        st.monitor_bounds = monitor.bounds;
        st.scale = monitor.scale_factor.max(0.5);
        st.native_pill_active = true;
        st.hidden_for_fullscreen = is_fs;
        st.memory_low = true;
        st.destroy_gen = st.destroy_gen.wrapping_add(1);
        st.destroy_gen
    };

    live::set_levels_wanted(false);
    live::set_system_wanted(false);
    mixer::pause_watch();
    wake_watcher();
    sync_native_fullscreen_watch_blocking(app);

    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        {
            let mut st = ISLAND.lock();
            if !st.native_pill_active || st.destroy_gen != gen {
                return;
            }
            if st.pointer_inside
                || st.focusable
                || st.hidden_for_capture
                || st.handoff_gen != start_handoff_gen
            {
                st.native_pill_active = false;
                st.memory_low = false;
                st.destroy_gen = st.destroy_gen.wrapping_add(1);
                drop(st);
                sync_native_fullscreen_watch(&ui);
                wake_watcher();
                return;
            }
        }
        if !is_fs {
            if platform::show_native_island_pill(spec, make_pill_event_handler(ui.clone())).is_none() {
                {
                    let mut st = ISLAND.lock();
                    if st.destroy_gen == gen {
                        st.native_pill_active = false;
                        st.memory_low = false;
                        st.destroy_gen = st.destroy_gen.wrapping_add(1);
                    }
                }
                sync_native_fullscreen_watch(&ui);
                wake_watcher();
                return;
            }
        } else {
            platform::hide_native_island_pill();
        }
        let has_webview = if let Some(win) = ui.get_webview_window(WINDOW) {
            apply_focusable(&win, false);
            platform::hide_window(&win);
            platform::set_webview_memory_low(&win, true);
            true
        } else {
            false
        };
        if has_webview {
            let app_destroy = ui.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_secs(40)).await;
                let should_destroy = {
                    let st = ISLAND.lock();
                    st.native_pill_active && st.destroy_gen == gen
                };
                if !should_destroy {
                    return;
                }
                let ui = app_destroy.clone();
                let _ = app_destroy.run_on_main_thread(move || {
                    let still_valid = {
                        let st = ISLAND.lock();
                        st.native_pill_active && st.destroy_gen == gen
                    };
                    if !still_valid {
                        return;
                    }
                    if let Some(win) = ui.get_webview_window(WINDOW) {
                        apply_focusable(&win, false);
                        platform::hide_window(&win);
                        crate::lifecycle::forget(WINDOW);
                        crate::web_watch::clear(WINDOW);
                        let _ = win.destroy();
                        platform::trim_process_memory();
                        tracing::info!("灵动岛原生药丸静息超 40s，已销毁 WebView2 进程释放内存");
                    }
                });
            });
        }
    });
}

struct WakingGuard(u64);

impl Drop for WakingGuard {
    fn drop(&mut self) {
        let mut st = ISLAND.lock();
        if st.handoff_gen == self.0 {
            st.waking = false;
        }
    }
}

fn wake_island_from_native_pill(
    app: &AppHandle,
    intent: WakeIntent,
    hover_xy: Option<(i32, i32)>,
    queued_event: Option<(&'static str, serde_json::Value)>,
) {
    let wake_gen = {
        let mut st = ISLAND.lock();
        if !st.native_pill_active {
            if let Some(ev) = queued_event {
                if st.waking || !crate::lifecycle::is_ready(WINDOW) {
                    push_pending_replay(&mut st.pending_replays, ev.0, ev.1);
                }
            }
            return;
        }
        st.native_pill_active = false;
        st.waking = true;
        st.memory_low = false;
        st.destroy_gen = st.destroy_gen.wrapping_add(1);
        st.handoff_gen = st.handoff_gen.wrapping_add(1);
        if hover_xy.is_some() || matches!(intent, WakeIntent::Hover | WakeIntent::Expand) {
            st.pointer_inside = true;
        }
        if let Some(ev) = queued_event {
            push_pending_replay(&mut st.pending_replays, ev.0, ev.1);
        }
        st.handoff_gen
    };
    let waking_guard = WakingGuard(wake_gen);

    sync_native_fullscreen_watch(app);
    start_watcher(app);
    wake_watcher();

    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        let waking_guard = waking_guard;
        let enabled = state(&ui).settings.read().island.enabled;
        if !enabled || ISLAND.lock().native_pill_active {
            return;
        }
        let existed = ui.get_webview_window(WINDOW).is_some();
        crate::lifecycle::when_ready(&ui, WINDOW, create_window, move |app, win| {
            let deliver = {
                let app = app.clone();
                let win_cb = win.clone();
                move || {
                    let _guard = waking_guard;
                    let enabled = state(&app).settings.read().island.enabled;
                    if !enabled || ISLAND.lock().native_pill_active {
                        return;
                    }
                    place_on_primary(&win_cb);
                    apply_region(&win_cb);
                    platform::set_webview_memory_low(&win_cb, false);
                    let (origin, scale, hidden_fs, hidden_cap, ticker_key, replays) = {
                        let mut st = ISLAND.lock();
                        if st.handoff_gen == wake_gen {
                            st.waking = false;
                        }
                        let replays = std::mem::take(&mut st.pending_replays);
                        (
                            st.origin,
                            st.scale.max(0.5),
                            st.hidden_for_fullscreen,
                            st.hidden_for_capture,
                            st.active_ticker_key.clone(),
                            replays,
                        )
                    };
                    if (!hidden_fs || intent == WakeIntent::Ask) && !hidden_cap {
                        let _ = platform::show_without_activate(&win_cb);
                        crate::focus::widget::sync_current(&app);
                    }
                    if let Some((sx, sy)) = hover_xy {
                        emit_hover(&app, true, sx, sy, origin, scale);
                    }
                    let _ = app.emit_to(
                        WINDOW,
                        events::ISLAND_WAKE,
                        IslandWakePayload {
                            intent: intent.as_event_str(),
                            ticker_key,
                        },
                    );
                    for (ev_name, payload) in replays {
                        let _ = app.emit_to(WINDOW, ev_name, payload);
                    }
                    platform::hide_native_island_pill();
                }
            };
            if existed {
                platform::wake_webview(&win, deliver);
            } else {
                deliver();
            }
        });
    });
}

/// 应用就绪与设置变更时调用：按设置显示 / 隐藏灵动岛（关闭时直接销毁窗口释放 WebView2 渲染进程）。
pub fn reconfigure(app: &AppHandle) {
    ensure_native_island_listeners(app);
    let cfg = state(app).settings.read().island.clone();
    if !cfg.enabled {
        {
            let mut st = ISLAND.lock();
            st.pointer_inside = false;
            st.memory_low = false;
            st.native_pill_active = false;
            st.waking = false;
            st.focusable = false;
            st.hidden_for_fullscreen = false;
            st.pending_replays.clear();
            st.destroy_gen = st.destroy_gen.wrapping_add(1);
            st.handoff_gen = st.handoff_gen.wrapping_add(1);
        }
        sync_native_fullscreen_watch(app);
        let ui = app.clone();
        let _ = app.run_on_main_thread(move || {
            platform::hide_native_island_pill();
            if let Some(win) = ui.get_webview_window(WINDOW) {
                apply_focusable(&win, false);
                platform::hide_window(&win);
                crate::lifecycle::forget(WINDOW);
                crate::web_watch::clear(WINDOW);
                let _ = win.destroy();
                platform::trim_process_memory();
            }
        });
        live::set_levels_wanted(false);
        live::set_system_wanted(false);
        mixer::pause_watch();
        clear_caches();
        wake_watcher();
        live::notify_reconfigured();
        osd_suppress::sync(app);
        crate::focus::widget::sync_current(app);
        return;
    }

    let allow_native = platform::uses_native_island_pill() && !cfg.toolbar_enabled;
    if allow_native {
        let keep_webview = {
            let st = ISLAND.lock();
            !st.native_pill_active && (st.waking || app.get_webview_window(WINDOW).is_some())
        };
        if !keep_webview {
            // 冷启动或已处于原生药丸态：零 WebView2 直接渲染原生分层静息药丸
            {
                let mut st = ISLAND.lock();
                let was_active = st.native_pill_active;
                st.native_pill_active = true;
                st.pointer_inside = false;
                st.memory_low = true;
                if !was_active {
                    st.destroy_gen = st.destroy_gen.wrapping_add(1);
                }
            }
            let app_bg = app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                sync_native_fullscreen_watch_blocking(&app_bg);
                refresh_native_island_pill_blocking(&app_bg, true);
            });
            start_watcher(app);
            live::start(app);
            weather::start(app);
            controls::start(app);
            wake_watcher();
            live::notify_reconfigured();
            osd_suppress::sync(app);
            crate::focus::widget::sync_current(app);
            return;
        }
    } else if ISLAND.lock().native_pill_active {
        {
            let mut st = ISLAND.lock();
            st.native_pill_active = false;
            st.memory_low = false;
            st.destroy_gen = st.destroy_gen.wrapping_add(1);
        }
        sync_native_fullscreen_watch(app);
        let _ = app.run_on_main_thread(platform::hide_native_island_pill);
    }

    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        ensure_window(&ui);
    });
    start_watcher(app);
    live::start(app);
    weather::start(app);
    controls::start(app);
    wake_watcher();
    live::notify_reconfigured();
    osd_suppress::sync(app);
    crate::focus::widget::sync_current(app);
}

/// 当前灵动岛是否正处于原生静息药丸态（零 WebView2 驻留）。
pub fn is_native_pill_active() -> bool {
    ISLAND.lock().native_pill_active
}

/// 灵动岛当前是否开启且在屏幕上可见（供专注计时小组件“自动”互斥策略判断）。
pub fn is_visible_for_focus(app: &AppHandle) -> bool {
    if !state(app).settings.read().island.enabled {
        return false;
    }
    let (hidden_fs, native_active) = {
        let st = ISLAND.lock();
        (st.hidden_for_fullscreen, st.native_pill_active)
    };
    if hidden_fs {
        return false;
    }
    if native_active {
        return true;
    }
    app.get_webview_window(WINDOW)
        .is_some_and(|w| platform::is_window_visible(&w))
}

/// 若灵动岛当前处于原生静息药丸态，触发一次高亮脉冲提示（供设置页定位当前药丸）。
pub fn pulse_native_pill() -> bool {
    if !is_native_pill_active() {
        return false;
    }
    platform::pulse_native_island_pill()
}

/// 在当前平台支持且满足条件时主动将灵动岛切回原生静息药丸态（返回是否成功切入）。
pub fn switch_to_native_pill(app: &AppHandle) -> bool {
    if !platform::uses_native_island_pill() {
        return false;
    }
    let cfg = state(app).settings.read().island.clone();
    if !cfg.enabled || cfg.toolbar_enabled || is_native_pill_active() {
        return false;
    }
    enter_native_pill(app, None);
    is_native_pill_active()
}

/// 非阻塞统计灵动岛当前可清理内存缓存字节数（专辑封面 BGRA 像素缓存、封面 Data URL 缓存与歌词缓存）。
pub fn cache_memory_bytes() -> u64 {
    let mut bytes = 0u64;
    if let Some(guard) = ART_BGRA_CACHE.try_lock() {
        if let Some((key, pixels)) = guard.as_ref() {
            bytes = bytes
                .saturating_add(key.capacity() as u64)
                .saturating_add(pixels.as_ref().map_or(0, |v| v.capacity() as u64));
        }
    }
    bytes
        .saturating_add(artwork::cache_memory_bytes())
        .saturating_add(lyrics::cache_memory_bytes())
}

/// 清空灵动岛歌曲封面与歌词内存缓存（主动释放内存或关闭灵动岛时调用）。
pub fn clear_caches() {
    artwork::clear_cache();
    lyrics::clear_cache();
    *ART_BGRA_CACHE.lock() = None;
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoticePayload {
    pub kind: &'static str,
    pub message: String,
}

/// 把 ClipFlow 的通知交给灵动岛弹出。岛没开、处于原生静息药丸态、没就绪、被全屏或截图藏起来时返回 false，由调用方走原生右下角轻提示。
pub fn try_notice(app: &AppHandle, kind: &'static str, message: &str) -> bool {
    {
        let st = state(app);
        let s = st.settings.read();
        if !s.island.enabled || !s.island.replace_toasts {
            return false;
        }
    }
    if !crate::lifecycle::is_ready(WINDOW) || app.get_webview_window(WINDOW).is_none() {
        return false;
    }
    {
        let mut st = ISLAND.lock();
        if st.native_pill_active || st.waking || st.hidden_for_fullscreen || st.hidden_for_capture {
            return false;
        }
        st.handoff_gen = st.handoff_gen.wrapping_add(1);
    }
    set_idle_memory(app, false);
    app.emit_to(
        WINDOW,
        events::ISLAND_NOTICE,
        NoticePayload { kind, message: message.to_string() },
    )
    .is_ok()
}

/// 显示器分辨率 / 缩放变化后重新贴到主屏顶部中央。
pub fn reposition(app: &AppHandle) {
    if !state(app).settings.read().island.enabled {
        return;
    }
    if ISLAND.lock().native_pill_active {
        refresh_native_island_pill(app);
        return;
    }
    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(win) = ui.get_webview_window(WINDOW) {
            place_on_primary(&win);
            apply_region(&win);
        }
    });
}

fn create_window(app: &AppHandle) {
    if !state(app).settings.read().island.enabled || app.get_webview_window(WINDOW).is_some() {
        return;
    }
    match crate::webview_env::build_with_retry(|| {
        let builder = wm::builder(app, WINDOW)
            .title("ClipFlow Island")
            .transparent(true)
            .shadow(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .focused(false);
        platform::build_floating(builder, FloatingKind::Panel)
    }) {
        Ok(win) => {
            platform::set_rounded(&win, false);
            platform::set_no_activate(&win);
            place_on_primary(&win);
            apply_region(&win);
            tracing::info!("灵动岛窗口已就绪");
        }
        Err(err) => tracing::error!("创建灵动岛窗口失败：{err}"),
    }
}

fn ensure_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(WINDOW) {
        place_on_primary(&win);
        apply_region(&win);
        let ready = crate::lifecycle::is_ready(WINDOW);
        let (should_show, replays) = {
            let mut st = ISLAND.lock();
            let show = !st.hidden_for_fullscreen && !st.hidden_for_capture && ready;
            let replays = if ready { std::mem::take(&mut st.pending_replays) } else { Vec::new() };
            (show, replays)
        };
        if should_show {
            let _ = platform::show_without_activate(&win);
            crate::focus::widget::sync_current(app);
        }
        for (ev_name, payload) in replays {
            let _ = app.emit_to(WINDOW, ev_name, payload);
        }
        return;
    }
    // 等前端首帧报到后再显示，避免启动时闪一下黑块
    crate::lifecycle::when_ready(app, WINDOW, create_window, |app, win| {
        place_on_primary(&win);
        apply_region(&win);
        let enabled = state(app).settings.read().island.enabled;
        let (should_show, replays) = {
            let mut st = ISLAND.lock();
            let active = enabled && !st.native_pill_active;
            let show = active && !st.hidden_for_fullscreen && !st.hidden_for_capture;
            let replays = if active { std::mem::take(&mut st.pending_replays) } else { Vec::new() };
            (show, replays)
        };
        if should_show {
            let _ = platform::show_without_activate(&win);
            crate::focus::widget::sync_current(app);
        }
        for (ev_name, payload) in replays {
            let _ = app.emit_to(WINDOW, ev_name, payload);
        }
    });
}

fn place_on_primary(win: &WebviewWindow) {
    let Some(monitor) = primary_monitor() else {
        return;
    };
    let s = monitor.scale_factor.max(0.5);
    let b = monitor.bounds;
    let toolbar = platform::SUPPORTS_ISLAND_TOOLBAR && state(win.app_handle()).settings.read().island.toolbar_enabled;
    let area = if toolbar { monitor.work_area } else { b };
    let pw = if toolbar { area.width } else { (LOGICAL_W * s).round().max(1.0) as u32 };
    let ph = (LOGICAL_H * s).round().max(1.0) as u32;
    // 贴住整块屏幕（不是工作区）的最顶边：岛体从屏幕边缘「长」出来
    let px = area.x + ((area.width as i32 - pw as i32) / 2);
    let py = area.y;
    let _ = platform::place_window(win, px, py, pw, ph);
    let mut st = ISLAND.lock();
    let width_changed = (f64::from(st.size.0) / st.scale).round() != (f64::from(pw) / s).round();
    if width_changed || !toolbar {
        st.toolbar.clear();
    }
    st.monitor_bounds = b;
    st.origin = (px, py);
    st.size = (pw, ph);
    st.scale = s;
    if st.rects.is_empty() || width_changed {
        // 前端第一次上报前的兜底：默认收起胶囊的位置
        st.rects = vec![LogicalRect {
            x: f64::from(pw) / s / 2.0 - 130.0,
            y: 0.0,
            width: 260.0,
            height: 40.0,
        }];
    }
}

fn apply_region(win: &WebviewWindow) {
    let (scale, size, rects) = {
        let st = ISLAND.lock();
        let mut rects = st.rects.clone();
        rects.extend_from_slice(&st.toolbar);
        (st.scale.max(0.5), st.size, rects)
    };
    let (pw, ph) = (size.0 as i32, size.1 as i32);
    if pw <= 0 || ph <= 0 {
        return;
    }
    let phys: Vec<(i32, i32, i32, i32)> = rects
        .iter()
        .filter_map(|r| {
            // 向外取整，分数缩放下也不会切掉边缘那半个像素
            let x = ((r.x * scale).floor() as i32).clamp(0, pw);
            let y = ((r.y * scale).floor() as i32).clamp(0, ph);
            let right = (((r.x + r.width) * scale).ceil() as i32).clamp(0, pw);
            let bottom = (((r.y + r.height) * scale).ceil() as i32).clamp(0, ph);
            (right > x && bottom > y).then_some((x, y, right - x, bottom - y))
        })
        .collect();
    if phys.is_empty() {
        // 不能留空区域：空区域的窗口一点都不显示，前端也就再也收不到悬停
        let w = (260.0 * scale).round() as i32;
        let h = (40.0 * scale).round() as i32;
        platform::set_rects_region(win, &[((pw - w) / 2, 0, w, h)]);
        return;
    }
    platform::set_rects_region(win, &phys);
}

/// 前端上报当前画出来的矩形（窗口逻辑像素）。
pub fn set_region(app: &AppHandle, rects: Vec<LogicalRect>, toolbar: Vec<LogicalRect>, canvas_width: u32) {
    {
        let mut st = ISLAND.lock();
        if (f64::from(st.size.0) / st.scale - f64::from(canvas_width)).abs() > 1.0 {
            return;
        }
        if rects_close(&st.rects, &rects) && rects_close(&st.toolbar, &toolbar) {
            return;
        }
        st.rects = rects;
        st.toolbar = toolbar;
    }
    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(win) = ui.get_webview_window(WINDOW) {
            apply_region(&win);
        }
    });
}

/// 在不隐藏窗口的前提下切入 / 退出 WebView2 低内存目标（带去重，避免重复跨线程派发）。
pub fn set_idle_memory(app: &AppHandle, low: bool) {
    {
        let mut st = ISLAND.lock();
        if st.memory_low == low {
            return;
        }
        st.memory_low = low;
    }
    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(win) = ui.get_webview_window(WINDOW) {
            platform::set_webview_memory_low(&win, low);
        }
    });
}

fn apply_focusable(win: &WebviewWindow, focusable: bool) {
    ISLAND.lock().focusable = focusable;
    if focusable && !platform::window_is_foreground(win) {
        if let Some(prev) = platform::foreground_window() {
            ISLAND.lock().prev_foreground = Some(prev);
        }
    }
    platform::set_window_focusable(win, focusable);
    if focusable {
        let _ = platform::take_focus(win);
    } else if let Some(prev) = ISLAND.lock().prev_foreground.take() {
        if platform::window_is_foreground(win) {
            let _ = platform::focus_window(prev);
        }
    }
}

/// 切换灵动岛是否可接键盘焦点（平时 WS_EX_NOACTIVATE 不抢焦点，进入问答 / 翻译 / 快捷待办输入时临时允许打字）。
pub fn set_focusable(app: &AppHandle, focusable: bool) {
    {
        let mut st = ISLAND.lock();
        st.focusable = focusable;
        if focusable {
            st.handoff_gen = st.handoff_gen.wrapping_add(1);
        }
    }
    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(win) = ui.get_webview_window(WINDOW) {
            apply_focusable(&win, focusable);
        }
    });
}

/// 全局热键呼出 / 收起灵动岛悬浮 AI 问答、速算与翻译胶囊。
pub fn toggle_ask(app: &AppHandle) {
    if !state(app).settings.read().island.enabled {
        return;
    }
    let native_active = {
        let mut st = ISLAND.lock();
        st.handoff_gen = st.handoff_gen.wrapping_add(1);
        st.native_pill_active
    };
    if native_active {
        wake_island_from_native_pill(app, WakeIntent::Ask, None, None);
        return;
    }
    set_idle_memory(app, false);
    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(win) = ui.get_webview_window(WINDOW) {
            if crate::lifecycle::is_ready(WINDOW) {
                let _ = platform::show_without_activate(&win);
                let _ = ui.emit_to(WINDOW, events::ISLAND_ASK_TOGGLE, ());
                return;
            }
        }
        crate::lifecycle::when_ready(&ui, WINDOW, create_window, |app, win| {
            place_on_primary(&win);
            apply_region(&win);
            if state(app).settings.read().island.enabled && !ISLAND.lock().native_pill_active {
                let _ = platform::show_without_activate(&win);
                let _ = app.emit_to(WINDOW, events::ISLAND_ASK_TOGGLE, ());
            }
        });
    });
}

/// 截图抓屏瞬间短暂藏起灵动岛（与边缘便签一致，不挂常驻 WDA_EXCLUDEFROMCAPTURE，规避 Win10 HDR 黑条）。
pub struct CaptureHideGuard {
    app: AppHandle,
}

impl CaptureHideGuard {
    pub fn begin(app: &AppHandle) -> Option<Self> {
        if !state(app).settings.read().island.enabled {
            return None;
        }
        let has_webview = app.get_webview_window(WINDOW).is_some();
        let native_active = {
            let mut st = ISLAND.lock();
            let has_native = st.native_pill_active || platform::is_native_island_pill_visible();
            if (!has_native && !has_webview) || st.hidden_for_fullscreen || st.hidden_for_capture {
                return None;
            }
            st.hidden_for_capture = true;
            has_native
        };
        let (tx, rx) = std::sync::mpsc::channel();
        let ui = app.clone();
        let _ = app.run_on_main_thread(move || {
            let native_was_visible = platform::is_native_island_pill_visible();
            platform::set_native_island_pill_hidden_for_capture(true);
            let webview_was_visible = ui.get_webview_window(WINDOW).is_some_and(|win| {
                let vis = platform::is_window_visible(&win);
                platform::hide_window(&win);
                vis
            });
            let _ = tx.send(native_was_visible || webview_was_visible);
        });
        let hid_any = rx.recv_timeout(Duration::from_millis(80)).unwrap_or(native_active);
        if native_active || hid_any {
            std::thread::sleep(Duration::from_millis(24));
        }
        Some(Self { app: app.clone() })
    }
}

impl Drop for CaptureHideGuard {
    fn drop(&mut self) {
        ISLAND.lock().hidden_for_capture = false;
        let ui = self.app.clone();
        let _ = self.app.run_on_main_thread(move || {
            let enabled = state(&ui).settings.read().island.enabled;
            let (hidden_cap, hidden_fs, native_active) = {
                let st = ISLAND.lock();
                (st.hidden_for_capture, st.hidden_for_fullscreen, st.native_pill_active)
            };
            if hidden_cap {
                return;
            }
            let should_show = enabled && !hidden_fs;
            if !should_show {
                platform::hide_native_island_pill();
                platform::set_native_island_pill_hidden_for_capture(false);
                return;
            }
            if native_active {
                platform::set_native_island_pill_hidden_for_capture(false);
                if !platform::is_native_island_pill_visible() {
                    refresh_native_island_pill(&ui);
                }
            } else {
                platform::set_native_island_pill_hidden_for_capture(false);
                if let Some(win) = ui.get_webview_window(WINDOW) {
                    if crate::lifecycle::is_ready(WINDOW) {
                        let _ = platform::show_without_activate(&win);
                    }
                }
                wake_watcher();
            }
        });
    }
}

fn start_watcher(app: &AppHandle) {
    if WATCHER_STARTED
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    let app = app.clone();
    let _ = std::thread::Builder::new()
        .name("island-watcher".into())
        .spawn(move || watcher_loop(app));
}

fn emit_hover(app: &AppHandle, inside: bool, cx: i32, cy: i32, origin: (i32, i32), scale: f64) {
    let _ = app.emit_to(
        WINDOW,
        events::ISLAND_HOVER,
        IslandHoverPayload {
            inside,
            x: f64::from(cx - origin.0) / scale,
            y: f64::from(cy - origin.1) / scale,
        },
    );
}

fn watcher_loop(app: AppHandle) {
    let mut last_foreground = None;
    let mut last_fs_check = Instant::now() - Duration::from_secs(2);
    let mut outside_since: Option<Instant> = None;
    let mut last_cursor: Option<(i32, i32)> = None;
    let mut idle_ticks: u32 = 0;
    let mut resting_since: Option<Instant> = None;

    loop {
        let seen_wake = *WATCHER_WAKE_LOCK.lock();
        let (enabled, hide_in_fullscreen, toolbar) = {
            let st = state(&app);
            let s = st.settings.read();
            (s.island.enabled, s.island.hide_in_fullscreen, s.island.toolbar_enabled)
        };
        if !enabled {
            outside_since = None;
            resting_since = None;
            let mut seq = WATCHER_WAKE_LOCK.lock();
            if *seq == seen_wake {
                WATCHER_WAKE_CV.wait(&mut seq);
            }
            continue;
        }

        // Windows 原生静息药丸接管期间彻底挂起轮询线程（0Hz）；全屏监听由事件驱动 ForegroundWatchGuard 接管
        if ISLAND.lock().native_pill_active {
            outside_since = None;
            resting_since = None;
            last_cursor = None;
            idle_ticks = 0;
            let mut seq = WATCHER_WAKE_LOCK.lock();
            if *seq == seen_wake {
                WATCHER_WAKE_CV.wait(&mut seq);
            }
            continue;
        }

        // 从原生药丸冷启动 WebView2 的过渡窗口内等待页面报到，避免提前误判离场
        if platform::uses_native_island_pill()
            && !toolbar
            && (app.get_webview_window(WINDOW).is_none() || !crate::lifecycle::is_ready(WINDOW))
        {
            outside_since = None;
            std::thread::sleep(Duration::from_millis(40));
            continue;
        }

        // 每 1200ms 看一次前台是否全屏（看视频 / 打游戏时不打扰）
        if last_fs_check.elapsed() >= Duration::from_millis(1200) {
            last_fs_check = Instant::now();
            let (bounds, was_hidden, hidden_cap) = {
                let st = ISLAND.lock();
                (st.monitor_bounds, st.hidden_for_fullscreen, st.hidden_for_capture)
            };
            if toolbar && !hidden_cap && !was_hidden {
                let current = platform::foreground_window();
                if last_foreground != current {
                    last_foreground = current;
                    let _ = app.emit_to(WINDOW, events::ISLAND_APPS_CHANGED, ());
                }
            }
            let rect_fs = !bounds.is_empty() && platform::is_fullscreen_on_monitor(bounds);
            crate::screen_record::reminders::set_island_fullscreen_hint(&app, rect_fs);
            if !hidden_cap && (hide_in_fullscreen || was_hidden) {
                let should_hide = hide_in_fullscreen && rect_fs;
                if should_hide != was_hidden {
                    let was_inside = {
                        let mut st = ISLAND.lock();
                        st.hidden_for_fullscreen = should_hide;
                        if should_hide {
                            std::mem::replace(&mut st.pointer_inside, false)
                        } else {
                            false
                        }
                    };
                    if should_hide {
                        // 进入全屏游戏/视频：立刻收起展开态、停掉混音/声波/遥测采样并切入低内存
                        if was_inside {
                            let _ = app.emit_to(
                                WINDOW,
                                events::ISLAND_HOVER,
                                IslandHoverPayload { inside: false, x: 0.0, y: 0.0 },
                            );
                        }
                        live::set_levels_wanted(false);
                        live::set_system_wanted(false);
                        mixer::pause_watch();
                        set_idle_memory(&app, true);
                    }
                    let ui = app.clone();
                    let _ = app.run_on_main_thread(move || {
                        if let Some(win) = ui.get_webview_window(WINDOW) {
                            if should_hide {
                                apply_focusable(&win, false);
                                platform::hide_window(&win);
                            } else if crate::lifecycle::is_ready(WINDOW) {
                                let _ = platform::show_without_activate(&win);
                            }
                        }
                    });
                    crate::focus::widget::sync_current(&app);
                }
            }
        }

        let cursor = platform::cursor_position();
        let (origin, scale, prev_inside, hidden, hit, near_box) = {
            let st = ISLAND.lock();
            let sc = st.scale.max(0.5);
            let mut min_x = i32::MAX;
            let mut max_r = i32::MIN;
            let mut max_b = i32::MIN;
            let mut hit = false;
            for r in &st.rects {
                let left = st.origin.0 + (r.x * sc).floor() as i32;
                // 顶边多给 6px 容差：鼠标甩到屏幕最上沿也算碰到岛
                let top = st.origin.1 + (r.y * sc).floor() as i32 - 6;
                let right = st.origin.0 + ((r.x + r.width) * sc).ceil() as i32;
                let bottom = st.origin.1 + ((r.y + r.height) * sc).ceil() as i32;
                min_x = min_x.min(left);
                max_r = max_r.max(right);
                max_b = max_b.max(bottom);
                if let Some((cx, cy)) = cursor {
                    if cx >= left && cx <= right && cy >= top && cy <= bottom {
                        hit = true;
                    }
                }
            }
            let pad_x = (72.0 * sc) as i32;
            let pad_y = (56.0 * sc) as i32;
            let near_box = if min_x <= max_r && max_b > i32::MIN {
                (min_x - pad_x, max_r + pad_x, max_b + pad_y)
            } else {
                (
                    st.origin.0 - pad_x,
                    st.origin.0 + st.size.0 as i32 + pad_x,
                    st.origin.1 + (96.0 * sc) as i32,
                )
            };
            (
                st.origin,
                sc,
                st.pointer_inside,
                st.hidden_for_fullscreen || st.hidden_for_capture,
                hit,
                near_box,
            )
        };

        if hidden {
            outside_since = None;
            resting_since = None;
            let mut seq = WATCHER_WAKE_LOCK.lock();
            if *seq == seen_wake {
                let _ = WATCHER_WAKE_CV.wait_for(&mut seq, Duration::from_millis(400));
            }
            continue;
        }
        let Some((cx, cy)) = cursor else {
            std::thread::sleep(Duration::from_millis(200));
            continue;
        };

        if hit {
            outside_since = None;
            if !prev_inside {
                ISLAND.lock().pointer_inside = true;
                set_idle_memory(&app, false);
                emit_hover(&app, true, cx, cy, origin, scale);
            }
        } else if prev_inside {
            // 离开 110ms 防抖：岛体形变、裁剪区刚刷新的那几毫秒不误判为离开
            let since = *outside_since.get_or_insert_with(Instant::now);
            if since.elapsed() >= Duration::from_millis(110) {
                outside_since = None;
                ISLAND.lock().pointer_inside = false;
                emit_hover(&app, false, cx, cy, origin, scale);
            }
        }

        // 自适应轮询：仅贴近当前实际可见区域（收起态顶部约 100px，而非整块 560px 画布）才进高帧监测；远离且静止退避至 220ms
        let moved = last_cursor != Some((cx, cy));
        last_cursor = Some((cx, cy));
        if moved || hit || prev_inside {
            idle_ticks = 0;
        } else {
            idle_ticks = idle_ticks.saturating_add(1);
        }
        let near = cx >= near_box.0 && cx <= near_box.1 && cy <= near_box.2;
        let sleep_ms = if hit || prev_inside {
            resting_since = None;
            set_idle_memory(&app, false);
            16
        } else if near {
            resting_since = None;
            set_idle_memory(&app, false);
            if idle_ticks < 20 { 20 } else { 64 }
        } else {
            // 光标远离顶部灵动岛区域持续 >= 10 秒，静默切入 WebView2 低内存目标（保持可见，靠近前即刻唤醒）
            let since = *resting_since.get_or_insert_with(Instant::now);
            if since.elapsed() >= Duration::from_secs(10) {
                set_idle_memory(&app, true);
            }
            if idle_ticks < 8 { 96 } else { 220 }
        };
        std::thread::sleep(Duration::from_millis(sleep_ms));
    }
}
