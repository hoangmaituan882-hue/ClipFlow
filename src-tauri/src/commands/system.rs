//! 设置、外观、热键、密钥、应用信息。

use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

use super::blocking;
use crate::error::{AppError, AppResult};
use crate::hotkeys::{self, HotkeyStatus};
use crate::settings::Settings;
use crate::state::state;
use crate::storage::secrets;
use crate::ocr::siliconflow::SECRET_SILICONFLOW;
use crate::translate::{SECRET_DEEPL, SECRET_OPENAI};
use crate::wm::{self, VisualCapabilities};
use crate::{ocr, translate, tray};

#[tauri::command]
pub async fn settings_get(app: AppHandle) -> AppResult<Settings> {
    Ok(state(&app).settings())
}

#[tauri::command]
pub async fn settings_set(
    app: AppHandle,
    mut settings: Settings,
    base: Option<Settings>,
) -> AppResult<Settings> {
    let st = state(&app);
    let (before, next) = crate::settings::with_settings_lock(|| {
        let before = st.settings();
        if let Some(base_snap) = base {
            if let (Ok(mut srv_v), Ok(base_v), Ok(next_v)) = (
                serde_json::to_value(&before),
                serde_json::to_value(&base_snap),
                serde_json::to_value(&settings),
            ) {
                crate::settings::merge_json_three_way(&mut srv_v, &base_v, &next_v);
                if let Ok(merged) = serde_json::from_value::<Settings>(srv_v) {
                    settings = merged;
                }
            }
        }
        crate::i18n::set_language(&settings.general.language);
        settings.ai.follow_language(crate::i18n::english());
        // 保护后台维护线程刚写入的 last_maintenance，避免前端旧快照保存时将其回退覆盖（I7）
        if let Some(ref prev_maint) = before.screen_record.last_maintenance {
            let incoming_ts = settings
                .screen_record
                .last_maintenance
                .as_ref()
                .map(|m| m.finished_at_ms)
                .unwrap_or(0);
            if incoming_ts < prev_maint.finished_at_ms {
                settings.screen_record.last_maintenance = Some(prev_maint.clone());
            }
        }
        let next = st.update_settings(&app, settings)?;
        Ok::<_, AppError>((before, next))
    })?;

    crate::i18n::set_language(&next.general.language);
    if before.general.language != next.general.language {
        wm::retitle(&app);
    }
    if before.hotkeys != next.hotkeys || before.general.language != next.general.language {
        let ui = app.clone();
        app.run_on_main_thread(move || {
            hotkeys::register_all(&ui);
            tray::rebuild(&ui);
        })?;
    }
    if before.general.auto_start != next.general.auto_start {
        let manager = app.autolaunch();
        let result = if next.general.auto_start {
            manager.enable()
        } else {
            manager.disable()
        };
        if let Err(err) = result {
            tracing::warn!("设置开机自启失败：{err}");
        }
    }
    if before.clipboard.panel_blur != next.clipboard.panel_blur
        || before.clipboard.panel_docked != next.clipboard.panel_docked
        || before.clipboard.panel_style != next.clipboard.panel_style
    {
        let ui = app.clone();
        app.run_on_main_thread(move || crate::clipboard::panel::apply_material(&ui))?;
    }
    if before.clipboard.panel_memory_mode != next.clipboard.panel_memory_mode {
        let ui = app.clone();
        app.run_on_main_thread(move || crate::clipboard::panel::reconfigure_memory_mode(&ui))?;
    }
    if before.capture.overlay_memory_mode != next.capture.overlay_memory_mode {
        let ui = app.clone();
        app.run_on_main_thread(move || crate::capture::overlay::reconfigure_memory_mode(&ui))?;
    }
    if before.translate.selection != next.translate.selection {
        translate::selection::reconfigure(&app);
    }
    if before.notes != next.notes {
        crate::notes::reconfigure(&app);
    }
    if before.input_stats != next.input_stats {
        crate::input_stats::reconfigure(&app);
    }
    if before.island != next.island {
        crate::island::reconfigure(&app);
    }
    if before.focus != next.focus {
        if before.focus.display_mode != next.focus.display_mode {
            crate::focus::widget::clear_manual_hide();
        }
        crate::focus::widget::sync_current(&app);
        crate::island::refresh_native_pill_for_focus(&app);
    }
    if before.screen_record != next.screen_record {
        crate::screen_record::reconfigure(&app);
    }
    if before.screen_record.enabled != next.screen_record.enabled {
        crate::focus::sync_tracker(&app);
    }
    if before.capture.library_auto_ocr != next.capture.library_auto_ocr
        || before.screen_record.enabled != next.screen_record.enabled
        || before.screen_record.idle_ocr_after_secs != next.screen_record.idle_ocr_after_secs
    {
        if !next.capture.library_auto_ocr || next.screen_record.idle_ocr_after_secs == 0 {
            crate::library_ocr::cancel_auto_idle();
        }
        crate::library_ocr::notify_idle_watcher();
    }
    if before.clipboard.otp_expire_secs != next.clipboard.otp_expire_secs {
        crate::otp::notify_inserted();
    }
    if before.general.offline_mode != next.general.offline_mode {
        crate::island::weather::notify_reconfigured();
    }
    if before.clipboard.mail_codes != next.clipboard.mail_codes
        || before.general.offline_mode != next.general.offline_mode
    {
        crate::otp::mail::reconfigure(&app);
    }
    if before.mcp != next.mcp {
        let ui = app.clone();
        std::thread::spawn(move || crate::mcp::reconfigure(&ui));
    }
    if before.plugins != next.plugins {
        let _ = app.emit(crate::events::PLUGINS_CHANGED, ());
    }
    if before.sync != next.sync {
        // 开关局域网、换端口、改设备名、网盘间隔…：按新设置重开（起服务、mDNS 都可能慢一点，别卡住保存）
        let ui = app.clone();
        std::thread::spawn(move || crate::sync::reconfigure(&ui));
    }
    if before.translate.popup.blur != next.translate.popup.blur
        || before.translate.popup.radius != next.translate.popup.radius
    {
        let ui = app.clone();
        app.run_on_main_thread(move || translate::selection::apply_popup_material(&ui))?;
    }
    if before.appearance != next.appearance {
        let ui = app.clone();
        let theme = next.appearance.theme.clone();
        app.run_on_main_thread(move || {
            crate::platform::apply_theme(&ui, &theme);
            wm::refresh_visuals(&ui);
        })?;
    }
    Ok(next)
}

