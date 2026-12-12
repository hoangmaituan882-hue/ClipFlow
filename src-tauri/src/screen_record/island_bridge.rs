//! 屏幕时间 × 顶部灵动岛 8 大实时场景状态桥接器。
//!
//! 职责：
//! - 维护 3 秒高频切屏防抖窗（`Alt+Tab` 秒瞄词典/微信不触发灵动岛主题闪烁）；
//! - 区分 8 大场景：`flow` / `create` / `browse` / `distract` / `video_learn` / `call` / `privacy` / `rest`；
//! - 管理主动休息静默窗（点击「休息 15m」后静默 15 分钟并显示咖啡杯倒计时）；
//! - 仅在场景跃迁、分心阶梯跨越（3m / 10m 轻提）或每整分钟时向 `island` 窗口推送 `< 500 B` 的 `screen-record-island` 事件。

use parking_lot::Mutex;
use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::events;
use crate::storage::now_ms;

/// 推送给灵动岛前端的精简实时场景载荷（< 500 B）。
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IslandScreenTimePayload {
    /// 8 大场景：flow | create | browse | distract | video_learn | call | privacy | rest
    pub scene: String,
    pub app_name: String,
    pub exe_key: String,
    pub subwindow_name: String,
    pub domain: Option<String>,
    pub stage: String,
    /// 当前场景已持续毫秒数
    pub continuous_ms: i64,
    /// 分心等级：0 = 无，1 = 0–3m 静默，2 = 3–10m 琥珀计时，3 = >= 阈值触发温和轻提 Banner
    pub drift_level: u8,
    /// 是否刚刚跨过阈值需要弹一次性温和轻提 Banner
    pub trigger_drift_banner: bool,
    /// 上一个深度心流应用名（供「切回 VS Code ↩」按钮展示）
    pub return_app_name: Option<String>,
    /// 今日专注达成进度（0.0..=1.0，供伴随圆泡满边框进度环使用）
    pub focus_progress: f64,
    /// 今日分心预算剩余比例（0.0..=1.0）
    pub distract_budget_left: f64,
    pub today_active_ms: i64,
    pub today_focus_pct: f64,
    /// 主动休息截止时间戳（> now 时处于咖啡杯休息倒计时态）
    pub rest_until_ms: i64,
    pub privacy_shield: bool,
    pub capture_paused: bool,
}

#[derive(Default)]
struct BridgeState {
    pending_scene: String,
    pending_since_ms: i64,
    stable_scene: String,
    stable_since_ms: i64,
    rest_until_ms: i64,
    drift_banner_sent_for_span: bool,
    last_emitted_minute: i64,
    last_payload: Option<IslandScreenTimePayload>,
}

static BRIDGE: Mutex<Option<BridgeState>> = Mutex::new(None);

const DEBOUNCE_MS: i64 = 3_000;

/// 进入主动休息静默态（例如灵动岛点击「休息 15m」）。
pub fn start_rest_break(app: &AppHandle, minutes: u32) -> i64 {
    let mins = minutes.clamp(1, 120) as i64;
    let until = now_ms() + mins * 60_000;
    let payload = {
        let mut guard = BRIDGE.lock();
        let st = guard.get_or_insert_with(BridgeState::default);
        st.rest_until_ms = until;
        st.drift_banner_sent_for_span = false;
        let mut p = st.last_payload.clone().unwrap_or_default();
        p.scene = "rest".into();
        p.drift_level = 0;
        p.trigger_drift_banner = false;
        p.rest_until_ms = until;
        st.last_payload = Some(p.clone());
        p
    };
    let _ = app.emit_to(crate::island::WINDOW, events::SCREEN_RECORD_ISLAND, &payload);
    until
}

/// 提前结束休息静默态。
pub fn end_rest_break(app: &AppHandle) {
    let payload = {
        let mut guard = BRIDGE.lock();
        let st = guard.get_or_insert_with(BridgeState::default);
        st.rest_until_ms = 0;
        st.last_payload.clone().map(|mut p| {
            p.rest_until_ms = 0;
            p
        })
    };
    if let Some(p) = payload {
        let _ = app.emit_to(crate::island::WINDOW, events::SCREEN_RECORD_ISLAND, &p);
    }
}

