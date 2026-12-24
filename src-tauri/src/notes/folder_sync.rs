//! 自定义便签文件夹实时 `.md` 同步引擎（兼容 Obsidian Vault Properties）：
//! - 当用户在设置中配置了 `notes.notes_folder` 时，每条便签都会自动输出为 `<标题>.md` 并带 YAML Frontmatter
//!   （`title` / `clipflow-note-id` / `created` / `updated` / `color` / `font` / `status`）
//! - 本地编辑、勾选待办、改标题/改色/改字体/删除立即同步到文件夹（改标题自动重命名旧文件、重名自动附 4 位短 ID）
//! - 轻量后台轮询监听文件夹变化：在 Obsidian 或外部编辑器里修改 `.md` 后自动回写本地数据库并刷新贴纸

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use chrono::{DateTime, SecondsFormat, TimeZone, Utc};
use parking_lot::{Condvar, Mutex};
use tauri::{AppHandle, Emitter};
use tauri_plugin_opener::OpenerExt;

use crate::error::{AppError, AppResult};
use crate::events;
use crate::state::state;
use crate::storage::notes::{self as store, NewNoteInput, NoteItem, NoteQuery, UpdateNoteInput};

#[derive(Clone, Debug, PartialEq, Eq)]
struct FileStamp {
    mtime_ms: i64,
    len: u64,
    note_id: String,
}

#[derive(Default)]
struct FolderSyncState {
    active_dir: Option<PathBuf>,
    /// note_id -> 当前该便签对应的 .md 文件路径
    id_to_path: HashMap<String, PathBuf>,
    /// path -> 上次同步时的 (mtime_ms, len, note_id)，防止自身写入触发反向回声
    stamps: HashMap<PathBuf, FileStamp>,
}

static STATE: OnceLock<Mutex<FolderSyncState>> = OnceLock::new();
/// 串行化所有磁盘 .md 读写/重命名/删除与后台轮询，防止高频自动保存触发并发竞态
static IO_LOCK: Mutex<()> = Mutex::new(());
static WATCHER_STARTED: AtomicBool = AtomicBool::new(false);
static WATCHER_WAKE_SEQ: Mutex<u64> = Mutex::new(0);
static WATCHER_WAKE_CV: Condvar = Condvar::new();

const POLL_ACTIVE_MS: u64 = 1_800;
const POLL_QUIET_MS: u64 = 5_000;
const QUIET_TICKS_BEFORE_BACKOFF: u32 = 10;

fn notify_watcher() {
    let mut seq = WATCHER_WAKE_SEQ.lock();
    *seq = seq.wrapping_add(1);
    WATCHER_WAKE_CV.notify_all();
}

fn sync_state() -> &'static Mutex<FolderSyncState> {
    STATE.get_or_init(|| Mutex::new(FolderSyncState::default()))
}

fn configured_dir(app: &AppHandle) -> Option<PathBuf> {
    let st = state(app);
    let guard = st.settings.read();
    let trimmed = guard.notes.notes_folder.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(PathBuf::from(trimmed))
    }
}

fn file_mtime_len(path: &Path) -> Option<(i64, u64)> {
    let meta = std::fs::metadata(path).ok()?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or_else(|| {
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0)
        });
    Some((mtime, meta.len()))
}

fn format_iso(ms: i64) -> String {
    Utc.timestamp_millis_opt(ms)
        .single()
        .unwrap_or_else(Utc::now)
        .to_rfc3339_opts(SecondsFormat::Secs, true)
}

fn parse_iso_ms(raw: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(raw.trim())
        .ok()
        .map(|dt| dt.timestamp_millis())
}

fn yaml_color_label(color: &str) -> String {
    match color {
        "yellow" => "Butter".into(),
        "coral" => "Coral".into(),
        "green" => "Mint".into(),
        "blue" => "Sky".into(),
        "purple" => "Lavender".into(),
        other => other.to_string(),
    }
}