#[tauri::command]
pub async fn settings_reset(app: AppHandle) -> AppResult<Settings> {
    settings_set(app, Settings::default(), None).await
}

#[tauri::command]
pub async fn visuals_get(app: AppHandle) -> AppResult<VisualCapabilities> {
    Ok(wm::visual_capabilities(&app))
}

#[tauri::command]
pub async fn hotkeys_status(app: AppHandle) -> AppResult<Vec<HotkeyStatus>> {
    Ok(state(&app).hotkeys.status())
}

/// 录入快捷键期间暂停全部热键，避免按下的组合直接触发功能。
#[tauri::command]
pub async fn hotkeys_suspend(app: AppHandle) -> AppResult<()> {
    let ui = app.clone();
    app.run_on_main_thread(move || hotkeys::suspend(&ui))?;
    Ok(())
}

#[tauri::command]
pub async fn hotkeys_resume(app: AppHandle) -> AppResult<Vec<HotkeyStatus>> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let ui = app.clone();
    app.run_on_main_thread(move || {
        let _ = tx.send(hotkeys::register_all(&ui));
    })?;
    rx.await.map_err(|_| AppError::msg("注册热键失败"))
}

/// 这个平台的默认热键（设置页"恢复默认"用）。
#[tauri::command]
pub async fn hotkeys_defaults() -> AppResult<crate::settings::HotkeySettings> {
    Ok(Default::default())
}

