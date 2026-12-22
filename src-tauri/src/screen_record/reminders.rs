//! 屏幕时间 × 灵动岛健康提醒与免打扰运行时桥接壳层。
//!
//! 纯状态机、文案与静默窗口规则均沉淀在独立 workspace crate `clipflow_core::reminder`
//! （零 Tauri / 零 Win32 依赖，可 `cargo test -p clipflow-core` 秒级单测）；
//! 本模块仅负责 SQLite `kv` 持久化、Win32/灵动岛双路全屏免打扰合成以及 Tauri 事件推送。

use std::sync::atomic::{AtomicU64, Ordering};

use chrono::{Local, NaiveDate, Timelike};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

pub use clipflow_core::reminder::{
    format_reminder_copy, in_quiet_hours, AppLimitRule, Decision, DndFlags,
    ReminderConfig, ReminderHistoryEntry, ReminderKind, ReminderState, SnoozeKind, TickInput,
    DEFAULT_SNOOZE_MINUTES,
};

use crate::error::AppResult;
use crate::events;
use crate::platform;
use crate::settings::ScreenTimeNotificationSettings;
use crate::state::state;
use crate::storage::{now_ms, screen_record as repo};

const KV_REMINDER_STATE: &str = "sr.reminder_state.v1";

static REMINDER_EVENT_SEQ: AtomicU64 = AtomicU64::new(1);

/// 推给灵动岛前端的健康提醒横幅载荷。
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IslandHealthReminderPayload {
    pub id: u64,
    /// `sedentary` | `eye` | `late_night` | `app_limit` | `weekly`
    pub kind: String,
    pub title: String,
    pub body: String,
    pub button: String,
    pub can_snooze: bool,
    pub snooze_minutes: u32,
    pub deferred: bool,
    pub preview: bool,
    pub exe_key: Option<String>,
    pub minutes: Option<u32>,
}

/// 推给灵动岛前端的全局免打扰状态。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IslandDndStatus {
    pub active: bool,
    pub fullscreen: bool,
    pub presentation: bool,
    pub focus_assist: bool,
    pub quiet_hours: bool,
    pub pending_count: usize,
}

fn to_core_config(cfg: &ScreenTimeNotificationSettings) -> ReminderConfig {
    ReminderConfig {
        sedentary_enabled: cfg.sedentary_enabled,
        sedentary_minutes: cfg.sedentary_minutes,
        sedentary_break_minutes: cfg.sedentary_break_minutes,
        eye_enabled: cfg.eye_enabled,
        eye_interval_minutes: cfg.eye_interval_minutes,
        late_night_enabled: cfg.late_night_enabled,
        late_night_after: cfg.late_night_after.clone(),
        app_limits: cfg
            .app_limits
            .iter()
            .map(|l| AppLimitRule {
                exe_key: l.exe_key.clone(),
                display_name: l.display_name.clone(),
                minutes_per_day: l.minutes_per_day,
                enabled: l.enabled,
            })
            .collect(),
        dnd_when_fullscreen: cfg.dnd_when_fullscreen,
        dnd_follow_focus_assist: cfg.dnd_follow_focus_assist,
        dnd_max_defer_minutes: cfg.dnd_max_defer_minutes,
        dnd_quiet_hours: cfg.dnd_quiet_hours,
        dnd_quiet_start: cfg.dnd_quiet_start.clone(),
        dnd_quiet_end: cfg.dnd_quiet_end.clone(),
    }
}

#[derive(Default)]
struct ReminderService {
    loaded: bool,
    state: ReminderState,
    last_dnd: IslandDndStatus,
    island_rect_fullscreen: bool,
}

static SERVICE: Mutex<Option<ReminderService>> = Mutex::new(None);

fn ensure_loaded(app: &AppHandle, svc: &mut ReminderService) {
    if svc.loaded {
        return;
    }
    svc.loaded = true;
    if let Ok(Some(raw)) = state(app).db.kv_get(KV_REMINDER_STATE) {
        if let Ok(parsed) = serde_json::from_str::<ReminderState>(&raw) {
            svc.state = parsed;
        }
    }
}

fn persist_state(app: &AppHandle, st: &ReminderState) {
    if let Ok(json) = serde_json::to_string(st) {
        let _ = state(app).db.kv_set(KV_REMINDER_STATE, &json);
    }
}

