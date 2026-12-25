//! 边缘便签窗口控制器（复刻 Hold My Notes 三窗体协同 + 左侧/底部/右侧三边吸附 + Apple 级物理微动效）：
//! - `notes-deck`：常驻屏幕左/底/右边缘透明牌组画布（原生多矩形 SetWindowRgn 内核级穿透 + WS_EX_NOACTIVATE 不抢焦点 + 全屏/抓屏自隐 + 点击冷却防重展开 + 磁吸接纳槽）
//! - `notes-editor-{id}`：独立浮动贴纸编辑窗（边缘→居中 120Hz EaseOutQuint 共享元素形变飞行、拖拽撕离成桌面置顶小组件、向吸附边抛回惯性预测磁吸收纳）
//! - `notes-manager`：macOS 风格「所有笔记」独立管理窗（按需建窗，闲置释放）

pub mod collector;
pub mod context;
pub mod cutout;
pub mod desktop;
pub mod folder_sync;
pub mod fonts;
pub mod stacks;
pub mod stickers;
pub mod triggers;
pub mod voice;

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use parking_lot::{Condvar, Mutex};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Listener, Manager, WebviewWindow};

use crate::error::AppResult;
use crate::events;
use crate::platform::{
    self, DeckPillEvent, FloatingKind, ForegroundWatchGuard, MonitorInfo, NativeDeckPillDash,
    NativeDeckPillSpec, PhysicalRect,
};
use crate::state::state;
use crate::storage::notes::{self as store, NewNoteInput, NoteItem, UpdateNoteInput};
use crate::wm;

pub const DECK_WINDOW: &str = "notes-deck";
pub const MANAGER_WINDOW: &str = "notes-manager";
pub const EDITOR_PREFIX: &str = "notes-editor-";

/// 左/右边缘牌组透明画布的逻辑宽度：248px 完整展开卡片 + 52px 柔光投影留白
pub const DECK_LOGICAL_WIDTH: f64 = 300.0;
/// 底部边缘牌组透明画布的逻辑高度：214px 向上滑出卡片 + 62px 顶部投影与按钮留白
pub const DECK_BOTTOM_HEIGHT: f64 = 276.0;
/// 独立浮动贴纸编辑窗固定初始逻辑尺寸（外层 24px 柔光投影安全留白 + 内层 344×344 纸张卡片，杜绝投影被窗口直角裁切）
pub const EDITOR_LOGICAL_W: f64 = 392.0;
pub const EDITOR_LOGICAL_H: f64 = 392.0;
const EDITOR_PAD: f64 = 24.0;
const EDITOR_CARD_SIZE: f64 = 344.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DockEdge {
    Right,
    Left,
    Bottom,
}

impl DockEdge {
    pub fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "left" => Self::Left,
            "bottom" => Self::Bottom,
            _ => Self::Right,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Right => "right",
            Self::Left => "left",
            Self::Bottom => "bottom",
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogicalRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// 边缘点击打开便签时的源卡片矩形，用于共享元素无缝形变飞入居中位置。
#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchOrigin {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    /// `true` 表示坐标处于 `notes-deck` 窗口逻辑坐标系内
    #[serde(default)]
    pub in_deck: bool,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeckHoverPayload {
    pub inside: bool,
    pub x: f64,
    pub y: f64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeckDockHoverPayload {
    pub active: bool,
    pub note_id: String,
    pub color: String,
    /// 左右边时为牌组内逻辑 Y；底边时为牌组内逻辑 X
    pub y: f64,
    pub edge: DockEdge,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeckPulsePayload {
    pub color: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorMotionPayload {
    pub target_label: String,
    pub phase: String,
    pub scale_x: f64,
    pub scale_y: f64,
    pub duration_ms: u32,
    pub tilt_deg: f64,
    pub origin_right: bool,
    pub edge: DockEdge,
}

struct DeckState {
    edge: DockEdge,
    monitor_bounds: PhysicalRect,
    origin: (i32, i32),
    size: (u32, u32),
    scale: f64,
    rects: Vec<LogicalRect>,
    dragging: bool,
    pointer_inside: bool,
    /// 点击/撕离边缘卡片后的防抖冷却锁：直到光标真正离开边缘命中区后才解除，避免弹窗后静止鼠标触发二次扇开
    suppress_until_leave: bool,
    /// 桌面贴纸拖拽贴近吸附边缘，正处于磁吸接纳态
    dock_hover_active: bool,
    /// 冷启动 WebView2 期间缓存最新磁吸接纳负载，避免就绪后回放过期状态
    pending_dock_payload: Option<DeckDockHoverPayload>,
    /// 冷启动 WebView2 期间到达的边缘提醒触发事件（有界队列，就绪后补发）
    pending_trigger_payloads: Vec<serde_json::Value>,
    hidden_for_fullscreen: bool,
    hidden_for_capture: bool,
    memory_low: bool,
    /// Windows 原生静息药丸接管态（为 true 时 notes-deck-watcher 挂起 0Hz，WebView2 隐藏或已销毁）
    native_pill_active: bool,
    /// 原生药丸是否含运行中倒计时/番茄（仅此时 watcher 按 3s 刷新进度，否则永久休眠）
    native_has_countdown: bool,
    /// 前端已上报进入静息态（若因点击冷却暂缓，冷却解除后自动切回原生药丸）
    resting_requested: bool,
    /// 静息 35s 延迟销毁 WebView2 的代际防重令牌
    destroy_gen: u64,
    editor_cascade: u32,
}

static DECK: Mutex<DeckState> = Mutex::new(DeckState {
    edge: DockEdge::Right,
    monitor_bounds: PhysicalRect::new(0, 0, 0, 0),
    origin: (0, 0),
    size: (0, 0),
    scale: 1.0,
    rects: Vec::new(),
    dragging: false,
    pointer_inside: false,
    suppress_until_leave: false,
    dock_hover_active: false,
    pending_dock_payload: None,
    pending_trigger_payloads: Vec::new(),
    hidden_for_fullscreen: false,
    hidden_for_capture: false,
    memory_low: false,
    native_pill_active: false,
    native_has_countdown: false,
    resting_requested: false,
    destroy_gen: 0,
    editor_cascade: 0,
});

static NATIVE_LISTENERS_STARTED: AtomicBool = AtomicBool::new(false);
static NATIVE_FS_SYNC_LOCK: Mutex<()> = Mutex::new(());
static NATIVE_FS_GUARD: OnceLock<Mutex<Option<ForegroundWatchGuard>>> = OnceLock::new();

fn native_fs_guard() -> &'static Mutex<Option<ForegroundWatchGuard>> {
    NATIVE_FS_GUARD.get_or_init(|| Mutex::new(None))
}

static WATCHER_STARTED: AtomicBool = AtomicBool::new(false);
static WATCHER_WAKE_LOCK: Mutex<u64> = Mutex::new(0);
static WATCHER_WAKE_CV: Condvar = Condvar::new();

fn wake_deck_watcher() {
    let mut seq = WATCHER_WAKE_LOCK.lock();
    *seq = seq.wrapping_add(1);
    WATCHER_WAKE_CV.notify_all();
}
static ANIM_SEQ: AtomicU64 = AtomicU64::new(1);
static ANIM_GENS: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();
/// 窗口 label → 当前该贴纸编辑窗正在编辑的 note_id（窗内原位切换便签后保持拖拽/置顶/关闭精确映射）
static EDITOR_BINDINGS: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
/// 正在执行 morph-out 退场或销毁中的编辑窗 label，防止退场中途重开留下不可见僵尸窗
static CLOSING_EDITORS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
/// 最近一次打开 / 编辑 / 切换过的便签 ID，供全局热键「打开最近编辑便签」直达
static LAST_WORKED_NOTE: OnceLock<Mutex<Option<String>>> = OnceLock::new();

fn anim_gens() -> &'static Mutex<HashMap<String, u64>> {
    ANIM_GENS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn editor_bindings() -> &'static Mutex<HashMap<String, String>> {
    EDITOR_BINDINGS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn closing_editors() -> &'static Mutex<HashSet<String>> {
    CLOSING_EDITORS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn mark_editor_closing(label: &str) -> bool {
    closing_editors().lock().insert(label.to_string())
}

fn clear_editor_closing(label: &str) -> bool {
    closing_editors().lock().remove(label)
}

fn is_editor_closing(label: &str) -> bool {
    closing_editors().lock().contains(label)
}

/// 窗口被系统或用户直接销毁（如 Alt+F4）时的兜底清理，不误伤同 label 新建的窗口。
pub fn on_editor_destroyed(app: &AppHandle, label: &str) {
    if app.get_webview_window(label).is_none() {
        clear_editor_closing(label);
        clear_anim_gen(label);
        unbind_editor_window(label);
    }
}

fn last_worked_note() -> &'static Mutex<Option<String>> {
    LAST_WORKED_NOTE.get_or_init(|| Mutex::new(None))
}

pub fn record_last_worked_note(note_id: &str) {
    if !note_id.is_empty() {
        *last_worked_note().lock() = Some(note_id.to_string());
    }
}

pub(super) fn bind_editor_window(label: &str, note_id: &str) {
    editor_bindings()
        .lock()
        .insert(label.to_string(), note_id.to_string());
    record_last_worked_note(note_id);
}

pub(super) fn unbind_editor_window(label: &str) {
    editor_bindings().lock().remove(label);
}

fn find_live_editor_label_for_note(app: &AppHandle, note_id: &str) -> Option<String> {
    let mut map = editor_bindings().lock();
    map.retain(|lbl, _| app.get_webview_window(lbl).is_some());
    if let Some((lbl, _)) = map.iter().find(|(_, nid)| nid.as_str() == note_id) {
        return Some(lbl.clone());
    }
    let default_lbl = editor_label(note_id);
    if app.get_webview_window(&default_lbl).is_some() {
        return Some(default_lbl);
    }
    None
}

fn current_edge(app: &AppHandle) -> DockEdge {
    DockEdge::parse(&state(app).settings.read().notes.dock_edge)
}

/// 递增某个编辑窗的运动代号（Redirectable UI：新交互立即打断进行中的飞行/收起/惯性动画）。
fn bump_anim_gen(label: &str) -> u64 {
    let next = ANIM_SEQ.fetch_add(1, Ordering::SeqCst);
    anim_gens().lock().insert(label.to_string(), next);
    next
}

fn is_anim_gen(label: &str, gen: u64) -> bool {
    anim_gens().lock().get(label).copied() == Some(gen)
}

fn clear_anim_gen(label: &str) {
    anim_gens().lock().remove(label);
}

/// EaseOutQuint: `1 - (1 - t)^5`（收起与贴边归位利落干脆）
#[inline]
fn ease_out_quint(t: f64) -> f64 {
    let c = t.clamp(0.0, 1.0);
    1.0 - (1.0 - c).powi(5)
}

/// macOS 轻欠阻尼物理弹簧曲线（ζ ≈ 0.82，带极克制 ~1.5% 落位微过冲，与前端编辑窗 morph-in 弹性曲线严格同频）
#[inline]
fn spring_ease_out(t: f64) -> f64 {
    let c = t.clamp(0.0, 1.0);
    if c >= 1.0 {
        return 1.0;
    }
    let decay = (-6.2 * c).exp();
    let osc = (c * 4.4).cos() + 1.15 * (c * 4.4).sin();
    (1.0 - decay * osc).clamp(0.0, 1.022)
}

/// 全局快捷键：切换边缘便签牌组的显示/隐藏状态。
pub fn toggle_deck_enabled(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        let next = !state(&app).settings.read().notes.enabled;
        match crate::settings::update_settings_with(&app, |s| {
            s.notes.enabled = next;
        }) {
            Ok(_) => reconfigure(&app),
            Err(err) => tracing::warn!("切换边缘便签显示状态失败：{err}"),
        }
    });
}

/// 截图抓屏瞬间的 RAII 护卫：抓屏前短暂隐藏边缘药丸，规避 Win10 HDR DXGI 下 WDA_EXCLUDEFROMCAPTURE 截出整条黑块。
pub struct CaptureHideGuard {
    app: AppHandle,
}

impl CaptureHideGuard {
    pub fn begin(app: &AppHandle) -> Option<Self> {
        let cfg = state(app).settings.read().notes.clone();
        if !cfg.enabled || !cfg.exclude_from_capture {
            return None;
        }
        let has_native = platform::is_native_deck_pill_visible();
        let has_webview = app.get_webview_window(DECK_WINDOW).is_some();
        if !has_native && !has_webview {
            return None;
        }
        {
            let mut st = DECK.lock();
            if st.hidden_for_fullscreen || st.hidden_for_capture {
                return None;
            }
            st.hidden_for_capture = true;
        }
        let (tx, rx) = std::sync::mpsc::channel();
        let ui = app.clone();
        let _ = app.run_on_main_thread(move || {
            platform::set_native_deck_pill_hidden_for_capture(true);
            if let Some(win) = ui.get_webview_window(DECK_WINDOW) {
                platform::hide_window(&win);
            }
            let _ = tx.send(());
        });
        let _ = rx.recv_timeout(Duration::from_millis(80));
        std::thread::sleep(Duration::from_millis(24));
        Some(Self { app: app.clone() })
    }
}