#[tauri::command]
pub async fn hotkey_validate(accelerator: String) -> AppResult<()> {
    hotkeys::validate(&accelerator).map_err(AppError::Msg)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretsStatus {
    pub deepl: Option<String>,
    pub openai: Option<String>,
    pub siliconflow: Option<String>,
}

#[tauri::command]
pub async fn secrets_status(app: AppHandle) -> AppResult<SecretsStatus> {
    let st = state(&app);
    let get = |k: &str| -> Option<String> {
        st.db
            .with(|c| secrets::get(c, k))
            .ok()
            .flatten()
            .map(|s| secrets::masked(&s))
    };
    Ok(SecretsStatus {
        deepl: get(SECRET_DEEPL),
        openai: get(SECRET_OPENAI),
        siliconflow: get(SECRET_SILICONFLOW),
    })
}

#[tauri::command]
pub async fn secret_set(app: AppHandle, key: String, value: Option<String>) -> AppResult<()> {
    let key = match key.as_str() {
        "deepl" => SECRET_DEEPL,
        "openai" => SECRET_OPENAI,
        "siliconflow" => SECRET_SILICONFLOW,
        _ => return Err(AppError::msg("未知密钥")),
    };
    state(&app)
        .db
        .with(|c| secrets::set(c, key, value.as_deref()))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub version: String,
    pub data_dir: String,
    pub save_dir: String,
    pub default_save_dir: String,
    pub ocr: ocr::EngineStatus,
    pub data_bytes: u64,
    /// 默认的数据位置（和 data_dir 不一样 = 用户改过）
    pub default_data_dir: String,
    /// 上次启动搬数据位置失败的原因
    pub relocate_error: Option<String>,
}

/// 预检目标数据目录：计算同卷、空间、写入权限及是否已有 ClipFlow 数据。`dir` 为空 = 迁回默认位置
#[tauri::command]
pub async fn data_dir_inspect(
    app: AppHandle,
    dir: Option<String>,
) -> AppResult<crate::data_migrate::DataDirInspect> {
    blocking(move || {
        let dir = dir.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(std::path::Path::new);
        Ok(crate::data_migrate::inspect(&app, dir))
    })
    .await
}

/// 切换/迁移数据目录：支持 `"migrate"`（默认，可视化安全迁移后重启）与 `"use_existing"`（校验后直接使用目标目录已有数据）。
#[tauri::command]
pub async fn data_dir_change(
    app: AppHandle,
    dir: Option<String>,
    mode: Option<String>,
) -> AppResult<String> {
    blocking(move || {
        let dir = dir.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(std::path::Path::new);
        crate::data_migrate::execute(&app, dir, mode.as_deref().unwrap_or("migrate"))
    })
    .await
}

/// 设置 → 存储：全量按 9 类真实占用拆分统计
#[tauri::command]
pub async fn storage_breakdown(app: AppHandle) -> AppResult<crate::cleanup::StorageBreakdown> {
    blocking(move || Ok(crate::cleanup::breakdown(&app))).await
}

/// 设置 → 存储：每一类占了多少空间、多少条
#[tauri::command]
pub async fn storage_usage(app: AppHandle) -> AppResult<Vec<crate::cleanup::Usage>> {
    blocking(move || Ok(crate::cleanup::usage(&app))).await
}

/// 清理 `targets`（clipboard / screenshots / ocr / logs）；`olderThanDays` = 0 不论新旧
#[tauri::command]
pub async fn storage_clean(
    app: AppHandle,
    targets: Vec<String>,
    older_than_days: Option<u32>,
) -> AppResult<crate::cleanup::CleanResult> {
    blocking(move || crate::cleanup::clean(&app, &targets, older_than_days.unwrap_or(0))).await
}

/// 前端拼 asset 协议地址要用的数据目录绝对路径（廉价，启动时调一次）。
#[tauri::command]
pub async fn data_dir(app: AppHandle) -> AppResult<String> {
    Ok(state(&app).paths.root().display().to_string())
}

#[tauri::command]
pub async fn app_info(app: AppHandle) -> AppResult<AppInfo> {
    blocking(move || {
        let st = state(&app);
        let settings = st.settings.read().capture.clone();
        Ok(AppInfo {
            version: app.package_info().version.to_string(),
            data_dir: st.paths.root().display().to_string(),
            save_dir: crate::capture::save_directory(&settings, &st.paths)
                .display()
                .to_string(),
            default_save_dir: crate::capture::save_directory(
                &crate::settings::CaptureSettings::default(),
                &st.paths,
            )
            .display()
            .to_string(),
            ocr: ocr::status(&app),
            data_bytes: crate::cleanup::dir_size_excluding(
                st.paths.root(),
                crate::paths::IGNORED_RUNTIME_ENTRIES,
            ),
            default_data_dir: st.paths.default_root.display().to_string(),
            relocate_error: st.paths.relocated.as_ref().and_then(|r| r.as_ref().err().cloned()),
        })
    })
    .await
}

#[tauri::command]
pub async fn open_data_folder(app: AppHandle, which: String) -> AppResult<()> {
    let st = state(&app);
    let root = st.paths.root();
    let path = match which.as_str() {
        "screenshots" | "clipboard" | "ocr" => {
            let dir = root.join(&which);
            std::fs::create_dir_all(&dir)?;
            dir
        }
        "logs" => {
            let dir = st.paths.logs();
            std::fs::create_dir_all(&dir)?;
            dir
        }
        "notes" | "exports" => {
            let dir = root.join(&which);
            if dir.is_dir() { dir } else { root.to_path_buf() }
        }
        "engines" => {
            let (eng, mdl) = (root.join("engines"), root.join("models"));
            if eng.is_dir() { eng } else if mdl.is_dir() { mdl } else { root.to_path_buf() }
        }
        "screen_record" => {
            let custom = st.settings.read().screen_record.capture_dir.trim().to_string();
            if !custom.is_empty() {
                let dir = std::path::PathBuf::from(&custom);
                if !dir.is_dir() {
                    return Err(AppError::msg(format!("自定义屏幕时间目录不存在：{}", dir.display())));
                }
                dir
            } else {
                let dir = root.join("screen_record");
                if dir.is_dir() { dir } else { root.to_path_buf() }
            }
        }
        "save" => {
            let settings = st.settings.read().capture.clone();
            let dir = crate::capture::save_directory(&settings, &st.paths);
            std::fs::create_dir_all(&dir)?;
            // 录制栏上点的：之后退出录制别把焦点抢回截图前的窗口，不然访达窗口被压下去像是关掉了
            st.capture.focus_moved_elsewhere();
            dir
        }
        _ => root.to_path_buf(),
    };
    app.opener()
        .open_path(path.to_string_lossy(), None::<&str>)
        .map_err(|e| AppError::msg(e.to_string()))
}

#[tauri::command]
pub async fn open_url(app: AppHandle, url: String) -> AppResult<()> {
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err(AppError::msg("只能打开网页链接"));
    }
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| AppError::msg(e.to_string()))
}

