//! 边缘便签时间与上下文触发器引擎（零轮询调度 + 懒挂载前台监听 + 贴片/牌组智能路由）。
//!
//! 性能守则：
//! 1. 定时/倒计时调度器基于 `tokio::sync::Notify` + `sleep_until(最近一条 fire_at_ms)`，无定时项时永久挂起（0% CPU）。
//! 2. 「下次打开某软件提醒」仅在存在待触发 `@软件` 条目时懒挂载 OS 前台切换钩子（`EVENT_SYSTEM_FOREGROUND`），
//!    触发完毕后立刻摘除，平时 0 线程、0 后台扫描。
//! 3. `@` 联想候选窗口按需快照一次即持久化到 `note_known_apps` 并带中英文缩写索引，后续 0ms 读缓存。

use std::collections::HashSet;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use parking_lot::Mutex;
use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tokio::sync::Notify;

use crate::error::AppResult;
use crate::events;
use crate::platform::{self, ForegroundWatchGuard, WindowHandle};
use crate::state::state;
use crate::storage::note_triggers::{
    self as store, KnownAppEntry, NoteTrigger, NoteTriggerSpec,
};
use crate::storage::{notes as note_store, now_ms};

/// 同一条软件提醒 10 分钟内不重复打扰（防止在两个窗口之间反复切换时狂弹）
const APP_TRIGGER_COOLDOWN_MS: i64 = 10 * 60 * 1000;
/// 切窗防抖：Alt+Tab 快速扫过目标窗口时不误触发
const FG_DEBOUNCE_MS: u64 = 450;
/// 按需快照窗口的最小间隔（30 秒内直接复用 SQLite 记忆表，绝不反复枚举系统窗口）
const SNAPSHOT_MIN_INTERVAL_MS: i64 = 30_000;

static STARTED: AtomicBool = AtomicBool::new(false);
static TIMER_NOTIFY: OnceLock<Arc<Notify>> = OnceLock::new();
static FG_GUARD: OnceLock<Mutex<Option<ForegroundWatchGuard>>> = OnceLock::new();
static FG_DEBOUNCE_GEN: AtomicU64 = AtomicU64::new(0);
static LAST_SNAPSHOT_MS: AtomicI64 = AtomicI64::new(0);

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteTriggerFiredPayload {
    pub trigger: NoteTrigger,
    /// `"widget"`（便签已作为贴片便签常态显示在桌面，由贴片本体轻叩）或 `"deck"`（由边缘牌组轻弹滑出）
    pub target: String,
    /// 目标窗口 label（供前端精准判断由哪一个窗口播放单次提示音）
    pub target_label: Option<String>,
    /// 是否播放轻柔提示音（读取 `settings.notes.reminder_sound`）
    pub play_sound: bool,
}

fn notify_handle() -> Arc<Notify> {
    TIMER_NOTIFY.get_or_init(|| Arc::new(Notify::new())).clone()
}

fn fg_guard_slot() -> &'static Mutex<Option<ForegroundWatchGuard>> {
    FG_GUARD.get_or_init(|| Mutex::new(None))
}

/// 启动零轮询触发器调度器（幂等，只在应用初始化时调一次）。
pub fn start(app: &AppHandle) {
    if STARTED.swap(true, Ordering::AcqRel) {
        return;
    }
    let notify = notify_handle();
    let app_bg = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            let app_q = app_bg.clone();
            let next_fire = tokio::task::spawn_blocking(move || {
                state(&app_q).db.with(|c| store::next_timed_fire_at(c))
            })
            .await
            .ok()
            .and_then(|r| r.ok())
            .flatten();

            let Some(fire_at) = next_fire else {
                notify.notified().await;
                continue;
            };

            let now = now_ms();
            if fire_at <= now {
                let app_claim = app_bg.clone();
                let due = tokio::task::spawn_blocking(move || {
                    state(&app_claim)
                        .db
                        .with(|c| store::claim_due_timed(c, now_ms()))
                })
                .await
                .ok()
                .and_then(|r| r.ok())
                .unwrap_or_default();

                if !due.is_empty() {
                    dispatch_fired(&app_bg, due);
                } else {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                continue;
            }

            let wait_ms = ((fire_at - now) as u64).min(24 * 3_600_000);
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(wait_ms)) => {}
                _ = notify.notified() => {}
            }
        }
    });

    refresh_app_watcher(app);
}

/// 通知定时调度器重新计算唤醒时刻，并按需挂载/摘除前台应用监听钩子。
pub fn wake(app: &AppHandle) {
    if !STARTED.load(Ordering::Acquire) {
        start(app);
    }
    notify_handle().notify_one();
    refresh_app_watcher(app);
}