fn effective_dnd_flags(island_rect_fullscreen: bool) -> DndFlags {
    let sys = platform::query_system_dnd();
    DndFlags {
        fullscreen: sys.fullscreen || island_rect_fullscreen,
        presentation: sys.presentation,
        focus_assist: sys.focus_assist,
    }
}

fn compute_dnd_status_inner(svc: &ReminderService, cfg: &ReminderConfig) -> IslandDndStatus {
    let sys = effective_dnd_flags(svc.island_rect_fullscreen);
    let now_min = Local::now().num_seconds_from_midnight() / 60;
    let quiet = in_quiet_hours(now_min, cfg);
    let active = (cfg.dnd_when_fullscreen && (sys.fullscreen || sys.presentation))
        || (cfg.dnd_follow_focus_assist && sys.focus_assist)
        || quiet;
    IslandDndStatus {
        active,
        fullscreen: sys.fullscreen,
        presentation: sys.presentation,
        focus_assist: sys.focus_assist,
        quiet_hours: quiet,
        pending_count: svc.state.pending.len(),
    }
}

/// 由 `island::watcher_loop` 同步灵动岛所在屏幕的无边框全屏检测结果，与 `SHQueryUserNotificationState` 双路互补。
pub fn set_island_fullscreen_hint(app: &AppHandle, fullscreen: bool) {
    let changed_status = {
        let mut guard = SERVICE.lock();
        let svc = guard.get_or_insert_with(ReminderService::default);
        svc.island_rect_fullscreen = fullscreen;
        let cfg = state(app).with_settings(|s| to_core_config(&s.screen_record.notifications));
        let next = compute_dnd_status_inner(svc, &cfg);
        if next != svc.last_dnd {
            svc.last_dnd = next;
            Some(next)
        } else {
            None
        }
    };
    if let Some(status) = changed_status {
        let _ = app.emit(events::ISLAND_DND_CHANGED, &status);
    }
}

/// 设置变更后立即重算并广播免打扰状态（让灵动岛与工作台状态灯零延迟同步）。
pub fn refresh_dnd_status(app: &AppHandle) {
    let changed_status = {
        let mut guard = SERVICE.lock();
        let svc = guard.get_or_insert_with(ReminderService::default);
        ensure_loaded(app, svc);
        let cfg = state(app).with_settings(|s| to_core_config(&s.screen_record.notifications));
        let next = compute_dnd_status_inner(svc, &cfg);
        if next != svc.last_dnd {
            svc.last_dnd = next;
            Some(next)
        } else {
            None
        }
    };
    if let Some(status) = changed_status {
        let _ = app.emit(events::ISLAND_DND_CHANGED, &status);
    }
}

/// 灵动岛进入主动休息（如「歇 15m」）时同步延后久坐与护眼提醒，避免休息期间仍弹出同类打扰。
pub fn pause_for_rest(app: &AppHandle, minutes: u32) {
    let now_secs = now_ms() / 1000;
    let changed_status = {
        let mut guard = SERVICE.lock();
        let svc = guard.get_or_insert_with(ReminderService::default);
        ensure_loaded(app, svc);
        svc.state.pause_for_rest(minutes, now_secs);
        persist_state(app, &svc.state);
        let cfg = state(app).with_settings(|s| to_core_config(&s.screen_record.notifications));
        let next = compute_dnd_status_inner(svc, &cfg);
        if next != svc.last_dnd {
            svc.last_dnd = next;
            Some(next)
        } else {
            None
        }
    };
    if let Some(status) = changed_status {
        let _ = app.emit(events::ISLAND_DND_CHANGED, &status);
    }
}

/// 查询当前免打扰状态（供 `island_bridge` 抑制分心弹窗、以及灵动岛初始化同步使用）。
pub fn current_dnd_status(app: &AppHandle) -> IslandDndStatus {
    let cfg = state(app).with_settings(|s| to_core_config(&s.screen_record.notifications));
    let mut guard = SERVICE.lock();
    let svc = guard.get_or_insert_with(ReminderService::default);
    ensure_loaded(app, svc);
    compute_dnd_status_inner(svc, &cfg)
}