impl Drop for CaptureHideGuard {
    fn drop(&mut self) {
        let (should_show, native_active) = {
            let mut st = DECK.lock();
            st.hidden_for_capture = false;
            (
                !st.hidden_for_fullscreen && state(&self.app).settings.read().notes.enabled,
                st.native_pill_active,
            )
        };
        let ui = self.app.clone();
        let _ = self.app.run_on_main_thread(move || {
            platform::set_native_deck_pill_hidden_for_capture(false);
            if should_show && native_active && !platform::is_native_deck_pill_visible() {
                refresh_native_deck_pill(&ui);
            } else if should_show && !native_active {
                if let Some(win) = ui.get_webview_window(DECK_WINDOW) {
                    if crate::lifecycle::is_ready(DECK_WINDOW) {
                        let _ = platform::show_without_activate(&win);
                    }
                }
            }
        });
    }
}

// ───────────────────────── 原生静息药丸生命周期（Windows M3：零 WebView2 静息） ─────────────────────────

fn parse_hex_rgb_simple(hex: &str) -> Option<(u8, u8, u8)> {
    let s = hex.trim().strip_prefix('#')?;
    if s.len() != 6 || !s.is_ascii() {
        return None;
    }
    Some((
        u8::from_str_radix(&s[0..2], 16).ok()?,
        u8::from_str_radix(&s[2..4], 16).ok()?,
        u8::from_str_radix(&s[4..6], 16).ok()?,
    ))
}

/// 与 `src/views/notes/noteTheme.ts::paletteOf` 严格对齐的纸面 RGB 色板。
fn note_color_rgb(color: &str) -> (u8, u8, u8) {
    match color.trim().to_ascii_lowercase().as_str() {
        "yellow" => (0xFD, 0xD7, 0x65),
        "coral" | "orange" | "peach" => (0xFD, 0x9C, 0x7C),
        "green" | "mint" => (0xA8, 0xE4, 0xCE),
        "blue" | "sky" => (0xA7, 0xD5, 0xFD),
        "purple" | "lavender" | "violet" => (0xD6, 0xC6, 0xFE),
        other => parse_hex_rgb_simple(other).unwrap_or((0xA8, 0xE4, 0xCE)),
    }
}

fn compute_deck_window_metrics(
    monitor: &MonitorInfo,
    edge: DockEdge,
    dock_ratio: f64,
) -> (i32, i32, u32, u32, LogicalRect) {
    let s = monitor.scale_factor.max(0.5);
    let wa = monitor.work_area;
    let ratio = dock_ratio.clamp(0.12, 0.88);
    match edge {
        DockEdge::Right => {
            let pw = (DECK_LOGICAL_WIDTH * s).round().max(1.0) as u32;
            let ph = wa.height.max(1);
            let px = wa.right() - pw as i32;
            let py = wa.y;
            let logical_h = f64::from(ph) / s;
            let pill_y = (logical_h * ratio - 48.0).clamp(12.0, (logical_h - 96.0).max(12.0));
            (
                px,
                py,
                pw,
                ph,
                LogicalRect {
                    x: DECK_LOGICAL_WIDTH - 24.0,
                    y: pill_y,
                    width: 24.0,
                    height: 96.0,
                },
            )
        }
        DockEdge::Left => {
            let pw = (DECK_LOGICAL_WIDTH * s).round().max(1.0) as u32;
            let ph = wa.height.max(1);
            let px = wa.x;
            let py = wa.y;
            let logical_h = f64::from(ph) / s;
            let pill_y = (logical_h * ratio - 48.0).clamp(12.0, (logical_h - 96.0).max(12.0));
            (
                px,
                py,
                pw,
                ph,
                LogicalRect {
                    x: 0.0,
                    y: pill_y,
                    width: 24.0,
                    height: 96.0,
                },
            )
        }
        DockEdge::Bottom => {
            let pw = wa.width.max(1);
            let ph = (DECK_BOTTOM_HEIGHT * s).round().max(1.0) as u32;
            let px = wa.x;
            let py = wa.bottom() - ph as i32;
            let logical_w = f64::from(pw) / s;
            let pill_x = (logical_w * ratio - 48.0).clamp(12.0, (logical_w - 96.0).max(12.0));
            (
                px,
                py,
                pw,
                ph,
                LogicalRect {
                    x: pill_x,
                    y: DECK_BOTTOM_HEIGHT - 24.0,
                    width: 96.0,
                    height: 24.0,
                },
            )
        }
    }
}

fn build_native_pill_spec(
    app: &AppHandle,
) -> Option<(NativeDeckPillSpec, MonitorInfo, DockEdge, f64, bool)> {
    let cfg = state(app).settings.read().notes.clone();
    if !cfg.enabled {
        return None;
    }
    let monitor = primary_monitor()?;
    let edge = DockEdge::parse(&cfg.dock_edge);
    let edge_u8 = match edge {
        DockEdge::Right => 0,
        DockEdge::Left => 1,
        DockEdge::Bottom => 2,
    };
    let stack_style = cfg.dock_style.eq_ignore_ascii_case("stack");
    let now = crate::storage::now_ms();

    let (items, triggers) = state(app)
        .db
        .with_read(|c| {
            let notes = store::list(
                c,
                &store::NoteQuery {
                    status: Some("active".to_string()),
                    keyword: None,
                    folder_id: None,
                },
            )?;
            let trigs = crate::storage::note_triggers::list_all(c)?;
            Ok((notes, trigs))
        })
        .unwrap_or_default();

    let mut countdown_by_note: HashMap<String, (i64, f32)> = HashMap::new();
    let mut overdue_notes: HashSet<String> = HashSet::new();
    for tr in &triggers {
        if tr.status == "fired" {
            overdue_notes.insert(tr.note_id.clone());
        }
        if (tr.kind == "countdown" || tr.kind == "pomodoro")
            && (tr.status == "armed" || tr.status == "snoozed")
            && !tr.paused
        {
            if let Some(fire_at) = tr.fire_at_ms {
                let rem = (fire_at - now).max(0);
                let total = tr.duration_ms.unwrap_or(rem).max(1_000);
                let prog = (rem as f32 / total as f32).clamp(0.08, 1.0);
                let replace = countdown_by_note
                    .get(&tr.note_id)
                    .is_none_or(|&(prev_rem, _)| rem < prev_rem);
                if replace {
                    countdown_by_note.insert(tr.note_id.clone(), (rem, prog));
                }
            }
        }
    }

    let dashes: Vec<NativeDeckPillDash> = items
        .into_iter()
        .take(10)
        .map(|n| NativeDeckPillDash {
            rgb: note_color_rgb(&n.color),
            pinned: n.pinned,
            timer_progress: countdown_by_note.get(&n.id).map(|&(_, p)| p),
            overdue: overdue_notes.contains(&n.id),
        })
        .collect();
    let has_countdown = dashes.iter().any(|d| d.timer_progress.is_some());

    let ratio = cfg.dock_y_ratio.clamp(0.12, 0.88);
    let spec = NativeDeckPillSpec {
        edge: edge_u8,
        stack_style,
        dock_ratio: ratio,
        dashes,
        work_area: monitor.work_area,
        scale: monitor.scale_factor.max(0.5) as f32,
        // 静息态保持 capturable = true 避免 Win10 HDR 黑条；抓屏瞬间改由 CaptureHideGuard 同步 SW_HIDE。
        capturable: true,
    };
    Some((spec, monitor, edge, ratio, has_countdown))
}

fn sync_deck_metrics_from_monitor(monitor: &MonitorInfo, edge: DockEdge, ratio: f64) {
    let (px, py, pw, ph, default_rect) = compute_deck_window_metrics(monitor, edge, ratio);
    let mut st = DECK.lock();
    let edge_changed = st.edge != edge;
    st.edge = edge;
    st.monitor_bounds = monitor.bounds;
    st.origin = (px, py);
    st.size = (pw, ph);
    st.scale = monitor.scale_factor.max(0.5);
    if edge_changed || st.rects.is_empty() {
        st.rects = vec![default_rect];
    }
}

fn sync_native_fullscreen_watch_blocking(app: &AppHandle) {
    if !platform::uses_native_deck_pill() {
        return;
    }
    let _sync_guard = NATIVE_FS_SYNC_LOCK.lock();
    let native_active = DECK.lock().native_pill_active;
    let want = native_active && {
        let st = state(app);
        let s = st.settings.read();
        s.notes.enabled && s.notes.hide_in_fullscreen
    };
    if !want {
        let old = native_fs_guard().lock().take();
        drop(old);
        return;
    }
    if native_fs_guard().lock().is_some() {
        return;
    }
    let app_cb = app.clone();
    if let Some(guard) = platform::watch_foreground_changes(Arc::new(move |_| {
        check_native_pill_fullscreen(&app_cb);
    })) {
        *native_fs_guard().lock() = Some(guard);
    }
}

fn sync_native_fullscreen_watch(app: &AppHandle) {
    if !platform::uses_native_deck_pill() {
        return;
    }
    let app_bg = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        sync_native_fullscreen_watch_blocking(&app_bg);
    });
}

fn check_native_pill_fullscreen(app: &AppHandle) {
    let hide_in_fs = state(app).settings.read().notes.hide_in_fullscreen;
    let (active, bounds, was_hidden, hidden_cap) = {
        let st = DECK.lock();
        (
            st.native_pill_active,
            st.monitor_bounds,
            st.hidden_for_fullscreen,
            st.hidden_for_capture,
        )
    };
    if !active || hidden_cap || (!hide_in_fs && !was_hidden) {
        return;
    }
    let should_hide =
        hide_in_fs && !bounds.is_empty() && platform::is_fullscreen_on_monitor(bounds);
    if should_hide == was_hidden {
        return;
    }
    DECK.lock().hidden_for_fullscreen = should_hide;
    if should_hide {
        let _ = app.run_on_main_thread(platform::hide_native_deck_pill);
    } else {
        refresh_native_deck_pill(app);
    }
}

fn make_pill_event_handler(app: AppHandle) -> Arc<dyn Fn(DeckPillEvent) + Send + Sync> {
    Arc::new(move |ev| match ev {
        DeckPillEvent::Hover { x, y } => {
            if DECK.lock().suppress_until_leave {
                return;
            }
            wake_deck_from_native_pill(&app, Some((x, y)), None, None);
        }
        DeckPillEvent::Click { x, y } => {
            DECK.lock().suppress_until_leave = false;
            wake_deck_from_native_pill(&app, Some((x, y)), None, None);
        }
        DeckPillEvent::RightClick => {
            open_manager(&app, None);
        }
    })
}

fn ensure_native_deck_listeners(app: &AppHandle) {
    if !platform::uses_native_deck_pill() {
        return;
    }
    if NATIVE_LISTENERS_STARTED.swap(true, Ordering::AcqRel) {
        return;
    }

    let app_changed = app.clone();
    app.listen(events::NOTES_CHANGED, move |_| {
        if DECK.lock().native_pill_active {
            refresh_native_deck_pill(&app_changed);
        }
    });

    let app_trigs = app.clone();
    app.listen(events::NOTES_TRIGGERS_CHANGED, move |_| {
        if DECK.lock().native_pill_active {
            refresh_native_deck_pill(&app_trigs);
        }
    });

    let app_fired = app.clone();
    app.listen(events::NOTES_TRIGGER_FIRED, move |ev| {
        if !state(&app_fired).settings.read().notes.enabled {
            return;
        }
        let Ok(val) = serde_json::from_str::<serde_json::Value>(ev.payload()) else {
            return;
        };
        if val.get("target").and_then(|v| v.as_str()) != Some("deck") {
            return;
        }
        let wake_replay = {
            let mut st = DECK.lock();
            if st.native_pill_active {
                let was_ready = crate::lifecycle::is_ready(DECK_WINDOW);
                Some((!was_ready).then_some(val))
            } else {
                if !crate::lifecycle::is_ready(DECK_WINDOW) {
                    if st.pending_trigger_payloads.len() >= 8 {
                        st.pending_trigger_payloads.remove(0);
                    }
                    st.pending_trigger_payloads.push(val);
                }
                None
            }
        };
        if let Some(replay) = wake_replay {
            wake_deck_from_native_pill(&app_fired, None, None, replay);
        }
    });
}

/// 刷新原生静息药丸（仅在 `native_pill_active == true` 时生效，不唤醒 WebView2）。
pub fn refresh_native_deck_pill(app: &AppHandle) {
    if !platform::uses_native_deck_pill() || !DECK.lock().native_pill_active {
        return;
    }
    let app_bg = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        refresh_native_deck_pill_blocking(&app_bg, true);
    });
}

