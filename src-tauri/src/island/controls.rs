//! 灵动岛「命令中心」原生系统控制后端：
//! - Wi-Fi：WinRT Radio 开关 + 原生 Win32 WLAN API 扫描 / 列表 / 连接（含密码）/ 断开 / 忘记 / ACM 实时通知；
//! - 蓝牙：WinRT Radio 开关 + 已配对设备列表（类型 / 连接态 / 电量）+ 音频设备一键连断（IKsControl）；
//! - 勿扰模式：读取 Windows 专注助手（WNF）与全局通知总开关，一键写入全局通知抑制并同步系统状态；
//! - 屏幕亮度：独立合帧后台线程，笔记本内置屏走 COM WMI（零子进程），外接显示器走 DXVA2 DDC/CI；
//! - 节电模式与系统快捷页：WinRT PowerManager 状态 + `ms-settings:*` 与 `Win+N` 通知中心直达。
//!
//! 无线与亮度底层 Win32/WinRT 实现参考自 Bloom（https://github.com/little-systems/bloom ，GPL-3.0）。

use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::Serialize;
use tauri::AppHandle;

use crate::error::AppResult;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlsSnapshot {
    pub wifi_enabled: bool,
    pub wifi_connected: bool,
    pub wifi_ssid: Option<String>,
    pub bluetooth_enabled: bool,
    pub bluetooth_connected_names: Vec<String>,
    pub dnd_enabled: bool,
    pub battery_saver: bool,
    pub brightness: u8,
    pub brightness_supported: bool,
    pub volume: f32,
    pub muted: bool,
    pub mic_muted: Option<bool>,
    pub keep_awake: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WifiNetwork {
    pub ssid: String,
    /// 信号强度 0..=100
    pub signal: u32,
    /// "open" | "wep" | "wpa" | "wpa2" | "wpa3" | "owe" | "enterprise" | "other"
    pub security: &'static str,
    pub connected: bool,
    /// 系统已有保存配置文件，连接时无需再输密码
    pub saved: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WifiNetworkList {
    pub networks: Vec<WifiNetwork>,
    /// Windows 11 24H2 起若桌面应用位置权限关闭，WLAN 扫描列表会被拒绝访问
    pub location_denied: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BtDevice {
    pub id: String,
    pub name: String,
    /// "audio" | "phone" | "computer" | "keyboard" | "mouse" | "gamepad" | "wearable" | "other"
    pub kind: &'static str,
    pub connected: bool,
    pub battery: Option<u8>,
    /// 音频类蓝牙设备支持通过驱动滤镜一键重连/断开
    pub can_connect: bool,
}

static STARTED: AtomicBool = AtomicBool::new(false);
static LAST_BRIGHTNESS: AtomicU8 = AtomicU8::new(75);
static DND_CACHED: AtomicBool = AtomicBool::new(false);
static CACHED_SNAPSHOT: Mutex<Option<(ControlsSnapshot, Instant)>> = Mutex::new(None);
#[cfg(windows)]
static CACHED_BRIGHTNESS: Mutex<Option<(u8, bool, Instant)>> = Mutex::new(None);

const SNAPSHOT_TTL: Duration = Duration::from_secs(15);
#[cfg(windows)]
const BRIGHTNESS_TTL: Duration = Duration::from_secs(60);

/// 无线或蓝牙连接状态变更时主动失效快照缓存，确保下次拉取立刻反映最新状态。
pub fn invalidate_cache() {
    *CACHED_SNAPSHOT.lock() = None;
}

pub fn start(app: &AppHandle) {
    if STARTED
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    imp::start(app);
}

pub fn get_snapshot(force: bool) -> ControlsSnapshot {
    if !force {
        if let Some((mut snap, at)) = CACHED_SNAPSHOT.lock().clone() {
            if at.elapsed() < SNAPSHOT_TTL {
                let (vol, muted, awake) = crate::island::live::fast_volume_and_awake();
                snap.volume = vol;
                snap.muted = muted;
                snap.keep_awake = awake;
                snap.brightness = LAST_BRIGHTNESS.load(Ordering::Relaxed);
                return snap;
            }
        }
    }
    let fresh = imp::get_snapshot(force);
    *CACHED_SNAPSHOT.lock() = Some((fresh.clone(), Instant::now()));
    fresh
}

pub fn set_wifi_enabled(enabled: bool) -> AppResult<bool> {
    let res = imp::set_wifi_enabled(enabled);
    invalidate_cache();
    res
}

pub fn wifi_list() -> AppResult<WifiNetworkList> {
    imp::wifi_list()
}

pub fn wifi_scan() -> AppResult<()> {
    imp::wifi_scan()
}

pub fn wifi_connect(ssid: &str, password: Option<&str>) -> AppResult<()> {
    let res = imp::wifi_connect(ssid, password);
    invalidate_cache();
    res
}

pub fn wifi_disconnect() -> AppResult<()> {
    let res = imp::wifi_disconnect();
    invalidate_cache();
    res
}

pub fn wifi_forget(ssid: &str) -> AppResult<()> {
    imp::wifi_forget(ssid)
}

pub fn set_bluetooth_enabled(enabled: bool) -> AppResult<bool> {
    let res = imp::set_bluetooth_enabled(enabled);
    invalidate_cache();
    res
}

pub fn bluetooth_list() -> AppResult<Vec<BtDevice>> {
    imp::bluetooth_list()
}

pub fn bluetooth_set_connected(id: &str, connected: bool) -> AppResult<()> {
    let res = imp::bluetooth_set_connected(id, connected);
    invalidate_cache();
    res
}

pub fn set_dnd_enabled(enabled: bool) -> AppResult<bool> {
    let actual = imp::set_dnd_enabled(enabled)?;
    DND_CACHED.store(actual, Ordering::Relaxed);
    if let Some((snap, _)) = CACHED_SNAPSHOT.lock().as_mut() {
        snap.dnd_enabled = actual;
    }
    Ok(actual)
}

pub fn set_brightness(brightness: u8) -> u8 {
    let clamped = brightness.min(100);
    LAST_BRIGHTNESS.store(clamped, Ordering::Relaxed);
    #[cfg(windows)]
    {
        *CACHED_BRIGHTNESS.lock() = Some((clamped, true, Instant::now()));
    }
    if let Some((snap, _)) = CACHED_SNAPSHOT.lock().as_mut() {
        snap.brightness = clamped;
    }
    imp::set_brightness(clamped);
    clamped
}

pub fn open_system_page(page: &str) -> AppResult<()> {
    imp::open_system_page(page)
}

/// 纯函数：将 DDC/CI 显示器的 (min, cur, max) 归一化到 0..=100。
fn normalize_ddc_brightness(min: u32, cur: u32, max: u32) -> Option<u8> {
    if max <= min {
        return None;
    }
    let clamped = cur.clamp(min, max);
    let pct = (((clamped - min) as f64 / (max - min) as f64) * 100.0).round() as u32;
    Some(pct.min(100) as u8)
}

fn security_label(auth: i32, secured: bool) -> &'static str {
    match auth {
        1 if !secured => "open",
        1 | 2 => "wep",
        4 => "wpa",
        7 => "wpa2",
        9 => "wpa3",
        10 => "owe",
        3 | 6 | 8 | 11 => "enterprise",
        _ => "other",
    }
}

fn valid_passphrase(key: &str) -> bool {
    let len = key.chars().count();
    (8..=63).contains(&len) || (len == 64 && key.chars().all(|c| c.is_ascii_hexdigit()))
}

fn escape_xml(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for c in value.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(c),
        }
    }
    out
}