fn to_island_payload(
    kind: &ReminderKind,
    day: NaiveDate,
    deferred: bool,
    preview: bool,
) -> IslandHealthReminderPayload {
    let (title, body, button) = format_reminder_copy(kind, day);
    let can_snooze = SnoozeKind::of(kind).is_some();
    let (exe_key, minutes) = match kind {
        ReminderKind::Sedentary { minutes } => (None, Some(*minutes)),
        ReminderKind::AppLimit {
            exe_key,
            used_minutes,
            ..
        } => (Some(exe_key.clone()), Some(*used_minutes)),
        _ => (None, None),
    };
    IslandHealthReminderPayload {
        id: REMINDER_EVENT_SEQ.fetch_add(1, Ordering::Relaxed),
        kind: kind.kind_key().to_string(),
        title,
        body,
        button: button.to_string(),
        can_snooze,
        snooze_minutes: DEFAULT_SNOOZE_MINUTES,
        deferred,
        preview,
        exe_key,
        minutes,
    }
}

/// 由 `screen_record::tracker_loop` 定时调用（每 20 秒或状态变化时调用一次）。
pub fn tick(app: &AppHandle, active: bool, away_since_ms: Option<i64>) {
    let (island_enabled, sr_enabled, cfg) = state(app).with_settings(|s| {
        (
            s.island.enabled,
            s.screen_record.enabled,
            to_core_config(&s.screen_record.notifications),
        )
    });
    if !sr_enabled {
        return;
    }

    let now_secs = now_ms() / 1000;
    let day = Local::now().date_naive();

    // 仅在配置了启用的应用额度时才查当日各应用时长，平时零 DB 开销
    let has_limits = cfg.app_limits.iter().any(|l| l.enabled && l.minutes_per_day > 0);
    let app_usage_today_secs: Vec<(String, String, i64)> = if has_limits {
        let day_key = repo::today_day_key();
        state(app)
            .db
            .with_read(|c| {
                let (lo, hi) = repo::local_day_bounds(&day_key)?;
                let mut stmt = c.prepare_cached(
                    "SELECT a.exe_key, a.display_name,
                            SUM(MIN(s.end_ms, ?2) - MAX(s.start_ms, ?1)) AS dur_ms
                     FROM sr_sessions s
                     JOIN sr_apps a ON a.id = s.app_id
                     WHERE s.start_ms < ?2 AND s.end_ms > ?1 AND s.stage != 'away'
                     GROUP BY a.id",
                )?;
                let rows = stmt.query_map(rusqlite::params![lo, hi], |r| {
                    let exe: String = r.get(0)?;
                    let name: String = r.get(1)?;
                    let dur_ms: i64 = r.get(2)?;
                    Ok((exe, name, (dur_ms / 1000).max(0)))
                })?;
                let mut out = Vec::new();
                for row in rows {
                    out.push(row?);
                }
                Ok(out)
            })
            .unwrap_or_default()
    } else {
        Vec::new()
    };

    let (to_emit, dnd_changed) = {
        let mut guard = SERVICE.lock();
        let svc = guard.get_or_insert_with(ReminderService::default);
        ensure_loaded(app, svc);
        let dnd_flags = effective_dnd_flags(svc.island_rect_fullscreen);
        let input = TickInput {
            now_secs,
            active,
            away_since_secs: away_since_ms.map(|m| m / 1000),
            dnd: dnd_flags,
            app_usage_today_secs: &app_usage_today_secs,
        };
        let prev_json = serde_json::to_string(&svc.state).ok();
        let decisions = svc.state.tick(&input, &cfg);
        let next_json = serde_json::to_string(&svc.state).ok();
        if prev_json != next_json {
            persist_state(app, &svc.state);
        }

        let next_dnd = compute_dnd_status_inner(svc, &cfg);
        let dnd_changed = if next_dnd != svc.last_dnd {
            svc.last_dnd = next_dnd;
            Some(next_dnd)
        } else {
            None
        };

        let payloads: Vec<IslandHealthReminderPayload> = decisions
            .into_iter()
            .filter_map(|d| match d {
                Decision::Show { kind, deferred } => {
                    Some(to_island_payload(&kind, day, deferred, false))
                }
                Decision::Defer(_) => None,
            })
            .collect();
        (payloads, dnd_changed)
    };

    if let Some(status) = dnd_changed {
        let _ = app.emit(events::ISLAND_DND_CHANGED, &status);
    }
    if !to_emit.is_empty() {
        let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("reminder"));
    }
    if island_enabled {
        for payload in to_emit {
            let _ = app.emit_to(crate::island::WINDOW, events::ISLAND_HEALTH_REMINDER, &payload);
        }
    }
}