#[tauri::command]
pub async fn pick_directory(app: AppHandle) -> AppResult<Option<String>> {
    blocking(move || {
        let picked = app
            .dialog()
            .file()
            .set_title("选择文件夹")
            .blocking_pick_folder();
        Ok(picked
            .and_then(|p| p.into_path().ok())
            .map(|p| p.display().to_string()))
    })
    .await
}

#[tauri::command]
pub async fn show_main(app: AppHandle, page: Option<String>) -> AppResult<()> {
    let ui = app.clone();
    app.run_on_main_thread(move || wm::show_main(&ui, page.as_deref()))?;
    Ok(())
}

/// 朗读（翻译面板的小喇叭）。返回错误 "unsupported" 时页面改用浏览器的语音合成
#[tauri::command]
pub async fn speak(app: AppHandle, text: String, lang: String) -> AppResult<()> {
    let sp = crate::state::state(&app)
        .settings
        .read()
        .translate
        .speech
        .clone();
    let options = crate::platform::SpeakOptions {
        rate: sp.rate,
        pitch: sp.pitch,
        voices: sp.voices,
    };
    crate::platform::speak(&text, &lang, &options)
}

#[tauri::command]
pub async fn speak_stop() -> AppResult<()> {
    crate::platform::stop_speaking();
    Ok(())
}

#[tauri::command]
pub async fn speak_status() -> AppResult<bool> {
    Ok(crate::platform::is_speaking())
}

/// 系统里装好的朗读声音（设置页选声音用）
#[tauri::command]
pub async fn speak_voices() -> AppResult<Vec<crate::platform::Voice>> {
    Ok(crate::platform::voices())
}

/// 前端要在截图遮罩关掉之后再提示一句（遮罩里的提示随遮罩一起没了）：走右下角的 toast。
#[tauri::command]
pub async fn toast_show(app: AppHandle, kind: String, message: String) -> AppResult<()> {
    let kind = match kind.as_str() {
        "error" => "error",
        "info" => "info",
        "warn" => "warn",
        _ => "success",
    };
    wm::toast(&app, kind, message);
    Ok(())
}

