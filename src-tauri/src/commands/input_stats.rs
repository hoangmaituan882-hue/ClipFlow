//! 键盘记录与鼠标里程可视化报告的 Tauri 命令。

use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;

use super::blocking;
use crate::error::AppResult;
use crate::input_stats::{self, InputStatsTick, KnownInputApp};
use crate::platform::InputHardwareSnapshot;
use crate::storage::input_stats::{InputReport, InputReportQuery};

#[tauri::command]
pub async fn input_stats_hardware() -> AppResult<InputHardwareSnapshot> {
    blocking(|| Ok(input_stats::detect_hardware())).await
}

#[tauri::command]
pub async fn input_stats_report(
    app: AppHandle,
    query: InputReportQuery,
) -> AppResult<InputReport> {
    blocking(move || input_stats::query_report(&app, query)).await
}

#[tauri::command]
pub async fn input_stats_today(app: AppHandle) -> AppResult<InputStatsTick> {
    Ok(input_stats::today_tick(&app))
}

#[tauri::command]
pub async fn input_stats_clear(app: AppHandle) -> AppResult<()> {
    blocking(move || input_stats::clear_all(&app)).await
}

#[tauri::command]
pub async fn input_stats_known_apps(app: AppHandle) -> AppResult<Vec<KnownInputApp>> {
    blocking(move || input_stats::known_apps(&app)).await
}

/// 导出当前报告为 JSON 或 CSV（走系统原生「另存为」对话框）。
#[tauri::command]
pub async fn input_stats_export(
    app: AppHandle,
    query: InputReportQuery,
    format: String,
) -> AppResult<Option<String>> {
    blocking(move || {
        let report = input_stats::query_report(&app, query)?;
        let is_csv = format.eq_ignore_ascii_case("csv");
        let ext = if is_csv { "csv" } else { "json" };
        let default_name = format!(
            "ClipFlow-InputReport-{}-{}.{ext}",
            report.start_day, report.end_day
        );
        let picked = app
            .dialog()
            .file()
            .set_file_name(&default_name)
            .add_filter(if is_csv { "CSV" } else { "JSON" }, &[ext])
            .blocking_save_file();
        let Some(path) = picked.and_then(|p| p.into_path().ok()) else {
            return Ok(None);
        };
        if is_csv {
            let mut csv = String::from("\u{FEFF}");
            csv.push_str("# Summary\n");
            csv.push_str("Range,StartDay,EndDay,Keystrokes,MouseMeters,LeftClicks,RightClicks,MiddleClicks,ScrollTicks,ActiveSeconds,MouseDPI\n");
            csv.push_str(&format!(
                "{},{},{},{},{:.2},{},{},{},{},{},{}\n\n",
                report.range,
                report.start_day,
                report.end_day,
                report.total_keystrokes,
                report.total_mouse_meters,
                report.total_left_clicks,
                report.total_right_clicks,
                report.total_middle_clicks,
                report.total_scroll_ticks,
                report.total_active_secs,
                report.mouse_dpi,
            ));
            csv.push_str("# Apps\n");
            csv.push_str("AppName,AppId,Keystrokes,MouseMeters,LeftClicks,RightClicks,ScrollTicks,ActiveSeconds\n");
            for a in &report.apps {
                let name = a.app_name.replace('"', "\"\"");
                csv.push_str(&format!(
                    "\"{}\",\"{}\",{},{:.2},{},{},{},{}\n",
                    name,
                    a.app_id,
                    a.keystrokes,
                    a.mouse_meters,
                    a.left_clicks,
                    a.right_clicks,
                    a.scroll_ticks,
                    a.active_secs,
                ));
            }
            csv.push_str("\n# Keys\nKeyCode,Count\n");
            for k in &report.keys {
                csv.push_str(&format!("{},{}\n", k.key_code, k.count));
            }
            csv.push_str("\n# Combos\nCombo,Count,TopApp\n");
            for c in &report.combos {
                let app_name = c.top_app_name.replace('"', "\"\"");
                csv.push_str(&format!("\"{}\",{},\"{}\"\n", c.combo, c.count, app_name));
            }
            std::fs::write(&path, csv)?;
        } else {
            let json = serde_json::to_string_pretty(&report)?;
            std::fs::write(&path, json)?;
        }
        Ok(Some(path.display().to_string()))
    })
    .await
}
