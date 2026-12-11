//! 灵动岛「按应用分轨混音器」（WASAPI `IAudioSessionManager2`）。
//!
//! 架构原则：
//! - **平时 0 唤醒 / 0 开销**：仅在用户点开命令中心「应用混音」子页时枚举会话并按需唤醒 12.5Hz 电平采样线程；
//!   关页、切页、收起岛体或进入全屏时立即经 `Condvar` 挂起。
//! - **同应用多会话智能合并**：Chrome / Edge / Electron 等多进程应用常同时持有 3~6 条 WASAPI 音频会话，
//!   按规范化可执行路径合并为单行，拖拽音量或静音同步作用于全部子会话，电平取组内最大峰值。
//! - **原生高清图标与友好名称**：复用 `platform::app_info_of_pid`（PE `FileDescription` 缓存）与
//!   `clipboard::app_icon`（本地 PNG 磁盘缓存），零重复解码。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};

use parking_lot::{Condvar, Mutex};
use serde::Serialize;
use tauri::AppHandle;

use crate::error::AppResult;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioAppSession {
    /// 稳定分组标识（系统声音为 `"system"`，应用为小写可执行路径或 `"pid:<id>"`）
    pub app_id: String,
    /// 应用显示名（系统声音为空字符串，由前端按当前语言渲染）
    pub name: String,
    /// 可执行文件名（如 `chrome.exe`，供无图标时生成首字母或辅助提示）
    pub process_name: String,
    /// 本地缓存的应用高清图标相对路径（`app-icons/*-hd.png`）
    pub icon: Option<String>,
    /// 当前音量 0.0..=1.0
    pub volume: f32,
    /// 是否静音
    pub muted: bool,
    /// 是否处于发声活跃态（`AudioSessionStateActive`）
    pub active: bool,
    /// 当前瞬时电平峰值 0.0..=1.0
    pub peak: f32,
    /// 是否为 Windows 系统提示音会话
    pub is_system: bool,
    /// 合并的底层音频会话数量
    pub session_count: u32,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MixerAppPeak {
    pub app_id: String,
    pub peak: f32,
    pub active: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MixerPeaksPayload {
    pub peaks: Vec<MixerAppPeak>,
    /// 当应用会话列表新增 / 消失 / 活跃态变化时置 true，提示前端轻量刷新完整列表
    pub sessions_changed: bool,
}

#[derive(Clone, Debug)]
struct RawSession {
    app_id: String,
    name: String,
    process_name: String,
    icon: Option<String>,
    volume: f32,
    muted: bool,
    active: bool,
    peak: f32,
    is_system: bool,
}

static WATCH_WANTED: AtomicBool = AtomicBool::new(false);
static WATCH_STARTED: AtomicBool = AtomicBool::new(false);
static WATCH_LOCK: Mutex<u64> = Mutex::new(0);
static WATCH_CV: Condvar = Condvar::new();

fn wake_watcher() {
    let mut seq = WATCH_LOCK.lock();
    *seq = seq.wrapping_add(1);
    WATCH_CV.notify_all();
}

/// 枚举当前默认播放设备上的全部应用音频会话（已按应用合并并稳定排序）。
pub fn list_sessions(app: &AppHandle) -> AppResult<Vec<AudioAppSession>> {
    imp::list_sessions(app)
}

/// 调节指定应用分组的音量 / 静音状态（同步写入该应用全部 WASAPI 音频会话）。
pub fn set_app_volume(app_id: &str, level: Option<f32>, muted: Option<bool>) -> AppResult<()> {
    imp::set_app_volume(app_id, level, muted)
}

/// 一键将当前所有非系统/全部应用音量恢复为 100% 并解除静音。
pub fn reset_all_volumes() -> AppResult<()> {
    imp::reset_all_volumes()
}

/// 开启或暂停分轨实时电平峰值推送（仅在打开「应用混音」子页时开启，平时 0 唤醒）。
pub fn set_watch_wanted(app: &AppHandle, wanted: bool) {
    let prev = WATCH_WANTED.swap(wanted, Ordering::AcqRel);
    if wanted && WATCH_STARTED.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).is_ok() {
        imp::spawn_watcher(app.clone());
    }
    if prev != wanted || wanted {
        wake_watcher();
    }
}

/// 强制挂起电平采样（关闭灵动岛或进入全屏时调用，不需 AppHandle）。
pub fn pause_watch() {
    if WATCH_WANTED.swap(false, Ordering::AcqRel) {
        wake_watcher();
    }
}

/// 清洗 WASAPI 返回的原始展示名：过滤掉 `@%SystemRoot%\...` 资源引用与空串。
fn sanitize_session_display_name(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.starts_with('@') || trimmed.starts_with('%') {
        return None;
    }
    Some(trimmed.to_string())
}

/// 将同应用的多个底层音频会话合并为单行并做稳定排序（发声中在前，同组按名称排，系统声音垫底，绝不因峰值抖动乱跳）。
fn aggregate_sessions(raw: Vec<RawSession>) -> Vec<AudioAppSession> {
    struct Acc {
        name: String,
        process_name: String,
        icon: Option<String>,
        active_vol: Option<f32>,
        first_vol: f32,
        any_active: bool,
        all_muted: bool,
        active_all_muted: bool,
        max_peak: f32,
        is_system: bool,
        count: u32,
    }

    let mut groups: HashMap<String, Acc> = HashMap::new();
    for s in raw {
        let vol = s.volume.clamp(0.0, 1.0);
        let peak = s.peak.clamp(0.0, 1.0);
        groups
            .entry(s.app_id)
            .and_modify(|acc| {
                acc.count = acc.count.saturating_add(1);
                if acc.name.is_empty() && !s.name.is_empty() {
                    acc.name = s.name.clone();
                }
                if acc.icon.is_none() && s.icon.is_some() {
                    acc.icon = s.icon.clone();
                }
                if s.active {
                    if !acc.any_active {
                        acc.active_all_muted = s.muted;
                    } else {
                        acc.active_all_muted &= s.muted;
                    }
                    acc.any_active = true;
                    if acc.active_vol.is_none() {
                        acc.active_vol = Some(vol);
                    }
                }
                acc.all_muted &= s.muted;
                if peak > acc.max_peak {
                    acc.max_peak = peak;
                }
            })
            .or_insert_with(|| Acc {
                name: s.name,
                process_name: s.process_name,
                icon: s.icon,
                active_vol: s.active.then_some(vol),
                first_vol: vol,
                any_active: s.active,
                all_muted: s.muted,
                active_all_muted: s.muted,
                max_peak: peak,
                is_system: s.is_system,
                count: 1,
            });
    }

    let mut out: Vec<AudioAppSession> = groups
        .into_iter()
        .map(|(app_id, acc)| {
            let muted = if acc.any_active {
                acc.active_all_muted
            } else {
                acc.all_muted
            };
            let volume = acc.active_vol.unwrap_or(acc.first_vol);
            let peak = if muted { 0.0 } else { acc.max_peak };
            AudioAppSession {
                app_id,
                name: acc.name,
                process_name: acc.process_name,
                icon: acc.icon,
                volume: (volume * 100.0).round() / 100.0,
                muted,
                active: acc.any_active || peak > 0.008,
                peak,
                is_system: acc.is_system,
                session_count: acc.count,
            }
        })
        .collect();

    out.sort_by(|a, b| {
        a.is_system
            .cmp(&b.is_system)
            .then_with(|| (b.active && !b.muted).cmp(&(a.active && !a.muted)))
            .then_with(|| b.active.cmp(&a.active))
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.app_id.cmp(&b.app_id))
    });
    out
}

