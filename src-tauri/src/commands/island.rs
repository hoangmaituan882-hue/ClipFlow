//! 灵动岛的 Tauri 命令。

use std::path::PathBuf;

use tauri::AppHandle;

use super::blocking;
use crate::error::AppResult;
use crate::island::controls::{self, BtDevice, ControlsSnapshot, WifiNetworkList};
use crate::island::files;
use crate::island::live::{self, MediaSnapshot, SystemSnapshot, VolumePayload};
use crate::island::lyrics::{self, LyricsData};
use crate::island::mixer::{self, AudioAppSession};
use crate::island::weather::{self, WeatherPlace, WeatherSnapshot};
use crate::notes::LogicalRect;
use crate::platform::{self, ClipboardPayload};

/// 前端上报灵动岛当前真正画出来的矩形（窗口逻辑像素），后端据此裁剪窗口区域与判定悬停。
#[tauri::command]
pub async fn island_set_region(
    app: AppHandle,
    rects: Vec<LogicalRect>,
    toolbar: Vec<LogicalRect>,
    canvas_width: u32,
) -> AppResult<()> {
    crate::island::set_region(&app, rects, toolbar, canvas_width);
    Ok(())
}

#[derive(serde::Serialize)]
pub struct ToolbarApp {
    handle: u64,
    name: String,
    icon: Option<String>,
    active: bool,
}

#[tauri::command]
pub async fn island_toolbar_apps(app: AppHandle) -> AppResult<Vec<ToolbarApp>> {
    blocking(move || {
        let foreground = platform::foreground_window();
        let mut seen = std::collections::HashSet::new();
        let mut apps = Vec::new();
        let mut windows = platform::toolbar_windows()?;
        windows.sort_by_key(|win| Some(win.handle) != foreground);
        for win in windows {
            if win.title.trim().is_empty() {
                continue;
            }
            let Some(info) = platform::app_info_of(win.handle) else { continue };
            let Some(path) = info.exe_path else { continue };
            if !seen.insert(path.clone()) {
                continue;
            }
            apps.push(ToolbarApp {
                handle: win.handle.0,
                name: info.name,
                icon: crate::clipboard::app_icon(&app, &path),
                active: Some(win.handle) == foreground,
            });
            if apps.len() == 5 {
                break;
            }
        }
        Ok(apps)
    }).await
}

#[tauri::command]
pub async fn island_toolbar_activate(handle: u64) -> AppResult<()> {
    blocking(move || {
        let windows = platform::toolbar_windows()?;
        let target = windows.iter().find(|win| win.handle.0 == handle && !win.title.trim().is_empty())
            .ok_or_else(|| crate::error::AppError::msg("窗口已关闭"))?;
        platform::focus_window(target.handle)
    }).await
}

#[tauri::command]
pub async fn island_windows_menu(search: bool) -> AppResult<()> {
    platform::open_windows_menu(search)
}

#[tauri::command]
pub async fn island_recent_activity(
    app: AppHandle,
) -> AppResult<Option<crate::screen_record::dynamics::IslandActivity>> {
    blocking(move || crate::screen_record::dynamics::latest_island_activity(&app)).await
}

/// 获取当前系统正在播放的媒体快照（供灵动岛挂载时立即同步首帧状态）。
#[tauri::command]
pub async fn island_media_get() -> AppResult<Option<MediaSnapshot>> {
    Ok(live::current_media())
}

/// 按需拉取当前媒体的专辑封面 Data URL（仅在 `artKey` 变化时调用，避免高频推送大图）。
#[tauri::command]
pub async fn island_media_art() -> AppResult<Option<String>> {
    Ok(live::current_art())
}

/// 控制系统正在播放的媒体：toggle / next / prev / seek。
#[tauri::command]
pub async fn island_media_control(action: String, position_ms: Option<i64>) -> AppResult<()> {
    blocking(move || live::media_control(&action, position_ms)).await
}

/// 开关实时音量峰值推送（仅在岛上需要展示动态声波时开启，平时保持 0 采样开销）。
#[tauri::command]
pub async fn island_audio_levels_watch(wanted: bool) -> AppResult<()> {
    live::set_levels_wanted(wanted);
    Ok(())
}

/// 立即拉取一次系统内存 / 电量 / 音量 / 运行时长快照。
#[tauri::command]
pub async fn island_system_get() -> AppResult<SystemSnapshot> {
    blocking(|| Ok(live::current_system())).await
}

/// 开关系统状态监控 1Hz 推送（仅用户展开「系统状态」小组件时开启）。
#[tauri::command]
pub async fn island_system_watch(wanted: bool) -> AppResult<()> {
    live::set_system_wanted(wanted);
    Ok(())
}