fn profile_xml(name: &str, ssid: &[u8], security: &str, tkip: bool, key: Option<&str>) -> String {
    let hex: String = ssid.iter().map(|b| format!("{b:02X}")).collect();
    let (auth, encryption) = match security {
        "wpa" => ("WPAPSK", if tkip { "TKIP" } else { "AES" }),
        "wpa2" => ("WPA2PSK", if tkip { "TKIP" } else { "AES" }),
        "wpa3" => ("WPA3SAE", "AES"),
        _ => ("open", "none"),
    };
    let transition = if auth == "WPA3SAE" {
        r#"<transitionMode xmlns="http://www.microsoft.com/networking/WLAN/profile/v4">true</transitionMode>"#
    } else {
        ""
    };
    let shared_key = match key {
        Some(k) => format!(
            "<sharedKey><keyType>passPhrase</keyType><protected>false</protected><keyMaterial>{}</keyMaterial></sharedKey>",
            escape_xml(k)
        ),
        None => String::new(),
    };
    format!(
        r#"<?xml version="1.0"?><WLANProfile xmlns="http://www.microsoft.com/networking/WLAN/profile/v1"><name>{name}</name><SSIDConfig><SSID><hex>{hex}</hex><name>{name}</name></SSID></SSIDConfig><connectionType>ESS</connectionType><connectionMode>auto</connectionMode><MSM><security><authEncryption><authentication>{auth}</authentication><encryption>{encryption}</encryption><useOneX>false</useOneX>{transition}</authEncryption>{shared_key}</security></MSM></WLANProfile>"#,
        name = escape_xml(name),
    )
}

#[cfg(windows)]
mod imp {
    use std::collections::HashMap;
    use std::sync::atomic::Ordering;
    use std::sync::mpsc::{self, Sender};
    use std::sync::OnceLock;
    use std::time::{Duration, Instant};