/// 根据当前是否存在待触发的 `@软件` 提醒，懒挂载或彻底摘除系统前台钩子。
pub fn refresh_app_watcher(app: &AppHandle) {
    let app_bg = app.clone();
    tauri::async_runtime::spawn(async move {
        let app_q = app_bg.clone();
        let count = tokio::task::spawn_blocking(move || {
            state(&app_q).db.with(|c| store::active_app_trigger_count(c))
        })
        .await
        .ok()
        .and_then(|r| r.ok())
        .unwrap_or(0);

        let mut slot = fg_guard_slot().lock();
        if count <= 0 {
            if slot.take().is_some() {
                tracing::debug!("无待触发软件提醒，已摘除前台窗口钩子");
            }
            return;
        }
        if slot.is_some() {
            return;
        }
        let app_cb = app_bg.clone();
        let guard = platform::watch_foreground_changes(Arc::new(move |win: WindowHandle| {
            on_foreground_event(&app_cb, win);
        }));
        if guard.is_some() {
            *slot = guard;
            tracing::debug!(count, "已按需挂载前台窗口钩子（仅用于 @软件 提醒）");
        }
    });
}

fn on_foreground_event(app: &AppHandle, win: WindowHandle) {
    let gen = FG_DEBOUNCE_GEN.fetch_add(1, Ordering::AcqRel) + 1;
    let app_bg = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(FG_DEBOUNCE_MS)).await;
        if FG_DEBOUNCE_GEN.load(Ordering::Acquire) != gen {
            return;
        }
        // 二次确认焦点稳定在同一个窗口且非本程序窗口
        let app_work = app_bg.clone();
        let fired = tokio::task::spawn_blocking(move || -> Vec<NoteTrigger> {
            let Some(fg) = platform::foreground_window() else {
                return Vec::new();
            };
            if fg != win || platform::is_own_window(fg) {
                return Vec::new();
            }
            let Some(info) = platform::app_info_of(fg) else {
                return Vec::new();
            };
            let Some((app_key, display_name, aliases)) =
                normalize_app_entry(&info.name, info.exe_path.as_deref())
            else {
                return Vec::new();
            };

            let _ = state(&app_work).db.with(|c| {
                store::upsert_known_apps(
                    c,
                    &[(app_key.clone(), display_name.clone(), aliases.clone())],
                )
            });

            state(&app_work)
                .db
                .with(|c| {
                    store::on_foreground_app_changed(
                        c,
                        &app_key,
                        now_ms(),
                        APP_TRIGGER_COOLDOWN_MS,
                    )
                })
                .unwrap_or_default()
        })
        .await
        .unwrap_or_default();

        if !fired.is_empty() {
            dispatch_fired(&app_bg, fired);
            refresh_app_watcher(&app_bg);
        }
    });
}

/// 路由到正确的窗口：
/// - 若该便签正以「贴片便签」窗口打开且可见，由贴片本体做物理轻叩动效，边缘牌组不重复弹出；
/// - 否则由边缘牌组（`notes-deck`）单独轻弹滑出该卡片（WS_EX_NOACTIVATE 不抢焦点）。
fn dispatch_fired(app: &AppHandle, triggers: Vec<NoteTrigger>) {
    let play_sound = state(app).settings.read().notes.reminder_sound;
    for (idx, trig) in triggers.into_iter().enumerate() {
        let widget_label = super::live_editor_label_if_visible(app, &trig.note_id);
        let (target, target_label) = if let Some(lbl) = widget_label {
            ("widget".to_string(), Some(lbl))
        } else {
            ("deck".to_string(), Some(super::DECK_WINDOW.to_string()))
        };
        let payload = NoteTriggerFiredPayload {
            trigger: trig,
            target,
            target_label,
            // 同一时刻多条到期时仅第一条发声，避免叠音刺耳
            play_sound: play_sound && idx == 0,
        };
        let _ = app.emit(events::NOTES_TRIGGER_FIRED, &payload);
    }
    let _ = app.emit(events::NOTES_TRIGGERS_CHANGED, "fired");
}

/// 读取当前前台非本程序应用的 canonical key（仅在同步 `@软件` 触发器时按需调用一次）。
pub fn current_external_fg_app_key() -> Option<String> {
    let fg = platform::foreground_window()?;
    if platform::is_own_window(fg) {
        return None;
    }
    let info = platform::app_info_of(fg)?;
    normalize_app_entry(&info.name, info.exe_path.as_deref()).map(|(k, _, _)| k)
}

/// 同步单条便签正文中的所有行内触发器，并唤醒调度器。
pub fn sync_note_triggers(
    app: &AppHandle,
    note_id: &str,
    specs: Vec<NoteTriggerSpec>,
) -> AppResult<Vec<NoteTrigger>> {
    let has_app = specs.iter().any(|s| s.kind.eq_ignore_ascii_case("app"));
    let fg_key = if has_app {
        current_external_fg_app_key()
    } else {
        None
    };
    let (list, mutated) = state(app)
        .db
        .with(|c| store::sync_for_note_tracked(c, note_id, &specs, fg_key.as_deref()))?;
    if mutated {
        wake(app);
        let _ = app.emit(events::NOTES_TRIGGERS_CHANGED, note_id);
    }
    Ok(list)
}