/// 从灵动岛直接调节默认输出设备的主音量 / 静音。
#[tauri::command]
pub async fn island_volume_set(level: Option<f32>, muted: Option<bool>) -> AppResult<VolumePayload> {
    blocking(move || live::set_volume(level, muted)).await
}

/// 切换灵动岛的键盘焦点状态（进入快捷问答 / 翻译 / 待办输入时开启，退出即刻恢复 WS_EX_NOACTIVATE）。
#[tauri::command]
pub async fn island_set_focusable(app: AppHandle, focusable: bool) -> AppResult<()> {
    crate::island::set_focusable(&app, focusable);
    Ok(())
}

/// 收起闲置时通知 WebView2 切入低内存目标（不隐藏窗口），交互恢复前自动切回正常模式。
#[tauri::command]
pub async fn island_set_idle_memory(app: AppHandle, low: bool) -> AppResult<()> {
    crate::island::set_idle_memory(&app, low);
    Ok(())
}

/// 前端收起态稳定静置后请求切入原生分层灵动岛药丸（Windows 零 WebView2 驻留）。
#[tauri::command]
pub async fn island_enter_native_pill(
    app: AppHandle,
    handoff: Option<crate::island::IslandNativePillHandoff>,
) -> AppResult<()> {
    blocking(move || {
        crate::island::enter_native_pill(&app, handoff);
        Ok(())
    })
    .await
}

/// 按曲目信息从 LRCLIB 拉取同步歌词（带内存缓存与离线保护）。
#[tauri::command]
pub async fn island_lyrics_get(
    app: AppHandle,
    track: String,
    artist: String,
    album: String,
    duration_ms: i64,
) -> AppResult<Option<LyricsData>> {
    Ok(lyrics::fetch(&app, &track, &artist, &album, duration_ms).await)
}

/// 把文件暂存托盘里的本地文件写进系统剪贴板（CF_HDROP），可直接粘贴进微信 / 飞书 / 资源管理器。
#[tauri::command]
pub async fn island_copy_files(paths: Vec<String>) -> AppResult<()> {
    let valid: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).filter(|p| p.exists()).collect();
    if valid.is_empty() {
        return Ok(());
    }
    blocking(move || platform::clipboard_write(&ClipboardPayload::Files(valid))).await
}

/// 切换系统默认麦克风静音（开会时在灵动岛一键闭麦）。
#[tauri::command]
pub async fn island_mic_mute_set(muted: bool) -> AppResult<bool> {
    blocking(move || live::set_mic_mute(muted)).await
}

/// 开关防息屏 / 防休眠（咖啡杯 Caffeine 模式）。
#[tauri::command]
pub async fn island_keep_awake_set(enabled: bool) -> AppResult<bool> {
    Ok(live::set_keep_awake(enabled))
}

/// 将托盘里的文件一键打包成 ZIP 并直接放进系统剪贴板，返回压缩包路径。
#[tauri::command]
pub async fn island_zip_files(paths: Vec<String>) -> AppResult<String> {
    let list: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).collect();
    blocking(move || files::zip_files_to_clipboard(&list)).await
}

/// 在系统文件管理器中定位显示该文件。
#[tauri::command]
pub async fn island_reveal_file(app: AppHandle, path: String) -> AppResult<()> {
    files::reveal_file(&app, &PathBuf::from(path))
}

/// 将图片文件直接贴到屏幕最上层（Pin）。
#[tauri::command]
pub async fn island_pin_file(app: AppHandle, path: String) -> AppResult<()> {
    blocking(move || files::pin_image_file(&app, &PathBuf::from(path))).await
}

/// 将图片文件直接送入 ClipFlow OCR 识字（可选自动翻译）。
#[tauri::command]
pub async fn island_ocr_file(app: AppHandle, path: String, translate: bool) -> AppResult<()> {
    blocking(move || files::ocr_image_file(&app, &PathBuf::from(path), translate)).await
}

/// 获取灵动岛天气快照（支持自动定位与多城市切换，带本地 15 分钟磁盘缓存）。
#[tauri::command]
pub async fn island_weather_get(app: AppHandle, force: Option<bool>) -> AppResult<WeatherSnapshot> {
    weather::get_weather(&app, force.unwrap_or(false)).await
}

/// 搜索天气城市 / 区县 / 街道（中文走小米 + 中国天气网，英文走 Open-Meteo）。
#[tauri::command]
pub async fn island_weather_search_city(app: AppHandle, query: String) -> AppResult<Vec<WeatherPlace>> {
    weather::search_cities(&app, &query).await
}