fn parse_yaml_color(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "butter" | "yellow" => "yellow".into(),
        "coral" | "peach" | "orange" => "coral".into(),
        "mint" | "green" => "green".into(),
        "sky" | "blue" => "blue".into(),
        "lavender" | "purple" | "violet" => "purple".into(),
        other => store::normalize_color(other),
    }
}

fn yaml_escape(val: &str) -> String {
    let clean = val.replace(['\r', '\n'], " ");
    let needs_quote = clean.is_empty()
        || clean.starts_with([' ', '-', '?', ':', '#', '[', ']', '{', '}', ',', '&', '*', '!', '|', '>', '\'', '"', '%', '@', '`'])
        || clean.contains(": ")
        || clean.ends_with([':', ' ']);
    if needs_quote {
        format!("\"{}\"", clean.replace('\\', "\\\\").replace('"', "\\\""))
    } else {
        clean
    }
}

fn yaml_unescape(raw: &str) -> String {
    let s = raw.trim();
    if s.len() >= 2 && s.starts_with('"') && s.ends_with('"') {
        s[1..s.len() - 1]
            .replace("\\\"", "\"")
            .replace("\\\\", "\\")
    } else if s.len() >= 2 && s.starts_with('\'') && s.ends_with('\'') {
        s[1..s.len() - 1].replace("''", "'")
    } else {
        s.to_string()
    }
}

/// 将单条便签序列化为 Obsidian 兼容的 YAML Frontmatter + Markdown 正文。
pub fn format_obsidian_markdown(note: &NoteItem) -> String {
    let mut out = String::with_capacity(note.body.len() + 256);
    out.push_str("---\n");
    out.push_str(&format!("title: {}\n", yaml_escape(note.title.trim())));
    out.push_str(&format!("clipflow-note-id: {}\n", note.id));
    out.push_str(&format!("created: {}\n", format_iso(note.created_at)));
    out.push_str(&format!("updated: {}\n", format_iso(note.updated_at)));
    out.push_str(&format!("color: {}\n", yaml_escape(&yaml_color_label(&note.color))));
    if !note.font.trim().is_empty() {
        out.push_str(&format!("font: {}\n", yaml_escape(&note.font)));
    }
    if let Some(appearance) = &note.appearance {
        out.push_str(&format!("appearance: {}\n", yaml_escape(&appearance.to_string())));
    }
    if note.status == "archived" {
        out.push_str("status: archived\n");
    }
    out.push_str("---\n\n");
    out.push_str(note.body.trim_end_matches('\r'));
    if !out.ends_with('\n') {
        out.push('\n');
    }
    out
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParsedMarkdownNote {
    pub id: Option<String>,
    pub title: String,
    pub body: String,
    pub color: Option<String>,
    pub font: Option<String>,
    pub appearance: Option<serde_json::Value>,
    pub status: Option<String>,
    pub updated_at: Option<i64>,
}

/// 解析带（或不带）YAML Frontmatter 的 `.md` 文件。
pub fn parse_obsidian_markdown(raw: &str, fallback_title: &str) -> ParsedMarkdownNote {
    let normalized = raw.strip_prefix('\u{feff}').unwrap_or(raw).replace("\r\n", "\n");
    let mut id = None;
    let mut title: Option<String> = None;
    let mut color = None;
    let mut font = None;
    let mut appearance = None;
    let mut status = None;
    let mut updated_at = None;
    let mut body = normalized.as_str();

    if let Some(after_open) = normalized.strip_prefix("---\n") {
        if let Some(end_idx) = after_open.find("\n---") {
            let fm = &after_open[..end_idx];
            let rest = &after_open[end_idx + 4..];
            body = rest.strip_prefix('\n').unwrap_or(rest).trim_start_matches('\n');
            for line in fm.lines() {
                if let Some((k, v)) = line.split_once(':') {
                    let key = k.trim().to_ascii_lowercase();
                    let val = yaml_unescape(v);
                    match key.as_str() {
                        "clipflow-note-id" | "holdmynotes-id" | "note-id" => {
                            if !val.is_empty() {
                                id = Some(val);
                            }
                        }
                        "title" => {
                            title = Some(val);
                        }
                        "color" => {
                            if !val.is_empty() {
                                color = Some(parse_yaml_color(&val));
                            }
                        }
                        "appearance" => {
                            appearance = serde_json::from_str::<serde_json::Value>(&val)
                                .ok().filter(|v| v.is_object());
                        }
                        "font" => {
                            font = Some(store::normalize_font(&val));
                        }
                        "status" => {
                            if !val.is_empty() {
                                status = Some(store::normalize_status(&val).to_string());
                            }
                        }
                        "updated" => {
                            updated_at = parse_iso_ms(&val);
                        }
                        _ => {}
                    }
                }
            }
        }
    }

    let final_title = title.unwrap_or_else(|| fallback_title.to_string());
    let final_body = body.trim_end_matches('\n').to_string();
    ParsedMarkdownNote {
        id,
        title: final_title,
        body: final_body,
        color,
        font,
        appearance,
        status,
        updated_at,
    }
}

fn sanitize_stem(title: &str) -> String {
    let mut out = String::with_capacity(title.len());
    for ch in title.trim().chars() {
        let bad = matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || ch.is_control();
        out.push(if bad { '_' } else { ch });
    }
    let trimmed = out.trim().trim_matches('.');
    let limited: String = trimmed.chars().take(60).collect();
    if limited.is_empty() {
        "Untitled".into()
    } else {
        limited
    }
}

fn short_id_tag(id: &str) -> String {
    id.chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(4)
        .collect::<String>()
        .to_ascii_uppercase()
}

fn scan_dir_ids(dir: &Path) -> HashMap<String, PathBuf> {
    let mut map = HashMap::new();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return map;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("md"))
        {
            if let Ok(raw) = std::fs::read_to_string(&path) {
                let stem = path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("Untitled");
                let parsed = parse_obsidian_markdown(&raw, stem);
                if let Some(id) = parsed.id {
                    map.insert(id, path);
                }
            }
        }
    }
    map
}