/// 处理用户对单条触发器的操作：pause / resume / snooze / complete / rearm / dismiss。
pub fn handle_action(
    app: &AppHandle,
    id: &str,
    action: &str,
    delta_ms: Option<i64>,
) -> AppResult<Option<NoteTrigger>> {
    let fg_key = if action == "rearm" {
        current_external_fg_app_key()
    } else {
        None
    };
    let updated = state(app).db.with(|c| match action {
        "pause" => store::pause(c, id),
        "resume" => store::resume(c, id),
        "snooze" => store::snooze(c, id, delta_ms.unwrap_or(5 * 60 * 1000)),
        "rearm" => store::rearm_app(c, id, fg_key.as_deref()),
        "dismiss" => store::set_status(c, id, "dismissed"),
        "complete" => store::set_status(c, id, "done"),
        _ => store::get(c, id),
    })?;

    // 点「完成」时，若该行是未勾选的 `- [ ] ...`，自动顺手勾成 `- [x] ...`
    if action == "complete" {
        if let Some(ref trig) = updated {
            let note_id = trig.note_id.clone();
            let raw_token = trig.raw_token.clone();
            if let Ok(note) = state(app).db.with(|c| note_store::get(c, &note_id)) {
                if let Some(next_body) = check_off_todo_line(&note.body, &raw_token) {
                    if let Ok(saved) = state(app).db.with(|c| {
                        note_store::update(
                            c,
                            &note_store::UpdateNoteInput {
                                id: note_id.clone(),
                                body: Some(next_body),
                                ..Default::default()
                            },
                        )
                    }) {
                        crate::sync::on_note_changed(app, &saved);
                        super::folder_sync::on_note_changed(app, &saved);
                        let _ = app.emit(events::NOTES_CHANGED, &saved.id);
                    }
                }
            }
        }
    }

    wake(app);
    let _ = app.emit(events::NOTES_TRIGGERS_CHANGED, id);
    Ok(updated)
}

fn check_off_todo_line(body: &str, raw_token: &str) -> Option<String> {
    if raw_token.trim().is_empty() {
        return None;
    }
    let mut changed = false;
    let lines: Vec<String> = body
        .lines()
        .map(|line| {
            if !changed && line.contains(raw_token) {
                if let Some(idx) = line.find("- [ ]") {
                    changed = true;
                    let mut s = String::with_capacity(line.len());
                    s.push_str(&line[..idx]);
                    s.push_str("- [x]");
                    s.push_str(&line[idx + 5..]);
                    return s;
                }
            }
            line.to_string()
        })
        .collect();
    changed.then(|| lines.join("\n"))
}

/// 按需获取已记忆的应用列表；当 `refresh == true` 且距离上次快照 >= 30s（或库为空）时，
/// 执行**一次性**运行窗口枚举并持久化记住，之后 0 系统调用直接读库。
pub fn get_known_apps(app: &AppHandle, refresh: bool) -> AppResult<Vec<KnownAppEntry>> {
    let existing = state(app).db.with(|c| store::list_known_apps(c, 80))?;
    let now = now_ms();
    let last = LAST_SNAPSHOT_MS.load(Ordering::Acquire);
    let should_snapshot = existing.is_empty() || (refresh && now - last >= SNAPSHOT_MIN_INTERVAL_MS);

    if should_snapshot {
        LAST_SNAPSHOT_MS.store(now, Ordering::Release);
        let mut seen = HashSet::new();
        let mut batch: Vec<(String, String, String)> = Vec::new();
        if let Ok(windows) = platform::enumerate_windows() {
            for w in windows {
                let info = platform::app_info_of(w.handle);
                let (raw_name, exe_path) = match info {
                    Some(ref i) => (i.name.as_str(), i.exe_path.as_deref()),
                    None => (w.app_name.as_str(), None),
                };
                if let Some((key, display, aliases)) = normalize_app_entry(raw_name, exe_path) {
                    if seen.insert(key.clone()) {
                        batch.push((key, display, aliases));
                    }
                }
            }
        }
        if !batch.is_empty() {
            let _ = state(app)
                .db
                .with(|c| store::upsert_known_apps(c, &batch));
            return state(app).db.with(|c| store::list_known_apps(c, 80));
        }
    }

    Ok(existing)
}