fn refresh_native_deck_pill_blocking(app: &AppHandle, allow_show: bool) {
    let Some((spec, monitor, edge, ratio, has_countdown)) = build_native_pill_spec(app) else {
        return;
    };
    sync_deck_metrics_from_monitor(&monitor, edge, ratio);
    let hide_in_fs = state(app).settings.read().notes.hide_in_fullscreen;
    let is_fs = hide_in_fs && platform::is_fullscreen_on_monitor(monitor.bounds);

    let (active, hidden_cap, countdown_changed) = {
        let mut st = DECK.lock();
        if !st.native_pill_active {
            return;
        }
        st.hidden_for_fullscreen = is_fs;
        let prev_cd = st.native_has_countdown;
        st.native_has_countdown = has_countdown;
        (st.native_pill_active, st.hidden_for_capture, prev_cd != has_countdown)
    };
    if !active {
        return;
    }
    if countdown_changed {
        wake_deck_watcher();
    }

    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        if !DECK.lock().native_pill_active {
            return;
        }
        if is_fs {
            platform::hide_native_deck_pill();
            return;
        }
        if hidden_cap {
            platform::update_native_deck_pill(spec);
            return;
        }
        if allow_show && !platform::is_native_deck_pill_visible() {
            let _ = platform::show_native_deck_pill(spec, make_pill_event_handler(ui));
        } else {
            platform::update_native_deck_pill(spec);
        }
    });
}

fn enter_native_pill_mode(app: &AppHandle) {
    if !platform::uses_native_deck_pill() {
        return;
    }
    let cfg = state(app).settings.read().notes.clone();
    if !cfg.enabled {
        return;
    }
    let Some((spec, monitor, edge, ratio, has_countdown)) = build_native_pill_spec(app) else {
        return;
    };
    let is_fs = cfg.hide_in_fullscreen && platform::is_fullscreen_on_monitor(monitor.bounds);
    let (px, py, pw, ph, default_rect) = compute_deck_window_metrics(&monitor, edge, ratio);

    let gen = {
        let mut st = DECK.lock();
        if !st.resting_requested
            || st.dragging
            || st.dock_hover_active
            || st.pointer_inside
            || st.suppress_until_leave
        {
            return;
        }
        let edge_changed = st.edge != edge;
        st.edge = edge;
        st.monitor_bounds = monitor.bounds;
        st.origin = (px, py);
        st.size = (pw, ph);
        st.scale = monitor.scale_factor.max(0.5);
        if edge_changed || st.rects.is_empty() {
            st.rects = vec![default_rect];
        }
        st.pending_dock_payload = None;
        st.native_pill_active = true;
        st.native_has_countdown = has_countdown;
        st.hidden_for_fullscreen = is_fs;
        st.memory_low = true;
        st.destroy_gen = st.destroy_gen.wrapping_add(1);
        st.destroy_gen
    };

    wake_deck_watcher();
    sync_native_fullscreen_watch(app);

    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        {
            let st = DECK.lock();
            if !st.native_pill_active || st.destroy_gen != gen {
                return;
            }
        }
        if !is_fs {
            if platform::show_native_deck_pill(spec, make_pill_event_handler(ui.clone())).is_none()
            {
                {
                    let mut st = DECK.lock();
                    if st.destroy_gen == gen {
                        st.native_pill_active = false;
                        st.resting_requested = false;
                        st.memory_low = false;
                        st.destroy_gen = st.destroy_gen.wrapping_add(1);
                    }
                }
                sync_native_fullscreen_watch(&ui);
                wake_deck_watcher();
                return;
            }
        } else {
            platform::hide_native_deck_pill();
        }
        let has_webview = if let Some(win) = ui.get_webview_window(DECK_WINDOW) {
            platform::hide_window(&win);
            platform::set_webview_memory_low(&win, true);
            true
        } else {
            false
        };
        if has_webview {
            let app_destroy = ui.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_secs(35)).await;
                let should_destroy = {
                    let st = DECK.lock();
                    st.native_pill_active && st.destroy_gen == gen
                };
                if !should_destroy {
                    return;
                }
                let ui = app_destroy.clone();
                let _ = app_destroy.run_on_main_thread(move || {
                    let still_valid = {
                        let st = DECK.lock();
                        st.native_pill_active && st.destroy_gen == gen
                    };
                    if !still_valid {
                        return;
                    }
                    if let Some(win) = ui.get_webview_window(DECK_WINDOW) {
                        platform::hide_window(&win);
                        crate::lifecycle::forget(DECK_WINDOW);
                        crate::web_watch::clear(DECK_WINDOW);
                        let _ = win.destroy();
                        platform::trim_process_memory();
                        tracing::info!("边缘便签牌组静息超 35s，已销毁 WebView2 进程释放内存");
                    }
                });
            });
        }
    });
}

/// 当前边缘便签牌组是否正处于原生静息药丸态（零 WebView2 驻留）。
pub fn is_native_pill_active() -> bool {
    DECK.lock().native_pill_active
}

/// 若边缘便签牌组当前处于原生静息药丸态且实际可见，以默认纸面主题色触发一次脉动提示（供设置页定位当前药丸）。
pub fn pulse_native_pill(app: &AppHandle) -> bool {
    if !is_native_pill_active() || !crate::platform::is_native_deck_pill_visible() {
        return false;
    }
    let color = state(app).settings.read().notes.default_color.clone();
    platform::pulse_native_deck_pill(note_color_rgb(&color));
    true
}

/// 在当前平台支持且满足条件时主动将边缘便签牌组切回原生静息药丸态（返回是否成功切入）。
pub fn switch_to_native_pill(app: &AppHandle) -> bool {
    if !platform::uses_native_deck_pill() {
        return false;
    }
    let enabled = state(app).settings.read().notes.enabled;
    if !enabled || is_native_pill_active() {
        return false;
    }
    set_deck_resting(app, true);
    is_native_pill_active()
}

/// 前端上报牌组是否进入完全静息态：Windows 切入原生分层药丸并 35s 后销毁 WebView2。
pub fn set_deck_resting(app: &AppHandle, resting: bool) {
    if !platform::uses_native_deck_pill() {
        return;
    }
    if !resting {
        let mut st = DECK.lock();
        st.resting_requested = false;
        st.destroy_gen = st.destroy_gen.wrapping_add(1);
        return;
    }
    if !state(app).settings.read().notes.enabled {
        return;
    }
    {
        let mut st = DECK.lock();
        st.resting_requested = true;
        if st.native_pill_active
            || st.dragging
            || st.dock_hover_active
            || st.pointer_inside
            || st.suppress_until_leave
        {
            return;
        }
    }
    enter_native_pill_mode(app);
}

fn wake_deck_from_native_pill(
    app: &AppHandle,
    hover_screen_pos: Option<(i32, i32)>,
    dock_payload: Option<DeckDockHoverPayload>,
    trigger_payload: Option<serde_json::Value>,
) {
    {
        let mut st = DECK.lock();
        if !st.native_pill_active {
            return;
        }
        st.native_pill_active = false;
        st.resting_requested = false;
        st.memory_low = false;
        st.destroy_gen = st.destroy_gen.wrapping_add(1);
        if hover_screen_pos.is_some() {
            st.pointer_inside = true;
        }
    }

    sync_native_fullscreen_watch(app);
    start_watcher(app);
    wake_deck_watcher();

    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        let enabled = state(&ui).settings.read().notes.enabled;
        if !enabled || DECK.lock().native_pill_active {
            return;
        }
        crate::lifecycle::when_ready(&ui, DECK_WINDOW, create_deck_window, move |app, win| {
            let cfg = state(app).settings.read().notes.clone();
            if !cfg.enabled || DECK.lock().native_pill_active {
                return;
            }
            let edge = DockEdge::parse(&cfg.dock_edge);
            place_deck_on_primary(&win, edge, cfg.dock_y_ratio);
            apply_current_region(&win);
            platform::set_webview_memory_low(&win, false);
            let (origin, scale, hidden_fs, hidden_cap, pending_dock, pending_triggers) = {
                let mut st = DECK.lock();
                if hover_screen_pos.is_some() {
                    st.pointer_inside = true;
                }
                let latest_dock = if st.dock_hover_active {
                    st.pending_dock_payload.take().or(dock_payload)
                } else {
                    st.pending_dock_payload = None;
                    None
                };
                let queued_triggers = std::mem::take(&mut st.pending_trigger_payloads);
                (
                    st.origin,
                    st.scale.max(0.5),
                    st.hidden_for_fullscreen,
                    st.hidden_for_capture,
                    latest_dock,
                    queued_triggers,
                )
            };
            if !hidden_fs && !hidden_cap {
                let _ = platform::show_without_activate(&win);
            }
            if let Some((sx, sy)) = hover_screen_pos {
                let _ = app.emit_to(
                    DECK_WINDOW,
                    events::NOTES_DECK_HOVER,
                    DeckHoverPayload {
                        inside: true,
                        x: f64::from(sx - origin.0) / scale,
                        y: f64::from(sy - origin.1) / scale,
                    },
                );
            }
            if let Some(dock) = pending_dock {
                let _ = app.emit_to(DECK_WINDOW, events::NOTES_DECK_DOCK_HOVER, dock);
            }
            if let Some(trig) = trigger_payload {
                let _ = app.emit_to(DECK_WINDOW, events::NOTES_TRIGGER_FIRED, trig);
            }
            for trig in pending_triggers {
                let _ = app.emit_to(DECK_WINDOW, events::NOTES_TRIGGER_FIRED, trig);
            }
            platform::hide_native_deck_pill();
        });
    });
}

/// 边缘牌组静息态进入低内存目标（触发 V8 GC / Blink 缓存收缩，仍保持可见且靠近热区前即刻唤醒）。
fn set_deck_idle_memory(app: &AppHandle, low: bool) {
    {
        let mut st = DECK.lock();
        if st.memory_low == low {
            return;
        }
        st.memory_low = low;
    }
    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(win) = ui.get_webview_window(DECK_WINDOW) {
            platform::set_webview_memory_low(&win, low);
        }
    });
}

/// 启动或按最新设置同步边缘牌组窗口（应用就绪及设置变更时调用）。
pub fn reconfigure(app: &AppHandle) {
    ensure_native_deck_listeners(app);
    let cfg = state(app).settings.read().notes.clone();
    let edge = DockEdge::parse(&cfg.dock_edge);
    if !cfg.enabled {
        {
            let mut st = DECK.lock();
            st.pointer_inside = false;
            st.suppress_until_leave = false;
            st.dock_hover_active = false;
            st.pending_dock_payload = None;
            st.pending_trigger_payloads.clear();
            st.memory_low = false;
            st.native_pill_active = false;
            st.resting_requested = false;
            st.hidden_for_fullscreen = false;
            st.destroy_gen = st.destroy_gen.wrapping_add(1);
        }
        sync_native_fullscreen_watch(app);
        let ui = app.clone();
        let _ = app.run_on_main_thread(move || {
            platform::hide_native_deck_pill();
            if let Some(win) = ui.get_webview_window(DECK_WINDOW) {
                platform::hide_window(&win);
                crate::lifecycle::forget(DECK_WINDOW);
                crate::web_watch::clear(DECK_WINDOW);
                let _ = win.destroy();
                platform::trim_process_memory();
            }
        });
        wake_deck_watcher();
        folder_sync::reconfigure(app);
        return;
    }

    if platform::uses_native_deck_pill() {
        let keep_webview = {
            let st = DECK.lock();
            !st.native_pill_active && app.get_webview_window(DECK_WINDOW).is_some()
        };
        if !keep_webview {
            // 冷启动或已处于原生药丸态：零 WebView2 直接渲染原生分层静息药丸
            {
                let mut st = DECK.lock();
                let was_active = st.native_pill_active;
                st.native_pill_active = true;
                st.resting_requested = true;
                st.pointer_inside = false;
                st.suppress_until_leave = false;
                st.memory_low = true;
                if !was_active {
                    st.destroy_gen = st.destroy_gen.wrapping_add(1);
                }
            }
            let app_bg = app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                sync_native_fullscreen_watch_blocking(&app_bg);
                refresh_native_deck_pill_blocking(&app_bg, true);
            });
            start_watcher(app);
            wake_deck_watcher();
            folder_sync::reconfigure(app);
            return;
        }
    }

    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        ensure_deck_window(&ui, edge, cfg.dock_y_ratio);
        DECK.lock().memory_low = false;
        if let Some(win) = ui.get_webview_window(DECK_WINDOW) {
            platform::set_webview_memory_low(&win, false);
        }
    });
    start_watcher(app);
    wake_deck_watcher();
    folder_sync::reconfigure(app);
}

/// 显示器分辨率 / 缩放变化后重新贴靠对应边缘。
pub fn reposition_deck(app: &AppHandle) {
    let cfg = state(app).settings.read().notes.clone();
    if !cfg.enabled {
        return;
    }
    if DECK.lock().native_pill_active {
        refresh_native_deck_pill(app);
        return;
    }
    let edge = DockEdge::parse(&cfg.dock_edge);
    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(win) = ui.get_webview_window(DECK_WINDOW) {
            place_deck_on_primary(&win, edge, cfg.dock_y_ratio);
            apply_current_region(&win);
        }
    });
}

fn primary_monitor() -> Option<MonitorInfo> {
    let monitors = platform::list_monitors().ok()?;
    monitors
        .iter()
        .find(|m| m.is_primary)
        .cloned()
        .or_else(|| monitors.into_iter().next())
}

