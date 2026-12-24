//! 自己画的右键菜单（贴图用）：和程序别的地方一样的样子（图标、快捷键、深浅色），不是系统那种灰色的菜单。
//!
//! 贴图窗口只有图那么大，菜单画在贴图里会被裁掉，所以菜单是一个单独的小浮层窗口：
//! 贴图把菜单项交过来（`popmenu_open`），菜单窗口在鼠标那里弹出、量好自己多大再摆（`popmenu_place`，
//! 靠屏幕边时往里收 / 往上翻），点了哪项把编号发回给贴图（`popmenu-select` 事件），点别处或按 Esc 就收起。
//! 菜单项的内容 Rust 不管，原样转给菜单页面。

use std::sync::atomic::{AtomicU64, Ordering};

use parking_lot::Mutex;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::error::AppResult;
use crate::platform::{self, FloatingKind, PopupDismissFlag};
use crate::wm;

pub const WINDOW: &str = "popmenu";
/// 托盘图标要的菜单（Windows）：选了哪项不发事件给窗口，直接交给 `tray::run`
pub const TRAY_OWNER: &str = "tray";

/// 菜单项、谁要的菜单、在哪弹（屏幕物理坐标）
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pending {
    /// 单调递增会话序号：防止旧菜单失焦延迟到达的 `close`/`place`/`pick` 误伤新弹出的菜单
    pub seq: u64,
    pub owner: String,
    pub items: serde_json::Value,
    #[serde(skip)]
    at: (i32, i32),
}

static SEQ: AtomicU64 = AtomicU64::new(0);
static PENDING: Mutex<Option<Pending>> = Mutex::new(None);

fn take_if_matches(slot: &mut Option<Pending>, seq: Option<u64>) -> Option<Pending> {
    match (slot.as_ref(), seq) {
        (Some(p), Some(s)) if p.seq != s => None,
        (Some(_), _) => slot.take(),
        (None, _) => None,
    }
}

fn at_if_matches(slot: &Option<Pending>, seq: Option<u64>) -> Option<(i32, i32)> {
    slot.as_ref()
        .filter(|p| seq.is_none_or(|s| p.seq == s))
        .map(|p| p.at)
}

fn ensure(app: &AppHandle) -> Option<tauri::WebviewWindow> {
    if let Some(w) = app.get_webview_window(WINDOW) {
        return Some(w);
    }
    match crate::webview_env::build_with_retry(|| {
        let builder = wm::builder(app, WINDOW)
            .transparent(true)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .shadow(false)
            .inner_size(260.0, 360.0);
        platform::build_floating(builder, FloatingKind::Panel)
    }) {
        Ok(w) => {
            w.on_window_event(|ev| {
                if matches!(ev, tauri::WindowEvent::Destroyed) {
                    platform::set_popup_dismiss_flag(PopupDismissFlag::Popmenu, false);
                }
            });
            Some(w)
        }
        Err(err) => {
            tracing::warn!("创建菜单窗口失败：{err}");
            None
        }
    }
}

/// 弹出菜单：`owner` 是要菜单的窗口（选了哪项发给它）
pub fn open(app: &AppHandle, owner: String, items: serde_json::Value) -> AppResult<()> {
    let at = platform::cursor_position().unwrap_or((0, 0));
    let seq = SEQ.fetch_add(1, Ordering::SeqCst) + 1;
    let pending = Pending {
        seq,
        owner,
        items,
        at,
    };
    *PENDING.lock() = Some(pending.clone());
    let ui = app.clone();
    app.run_on_main_thread(move || {
        if let Some(w) = ensure(&ui) {
            let emit_win = w.clone();
            // 菜单隐藏 8 秒后会被 Windows WebView2 `TrySuspend` 挂起；因菜单必须先由前端量好尺寸再 `show()`，
            // 发送菜单项前必须主动唤醒 WebView，否则 `SWP_SHOWWINDOW` 永远不会到来导致死锁。
            platform::wake_webview(&w, move || {
                if PENDING.lock().as_ref().is_some_and(|p| p.seq == seq) {
                    // 页面已经开着：直接把新的菜单项给它；刚建的窗口页面加载好后自己来取
                    let _ = emit_win.emit_to(WINDOW, "popmenu-items", pending);
                }
            });
        }
    })?;
    Ok(())
}

/// 菜单页面加载好了来取菜单项
pub fn items() -> Option<Pending> {
    PENDING.lock().clone()
}