/// toast 全部消失后由前端调用：藏窗口（诊断模式下顺带恢复抓屏排除）。
/// 显示时走的是原生"显示但不激活"，隐藏也要走原生的，只调 Tauri 的 `hide()` 窗口会一直挂着。
#[tauri::command]
pub async fn toast_hide(app: AppHandle) -> AppResult<()> {
    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        crate::platform::hide_native_toast();
        if let Some(w) = tauri::Manager::get_webview_window(&ui, wm::TOAST) {
            // 先排除再藏：藏起来的窗口在下一帧合成之前还可能被抓到
            wm::conceal_floating(&w);
            crate::platform::hide_window(&w);
        }
    });
    Ok(())
}

/// 调用方窗口一次同时改位置和大小（逻辑像素）。划词面板展开 / 收起 AI 时用，
/// 让窗口一步到位，动画全在页面里做。
#[tauri::command]
pub async fn window_set_bounds(
    window: tauri::WebviewWindow,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    backdrop: Option<BackdropRect>,
) -> AppResult<()> {
    let Some(b) = backdrop else {
        return crate::platform::set_bounds_logical(&window, x, y, width, height);
    };
    // 毛玻璃面板展开 / 收起：窗口挪动和背板范围在 UI 线程上一起改，系统合成时是同一帧
    let s = window.scale_factor()?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    let w = window.clone();
    window.run_on_main_thread(move || {
        crate::platform::set_backdrop_rect(&w, Some(b.physical(s)), 0);
        let _ = tx.send(crate::platform::set_bounds_logical(&w, x, y, width, height));
    })?;
    rx.await
        .map_err(|_| crate::error::AppError::msg("窗口操作被取消"))?
}

/// 窗口里的一块（逻辑像素）。
#[derive(serde::Deserialize, Clone, Copy)]
pub struct BackdropRect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl BackdropRect {
    fn physical(self, s: f64) -> (f32, f32, f32, f32) {
        (
            (self.x * s) as f32,
            (self.y * s) as f32,
            (self.width * s) as f32,
            (self.height * s) as f32,
        )
    }
}

/// 强制隐藏当前窗口（同时清 Win32 WS_VISIBLE 与 tao 内部状态，并重置 Win10 BACKDROP_HIDDEN，避免残留透明吞点浮层）。
#[tauri::command]
pub async fn window_hide(window: tauri::WebviewWindow) -> AppResult<()> {
    let flag = match window.label() {
        "translate" => Some(crate::platform::PopupDismissFlag::Translate),
        "spotlight" => Some(crate::platform::PopupDismissFlag::Spotlight),
        "popmenu" => Some(crate::platform::PopupDismissFlag::Popmenu),
        "screen-time-resume" => Some(crate::platform::PopupDismissFlag::Resume),
        "selbtn" => Some(crate::platform::PopupDismissFlag::SelBtn),
        _ => None,
    };
    if let Some(f) = flag {
        crate::platform::set_popup_dismiss_flag(f, false);
    }
    let w = window.clone();
    window.run_on_main_thread(move || crate::platform::hide_window(&w))?;
    Ok(())
}

/// 窗口只保留一块（逻辑像素）：外面不显示、点击穿透；`rect` 为空 = 整个窗口。
#[tauri::command]
pub async fn window_set_region(
    window: tauri::WebviewWindow,
    rect: Option<BackdropRect>,
) -> AppResult<()> {
    let s = window.scale_factor()?;
    let rect = rect.map(|r| {
        let (x, y, w, h) = r.physical(s);
        (
            x.round() as i32,
            y.round() as i32,
            w.round() as i32,
            h.round() as i32,
        )
    });
    // 在窗口所在的 UI 线程上改：异步线程上跨线程连着改两次（裁上、马上又放开），系统实际生效的先后不一定和
    // 调用顺序一样，最后可能停在"裁上"（剪贴板面板的筛选面板就这样偶尔出不来）
    let (tx, rx) = tokio::sync::oneshot::channel();
    let w = window.clone();
    window.run_on_main_thread(move || {
        crate::platform::set_rect_region(&w, rect);
        let _ = tx.send(());
    })?;
    rx.await
        .map_err(|_| crate::error::AppError::msg("窗口操作被取消"))
}

