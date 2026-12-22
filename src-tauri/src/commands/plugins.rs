//! 功能插件商店命令：列表、GitHub 远端检查、GitHub 一键下载安装/更新、本地导入、关联、启停与卸载。

use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

use crate::commands::blocking;
use crate::error::{AppError, AppResult};
use crate::plugins::{self, PluginInfo};

#[tauri::command]
pub async fn plugins_list(app: AppHandle) -> AppResult<Vec<PluginInfo>> {
    blocking(move || Ok(plugins::list(&app))).await
}

#[tauri::command]
pub async fn plugins_check_remote(
    app: AppHandle,
    id: Option<String>,
) -> AppResult<Vec<PluginInfo>> {
    plugins::check_remote(&app, id.as_deref()).await
}

#[tauri::command]
pub async fn plugins_download_install(app: AppHandle, id: String) -> AppResult<PluginInfo> {
    plugins::download_and_install(&app, &id).await
}

#[tauri::command]
pub async fn plugins_pick_exe(app: AppHandle) -> AppResult<Option<String>> {
    blocking(move || {
        #[cfg(target_os = "windows")]
        let dialog = app
            .dialog()
            .file()
            .set_title("选择插件可执行文件")
            .add_filter("可执行文件", &["exe"]);
        #[cfg(not(target_os = "windows"))]
        let dialog = app.dialog().file().set_title("选择插件可执行文件");
        let picked = dialog.blocking_pick_file();
        Ok(picked
            .and_then(|p| p.into_path().ok())
            .map(|p| p.display().to_string()))
    })
    .await
}

#[tauri::command]
pub async fn plugins_import_local(
    app: AppHandle,
    id: String,
    source_path: String,
) -> AppResult<PluginInfo> {
    blocking(move || plugins::import_local(&app, &id, &source_path)).await
}

#[tauri::command]
pub async fn plugins_link_local(
    app: AppHandle,
    id: String,
    exe_path: String,
) -> AppResult<PluginInfo> {
    blocking(move || plugins::link_local(&app, &id, &exe_path)).await
}

#[tauri::command]
pub async fn plugins_launch(app: AppHandle, id: String) -> AppResult<PluginInfo> {
    blocking(move || plugins::launch(&app, &id)).await
}

#[tauri::command]
pub async fn plugins_stop(app: AppHandle, id: String) -> AppResult<PluginInfo> {
    blocking(move || plugins::stop(&app, &id)).await
}

#[tauri::command]
pub async fn plugins_open_folder(app: AppHandle, id: String) -> AppResult<()> {
    let dir = plugins::install_dir(&app, &id)?;
    app.opener()
        .open_path(dir.to_string_lossy(), None::<&str>)
        .map_err(|e| AppError::msg(e.to_string()))
}

#[tauri::command]
pub async fn plugins_uninstall(
    app: AppHandle,
    id: String,
    keep_data: Option<bool>,
) -> AppResult<PluginInfo> {
    let keep = keep_data.unwrap_or(true);
    blocking(move || plugins::uninstall(&app, &id, keep)).await
}