#[cfg(windows)]
mod imp {
    use std::collections::HashMap;
    use std::sync::atomic::Ordering;
    use std::time::Duration;

    use tauri::{AppHandle, Emitter};
    use windows::core::{Interface, PWSTR};
    use windows::Win32::Foundation::S_OK;
    use windows::Win32::Media::Audio::Endpoints::IAudioMeterInformation;
    use windows::Win32::Media::Audio::{
        eConsole, eRender, AudioSessionStateActive, AudioSessionStateExpired,
        IAudioSessionControl2, IAudioSessionEnumerator, IAudioSessionManager2,
        IMMDeviceEnumerator, ISimpleAudioVolume, MMDeviceEnumerator,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CLSCTX_ALL, COINIT_MULTITHREADED,
    };

    use super::{
        aggregate_sessions, sanitize_session_display_name, AudioAppSession, MixerAppPeak,
        MixerPeaksPayload, RawSession, WATCH_CV, WATCH_LOCK, WATCH_WANTED,
    };
    use crate::error::{AppError, AppResult};
    use crate::events;
    use crate::platform;

    fn com_init() {
        // SAFETY: 幂等初始化当前线程 STA/MTA；已初始化返回 RPC_E_CHANGED_MODE 可安全忽略。
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        }
    }

    fn take_com_pwstr(ptr: PWSTR) -> String {
        if ptr.0.is_null() {
            return String::new();
        }
        // SAFETY: COM 分配的以 NUL 结尾宽字符串，读完即 CoTaskMemFree。
        let text = unsafe { ptr.to_string().unwrap_or_default() };
        unsafe {
            CoTaskMemFree(Some(ptr.0.cast()));
        }
        text
    }

    fn open_session_enumerator() -> windows::core::Result<IAudioSessionEnumerator> {
        com_init();
        // SAFETY: 标准 Core Audio COM 枚举链
        unsafe {
            let enumerator: IMMDeviceEnumerator =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
            let device = enumerator.GetDefaultAudioEndpoint(eRender, eConsole)?;
            let mgr: IAudioSessionManager2 = device.Activate(CLSCTX_ALL, None)?;
            mgr.GetSessionEnumerator()
        }
    }

    /// 计算单条会话的稳定 app_id（不提取图标，供高频峰值与写操作快速复用）。
    fn session_app_id(ctrl2: &IAudioSessionControl2) -> Option<(String, bool, u32)> {
        // SAFETY: COM 只读属性查询
        unsafe {
            if ctrl2.IsSystemSoundsSession() == S_OK {
                return Some(("system".to_string(), true, 0));
            }
            let pid = ctrl2.GetProcessId().unwrap_or(0);
            if pid == 0 {
                return None;
            }
            let app_id = platform::app_info_of_pid(pid)
                .and_then(|info| info.exe_path)
                .map(|p| p.to_string_lossy().to_ascii_lowercase())
                .unwrap_or_else(|| format!("pid:{pid}"));
            Some((app_id, false, pid))
        }
    }

    pub fn list_sessions(app: &AppHandle) -> AppResult<Vec<AudioAppSession>> {
        let list = match open_session_enumerator() {
            Ok(l) => l,
            Err(_) => return Ok(Vec::new()),
        };
        let count = unsafe { list.GetCount().unwrap_or(0) };
        let own_pid = std::process::id();
        let mut raw = Vec::new();
        let mut icon_cache: HashMap<String, Option<String>> = HashMap::new();

        for i in 0..count {
            let Ok(ctrl) = (unsafe { list.GetSession(i) }) else {
                continue;
            };
            let state = unsafe { ctrl.GetState().unwrap_or(AudioSessionStateExpired) };
            if state == AudioSessionStateExpired {
                continue;
            }
            let Ok(ctrl2) = ctrl.cast::<IAudioSessionControl2>() else {
                continue;
            };
            let Some((app_id, is_system, pid)) = session_app_id(&ctrl2) else {
                continue;
            };
            // 排除 ClipFlow 自身（若有便签语音回放则放行，其余静默会话不占版面）
            if pid == own_pid && state != AudioSessionStateActive {
                continue;
            }
            let Ok(vol_ctl) = ctrl.cast::<ISimpleAudioVolume>() else {
                continue;
            };
            let volume = unsafe { vol_ctl.GetMasterVolume().unwrap_or(1.0) };
            let muted = unsafe { vol_ctl.GetMute().map(|b| b.as_bool()).unwrap_or(false) };
            let peak = ctrl
                .cast::<IAudioMeterInformation>()
                .ok()
                .and_then(|m| unsafe { m.GetPeakValue().ok() })
                .unwrap_or(0.0);
            let active = state == AudioSessionStateActive;

            let (name, process_name, icon) = if is_system {
                (String::new(), "System".to_string(), None)
            } else {
                let raw_disp = unsafe { ctrl.GetDisplayName().ok() }
                    .map(take_com_pwstr)
                    .and_then(|s| sanitize_session_display_name(&s));
                let app_info = platform::app_info_of_pid(pid);
                let proc_name = app_info
                    .as_ref()
                    .and_then(|a| a.exe_path.as_ref())
                    .and_then(|p| p.file_name())
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| format!("PID {pid}"));
                let friendly = app_info
                    .as_ref()
                    .map(|a| a.name.clone())
                    .filter(|n| !n.trim().is_empty())
                    .or(raw_disp)
                    .unwrap_or_else(|| {
                        proc_name
                            .strip_suffix(".exe")
                            .or_else(|| proc_name.strip_suffix(".EXE"))
                            .unwrap_or(&proc_name)
                            .to_string()
                    });
                let icon = icon_cache
                    .entry(app_id.clone())
                    .or_insert_with(|| {
                        app_info
                            .as_ref()
                            .and_then(|a| a.exe_path.as_deref())
                            .and_then(|p| crate::clipboard::app_icon(app, p))
                    })
                    .clone();
                (friendly, proc_name, icon)
            };

            raw.push(RawSession {
                app_id,
                name,
                process_name,
                icon,
                volume,
                muted,
                active,
                peak,
                is_system,
            });
        }

        Ok(aggregate_sessions(raw))
    }

    pub fn set_app_volume(
        target_app_id: &str,
        level: Option<f32>,
        muted: Option<bool>,
    ) -> AppResult<()> {
        let list = open_session_enumerator().map_err(|e| AppError::msg(e.message()))?;
        let count = unsafe { list.GetCount().unwrap_or(0) };
        for i in 0..count {
            let Ok(ctrl) = (unsafe { list.GetSession(i) }) else {
                continue;
            };
            let state = unsafe { ctrl.GetState().unwrap_or(AudioSessionStateExpired) };
            if state == AudioSessionStateExpired {
                continue;
            }
            let Ok(ctrl2) = ctrl.cast::<IAudioSessionControl2>() else {
                continue;
            };
            let Some((app_id, _, _)) = session_app_id(&ctrl2) else {
                continue;
            };
            if app_id != target_app_id {
                continue;
            }
            let Ok(vol_ctl) = ctrl.cast::<ISimpleAudioVolume>() else {
                continue;
            };
            // SAFETY: 写目标音频会话音量与静音状态
            unsafe {
                if let Some(lv) = level {
                    let clamped = lv.clamp(0.0, 1.0);
                    let _ = vol_ctl.SetMasterVolume(clamped, std::ptr::null());
                    if clamped > 0.01 && muted.is_none() {
                        let _ = vol_ctl.SetMute(false, std::ptr::null());
                    }
                }
                if let Some(m) = muted {
                    let _ = vol_ctl.SetMute(m, std::ptr::null());
                }
            }
        }
        Ok(())
    }

    pub fn reset_all_volumes() -> AppResult<()> {
        let list = open_session_enumerator().map_err(|e| AppError::msg(e.message()))?;
        let count = unsafe { list.GetCount().unwrap_or(0) };
        for i in 0..count {
            let Ok(ctrl) = (unsafe { list.GetSession(i) }) else {
                continue;
            };
            let state = unsafe { ctrl.GetState().unwrap_or(AudioSessionStateExpired) };
            if state == AudioSessionStateExpired {
                continue;
            }
            let Ok(vol_ctl) = ctrl.cast::<ISimpleAudioVolume>() else {
                continue;
            };
            // SAFETY: 统一重置会话音量到 100% 并取消静音
            unsafe {
                let _ = vol_ctl.SetMasterVolume(1.0, std::ptr::null());
                let _ = vol_ctl.SetMute(false, std::ptr::null());
            }
        }
        Ok(())
    }

    fn sample_peaks() -> Option<Vec<MixerAppPeak>> {
        let list = open_session_enumerator().ok()?;
        let count = unsafe { list.GetCount().unwrap_or(0) };
        let own_pid = std::process::id();
        let mut by_app: HashMap<String, (f32, bool)> = HashMap::new();

        for i in 0..count {
            let Ok(ctrl) = (unsafe { list.GetSession(i) }) else {
                continue;
            };
            let state = unsafe { ctrl.GetState().unwrap_or(AudioSessionStateExpired) };
            if state == AudioSessionStateExpired {
                continue;
            }
            let Ok(ctrl2) = ctrl.cast::<IAudioSessionControl2>() else {
                continue;
            };
            let Some((app_id, _, pid)) = session_app_id(&ctrl2) else {
                continue;
            };
            if pid == own_pid && state != AudioSessionStateActive {
                continue;
            }
            let muted = ctrl
                .cast::<ISimpleAudioVolume>()
                .ok()
                .and_then(|v| unsafe { v.GetMute().ok() })
                .is_some_and(|b| b.as_bool());
            let peak = if muted {
                0.0
            } else {
                ctrl.cast::<IAudioMeterInformation>()
                    .ok()
                    .and_then(|m| unsafe { m.GetPeakValue().ok() })
                    .unwrap_or(0.0)
                    .clamp(0.0, 1.0)
            };
            let active = state == AudioSessionStateActive || peak > 0.008;
            by_app
                .entry(app_id)
                .and_modify(|entry| {
                    if peak > entry.0 {
                        entry.0 = peak;
                    }
                    entry.1 |= active;
                })
                .or_insert((peak, active));
        }

        let mut peaks: Vec<MixerAppPeak> = by_app
            .into_iter()
            .map(|(app_id, (peak, active))| MixerAppPeak {
                app_id,
                peak,
                active,
            })
            .collect();
        peaks.sort_by(|a, b| a.app_id.cmp(&b.app_id));
        Some(peaks)
    }

    pub fn spawn_watcher(app: AppHandle) {
        let _ = std::thread::Builder::new()
            .name("island-mixer-peaks".into())
            .spawn(move || {
                com_init();
                let mut prev_sig: Vec<(String, bool)> = Vec::new();
                let mut all_silent = true;

                loop {
                    let seen = *WATCH_LOCK.lock();
                    if !WATCH_WANTED.load(Ordering::Acquire) {
                        prev_sig.clear();
                        all_silent = true;
                        let mut seq = WATCH_LOCK.lock();
                        if *seq == seen && !WATCH_WANTED.load(Ordering::Acquire) {
                            WATCH_CV.wait(&mut seq);
                        }
                        continue;
                    }

                    if let Some(peaks) = sample_peaks() {
                        let sig: Vec<(String, bool)> = peaks
                            .iter()
                            .map(|p| (p.app_id.clone(), p.active))
                            .collect();
                        let sessions_changed = !prev_sig.is_empty() && sig != prev_sig;
                        prev_sig = sig;

                        let any_sound = peaks.iter().any(|p| p.peak >= 0.008);
                        if any_sound || !all_silent || sessions_changed {
                            all_silent = !any_sound;
                            let _ = app.emit_to(
                                super::super::WINDOW,
                                events::ISLAND_MIXER_PEAKS,
                                MixerPeaksPayload {
                                    peaks,
                                    sessions_changed,
                                },
                            );
                        }
                    }

                    let mut seq = WATCH_LOCK.lock();
                    if *seq == seen && WATCH_WANTED.load(Ordering::Acquire) {
                        let _ = WATCH_CV.wait_for(&mut seq, Duration::from_millis(80));
                    }
                }
            });
    }
}

