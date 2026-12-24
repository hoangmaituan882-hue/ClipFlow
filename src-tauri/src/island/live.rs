//! 灵动岛的实时活动数据源：正在播放的媒体、系统音量与实时音量峰值、蓝牙设备连接。
//!
//! 参考 Droppy / Alcove / Bloom / Atoll 等成熟灵动岛应用的事件驱动架构：
//! - 媒体：Windows 系统媒体传输控制（SMTC）+ `SessionsChanged` / `CurrentSessionChanged` / `MediaPropertiesChanged`
//!   / `PlaybackInfoChanged` / `TimelinePropertiesChanged` 原生 WinRT 事件推送，闲置零轮询；
//! - 音量：Core Audio `IAudioEndpointVolumeCallback` + `IMMNotificationClient` 原生 COM 事件回调，音量键 <1ms 响应，
//!   闲置 0 次唤醒；声波柱用 `IAudioMeterInformation` 真实峰值驱动，仅在声波可见时 ~15Hz 采样并在静音段自动跳过 IPC；
//! - 设备：WinRT `DeviceWatcher` 订阅蓝牙经典 + 低功耗连接/断开事件（0 闲置 `FindAllAsync` 轮询），仅变化时 diff 并读电量；
//! - 系统遥测：基于 `Condvar` 阻塞等待，未展开系统/双卡面板时 0 次唤醒、0% CPU。

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use parking_lot::{Condvar, Mutex};
use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::error::AppResult;
use crate::events;
use crate::state::state;

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MediaSnapshot {
    pub active: bool,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub app_id: String,
    pub playing: bool,
    pub position_ms: i64,
    pub duration_ms: i64,
    /// 播放器最后一次推送进度的时刻（Unix 毫秒），前端据此外推当前进度
    pub updated_at_ms: i64,
    pub can_prev: bool,
    pub can_next: bool,
    /// 封面标识：变了前端再调 `island_media_art` 取图，避免每秒推一遍几十 KB 的图片
    pub art_key: String,
    pub has_art: bool,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VolumePayload {
    pub level: f32,
    pub muted: bool,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioLevelPayload {
    pub peak: f32,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DevicePayload {
    pub name: String,
    /// headphones | speaker | keyboard | mouse | gamepad | phone | computer | other
    pub kind: &'static str,
    pub connected: bool,
    pub battery: Option<u8>,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PowerPayload {
    pub charging: bool,
    pub battery_pct: u8,
    pub low_battery: bool,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemSnapshot {
    pub cpu_pct: f32,
    pub mem_pct: f32,
    pub mem_used_mb: u64,
    pub mem_total_mb: u64,
    pub has_battery: bool,
    pub battery_pct: Option<u8>,
    pub charging: bool,
    pub uptime_secs: u64,
    pub volume: f32,
    pub muted: bool,
    pub net_down_bps: u64,
    pub net_up_bps: u64,
    pub mic_muted: Option<bool>,
    pub keep_awake: bool,
}

static STARTED: AtomicBool = AtomicBool::new(false);
static LEVELS_WANTED: AtomicBool = AtomicBool::new(false);
static SYSTEM_WANTED: AtomicBool = AtomicBool::new(false);
static KEEP_AWAKE: AtomicBool = AtomicBool::new(false);
static MEDIA: Mutex<Option<MediaSnapshot>> = Mutex::new(None);
static MEDIA_ART: Mutex<Option<String>> = Mutex::new(None);
static LAST_VOLUME: Mutex<VolumePayload> = Mutex::new(VolumePayload { level: 0.5, muted: false });
/// 最近一次由灵动岛 WASAPI 采集到的系统主输出峰值（带单调时间戳与采样端点代次），供时脉传感器在 500ms 内直接复用（B3 / P2-2）
static LAST_OUTPUT_PEAK: Mutex<Option<(std::time::Instant, u64, f32)>> = Mutex::new(None);
/// 默认音频输出/输入设备切换代次（由 Core Audio `IMMNotificationClient::OnDefaultDeviceChanged` 递增），
/// 供时脉传感器立刻感知耳机/麦克风热切换并重绑 `IAudioMeterInformation`（B3）。
static DEFAULT_AUDIO_DEVICE_GEN: AtomicU64 = AtomicU64::new(0);

pub fn recent_output_audio_peak(max_age: Duration) -> Option<f32> {
    let cur_gen = default_audio_device_gen();
    let (at, peak_gen, peak) = (*LAST_OUTPUT_PEAK.lock())?;
    (peak_gen == cur_gen && at.elapsed() <= max_age && peak.is_finite()).then_some(peak)
}

pub fn default_audio_device_gen() -> u64 {
    DEFAULT_AUDIO_DEVICE_GEN.load(Ordering::Acquire)
}

/// 基于单调序号 + Condvar 的无漏唤醒信号：线程检查状态前先 `snapshot()`，检查后调用 `wait*`，从根本上消除丢信号竞态。
struct WakeSignal {
    seq: Mutex<u64>,
    cv: Condvar,
}

impl WakeSignal {
    const fn new() -> Self {
        Self { seq: Mutex::new(0), cv: Condvar::new() }
    }

    fn notify(&self) {
        let mut s = self.seq.lock();
        *s = s.wrapping_add(1);
        self.cv.notify_all();
    }

    #[cfg(windows)]
    fn snapshot(&self) -> u64 {
        *self.seq.lock()
    }

    #[cfg(windows)]
    fn wait_if_unchanged(&self, seen: u64) {
        let mut s = self.seq.lock();
        if *s == seen {
            self.cv.wait(&mut s);
        }
    }

    #[cfg(windows)]
    fn wait_timeout_if_unchanged(&self, seen: u64, dur: Duration) {
        let mut s = self.seq.lock();
        if *s == seen {
            let _ = self.cv.wait_for(&mut s, dur);
        }
    }
}

static MEDIA_WAKE: WakeSignal = WakeSignal::new();
static AUDIO_WAKE: WakeSignal = WakeSignal::new();
static DEVICE_WAKE: WakeSignal = WakeSignal::new();
static SYSTEM_WAKE: WakeSignal = WakeSignal::new();

/// 灵动岛配置变化（开关灵动岛、媒体/HUD/天气开关切换）时唤醒所有休眠线程立刻同步。
pub fn notify_reconfigured() {
    MEDIA_WAKE.notify();
    AUDIO_WAKE.notify();
    DEVICE_WAKE.notify();
    SYSTEM_WAKE.notify();
    super::weather::notify_reconfigured();
}

fn enabled(app: &AppHandle) -> bool {
    let st = state(app);
    let s = st.settings.read();
    s.island.enabled
}

pub fn start(app: &AppHandle) {
    if STARTED
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    imp::spawn(app);
}

/// 供 Pulse 媒体轨在灵动岛关闭时独立唤醒 SMTC 媒体监听（其余音量/蓝牙/系统线程在灵动岛关闭时仍保持休眠，P2-03）。
pub fn ensure_media_started(app: &AppHandle) {
    start(app);
    MEDIA_WAKE.notify();
}

pub fn current_media() -> Option<MediaSnapshot> {
    MEDIA.lock().clone()
}

pub fn current_art() -> Option<String> {
    MEDIA_ART.lock().clone()
}

pub fn set_levels_wanted(wanted: bool) {
    let prev = LEVELS_WANTED.swap(wanted, Ordering::AcqRel);
    if prev != wanted {
        AUDIO_WAKE.notify();
    }
}

pub fn set_system_wanted(wanted: bool) {
    let prev = SYSTEM_WANTED.swap(wanted, Ordering::AcqRel);
    if prev != wanted {
        SYSTEM_WAKE.notify();
    }
}

pub fn current_system() -> SystemSnapshot {
    imp::read_system_once()
}

/// 零 COM / 零 syscall 读取缓存的主音量、静音与防息屏状态（供命令中心缓存命中时即时叠加最新值）。
pub fn fast_volume_and_awake() -> (f32, bool, bool) {
    let v = *LAST_VOLUME.lock();
    (v.level, v.muted, KEEP_AWAKE.load(Ordering::Relaxed))
}

pub fn set_volume(level: Option<f32>, muted: Option<bool>) -> AppResult<VolumePayload> {
    imp::set_volume(level, muted)
}

/// 拦截系统音量加/减键后由 Core Audio 按标准 2% 步进调音（触顶/触底未变值时也显式通知灵动岛弹出 HUD）。
pub fn adjust_volume_step(app: &AppHandle, steps: i32) {
    imp::adjust_volume_step(app, steps);
}

/// 拦截系统静音键后由 Core Audio 切换默认输出静音状态。
pub fn toggle_mute(app: &AppHandle) {
    imp::toggle_mute(app);
}

pub fn set_mic_mute(muted: bool) -> AppResult<bool> {
    imp::set_mic_mute(muted)
}

pub fn set_keep_awake(enabled: bool) -> bool {
    KEEP_AWAKE.store(enabled, Ordering::SeqCst);
    SYSTEM_WAKE.notify();
    enabled
}

pub fn media_control(action: &str, position_ms: Option<i64>) -> AppResult<()> {
    let res = imp::media_control(action, position_ms);
    if res.is_ok() {
        MEDIA_WAKE.notify();
    }
    res
}

/// 是否与上一次快照有「值得推送」的差别（进度只在播放器自己推送新时间点时才算变化）
fn media_changed(prev: Option<&MediaSnapshot>, next: &MediaSnapshot) -> bool {
    match prev {
        None => next.active,
        Some(p) => p != next,
    }
}

fn publish_media(app: &AppHandle, snap: MediaSnapshot, art: Option<Option<String>>) {
    if let Some(a) = art {
        *MEDIA_ART.lock() = a;
    }
    let changed = {
        let mut cur = MEDIA.lock();
        let changed = media_changed(cur.as_ref(), &snap);
        *cur = Some(snap.clone());
        changed
    };
    if changed && enabled(app) && state(app).settings.read().island.show_media {
        let _ = app.emit_to(super::WINDOW, events::ISLAND_MEDIA, &snap);
    }
}

/// 仅当灵动岛开启且启用媒体显示时才允许拉取/发送在线封面（Pulse 独立本地媒体记录绝不触发外网封面请求，B1 / P2-03）。
#[inline]
pub(crate) fn should_fetch_media_artwork(island_enabled: bool, island_show_media: bool) -> bool {
    island_enabled && island_show_media
}

/// 在线封面补全异步回来后调用：仅当灵动岛仍启用媒体显示、且用户仍在听同一首曲目且尚未拿到 SMTC 封面时写回并通知前端刷新（B1）。
pub fn apply_fallback_art(app: &AppHandle, expected_art_key: &str, data_url: String) {
    let allow_island_media = {
        let st = state(app);
        let s = st.settings.read();
        should_fetch_media_artwork(s.island.enabled, s.island.show_media)
    };
    if !allow_island_media {
        return;
    }
    let updated = {
        let mut cur = MEDIA.lock();
        let Some(snap) = cur.as_mut() else {
            return;
        };
        if !snap.active || snap.art_key != expected_art_key || snap.has_art {
            return;
        }
        *MEDIA_ART.lock() = Some(data_url);
        snap.has_art = true;
        snap.clone()
    };
    let _ = app.emit_to(super::WINDOW, events::ISLAND_MEDIA, &updated);
}

#[cfg(windows)]
mod imp {
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    use parking_lot::Mutex;
    use tauri::{AppHandle, Emitter};
    use windows::core::{implement, Interface, HSTRING, PCWSTR};
    use windows::Devices::Enumeration::{DeviceInformation, DeviceInformationKind, DeviceWatcher};
    use windows::Foundation::{IPropertyValue, TypedEventHandler};
    use windows_collections::IIterable;
    use windows::Media::Control::{
        GlobalSystemMediaTransportControlsSession as MediaSession,
        GlobalSystemMediaTransportControlsSessionManager as SessionManager,
        GlobalSystemMediaTransportControlsSessionMediaProperties as MediaProps,
        GlobalSystemMediaTransportControlsSessionPlaybackStatus as PlaybackStatus,
    };
    use windows::Storage::Streams::DataReader;
    use windows::Win32::Foundation::{FILETIME, PROPERTYKEY};
    use windows::Win32::Media::Audio::Endpoints::{
        IAudioEndpointVolume, IAudioEndpointVolumeCallback, IAudioEndpointVolumeCallback_Impl,
        IAudioMeterInformation,
    };
    use windows::Win32::Media::Audio::{
        eCapture, eConsole, eRender, EDataFlow, ERole, IMMDeviceEnumerator, IMMNotificationClient,
        IMMNotificationClient_Impl, MMDeviceEnumerator, AUDIO_VOLUME_NOTIFICATION_DATA, DEVICE_STATE,
    };
    use windows::Win32::NetworkManagement::IpHelper::{FreeMibTable, GetIfTable2, MIB_IF_TABLE2};
    use windows::Win32::NetworkManagement::Ndis::IfOperStatusUp;
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_ALL, COINIT_MULTITHREADED};
    use windows::Win32::System::Power::{
        GetSystemPowerStatus, SetThreadExecutionState, ES_CONTINUOUS, ES_DISPLAY_REQUIRED, ES_SYSTEM_REQUIRED,
        SYSTEM_POWER_STATUS,
    };
    use windows::Win32::System::SystemInformation::{GetTickCount64, GlobalMemoryStatusEx, MEMORYSTATUSEX};
    use windows::Win32::System::Threading::GetSystemTimes;

    use super::{
        enabled, publish_media, AudioLevelPayload, DevicePayload, MediaSnapshot, PowerPayload, SystemSnapshot,
        VolumePayload, AUDIO_WAKE, DEVICE_WAKE, KEEP_AWAKE, LAST_VOLUME, LEVELS_WANTED, MEDIA, MEDIA_WAKE,
        SYSTEM_WAKE, SYSTEM_WANTED,
    };
    use crate::error::{AppError, AppResult};
    use crate::events;

    /// 1601-01-01 到 1970-01-01 的 100 纳秒数
    const FILETIME_UNIX_EPOCH: i64 = 116_444_736_000_000_000;

    fn com_init() {
        // SAFETY: 每条线程初始化一次 MTA；已经初始化过会返回 S_FALSE / RPC_E_CHANGED_MODE，忽略即可
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        }
    }

    pub fn spawn(app: &AppHandle) {
        let a = app.clone();
        let _ = std::thread::Builder::new()
            .name("island-media".into())
            .spawn(move || media_loop(a));
        let a = app.clone();
        let _ = std::thread::Builder::new()
            .name("island-audio".into())
            .spawn(move || audio_loop(a));
        let a = app.clone();
        let _ = std::thread::Builder::new()
            .name("island-devices".into())
            .spawn(move || device_loop(a));
        let a = app.clone();
        let _ = std::thread::Builder::new()
            .name("island-system".into())
            .spawn(move || system_loop(a));
    }

    /* ───────────────────────── 正在播放 ───────────────────────── */

    fn manager() -> windows::core::Result<SessionManager> {
        SessionManager::RequestAsync()?.join()
    }

    fn read_art(props: &MediaProps) -> Option<String> {
        let reference = props.Thumbnail().ok()?;
        let stream = reference.OpenReadAsync().ok()?.join().ok()?;
        let _ = stream.Seek(0);
        let declared_size = stream.Size().ok().unwrap_or(0);
        if declared_size > 6_000_000 {
            return None;
        }
        let ctype = stream.ContentType().map(|s| s.to_string_lossy()).unwrap_or_default();
        let reader = DataReader::CreateDataReader(&stream).ok()?;
        let target = if declared_size > 0 {
            declared_size as usize
        } else {
            512 * 1024
        };
        let mut buf = Vec::with_capacity(target.min(256 * 1024));
        // 分块循环读到 EOF：网络流 / Electron 播放器单次 LoadAsync 可能只返回首片字节
        while buf.len() < 6_000_000 {
            let chunk = if declared_size > 0 {
                ((declared_size as usize).saturating_sub(buf.len())).min(65_536) as u32
            } else {
                65_536
            };
            if chunk == 0 {
                break;
            }
            let Ok(op) = reader.LoadAsync(chunk) else {
                break;
            };
            let Ok(loaded) = op.join() else {
                break;
            };
            if loaded == 0 {
                break;
            }
            let mut part = vec![0u8; loaded as usize];
            if reader.ReadBytes(&mut part).is_err() {
                break;
            }
            buf.extend_from_slice(&part);
            if declared_size > 0 && buf.len() >= declared_size as usize {
                break;
            }
        }
        super::super::artwork::encode_art_data_url(&buf, &ctype)
    }

    /// 优先挑出真正处于 Playing 状态的媒体会话（避免被后台暂停的浏览器标签抢占）。
    fn pick_active_session(m: &SessionManager) -> Option<MediaSession> {
        if let Ok(sessions) = m.GetSessions() {
            if let Ok(len) = sessions.Size() {
                for i in 0..len {
                    let Ok(s) = sessions.GetAt(i) else { continue };
                    let playing = s
                        .GetPlaybackInfo()
                        .ok()
                        .and_then(|p| p.PlaybackStatus().ok())
                        .is_some_and(|st| st == PlaybackStatus::Playing);
                    if playing {
                        return Some(s);
                    }
                }
            }
        }
        m.GetCurrentSession().ok()
    }

    /// 读一次当前媒体会话：仅当 `allow_artwork == true`（灵动岛启用媒体显示）时才读封面或触发在线封面补全；
    /// Pulse 独立监听时只读本地 SMTC 文本元数据，零外网封面请求（B1 / P2-03）。
    fn read_snapshot(
        app: &AppHandle,
        m: &SessionManager,
        art_key: &mut String,
        art_retries: &mut u8,
        fallback_fired: &mut bool,
        allow_artwork: bool,
    ) -> windows::core::Result<(MediaSnapshot, Option<Option<String>>, Option<MediaSession>)> {
        let Some(session) = pick_active_session(m) else {
            return Ok((
                MediaSnapshot::default(),
                (!art_key.is_empty()).then(|| {
                    art_key.clear();
                    *art_retries = 0;
                    *fallback_fired = false;
                    None
                }),
                None,
            ));
        };
        let app_id = session.SourceAppUserModelId().map(|s| s.to_string_lossy()).unwrap_or_default();
        let props = session.TryGetMediaPropertiesAsync()?.join()?;
        let title = props.Title().map(|s| s.to_string_lossy()).unwrap_or_default();
        let artist = props.Artist().map(|s| s.to_string_lossy()).unwrap_or_default();
        let album = props.AlbumTitle().map(|s| s.to_string_lossy()).unwrap_or_default();

        let key = format!("{app_id}\u{1}{title}\u{1}{artist}\u{1}{album}");
        let currently_has_art = super::MEDIA
            .lock()
            .as_ref()
            .is_some_and(|m| m.art_key == key && m.has_art);

        let art = if !allow_artwork {
            if key != *art_key {
                *art_key = key.clone();
                *art_retries = 0;
                *fallback_fired = false;
            }
            None
        } else if key != *art_key {
            *art_key = key.clone();
            *art_retries = 0;
            *fallback_fired = false;
            Some(read_art(&props))
        } else if !currently_has_art && *art_retries < 3 {
            *art_retries += 1;
            let retry_art = read_art(&props);
            if retry_art.is_some() {
                Some(retry_art)
            } else {
                None
            }
        } else {
            None
        };

        let tl = session.GetTimelineProperties()?;
        let start = tl.StartTime().map(|t| t.Duration).unwrap_or(0);
        let position_ms = (tl.Position().map(|t| t.Duration).unwrap_or(0) - start).max(0) / 10_000;
        let duration_ms = (tl.EndTime().map(|t| t.Duration).unwrap_or(0) - start).max(0) / 10_000;
        let updated_at_ms = tl
            .LastUpdatedTime()
            .map(|d| (d.UniversalTime - FILETIME_UNIX_EPOCH) / 10_000)
            .unwrap_or(0);

        let info = session.GetPlaybackInfo()?;
        let playing = info.PlaybackStatus().map(|s| s == PlaybackStatus::Playing).unwrap_or(false);
        let (can_prev, can_next) = info
            .Controls()
            .map(|c| (c.IsPreviousEnabled().unwrap_or(false), c.IsNextEnabled().unwrap_or(false)))
            .unwrap_or((false, false));

        let has_art = if !allow_artwork {
            false
        } else {
            match &art {
                Some(a) => a.is_some(),
                None => currently_has_art,
            }
        };

        // 若 SMTC 连续 1 次延迟重试后仍无缩略图，仅在实时复核灵动岛仍启用媒体显示时后台异步在线补全封面（B1）
        let live_allow_artwork = allow_artwork && {
            let st = super::state(app);
            let s = st.settings.read();
            super::should_fetch_media_artwork(s.island.enabled, s.island.show_media)
        };
        if live_allow_artwork && !title.is_empty() && !has_art && !*fallback_fired && *art_retries >= 1 {
            *fallback_fired = true;
            super::super::artwork::fetch_fallback_async(
                app,
                key.clone(),
                title.clone(),
                artist.clone(),
                album.clone(),
            );
        }

        Ok((
            MediaSnapshot {
                active: !title.is_empty(),
                title,
                artist,
                album,
                app_id,
                playing,
                position_ms,
                duration_ms,
                updated_at_ms,
                can_prev,
                can_next,
                art_key: key,
                has_art,
            },
            art,
            Some(session),
        ))
    }

    struct MediaManagerGuard {
        mgr: SessionManager,
        sessions_tok: Option<i64>,
        current_tok: Option<i64>,
    }

    impl MediaManagerGuard {
        fn open() -> windows::core::Result<Self> {
            let mgr = manager()?;
            let sessions_tok = mgr
                .SessionsChanged(&TypedEventHandler::new(|_, _| {
                    MEDIA_WAKE.notify();
                    Ok(())
                }))
                .ok();
            let current_tok = mgr
                .CurrentSessionChanged(&TypedEventHandler::new(|_, _| {
                    MEDIA_WAKE.notify();
                    Ok(())
                }))
                .ok();
            Ok(Self { mgr, sessions_tok, current_tok })
        }
    }

    impl Drop for MediaManagerGuard {
        fn drop(&mut self) {
            if let Some(tok) = self.sessions_tok.take() {
                let _ = self.mgr.RemoveSessionsChanged(tok);
            }
            if let Some(tok) = self.current_tok.take() {
                let _ = self.mgr.RemoveCurrentSessionChanged(tok);
            }
        }
    }

    struct WatchedSession {
        session: MediaSession,
        raw_ptr: usize,
        props_tok: Option<i64>,
        play_tok: Option<i64>,
        time_tok: Option<i64>,
    }

    impl WatchedSession {
        fn attach(session: MediaSession) -> Self {
            let raw_ptr = session.as_raw() as usize;
            let props_tok = session
                .MediaPropertiesChanged(&TypedEventHandler::new(|_, _| {
                    MEDIA_WAKE.notify();
                    Ok(())
                }))
                .ok();
            let play_tok = session
                .PlaybackInfoChanged(&TypedEventHandler::new(|_, _| {
                    MEDIA_WAKE.notify();
                    Ok(())
                }))
                .ok();
            let time_tok = session
                .TimelinePropertiesChanged(&TypedEventHandler::new(|_, _| {
                    MEDIA_WAKE.notify();
                    Ok(())
                }))
                .ok();
            Self { session, raw_ptr, props_tok, play_tok, time_tok }
        }
    }

    impl Drop for WatchedSession {
        fn drop(&mut self) {
            if let Some(tok) = self.props_tok.take() {
                let _ = self.session.RemoveMediaPropertiesChanged(tok);
            }
            if let Some(tok) = self.play_tok.take() {
                let _ = self.session.RemovePlaybackInfoChanged(tok);
            }
            if let Some(tok) = self.time_tok.take() {
                let _ = self.session.RemoveTimelinePropertiesChanged(tok);
            }
        }
    }

    fn media_loop(app: AppHandle) {
        com_init();
        let mut mgr_guard: Option<MediaManagerGuard> = None;
        let mut watched: Option<WatchedSession> = None;
        let mut art_key = String::new();
        let mut art_retries: u8 = 0;
        let mut fallback_fired = false;
        loop {
            let seen = MEDIA_WAKE.snapshot();
            let (island_media_on, sr_enabled) = {
                let st = crate::state::state(&app);
                let s = st.settings.read();
                (s.island.enabled && s.island.show_media, s.screen_record.enabled)
            };
            let pulse_media_on =
                sr_enabled && crate::screen_record::pulse::is_media_tracking_active();
            if !island_media_on && !pulse_media_on {
                watched = None;
                mgr_guard = None;
                *MEDIA.lock() = None;
                MEDIA_WAKE.wait_if_unchanged(seen);
                continue;
            }
            if mgr_guard.is_none() {
                mgr_guard = MediaManagerGuard::open().ok();
            }
            let Some(guard) = mgr_guard.as_ref() else {
                MEDIA_WAKE.wait_timeout_if_unchanged(seen, Duration::from_secs(6));
                continue;
            };
            match read_snapshot(
                &app,
                &guard.mgr,
                &mut art_key,
                &mut art_retries,
                &mut fallback_fired,
                island_media_on,
            ) {
                Ok((snap, art, active_session)) => {
                    match active_session {
                        Some(s) => {
                            let raw = s.as_raw() as usize;
                            if watched.as_ref().is_none_or(|w| w.raw_ptr != raw) {
                                watched = Some(WatchedSession::attach(s));
                            }
                        }
                        None => {
                            watched = None;
                        }
                    }
                    let has_session_events = watched.as_ref().is_some_and(|w| {
                        w.props_tok.is_some() && w.play_tok.is_some() && w.time_tok.is_some()
                    });
                    let has_mgr_events =
                        guard.sessions_tok.is_some() && guard.current_tok.is_some();
                    let wait_dur = if island_media_on && snap.active && !snap.has_art && art_retries < 3 {
                        // 仅灵动岛启用媒体显示时等待播放器异步推送封面缩略图
                        Duration::from_millis(900)
                    } else if snap.playing {
                        // 播控 / 切歌 / 拖动均由 SMTC 事件实时唤醒，事件就绪时仅作 20s 低频兜底校验
                        if has_session_events {
                            Duration::from_secs(20)
                        } else {
                            Duration::from_secs(4)
                        }
                    } else if snap.active {
                        if has_session_events {
                            Duration::from_secs(60)
                        } else {
                            Duration::from_secs(12)
                        }
                    } else {
                        // 无媒体会话时极低频兜底（新开播放器会由 SessionsChanged 立刻唤醒）
                        if has_mgr_events {
                            Duration::from_secs(120)
                        } else {
                            Duration::from_secs(30)
                        }
                    };
                    publish_media(&app, snap, art);
                    MEDIA_WAKE.wait_timeout_if_unchanged(seen, wait_dur);
                }
                Err(_) => {
                    watched = None;
                    mgr_guard = None;
                    MEDIA_WAKE.wait_timeout_if_unchanged(seen, Duration::from_secs(3));
                }
            }
        }
    }

    pub fn media_control(action: &str, position_ms: Option<i64>) -> AppResult<()> {
        com_init();
        let m = manager().map_err(|e| AppError::msg(e.message()))?;
        let session = pick_active_session(&m).ok_or_else(|| AppError::msg("没有正在播放的媒体"))?;
        let op = match action {
            "toggle" => session.TryTogglePlayPauseAsync(),
            "next" => session.TrySkipNextAsync(),
            "prev" => session.TrySkipPreviousAsync(),
            "seek" => session.TryChangePlaybackPositionAsync(position_ms.unwrap_or(0).max(0) * 10_000),
            _ => return Err(AppError::msg("不认识的媒体操作")),
        }
        .map_err(|e| AppError::msg(e.message()))?;
        let _ = op.join();
        Ok(())
    }

    /* ───────────────────────── 音量与峰值（事件驱动 Core Audio） ───────────────────────── */

    static AUDIO_REBIND: AtomicBool = AtomicBool::new(false);

    struct AudioPair {
        meter: IAudioMeterInformation,
        volume: IAudioEndpointVolume,
    }

    fn open_audio() -> windows::core::Result<AudioPair> {
        // SAFETY: 标准 MMDevice 打开流程，接口由 COM 引用计数管理
        unsafe {
            let devices: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
            let device = devices.GetDefaultAudioEndpoint(eRender, eConsole)?;
            let meter: IAudioMeterInformation = device.Activate(CLSCTX_ALL, None)?;
            let volume: IAudioEndpointVolume = device.Activate(CLSCTX_ALL, None)?;
            Ok(AudioPair { meter, volume })
        }
    }

    #[implement(IAudioEndpointVolumeCallback)]
    struct VolumeCallback {
        app: AppHandle,
        last: Arc<Mutex<Option<(i32, bool)>>>,
    }

    impl IAudioEndpointVolumeCallback_Impl for VolumeCallback_Impl {
        fn OnNotify(&self, pnotify: *mut AUDIO_VOLUME_NOTIFICATION_DATA) -> windows::core::Result<()> {
            if pnotify.is_null() {
                return Ok(());
            }
            // SAFETY: Core Audio 保证回调期间 pnotify 指向有效结构体
            let (level, muted) = unsafe { ((*pnotify).fMasterVolume, (*pnotify).bMuted.as_bool()) };
            let cur = ((level.clamp(0.0, 1.0) * 100.0).round() as i32, muted);
            let payload = VolumePayload { level: cur.0 as f32 / 100.0, muted: cur.1 };
            *LAST_VOLUME.lock() = payload;
            let changed = {
                let mut guard = self.last.lock();
                let diff = guard.is_some_and(|prev| prev != cur);
                *guard = Some(cur);
                diff
            };
            if changed {
                super::super::osd_suppress::note_volume_event();
                let emit_ok = {
                    let st = crate::state::state(&self.app);
                    let s = st.settings.read();
                    s.island.enabled && s.island.show_hud
                };
                if emit_ok {
                    let _ = self.app.emit_to(super::super::WINDOW, events::ISLAND_VOLUME, payload);
                }
            }
            Ok(())
        }
    }

    #[implement(IMMNotificationClient)]
    struct EndpointNotify;

    impl IMMNotificationClient_Impl for EndpointNotify_Impl {
        fn OnDeviceStateChanged(&self, _id: &PCWSTR, _state: DEVICE_STATE) -> windows::core::Result<()> {
            Ok(())
        }

        fn OnDeviceAdded(&self, _id: &PCWSTR) -> windows::core::Result<()> {
            Ok(())
        }

        fn OnDeviceRemoved(&self, _id: &PCWSTR) -> windows::core::Result<()> {
            Ok(())
        }

        fn OnDefaultDeviceChanged(
            &self,
            flow: EDataFlow,
            role: ERole,
            _id: &PCWSTR,
        ) -> windows::core::Result<()> {
            if role == eConsole {
                super::DEFAULT_AUDIO_DEVICE_GEN.fetch_add(1, Ordering::Release);
            }
            if flow == eRender && role == eConsole {
                *super::LAST_OUTPUT_PEAK.lock() = None;
                AUDIO_REBIND.store(true, Ordering::Release);
                AUDIO_WAKE.notify();
            }
            Ok(())
        }

        fn OnPropertyValueChanged(&self, _id: &PCWSTR, _key: &PROPERTYKEY) -> windows::core::Result<()> {
            Ok(())
        }
    }

    struct EnumeratorGuard {
        enumerator: IMMDeviceEnumerator,
        client: IMMNotificationClient,
    }

    impl EnumeratorGuard {
        fn open() -> windows::core::Result<Self> {
            // SAFETY: 注册默认音频设备切换通知，Drop 时配对注销
            unsafe {
                let enumerator: IMMDeviceEnumerator =
                    CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
                let client: IMMNotificationClient = EndpointNotify.into();
                enumerator.RegisterEndpointNotificationCallback(&client)?;
                Ok(Self { enumerator, client })
            }
        }

        fn open_default_pair(&self) -> windows::core::Result<AudioPair> {
            // SAFETY: 从已持有的枚举器取当前默认播放端点
            unsafe {
                let device = self.enumerator.GetDefaultAudioEndpoint(eRender, eConsole)?;
                let meter: IAudioMeterInformation = device.Activate(CLSCTX_ALL, None)?;
                let volume: IAudioEndpointVolume = device.Activate(CLSCTX_ALL, None)?;
                Ok(AudioPair { meter, volume })
            }
        }
    }

    impl Drop for EnumeratorGuard {
        fn drop(&mut self) {
            // SAFETY: 释放前注销回调，防止悬挂 COM 回调
            unsafe {
                let _ = self.enumerator.UnregisterEndpointNotificationCallback(&self.client);
            }
        }
    }

    struct BoundAudio {
        pair: AudioPair,
        callback: IAudioEndpointVolumeCallback,
        device_gen: u64,
    }

    impl BoundAudio {
        fn bind(
            pair: AudioPair,
            device_gen: u64,
            app: &AppHandle,
            last_vol: &Arc<Mutex<Option<(i32, bool)>>>,
        ) -> windows::core::Result<Self> {
            // 先同步一次当前音量基线，避免启动或切换播放设备时误弹音量条
            // SAFETY: 只读查询
            if let (Ok(level), Ok(muted)) =
                unsafe { (pair.volume.GetMasterVolumeLevelScalar(), pair.volume.GetMute()) }
            {
                let cur = ((level.clamp(0.0, 1.0) * 100.0).round() as i32, muted.as_bool());
                *LAST_VOLUME.lock() = VolumePayload { level: cur.0 as f32 / 100.0, muted: cur.1 };
                *last_vol.lock() = Some(cur);
            }
            let callback: IAudioEndpointVolumeCallback =
                VolumeCallback { app: app.clone(), last: Arc::clone(last_vol) }.into();
            // SAFETY: 注册端点音量变化回调，Drop 时配对注销
            unsafe {
                pair.volume.RegisterControlChangeNotify(&callback)?;
            }
            Ok(Self { pair, callback, device_gen })
        }
    }

    impl Drop for BoundAudio {
        fn drop(&mut self) {
            // SAFETY: 释放端点前注销回调
            unsafe {
                let _ = self.pair.volume.UnregisterControlChangeNotify(&self.callback);
            }
        }
    }

    fn audio_loop(app: AppHandle) {
        com_init();
        let mut enum_guard: Option<EnumeratorGuard> = None;
        let mut bound: Option<BoundAudio> = None;
        let last_vol: Arc<Mutex<Option<(i32, bool)>>> = Arc::new(Mutex::new(None));
        let mut was_silent = false;

        loop {
            let seen = AUDIO_WAKE.snapshot();
            let (on, hud) = {
                let st = crate::state::state(&app);
                let s = st.settings.read();
                (s.island.enabled, s.island.show_hud)
            };
            let want_levels = LEVELS_WANTED.load(Ordering::Acquire);
            if !on || (!hud && !want_levels) {
                bound = None;
                enum_guard = None;
                *last_vol.lock() = None;
                was_silent = false;
                AUDIO_WAKE.wait_if_unchanged(seen);
                continue;
            }
            if enum_guard.is_none() {
                enum_guard = EnumeratorGuard::open().ok();
            }
            if AUDIO_REBIND.swap(false, Ordering::AcqRel) {
                bound = None;
            }
            if bound.is_none() {
                let bind_gen = super::default_audio_device_gen();
                let pair = enum_guard
                    .as_ref()
                    .and_then(|g| g.open_default_pair().ok())
                    .or_else(|| open_audio().ok());
                if let Some(p) = pair {
                    bound = BoundAudio::bind(p, bind_gen, &app, &last_vol).ok();
                }
            }
            if bound.is_none() {
                // 无可用音频输出设备时低频重试（或插入耳机触发 OnDefaultDeviceChanged 立刻唤醒）
                AUDIO_WAKE.wait_timeout_if_unchanged(seen, Duration::from_secs(5));
                continue;
            }
            if want_levels {
                if let Some(b) = bound.as_ref() {
                    // SAFETY: 只读查询当前峰值
                    match unsafe { b.pair.meter.GetPeakValue() } {
                        Ok(peak) => {
                            if peak.is_finite() {
                                *super::LAST_OUTPUT_PEAK.lock() =
                                    Some((std::time::Instant::now(), b.device_gen, peak));
                            }
                            if peak < 0.008 {
                                if !was_silent {
                                    was_silent = true;
                                    let _ = app.emit_to(
                                        super::super::WINDOW,
                                        events::ISLAND_AUDIO_LEVEL,
                                        AudioLevelPayload { peak: 0.0 },
                                    );
                                }
                            } else {
                                was_silent = false;
                                let _ = app.emit_to(
                                    super::super::WINDOW,
                                    events::ISLAND_AUDIO_LEVEL,
                                    AudioLevelPayload { peak },
                                );
                            }
                        }
                        Err(_) => {
                            bound = None;
                            AUDIO_REBIND.store(true, Ordering::Release);
                        }
                    }
                }
                // CSS 声波过渡本身为 80ms linear，66ms (~15Hz) 采样足够丝滑且降低 40% IPC 频率
                AUDIO_WAKE.wait_timeout_if_unchanged(seen, Duration::from_millis(66));
            } else {
                was_silent = false;
                // 非声波时段完全休眠（0 轮询唤醒）；硬件音量键由 VolumeCallback <1ms 推送
                AUDIO_WAKE.wait_if_unchanged(seen);
            }
        }
    }

    pub fn set_volume(level: Option<f32>, muted: Option<bool>) -> AppResult<VolumePayload> {
        com_init();
        let pair = open_audio().map_err(|e| AppError::msg(e.message()))?;
        // SAFETY: 默认播放设备上的标准 Core Audio 写操作
        unsafe {
            if let Some(lv) = level {
                let clamped = lv.clamp(0.0, 1.0);
                pair.volume
                    .SetMasterVolumeLevelScalar(clamped, std::ptr::null())
                    .map_err(|e| AppError::msg(e.message()))?;
                if clamped > 0.01 && muted.is_none() {
                    let _ = pair.volume.SetMute(false, std::ptr::null());
                }
            }
            if let Some(m) = muted {
                pair.volume
                    .SetMute(m, std::ptr::null())
                    .map_err(|e| AppError::msg(e.message()))?;
            }
            let cur_level = pair.volume.GetMasterVolumeLevelScalar().unwrap_or(0.5);
            let cur_muted = pair.volume.GetMute().map(|b| b.as_bool()).unwrap_or(false);
            let payload = VolumePayload { level: (cur_level * 100.0).round() / 100.0, muted: cur_muted };
            *LAST_VOLUME.lock() = payload;
            Ok(payload)
        }
    }

    pub fn adjust_volume_step(app: &AppHandle, steps: i32) {
        com_init();
        let Ok(pair) = open_audio() else {
            return;
        };
        // SAFETY: 默认播放设备上的标准 Core Audio 读写操作
        unsafe {
            let cur_level = pair.volume.GetMasterVolumeLevelScalar().unwrap_or(0.5);
            let cur_muted = pair.volume.GetMute().map(|b| b.as_bool()).unwrap_or(false);
            let cur_pct = (cur_level.clamp(0.0, 1.0) * 100.0).round() as i32;
            let next_pct = super::super::osd_suppress::step_volume_pct(cur_pct, steps);
            let next_level = next_pct as f32 / 100.0;

            if cur_muted {
                let _ = pair.volume.SetMute(false, std::ptr::null());
            }
            if next_pct != cur_pct {
                let _ = pair.volume.SetMasterVolumeLevelScalar(next_level, std::ptr::null());
            } else if !cur_muted {
                // 已经 0% 或 100% 时 Core Audio 不会触发 OnNotify，手动推送一次让灵动岛音量条给用户即时反馈
                let payload = VolumePayload { level: next_level, muted: false };
                *LAST_VOLUME.lock() = payload;
                let _ = app.emit_to(super::super::WINDOW, events::ISLAND_VOLUME, payload);
            }
        }
    }

    pub fn toggle_mute(app: &AppHandle) {
        com_init();
        let Ok(pair) = open_audio() else {
            return;
        };
        // SAFETY: 默认播放设备上的标准 Core Audio 读写操作
        unsafe {
            let cur_muted = pair.volume.GetMute().map(|b| b.as_bool()).unwrap_or(false);
            if pair.volume.SetMute(!cur_muted, std::ptr::null()).is_err() {
                let cur_level = pair.volume.GetMasterVolumeLevelScalar().unwrap_or(0.5);
                let payload = VolumePayload { level: (cur_level * 100.0).round() / 100.0, muted: cur_muted };
                let _ = app.emit_to(super::super::WINDOW, events::ISLAND_VOLUME, payload);
            }
        }
    }

    /* ───────────────────────── 系统状态与电源 ───────────────────────── */

    fn filetime_u64(ft: FILETIME) -> u64 {
        (u64::from(ft.dwHighDateTime) << 32) | u64::from(ft.dwLowDateTime)
    }

    fn read_cpu_times() -> Option<(u64, u64, u64)> {
        let mut idle = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        // SAFETY: 标准只读 Win32 调用，三个指针均指向栈上有效变量
        unsafe { GetSystemTimes(Some(&mut idle), Some(&mut kernel), Some(&mut user)).ok()? };
        Some((filetime_u64(idle), filetime_u64(kernel), filetime_u64(user)))
    }

    fn read_memory() -> (f32, u64, u64) {
        let mut ms = MEMORYSTATUSEX {
            dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
            ..Default::default()
        };
        // SAFETY: dwLength 已正确初始化
        let ok = unsafe { GlobalMemoryStatusEx(&mut ms).is_ok() };
        if !ok || ms.ullTotalPhys == 0 {
            return (0.0, 0, 0);
        }
        let total_mb = ms.ullTotalPhys / (1024 * 1024);
        let used_mb = ms.ullTotalPhys.saturating_sub(ms.ullAvailPhys) / (1024 * 1024);
        let pct = (used_mb as f64 / total_mb.max(1) as f64 * 100.0) as f32;
        (pct.clamp(0.0, 100.0), used_mb, total_mb)
    }

    fn read_power() -> (bool, Option<u8>, bool) {
        let mut sps = SYSTEM_POWER_STATUS::default();
        // SAFETY: 栈上结构体只读填充
        let ok = unsafe { GetSystemPowerStatus(&mut sps).is_ok() };
        if !ok {
            return (false, None, true);
        }
        let has_battery = sps.BatteryFlag != 128 && sps.BatteryFlag != 255 && sps.BatteryLifePercent <= 100;
        let charging = sps.ACLineStatus == 1;
        let pct = has_battery.then_some(sps.BatteryLifePercent);
        (has_battery, pct, charging)
    }

    fn open_mic_volume() -> windows::core::Result<IAudioEndpointVolume> {
        // SAFETY: 经标准 Core Audio 接口获取系统默认录音设备的音量控制
        unsafe {
            let devices: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
            let device = devices.GetDefaultAudioEndpoint(eCapture, eConsole)?;
            device.Activate(CLSCTX_ALL, None)
        }
    }

    fn read_mic_mute() -> Option<bool> {
        com_init();
        let vol = open_mic_volume().ok()?;
        // SAFETY: 只读静音查询
        unsafe { vol.GetMute().ok().map(|b| b.as_bool()) }
    }

    pub fn set_mic_mute(muted: bool) -> AppResult<bool> {
        com_init();
        let vol = open_mic_volume().map_err(|_| AppError::msg("未检测到可用的麦克风设备"))?;
        // SAFETY: 默认录音设备静音写入与回读
        unsafe {
            vol.SetMute(muted, std::ptr::null())
                .map_err(|e| AppError::msg(e.message()))?;
            Ok(vol.GetMute().map(|b| b.as_bool()).unwrap_or(muted))
        }
    }

    fn read_net_bytes() -> Option<(u64, u64)> {
        let mut table: *mut MIB_IF_TABLE2 = std::ptr::null_mut();
        // SAFETY: 标准只读网络接口查询，随后立即释放
        let status = unsafe { GetIfTable2(&mut table) };
        if status.is_err() || table.is_null() {
            return None;
        }
        let mut rx: u64 = 0;
        let mut tx: u64 = 0;
        // SAFETY: GetIfTable2 成功且 table 非空，NumEntries 表示 Table 有效元素数
        unsafe {
            let count = (*table).NumEntries as usize;
            let first = (*table).Table.as_ptr();
            for i in 0..count {
                let row = &*first.add(i);
                // 跳过未连线接口、回环(24)、隧道(131)以及虚拟过滤驱动（防止双计流量）
                if row.OperStatus != IfOperStatusUp || row.Type == 24 || row.Type == 131 {
                    continue;
                }
                if (row.InterfaceAndOperStatusFlags._bitfield & 0x02) != 0 {
                    continue;
                }
                rx = rx.saturating_add(row.InOctets);
                tx = tx.saturating_add(row.OutOctets);
            }
            FreeMibTable(table as *const _);
        }
        Some((rx, tx))
    }

    pub fn read_system_once() -> SystemSnapshot {
        let (mem_pct, mem_used_mb, mem_total_mb) = read_memory();
        let (has_battery, battery_pct, charging) = read_power();
        // SAFETY: GetTickCount64 无前置条件
        let uptime_secs = unsafe { GetTickCount64() } / 1000;
        let vol = *LAST_VOLUME.lock();
        SystemSnapshot {
            cpu_pct: 0.0,
            mem_pct,
            mem_used_mb,
            mem_total_mb,
            has_battery,
            battery_pct,
            charging,
            uptime_secs,
            volume: vol.level,
            muted: vol.muted,
            net_down_bps: 0,
            net_up_bps: 0,
            mic_muted: read_mic_mute(),
            keep_awake: KEEP_AWAKE.load(Ordering::Relaxed),
        }
    }

    fn sync_keep_awake(applied: &mut bool, desired: bool) {
        if *applied == desired {
            return;
        }
        // SAFETY: SetThreadExecutionState 仅作用于当前常驻线程的防休眠标志
        unsafe {
            let flags = if desired {
                ES_CONTINUOUS | ES_DISPLAY_REQUIRED | ES_SYSTEM_REQUIRED
            } else {
                ES_CONTINUOUS
            };
            let _ = SetThreadExecutionState(flags);
        }
        *applied = desired;
    }

    fn system_loop(app: AppHandle) {
        com_init();
        let mut prev_cpu: Option<(u64, u64, u64)> = None;
        let mut prev_net: Option<(u64, u64, Instant)> = None;
        let mut applied_awake = false;
        loop {
            let seen = SYSTEM_WAKE.snapshot();
            let is_on = enabled(&app);
            if !is_on {
                if applied_awake {
                    KEEP_AWAKE.store(false, Ordering::Relaxed);
                    sync_keep_awake(&mut applied_awake, false);
                }
                prev_cpu = None;
                prev_net = None;
                SYSTEM_WAKE.wait_if_unchanged(seen);
                continue;
            }
            // 防息屏（咖啡杯）在灵动岛启用期间始终由本常驻线程维系
            sync_keep_awake(&mut applied_awake, KEEP_AWAKE.load(Ordering::Relaxed));

            if !SYSTEM_WANTED.load(Ordering::Acquire) {
                prev_cpu = None;
                prev_net = None;
                SYSTEM_WAKE.wait_if_unchanged(seen);
                continue;
            }
            let cur_cpu = read_cpu_times();
            let cpu_pct = match (prev_cpu, cur_cpu) {
                (Some((pi, pk, pu)), Some((ci, ck, cu))) => {
                    let idle = ci.saturating_sub(pi);
                    let total = ck.saturating_sub(pk).saturating_add(cu.saturating_sub(pu));
                    if total > 0 {
                        ((1.0 - idle as f64 / total as f64) * 100.0).clamp(0.0, 100.0) as f32
                    } else {
                        0.0
                    }
                }
                _ => 0.0,
            };
            prev_cpu = cur_cpu;

            let now = Instant::now();
            let cur_net = read_net_bytes();
            let (net_down_bps, net_up_bps) = match (prev_net, cur_net) {
                (Some((prx, ptx, pat)), Some((crx, ctx))) => {
                    let secs = now.saturating_duration_since(pat).as_secs_f64();
                    if secs >= 0.2 {
                        (
                            ((crx.saturating_sub(prx)) as f64 / secs) as u64,
                            ((ctx.saturating_sub(ptx)) as f64 / secs) as u64,
                        )
                    } else {
                        (0, 0)
                    }
                }
                _ => (0, 0),
            };
            prev_net = cur_net.map(|(rx, tx)| (rx, tx, now));

            let mut snap = read_system_once();
            snap.cpu_pct = cpu_pct;
            snap.net_down_bps = net_down_bps;
            snap.net_up_bps = net_up_bps;
            let _ = app.emit_to(super::super::WINDOW, events::ISLAND_SYSTEM, &snap);
            SYSTEM_WAKE.wait_timeout_if_unchanged(seen, Duration::from_millis(1000));
        }
    }

    /* ───────────────────────── 蓝牙设备 ───────────────────────── */

    const BT_CLASSIC: &str = "{e0cbf06c-cd8b-4647-bb8a-263b43f0f974}";
    const BT_LE: &str = "{bb7bb05e-5972-42b5-94fc-76eaa7084d49}";
    const BATTERY_KEY: &str = "{104EA319-6EE2-4701-BD47-8DDBF425BBE5} 2";

    struct Endpoint {
        name: String,
        container: String,
        kind: &'static str,
    }

    fn prop_value(info: &DeviceInformation, key: &str) -> Option<IPropertyValue> {
        let v = info.Properties().ok()?.Lookup(&HSTRING::from(key)).ok()?;
        v.cast::<IPropertyValue>().ok()
    }

    fn classify(name: &str, major: Option<u8>, minor: Option<u8>) -> &'static str {
        match (major, minor) {
            (Some(4), Some(m)) if m == 5 || m == 4 => return "speaker",
            (Some(4), _) => return "headphones",
            (Some(5), Some(m)) if m & 0x10 != 0 => return "keyboard",
            (Some(5), Some(m)) if m & 0x20 != 0 => return "mouse",
            (Some(5), Some(m)) if m & 0x0F == 1 || m & 0x0F == 2 => return "gamepad",
            (Some(2), _) => return "phone",
            (Some(1), _) => return "computer",
            _ => {}
        }
        let n = name.to_lowercase();
        let has = |keys: &[&str]| keys.iter().any(|k| n.contains(k));
        if has(&["airpods", "buds", "headphone", "headset", "earphone", "耳机", "wh-", "wf-", "beats", "freebuds"]) {
            "headphones"
        } else if has(&["keyboard", "键盘", "keys", "kb"]) {
            "keyboard"
        } else if has(&["mouse", "鼠标", "mx master", "mx anywhere", "trackpad"]) {
            "mouse"
        } else if has(&["controller", "gamepad", "xbox", "dualsense", "手柄", "joy-con", "pro controller"]) {
            "gamepad"
        } else if has(&["speaker", "音箱", "soundbar", "jbl", "homepod"]) {
            "speaker"
        } else if has(&["iphone", "android", "phone", "手机", "pixel", "galaxy"]) {
            "phone"
        } else {
            "other"
        }
    }

    fn list_connected() -> windows::core::Result<HashMap<String, Endpoint>> {
        let aqs = HSTRING::from(format!(
            "(System.Devices.Aep.ProtocolId:=\"{BT_CLASSIC}\" OR System.Devices.Aep.ProtocolId:=\"{BT_LE}\") AND System.Devices.Aep.IsConnected:=System.StructuredQueryType.Boolean#True"
        ));
        let props: IIterable<HSTRING> = IIterable::from(vec![
            HSTRING::from("System.Devices.Aep.ContainerId"),
            HSTRING::from("System.Devices.Aep.Bluetooth.Cod.Major"),
            HSTRING::from("System.Devices.Aep.Bluetooth.Cod.Minor"),
        ]);
        let list = DeviceInformation::FindAllAsyncWithKindAqsFilterAndAdditionalProperties(
            &aqs,
            &props,
            DeviceInformationKind::AssociationEndpoint,
        )?
        .join()?;
        let mut out: HashMap<String, Endpoint> = HashMap::new();
        for i in 0..list.Size()? {
            let info = list.GetAt(i)?;
            let name = info.Name().map(|s| s.to_string_lossy()).unwrap_or_default();
            if name.trim().is_empty() {
                continue;
            }
            let container = prop_value(&info, "System.Devices.Aep.ContainerId")
                .and_then(|v| v.GetGuid().ok())
                .map(|g| format!("{{{g:?}}}"))
                .unwrap_or_else(|| info.Id().map(|s| s.to_string_lossy()).unwrap_or_default());
            let major = prop_value(&info, "System.Devices.Aep.Bluetooth.Cod.Major").and_then(|v| v.GetUInt8().ok());
            let minor = prop_value(&info, "System.Devices.Aep.Bluetooth.Cod.Minor").and_then(|v| v.GetUInt8().ok());
            let kind = classify(&name, major, minor);
            // 同一台设备的经典蓝牙与低功耗两个端点共用一个容器 ID，只算一次
            out.entry(container.clone()).or_insert(Endpoint { name, container, kind });
        }
        Ok(out)
    }

    fn battery_for(container: &str) -> Option<u8> {
        if !container.starts_with('{') {
            return None;
        }
        let aqs = HSTRING::from(format!("System.Devices.ContainerId:=\"{container}\""));
        let props: IIterable<HSTRING> = IIterable::from(vec![HSTRING::from(BATTERY_KEY)]);
        let list = DeviceInformation::FindAllAsyncWithKindAqsFilterAndAdditionalProperties(
            &aqs,
            &props,
            DeviceInformationKind::Device,
        )
        .ok()?
        .join()
        .ok()?;
        for i in 0..list.Size().ok()? {
            let Ok(info) = list.GetAt(i) else { continue };
            if let Some(v) = prop_value(&info, BATTERY_KEY).and_then(|v| v.GetUInt8().ok()) {
                if v <= 100 {
                    return Some(v);
                }
            }
        }
        None
    }

    static DEVICES_DIRTY: AtomicBool = AtomicBool::new(false);
    static DEVICES_ENUM_DONE: AtomicBool = AtomicBool::new(false);

    struct BtWatcherGuard {
        watcher: DeviceWatcher,
    }

    impl BtWatcherGuard {
        fn start() -> windows::core::Result<Self> {
            DEVICES_ENUM_DONE.store(false, Ordering::Release);
            let aqs = HSTRING::from(format!(
                "(System.Devices.Aep.ProtocolId:=\"{BT_CLASSIC}\" OR System.Devices.Aep.ProtocolId:=\"{BT_LE}\") AND System.Devices.Aep.IsConnected:=System.StructuredQueryType.Boolean#True"
            ));
            let props: IIterable<HSTRING> = IIterable::from(vec![
                HSTRING::from("System.Devices.Aep.ContainerId"),
                HSTRING::from("System.Devices.Aep.Bluetooth.Cod.Major"),
                HSTRING::from("System.Devices.Aep.Bluetooth.Cod.Minor"),
            ]);
            let watcher = DeviceInformation::CreateWatcherWithKindAqsFilterAndAdditionalProperties(
                &aqs,
                &props,
                DeviceInformationKind::AssociationEndpoint,
            )?;
            let _ = watcher.Added(&TypedEventHandler::new(|_, _| {
                if DEVICES_ENUM_DONE.load(Ordering::Acquire) {
                    DEVICES_DIRTY.store(true, Ordering::Release);
                    DEVICE_WAKE.notify();
                }
                Ok(())
            }));
            let _ = watcher.Removed(&TypedEventHandler::new(|_, _| {
                if DEVICES_ENUM_DONE.load(Ordering::Acquire) {
                    DEVICES_DIRTY.store(true, Ordering::Release);
                    DEVICE_WAKE.notify();
                }
                Ok(())
            }));
            let _ = watcher.Updated(&TypedEventHandler::new(|_, _| {
                if DEVICES_ENUM_DONE.load(Ordering::Acquire) {
                    DEVICES_DIRTY.store(true, Ordering::Release);
                    DEVICE_WAKE.notify();
                }
                Ok(())
            }));
            let _ = watcher.EnumerationCompleted(&TypedEventHandler::new(|_, _| {
                DEVICES_ENUM_DONE.store(true, Ordering::Release);
                Ok(())
            }));
            watcher.Start()?;
            Ok(Self { watcher })
        }
    }

    impl Drop for BtWatcherGuard {
        fn drop(&mut self) {
            let _ = self.watcher.Stop();
        }
    }

    fn diff_and_emit_devices(
        app: &AppHandle,
        known: &mut Option<HashMap<String, Endpoint>>,
    ) {
        let Ok(now) = list_connected() else {
            return;
        };
        let mut any_changed = false;
        if let Some(prev) = known.as_ref() {
            for (id, ep) in &now {
                if !prev.contains_key(id) {
                    any_changed = true;
                    let _ = app.emit_to(
                        super::super::WINDOW,
                        events::ISLAND_DEVICE,
                        DevicePayload {
                            name: ep.name.clone(),
                            kind: ep.kind,
                            connected: true,
                            battery: battery_for(&ep.container),
                        },
                    );
                }
            }
            for (id, ep) in prev {
                if !now.contains_key(id) {
                    any_changed = true;
                    let _ = app.emit_to(
                        super::super::WINDOW,
                        events::ISLAND_DEVICE,
                        DevicePayload {
                            name: ep.name.clone(),
                            kind: ep.kind,
                            connected: false,
                            battery: None,
                        },
                    );
                }
            }
        }
        if any_changed {
            super::super::controls::invalidate_cache();
        }
        *known = Some(now);
    }

    fn device_loop(app: AppHandle) {
        com_init();
        let mut watcher: Option<BtWatcherGuard> = None;
        let mut known: Option<HashMap<String, Endpoint>> = None;
        let mut last_power: Option<(bool, u8)> = None;
        loop {
            let seen = DEVICE_WAKE.snapshot();
            let on = {
                let st = crate::state::state(&app);
                let s = st.settings.read();
                s.island.enabled && s.island.show_hud
            };
            if !on {
                watcher = None;
                known = None;
                last_power = None;
                DEVICES_DIRTY.store(false, Ordering::Release);
                DEVICE_WAKE.wait_if_unchanged(seen);
                continue;
            }
            if watcher.is_none() {
                known = list_connected().ok();
                watcher = BtWatcherGuard::start().ok();
            }
            // 仅在 WinRT DeviceWatcher 通知实际发生连接/断开变化时才查询蓝牙端点（闲置 0 次 WinRT 枚举）
            if DEVICES_DIRTY.swap(false, Ordering::AcqRel) {
                // 经典蓝牙与 BLE 双端点常在 100~200ms 内连续触发，短暂合并去抖
                std::thread::sleep(Duration::from_millis(220));
                DEVICES_DIRTY.store(false, Ordering::Release);
                diff_and_emit_devices(&app, &mut known);
            } else if watcher.is_none() {
                // 极少数精简系统无法建 DeviceWatcher 时的低频兜底
                diff_and_emit_devices(&app, &mut known);
            }

            // 顺手监测笔记本电源接入 / 拔出与低电量（单次 syscall <1μs；台式机无电池则永久休眠零唤醒）
            let (has_bat, bat_pct, charging) = read_power();
            if has_bat {
                if let Some(pct) = bat_pct {
                    if let Some((prev_chg, prev_pct)) = last_power {
                        let plugged_change = prev_chg != charging;
                        let crossed_low =
                            !charging && ((prev_pct > 20 && pct <= 20) || (prev_pct > 10 && pct <= 10));
                        if plugged_change || crossed_low {
                            let _ = app.emit_to(
                                super::super::WINDOW,
                                events::ISLAND_POWER,
                                PowerPayload { charging, battery_pct: pct, low_battery: !charging && pct <= 20 },
                            );
                        }
                    }
                    last_power = Some((charging, pct));
                }
                DEVICE_WAKE.wait_timeout_if_unchanged(seen, Duration::from_secs(5));
            } else {
                last_power = None;
                if watcher.is_some() {
                    DEVICE_WAKE.wait_if_unchanged(seen);
                } else {
                    DEVICE_WAKE.wait_timeout_if_unchanged(seen, Duration::from_secs(10));
                }
            }
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use tauri::AppHandle;

    use super::{SystemSnapshot, VolumePayload};
    use crate::error::{AppError, AppResult};

    pub fn spawn(_app: &AppHandle) {}

    pub fn media_control(_action: &str, _position_ms: Option<i64>) -> AppResult<()> {
        Err(AppError::msg("这个平台暂不支持媒体控制"))
    }

    pub fn read_system_once() -> SystemSnapshot {
        SystemSnapshot::default()
    }

    pub fn set_volume(_level: Option<f32>, _muted: Option<bool>) -> AppResult<VolumePayload> {
        Err(AppError::msg("这个平台暂不支持音量调节"))
    }

    pub fn adjust_volume_step(_app: &AppHandle, _steps: i32) {}

    pub fn toggle_mute(_app: &AppHandle) {}

    pub fn set_mic_mute(_muted: bool) -> AppResult<bool> {
        Err(AppError::msg("这个平台暂不支持麦克风静音控制"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn p2_2_recent_output_audio_peak_rejects_stale_device_generation() {
        let gen0 = default_audio_device_gen();
        *LAST_OUTPUT_PEAK.lock() = Some((std::time::Instant::now(), gen0, 0.42));
        assert_eq!(recent_output_audio_peak(Duration::from_secs(1)), Some(0.42));

        // 默认播放设备热切换推进代次后，即使缓存时间戳仍在 500ms 内也必须立刻拒绝旧设备峰值
        DEFAULT_AUDIO_DEVICE_GEN.fetch_add(1, Ordering::Release);
        assert_eq!(recent_output_audio_peak(Duration::from_secs(1)), None);

        // 新设备代次写入的新峰值恢复可读
        let gen1 = default_audio_device_gen();
        *LAST_OUTPUT_PEAK.lock() = Some((std::time::Instant::now(), gen1, 0.75));
        assert_eq!(recent_output_audio_peak(Duration::from_secs(1)), Some(0.75));
        *LAST_OUTPUT_PEAK.lock() = None;
    }
}