fn file_belongs_to(path: &Path, note_id: &str) -> bool {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| parse_obsidian_markdown(&raw, "").id)
        .is_some_and(|id| id == note_id)
}

fn pick_target_path(dir: &Path, note: &NoteItem, existing_path: Option<&Path>) -> PathBuf {
    let stem = sanitize_stem(&note.title);
    let base = dir.join(format!("{stem}.md"));
    if existing_path.is_some_and(|p| p == base) || !base.exists() || file_belongs_to(&base, &note.id)
    {
        return base;
    }
    let tag = short_id_tag(&note.id);
    let tagged = dir.join(format!("{stem} {tag}.md"));
    if existing_path.is_some_and(|p| p == tagged)
        || !tagged.exists()
        || file_belongs_to(&tagged, &note.id)
    {
        return tagged;
    }
    dir.join(format!("{stem} {}.md", &note.id.chars().take(8).collect::<String>()))
}

/// 将单条便签同步写入指定目录，返回最终写入的 `.md` 路径。
pub fn write_note_to_dir(dir: &Path, note: &NoteItem) -> AppResult<PathBuf> {
    let _io = IO_LOCK.lock();
    write_note_to_dir_locked(dir, note)
}

fn write_note_to_dir_locked(dir: &Path, note: &NoteItem) -> AppResult<PathBuf> {
    std::fs::create_dir_all(dir)?;
    let existing = {
        let mut st = sync_state().lock();
        if st.active_dir.as_deref() != Some(dir) {
            st.active_dir = Some(dir.to_path_buf());
            st.id_to_path = scan_dir_ids(dir);
            st.stamps.clear();
        }
        st.id_to_path.get(&note.id).cloned()
    };

    let target = pick_target_path(dir, note, existing.as_deref());
    let content = format_obsidian_markdown(note);

    // 若内容完全一致且文件名未变，跳过落盘减少磁盘抖动与外部工具重载
    let unchanged = existing.as_deref() == Some(target.as_path())
        && std::fs::read_to_string(&target).ok().as_deref() == Some(content.as_str());

    if !unchanged {
        std::fs::write(&target, content.as_bytes())?;
    }

    if let Some(old_path) = existing {
        if old_path != target && old_path.exists() && file_belongs_to(&old_path, &note.id) {
            let _ = std::fs::remove_file(&old_path);
            sync_state().lock().stamps.remove(&old_path);
        }
    }

    if let Some((mtime_ms, len)) = file_mtime_len(&target) {
        let mut st = sync_state().lock();
        st.id_to_path.insert(note.id.clone(), target.clone());
        st.stamps.insert(
            target.clone(),
            FileStamp {
                mtime_ms,
                len,
                note_id: note.id.clone(),
            },
        );
    }
    Ok(target)
}