/// 页面量好了自己多大（CSS 像素，含四周给阴影留的 `margin`）：在鼠标那里摆好、显示、拿焦点（点别处时失焦收起）。
/// 摆的是菜单本身（不含阴影那圈）：菜单的角对准鼠标，阴影那圈可以伸到屏幕可用区外面
pub fn place(
    app: &AppHandle,
    width: f64,
    height: f64,
    margin: f64,
    seq: Option<u64>,
) -> AppResult<()> {
    let Some((x, y)) = at_if_matches(&PENDING.lock(), seq) else {
        return Ok(());
    };
    let ui = app.clone();
    app.run_on_main_thread(move || {
        if at_if_matches(&PENDING.lock(), seq).is_none() {
            return;
        }
        let Some(w) = ui.get_webview_window(WINDOW) else { return };
        let monitor = wm::monitor_at(x, y);
        let scale = monitor.as_ref().map_or(1.0, |m| m.scale_factor);
        let (pw, ph) = ((width * scale).ceil() as i32, (height * scale).ceil() as i32);
        let m = (margin * scale).round() as i32;
        let area = monitor.map(|m| m.work_area);
        // 默认在鼠标右下；右边放不下往左翻，下面放不下往上翻
        let (mut left, mut top) = (x - m, y - m);
        if let Some(a) = area {
            if left + pw - m > a.right() {
                left = (x - pw + m).max(a.x - m);
            }
            if top + ph - m > a.bottom() {
                top = (y - ph + m).max(a.y - m);
            }
        }
        let _ = platform::set_bounds(&w, left, top, pw as u32, ph as u32);
        if !platform::is_window_visible(&w) {
            let _ = w.hide();
        }
        platform::set_popup_dismiss_flag(PopupDismissFlag::Popmenu, true);
        let _ = w.show();
        let _ = platform::take_focus(&w);
    })?;
    Ok(())
}

/// 选了一项：收起菜单，焦点还给要菜单的窗口（贴图里的表格：选完接着用键盘操作，选区也要画出来），
/// 再告诉它选了哪项。点别处收起的不走这里，不抢焦点
pub fn pick(app: &AppHandle, id: String, seq: Option<u64>) {
    let Some(owner) = take_if_matches(&mut PENDING.lock(), seq).map(|p| p.owner) else {
        return;
    };
    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        hide(&ui);
        if owner == TRAY_OWNER {
            crate::tray::run(&ui, &id);
            return;
        }
        if let Some(w) = ui.get_webview_window(&owner) {
            let _ = platform::take_focus(&w);
        }
        let _ = ui.emit_to(owner.as_str(), "popmenu-select", id);
    });
}

/// 不选了（点别处、Esc）：收起，并告诉要菜单的窗口菜单关了（剪贴板面板在菜单开着时不因失焦收起，
/// 菜单关了它要重新看一眼焦点在不在自己这儿）
pub fn close(app: &AppHandle) {
    close_if_seq(app, None);
}

/// 带会话序号的关闭：前端 `onFocusChanged(false)` / `Esc` 传入当时展示的 `seq`，
/// 避免旧菜单异步失焦事件在快速二次右键时误关刚弹出的新菜单。
pub fn close_if_seq(app: &AppHandle, seq: Option<u64>) {
    let Some(taken) = take_if_matches(&mut PENDING.lock(), seq) else {
        if seq.is_none() {
            let ui = app.clone();
            let _ = app.run_on_main_thread(move || hide(&ui));
        }
        return;
    };
    let owner = Some(taken.owner);
    // 菜单自己还拿着焦点（按 Esc 关的）：焦点还给要菜单的窗口；已经失焦了（点了别处）就不抢
    let still_focused = app
        .get_webview_window(WINDOW)
        .and_then(|w| w.is_focused().ok())
        .unwrap_or(false);
    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        // 若关闭期间又有更新的菜单打开，绝不把新菜单藏掉
        if PENDING.lock().is_none() {
            hide(&ui);
        }
        let Some(owner) = owner.filter(|o| o != TRAY_OWNER) else { return };
        if still_focused && PENDING.lock().is_none() {
            if let Some(w) = ui.get_webview_window(&owner) {
                let _ = platform::take_focus(&w);
            }
        }
        let _ = ui.emit_to(owner.as_str(), "popmenu-closed", ());
    });
}

pub fn is_open() -> bool {
    PENDING.lock().is_some()
}

pub fn hide(app: &AppHandle) {
    platform::set_popup_dismiss_flag(PopupDismissFlag::Popmenu, false);
    if let Some(w) = app.get_webview_window(WINDOW) {
        platform::hide_window(&w);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample(seq: u64, owner: &str, at: (i32, i32)) -> Pending {
        Pending {
            seq,
            owner: owner.to_string(),
            items: json!([]),
            at,
        }
    }

    #[test]
    fn seq_guards_ignore_stale_close_place_and_pick() {
        let mut slot = Some(sample(2, "pin-1", (100, 200)));

        // 旧会话 (seq=1) 的延迟关闭 / 定位 / 点选不得误伤新会话 (seq=2)
        assert!(take_if_matches(&mut slot, Some(1)).is_none());
        assert!(slot.is_some());
        assert_eq!(at_if_matches(&slot, Some(1)), None);

        // 匹配当前会话 (seq=2) 允许定位与关闭
        assert_eq!(at_if_matches(&slot, Some(2)), Some((100, 200)));
        assert_eq!(
            take_if_matches(&mut slot, Some(2)).map(|p| p.owner),
            Some("pin-1".to_string())
        );
        assert!(slot.is_none());

        // 无 seq 约束（如全局鼠标钩子 outside_click）直接关闭当前菜单
        slot = Some(sample(3, "pin-2", (50, 60)));
        assert_eq!(
            take_if_matches(&mut slot, None).map(|p| p.seq),
            Some(3)
        );
        assert!(slot.is_none());
    }
}