#[cfg(not(windows))]
mod imp {
    use tauri::AppHandle;

    use super::AudioAppSession;
    use crate::error::AppResult;

    pub fn list_sessions(_app: &AppHandle) -> AppResult<Vec<AudioAppSession>> {
        Ok(Vec::new())
    }

    pub fn set_app_volume(_app_id: &str, _level: Option<f32>, _muted: Option<bool>) -> AppResult<()> {
        Ok(())
    }

    pub fn reset_all_volumes() -> AppResult<()> {
        Ok(())
    }

    pub fn spawn_watcher(_app: AppHandle) {}
}

#[cfg(test)]
mod tests {
    use super::{aggregate_sessions, sanitize_session_display_name, RawSession};

    #[test]
    fn filters_windows_resource_display_names() {
        assert_eq!(sanitize_session_display_name(""), None);
        assert_eq!(
            sanitize_session_display_name("@%SystemRoot%\\System32\\AudioSrv.Dll,-202"),
            None
        );
        assert_eq!(
            sanitize_session_display_name("  Spotify  "),
            Some("Spotify".to_string())
        );
    }

    #[test]
    fn groups_multi_session_apps_and_orders_active_before_idle_and_system_last() {
        let grouped = aggregate_sessions(vec![
            RawSession {
                app_id: "system".into(),
                name: String::new(),
                process_name: "System".into(),
                icon: None,
                volume: 0.6,
                muted: false,
                active: false,
                peak: 0.0,
                is_system: true,
            },
            RawSession {
                app_id: "c:\\chrome.exe".into(),
                name: "Google Chrome".into(),
                process_name: "chrome.exe".into(),
                icon: Some("app-icons/chrome.png".into()),
                volume: 0.8,
                muted: false,
                active: false,
                peak: 0.0,
                is_system: false,
            },
            RawSession {
                app_id: "c:\\chrome.exe".into(),
                name: "Google Chrome".into(),
                process_name: "chrome.exe".into(),
                icon: None,
                volume: 0.5,
                muted: false,
                active: true,
                peak: 0.42,
                is_system: false,
            },
            RawSession {
                app_id: "c:\\discord.exe".into(),
                name: "Discord".into(),
                process_name: "discord.exe".into(),
                icon: None,
                volume: 0.9,
                muted: true,
                active: false,
                peak: 0.3,
                is_system: false,
            },
        ]);

        assert_eq!(grouped.len(), 3);
        // 活跃的 Chrome 排第一，且合并了 2 条会话并取活跃会话音量 + 最大峰值
        assert_eq!(grouped[0].app_id, "c:\\chrome.exe");
        assert_eq!(grouped[0].session_count, 2);
        assert!((grouped[0].volume - 0.5).abs() < 0.01);
        assert!((grouped[0].peak - 0.42).abs() < 0.01);
        assert!(grouped[0].active);
        assert_eq!(grouped[0].icon.as_deref(), Some("app-icons/chrome.png"));
        // 静音的 Discord 峰值为 0 且排在非活跃区
        assert_eq!(grouped[1].app_id, "c:\\discord.exe");
        assert!(grouped[1].muted);
        assert_eq!(grouped[1].peak, 0.0);
        // 系统声音固定垫底
        assert_eq!(grouped[2].app_id, "system");
        assert!(grouped[2].is_system);
    }
}