/// 从指定目录移除对应便签的 `.md` 文件（仅删除 `clipflow-note-id` 匹配的文件，绝不误删用户其他笔记）。
pub fn remove_note_from_dir(dir: &Path, note_id: &str) {
    let _io = IO_LOCK.lock();
    let tracked = {
        let mut st = sync_state().lock();
        if st.active_dir.as_deref() != Some(dir) {
            st.active_dir = Some(dir.to_path_buf());
            st.id_to_path = scan_dir_ids(dir);
            st.stamps.clear();
        }
        st.id_to_path.remove(note_id)
    };
    if let Some(path) = tracked {
        if path.exists() && file_belongs_to(&path, note_id) {
            let _ = std::fs::remove_file(&path);
        }
        sync_state().lock().stamps.remove(&path);
    }
}

/// 异步触发单条便签落盘到自定义 `.md` 文件夹（零阻塞 IPC）。
pub fn on_note_changed(app: &AppHandle, note: &NoteItem) {
    let Some(dir) = configured_dir(app) else {
        return;
    };
    let app = app.clone();
    let id = note.id.clone();
    std::thread::spawn(move || {
        let _io = IO_LOCK.lock();
        // Workers can arrive out of order. Never resurrect a deleted note or export an older body.
        let Ok(note) = state(&app).db.with(|c| store::get(c, &id)) else {
            return;
        };
        if let Err(err) = write_note_to_dir_locked(&dir, &note) {
            tracing::warn!(note_id = %note.id, "同步便签到 .md 文件夹失败：{err}");
        }
    });
}

/// 异步触发从自定义 `.md` 文件夹删除已删除便签的文件。
pub fn on_note_deleted(app: &AppHandle, note_id: &str) {
    let Some(dir) = configured_dir(app) else {
        return;
    };
    let id = note_id.to_string();
    std::thread::spawn(move || {
        remove_note_from_dir(&dir, &id);
    });
}

/// 立即双向同步整个自定义便签文件夹：先写出全部数据库便签，再扫描导入外部新建/更新的 `.md`。
pub fn sync_all_now(app: &AppHandle) -> AppResult<usize> {
    let Some(dir) = configured_dir(app) else {
        return Err(AppError::msg("请先在「设置 → 便签」中选择便签文件夹位置"));
    };
    let _io = IO_LOCK.lock();
    std::fs::create_dir_all(&dir)?;
    let notes = state(app)
        .db
        .with(|c| store::list(c, &NoteQuery::default()))?;
    let mut written = 0usize;
    for note in &notes {
        write_note_to_dir_locked(&dir, note)?;
        written += 1;
    }
    let imported = poll_dir_once_locked(app, &dir);
    Ok(written + imported)
}