fn create_deck_window(app: &AppHandle) {
    let cfg = state(app).settings.read().notes.clone();
    if !cfg.enabled || app.get_webview_window(DECK_WINDOW).is_some() {
        return;
    }
    let edge = DockEdge::parse(&cfg.dock_edge);
    // 关键：绝不调用 set_ignore_cursor_events（tao 会反复增删 WS_EX_LAYERED，导致 Win10 透明 WebView2 变实心黑块）；
    // 改用原生多矩形 SetWindowRgn，区域外 100% 不可见且内核级点击穿透，同时永久保留 WS_EX_NOACTIVATE。
    match crate::webview_env::build_with_retry(|| {
        let builder = wm::builder(app, DECK_WINDOW)
            .title("ClipFlow Notes Deck")
            .transparent(true)
            .shadow(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .focused(false);
        platform::build_floating(builder, FloatingKind::Panel)
    }) {
        Ok(win) => {
            platform::set_rounded(&win, false);
            platform::set_no_activate(&win);
            place_deck_on_primary(&win, edge, cfg.dock_y_ratio);
            apply_current_region(&win);
            tracing::info!(edge = edge.as_str(), "边缘便签牌组窗口已就绪");
        }
        Err(err) => tracing::error!("创建边缘便签牌组窗口失败：{err}"),
    }
}

fn ensure_deck_window(app: &AppHandle, edge: DockEdge, dock_ratio: f64) {
    if let Some(win) = app.get_webview_window(DECK_WINDOW) {
        place_deck_on_primary(&win, edge, dock_ratio);
        apply_current_region(&win);
        let st = DECK.lock();
        if !st.hidden_for_fullscreen
            && !st.hidden_for_capture
            && crate::lifecycle::is_ready(DECK_WINDOW)
        {
            let _ = platform::show_without_activate(&win);
        }
        return;
    }

    // 等前端首帧加载报到后再显示，彻底避免启动闪黑/闪白
    crate::lifecycle::when_ready(app, DECK_WINDOW, create_deck_window, move |app, win| {
        let cfg = state(app).settings.read().notes.clone();
        let edge = DockEdge::parse(&cfg.dock_edge);
        place_deck_on_primary(&win, edge, cfg.dock_y_ratio);
        apply_current_region(&win);
        let st = DECK.lock();
        if cfg.enabled && !st.hidden_for_fullscreen && !st.hidden_for_capture {
            let _ = platform::show_without_activate(&win);
        }
    });
}

fn place_deck_on_primary(win: &WebviewWindow, edge: DockEdge, dock_ratio: f64) {
    let Some(monitor) = primary_monitor() else {
        return;
    };
    let s = monitor.scale_factor.max(0.5);
    let (px, py, pw, ph, default_rect) = compute_deck_window_metrics(&monitor, edge, dock_ratio);

    let _ = platform::place_window(win, px, py, pw, ph);

    let mut st = DECK.lock();
    let edge_changed = st.edge != edge;
    st.edge = edge;
    st.monitor_bounds = monitor.bounds;
    st.origin = (px, py);
    st.size = (pw, ph);
    st.scale = s;
    if edge_changed || st.rects.is_empty() {
        st.rects = vec![default_rect];
        st.pointer_inside = false;
        st.suppress_until_leave = false;
    }
}

fn apply_current_region(win: &WebviewWindow) {
    let (edge, scale, size, rects, dragging, dock_hover) = {
        let st = DECK.lock();
        (
            st.edge,
            st.scale.max(0.5),
            st.size,
            st.rects.clone(),
            st.dragging,
            st.dock_hover_active,
        )
    };
    let (pw, ph) = (size.0 as i32, size.1 as i32);
    if pw <= 0 || ph <= 0 {
        return;
    }
    if dragging || dock_hover {
        // 拖动药丸或桌面贴纸靠近吸附边磁吸接纳期间，开放对应边缘的可见滑轨带，不裁切发光接纳槽
        let rail_dp = if dock_hover { 68.0 } else { 44.0 };
        let rail_px = (rail_dp * scale).round() as i32;
        let strip = match edge {
            DockEdge::Right => {
                let x = (pw - rail_px).max(0);
                (x, 0, pw - x, ph)
            }
            DockEdge::Left => (0, 0, rail_px.min(pw), ph),
            DockEdge::Bottom => {
                let y = (ph - rail_px).max(0);
                (0, y, pw, ph - y)
            }
        };
        platform::set_rects_region(win, &[strip]);
        return;
    }
    let phys: Vec<(i32, i32, i32, i32)> = rects
        .iter()
        .filter_map(|r| {
            let x = (r.x * scale).floor() as i32;
            let y = (r.y * scale).floor() as i32;
            let right = ((r.x + r.width) * scale).ceil() as i32;
            let bottom = ((r.y + r.height) * scale).ceil() as i32;
            let cx = x.clamp(0, pw);
            let cy = y.clamp(0, ph);
            let cr = right.clamp(0, pw);
            let cb = bottom.clamp(0, ph);
            (cr > cx && cb > cy).then_some((cx, cy, cr - cx, cb - cy))
        })
        .collect();
    if phys.is_empty() {
        // 安全兜底：防止切换吸附边瞬间旧坐标被钳为空区域导致静息药丸整窗消失
        let rail = (24.0 * scale).round() as i32;
        let fallback = match edge {
            DockEdge::Right => ((pw - rail).max(0), 0, rail.min(pw), ph),
            DockEdge::Left => (0, 0, rail.min(pw), ph),
            DockEdge::Bottom => (0, (ph - rail).max(0), pw, rail.min(ph)),
        };
        platform::set_rects_region(win, &[fallback]);
        return;
    }
    platform::set_rects_region(win, &phys);
}

fn refresh_deck_region(app: &AppHandle) {
    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(win) = ui.get_webview_window(DECK_WINDOW) {
            apply_current_region(&win);
        }
    });
}

/// 前端同步当前可见交互元素（药丸 / 扇开标签 + '+' / 展开卡片）的逻辑矩形，并原子更新窗口裁剪区。
pub fn set_deck_hit_rects(app: &AppHandle, rects: Vec<LogicalRect>) {
    DECK.lock().rects = rects;
    refresh_deck_region(app);
}

/// 拖动药丸沿边缘调整位置期间开放对应边缘滑轨区域，防止拖动丢事件。
pub fn set_deck_dragging(app: &AppHandle, dragging: bool) {
    DECK.lock().dragging = dragging;
    refresh_deck_region(app);
}

/// 点击或撕离边缘卡片后立即收起牌组并上锁：在光标真正离开吸附边缘前不再因鼠标静止而重新扇开。
pub fn suppress_deck_until_leave(app: &AppHandle) {
    {
        let mut st = DECK.lock();
        if st.native_pill_active {
            return;
        }
        st.suppress_until_leave = true;
        st.pointer_inside = false;
    }
    let _ = app.emit_to(
        DECK_WINDOW,
        events::NOTES_DECK_HOVER,
        DeckHoverPayload {
            inside: false,
            x: 0.0,
            y: 0.0,
        },
    );
}

fn set_deck_dock_hover(
    app: &AppHandle,
    active: bool,
    note_id: &str,
    color: &str,
    axis_pos: f64,
    edge: DockEdge,
) {
    let payload = DeckDockHoverPayload {
        active,
        note_id: note_id.to_string(),
        color: color.to_string(),
        y: axis_pos,
        edge,
    };
    let (changed, was_native) = {
        let mut st = DECK.lock();
        let prev = st.dock_hover_active;
        st.dock_hover_active = active;
        if active {
            st.pointer_inside = false;
            st.pending_dock_payload = Some(payload.clone());
        } else {
            st.pending_dock_payload = None;
        }
        (prev != active, st.native_pill_active)
    };
    if active && was_native {
        wake_deck_from_native_pill(app, None, Some(payload), None);
        return;
    }
    if changed {
        if active {
            set_deck_idle_memory(app, false);
        }
        refresh_deck_region(app);
    }
    let _ = app.emit_to(DECK_WINDOW, events::NOTES_DECK_DOCK_HOVER, payload);
}

fn emit_deck_pulse(app: &AppHandle, color: &str) {
    if DECK.lock().native_pill_active {
        platform::pulse_native_deck_pill(note_color_rgb(color));
        return;
    }
    set_deck_idle_memory(app, false);
    let _ = app.emit_to(
        DECK_WINDOW,
        events::NOTES_DECK_PULSE,
        DeckPulsePayload {
            color: color.to_string(),
        },
    );
}

fn start_watcher(app: &AppHandle) {
    if WATCHER_STARTED
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    let app = app.clone();
    let _ = std::thread::Builder::new()
        .name("notes-deck-watcher".into())
        .spawn(move || watcher_loop(app));
}