    use parking_lot::Mutex;
    use tauri::{AppHandle, Emitter};
    use windows::core::{BOOL, BSTR, GUID, HSTRING, Interface, PCWSTR, PWSTR};
    use windows::Devices::Bluetooth::{BluetoothDevice, BluetoothLEDevice};
    use windows::Devices::Enumeration::{DeviceInformation, DeviceInformationKind};
    use windows::Devices::Radios::{Radio, RadioKind, RadioState};
    use windows::Foundation::IReference;
    use windows::System::Power::{EnergySaverStatus, PowerManager};
    use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_ContainerId;
    use windows::Win32::Foundation::{ERROR_ACCESS_DENIED, HANDLE, LPARAM, RECT, WPARAM};
    use windows::Win32::Graphics::Gdi::{EnumDisplayMonitors, HDC, HMONITOR};
    use windows::Win32::Media::Audio::{
        eAll, IDeviceTopology, IMMDeviceEnumerator, MMDeviceEnumerator, DEVICE_STATE,
        DEVICE_STATE_ACTIVE, DEVICE_STATE_UNPLUGGED,
    };
    use windows::Win32::Media::KernelStreaming::{
        IKsControl, KSIDENTIFIER, KSIDENTIFIER_0, KSIDENTIFIER_0_0, KSPROPERTY_ONESHOT_DISCONNECT,
        KSPROPERTY_ONESHOT_RECONNECT, KSPROPERTY_TYPE_GET, KSPROPSETID_BtAudio,
    };
    use windows::Win32::NetworkManagement::WiFi::{
        dot11_BSS_type_infrastructure, wlan_connection_mode_profile,
        wlan_intf_opcode_current_connection, wlan_notification_acm_connection_attempt_fail,
        wlan_notification_acm_connection_complete, wlan_notification_acm_disconnected,
        wlan_notification_acm_interface_arrival, wlan_notification_acm_interface_removal,
        wlan_notification_acm_profile_change, wlan_notification_acm_scan_complete,
        wlan_notification_acm_scan_fail, wlan_notification_acm_scan_list_refresh, WlanCloseHandle,
        WlanConnect, WlanDeleteProfile, WlanDisconnect, WlanEnumInterfaces, WlanFreeMemory,
        WlanGetAvailableNetworkList, WlanGetProfile, WlanOpenHandle, WlanQueryInterface,
        WlanRegisterNotification, WlanScan, WlanSetProfile, DOT11_CIPHER_ALGO_TKIP, DOT11_SSID,
        L2_NOTIFICATION_DATA, WLAN_AVAILABLE_NETWORK, WLAN_AVAILABLE_NETWORK_CONNECTED,
        WLAN_AVAILABLE_NETWORK_HAS_PROFILE, WLAN_AVAILABLE_NETWORK_LIST,
        WLAN_CONNECTION_ATTRIBUTES, WLAN_CONNECTION_NOTIFICATION_DATA, WLAN_CONNECTION_PARAMETERS,
        WLAN_INTERFACE_INFO_LIST, WLAN_NOTIFICATION_SOURCE_ACM, WLAN_REASON_CODE_MSMSEC_BASE,
        WLAN_REASON_CODE_MSMSEC_PSK_MISMATCH_SUSPECTED,
    };
    use windows::Win32::System::Com::StructuredStorage::PropVariantToGUID;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoSetProxyBlanket, CoTaskMemFree, CoUninitialize,
        CLSCTX_ALL, COINIT_MULTITHREADED, EOAC_NONE, RPC_C_AUTHN_LEVEL_CALL,
        RPC_C_IMP_LEVEL_IMPERSONATE, STGM_READ,
    };
    use windows::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegOpenKeyExW, RegQueryValueExW, RegSetValueExW, HKEY,
        HKEY_CURRENT_USER, KEY_READ, KEY_SET_VALUE, REG_DWORD, REG_OPTION_NON_VOLATILE,
        REG_VALUE_TYPE,
    };
    use windows::Win32::System::Variant::{VariantClear, VARENUM, VARIANT};
    use windows::Win32::System::Wmi::{
        IWbemClassObject, IWbemLocator, WbemLocator, WBEM_GENERIC_FLAG_TYPE,
    };
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP, VIRTUAL_KEY,
        VK_LWIN, VK_N,
    };
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::{
        SendNotifyMessageW, HWND_BROADCAST, SW_SHOWNORMAL, WM_SETTINGCHANGE,
    };
    use windows_collections::IIterable;

    use super::{
        normalize_ddc_brightness, profile_xml, security_label, valid_passphrase, BtDevice,
        ControlsSnapshot, WifiNetwork, WifiNetworkList, DND_CACHED, LAST_BRIGHTNESS,
    };
    use crate::error::{AppError, AppResult};
    use crate::events;
    use crate::island::live;

    const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
    const PROP_CONNECTED: &str = "System.Devices.Aep.IsConnected";
    const PROP_CONTAINER: &str = "System.Devices.Aep.ContainerId";
    const PROP_BATTERY: &str = "{104EA319-6EE2-4701-BD47-8DDBF425BBE5} 2";
    const NOTIF_REG_PATH: &str =
        "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Notifications\\Settings";
    const NOTIF_TOAST_VAL: &str = "NOC_GLOBAL_SETTING_TOASTS_ENABLED";

    static APP: OnceLock<AppHandle> = OnceLock::new();
    static BRIGHTNESS_TX: OnceLock<Sender<u8>> = OnceLock::new();
    static PENDING_CONNECT: Mutex<Option<(Vec<u8>, Sender<u32>)>> = Mutex::new(None);
    static BT_CONTAINERS: Mutex<Option<HashMap<String, GUID>>> = Mutex::new(None);

    fn com_init() {
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        }
    }

    pub fn start(app: &AppHandle) {
        let _ = APP.set(app.clone());
        setup_wifi_notifications();
        setup_brightness_worker();
        // 启动后异步预热一次命令中心快照（避免首次滚入命令中心时被 WMI / DDC-CI / WinRT 阻塞导致卡片黑白闪烁）
        let _ = std::thread::Builder::new()
            .name("island-controls-warmup".into())
            .spawn(|| {
                std::thread::sleep(Duration::from_millis(1200));
                let _ = super::get_snapshot(true);
            });
    }

    // ── Radio (WinRT Windows.Devices.Radios) ────────────────────────────────

    /// 单次 WinRT `GetRadiosAsync` 同时读出 Wi-Fi 与蓝牙无线开关状态，避免串行调用两次。
    fn get_radio_states() -> (bool, bool) {
        com_init();
        let Ok(radios) = Radio::GetRadiosAsync().and_then(|op| op.join()) else {
            return (false, false);
        };
        let mut wifi = false;
        let mut bt = false;
        let count = radios.Size().unwrap_or(0);
        for i in 0..count {
            if let Ok(radio) = radios.GetAt(i) {
                match radio.Kind().ok() {
                    Some(RadioKind::WiFi) => wifi = radio.State().ok() == Some(RadioState::On),
                    Some(RadioKind::Bluetooth) => bt = radio.State().ok() == Some(RadioState::On),
                    _ => {}
                }
            }
        }
        (wifi, bt)
    }

    fn set_radio_state(kind: RadioKind, enabled: bool) -> AppResult<bool> {
        com_init();
        let radios = Radio::GetRadiosAsync()
            .and_then(|op| op.join())
            .map_err(|e| AppError::msg(format!("无法访问系统无线开关：{e}")))?;
        let count = radios.Size().unwrap_or(0);
        for i in 0..count {
            if let Ok(radio) = radios.GetAt(i) {
                if radio.Kind().ok() == Some(kind) {
                    let target = if enabled {
                        RadioState::On
                    } else {
                        RadioState::Off
                    };
                    let _ = radio.SetStateAsync(target).and_then(|op| op.join());
                    let actual = radio.State().ok() == Some(RadioState::On);
                    return Ok(actual);
                }
            }
        }
        Err(AppError::msg("未找到对应的无线网卡或蓝牙适配器"))
    }

    pub fn set_wifi_enabled(enabled: bool) -> AppResult<bool> {
        let actual = set_radio_state(RadioKind::WiFi, enabled)?;
        if let Some(app) = APP.get() {
            let _ = app.emit(events::ISLAND_WIFI_CHANGED, ());
        }
        Ok(actual)
    }

    pub fn set_bluetooth_enabled(enabled: bool) -> AppResult<bool> {
        set_radio_state(RadioKind::Bluetooth, enabled)
    }

    // ── Wi-Fi (Win32 WLAN API) ──────────────────────────────────────────────

    struct WlanClient(HANDLE);

    impl WlanClient {
        fn open() -> Result<Self, String> {
            let mut version = 0u32;
            let mut handle = HANDLE::default();
            let rc = unsafe { WlanOpenHandle(2, None, &mut version, &mut handle) };
            if rc != 0 {
                return Err(format!("wlan-open-{rc}"));
            }
            Ok(Self(handle))
        }

        fn interface(&self) -> Result<GUID, String> {
            let mut list: *mut WLAN_INTERFACE_INFO_LIST = std::ptr::null_mut();
            let rc = unsafe { WlanEnumInterfaces(self.0, None, &mut list) };
            if rc != 0 {
                return Err(format!("wlan-enum-{rc}"));
            }
            let guid = unsafe {
                let guid = list
                    .as_ref()
                    .filter(|l| l.dwNumberOfItems > 0)
                    .map(|l| l.InterfaceInfo[0].InterfaceGuid);
                if !list.is_null() {
                    WlanFreeMemory(list as *const _);
                }
                guid
            };
            guid.ok_or_else(|| "no-adapter".to_string())
        }
    }

    impl Drop for WlanClient {
        fn drop(&mut self) {
            unsafe {
                let _ = WlanCloseHandle(self.0, None);
            }
        }
    }

    struct WifiCandidate {
        ssid_bytes: Vec<u8>,
        profile: Option<String>,
        security: &'static str,
        tkip: bool,
    }

    fn ssid_bytes(ssid: &DOT11_SSID) -> &[u8] {
        &ssid.ucSSID[..(ssid.uSSIDLength as usize).min(ssid.ucSSID.len())]
    }

    fn wide_to_string(buf: &[u16]) -> String {
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf16_lossy(&buf[..len])
    }

    fn connected_ssid() -> Option<String> {
        let client = WlanClient::open().ok()?;
        let iface = client.interface().ok()?;
        let mut size = 0u32;
        let mut data: *mut std::ffi::c_void = std::ptr::null_mut();
        unsafe {
            let rc = WlanQueryInterface(
                client.0,
                &iface,
                wlan_intf_opcode_current_connection,
                None,
                &mut size,
                &mut data,
                None,
            );
            let ssid = if rc == 0 {
                (data as *const WLAN_CONNECTION_ATTRIBUTES)
                    .as_ref()
                    .map(|attrs| {
                        String::from_utf8_lossy(ssid_bytes(
                            &attrs.wlanAssociationAttributes.dot11Ssid,
                        ))
                        .into_owned()
                    })
                    .filter(|s| !s.is_empty())
            } else {
                None
            };
            if !data.is_null() {
                WlanFreeMemory(data);
            }
            ssid
        }
    }

    fn visible_networks(
        client: &WlanClient,
        iface: &GUID,
    ) -> Result<Option<Vec<(WifiNetwork, WifiCandidate)>>, String> {
        let mut list: *mut WLAN_AVAILABLE_NETWORK_LIST = std::ptr::null_mut();
        let rc = unsafe { WlanGetAvailableNetworkList(client.0, iface, 0, None, &mut list) };
        if rc == ERROR_ACCESS_DENIED.0 {
            return Ok(None);
        }
        if rc != 0 {
            return Err(format!("wlan-list-{rc}"));
        }

        let mut merged: HashMap<Vec<u8>, (WifiNetwork, WifiCandidate)> = HashMap::new();
        unsafe {
            if let Some(header) = list.as_ref() {
                let count = (header.dwNumberOfItems as usize).min(1024);
                if count > 0 {
                    let entries: &[WLAN_AVAILABLE_NETWORK] =
                        std::slice::from_raw_parts(header.Network.as_ptr(), count);
                    for entry in entries {
                        let bytes = ssid_bytes(&entry.dot11Ssid);
                        if bytes.is_empty()
                            || entry.dot11BssType != dot11_BSS_type_infrastructure
                        {
                            continue;
                        }
                        let has_profile =
                            entry.dwFlags & WLAN_AVAILABLE_NETWORK_HAS_PROFILE != 0;
                        let profile = has_profile.then(|| wide_to_string(&entry.strProfileName));
                        let network = WifiNetwork {
                            ssid: String::from_utf8_lossy(bytes).into_owned(),
                            signal: entry.wlanSignalQuality.min(100),
                            security: security_label(
                                entry.dot11DefaultAuthAlgorithm.0,
                                entry.bSecurityEnabled.as_bool(),
                            ),
                            connected: entry.dwFlags & WLAN_AVAILABLE_NETWORK_CONNECTED != 0,
                            saved: has_profile,
                        };
                        let candidate = WifiCandidate {
                            ssid_bytes: bytes.to_vec(),
                            profile,
                            security: network.security,
                            tkip: entry.dot11DefaultCipherAlgorithm == DOT11_CIPHER_ALGO_TKIP,
                        };
                        match merged.get_mut(bytes) {
                            Some((existing, existing_candidate)) => {
                                existing.signal = existing.signal.max(network.signal);
                                existing.connected |= network.connected;
                                existing.saved |= network.saved;
                                if existing_candidate.profile.is_none() {
                                    existing_candidate.profile = candidate.profile;
                                }
                            }
                            None => {
                                merged.insert(bytes.to_vec(), (network, candidate));
                            }
                        }
                    }
                }
            }
            if !list.is_null() {
                WlanFreeMemory(list as *const _);
            }
        }

        let mut networks: Vec<_> = merged.into_values().collect();
        networks.sort_by(|(a, _), (b, _)| {
            b.connected
                .cmp(&a.connected)
                .then(b.saved.cmp(&a.saved))
                .then(b.signal.cmp(&a.signal))
                .then(a.ssid.to_lowercase().cmp(&b.ssid.to_lowercase()))
        });
        Ok(Some(networks))
    }

    fn find_candidate(
        client: &WlanClient,
        iface: &GUID,
        ssid: &str,
    ) -> Result<WifiCandidate, String> {
        let networks = visible_networks(client, iface)?.ok_or("location-denied")?;
        networks
            .into_iter()
            .find(|(n, _)| n.ssid == ssid)
            .map(|(_, c)| c)
            .ok_or_else(|| "not-found".to_string())
    }

    fn get_profile_xml(client: &WlanClient, iface: &GUID, name: &str) -> Option<String> {
        let mut xml = PWSTR::null();
        let rc = unsafe {
            WlanGetProfile(
                client.0,
                iface,
                &HSTRING::from(name),
                None,
                &mut xml,
                None,
                None,
            )
        };
        if rc != 0 || xml.is_null() {
            return None;
        }
        unsafe {
            let text = xml.to_string().ok();
            WlanFreeMemory(xml.0 as *const _);
            text
        }
    }

    fn set_profile_xml(client: &WlanClient, iface: &GUID, xml: &str) -> Result<(), String> {
        let mut reason = 0u32;
        let rc = unsafe {
            WlanSetProfile(
                client.0,
                iface,
                0,
                &HSTRING::from(xml),
                PCWSTR::null(),
                true,
                None,
                &mut reason,
            )
        };
        if rc != 0 {
            return Err(format!("save-profile-{rc}-{reason}"));
        }
        Ok(())
    }

    fn is_key_mismatch(reason: u32) -> bool {
        reason == WLAN_REASON_CODE_MSMSEC_PSK_MISMATCH_SUSPECTED
            || (WLAN_REASON_CODE_MSMSEC_BASE..WLAN_REASON_CODE_MSMSEC_BASE + 0x10000)
                .contains(&reason)
    }

    unsafe extern "system" fn on_wlan_notification(
        data: *mut L2_NOTIFICATION_DATA,
        _: *mut std::ffi::c_void,
    ) {
        let Some(data) = (unsafe { data.as_ref() }) else {
            return;
        };
        if data.NotificationSource != WLAN_NOTIFICATION_SOURCE_ACM {
            return;
        }
        let code = data.NotificationCode as i32;

        if code == wlan_notification_acm_connection_complete.0
            || code == wlan_notification_acm_connection_attempt_fail.0
        {
            let info =
                unsafe { (data.pData as *const WLAN_CONNECTION_NOTIFICATION_DATA).as_ref() };
            if let Some(info) = info {
                let mut pending = PENDING_CONNECT.lock();
                let matches = pending
                    .as_ref()
                    .is_some_and(|(ssid, _)| ssid.as_slice() == ssid_bytes(&info.dot11Ssid));
                if matches {
                    if let Some((_, tx)) = pending.take() {
                        let _ = tx.send(info.wlanReasonCode);
                    }
                }
            }
        }

        let refresh = [
            wlan_notification_acm_scan_complete.0,
            wlan_notification_acm_scan_fail.0,
            wlan_notification_acm_scan_list_refresh.0,
            wlan_notification_acm_connection_complete.0,
            wlan_notification_acm_disconnected.0,
            wlan_notification_acm_interface_arrival.0,
            wlan_notification_acm_interface_removal.0,
            wlan_notification_acm_profile_change.0,
        ];
        if refresh.contains(&code) {
            super::invalidate_cache();
            if let Some(app) = APP.get() {
                let _ = app.emit(events::ISLAND_WIFI_CHANGED, ());
            }
        }
    }

    fn setup_wifi_notifications() {
        let _ = std::thread::Builder::new()
            .name("island-wlan-notify".into())
            .spawn(|| {
                let Ok(client) = WlanClient::open() else {
                    return;
                };
                let rc = unsafe {
                    WlanRegisterNotification(
                        client.0,
                        WLAN_NOTIFICATION_SOURCE_ACM,
                        true,
                        Some(on_wlan_notification),
                        None,
                        None,
                        None,
                    )
                };
                if rc == 0 {
                    // 保持句柄常驻整个进程生命周期，避免退订回调
                    std::mem::forget(client);
                }
            });
    }

    pub fn wifi_list() -> AppResult<WifiNetworkList> {
        let client = WlanClient::open().map_err(AppError::msg)?;
        let iface = client.interface().map_err(AppError::msg)?;
        match visible_networks(&client, &iface).map_err(AppError::msg)? {
            Some(networks) => Ok(WifiNetworkList {
                networks: networks.into_iter().map(|(n, _)| n).collect(),
                location_denied: false,
            }),
            None => Ok(WifiNetworkList {
                networks: Vec::new(),
                location_denied: true,
            }),
        }
    }

    pub fn wifi_scan() -> AppResult<()> {
        let client = WlanClient::open().map_err(AppError::msg)?;
        let iface = client.interface().map_err(AppError::msg)?;
        let rc = unsafe { WlanScan(client.0, &iface, None, None, None) };
        if rc != 0 {
            return Err(AppError::msg(format!("scan-failed-{rc}")));
        }
        Ok(())
    }

    pub fn wifi_connect(ssid: &str, password: Option<&str>) -> AppResult<()> {
        let client = WlanClient::open().map_err(AppError::msg)?;
        let iface = client.interface().map_err(AppError::msg)?;
        let candidate = find_candidate(&client, &iface, ssid).map_err(AppError::msg)?;
        let personal = matches!(candidate.security, "wpa" | "wpa2" | "wpa3");

        let mut created: Option<(String, Option<String>)> = None;
        let profile = match (password, &candidate.profile) {
            (None, Some(existing)) => existing.clone(),
            (None, None) if candidate.security == "open" => {
                set_profile_xml(
                    &client,
                    &iface,
                    &profile_xml(ssid, &candidate.ssid_bytes, "open", false, None),
                )
                .map_err(AppError::msg)?;
                created = Some((ssid.to_string(), None));
                ssid.to_string()
            }
            (None, None) if personal => return Err(AppError::msg("password-required")),
            (None, None) => return Err(AppError::msg("unsupported")),
            (Some(key), existing) => {
                if !personal {
                    return Err(AppError::msg("unsupported"));
                }
                if !valid_passphrase(key) {
                    return Err(AppError::msg("password-length"));
                }
                let name = existing.clone().unwrap_or_else(|| ssid.to_string());
                let backup = get_profile_xml(&client, &iface, &name);
                set_profile_xml(
                    &client,
                    &iface,
                    &profile_xml(
                        &name,
                        &candidate.ssid_bytes,
                        candidate.security,
                        candidate.tkip,
                        Some(key),
                    ),
                )
                .map_err(AppError::msg)?;
                created = Some((name.clone(), backup));
                name
            }
        };

        let (tx, rx) = mpsc::channel();
        *PENDING_CONNECT.lock() = Some((candidate.ssid_bytes.clone(), tx));

        let name = HSTRING::from(profile.as_str());
        let params = WLAN_CONNECTION_PARAMETERS {
            wlanConnectionMode: wlan_connection_mode_profile,
            strProfile: PCWSTR(name.as_ptr()),
            pDot11Ssid: std::ptr::null_mut(),
            pDesiredBssidList: std::ptr::null_mut(),
            dot11BssType: dot11_BSS_type_infrastructure,
            dwFlags: 0,
        };
        let rc = unsafe { WlanConnect(client.0, &iface, &params, None) };
        let outcome = if rc != 0 {
            Err(format!("connect-failed-{rc}"))
        } else {
            match rx.recv_timeout(CONNECT_TIMEOUT) {
                Ok(0) => Ok(()),
                Ok(reason) if password.is_some() && is_key_mismatch(reason) => {
                    Err("wrong-password".to_string())
                }
                Ok(reason) => Err(format!("connect-reason-{reason}")),
                Err(_) => Err("timeout".to_string()),
            }
        };
        *PENDING_CONNECT.lock() = None;

        if outcome.is_err() {
            if let Some((name, backup)) = created {
                match backup {
                    Some(xml) => {
                        let _ = set_profile_xml(&client, &iface, &xml);
                    }
                    None => unsafe {
                        let _ = WlanDeleteProfile(
                            client.0,
                            &iface,
                            &HSTRING::from(name.as_str()),
                            None,
                        );
                    },
                }
            }
        }
        outcome.map_err(AppError::msg)
    }

    pub fn wifi_disconnect() -> AppResult<()> {
        let client = WlanClient::open().map_err(AppError::msg)?;
        let iface = client.interface().map_err(AppError::msg)?;
        let rc = unsafe { WlanDisconnect(client.0, &iface, None) };
        if rc != 0 {
            return Err(AppError::msg(format!("disconnect-failed-{rc}")));
        }
        Ok(())
    }

    pub fn wifi_forget(ssid: &str) -> AppResult<()> {
        let client = WlanClient::open().map_err(AppError::msg)?;
        let iface = client.interface().map_err(AppError::msg)?;
        let candidate = find_candidate(&client, &iface, ssid).map_err(AppError::msg)?;
        let profile = candidate
            .profile
            .ok_or_else(|| AppError::msg("not-saved"))?;
        let rc = unsafe {
            WlanDeleteProfile(client.0, &iface, &HSTRING::from(profile.as_str()), None)
        };
        if rc != 0 {
            return Err(AppError::msg(format!("forget-failed-{rc}")));
        }
        Ok(())
    }

    // ── Bluetooth (WinRT DeviceInformation + IKsControl Audio One-Shot) ────

    fn props_iterable(keys: &[&str]) -> IIterable<HSTRING> {
        IIterable::from(keys.iter().map(|k| HSTRING::from(*k)).collect::<Vec<_>>())
    }

    fn prop<T: windows::core::RuntimeType + 'static>(
        info: &DeviceInformation,
        key: &str,
    ) -> Option<T> {
        info.Properties()
            .ok()?
            .Lookup(&HSTRING::from(key))
            .ok()?
            .cast::<IReference<T>>()
            .ok()?
            .Value()
            .ok()
    }

    fn find_all_devices(
        aqs: &HSTRING,
        keys: &[&str],
        kind: DeviceInformationKind,
    ) -> Vec<DeviceInformation> {
        let Ok(found) = DeviceInformation::FindAllAsyncWithKindAqsFilterAndAdditionalProperties(
            aqs,
            &props_iterable(keys),
            kind,
        )
        .and_then(|op| op.join()) else {
            return Vec::new();
        };
        (0..found.Size().unwrap_or(0))
            .filter_map(|i| found.GetAt(i).ok())
            .collect()
    }

    fn classic_kind(raw: u32) -> &'static str {
        let major = (raw >> 8) & 0x1F;
        let minor = (raw >> 2) & 0x3F;
        match major {
            1 => "computer",
            2 => "phone",
            4 => "audio",
            5 if minor & 0x10 != 0 => "keyboard",
            5 if minor & 0x20 != 0 => "mouse",
            5 if matches!(minor & 0x0F, 1 | 2) => "gamepad",
            7 => "wearable",
            _ => "other",
        }
    }

    fn le_kind(category: u16, subcategory: u16) -> &'static str {
        match category {
            0x01 => "phone",
            0x02 => "computer",
            0x03 | 0x31 => "wearable",
            0x0F => match subcategory {
                0x01 => "keyboard",
                0x02 => "mouse",
                0x03 | 0x04 => "gamepad",
                _ => "other",
            },
            0x21 | 0x22 | 0x25 | 0x29 => "audio",
            _ => "other",
        }
    }

    fn bt_device_kind(id: &HSTRING) -> &'static str {
        if let Ok(device) = BluetoothDevice::FromIdAsync(id).and_then(|op| op.join()) {
            if let Ok(raw) = device.ClassOfDevice().and_then(|c| c.RawValue()) {
                return classic_kind(raw);
            }
        }
        if let Ok(device) = BluetoothLEDevice::FromIdAsync(id).and_then(|op| op.join()) {
            if let Ok(appearance) = device.Appearance() {
                let category = appearance.Category().unwrap_or(0);
                let subcategory = appearance.SubCategory().unwrap_or(0);
                return le_kind(category, subcategory);
            }
        }
        "other"
    }

    fn bt_battery_level(container: &GUID) -> Option<u8> {
        let aqs = HSTRING::from(format!("System.Devices.ContainerId:=\"{{{container:?}}}\""));
        find_all_devices(&aqs, &[PROP_BATTERY], DeviceInformationKind::Device)
            .iter()
            .find_map(|info| prop::<u8>(info, PROP_BATTERY))
            .filter(|level| *level <= 100)
    }

    fn bt_audio_filters() -> HashMap<GUID, Vec<String>> {
        let mut filters: HashMap<GUID, Vec<String>> = HashMap::new();
        unsafe {
            let Ok(enumerator) =
                CoCreateInstance::<_, IMMDeviceEnumerator>(&MMDeviceEnumerator, None, CLSCTX_ALL)
            else {
                return filters;
            };
            let Ok(endpoints) = enumerator.EnumAudioEndpoints(
                eAll,
                DEVICE_STATE(DEVICE_STATE_ACTIVE.0 | DEVICE_STATE_UNPLUGGED.0),
            ) else {
                return filters;
            };
            for i in 0..endpoints.GetCount().unwrap_or(0) {
                let Ok(endpoint) = endpoints.Item(i) else {
                    continue;
                };
                let container = endpoint
                    .OpenPropertyStore(STGM_READ)
                    .and_then(|store| store.GetValue(&PKEY_Device_ContainerId))
                    .and_then(|value| PropVariantToGUID(&value));
                let Ok(container) = container else {
                    continue;
                };
                let filter_id = endpoint
                    .Activate::<IDeviceTopology>(CLSCTX_ALL, None)
                    .and_then(|topology| topology.GetConnector(0))
                    .and_then(|connector| connector.GetDeviceIdConnectedTo());
                let Ok(filter_id) = filter_id else {
                    continue;
                };
                let id = filter_id.to_string().unwrap_or_default();
                CoTaskMemFree(Some(filter_id.0 as *const _));
                let entry = filters.entry(container).or_default();
                if !id.is_empty() && !entry.contains(&id) {
                    entry.push(id);
                }
            }
        }
        filters
    }

    fn send_bt_audio_oneshot(filter_id: &str, connect: bool) -> windows::core::Result<()> {
        unsafe {
            let enumerator: IMMDeviceEnumerator =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
            let filter = enumerator.GetDevice(&HSTRING::from(filter_id))?;
            let control: IKsControl = filter.Activate(CLSCTX_ALL, None)?;
            let request = if connect {
                KSPROPERTY_ONESHOT_RECONNECT
            } else {
                KSPROPERTY_ONESHOT_DISCONNECT
            };
            let property = KSIDENTIFIER {
                Anonymous: KSIDENTIFIER_0 {
                    Anonymous: KSIDENTIFIER_0_0 {
                        Set: KSPROPSETID_BtAudio,
                        Id: request.0 as u32,
                        Flags: KSPROPERTY_TYPE_GET,
                    },
                },
            };
            let mut returned = 0u32;
            control.KsProperty(
                &property,
                std::mem::size_of::<KSIDENTIFIER>() as u32,
                std::ptr::null_mut(),
                0,
                &mut returned,
            )
        }
    }

    fn list_bt_devices_sync(with_battery: bool) -> Vec<BtDevice> {
        com_init();
        let audio = if with_battery {
            bt_audio_filters()
        } else {
            HashMap::new()
        };
        let mut by_container: HashMap<GUID, BtDevice> = HashMap::new();
        let mut unknown_container = Vec::new();
        let mut containers = HashMap::new();

        let selectors: Vec<HSTRING> = [
            BluetoothDevice::GetDeviceSelectorFromPairingState(true),
            BluetoothLEDevice::GetDeviceSelectorFromPairingState(true),
        ]
        .into_iter()
        .filter_map(Result::ok)
        .collect();

        for selector in selectors {
            for info in find_all_devices(
                &selector,
                &[PROP_CONNECTED, PROP_CONTAINER],
                DeviceInformationKind::AssociationEndpoint,
            ) {
                let Ok(id) = info.Id() else { continue };
                let name = info.Name().map(|n| n.to_string()).unwrap_or_default();
                if name.is_empty() {
                    continue;
                }
                let connected = prop::<bool>(&info, PROP_CONNECTED).unwrap_or(false);
                let container = prop::<GUID>(&info, PROP_CONTAINER);
                let kind = if with_battery {
                    bt_device_kind(&id)
                } else {
                    "other"
                };
                let device = BtDevice {
                    id: id.to_string(),
                    name,
                    kind,
                    connected,
                    battery: None,
                    can_connect: container.is_some_and(|c| audio.contains_key(&c)),
                };
                match container {
                    Some(c) => {
                        containers.insert(device.id.clone(), c);
                        by_container
                            .entry(c)
                            .and_modify(|existing| {
                                existing.connected |= device.connected;
                                existing.can_connect |= device.can_connect;
                                if existing.kind == "other" && device.kind != "other" {
                                    existing.id = device.id.clone();
                                    existing.kind = device.kind;
                                }
                            })
                            .or_insert(device);
                    }
                    None => unknown_container.push(device),
                }
            }
        }

        let devices: Vec<BtDevice> = by_container
            .into_iter()
            .map(|(container, mut device)| {
                device.battery = if with_battery && device.connected {
                    bt_battery_level(&container)
                } else {
                    None
                };
                device
            })
            .chain(unknown_container)
            .collect();

        let mut merged: Vec<BtDevice> = Vec::with_capacity(devices.len());
        for device in devices {
            match merged.iter_mut().find(|d| d.name == device.name) {
                Some(existing) => {
                    existing.connected |= device.connected;
                    existing.can_connect |= device.can_connect;
                    existing.battery = existing.battery.or(device.battery);
                    if existing.kind == "other" && device.kind != "other" {
                        existing.id = device.id;
                        existing.kind = device.kind;
                    }
                }
                None => merged.push(device),
            }
        }
        merged.sort_by(|a, b| {
            b.connected
                .cmp(&a.connected)
                .then(a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        if with_battery {
            *BT_CONTAINERS.lock() = Some(containers);
        }
        merged
    }

    pub fn bluetooth_list() -> AppResult<Vec<BtDevice>> {
        Ok(list_bt_devices_sync(true))
    }

    pub fn bluetooth_set_connected(id: &str, connected: bool) -> AppResult<()> {
        com_init();
        let container = BT_CONTAINERS
            .lock()
            .as_ref()
            .and_then(|cache| cache.get(id).copied())
            .ok_or_else(|| AppError::msg("not-found"))?;
        let filters = bt_audio_filters()
            .remove(&container)
            .ok_or_else(|| AppError::msg("unsupported"))?;
        let mut any_ok = false;
        let mut last_err = None;
        for filter in &filters {
            match send_bt_audio_oneshot(filter, connected) {
                Ok(()) => {
                    any_ok = true;
                    if connected {
                        break;
                    }
                }
                Err(e) => last_err = Some(e),
            }
        }
        if any_ok {
            Ok(())
        } else {
            Err(AppError::msg(
                last_err
                    .map(|e| e.message())
                    .unwrap_or_else(|| "unsupported".into()),
            ))
        }
    }

    // ── Do Not Disturb (Windows Notifications Registry + WNF Focus Assist) ─

    #[repr(C)]
    #[derive(Copy, Clone)]
    struct WnfStateName {
        data: [u32; 2],
    }

    #[link(name = "ntdll")]
    extern "system" {
        fn NtQueryWnfStateData(
            state_name: *const WnfStateName,
            type_id: *const std::ffi::c_void,
            explicit_scope: *const std::ffi::c_void,
            change_stamp: *mut u32,
            buffer: *mut std::ffi::c_void,
            buffer_size: *mut u32,
        ) -> i32;
    }

    fn query_focus_assist_active() -> bool {
        // WNF_SHEL_QUIETHOURS_ACTIVE_PROFILE_CHANGED: 0 = Off, 1 = Priority Only, 2 = Alarms Only
        let state_name = WnfStateName {
            data: [0xA3BF_1C75, 0x0D83_063E],
        };
        let mut stamp = 0u32;
        let mut val = 0u32;
        let mut size = std::mem::size_of::<u32>() as u32;
        let status = unsafe {
            NtQueryWnfStateData(
                &state_name,
                std::ptr::null(),
                std::ptr::null(),
                &mut stamp,
                &mut val as *mut u32 as *mut std::ffi::c_void,
                &mut size,
            )
        };
        status >= 0 && val > 0
    }

    fn read_toasts_disabled_reg() -> bool {
        unsafe {
            let subkey = HSTRING::from(NOTIF_REG_PATH);
            let mut hkey = HKEY::default();
            if RegOpenKeyExW(HKEY_CURRENT_USER, &subkey, Some(0), KEY_READ, &mut hkey).is_err() {
                return false;
            }
            let val_name = HSTRING::from(NOTIF_TOAST_VAL);
            let mut reg_type = REG_VALUE_TYPE(0);
            let mut val = 1u32;
            let mut len = std::mem::size_of::<u32>() as u32;
            let rc = RegQueryValueExW(
                hkey,
                &val_name,
                None,
                Some(&mut reg_type),
                Some(&mut val as *mut u32 as *mut u8),
                Some(&mut len),
            );
            let _ = RegCloseKey(hkey);
            rc.is_ok() && val == 0
        }
    }

    fn read_dnd_state() -> bool {
        let active = read_toasts_disabled_reg() || query_focus_assist_active();
        DND_CACHED.store(active, Ordering::Relaxed);
        active
    }

    pub fn set_dnd_enabled(enabled: bool) -> AppResult<bool> {
        unsafe {
            let subkey = HSTRING::from(NOTIF_REG_PATH);
            let mut hkey = HKEY::default();
            RegCreateKeyExW(
                HKEY_CURRENT_USER,
                &subkey,
                Some(0),
                None,
                REG_OPTION_NON_VOLATILE,
                KEY_SET_VALUE,
                None,
                &mut hkey,
                None,
            )
            .ok()
            .map_err(|e| AppError::msg(format!("无法切换系统勿扰模式：{e}")))?;
            let val_name = HSTRING::from(NOTIF_TOAST_VAL);
            let dword: u32 = if enabled { 0 } else { 1 };
            let bytes = dword.to_le_bytes();
            let res = RegSetValueExW(hkey, &val_name, Some(0), REG_DWORD, Some(&bytes)).ok();
            let _ = RegCloseKey(hkey);
            res.map_err(|e| AppError::msg(format!("写入勿扰状态失败：{e}")))?;

            let param = HSTRING::from("Notifications");
            let _ = SendNotifyMessageW(
                HWND_BROADCAST,
                WM_SETTINGCHANGE,
                WPARAM(0),
                LPARAM(param.as_ptr() as isize),
            );
        }
        Ok(enabled)
    }

    // ── Energy Saver (WinRT PowerManager) ───────────────────────────────────

    fn read_battery_saver() -> bool {
        com_init();
        matches!(PowerManager::EnergySaverStatus(), Ok(EnergySaverStatus::On))
    }

    // ── Brightness (COM WMI internal panel + DXVA2 DDC/CI external monitor) ─

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct PhysicalMonitor {
        h_physical_monitor: usize,
        sz_physical_monitor_description: [u16; 128],
    }

    #[link(name = "dxva2")]
    extern "system" {
        fn GetNumberOfPhysicalMonitorsFromHMONITOR(
            h_monitor: HMONITOR,
            pdw_number_of_physical_monitors: *mut u32,
        ) -> BOOL;
        fn GetPhysicalMonitorsFromHMONITOR(
            h_monitor: HMONITOR,
            dw_physical_monitor_array_size: u32,
            p_physical_monitor_array: *mut PhysicalMonitor,
        ) -> BOOL;
        fn DestroyPhysicalMonitors(
            dw_physical_monitor_array_size: u32,
            p_physical_monitor_array: *mut PhysicalMonitor,
        ) -> BOOL;
        fn GetMonitorBrightness(
            h_monitor: usize,
            pdw_minimum_brightness: *mut u32,
            pdw_current_brightness: *mut u32,
            pdw_maximum_brightness: *mut u32,
        ) -> BOOL;
        fn SetMonitorBrightness(h_monitor: usize, dw_new_brightness: u32) -> BOOL;
    }

    fn read_wmi_brightness() -> Option<u8> {
        unsafe {
            com_init();
            let locator: IWbemLocator =
                CoCreateInstance(&WbemLocator, None, CLSCTX_ALL).ok()?;
            let ns = BSTR::from("root\\WMI");
            let empty = BSTR::new();
            let services = locator
                .ConnectServer(&ns, &empty, &empty, &empty, 0, &empty, None)
                .ok()?;
            let _ = CoSetProxyBlanket(
                &services,
                10,
                0,
                PCWSTR::null(),
                RPC_C_AUTHN_LEVEL_CALL,
                RPC_C_IMP_LEVEL_IMPERSONATE,
                None,
                EOAC_NONE,
            );
            let wql = BSTR::from("WQL");
            let q = BSTR::from("SELECT CurrentBrightness FROM WmiMonitorBrightness");
            let enumerator = services
                .ExecQuery(&wql, &q, WBEM_GENERIC_FLAG_TYPE(0), None)
                .ok()?;
            let mut row = [None::<IWbemClassObject>; 1];
            let mut returned = 0u32;
            if enumerator.Next(-1i32, &mut row, &mut returned).is_ok() && returned > 0 {
                if let Some(obj) = row[0].take() {
                    let mut var = VARIANT::default();
                    if obj
                        .Get(
                            windows::core::w!("CurrentBrightness"),
                            0i32,
                            &mut var,
                            None,
                            None,
                        )
                        .is_ok()
                    {
                        let vt = var.Anonymous.Anonymous.vt;
                        let val = if vt == VARENUM(17) {
                            Some(var.Anonymous.Anonymous.Anonymous.bVal.min(100))
                        } else if vt == VARENUM(3) {
                            Some(var.Anonymous.Anonymous.Anonymous.lVal.clamp(0, 100) as u8)
                        } else {
                            None
                        };
                        let _ = VariantClear(&mut var);
                        return val;
                    }
                }
            }
            None
        }
    }

    fn read_ddc_brightness() -> Option<u8> {
        unsafe {
            struct Acc {
                found: Option<u8>,
            }
            unsafe extern "system" fn enum_proc(
                hmonitor: HMONITOR,
                _: HDC,
                _: *mut RECT,
                lparam: LPARAM,
            ) -> BOOL {
                let acc = &mut *(lparam.0 as *mut Acc);
                if acc.found.is_some() {
                    return false.into();
                }
                let mut count = 0u32;
                if GetNumberOfPhysicalMonitorsFromHMONITOR(hmonitor, &mut count).as_bool()
                    && count > 0
                {
                    let mut monitors = vec![std::mem::zeroed::<PhysicalMonitor>(); count as usize];
                    if GetPhysicalMonitorsFromHMONITOR(hmonitor, count, monitors.as_mut_ptr())
                        .as_bool()
                    {
                        for mon in &monitors {
                            if mon.h_physical_monitor != 0 {
                                let (mut lo, mut cur, mut hi) = (0u32, 0u32, 0u32);
                                if GetMonitorBrightness(
                                    mon.h_physical_monitor,
                                    &mut lo,
                                    &mut cur,
                                    &mut hi,
                                )
                                .as_bool()
                                {
                                    if let Some(pct) = normalize_ddc_brightness(lo, cur, hi) {
                                        acc.found = Some(pct);
                                        break;
                                    }
                                }
                            }
                        }
                        let _ = DestroyPhysicalMonitors(count, monitors.as_mut_ptr());
                    }
                }
                acc.found.is_none().into()
            }
            let mut acc = Acc { found: None };
            let _ = EnumDisplayMonitors(
                None,
                None,
                Some(enum_proc),
                LPARAM(&mut acc as *mut Acc as isize),
            );
            acc.found
        }
    }

    fn set_physical_monitors_brightness(brightness: u32) {
        unsafe {
            unsafe extern "system" fn monitor_enum_proc(
                hmonitor: HMONITOR,
                _: HDC,
                _: *mut RECT,
                lparam: LPARAM,
            ) -> BOOL {
                let brightness = lparam.0 as u32;
                let mut count = 0u32;
                if GetNumberOfPhysicalMonitorsFromHMONITOR(hmonitor, &mut count).as_bool()
                    && count > 0
                {
                    let mut monitors = vec![std::mem::zeroed::<PhysicalMonitor>(); count as usize];
                    if GetPhysicalMonitorsFromHMONITOR(hmonitor, count, monitors.as_mut_ptr())
                        .as_bool()
                    {
                        for mon in &monitors {
                            if mon.h_physical_monitor != 0 {
                                let _ = SetMonitorBrightness(mon.h_physical_monitor, brightness);
                            }
                        }
                        let _ = DestroyPhysicalMonitors(count, monitors.as_mut_ptr());
                    }
                }
                true.into()
            }
            let _ = EnumDisplayMonitors(
                None,
                None,
                Some(monitor_enum_proc),
                LPARAM(brightness as isize),
            );
        }
    }

    fn setup_brightness_worker() {
        let (tx, rx) = mpsc::channel::<u8>();
        if BRIGHTNESS_TX.set(tx).is_err() {
            return;
        }
        let _ = std::thread::Builder::new()
            .name("island-brightness".into())
            .spawn(move || unsafe {
                let _ = CoInitializeEx(None, COINIT_MULTITHREADED);

                let services = (|| -> Option<_> {
                    let locator: IWbemLocator =
                        CoCreateInstance(&WbemLocator, None, CLSCTX_ALL).ok()?;
                    let ns = BSTR::from("root\\WMI");
                    let empty = BSTR::new();
                    let svc = locator
                        .ConnectServer(&ns, &empty, &empty, &empty, 0, &empty, None)
                        .ok()?;
                    let _ = CoSetProxyBlanket(
                        &svc,
                        10,
                        0,
                        PCWSTR::null(),
                        RPC_C_AUTHN_LEVEL_CALL,
                        RPC_C_IMP_LEVEL_IMPERSONATE,
                        None,
                        EOAC_NONE,
                    );
                    Some(svc)
                })();

                let set_brightness_params = services.as_ref().and_then(|svc| {
                    let mut class_def: Option<IWbemClassObject> = None;
                    let mut in_cls: Option<IWbemClassObject> = None;
                    if svc
                        .GetObject(
                            &BSTR::from("WmiMonitorBrightnessMethods"),
                            WBEM_GENERIC_FLAG_TYPE(0),
                            None,
                            Some(&mut class_def),
                            None,
                        )
                        .is_ok()
                    {
                        if let Some(ref def) = class_def {
                            let _ = def.GetMethod(
                                windows::core::w!("WmiSetBrightness"),
                                0i32,
                                &mut in_cls,
                                std::ptr::null_mut(),
                            );
                        }
                    }
                    in_cls
                });

                while let Ok(mut brightness) = rx.recv() {
                    while let Ok(newer) = rx.try_recv() {
                        brightness = newer;
                    }
                    let brightness = brightness.min(100);
                    if let (Some(ref svc), Some(ref in_cls)) =
                        (&services, &set_brightness_params)
                    {
                        let wql = BSTR::from("WQL");
                        let q = BSTR::from("SELECT * FROM WmiMonitorBrightnessMethods");
                        if let Ok(enum_obj) =
                            svc.ExecQuery(&wql, &q, WBEM_GENERIC_FLAG_TYPE(0), None)
                        {
                            let mut row = [None::<IWbemClassObject>; 1];
                            let mut returned = 0u32;
                            while enum_obj.Next(-1i32, &mut row, &mut returned).is_ok()
                                && returned > 0
                            {
                                if let Some(obj) = row[0].take() {
                                    let mut var = VARIANT::default();
                                    if obj
                                        .Get(
                                            windows::core::w!("__RELPATH"),
                                            0i32,
                                            &mut var,
                                            None,
                                            None,
                                        )
                                        .is_ok()
                                    {
                                        let relpath_str =
                                            var.Anonymous.Anonymous.Anonymous.bstrVal.to_string();
                                        let _ = VariantClear(&mut var);
                                        if !relpath_str.is_empty() {
                                            let obj_path = BSTR::from(relpath_str.as_str());
                                            let method_name = BSTR::from("WmiSetBrightness");
                                            if let Ok(in_params) = in_cls.SpawnInstance(0i32) {
                                                let mut b_var = VARIANT::default();
                                                let b_anon = &mut *b_var.Anonymous.Anonymous;
                                                b_anon.vt = VARENUM(17);
                                                b_anon.Anonymous.bVal = brightness;
                                                let _ = in_params.Put(
                                                    windows::core::w!("Brightness"),
                                                    0i32,
                                                    &b_var,
                                                    0,
                                                );
                                                let mut t_var = VARIANT::default();
                                                let t_anon = &mut *t_var.Anonymous.Anonymous;
                                                t_anon.vt = VARENUM(3);
                                                t_anon.Anonymous.lVal = 0i32;
                                                let _ = in_params.Put(
                                                    windows::core::w!("Timeout"),
                                                    0i32,
                                                    &t_var,
                                                    0,
                                                );
                                                let _ = svc.ExecMethod(
                                                    &obj_path,
                                                    &method_name,
                                                    WBEM_GENERIC_FLAG_TYPE(0),
                                                    None,
                                                    Some(&in_params),
                                                    None,
                                                    None,
                                                );
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                    set_physical_monitors_brightness(brightness as u32);
                }
                CoUninitialize();
            });
    }

    pub fn set_brightness(brightness: u8) {
        if let Some(tx) = BRIGHTNESS_TX.get() {
            let _ = tx.send(brightness);
        } else {
            setup_brightness_worker();
            if let Some(tx) = BRIGHTNESS_TX.get() {
                let _ = tx.send(brightness);
            }
        }
    }

    // ── System Settings & Notification Center Openers ───────────────────────

    fn send_win_n() {
        unsafe {
            let make = |vk: VIRTUAL_KEY, up: bool| INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: vk,
                        wScan: 0,
                        dwFlags: if up { KEYEVENTF_KEYUP } else { Default::default() },
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            };
            let inputs = [
                make(VK_LWIN, false),
                make(VK_N, false),
                make(VK_N, true),
                make(VK_LWIN, true),
            ];
            let _ = SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
        }
    }

    pub fn open_system_page(page: &str) -> AppResult<()> {
        if page == "notification-center" {
            send_win_n();
            return Ok(());
        }
        let uri = match page {
            "wifi" => "ms-settings:network-wifi",
            "location" => "ms-settings:privacy-location",
            "bluetooth" => "ms-settings:bluetooth",
            "notifications" => "ms-settings:notifications",
            "batterysaver" => "ms-settings:batterysaver",
            "display" => "ms-settings:display",
            "apps-volume" => "ms-settings:apps-volume",
            _ => return Err(AppError::msg(format!("unknown-page-{page}"))),
        };
        unsafe {
            let _ = ShellExecuteW(
                None,
                &HSTRING::from("open"),
                &HSTRING::from(uri),
                PCWSTR::null(),
                PCWSTR::null(),
                SW_SHOWNORMAL,
            );
        }
        Ok(())
    }

    // ── Snapshot ────────────────────────────────────────────────────────────

    pub fn get_snapshot(force: bool) -> ControlsSnapshot {
        let (wifi_enabled, bluetooth_enabled) = get_radio_states();
        let wifi_ssid = if wifi_enabled { connected_ssid() } else { None };
        let bluetooth_connected_names = if bluetooth_enabled {
            list_bt_devices_sync(false)
                .into_iter()
                .filter(|d| d.connected)
                .map(|d| d.name)
                .collect()
        } else {
            Vec::new()
        };
        let dnd_enabled = read_dnd_state();
        let battery_saver = read_battery_saver();
        let (brightness, brightness_supported) = if !force {
            if let Some((b, sup, at)) = *super::CACHED_BRIGHTNESS.lock() {
                if at.elapsed() < super::BRIGHTNESS_TTL {
                    (b, sup)
                } else {
                    read_and_cache_brightness()
                }
            } else {
                read_and_cache_brightness()
            }
        } else {
            read_and_cache_brightness()
        };
        let sys = live::current_system();
        ControlsSnapshot {
            wifi_enabled,
            wifi_connected: wifi_ssid.is_some(),
            wifi_ssid,
            bluetooth_enabled,
            bluetooth_connected_names,
            dnd_enabled,
            battery_saver,
            brightness,
            brightness_supported,
            volume: sys.volume,
            muted: sys.muted,
            mic_muted: sys.mic_muted,
            keep_awake: sys.keep_awake,
        }
    }

    fn read_and_cache_brightness() -> (u8, bool) {
        let res = match read_wmi_brightness().or_else(read_ddc_brightness) {
            Some(b) => {
                LAST_BRIGHTNESS.store(b, Ordering::Relaxed);
                (b, true)
            }
            None => (LAST_BRIGHTNESS.load(Ordering::Relaxed), false),
        };
        *super::CACHED_BRIGHTNESS.lock() = Some((res.0, res.1, Instant::now()));
        res
    }
}

#[cfg(not(windows))]
mod imp {
    use tauri::AppHandle;

    use super::{BtDevice, ControlsSnapshot, WifiNetworkList, DND_CACHED, LAST_BRIGHTNESS};
    use crate::error::{AppError, AppResult};
    use crate::island::live;
    use std::sync::atomic::Ordering;

    pub fn start(_app: &AppHandle) {}

    pub fn get_snapshot(_force: bool) -> ControlsSnapshot {
        let sys = live::current_system();
        ControlsSnapshot {
            wifi_enabled: false,
            wifi_connected: false,
            wifi_ssid: None,
            bluetooth_enabled: false,
            bluetooth_connected_names: Vec::new(),
            dnd_enabled: DND_CACHED.load(Ordering::Relaxed),
            battery_saver: false,
            brightness: LAST_BRIGHTNESS.load(Ordering::Relaxed),
            brightness_supported: false,
            volume: sys.volume,
            muted: sys.muted,
            mic_muted: sys.mic_muted,
            keep_awake: sys.keep_awake,
        }
    }

    pub fn set_wifi_enabled(_enabled: bool) -> AppResult<bool> {
        Err(AppError::msg("unsupported"))
    }
    pub fn wifi_list() -> AppResult<WifiNetworkList> {
        Ok(WifiNetworkList {
            networks: Vec::new(),
            location_denied: false,
        })
    }
    pub fn wifi_scan() -> AppResult<()> {
        Ok(())
    }
    pub fn wifi_connect(_ssid: &str, _password: Option<&str>) -> AppResult<()> {
        Err(AppError::msg("unsupported"))
    }
    pub fn wifi_disconnect() -> AppResult<()> {
        Err(AppError::msg("unsupported"))
    }
    pub fn wifi_forget(_ssid: &str) -> AppResult<()> {
        Err(AppError::msg("unsupported"))
    }
    pub fn set_bluetooth_enabled(_enabled: bool) -> AppResult<bool> {
        Err(AppError::msg("unsupported"))
    }
    pub fn bluetooth_list() -> AppResult<Vec<BtDevice>> {
        Ok(Vec::new())
    }
    pub fn bluetooth_set_connected(_id: &str, _connected: bool) -> AppResult<()> {
        Err(AppError::msg("unsupported"))
    }
    pub fn set_dnd_enabled(enabled: bool) -> AppResult<bool> {
        Ok(enabled)
    }
    pub fn set_brightness(_brightness: u8) {}
    pub fn open_system_page(_page: &str) -> AppResult<()> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_ddc_brightness_ranges() {
        assert_eq!(normalize_ddc_brightness(0, 50, 100), Some(50));
        assert_eq!(normalize_ddc_brightness(10, 55, 110), Some(45));
        assert_eq!(normalize_ddc_brightness(0, 150, 100), Some(100));
        assert_eq!(normalize_ddc_brightness(50, 50, 50), None);
    }

    #[test]
    fn maps_wlan_security_and_passphrases() {
        assert_eq!(security_label(1, false), "open");
        assert_eq!(security_label(7, true), "wpa2");
        assert_eq!(security_label(9, true), "wpa3");
        assert_eq!(security_label(11, true), "enterprise");
        assert!(!valid_passphrase("short"));
        assert!(valid_passphrase("12345678"));
        assert!(valid_passphrase(&"a".repeat(63)));
        assert!(valid_passphrase(&"ab".repeat(32)));
        assert!(!valid_passphrase(&"zz".repeat(32)));
    }

    #[test]
    fn builds_escaped_wlan_profiles() {
        let xml = profile_xml(
            "Home & <5G>",
            b"Home & <5G>",
            "wpa3",
            false,
            Some("p&ss<word>"),
        );
        assert!(xml.contains("<name>Home &amp; &lt;5G&gt;</name>"));
        assert!(xml.contains("<authentication>WPA3SAE</authentication>"));
        assert!(xml.contains("transitionMode"));
        assert!(xml.contains("<keyMaterial>p&amp;ss&lt;word&gt;</keyMaterial>"));
    }
}