/// 打开自定义便签文件夹（系统资源管理器 / Finder）。
pub fn open_folder(app: &AppHandle) -> AppResult<()> {
    let Some(dir) = configured_dir(app) else {
        return Err(AppError::msg("尚未设置自定义便签文件夹"));
    };
    std::fs::create_dir_all(&dir)?;
    app.opener()
        .open_path(dir.to_string_lossy(), None::<&str>)
        .map_err(|e| AppError::msg(e.to_string()))
}

/// 应用启动或设置修改时调用：若配置了新目录则立即同步全部便签并启动轻量双向监听线程。
pub fn reconfigure(app: &AppHandle) {
    let dir = configured_dir(app);
    let changed = {
        let mut st = sync_state().lock();
        let prev = st.active_dir.clone();
        if prev != dir {
            st.active_dir = dir.clone();
            st.id_to_path.clear();
            st.stamps.clear();
            true
        } else {
            false
        }
    };
    notify_watcher();
    if let Some(target_dir) = dir {
        if changed {
            let app_bg = app.clone();
            std::thread::spawn(move || {
                if let Err(err) = sync_all_now(&app_bg) {
                    tracing::warn!(dir = %target_dir.display(), "初始化便签 .md 文件夹同步失败：{err}");
                }
            });
        }
        start_watcher(app);
    }
}

fn start_watcher(app: &AppHandle) {
    if WATCHER_STARTED
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        notify_watcher();
        return;
    }
    let app = app.clone();
    let _ = std::thread::Builder::new()
        .name("notes-md-folder-sync".into())
        .spawn(move || {
            let mut quiet_ticks: u32 = 0;
            loop {
                let seen = *WATCHER_WAKE_SEQ.lock();
                let Some(dir) = configured_dir(&app) else {
                    // 未配置便签文件夹时零唤醒无限期挂起，等待设置变更唤醒
                    quiet_ticks = 0;
                    let mut seq = WATCHER_WAKE_SEQ.lock();
                    if *seq == seen {
                        WATCHER_WAKE_CV.wait(&mut seq);
                    }
                    continue;
                };
                let wait_ms = if quiet_ticks >= QUIET_TICKS_BEFORE_BACKOFF {
                    POLL_QUIET_MS
                } else {
                    POLL_ACTIVE_MS
                };
                {
                    let mut seq = WATCHER_WAKE_SEQ.lock();
                    if *seq == seen {
                        let _ = WATCHER_WAKE_CV.wait_for(&mut seq, Duration::from_millis(wait_ms));
                    }
                }
                let Some(dir_now) = configured_dir(&app) else {
                    quiet_ticks = 0;
                    continue;
                };
                if dir_now != dir {
                    quiet_ticks = 0;
                }
                if !dir_now.is_dir() {
                    quiet_ticks = QUIET_TICKS_BEFORE_BACKOFF;
                    continue;
                }
                let changed = poll_dir_once(&app, &dir_now);
                if changed > 0 {
                    quiet_ticks = 0;
                } else {
                    quiet_ticks = quiet_ticks.saturating_add(1);
                }
            }
        });
}

/// 扫描一次目录中的外部修改（如在 Obsidian 中修改了文字或勾选了复选框），回写数据库并通知前端刷新。
fn poll_dir_once(app: &AppHandle, dir: &Path) -> usize {
    let _io = IO_LOCK.lock();
    poll_dir_once_locked(app, dir)
}

