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
    /// 当前是否处于无痕/密码窗隐私保护态
    pub privacy_shield: bool,
    /// 界面防窥模糊开关状态（独立于 privacy_shield）
    pub privacy_blur: bool,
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
    last_emitted_app: String,
    last_payload: Option<IslandScreenTimePayload>,
}

static BRIDGE: Mutex<Option<BridgeState>> = Mutex::new(None);

const DEBOUNCE_MS: i64 = 3_000;

/// 进入主动休息静默态（例如灵动岛点击「休息 15m」）。
pub fn start_rest_break(app: &AppHandle, minutes: u32) -> i64 {
    let now = now_ms();
    let mins = minutes.clamp(1, 120) as i64;
    let until = now + mins * 60_000;
    let payload = {
        let mut guard = BRIDGE.lock();
        let st = guard.get_or_insert_with(BridgeState::default);
        st.rest_until_ms = until;
        st.pending_scene = "rest".into();
        st.pending_since_ms = now;
        st.stable_scene = "rest".into();
        st.stable_since_ms = now;
        st.drift_banner_sent_for_span = false;
        st.last_emitted_minute = 0;
        let mut p = st.last_payload.clone().unwrap_or_default();
        p.scene = "rest".into();
        p.drift_level = 0;
        p.trigger_drift_banner = false;
        p.rest_until_ms = until;
        st.last_payload = Some(p.clone());
        p
    };
    let _ = app.emit_to(crate::island::WINDOW, events::SCREEN_RECORD_ISLAND, &payload);
    crate::screen_record::reminders::pause_for_rest(app, minutes);
    until
}

/// 提前结束休息静默态。
pub fn end_rest_break(app: &AppHandle) {
    let payload = {
        let mut guard = BRIDGE.lock();
        let st = guard.get_or_insert_with(BridgeState::default);
        st.rest_until_ms = 0;
        if st.stable_scene == "rest" {
            st.stable_scene.clear();
            st.pending_scene.clear();
        }
        st.last_payload.clone().map(|mut p| {
            p.rest_until_ms = 0;
            if p.scene == "rest" {
                p.scene = "browse".into();
            }
            st.last_payload = Some(p.clone());
            p
        })
    };
    if let Some(p) = payload {
        let _ = app.emit_to(crate::island::WINDOW, events::SCREEN_RECORD_ISLAND, &p);
    }
}

/// 立即向灵动岛同步运行时开关（防窥模糊 / 抓帧暂停），无需等待下一次分钟跳变。
/// 关闭灵动岛同步时清空已缓存的明文场景，不再向灵动岛推送旧载荷。
pub fn sync_runtime_flags(
    app: &AppHandle,
    privacy_blur: bool,
    capture_paused: bool,
    island_sync_enabled: bool,
) {
    let payload = {
        let mut guard = BRIDGE.lock();
        let st = guard.get_or_insert_with(BridgeState::default);
        if !island_sync_enabled {
            let had_payload = st.last_payload.take().is_some();
            st.stable_scene.clear();
            st.pending_scene.clear();
            st.last_emitted_app.clear();
            if !had_payload {
                return;
            }
            IslandScreenTimePayload {
                scene: "away".into(),
                privacy_blur,
                capture_paused,
                ..Default::default()
            }
        } else {
            let mut p = st.last_payload.clone().unwrap_or_else(|| IslandScreenTimePayload {
                scene: if st.stable_scene.is_empty() {
                    "browse".into()
                } else {
                    st.stable_scene.clone()
                },
                ..Default::default()
            });
            p.privacy_blur = privacy_blur;
            p.capture_paused = capture_paused;
            p.trigger_drift_banner = false;
            st.last_payload = Some(p.clone());
            p
        }
    };
    let _ = app.emit_to(crate::island::WINDOW, events::SCREEN_RECORD_ISLAND, &payload);
}