/// 规范化应用 key（可执行文件 stem 小写）、友好显示名，以及中英文缩写别名串。
fn normalize_app_entry(
    raw_display: &str,
    exe_path: Option<&Path>,
) -> Option<(String, String, String)> {
    let stem = exe_path
        .and_then(|p| p.file_stem())
        .map(|s| s.to_string_lossy().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let key = stem.unwrap_or_else(|| raw_display.trim().to_ascii_lowercase());
    if key.is_empty()
        || matches!(
            key.as_str(),
            "explorer"
                | "shellexperiencehost"
                | "searchhost"
                | "startmenuexperiencehost"
                | "applicationframehost"
                | "textinputhost"
                | "dwm"
                | "chenocr"
                | "clipflow"
        )
    {
        return None;
    }

    let (friendly, extra_aliases) = known_friendly_and_aliases(&key, raw_display);
    let mut alias_set: Vec<String> = Vec::new();
    alias_set.push(key.clone());
    for token in extra_aliases.split_whitespace() {
        push_unique(&mut alias_set, token.to_ascii_lowercase());
    }
    // 英文单词首字母自动缩写（如 "Visual Studio Code" -> "vsc", "Google Chrome" -> "gc"）
    let words: Vec<&str> = friendly
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect();
    if words.len() >= 2 {
        let acronym: String = words
            .iter()
            .filter_map(|w| w.chars().next())
            .map(|c| c.to_ascii_lowercase())
            .collect();
        if acronym.len() >= 2 {
            push_unique(&mut alias_set, acronym);
        }
    }
    for w in words {
        if w.len() >= 2 {
            push_unique(&mut alias_set, w.to_ascii_lowercase());
        }
    }

    Some((key, friendly, alias_set.join(" ")))
}

fn push_unique(list: &mut Vec<String>, item: String) {
    if !item.is_empty() && !list.iter().any(|x| x == &item) {
        list.push(item);
    }
}

fn known_friendly_and_aliases(key: &str, raw_display: &str) -> (String, &'static str) {
    match key {
        "wechat" | "weixin" => ("微信".into(), "wx weixin wechat"),
        "wxwork" => ("企业微信".into(), "qwx qywx wecom wxwork"),
        "qq" | "tim" => ("QQ".into(), "qq tim"),
        "feishu" | "lark" => ("飞书".into(), "fs feishu lark"),
        "dingtalk" => ("钉钉".into(), "dd ding dingtalk"),
        "wemeetapp" | "wemeet" => ("腾讯会议".into(), "txhy hy wemeet meeting"),
        "code" | "code - insiders" => ("VS Code".into(), "vs vsc vscode code"),
        "cursor" => ("Cursor".into(), "cs cursor"),
        "windsurf" => ("Windsurf".into(), "ws windsurf"),
        "idea64" => ("IntelliJ IDEA".into(), "idea ij intellij"),
        "pycharm64" => ("PyCharm".into(), "pc pycharm"),
        "webstorm64" => ("WebStorm".into(), "ws webstorm"),
        "msedge" => ("Edge".into(), "edge me msedge llq"),
        "chrome" => ("Chrome".into(), "gc chrome llq"),
        "firefox" => ("Firefox".into(), "ff firefox hh"),
        "arc" => ("Arc".into(), "arc"),
        "figma" => ("Figma".into(), "fg figma"),
        "photoshop" => ("Photoshop".into(), "ps photoshop"),
        "obsidian" => ("Obsidian".into(), "ob obs obsidian"),
        "notion" => ("Notion".into(), "nt notion"),
        "telegram" => ("Telegram".into(), "tg telegram"),
        "discord" => ("Discord".into(), "dc discord"),
        "slack" => ("Slack".into(), "sl slack"),
        "cloudmusic" => ("网易云音乐".into(), "wyy music cloudmusic"),
        "qqmusic" => ("QQ音乐".into(), "qqyy qqmusic"),
        "spotify" => ("Spotify".into(), "sp spotify"),
        "jianyingpro" => ("剪映".into(), "jy jianying"),
        "bilibili" => ("哔哩哔哩".into(), "bl blbl bili bilibili"),
        "wps" | "wpsoffice" => ("WPS".into(), "wps"),
        "winword" => ("Word".into(), "word wd doc"),
        "excel" => ("Excel".into(), "excel xls"),
        "powerpnt" => ("PowerPoint".into(), "ppt powerpoint"),
        "windowsterminal" | "wt" => ("终端".into(), "wt zd term terminal"),
        "powershell" | "pwsh" => ("PowerShell".into(), "ps pwsh powershell"),
        "notepad" | "notepad++" => ("记事本".into(), "jsb notepad npp"),
        "steam" => ("Steam".into(), "st steam"),
        _ => {
            let trimmed = raw_display.trim();
            let friendly = if trimmed.is_empty() {
                key.to_string()
            } else {
                trimmed.to_string()
            };
            (friendly, "")
        }
    }
}