/// 毛玻璃背板只铺窗口里的一块，`ms` > 0 时动画过去（和页面同一条缓动曲线）；`rect` 为空 = 铺满窗口。
#[tauri::command]
pub async fn window_backdrop(
    window: tauri::WebviewWindow,
    rect: Option<BackdropRect>,
    ms: u32,
) -> AppResult<()> {
    let s = window.scale_factor()?;
    let w = window.clone();
    window.run_on_main_thread(move || {
        crate::platform::set_backdrop_rect(&w, rect.map(|r| r.physical(s)), ms);
    })?;
    Ok(())
}

/// 毛玻璃背板整体淡入 / 淡出（面板出场、收起时和页面的动画一起走）。没挂背板什么都不做。
#[tauri::command]
pub async fn window_backdrop_fade(
    window: tauri::WebviewWindow,
    visible: bool,
    ms: u32,
) -> AppResult<()> {
    let w = window.clone();
    window.run_on_main_thread(move || crate::platform::fade_backdrop(&w, visible, ms))?;
    Ok(())
}

/// 页面已经换成实心底、画完了一帧（截图前，见 `wm::GlassSnapshot`）
#[tauri::command]
pub async fn window_glass_snapshot_ready(window: tauri::WebviewWindow) -> AppResult<()> {
    crate::wm::glass_snapshot_ready(window.label());
    Ok(())
}

/// 窗口的位置和所在屏的可用区域（逻辑像素）。null = 页面自己读 `window.screenX` 那一套就行。
#[tauri::command]
pub async fn window_placement(
    window: tauri::WebviewWindow,
) -> AppResult<Option<crate::platform::WindowPlacement>> {
    Ok(crate::platform::window_placement(&window))
}

/// 让某个浮层（截图遮罩、划词面板……）当键盘焦点窗口。页面别用 `setFocus()`：它会激活整个应用，
/// 主窗口开着的话也会跟着跑到最前面；浮层是不激活应用的面板，这里只让它自己拿焦点。
#[tauri::command]
pub async fn window_take_focus(app: AppHandle, label: String) -> AppResult<()> {
    use tauri::Manager;
    if let Some(w) = app.get_webview_window(&label) {
        if w.is_visible().unwrap_or(false) {
            crate::platform::take_focus(&w)?;
        }
    }
    Ok(())
}

/// 鼠标已经按在窗口边上：跟着鼠标改大小。返回 false = 页面改用 Tauri 的 `startResizeDragging`。
#[tauri::command]
pub async fn window_start_resize(
    window: tauri::WebviewWindow,
    direction: String,
    min_width: f64,
    min_height: f64,
    top_inset: f64,
) -> AppResult<bool> {
    Ok(crate::platform::start_resize_drag(
        &window,
        &direction,
        (min_width, min_height),
        top_inset,
    ))
}

/// 页面加载好了（`src/main.tsx` 渲染完调一次）：按需创建的窗口等到这一下才显示，见 lifecycle.rs。
#[tauri::command]
pub fn window_ready(window: tauri::WebviewWindow) {
    crate::lifecycle::mark_ready(window.label());
}

/// 页面回应"在吗"（见 web_watch.rs）
#[tauri::command]
pub async fn web_pong(window: tauri::WebviewWindow) {
    crate::web_watch::pong(window.label());
}

/// 界面实际用的语言（传入 `setting` 时按该值解析，否则读取已保存设置；「跟随系统」按系统语言定，前后端同源）。
#[tauri::command]
pub async fn ui_language(app: AppHandle, setting: Option<String>) -> AppResult<&'static str> {
    let raw = match setting {
        Some(s) if !s.trim().is_empty() => s,
        _ => state(&app).with_settings(|s| s.general.language.clone()),
    };
    Ok(crate::i18n::resolve(&raw))
}

/// 要用户手动授予的系统权限（macOS 的屏幕录制、辅助功能）。别的平台两项都是 null。
#[tauri::command]
pub async fn permissions_status() -> AppResult<crate::platform::Permissions> {
    Ok(crate::platform::permissions())
}