/// 灵动岛横幅点击「稍后提醒」：延迟 N 分钟再提醒一次。
pub fn snooze(app: &AppHandle, kind_raw: &str, minutes: Option<u32>) -> AppResult<bool> {
    let Some(kind) = SnoozeKind::parse(kind_raw) else {
        return Ok(false);
    };
    let mins = minutes.unwrap_or(DEFAULT_SNOOZE_MINUTES);
    let now_secs = now_ms() / 1000;
    let mut guard = SERVICE.lock();
    let svc = guard.get_or_insert_with(ReminderService::default);
    ensure_loaded(app, svc);
    svc.state.snooze(kind, mins, now_secs);
    persist_state(app, &svc.state);
    Ok(true)
}

/// 读取最近提醒记录（最新在前）。
pub fn list_history(app: &AppHandle) -> AppResult<Vec<ReminderHistoryEntry>> {
    let mut guard = SERVICE.lock();
    let svc = guard.get_or_insert_with(ReminderService::default);
    ensure_loaded(app, svc);
    let mut list = svc.state.history.clone();
    list.reverse();
    Ok(list)
}

pub fn clear_history(app: &AppHandle) -> AppResult<()> {
    let mut guard = SERVICE.lock();
    let svc = guard.get_or_insert_with(ReminderService::default);
    ensure_loaded(app, svc);
    svc.state.history.clear();
    persist_state(app, &svc.state);
    Ok(())
}

/// 在工作台点击「试弹一次」：立即向真实顶部灵动岛发一条预览横幅，不写入历史记录。
pub fn trigger_preview(app: &AppHandle, key: &str) -> AppResult<IslandHealthReminderPayload> {
    let cfg = state(app).with_settings(|s| s.screen_record.notifications.clone());
    let day = Local::now().date_naive();
    let payload = match key.trim().to_ascii_lowercase().as_str() {
        "eye" | "eyecare" | "eye_care" => to_island_payload(&ReminderKind::EyeCare, day, false, true),
        "late" | "late_night" => to_island_payload(
            &ReminderKind::LateNight {
                after: cfg.late_night_after.clone(),
            },
            day,
            false,
            true,
        ),
        "limits" | "app_limit" => {
            let first = cfg.app_limits.first();
            let limit = first.map_or(60, |l| l.minutes_per_day.max(1));
            let kind = ReminderKind::AppLimit {
                exe_key: first.map_or_else(|| "chrome.exe".into(), |l| l.exe_key.clone()),
                display_name: first.map_or_else(|| "Google Chrome".into(), |l| l.display_name.clone()),
                limit_minutes: limit,
                used_minutes: (limit * 4 / 5).max(1),
                percent: 80,
            };
            to_island_payload(&kind, day, false, true)
        }
        "weekly" => IslandHealthReminderPayload {
            id: REMINDER_EVENT_SEQ.fetch_add(1, Ordering::Relaxed),
            kind: "weekly".into(),
            title: "上周周报已准备好".into(),
            body: "周一好，打开屏幕时间即可回顾上周的时间与键鼠印记".into(),
            button: "查看周报".into(),
            can_snooze: false,
            snooze_minutes: 0,
            deferred: false,
            preview: true,
            exe_key: None,
            minutes: None,
        },
        "fullscreen" | "defer" => to_island_payload(
            &ReminderKind::Sedentary {
                minutes: cfg.sedentary_minutes,
            },
            day,
            true,
            true,
        ),
        _ => to_island_payload(
            &ReminderKind::Sedentary {
                minutes: cfg.sedentary_minutes,
            },
            day,
            false,
            true,
        ),
    };
    let _ = app.emit_to(crate::island::WINDOW, events::ISLAND_HEALTH_REMINDER, &payload);
    Ok(payload)
}