pub fn latest_payload() -> Option<IslandScreenTimePayload> {
    BRIDGE.lock().as_ref().and_then(|b| b.last_payload.clone())
}

pub struct SceneObservation<'a> {
    pub raw_scene: &'a str,
    pub app_name: &'a str,
    pub exe_key: &'a str,
    pub subwindow_name: &'a str,
    pub domain: Option<&'a str>,
    pub stage: &'a str,
    pub return_app_name: Option<&'a str>,
    pub today_active_ms: i64,
    pub today_focus_ms: i64,
    pub today_distract_ms: i64,
    pub today_focus_pct: f64,
    pub focus_goal_ms: i64,
    pub distract_budget_ms: i64,
    pub drift_nudge_ms: i64,
    pub privacy_shield: bool,
    pub capture_paused: bool,
    pub island_sync_enabled: bool,
}

/// 喂入采集线程的最新观察，自动防抖并在状态跃迁/整分钟时定向推送至 `island` 窗口。
pub fn observe_and_maybe_emit(app: &AppHandle, obs: &SceneObservation<'_>) {
    if !obs.island_sync_enabled {
        return;
    }
    let now = now_ms();
    let emit_payload: Option<IslandScreenTimePayload> = {
        let mut guard = BRIDGE.lock();
        let st = guard.get_or_insert_with(BridgeState::default);

        // 主动休息期间锁定为 rest 场景，绝不弹出分心打扰
        let effective_raw = if st.rest_until_ms > now {
            "rest"
        } else if obs.privacy_shield {
            "privacy"
        } else {
            obs.raw_scene
        };

        // 3 秒防抖窗口：过滤 Alt+Tab 瞬间切屏
        if st.pending_scene != effective_raw {
            st.pending_scene = effective_raw.to_string();
            st.pending_since_ms = now;
        }
        let scene_changed = if st.stable_scene.is_empty()
            || (st.stable_scene != effective_raw && now - st.pending_since_ms >= DEBOUNCE_MS)
        {
            st.stable_scene = effective_raw.to_string();
            st.stable_since_ms = st.pending_since_ms.max(now - DEBOUNCE_MS);
            st.drift_banner_sent_for_span = false;
            true
        } else {
            false
        };

        let continuous_ms = (now - st.stable_since_ms).max(0);
        let drift_level = if st.stable_scene == "distract" && st.rest_until_ms <= now {
            if continuous_ms >= obs.drift_nudge_ms {
                3
            } else if continuous_ms >= 180_000 {
                2
            } else {
                1
            }
        } else {
            0
        };

        let trigger_banner = drift_level == 3 && !st.drift_banner_sent_for_span;
        if trigger_banner {
            st.drift_banner_sent_for_span = true;
        }

        let cur_minute = continuous_ms / 60_000;
        let should_emit = scene_changed || trigger_banner || cur_minute != st.last_emitted_minute;
        if should_emit {
            st.last_emitted_minute = cur_minute;
            let focus_progress =
                (obs.today_focus_ms as f64 / obs.focus_goal_ms.max(1) as f64).clamp(0.0, 1.0);
            let distract_budget_left = (1.0
                - (obs.today_distract_ms as f64 / obs.distract_budget_ms.max(1) as f64))
                .clamp(0.0, 1.0);
            let p = IslandScreenTimePayload {
                scene: st.stable_scene.clone(),
                app_name: obs.app_name.to_string(),
                exe_key: obs.exe_key.to_string(),
                subwindow_name: obs.subwindow_name.to_string(),
                domain: obs.domain.map(str::to_string),
                stage: obs.stage.to_string(),
                continuous_ms,
                drift_level,
                trigger_drift_banner: trigger_banner,
                return_app_name: obs.return_app_name.map(str::to_string),
                focus_progress,
                distract_budget_left,
                today_active_ms: obs.today_active_ms,
                today_focus_pct: obs.today_focus_pct,
                rest_until_ms: if st.rest_until_ms > now {
                    st.rest_until_ms
                } else {
                    0
                },
                privacy_shield: obs.privacy_shield,
                capture_paused: obs.capture_paused,
            };
            st.last_payload = Some(p.clone());
            Some(p)
        } else {
            None
        }
    };

    if let Some(payload) = emit_payload {
        let _ = app.emit_to(crate::island::WINDOW, events::SCREEN_RECORD_ISLAND, &payload);
    }
}