fn watcher_loop(app: AppHandle) {
    let mut last_fs_check = Instant::now() - Duration::from_secs(2);
    let mut outside_since: Option<Instant> = None;
    let mut suppress_clear_since: Option<Instant> = None;
    let mut stuck_drag_since: Option<Instant> = None;
    let mut last_cursor: Option<(i32, i32)> = None;
    let mut idle_ticks: u32 = 0;
    let mut resting_since: Option<Instant> = None;

    loop {
        let seen_wake = *WATCHER_WAKE_LOCK.lock();
        let (enabled, hide_in_fullscreen) = {
            let st = state(&app);
            let s = st.settings.read();
            (s.notes.enabled, s.notes.hide_in_fullscreen)
        };
        if !enabled {
            outside_since = None;
            suppress_clear_since = None;
            stuck_drag_since = None;
            last_cursor = None;
            idle_ticks = 0;
            resting_since = None;
            // 关闭边缘便签时彻底 Condvar 休眠（0 CPU 唤醒），再次开启由 reconfigure 立刻唤醒
            let mut seq = WATCHER_WAKE_LOCK.lock();
            if *seq == seen_wake {
                WATCHER_WAKE_CV.wait(&mut seq);
            }
            continue;
        }

        // Windows 原生药丸接管静息态时彻底挂起轮询线程（0Hz）；仅在存在运行中倒计时/番茄时每 3s 刷新进度刻度
        let (native_active, has_countdown) = {
            let st = DECK.lock();
            (st.native_pill_active, st.native_has_countdown)
        };
        if native_active {
            outside_since = None;
            suppress_clear_since = None;
            stuck_drag_since = None;
            last_cursor = None;
            idle_ticks = 0;
            resting_since = None;
            let timed_out = {
                let mut seq = WATCHER_WAKE_LOCK.lock();
                if *seq == seen_wake {
                    if has_countdown {
                        WATCHER_WAKE_CV
                            .wait_for(&mut seq, Duration::from_secs(3))
                            .timed_out()
                    } else {
                        WATCHER_WAKE_CV.wait(&mut seq);
                        false
                    }
                } else {
                    false
                }
            };
            if timed_out && DECK.lock().native_pill_active {
                refresh_native_deck_pill_blocking(&app, false);
            }
            continue;
        }

        // 从原生药丸冷启动 WebView2 的过渡窗口内等待页面报到，避免提前误判离场
        if platform::uses_native_deck_pill()
            && (app.get_webview_window(DECK_WINDOW).is_none()
                || !crate::lifecycle::is_ready(DECK_WINDOW))
        {
            outside_since = None;
            std::thread::sleep(Duration::from_millis(40));
            continue;
        }

        // 每 800ms 检查一次前台全屏应用（视频/游戏防打扰），关闭该选项且未处于隐藏态时跳过 Win32 全屏检测
        if last_fs_check.elapsed() >= Duration::from_millis(800) {
            last_fs_check = Instant::now();
            let (bounds, was_hidden, hidden_cap) = {
                let st = DECK.lock();
                (
                    st.monitor_bounds,
                    st.hidden_for_fullscreen,
                    st.hidden_for_capture,
                )
            };
            if !hidden_cap && (hide_in_fullscreen || was_hidden) {
                let should_hide = hide_in_fullscreen
                    && !bounds.is_empty()
                    && platform::is_fullscreen_on_monitor(bounds);
                if should_hide != was_hidden {
                    let was_inside = {
                        let mut st = DECK.lock();
                        st.hidden_for_fullscreen = should_hide;
                        st.memory_low = should_hide;
                        if should_hide {
                            std::mem::replace(&mut st.pointer_inside, false)
                        } else {
                            false
                        }
                    };
                    if should_hide && was_inside {
                        let _ = app.emit_to(
                            DECK_WINDOW,
                            events::NOTES_DECK_HOVER,
                            DeckHoverPayload { inside: false, x: 0.0, y: 0.0 },
                        );
                    }
                    let ui = app.clone();
                    let _ = app.run_on_main_thread(move || {
                        if let Some(win) = ui.get_webview_window(DECK_WINDOW) {
                            if should_hide {
                                platform::hide_window(&win);
                                platform::set_webview_memory_low(&win, true);
                            } else if crate::lifecycle::is_ready(DECK_WINDOW) {
                                platform::set_webview_memory_low(&win, false);
                                let _ = platform::show_without_activate(&win);
                            }
                        }
                    });
                }
            }
        }

        // 先取光标坐标，再单次加锁 DECK 原地完成命中测试（零 Vec::clone 堆分配、消除双次加锁）
        let cursor = platform::cursor_position();
        let (
            edge,
            origin,
            size,
            scale,
            dragging,
            prev_inside,
            suppressed,
            dock_hover,
            hidden_fs,
            hidden_cap,
            hit,
        ) = {
            let st = DECK.lock();
            let sc = st.scale.max(0.5);
            let hit = if st.dragging {
                true
            } else if let Some((cx, cy)) = cursor {
                let logical_w = f64::from(st.size.0) / sc;
                let logical_h = f64::from(st.size.1) / sc;
                st.rects.iter().any(|r| {
                    let mut left = st.origin.0 + (r.x * sc).floor() as i32;
                    let top = st.origin.1 + (r.y * sc).floor() as i32;
                    let mut right = st.origin.0 + ((r.x + r.width) * sc).ceil() as i32;
                    let mut bottom = st.origin.1 + ((r.y + r.height) * sc).ceil() as i32;
                    // 贴靠屏幕边缘的矩形额外给 16px 容差，保证鼠标甩到屏幕最边缘也能百分百命中
                    match st.edge {
                        DockEdge::Right if r.x + r.width >= logical_w - 8.0 => right += 16,
                        DockEdge::Left if r.x <= 8.0 => left -= 16,
                        DockEdge::Bottom if r.y + r.height >= logical_h - 8.0 => bottom += 16,
                        _ => {}
                    }
                    cx >= left && cx <= right && cy >= top && cy <= bottom
                })
            } else {
                false
            };
            (
                st.edge,
                st.origin,
                st.size,
                sc,
                st.dragging,
                st.pointer_inside,
                st.suppress_until_leave,
                st.dock_hover_active,
                st.hidden_for_fullscreen,
                st.hidden_for_capture,
                hit,
            )
        };

        // 防残留自愈：若 Alt+Tab/UAC 导致前端丢失 pointerup，左键已松开 >150ms 时强制解除 dragging / dock_hover 并缩紧 SetWindowRgn
        if (dragging || dock_hover) && (platform::mouse_buttons() & 1) == 0 {
            let since = *stuck_drag_since.get_or_insert_with(Instant::now);
            if since.elapsed() >= Duration::from_millis(150) {
                stuck_drag_since = None;
                {
                    let mut st = DECK.lock();
                    st.dragging = false;
                    st.dock_hover_active = false;
                    st.pending_dock_payload = None;
                }
                refresh_deck_region(&app);
                let _ = app.emit_to(
                    DECK_WINDOW,
                    events::NOTES_DECK_DOCK_HOVER,
                    DeckDockHoverPayload {
                        active: false,
                        note_id: String::new(),
                        color: String::new(),
                        y: 0.0,
                        edge,
                    },
                );
            }
        } else {
            stuck_drag_since = None;
        }

        if hidden_fs || hidden_cap || dock_hover {
            outside_since = None;
            suppress_clear_since = None;
            idle_ticks = 0;
            std::thread::sleep(Duration::from_millis(if dock_hover { 40 } else { 160 }));
            continue;
        }

        let Some((cx, cy)) = cursor else {
            std::thread::sleep(Duration::from_millis(120));
            continue;
        };

        let right_edge = origin.0 + size.0 as i32;
        let bottom_edge = origin.1 + size.1 as i32;

        // 点击/撕离后处于防二次展开锁定期：只有当鼠标真正离开吸附边 56dp 区域且持续 70ms 后才解锁
        if suppressed {
            let away_px = (56.0 * scale) as i32;
            let left_edge_zone = !hit
                && match edge {
                    DockEdge::Right => (right_edge - cx) > away_px,
                    DockEdge::Left => (cx - origin.0) > away_px,
                    DockEdge::Bottom => (bottom_edge - cy) > away_px,
                };
            if left_edge_zone {
                let since = *suppress_clear_since.get_or_insert_with(Instant::now);
                if since.elapsed() >= Duration::from_millis(70) {
                    suppress_clear_since = None;
                    let should_enter_native = {
                        let mut st = DECK.lock();
                        st.suppress_until_leave = false;
                        platform::uses_native_deck_pill()
                            && st.resting_requested
                            && !st.native_pill_active
                            && !st.dragging
                            && !st.dock_hover_active
                            && !st.pointer_inside
                    };
                    if should_enter_native {
                        enter_native_pill_mode(&app);
                        continue;
                    }
                }
            } else {
                suppress_clear_since = None;
            }
            outside_since = None;
            idle_ticks = 0;
            std::thread::sleep(Duration::from_millis(24));
            continue;
        } else {
            suppress_clear_since = None;
        }

        if hit {
            outside_since = None;
            resting_since = None;
            set_deck_idle_memory(&app, false);
            if !prev_inside {
                DECK.lock().pointer_inside = true;
                let payload = DeckHoverPayload {
                    inside: true,
                    x: f64::from(cx - origin.0) / scale,
                    y: f64::from(cy - origin.1) / scale,
                };
                let _ = app.emit_to(DECK_WINDOW, events::NOTES_DECK_HOVER, payload);
            }
        } else if prev_inside {
            // 离场 90ms 连续防抖：防止药丸→扇开矩形同步的 5ms 窗口内误判离场导致瞬间消失
            let since = *outside_since.get_or_insert_with(Instant::now);
            if since.elapsed() >= Duration::from_millis(90) {
                outside_since = None;
                DECK.lock().pointer_inside = false;
                let payload = DeckHoverPayload {
                    inside: false,
                    x: f64::from(cx - origin.0) / scale,
                    y: f64::from(cy - origin.1) / scale,
                };
                let _ = app.emit_to(DECK_WINDOW, events::NOTES_DECK_HOVER, payload);
            }
        } else if platform::uses_native_deck_pill() && !dragging && !dock_hover && !suppressed {
            let want_rest = {
                let st = DECK.lock();
                st.resting_requested
                    && !st.native_pill_active
                    && !st.dragging
                    && !st.dock_hover_active
                    && !st.suppress_until_leave
                    && !st.pointer_inside
            };
            if want_rest {
                enter_native_pill_mode(&app);
                continue;
            }
        }

        // 自适应轮询节流：交互中与靠近吸附边 180dp 移动时保持 16ms（60Hz）零延迟，
        // 光标静止时平滑退避到 40ms / 110ms，显著降低后台空闲 CPU 占用
        let cursor_moved = last_cursor != Some((cx, cy));
        last_cursor = Some((cx, cy));
        if cursor_moved || hit || prev_inside || dragging {
            idle_ticks = 0;
        } else {
            idle_ticks = idle_ticks.saturating_add(1);
        }

        let sleep_ms = if hit || prev_inside || dragging {
            resting_since = None;
            set_deck_idle_memory(&app, false);
            16
        } else {
            let dist_to_edge = match edge {
                DockEdge::Right => (right_edge - cx).abs(),
                DockEdge::Left => (cx - origin.0).abs(),
                DockEdge::Bottom => (bottom_edge - cy).abs(),
            };
            if dist_to_edge <= (180.0 * scale) as i32 {
                resting_since = None;
                set_deck_idle_memory(&app, false);
                if idle_ticks < 20 { 16 } else { 40 }
            } else {
                // 光标远离边缘热区且持续静息 >= 8 秒，主动将牌组切入低内存目标
                let since = *resting_since.get_or_insert_with(Instant::now);
                if since.elapsed() >= Duration::from_secs(8) {
                    set_deck_idle_memory(&app, true);
                }
                if idle_ticks < 10 { 75 } else { 110 }
            }
        };
        std::thread::sleep(Duration::from_millis(sleep_ms));
    }
}

// ───────────────────────── 独立贴纸编辑浮窗 & 物理运动引擎 ─────────────────────────

pub fn editor_label(note_id: &str) -> String {
    format!("{EDITOR_PREFIX}{note_id}")
}

#[allow(clippy::too_many_arguments)]
fn emit_editor_motion(
    app: &AppHandle,
    label: &str,
    phase: &str,
    scale_x: f64,
    scale_y: f64,
    duration_ms: u32,
    tilt_deg: f64,
    origin_right: bool,
    edge: DockEdge,
) {
    let _ = app.emit_to(
        label,
        events::NOTES_EDITOR_MOTION,
        EditorMotionPayload {
            target_label: label.to_string(),
            phase: phase.to_string(),
            scale_x,
            scale_y,
            duration_ms,
            tilt_deg,
            origin_right,
            edge,
        },
    );
}

/// 零积压主线程窗口平移：如果上一帧移动还没执行完就自动跳帧，保证 120Hz 顺滑且绝不拖慢事件循环。
fn move_window_async(app: &AppHandle, label: &str, x: i32, y: i32, in_flight: &Arc<AtomicBool>) {
    if in_flight
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return;
    }
    let ui = app.clone();
    let lbl = label.to_string();
    let flag = Arc::clone(in_flight);
    let _ = app.run_on_main_thread(move || {
        if let Some(win) = ui.get_webview_window(&lbl) {
            let _ = platform::move_window(&win, x, y);
        }
        flag.store(false, Ordering::Release);
    });
}

fn move_window_sync(app: &AppHandle, label: &str, x: i32, y: i32) {
    let (tx, rx) = std::sync::mpsc::channel();
    let ui = app.clone();
    let lbl = label.to_string();
    let _ = app.run_on_main_thread(move || {
        if let Some(win) = ui.get_webview_window(&lbl) {
            let _ = platform::move_window(&win, x, y);
        }
        let _ = tx.send(());
    });
    let _ = rx.recv_timeout(Duration::from_millis(60));
}

/// 120Hz 窗口位移动画（支持 `spring` 轻欠阻尼入场与 `EaseOutQuint` 利落退场，可随时打断）。
fn animate_window_flight(
    app: &AppHandle,
    label: &str,
    gen: u64,
    from: (i32, i32),
    to: (i32, i32),
    duration_ms: u64,
    spring: bool,
) -> bool {
    if duration_ms == 0 || (from.0 == to.0 && from.1 == to.1) {
        if is_anim_gen(label, gen) {
            move_window_sync(app, label, to.0, to.1);
            return true;
        }
        return false;
    }

    let start = Instant::now();
    let total = Duration::from_millis(duration_ms);
    let in_flight = Arc::new(AtomicBool::new(false));
    let mut last = from;
    let mut focus_verified = false;

    loop {
        if !is_anim_gen(label, gen) {
            return false;
        }
        let elapsed = start.elapsed();
        // 入场飞行早期（~48ms）兜底复核一次前景焦点：防止刚点完 WS_EX_NOACTIVATE 牌组、
        // 上一个前台窗口仍在处理鼠标抬起时系统延后交出前台权导致编辑窗未获焦
        if spring && !focus_verified && elapsed >= Duration::from_millis(48) {
            focus_verified = true;
            if !is_editor_closing(label) && (platform::mouse_buttons() & 1) == 0 {
                let ui = app.clone();
                let lbl = label.to_string();
                let _ = app.run_on_main_thread(move || {
                    if is_anim_gen(&lbl, gen) && !is_editor_closing(&lbl) {
                        if let Some(win) = ui.get_webview_window(&lbl) {
                            if platform::is_window_visible(&win) && !win.is_focused().unwrap_or(false)
                            {
                                let _ = platform::take_focus(&win);
                            }
                        }
                    }
                });
            }
        }
        let t = (elapsed.as_secs_f64() / total.as_secs_f64()).min(1.0);
        let e = if spring {
            spring_ease_out(t)
        } else {
            ease_out_quint(t)
        };
        let nx = (f64::from(from.0) + f64::from(to.0 - from.0) * e).round() as i32;
        let ny = (f64::from(from.1) + f64::from(to.1 - from.1) * e).round() as i32;

        if t >= 1.0 {
            move_window_sync(app, label, to.0, to.1);
            return is_anim_gen(label, gen);
        }

        if (nx, ny) != last {
            last = (nx, ny);
            move_window_async(app, label, nx, ny, &in_flight);
        }
        std::thread::sleep(Duration::from_millis(8));
    }
}

fn compute_center_target(monitor: &MonitorInfo, pw: u32, ph: u32) -> (i32, i32) {
    let s = monitor.scale_factor.max(0.5);
    let wa = monitor.work_area;
    let step = {
        let mut st = DECK.lock();
        let cur = st.editor_cascade % 5;
        st.editor_cascade = st.editor_cascade.wrapping_add(1);
        cur as i32
    };
    let offset = (step * 24) as f64 * s;
    let cx = wa.x + (wa.width as i32 - pw as i32) / 2 + offset.round() as i32;
    let cy = wa.y + (wa.height as i32 - ph as i32) / 2 + offset.round() as i32;
    let x = cx.clamp(wa.x + 12, (wa.right() - pw as i32 - 12).max(wa.x));
    let y = cy.clamp(wa.y + 12, (wa.bottom() - ph as i32 - 12).max(wa.y));
    (x, y)
}