/// 弹系统的授权引导并打开对应的系统设置页。
#[tauri::command]
pub async fn permission_request(which: crate::platform::Permission) -> AppResult<()> {
    crate::platform::request_permission(which);
    Ok(())
}

#[tauri::command]
pub async fn quit_app(app: AppHandle) -> AppResult<()> {
    crate::quit(&app);
    Ok(())
}

/// 前端异常写进 Rust 日志。截图遮罩是隐藏窗口且没有 devtools，是全项目最深的调试
/// 盲区，里面的异常在界面上完全不可见，只表现为"按 F1 没反应"。
#[tauri::command]
pub fn report_error(window: tauri::Window, scope: String, message: String) {
    tracing::error!(window = window.label(), %scope, "前端错误：{message}");
}

/// 调用方窗口现在是不是前台窗口（剪贴板面板关掉右键菜单后用它判断要不要收起）。
#[tauri::command]
pub async fn window_is_foreground(window: tauri::WebviewWindow) -> AppResult<bool> {
    Ok(crate::platform::window_is_foreground(&window))
}

/// 给 AI 工具用的 MCP 服务的状态（设置页显示地址、令牌、配置示例）。
#[tauri::command]
pub async fn mcp_status(app: AppHandle) -> AppResult<crate::mcp::McpStatus> {
    Ok(crate::mcp::status(&app))
}

/// 换一个 MCP 令牌（之前配好的、填了令牌的客户端要重新配置）。
#[tauri::command]
pub async fn mcp_regenerate_token(app: AppHandle) -> AppResult<crate::mcp::McpStatus> {
    crate::mcp::regenerate_token(&app);
    Ok(crate::mcp::status(&app))
}

/// 真实本地 HTTP 回路验证 MCP 协议握手与能力清单，返回协议版本、工具数与延迟。
#[tauri::command]
pub async fn mcp_self_test(app: AppHandle) -> AppResult<crate::mcp::McpSelfTestResult> {
    Ok(crate::mcp::self_test(&app).await)
}

/// 采集当前应用的实时内存与 WebView / OCR 进程归因快照（只读）。
#[tauri::command]
pub async fn system_memory_snapshot(app: AppHandle) -> AppResult<crate::diagnostics::MemorySnapshot> {
    blocking(move || Ok(crate::diagnostics::snapshot(&app))).await
}

/// 按目标安全释放空闲 OCR 引擎或后台闲置窗口并返回最新内存快照。
#[tauri::command]
pub async fn system_reclaim_memory(
    app: AppHandle,
    target: String,
) -> AppResult<crate::diagnostics::ReclaimResult> {
    blocking(move || Ok(crate::diagnostics::reclaim_memory(&app, &target))).await
}

/// 按模块或具体工具执行定向安全内存回收并返回前后差值与最新快照。
#[tauri::command]
pub async fn system_reclaim_module(
    app: AppHandle,
    module_id: String,
    tool_id: Option<String>,
) -> AppResult<crate::diagnostics::ModuleActionResult> {
    blocking(move || crate::diagnostics::reclaim_module(&app, &module_id, tool_id.as_deref())).await
}

/// 定位并聚焦/脉动/唤起指定窗口或原生静息药丸。
#[tauri::command]
pub async fn system_locate_window(
    app: AppHandle,
    window_id: String,
) -> AppResult<crate::diagnostics::WindowLocateResult> {
    blocking(move || Ok(crate::diagnostics::locate_window(&app, &window_id))).await
}

/// 安全关闭或释放单个窗口并返回最新内存快照。
#[tauri::command]
pub async fn system_close_window(
    app: AppHandle,
    window_id: String,
) -> AppResult<crate::diagnostics::ModuleActionResult> {
    blocking(move || Ok(crate::diagnostics::close_window(&app, &window_id))).await
}

/// 切换指定功能模块开关并触发热重载，返回前后差值与最新内存快照。
#[tauri::command]
pub async fn system_toggle_module(
    app: AppHandle,
    module_id: String,
    enabled: bool,
) -> AppResult<crate::diagnostics::ModuleActionResult> {
    blocking(move || crate::diagnostics::toggle_module(&app, &module_id, enabled)).await
}