/// 在用户离开、关闭统计或切到 `ignore` 应用时清理灵动岛旧应用/旧场景状态，避免滞留明文或旧分心态。
pub fn clear_scene(
    app: &AppHandle,
    scene: &str,
    privacy_blur: bool,
    capture_paused: bool,
    island_sync_enabled: bool,
) {
    if !island_sync_enabled {
        let mut guard = BRIDGE.lock();
        if let Some(st) = guard.as_mut() {
            st.last_payload = None;
            st.stable_scene.clear();
            st.pending_scene.clear();
            st.last_emitted_app.clear();
        }
        return;
    }
    let now = now_ms();
    let emit_payload = {
        let mut guard = BRIDGE.lock();
        let st = guard.get_or_insert_with(BridgeState::default);
        let already_clean = st.stable_scene == scene
            && st
                .last_payload
                .as_ref()
                .is_some_and(|p| p.app_name.is_empty() && p.subwindow_name.is_empty());
        if already_clean {
            None
        } else {
            st.pending_scene = scene.to_string();
            st.pending_since_ms = now;
            st.stable_scene = scene.to_string();
            st.stable_since_ms = now;
            st.drift_banner_sent_for_span = false;
            st.last_emitted_minute = 0;
            st.last_emitted_app.clear();
            let prev = st.last_payload.clone().unwrap_or_default();
            let p = IslandScreenTimePayload {
                scene: scene.to_string(),
                app_name: String::new(),
                exe_key: String::new(),
                subwindow_name: String::new(),
                domain: None,
                stage: scene.to_string(),
                continuous_ms: 0,
                drift_level: 0,
                trigger_drift_banner: false,
                return_app_name: prev.return_app_name,
                focus_progress: prev.focus_progress,
                distract_budget_left: prev.distract_budget_left,
                today_active_ms: prev.today_active_ms,
                today_focus_pct: prev.today_focus_pct,
                rest_until_ms: if st.rest_until_ms > now {
                    st.rest_until_ms
                } else {
                    0
                },
                privacy_shield: scene == "privacy",
                privacy_blur,
                capture_paused,
            };
            st.last_payload = Some(p.clone());
            Some(p)
        }
    };
    if let Some(p) = emit_payload {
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
    pub privacy_blur: bool,
    pub capture_paused: bool,
    pub island_sync_enabled: bool,
}

/// 计算分心等级：`drift_nudge_ms <= 0` 表示用户关闭分心提醒（绝不升至 3 级或触发弹窗横幅）。
pub(crate) fn compute_drift_level(
    stable_scene: &str,
    in_rest: bool,
    continuous_ms: i64,
    drift_nudge_ms: i64,
) -> u8 {
    if stable_scene != "distract" || in_rest {
        return 0;
    }
    if drift_nudge_ms > 0 && continuous_ms >= drift_nudge_ms {
        3
    } else if drift_nudge_ms > 0 && continuous_ms >= 180_000 {
        2
    } else {
        1
    }
}

/// 喂入采集线程的最新观察，自动防抖并在状态跃迁/整分钟/同场景切换应用时定向推送至 `island` 窗口。
pub fn observe_and_maybe_emit(app: &AppHandle, obs: &SceneObservation<'_>) {
    if !obs.island_sync_enabled {
        let mut guard = BRIDGE.lock();
        if let Some(st) = guard.as_mut() {
            st.last_payload = None;
            st.stable_scene.clear();
            st.pending_scene.clear();
            st.last_emitted_app.clear();
        }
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

        // 3 秒防抖窗口：过滤 Alt+Tab 瞬间切屏（隐私窗立即可见，不延后暴露上一窗口）
        if st.pending_scene != effective_raw {
            st.pending_scene = effective_raw.to_string();
            st.pending_since_ms = now;
        }
        let immediate_privacy = effective_raw == "privacy" && st.stable_scene != "privacy";
        let scene_changed = if st.stable_scene.is_empty()
            || immediate_privacy
            || (st.stable_scene != effective_raw && now - st.pending_since_ms >= DEBOUNCE_MS)
        {
            st.stable_scene = effective_raw.to_string();
            st.stable_since_ms = if immediate_privacy {
                now
            } else {
                st.pending_since_ms.max(now - DEBOUNCE_MS)
            };
            st.drift_banner_sent_for_span = false;
            true
        } else {
            false
        };

        let continuous_ms = (now - st.stable_since_ms).max(0);
        let drift_level = compute_drift_level(
            &st.stable_scene,
            st.rest_until_ms > now,
            continuous_ms,
            obs.drift_nudge_ms,
        );

        let dnd_blocked = crate::screen_record::reminders::current_dnd_status(app).active;
        let trigger_banner = drift_level == 3 && !st.drift_banner_sent_for_span && !dnd_blocked;
        if trigger_banner {
            st.drift_banner_sent_for_span = true;
        }

        let cur_minute = continuous_ms / 60_000;
        let same_scene_app_changed =
            st.stable_scene == effective_raw && st.last_emitted_app != obs.app_name;
        let should_emit = scene_changed
            || trigger_banner
            || same_scene_app_changed
            || cur_minute != st.last_emitted_minute;
        if should_emit {
            st.last_emitted_minute = cur_minute;
            st.last_emitted_app = obs.app_name.to_string();
            let focus_progress =
                (obs.today_focus_ms as f64 / obs.focus_goal_ms.max(1) as f64).clamp(0.0, 1.0);
            let distract_budget_left = (1.0
                - (obs.today_distract_ms as f64 / obs.distract_budget_ms.max(1) as f64))
                .clamp(0.0, 1.0);
            let mask_metadata = st.stable_scene == "privacy";
            let p = IslandScreenTimePayload {
                scene: st.stable_scene.clone(),
                app_name: if mask_metadata {
                    String::new()
                } else {
                    obs.app_name.to_string()
                },
                exe_key: if mask_metadata {
                    String::new()
                } else {
                    obs.exe_key.to_string()
                },
                subwindow_name: if mask_metadata {
                    String::new()
                } else {
                    obs.subwindow_name.to_string()
                },
                domain: if mask_metadata {
                    None
                } else {
                    obs.domain.map(str::to_string)
                },
                stage: if mask_metadata {
                    "privacy".into()
                } else {
                    obs.stage.to_string()
                },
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
                privacy_blur: obs.privacy_blur,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drift_nudge_disabled_never_triggers_level_three() {
        assert_eq!(compute_drift_level("distract", false, 3_600_000, 0), 1);
        assert_eq!(compute_drift_level("distract", false, 3_600_000, -1), 1);
        assert_eq!(compute_drift_level("distract", false, 600_000, 600_000), 3);
        assert_eq!(compute_drift_level("distract", true, 600_000, 600_000), 0);
        assert_eq!(compute_drift_level("flow", false, 600_000, 600_000), 0);
    }
}