fn compute_dock_return_pos(
    app: &AppHandle,
    edge: DockEdge,
    win_w: u32,
    win_h: u32,
    hint_pos: Option<(i32, i32)>,
) -> (i32, i32) {
    let Some(m) = primary_monitor() else {
        return (0, 0);
    };
    let s = m.scale_factor.max(0.5);
    let wa = m.work_area;
    let ratio = state(app).settings.read().notes.dock_y_ratio.clamp(0.12, 0.88);
    let pad = (EDITOR_PAD * s).round() as i32;

    match edge {
        DockEdge::Right => {
            let dest_x = wa.right() - win_w as i32 + pad;
            let default_y = wa.y + (f64::from(wa.height) * ratio).round() as i32 - (win_h as i32 / 2);
            let dest_y = hint_pos.map(|p| p.1).unwrap_or(default_y).clamp(
                wa.y + pad,
                (wa.bottom() - win_h as i32 - pad).max(wa.y),
            );
            (dest_x, dest_y)
        }
        DockEdge::Left => {
            let dest_x = wa.x - pad;
            let default_y = wa.y + (f64::from(wa.height) * ratio).round() as i32 - (win_h as i32 / 2);
            let dest_y = hint_pos.map(|p| p.1).unwrap_or(default_y).clamp(
                wa.y + pad,
                (wa.bottom() - win_h as i32 - pad).max(wa.y),
            );
            (dest_x, dest_y)
        }
        DockEdge::Bottom => {
            let default_x = wa.x + (f64::from(wa.width) * ratio).round() as i32 - (win_w as i32 / 2);
            let dest_x = hint_pos.map(|p| p.0).unwrap_or(default_x).clamp(
                wa.x + pad,
                (wa.right() - win_w as i32 - pad).max(wa.x),
            );
            let dest_y = wa.bottom() - win_h as i32 + pad;
            (dest_x, dest_y)
        }
    }
}

pub(super) fn build_hidden_editor(
    app: &AppHandle,
    label: &str,
    title: &str,
    pinned: bool,
) -> Option<WebviewWindow> {
    // 同步清空旧窗的就绪/关闭残留状态，避免同 label 快速重开时 when_ready 误以为新页面已报到
    crate::lifecycle::forget(label);
    clear_editor_closing(label);
    match crate::webview_env::check(crate::webview_env::build_with_retry(|| {
        wm::builder(app, label)
            .title(title)
            .transparent(true)
            .shadow(false)
            .resizable(true)
            .min_inner_size(210.0, 170.0)
            .always_on_top(pinned)
            // 贴纸编辑弹窗/桌面小组件与贴图一致不进任务栏，避免 Windows 任务栏缩略图出现透明空白窗口卡片
            .skip_taskbar(true)
            .visible(false)
            .build()
    })) {
        Ok(win) => {
            platform::set_rounded(&win, false);
            platform::allow_webview_microphone(&win);
            Some(win)
        }
        Err(err) => {
            tracing::error!(label, "创建贴纸编辑窗失败：{err}");
            None
        }
    }
}

/// 打开新的临时编辑窗前，平滑收回其他未固定（非桌面常驻小组件）的临时编辑窗，
/// 避免快速连点多张扇开便签时旧窗在加载途中被抢走焦点而滞留屏幕；已固定（pinned）便签不受影响。
fn close_other_unpinned_editors(app: &AppHandle, keep_label: &str) {
    let bindings = editor_bindings().lock().clone();
    let targets: Vec<(String, String, bool)> = app
        .webview_windows()
        .into_iter()
        .filter_map(|(lbl, win)| {
            if !lbl.starts_with(EDITOR_PREFIX) || lbl == keep_label || is_editor_closing(&lbl) {
                return None;
            }
            if win.is_always_on_top().unwrap_or(false) {
                return None;
            }
            let note_id = bindings
                .get(&lbl)
                .cloned()
                .or_else(|| lbl.strip_prefix(EDITOR_PREFIX).map(str::to_string))
                .unwrap_or_default();
            if lbl.starts_with(stacks::STACK_PREFIX) || desktop::resident(app, &note_id) {
                return None;
            }
            let visible = platform::is_window_visible(&win);
            Some((lbl, note_id, visible))
        })
        .collect();

    for (other_lbl, other_note_id, visible) in targets {
        close_editor_window(app, Some(&other_lbl), &other_note_id, visible);
    }
}

/// 打开某条便签的独立贴纸编辑浮窗：
/// - 若从左/底/右边缘牌组点击（带 `origin`），贴纸从吸附边卡片位置原位形变并 120Hz `EaseOutQuint` 飞向居中；
/// - 否则做轻柔的 16px 上浮显现；若已打开则聚焦并轻脉动提示。
pub fn open_editor(
    app: &AppHandle,
    note_id: &str,
    origin: Option<LaunchOrigin>,
) -> AppResult<()> {
    open_editor_inner(app, note_id, origin, true)
}

/// 恢复桌面常驻纸卡时使用：保留用户当前已打开的临时未固定编辑窗，不触发收回。
pub(super) fn open_editor_for_restore(app: &AppHandle, note_id: &str) -> AppResult<()> {
    open_editor_inner(app, note_id, None, false)
}

fn open_editor_inner(
    app: &AppHandle,
    note_id: &str,
    origin: Option<LaunchOrigin>,
    close_others: bool,
) -> AppResult<()> {
    let note = state(app).db.with(|c| store::get(c, note_id))?;
    record_last_worked_note(&note.id);
    let existing_label = find_live_editor_label_for_note(app, &note.id);
    let label = existing_label
        .clone()
        .unwrap_or_else(|| editor_label(&note.id));
    let edge = current_edge(app);
    // 单击打开新编辑弹窗默认以“临时编辑态（未固定）”打开，点击空白处自动收回；
    // 若该便签已经作为常态小组件在桌面上打开，则保持其固定态并轻脉动聚焦。
    let mut pinned = note.pinned;
    if existing_label.is_none() && pinned && !desktop::resident(app, note_id) {
        pinned = false;
        if let Ok(updated) = state(app).db.with(|c| {
            store::update(
                c,
                &UpdateNoteInput {
                    id: note.id.clone(),
                    pinned: Some(false),
                    ..Default::default()
                },
            )
        }) {
            crate::sync::on_note_changed(app, &updated);
            let _ = app.emit(events::NOTES_CHANGED, &updated.id);
        }
    }
    let ui = app.clone();
    let nid = note.id.clone();
    let title = if note.title.trim().is_empty() {
        "Untitled note".to_string()
    } else {
        note.title.clone()
    };

    if origin.is_some_and(|o| o.in_deck) {
        suppress_deck_until_leave(app);
    }

    let _ = app.run_on_main_thread(move || {
        if close_others {
            close_other_unpinned_editors(&ui, &label);
        }
        if let Some(existing) = ui.get_webview_window(&label) {
            let was_closing = clear_editor_closing(&label);
            bind_editor_window(&label, &nid);
            // 若该窗口刚创建还在等首帧报到（尚未显示），忽略重复点击，交由进行中的入场动画自然完成
            if !was_closing && !crate::lifecycle::is_ready(&label) {
                return;
            }
            let gen = bump_anim_gen(&label);
            if was_closing {
                let _ = existing.set_always_on_top(pinned);
            }
            let _ = existing.unminimize();
            let _ = existing.show();
            let _ = platform::take_focus(&existing);
            if was_closing {
                // 退场动画途中再次被点开：立即拉回居中并重置前端形态，绝不残留 opacity:0 的缩小僵尸窗
                emit_editor_motion(&ui, &label, "pop-in", 1.0, 1.0, 220, 0.0, false, edge);
                if let (Ok(pos), Ok(size), Some(monitor)) = (
                    existing.outer_position(),
                    existing.outer_size(),
                    primary_monitor().or_else(wm::monitor_under_cursor),
                ) {
                    let from = (pos.x, pos.y);
                    let target = compute_center_target(&monitor, size.width, size.height);
                    let app_bg = ui.clone();
                    let lbl = label.clone();
                    let _ = std::thread::Builder::new()
                        .name("notes-editor-revive".into())
                        .spawn(move || {
                            animate_window_flight(&app_bg, &lbl, gen, from, target, 220, true);
                        });
                }
            } else {
                emit_editor_motion(&ui, &label, "focus-pulse", 1.0, 1.0, 180, 0.0, false, edge);
            }
            return;
        }
        bind_editor_window(&label, &nid);
        if let Some(rect) = desktop::load(&ui, &nid).ok().flatten().and_then(|p| p.restore_rect()) {
            if let Some(win) = build_hidden_editor(&ui, &label, &title, pinned) {
                let _ = platform::place_window(&win, rect.x, rect.y, rect.width, rect.height);
                crate::lifecycle::when_ready(&ui, &label, |_| {}, |_, win| {
                    let _ = win.show();
                });
            }
            return;
        }
        create_and_animate_editor(&ui, &label, &title, pinned, origin, edge);
    });
    Ok(())
}

/// 在当前贴纸编辑窗内原位切换到另一条便签（零闪烁复用窗口，更新标题、置顶态与最近编辑记录）。
pub fn switch_editor_note(app: &AppHandle, label: &str, target_note_id: &str) -> AppResult<NoteItem> {
    let note = state(app).db.with(|c| store::get(c, target_note_id))?;
    bind_editor_window(label, &note.id);
    let ui = app.clone();
    let lbl = label.to_string();
    let pinned = note.pinned;
    let title = if note.title.trim().is_empty() {
        "Untitled note".to_string()
    } else {
        note.title.clone()
    };
    let keep_window_pin = stacks::stack_id_from_label(label).is_some();
    let _ = app.run_on_main_thread(move || {
        if let Some(win) = ui.get_webview_window(&lbl) {
            let _ = win.set_title(&title);
            if !keep_window_pin {
                let _ = win.set_always_on_top(pinned);
            }
        }
    });
    Ok(note)
}

/// 全局热键：打开（或切换收起）最近编辑过的那条活跃便签；若尚无活跃便签则直接新建一条。
pub fn open_last_note(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        let remembered = last_worked_note().lock().clone();
        let target: Option<NoteItem> = state(&app)
            .db
            .with(|c| {
                if let Some(ref id) = remembered {
                    if let Ok(item) = store::get(c, id) {
                        if item.status == "active" {
                            return Ok(Some(item));
                        }
                    }
                }
                let active = store::list(
                    c,
                    &store::NoteQuery {
                        status: Some("active".to_string()),
                        keyword: None,
                        folder_id: None,
                    },
                )?;
                Ok(active.into_iter().max_by_key(|n| n.updated_at))
            })
            .ok()
            .flatten();

        let Some(note) = target else {
            if let Err(err) = quick_create(&app, None, None, None, true, None) {
                tracing::warn!("打开最近便签时自动新建失败：{err}");
            }
            return;
        };

        if let Some(lbl) = find_live_editor_label_for_note(&app, &note.id) {
            let is_focused = app
                .get_webview_window(&lbl)
                .and_then(|w| w.is_focused().ok())
                .unwrap_or(false);
            if is_focused {
                close_editor_window(&app, Some(&lbl), &note.id, true);
                return;
            }
        }

        if let Err(err) = open_editor(&app, &note.id, None) {
            tracing::warn!("打开最近便签失败：{err}");
        }
    });
}