/// 读取命令中心快照（Wi-Fi、蓝牙、勿扰模式、节电模式、亮度与音量状态）；默认走 15s 热缓存，传 `force = true` 强制实测硬件。
#[tauri::command]
pub async fn island_controls_get(force: Option<bool>) -> AppResult<ControlsSnapshot> {
    let force = force.unwrap_or(false);
    blocking(move || Ok(controls::get_snapshot(force))).await
}

/// 切换 Wi-Fi 无线开关。
#[tauri::command]
pub async fn island_wifi_set(enabled: bool) -> AppResult<bool> {
    blocking(move || controls::set_wifi_enabled(enabled)).await
}

/// 获取当前可见 Wi-Fi 网络列表（含信号强度、加密方式、已保存与已连接状态）。
#[tauri::command]
pub async fn island_wifi_list() -> AppResult<WifiNetworkList> {
    blocking(controls::wifi_list).await
}

/// 触发一次 Wi-Fi 扫描（完成后通过 `island-wifi-changed` 事件通知前端）。
#[tauri::command]
pub async fn island_wifi_scan() -> AppResult<()> {
    blocking(controls::wifi_scan).await
}

/// 连接指定 Wi-Fi 网络（支持已保存网络、开放网络及个人 WPA/WPA2/WPA3 密码连接）。
#[tauri::command]
pub async fn island_wifi_connect(ssid: String, password: Option<String>) -> AppResult<()> {
    blocking(move || controls::wifi_connect(&ssid, password.as_deref())).await
}

/// 断开当前 Wi-Fi 连接。
#[tauri::command]
pub async fn island_wifi_disconnect() -> AppResult<()> {
    blocking(controls::wifi_disconnect).await
}

/// 删除已保存的 Wi-Fi 配置文件（忘记网络）。
#[tauri::command]
pub async fn island_wifi_forget(ssid: String) -> AppResult<()> {
    blocking(move || controls::wifi_forget(&ssid)).await
}

/// 切换蓝牙无线开关。
#[tauri::command]
pub async fn island_bluetooth_set(enabled: bool) -> AppResult<bool> {
    blocking(move || controls::set_bluetooth_enabled(enabled)).await
}

/// 获取已配对蓝牙设备列表（含类型、连接状态、实时电量与音频连断支持标记）。
#[tauri::command]
pub async fn island_bluetooth_list() -> AppResult<Vec<BtDevice>> {
    blocking(controls::bluetooth_list).await
}

/// 一键连接或断开已配对的蓝牙音频设备（耳机 / 音箱）。
#[tauri::command]
pub async fn island_bluetooth_connect(id: String, connected: bool) -> AppResult<()> {
    blocking(move || controls::bluetooth_set_connected(&id, connected)).await
}

/// 切换系统勿扰模式（控制 Windows 全局通知弹出）。
#[tauri::command]
pub async fn island_dnd_set(enabled: bool) -> AppResult<bool> {
    blocking(move || controls::set_dnd_enabled(enabled)).await
}

/// 调节屏幕亮度（0..=100，合帧写入内置屏 WMI 与外接屏 DXVA2 DDC/CI）。
#[tauri::command]
pub async fn island_brightness_set(brightness: u8) -> AppResult<u8> {
    Ok(controls::set_brightness(brightness))
}

/// 直达系统设置页或打开系统通知中心（wifi / location / bluetooth / notifications / batterysaver / display / apps-volume / notification-center）。
#[tauri::command]
pub async fn island_open_system_page(page: String) -> AppResult<()> {
    blocking(move || controls::open_system_page(&page)).await
}

/// 列出当前默认播放设备上的按应用音频会话（已按应用合并，含高清图标与瞬时电平）。
#[tauri::command]
pub async fn island_mixer_list(app: AppHandle) -> AppResult<Vec<AudioAppSession>> {
    blocking(move || mixer::list_sessions(&app)).await
}

/// 调节指定应用分组的独立音量 / 静音状态。
#[tauri::command]
pub async fn island_mixer_set(
    app_id: String,
    level: Option<f32>,
    muted: Option<bool>,
) -> AppResult<()> {
    blocking(move || mixer::set_app_volume(&app_id, level, muted)).await
}

/// 一键重置所有应用音量为 100% 并解除静音。
#[tauri::command]
pub async fn island_mixer_reset() -> AppResult<()> {
    blocking(mixer::reset_all_volumes).await
}

/// 开启或关闭按应用分轨混音器的实时电平推送（仅打开混音子页时启用，平时 0 唤醒）。
#[tauri::command]
pub async fn island_mixer_watch(app: AppHandle, wanted: bool) -> AppResult<()> {
    mixer::set_watch_wanted(&app, wanted);
    Ok(())
}