fn poll_dir_once_locked(app: &AppHandle, dir: &Path) -> usize {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    let mut changed_count = 0usize;

    for entry in entries.flatten() {
        let path = entry.path();
        if !path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("md"))
        {
            continue;
        }
        let Some((mtime_ms, len)) = file_mtime_len(&path) else {
            continue;
        };
        let known = sync_state().lock().stamps.get(&path).cloned();
        if let Some(ref stamp) = known {
            if stamp.mtime_ms == mtime_ms && stamp.len == len {
                continue;
            }
        }
        let Ok(raw) = std::fs::read_to_string(&path) else {
            continue;
        };
        let stem = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("Untitled");
        let parsed = parse_obsidian_markdown(&raw, stem);

        if let Some(note_id) = parsed.id.clone() {
            let existing = state(app).db.with(|c| store::get(c, &note_id)).ok();
            if let Some(local) = existing {
                let title_diff = parsed.title != local.title;
                let body_diff = parsed.body != local.body;
                let color_diff = parsed.color.as_ref().is_some_and(|c| *c != local.color);
                let font_diff = parsed.font.as_ref().is_some_and(|f| *f != local.font);
                let appearance_diff = parsed.appearance.is_some() && parsed.appearance != local.appearance;
                if title_diff || body_diff || color_diff || font_diff || appearance_diff {
                    if let Ok(updated) = state(app).db.with(|c| {
                        store::update(
                            c,
                            &UpdateNoteInput {
                                id: note_id.clone(),
                                title: title_diff.then_some(parsed.title.clone()),
                                body: body_diff.then_some(parsed.body.clone()),
                                color: color_diff.then(|| parsed.color.clone()).flatten(),
                                font: font_diff.then(|| parsed.font.clone()).flatten(),
                                pinned: None,
                                expected_revision: Some(local.revision),
                                appearance: parsed.appearance.clone(),
                            },
                        )
                    }) {
                        crate::sync::on_note_changed(app, &updated);
                        let _ = app.emit(events::NOTES_CHANGED, &updated.id);
                        changed_count += 1;
                    } else {
                        continue;
                    }
                }
                if let Some(st_val) = parsed.status {
                    if st_val != local.status {
                        if state(app)
                            .db
                            .with(|c| store::set_status(c, &[note_id.clone()], &st_val))
                            .is_ok()
                        {
                            let _ = app.emit(events::NOTES_CHANGED, &note_id);
                            changed_count += 1;
                        }
                    }
                }
                let mut st = sync_state().lock();
                st.id_to_path.insert(note_id.clone(), path.clone());
                st.stamps.insert(
                    path,
                    FileStamp {
                        mtime_ms,
                        len,
                        note_id,
                    },
                );
            } else {
                // 文件夹里有带 ID 但本地尚未存在的 .md（如换设备同步过来的 Vault）→ 导入
                let now = parsed.updated_at.unwrap_or_else(crate::storage::now_ms);
                let item = NoteItem {
                    revision: 1,
                    appearance: parsed.appearance,
                    id: note_id.clone(),
                    title: parsed.title,
                    body: parsed.body,
                    color: parsed.color.unwrap_or_else(|| "green".into()),
                    font: parsed.font.unwrap_or_default(),
                    status: parsed.status.unwrap_or_else(|| "active".into()),
                    sort_order: 0,
                    pinned: false,
                    created_at: now,
                    updated_at: now,
                    archived_at: None,
                    folder_id: None,
                };
                if state(app)
                    .db
                    .with(|c| store::upsert_remote(c, &item))
                    .unwrap_or(false)
                {
                    let _ = app.emit(events::NOTES_CHANGED, &note_id);
                    changed_count += 1;
                }
                let mut st = sync_state().lock();
                st.id_to_path.insert(note_id.clone(), path.clone());
                st.stamps.insert(
                    path,
                    FileStamp {
                        mtime_ms,
                        len,
                        note_id,
                    },
                );
            }
        } else if known.is_none() {
            // 用户在 Obsidian 文件夹里手工新建了不含 ID 的普通 .md → 导入并补写 frontmatter
            let default_color = state(app).settings.read().notes.default_color.clone();
            if let Ok(created) = state(app).db.with(|c| {
                store::create(
                    c,
                    &NewNoteInput {
                        title: Some(parsed.title),
                        body: Some(parsed.body),
                        color: parsed.color.or(Some(default_color)),
                        font: parsed.font,
                        appearance: parsed.appearance,
                        folder_id: None,
                        insert_top: Some(true),
                    },
                )
            }) {
                let content = format_obsidian_markdown(&created);
                let _ = std::fs::write(&path, content.as_bytes());
                if let Some((nm, nl)) = file_mtime_len(&path) {
                    let mut st = sync_state().lock();
                    st.id_to_path.insert(created.id.clone(), path.clone());
                    st.stamps.insert(
                        path,
                        FileStamp {
                            mtime_ms: nm,
                            len: nl,
                            note_id: created.id.clone(),
                        },
                    );
                }
                crate::sync::on_note_changed(app, &created);
                let _ = app.emit(events::NOTES_CHANGED, &created.id);
                changed_count += 1;
            }
        }
    }

    changed_count
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    fn sample_note(id: &str, title: &str, body: &str) -> NoteItem {
        NoteItem {
            revision: 1,
            appearance: None,
            id: id.to_string(),
            title: title.to_string(),
            body: body.to_string(),
            color: "green".into(),
            font: "helvetica".into(),
            status: "active".into(),
            sort_order: 0,
            pinned: false,
            created_at: 1_757_874_007_000,
            updated_at: 1_757_874_032_000,
            archived_at: None,
            folder_id: None,
        }
    }

    #[test]
    fn obsidian_frontmatter_roundtrip_preserves_metadata_and_markdown() {
        let mut note = sample_note(
            "AC64EF88-A02F-4451-8DDC-96B77382BC36",
            "Syncs with Obsidian",
            "## This is heading 2\n\n[This is link to google](https://google.com)\n\n- [x] Apple\n- [ ] Ginger",
        );
        note.appearance = Some(serde_json::json!({"version":1,"paper":{"pattern":"grid"}}));
        let md = format_obsidian_markdown(&note);
        assert!(md.contains("title: Syncs with Obsidian"));
        assert!(md.contains("clipflow-note-id: AC64EF88-A02F-4451-8DDC-96B77382BC36"));
        assert!(md.contains("color: Mint"));
        assert!(md.contains("font: helvetica"));
        assert!(md.contains("## This is heading 2"));
        assert!(md.contains("[This is link to google](https://google.com)"));

        let parsed = parse_obsidian_markdown(&md, "fallback");
        assert_eq!(parsed.appearance, note.appearance);
        assert_eq!(parsed.id.as_deref(), Some(note.id.as_str()));
        assert_eq!(parsed.title, "Syncs with Obsidian");
        assert_eq!(parsed.color.as_deref(), Some("green"));
        assert_eq!(parsed.font.as_deref(), Some("helvetica"));
        assert_eq!(parsed.body, note.body);
    }

    #[test]
    fn folder_sync_writes_renames_deduplicates_and_removes() {
        let dir = std::env::temp_dir().join(format!("clipflow-md-sync-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();

        let mut a = sample_note("11111111-aaaa-bbbb-cccc-000000000001", "Draft", "Hello");
        let p1 = write_note_to_dir(&dir, &a).unwrap();
        assert_eq!(p1.file_name().unwrap(), "Draft.md");
        assert!(p1.exists());

        // 同名不同便签自动追加 4 位短 ID，互不覆盖
        let b = sample_note("A7D50000-aaaa-bbbb-cccc-000000000002", "Draft", "Second");
        let p2 = write_note_to_dir(&dir, &b).unwrap();
        assert_eq!(p2.file_name().unwrap(), "Draft A7D5.md");
        assert!(p1.exists() && p2.exists());

        // 改标题自动重命名旧文件
        a.title = "Syncs with Obsidian".into();
        let p1_renamed = write_note_to_dir(&dir, &a).unwrap();
        assert_eq!(p1_renamed.file_name().unwrap(), "Syncs with Obsidian.md");
        assert!(!p1.exists());
        assert!(p1_renamed.exists());

        // 删除便签移除对应文件
        remove_note_from_dir(&dir, &a.id);
        assert!(!p1_renamed.exists());
        assert!(p2.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