fn create_and_animate_editor(
    app: &AppHandle,
    label: &str,
    title: &str,
    pinned: bool,
    origin: Option<LaunchOrigin>,
    edge: DockEdge,
) {
    let Some(win) = build_hidden_editor(app, label, title, pinned) else {
        return;
    };
    let monitor = primary_monitor().or_else(wm::monitor_under_cursor);
    let Some(monitor) = monitor else {
        let _ = win.show();
        let _ = platform::take_focus(&win);
        return;
    };

    let s = monitor.scale_factor.max(0.5);
    let pw = (EDITOR_LOGICAL_W * s).round() as u32;
    let ph = (EDITOR_LOGICAL_H * s).round() as u32;
    let target = compute_center_target(&monitor, pw, ph);

    let (start, prep_sx, prep_sy, duration_ms, from_edge) = match origin {
        Some(orig) if orig.in_deck => {
            let (deck_origin, deck_s) = {
                let st = DECK.lock();
                (st.origin, st.scale.max(0.5))
            };
            let (sx_win, sy_win) = match edge {
                DockEdge::Right => {
                    let card_right_phys =
                        deck_origin.0 + ((orig.x + orig.width) * deck_s).round() as i32;
                    let card_top_phys = deck_origin.1 + (orig.y * deck_s).round() as i32;
                    (
                        card_right_phys - ((EDITOR_LOGICAL_W - EDITOR_PAD) * s).round() as i32,
                        card_top_phys - (EDITOR_PAD * s).round() as i32,
                    )
                }
                DockEdge::Left => {
                    let card_left_phys = deck_origin.0 + (orig.x * deck_s).round() as i32;
                    let card_top_phys = deck_origin.1 + (orig.y * deck_s).round() as i32;
                    (
                        card_left_phys - (EDITOR_PAD * s).round() as i32,
                        card_top_phys - (EDITOR_PAD * s).round() as i32,
                    )
                }
                DockEdge::Bottom => {
                    let card_mid_x =
                        deck_origin.0 + ((orig.x + orig.width * 0.5) * deck_s).round() as i32;
                    let card_bottom =
                        deck_origin.1 + ((orig.y + orig.height) * deck_s).round() as i32;
                    (
                        card_mid_x - (EDITOR_LOGICAL_W * 0.5 * s).round() as i32,
                        card_bottom - ((EDITOR_LOGICAL_H - EDITOR_PAD) * s).round() as i32,
                    )
                }
            };
            let scale_x = (orig.width / EDITOR_CARD_SIZE).clamp(0.16, 1.0);
            let scale_y = (orig.height / EDITOR_CARD_SIZE).clamp(0.16, 1.0);
            ((sx_win, sy_win), scale_x, scale_y, 330_u32, true)
        }
        _ => (
            (target.0, target.1 + (16.0 * s).round() as i32),
            0.94,
            0.94,
            230_u32,
            false,
        ),
    };

    let _ = platform::place_window(&win, start.0, start.1, pw, ph);

    let gen = bump_anim_gen(label);
    let label_owned = label.to_string();
    let origin_right = edge == DockEdge::Right;
    crate::lifecycle::when_ready(
        app,
        label,
        |_| {},
        move |app, _window| {
            if !is_anim_gen(&label_owned, gen) || is_editor_closing(&label_owned) {
                return;
            }
            emit_editor_motion(
                app,
                &label_owned,
                if from_edge { "morph-prep" } else { "pop-prep" },
                prep_sx,
                prep_sy,
                0,
                0.0,
                origin_right,
                edge,
            );
            let app_bg = app.clone();
            let lbl = label_owned.clone();
            let _ = std::thread::Builder::new()
                .name("notes-editor-morph-in".into())
                .spawn(move || {
                    std::thread::sleep(Duration::from_millis(24));
                    if !is_anim_gen(&lbl, gen) || is_editor_closing(&lbl) {
                        return;
                    }
                    let (tx, rx) = std::sync::mpsc::channel();
                    let ui = app_bg.clone();
                    let lbl_ui = lbl.clone();
                    let _ = app_bg.run_on_main_thread(move || {
                        if !is_anim_gen(&lbl_ui, gen) || is_editor_closing(&lbl_ui) {
                            let _ = tx.send(());
                            return;
                        }
                        if let Some(w) = ui.get_webview_window(&lbl_ui) {
                            let _ = w.show();
                            let _ = platform::take_focus(&w);
                        }
                        emit_editor_motion(
                            &ui,
                            &lbl_ui,
                            if from_edge { "morph-in" } else { "pop-in" },
                            1.0,
                            1.0,
                            duration_ms,
                            0.0,
                            origin_right,
                            edge,
                        );
                        let _ = tx.send(());
                    });
                    let _ = rx.recv_timeout(Duration::from_millis(80));
                    animate_window_flight(&app_bg, &lbl, gen, start, target, u64::from(duration_ms), true);
                });
        },
    );
}

/// 从左/底/右边缘牌组按住拖离：无缝接管鼠标，生成置顶桌面便签小组件并 120Hz 贴手跟随。
pub fn tear_off_start(
    app: &AppHandle,
    note_id: &str,
    grab_x: f64,
    grab_y: f64,
) -> AppResult<()> {
    suppress_deck_until_leave(app);

    let note = state(app).db.with(|c| {
        let cur = store::get(c, note_id)?;
        if cur.pinned {
            Ok(cur)
        } else {
            store::update(
                c,
                &UpdateNoteInput {
                    id: cur.id,
                    pinned: Some(true),
                    ..Default::default()
                },
            )
        }
    })?;
    crate::sync::on_note_changed(app, &note);
    let _ = app.emit(events::NOTES_CHANGED, &note.id);

    let edge = current_edge(app);
    let label = find_live_editor_label_for_note(app, &note.id)
        .unwrap_or_else(|| editor_label(&note.id));
    bind_editor_window(&label, &note.id);
    let note_id_owned = note.id.clone();
    let color = note.color.clone();
    let title = if note.title.trim().is_empty() {
        "Untitled note".to_string()
    } else {
        note.title.clone()
    };

    let monitor = primary_monitor().or_else(wm::monitor_under_cursor);
    let s = monitor.as_ref().map(|m| m.scale_factor.max(0.5)).unwrap_or(1.0);
    let pw = (EDITOR_LOGICAL_W * s).round() as u32;
    let ph = (EDITOR_LOGICAL_H * s).round() as u32;
    let offset_phys = (
        (grab_x.clamp(40.0, EDITOR_LOGICAL_W - 40.0) * s).round() as i32,
        (grab_y.clamp(22.0, 128.0) * s).round() as i32,
    );
    let (cx, cy) = platform::cursor_position().unwrap_or((400, 300));
    let init_x = cx - offset_phys.0;
    let init_y = cy - offset_phys.1;

    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        clear_editor_closing(&label);
        let gen = bump_anim_gen(&label);
        if let Some(existing) = ui.get_webview_window(&label) {
            let _ = existing.set_always_on_top(true);
            let _ = platform::move_window(&existing, init_x, init_y);
            let _ = existing.unminimize();
            let _ = existing.show();
            let _ = platform::take_focus(&existing);
            emit_editor_motion(&ui, &label, "tear-off", 1.0, 1.0, 160, 0.0, false, edge);
            spawn_drag_follow(
                ui.clone(),
                note_id_owned,
                label,
                color,
                edge,
                gen,
                offset_phys,
                true,
            );
            return;
        }

        let Some(win) = build_hidden_editor(&ui, &label, &title, true) else {
            return;
        };
        let _ = platform::place_window(&win, init_x, init_y, pw, ph);

        let lbl_ready = label.clone();
        let nid_ready = note_id_owned.clone();
        let col_ready = color.clone();
        crate::lifecycle::when_ready(
            &ui,
            &label,
            |_| {},
            move |app, window| {
                let (cur_x, cur_y) = platform::cursor_position().unwrap_or((cx, cy));
                let _ =
                    platform::move_window(&window, cur_x - offset_phys.0, cur_y - offset_phys.1);
                let _ = window.show();
                let _ = platform::take_focus(&window);
                emit_editor_motion(app, &lbl_ready, "tear-off", 1.0, 1.0, 170, 0.0, false, edge);
                spawn_drag_follow(
                    app.clone(),
                    nid_ready,
                    lbl_ready,
                    col_ready,
                    edge,
                    gen,
                    offset_phys,
                    true,
                );
            },
        );
    });
    Ok(())
}

/// 在已打开的贴纸编辑窗标题区按下左键，进入 120Hz 自定义拖拽（支持惯性滑停 & 向吸附边甩回牌组）。
pub fn start_editor_drag(
    app: &AppHandle,
    window_label: Option<&str>,
    note_id: &str,
) -> AppResult<()> {
    let edge = current_edge(app);
    let label = window_label
        .map(str::to_string)
        .or_else(|| find_live_editor_label_for_note(app, note_id))
        .unwrap_or_else(|| editor_label(note_id));
    if is_editor_closing(&label) {
        return Ok(());
    }
    if (platform::mouse_buttons() & 1) == 0 {
        // 快速轻点标题栏（松手早于 IPC 到达）时立刻回发 settle，防止前端拖拽保护锁永久残留
        emit_editor_motion(app, &label, "settle", 1.0, 1.0, 0, 0.0, false, edge);
        return Ok(());
    }
    let note = state(app).db.with(|c| store::get(c, note_id))?;
    bind_editor_window(&label, &note.id);
    let note_id_owned = note.id.clone();
    let color = note.color.clone();

    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        if is_editor_closing(&label) {
            return;
        }
        let Some(win) = ui.get_webview_window(&label) else {
            return;
        };
        let Some((cx, cy)) = platform::cursor_position() else {
            emit_editor_motion(&ui, &label, "settle", 1.0, 1.0, 0, 0.0, false, edge);
            return;
        };
        let Ok(pos) = win.outer_position() else {
            emit_editor_motion(&ui, &label, "settle", 1.0, 1.0, 0, 0.0, false, edge);
            return;
        };
        let offset_phys = (cx - pos.x, cy - pos.y);
        let gen = bump_anim_gen(&label);
        emit_editor_motion(&ui, &label, "dragging", 1.0, 1.0, 120, 0.0, false, edge);
        spawn_drag_follow(
            ui.clone(),
            note_id_owned,
            label,
            color,
            edge,
            gen,
            offset_phys,
            false,
        );
    });
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn spawn_drag_follow(
    app: AppHandle,
    note_id: String,
    label: String,
    color: String,
    edge: DockEdge,
    gen: u64,
    offset_phys: (i32, i32),
    from_tear_off: bool,
) {
    let _ = std::thread::Builder::new()
        .name("notes-editor-drag".into())
        .spawn(move || {
            run_drag_follow(
                app,
                note_id,
                label,
                color,
                edge,
                gen,
                offset_phys,
                from_tear_off,
            );
        });
}

#[allow(clippy::too_many_arguments)]
fn run_drag_follow(
    app: AppHandle,
    note_id: String,
    label: String,
    color: String,
    edge: DockEdge,
    gen: u64,
    offset_phys: (i32, i32),
    from_tear_off: bool,
) {
    let Some(monitor) = primary_monitor().or_else(wm::monitor_under_cursor) else {
        return;
    };
    let s = monitor.scale_factor.max(0.5);
    let wa = monitor.work_area;

    let (win_w, win_h) = app
        .get_webview_window(&label)
        .and_then(|w| w.outer_size().ok())
        .map(|sz| (sz.width, sz.height))
        .unwrap_or((
            (EDITOR_LOGICAL_W * s).round() as u32,
            (EDITOR_LOGICAL_H * s).round() as u32,
        ));

    let (deck_origin, deck_scale) = {
        let st = DECK.lock();
        (st.origin, st.scale.max(0.5))
    };

    let in_flight = Arc::new(AtomicBool::new(false));
    let mut prev_cursor = platform::cursor_position().unwrap_or((wa.x + 200, wa.y + 200));
    let mut prev_time = Instant::now();
    let mut cur_win = (prev_cursor.0 - offset_phys.0, prev_cursor.1 - offset_phys.1);
    let mut vx = 0.0_f64;
    let mut vy = 0.0_f64;
    let mut last_tilt = 0.0_f64;
    let mut dock_hover = false;
    let mut last_dock_axis = -100.0_f64;
    let mut armed_for_dock = !from_tear_off;

    let check_dock = |pos: (i32, i32), vx_cur: f64, vy_cur: f64, reach_dp: f64| -> bool {
        let proj_dx = (vx_cur / 1000.0) * (0.990 / (1.0 - 0.990));
        let proj_dy = (vy_cur / 1000.0) * (0.990 / (1.0 - 0.990));
        match edge {
            DockEdge::Right => {
                let win_right = pos.0 + win_w as i32;
                let near = win_right >= wa.right() - (64.0 * s).round() as i32;
                let flick = vx_cur > 480.0 * s
                    && (f64::from(win_right) + proj_dx) >= (f64::from(wa.right()) - 28.0 * s)
                    && win_right >= wa.right() - (reach_dp * s).round() as i32;
                near || flick
            }
            DockEdge::Left => {
                let near = pos.0 <= wa.x + (64.0 * s).round() as i32;
                let flick = vx_cur < -480.0 * s
                    && (f64::from(pos.0) + proj_dx) <= (f64::from(wa.x) + 28.0 * s)
                    && pos.0 <= wa.x + (reach_dp * s).round() as i32;
                near || flick
            }
            DockEdge::Bottom => {
                let win_bottom = pos.1 + win_h as i32;
                let near = win_bottom >= wa.bottom() - (64.0 * s).round() as i32;
                let flick = vy_cur > 480.0 * s
                    && (f64::from(win_bottom) + proj_dy) >= (f64::from(wa.bottom()) - 28.0 * s)
                    && win_bottom >= wa.bottom() - (reach_dp * s).round() as i32;
                near || flick
            }
        }
    };

    while is_anim_gen(&label, gen) && (platform::mouse_buttons() & 1) != 0 {
        let Some((cx, cy)) = platform::cursor_position() else {
            break;
        };
        let now = Instant::now();
        let dt = now.duration_since(prev_time).as_secs_f64();
        if dt >= 0.002 {
            let inst_vx = f64::from(cx - prev_cursor.0) / dt;
            let inst_vy = f64::from(cy - prev_cursor.1) / dt;
            vx = vx * 0.62 + inst_vx * 0.38;
            vy = vy * 0.62 + inst_vy * 0.38;
            prev_cursor = (cx, cy);
            prev_time = now;
        }

        let nx = cx - offset_phys.0;
        let ny = cy - offset_phys.1;
        if (nx, ny) != cur_win {
            cur_win = (nx, ny);
            move_window_async(&app, &label, nx, ny, &in_flight);
        }

        if !armed_for_dock {
            let detached = match edge {
                DockEdge::Right => (cur_win.0 + win_w as i32) < wa.right() - (92.0 * s).round() as i32,
                DockEdge::Left => cur_win.0 > wa.x + (92.0 * s).round() as i32,
                DockEdge::Bottom => (cur_win.1 + win_h as i32) < wa.bottom() - (92.0 * s).round() as i32,
            };
            if detached {
                armed_for_dock = true;
            }
        }

        let want_dock = armed_for_dock && check_dock(cur_win, vx, vy, 320.0);
        let deck_axis = match edge {
            DockEdge::Right | DockEdge::Left => {
                f64::from(cur_win.1 + (win_h as i32 / 2) - deck_origin.1) / deck_scale
            }
            DockEdge::Bottom => {
                f64::from(cur_win.0 + (win_w as i32 / 2) - deck_origin.0) / deck_scale
            }
        };

        if want_dock != dock_hover {
            dock_hover = want_dock;
            last_dock_axis = deck_axis;
            set_deck_dock_hover(&app, dock_hover, &note_id, &color, deck_axis, edge);
            if dock_hover {
                last_tilt = 0.0;
                emit_editor_motion(
                    &app,
                    &label,
                    "dock-hover",
                    0.90,
                    0.90,
                    150,
                    0.0,
                    edge == DockEdge::Right,
                    edge,
                );
            } else {
                emit_editor_motion(&app, &label, "dock-leave", 1.0, 1.0, 150, 0.0, false, edge);
            }
        } else if dock_hover && (deck_axis - last_dock_axis).abs() > 4.0 {
            last_dock_axis = deck_axis;
            set_deck_dock_hover(&app, true, &note_id, &color, deck_axis, edge);
        } else if !dock_hover {
            let target_tilt = (vx / (1400.0 * s)).clamp(-1.0, 1.0) * 2.1;
            if (target_tilt - last_tilt).abs() > 0.35 {
                last_tilt = target_tilt;
                emit_editor_motion(
                    &app,
                    &label,
                    "dragging",
                    1.0,
                    1.0,
                    100,
                    target_tilt,
                    false,
                    edge,
                );
            }
        }

        std::thread::sleep(Duration::from_millis(8));
    }

    if !is_anim_gen(&label, gen) {
        if dock_hover {
            set_deck_dock_hover(&app, false, &note_id, &color, 0.0, edge);
        }
        return;
    }

    if dock_hover {
        set_deck_dock_hover(&app, false, &note_id, &color, 0.0, edge);
    }

    let should_dock = armed_for_dock && check_dock(cur_win, vx, vy, 380.0);

    if should_dock {
        // 仅将当前被拖回的这一条便签取消固定并收回边缘牌组，同时锁定边缘避免松手瞬间误触发整组扇开
        mark_editor_closing(&label);
        desktop::release(&app, &note_id);
        unbind_editor_window(&label);
        suppress_deck_until_leave(&app);
        if let Ok(updated) = state(&app).db.with(|c| {
            store::update(
                c,
                &UpdateNoteInput {
                    id: note_id.clone(),
                    pinned: Some(false),
                    ..Default::default()
                },
            )
        }) {
            crate::sync::on_note_changed(&app, &updated);
        }
        let _ = app.emit(events::NOTES_CHANGED, &note_id);

        let dest = compute_dock_return_pos(&app, edge, win_w, win_h, Some(cur_win));
        emit_editor_motion(
            &app,
            &label,
            "morph-out",
            0.16,
            0.20,
            220,
            0.0,
            edge == DockEdge::Right,
            edge,
        );
        if animate_window_flight(&app, &label, gen, cur_win, dest, 220, false) {
            emit_deck_pulse(&app, &color);
            destroy_editor_now(&app, &label);
        }
        return;
    }

    // 普通松手：带轻微 macOS 风格惯性滑停（180ms EaseOutQuint），并稳妥贴合工作区边界
    emit_editor_motion(&app, &label, "settle", 1.0, 1.0, 180, 0.0, false, edge);
    let max_glide = 136.0 * s;
    let dx = ((vx / 1000.0) * 52.0).clamp(-max_glide, max_glide);
    let dy = ((vy / 1000.0) * 52.0).clamp(-max_glide, max_glide);
    let margin = (10.0 * s).round() as i32;
    let edge_guard = (56.0 * s).round() as i32;

    let min_x = wa.x
        + if from_tear_off && edge == DockEdge::Left {
            edge_guard
        } else {
            margin
        };
    let max_x = (wa.right()
        - win_w as i32
        - if from_tear_off && edge == DockEdge::Right {
            edge_guard
        } else {
            margin
        })
    .max(min_x);
    let min_y = wa.y + margin;
    let max_y = (wa.bottom()
        - win_h as i32
        - if from_tear_off && edge == DockEdge::Bottom {
            edge_guard
        } else {
            margin
        })
    .max(min_y);

    let tx = (cur_win.0 + dx.round() as i32).clamp(min_x, max_x);
    let ty = (cur_win.1 + dy.round() as i32).clamp(min_y, max_y);

    if f64::from(tx - cur_win.0).hypot(f64::from(ty - cur_win.1)) >= 3.0 {
        animate_window_flight(&app, &label, gen, cur_win, (tx, ty), 180, false);
    }
}

pub fn set_editor_pinned(app: &AppHandle, note_id: &str, pinned: bool) {
    let label = find_live_editor_label_for_note(app, note_id)
        .unwrap_or_else(|| editor_label(note_id));
    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(win) = ui.get_webview_window(&label) {
            let _ = win.set_always_on_top(pinned);
        }
    });
}

/// 若该便签当前有打开且可见的独立贴片编辑窗，返回其窗口 label（供触发器优先在贴片本体轻叩提醒）。
pub fn live_editor_label_if_visible(app: &AppHandle, note_id: &str) -> Option<String> {
    let label = find_live_editor_label_for_note(app, note_id)?;
    let win = app.get_webview_window(&label)?;
    let visible = win.is_visible().unwrap_or(false);
    let minimized = win.is_minimized().unwrap_or(false);
    (visible && !minimized).then_some(label)
}

fn destroy_editor_now(app: &AppHandle, label: &str) {
    clear_editor_closing(label);
    clear_anim_gen(label);
    unbind_editor_window(label);
    let ui = app.clone();
    let lbl = label.to_string();
    let _ = app.run_on_main_thread(move || {
        // 同步清除 lifecycle 就绪标记，防止随后立即以同 label 重建时误跳过页面初始化等待
        crate::lifecycle::forget(&lbl);
        if let Some(win) = ui.get_webview_window(&lbl) {
            let _ = win.destroy();
        }
    });
}

/// 按窗口 label 安全关闭单个便签编辑窗或桌面卡组窗。
/// - 卡组窗（`notes-editor-stack-*`）：不解绑单条便签的桌面固定态，仅清理绑定并销毁窗口；
/// - 普通贴纸编辑窗：优先按 `EDITOR_BINDINGS` 解析当前实际编辑的 `note_id`（再兜底剥离 `EDITOR_PREFIX`），
///   走标准无动画关闭流程释放桌面固定态、清理绑定并销毁窗口。
pub fn close_editor_by_label(app: &AppHandle, label: &str) -> bool {
    if !label.starts_with(EDITOR_PREFIX) || app.get_webview_window(label).is_none() {
        return false;
    }
    if label.starts_with(stacks::STACK_PREFIX) {
        mark_editor_closing(label);
        let _ = bump_anim_gen(label);
        destroy_editor_now(app, label);
        return true;
    }
    let note_id = editor_bindings()
        .lock()
        .get(label)
        .cloned()
        .or_else(|| label.strip_prefix(EDITOR_PREFIX).map(str::to_string));
    let Some(note_id) = note_id.filter(|id| !id.is_empty()) else {
        mark_editor_closing(label);
        let _ = bump_anim_gen(label);
        destroy_editor_now(app, label);
        return true;
    };
    close_editor_window(app, Some(label), &note_id, false);
    true
}

/// 关闭某条便签的独立浮窗：`animated == true` 时非对称 230ms `EaseOutQuint` 飞回吸附边缘药丸并触发脉动。
pub fn close_editor(app: &AppHandle, note_id: &str, animated: bool) {
    close_editor_window(app, None, note_id, animated);
}

pub fn close_editor_window(
    app: &AppHandle,
    window_label: Option<&str>,
    note_id: &str,
    animated: bool,
) {
    let label = window_label
        .map(str::to_string)
        .or_else(|| find_live_editor_label_for_note(app, note_id))
        .unwrap_or_else(|| editor_label(note_id));

    // 先解绑当前窗口，仅当没有其他活跃编辑窗绑定同一 note_id 时才清除桌面固定态，杜绝误取消其他置顶贴纸
    unbind_editor_window(&label);
    let held_elsewhere = {
        let map = editor_bindings().lock();
        map.iter()
            .any(|(lbl, nid)| lbl != &label && nid == note_id && app.get_webview_window(lbl).is_some())
    };
    if !held_elsewhere {
        desktop::release(app, note_id);
        if let Ok(cur) = state(app).db.with(|c| store::get(c, note_id)) {
            if cur.pinned {
                if let Ok(updated) = state(app).db.with(|c| {
                    store::update(
                        c,
                        &UpdateNoteInput {
                            id: note_id.to_string(),
                            pinned: Some(false),
                            ..Default::default()
                        },
                    )
                }) {
                    crate::sync::on_note_changed(app, &updated);
                    let _ = app.emit(events::NOTES_CHANGED, &updated.id);
                }
            }
        }
    }

    if !animated {
        mark_editor_closing(&label);
        let _ = bump_anim_gen(&label);
        destroy_editor_now(app, &label);
        return;
    }

    // 同一窗口已在执行 morph-out 退场时忽略重复触发，避免从半途坐标反复重置动画
    if !mark_editor_closing(&label) {
        return;
    }

    let edge = current_edge(app);
    let color = state(app)
        .db
        .with(|c| store::get(c, note_id))
        .map(|n| n.color)
        .unwrap_or_else(|_| "yellow".to_string());

    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(win) = ui.get_webview_window(&label) else {
            clear_editor_closing(&label);
            return;
        };
        let Ok(pos) = win.outer_position() else {
            destroy_editor_now(&ui, &label);
            return;
        };
        let Ok(size) = win.outer_size() else {
            destroy_editor_now(&ui, &label);
            return;
        };
        let gen = bump_anim_gen(&label);
        let from = (pos.x, pos.y);
        let dest = compute_dock_return_pos(&ui, edge, size.width, size.height, None);
        emit_editor_motion(
            &ui,
            &label,
            "morph-out",
            0.20,
            0.22,
            230,
            0.0,
            edge == DockEdge::Right,
            edge,
        );

        let app_bg = ui.clone();
        let lbl = label.clone();
        let _ = std::thread::Builder::new()
            .name("notes-editor-morph-out".into())
            .spawn(move || {
                if animate_window_flight(&app_bg, &lbl, gen, from, dest, 230, false) {
                    emit_deck_pulse(&app_bg, &color);
                    destroy_editor_now(&app_bg, &lbl);
                }
            });
    });
}

/// 快速新建便签并直接浮出贴纸编辑窗（牌组 `+` 按钮、热键 `Alt+Shift+N`、托盘菜单共用）。
pub fn quick_create(
    app: &AppHandle,
    title: Option<String>,
    body: Option<String>,
    color: Option<String>,
    open_window: bool,
    origin: Option<LaunchOrigin>,
) -> AppResult<NoteItem> {
    let defaults = state(app).settings.read().notes.clone();
    let note = state(app).db.with(|c| {
        store::create(
            c,
            &NewNoteInput {
                title,
                body,
                color: color.or(Some(defaults.default_color)),
                font: Some(defaults.default_note_font),
                appearance: defaults.default_appearance,
                folder_id: None,
                insert_top: Some(true),
            },
        )
    })?;
    crate::sync::on_note_changed(app, &note);
    folder_sync::on_note_changed(app, &note);
    let _ = app.emit(events::NOTES_CHANGED, &note.id);
    if open_window {
        open_editor(app, &note.id, origin)?;
    }
    Ok(note)
}

// ───────────────────────── macOS 风格「所有笔记」独立管理窗 ─────────────────────────

pub fn open_manager(app: &AppHandle, focus_note_id: Option<&str>) {
    let focus = focus_note_id.map(str::to_string);
    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        crate::lifecycle::when_ready(&ui, MANAGER_WINDOW, create_manager, move |app, window| {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = platform::take_focus(&window);
            if let Some(id) = focus {
                let _ = app.emit_to(MANAGER_WINDOW, events::NOTES_SELECT, id);
            }
        });
    });
}

fn create_manager(app: &AppHandle) {
    match crate::webview_env::check(crate::webview_env::build_with_retry(|| {
        wm::framed_builder(app, MANAGER_WINDOW)
            .title("All Notes")
            .inner_size(880.0, 580.0)
            .min_inner_size(720.0, 460.0)
            .transparent(true)
            .resizable(true)
            .shadow(true)
            .center()
            .build()
    })) {
        Ok(window) => {
            wm::apply_window_effects(app, &window);
            platform::allow_webview_microphone(&window);
            if let Some(monitor) = wm::monitor_under_cursor().or_else(primary_monitor) {
                let _ = wm::place_on_monitor(&window, &monitor, 880.0, 580.0, wm::Anchor::Center);
            }
        }
        Err(err) => tracing::error!("创建所有笔记窗口失败：{err}"),
    }
}
