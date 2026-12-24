//! 网页卡死自动恢复。
//!
//! 每个窗口的界面是一个独立的网页进程。网页自己陷进死循环时（#2：原位翻译排版死循环，CPU 跑满、
//! 内存涨到 4GB），主进程一切正常、日志也静悄悄，但网页画的按钮全都点不动，用户只能强退。
//! 主线程看门狗（`watchdog.rs`）管不到这种情况。
//!
//! 这里每隔几秒给**显示着、已经报到过**的窗口发一下"在吗"（往页面里执行一句脚本，页面回一个
//! `web_pong`）。页面卡在死循环里时这句脚本根本排不上，自然回不来；连着 `HUNG_AFTER` 没回，就当它
//! 卡死：记一笔日志，结束这个网页进程再重新加载（光重新加载不行：要先等旧页面卸载，卡住的页面轮不到）。macOS 上网页进程没了会走
//! `lib.rs` 的 `on_web_content_terminated` 重新加载，页面加载完再报到，之后接着照看。
//! 截图遮罩卡死时，正在进行的截图 / 长截图先收掉：页面重新加载后不认识旧会话，留着只会挡在屏幕上。

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use tauri::{AppHandle, Manager, WebviewWindow};

use crate::{capture, lifecycle, platform};

/// 多久问一次
const PING_EVERY: Duration = Duration::from_secs(3);
/// 常驻透明浮层（灵动岛、边缘便签牌组）的探测间隔：避免每 3 秒通过 `window.eval()` 唤醒低内存渲染器
const OVERLAY_PING_EVERY: Duration = Duration::from_secs(30);
/// 多久没回就算卡死。正常几毫秒就回；页面偶尔忙一两秒（解码 5K 大图、排一张大表）不能误伤
const HUNG_AFTER: Duration = Duration::from_secs(12);

static SEQ: AtomicU64 = AtomicU64::new(0);
/// 全局单调代次源：防止动态标签移除后重建从 0/1 重启导致 ABA 代次碰撞
static NEXT_GEN: AtomicU64 = AtomicU64::new(1);
/// 每个窗口实例代次：在隐藏、挂起、恢复、重载、销毁时推进，防止旧窗口的在途 ping 误杀新实例或刚恢复的窗口
static WINDOW_GEN: Mutex<Option<HashMap<String, u64>>> = Mutex::new(None);
/// 每个窗口：发出去还没回的那一下是什么时候发的 + 对应的实例代次
static PENDING: Mutex<Option<HashMap<String, (Instant, u64)>>> = Mutex::new(None);
/// 常驻透明浮层上一次发出探测的时间（用于 30 秒节流）
static LAST_PING: Mutex<Option<HashMap<String, Instant>>> = Mutex::new(None);

fn next_gen() -> u64 {
    NEXT_GEN.fetch_add(1, Ordering::Relaxed)
}

fn is_dynamic_label(label: &str) -> bool {
    label.starts_with(crate::pin::LABEL_PREFIX)
        || label.starts_with(crate::notes::EDITOR_PREFIX)
        || label.starts_with(capture::overlay::LABEL_PREFIX)
}

fn is_resident_overlay(label: &str) -> bool {
    matches!(label, crate::island::WINDOW | crate::notes::DECK_WINDOW)
}

fn current_gen(label: &str) -> u64 {
    WINDOW_GEN
        .lock()
        .as_ref()
        .and_then(|m| m.get(label).copied())
        .unwrap_or(0)
}

/// 窗口隐藏、挂起、恢复、重新加载时清空在途 ping 并推进代次。
pub fn clear(label: &str) {
    {
        let mut g = WINDOW_GEN.lock();
        g.get_or_insert_with(HashMap::new)
            .insert(label.to_string(), next_gen());
    }
    if let Some(map) = PENDING.lock().as_mut() {
        map.remove(label);
    }
    if let Some(map) = LAST_PING.lock().as_mut() {
        map.remove(label);
    }
}

/// 窗口销毁时清理状态：动态标签（`pin-*`、`notes-editor-*`、`capture-*`）直接从表里移除，
/// 防止长期运行后 `WINDOW_GEN` 无限增长；固定标签继续推进代次以防在途异步恢复误操作重建窗口。
pub fn remove(label: &str) {
    if is_dynamic_label(label) {
        if let Some(g) = WINDOW_GEN.lock().as_mut() {
            g.remove(label);
        }
        if let Some(map) = PENDING.lock().as_mut() {
            map.remove(label);
        }
        if let Some(map) = LAST_PING.lock().as_mut() {
            map.remove(label);
        }
    } else {
        clear(label);
    }
}

pub fn start(app: &AppHandle) {
    let app = app.clone();
    std::thread::Builder::new()
        .name("web-watch".into())
        .spawn(move || run(&app))
        .ok();
}

/// 页面回话了（`web_pong`）
pub fn pong(label: &str) {
    if let Some(map) = PENDING.lock().as_mut() {
        map.remove(label);
    }
}

fn run(app: &AppHandle) {
    let mut last_tick = Instant::now();
    loop {
        std::thread::sleep(PING_EVERY);
        // 隔了远不止一个间隔才醒（系统睡眠、整机卡顿）：之前发出去的都不算数，重新开始问
        if last_tick.elapsed() > PING_EVERY * 3 {
            PENDING.lock().take();
            LAST_PING.lock().take();
        }
        last_tick = Instant::now();
        tick(app);
    }
}

fn tick(app: &AppHandle) {
    // 先在锁外问好哪些窗口要照看：问"显示着没有"要到主线程上走一趟，主线程上的 `web_pong`
    // 又要拿这把锁，拿着锁去问会互相等死
    let asked = Instant::now();
    let windows: Vec<(String, WebviewWindow)> = app
        .webview_windows()
        .into_iter()
        .filter(|(_, w)| watched(w))
        .collect();
    // 问一圈就等了很久：主线程刚卡过一阵（"在吗"那句脚本也要经主线程才送得进页面），这期间页面回不了话，
    // 不能把它算到页面头上。和 `run` 里睡过头一样，之前发出去的都不算数，下一轮重新开始问
    if asked.elapsed() > PING_EVERY {
        PENDING.lock().take();
        return;
    }
    let mut hung = Vec::new();
    let mut ping = Vec::new();
    {
        let mut guard = PENDING.lock();
        let map = guard.get_or_insert_with(HashMap::new);
        let mut last_guard = LAST_PING.lock();
        let last_map = last_guard.get_or_insert_with(HashMap::new);
        // 不显示、没报到（还在加载、刚重新加载）的窗口不问：藏着的网页会被系统挂起，回不了是正常的
        map.retain(|label, _| windows.iter().any(|(l, _)| l == label));
        last_map.retain(|label, _| windows.iter().any(|(l, _)| l == label));
        let now = Instant::now();
        for (label, window) in &windows {
            let gen = current_gen(label);
            let resident = is_resident_overlay(label);
            match map.get(label).copied() {
                Some((_sent, sent_gen)) if sent_gen != gen => {
                    // 代次已变更（中间经历过隐藏/挂起/恢复/重载）：重新计时不误杀
                    map.insert(label.clone(), (now, gen));
                    if resident {
                        last_map.insert(label.clone(), now);
                    }
                    ping.push(window.clone());
                }
                Some((sent, sent_gen)) if sent_gen == gen && sent.elapsed() >= HUNG_AFTER => {
                    hung.push((window.clone(), sent.elapsed(), gen));
                    map.remove(label);
                    last_map.remove(label);
                }
                Some(_) => {}
                None => {
                    if resident
                        && last_map
                            .get(label)
                            .is_some_and(|at| now.saturating_duration_since(*at) < OVERLAY_PING_EVERY)
                    {
                        continue;
                    }
                    map.insert(label.clone(), (now, gen));
                    if resident {
                        last_map.insert(label.clone(), now);
                    }
                    ping.push(window.clone());
                }
            }
        }
    }
    for window in ping {
        let seq = SEQ.fetch_add(1, Ordering::Relaxed);
        if window
            .eval(format!("window.__datoPing&&window.__datoPing({seq})"))
            .is_err()
        {
            pong(window.label());
        }
    }
    for (window, waited, expected_gen) in hung {
        recover(app, &window, waited, expected_gen);
    }
}

fn watched(window: &WebviewWindow) -> bool {
    lifecycle::is_ready(window.label()) && platform::is_window_visible(window)
}

fn is_transient_floating(label: &str) -> bool {
    matches!(
        label,
        crate::translate::selection::WINDOW
            | crate::translate::selection::BUTTON_WINDOW
            | crate::translate::spotlight::WINDOW
            | crate::clipboard::panel::LABEL
            | crate::clipboard::peek::LABEL
            | crate::clipboard::ghost::LABEL
            | crate::clipboard::preview::LABEL
            | crate::popmenu::WINDOW
            | crate::screen_record::window::RESUME_WINDOW
            | crate::wm::TOAST
    )
}

pub(crate) fn is_gen_current(label: &str, expected_gen: Option<u64>) -> bool {
    expected_gen.is_none_or(|g| current_gen(label) == g)
}

/// 原子认领一次恢复代次（P1-A）：
/// - 若传入 `Some(exp)` 且当前代次已变化（外部隐藏/重建/重载），返回 `None` 直接放弃；
/// - 否则将 `WINDOW_GEN[label]` 推进 1 并清空 `PENDING`，返回本轮恢复专属的 `claimed_gen`；
/// - 后续恢复流程调用 `lifecycle::forget_ready_only`（不重复推代次），仅当外部生命周期事件再次调用 `clear()`
///   把代次推离 `claimed_gen` 时，才会中止在途的 `TerminateProcess` 或 `reload()`。
fn claim_recovery_gen(label: &str, expected_gen: Option<u64>) -> Option<u64> {
    let mut g = WINDOW_GEN.lock();
    let map = g.get_or_insert_with(HashMap::new);
    let current = map.get(label).copied().unwrap_or(0);
    if let Some(exp) = expected_gen {
        if current != exp {
            return None;
        }
    }
    let claimed = next_gen();
    map.insert(label.to_string(), claimed);
    drop(g);
    if let Some(map) = PENDING.lock().as_mut() {
        map.remove(label);
    }
    Some(claimed)
}

fn recover(app: &AppHandle, window: &WebviewWindow, waited: Duration, expected_gen: u64) {
    let label = window.label().to_string();
    if current_gen(&label) != expected_gen || !watched(window) {
        tracing::debug!(%label, expected_gen, "卡死恢复前窗口状态或代次已变化，跳过恢复");
        return;
    }
    tracing::error!(
        %label,
        waited_ms = waited.as_millis() as u64,
        "窗口的网页没有响应（可能陷进了死循环），结束它重新加载"
    );
    let restart_gen = if label.starts_with(capture::overlay::LABEL_PREFIX) {
        capture::cancel_current(app);
        // cancel_current 会停靠遮罩并推进一次代次；记录停靠后的代次以便若被重新唤醒则跳过重载
        current_gen(&label)
    } else if is_transient_floating(&label) {
        // 卡死的瞬态顶层浮窗先在主线程复核代次后再撤离屏幕，绝不误藏已重建/刚重新打开的实例（P1-4）
        let (tx, rx) = std::sync::mpsc::channel::<Option<u64>>();
        let ui = app.clone();
        let lbl = label.clone();
        let scheduled = app.run_on_main_thread(move || {
            if current_gen(&lbl) != expected_gen {
                let _ = tx.send(None);
                return;
            }
            if let Some(w) = ui.get_webview_window(&lbl) {
                if !platform::is_window_visible(&w) {
                    let _ = tx.send(None);
                    return;
                }
                platform::hide_window(&w);
                let _ = tx.send(Some(current_gen(&lbl)));
            } else {
                let _ = tx.send(None);
            }
        });
        if scheduled.is_err() {
            return;
        }
        match rx.recv_timeout(Duration::from_secs(1)) {
            Ok(Some(after_hide_gen)) => after_hide_gen,
            _ => return,
        }
    } else {
        expected_gen
    };
    restart_with_gen(window, Some(restart_gen));
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RestartOutcome {
    AbortedBeforeForget,
    #[cfg(target_os = "macos")]
    KilledMacOsAutoReload,
    AbortedBeforeReload,
    Reloaded { killed: bool },
}

/// 可注入依赖的核心恢复控制流（生产与单测共用，确保正常恢复、外部代次变化、COM 超时三路径确定性覆盖，P1-A）。
fn execute_restart_flow<FForget, FKill, FWait, FReload>(
    label: &str,
    expected_gen: Option<u64>,
    forget_ready: FForget,
    kill_content: FKill,
    wait_after_kill: FWait,
    reload_page: FReload,
) -> RestartOutcome
where
    FForget: FnOnce(&str),
    FKill: FnOnce(Option<u64>) -> bool,
    FWait: FnOnce(),
    FReload: FnOnce(),
{
    let Some(active_gen) = claim_recovery_gen(label, expected_gen) else {
        tracing::debug!(%label, ?expected_gen, "重启前窗口代次已变化，取消重启");
        return RestartOutcome::AbortedBeforeForget;
    };
    // 页面重新加载完会再报到；此处仅清 READY/HIDDEN_SINCE，不再次推进代次，避免恢复流程误杀自身（P1-A）
    forget_ready(label);
    let killed = kill_content(Some(active_gen));
    if killed {
        // macOS：网页进程没了会走 `on_web_content_terminated` 重新加载
        #[cfg(target_os = "macos")]
        return RestartOutcome::KilledMacOsAutoReload;
        // Windows：页面停在崩溃状态，等 WebView2 认到进程没了再重新加载
        #[cfg(not(target_os = "macos"))]
        wait_after_kill();
    }
    if !is_gen_current(label, Some(active_gen)) {
        tracing::debug!(%label, active_gen, "重载前窗口代次已变化，跳过 reload");
        return RestartOutcome::AbortedBeforeReload;
    }
    reload_page();
    RestartOutcome::Reloaded { killed }
}

/// 结束窗口的网页进程再重新加载，结束不了就直接重新加载。页面加载完会再报到。
/// 卡死的网页、一直没加载起来的网页（预建的遮罩页面没报到）都走这里。**别在 UI 线程调**：
/// 结束网页进程要到 UI 线程上走一趟、等它回话。
pub fn restart(window: &WebviewWindow) {
    restart_with_gen(window, None);
}

fn restart_with_gen(window: &WebviewWindow, expected_gen: Option<u64>) {
    let label = window.label().to_string();
    let _ = execute_restart_flow(
        &label,
        expected_gen,
        lifecycle::forget_ready_only,
        |active_gen| platform::kill_web_content(window, active_gen),
        || std::thread::sleep(Duration::from_millis(300)),
        || {
            if let Err(err) = window.reload() {
                tracing::error!(%label, "重新加载页面失败：{err}");
            }
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn p1_a_restart_flow_normal_external_change_and_com_timeout() {
        // 场景 1：正常自动恢复 —— lifecycle::forget_ready_only 清除 READY 但不自毁恢复代次，Windows 路径确定性执行 reload()
        let lbl_normal = "test-web-watch-normal-recovery";
        lifecycle::mark_ready(lbl_normal);
        assert!(lifecycle::is_ready(lbl_normal));
        let gen0 = current_gen(lbl_normal);
        let mut kill_saw_valid_gen = false;
        let mut waited = false;
        let mut reloaded = false;

        let out = execute_restart_flow(
            lbl_normal,
            Some(gen0),
            lifecycle::forget_ready_only,
            |active_gen| {
                kill_saw_valid_gen = is_gen_current(lbl_normal, active_gen);
                assert!(!lifecycle::is_ready(lbl_normal));
                true
            },
            || {
                waited = true;
            },
            || {
                reloaded = true;
            },
        );
        assert!(kill_saw_valid_gen, "kill_content must observe matching active_gen");
        #[cfg(target_os = "macos")]
        {
            assert!(!waited);
            assert!(!reloaded);
            assert_eq!(out, RestartOutcome::KilledMacOsAutoReload);
        }
        #[cfg(not(target_os = "macos"))]
        {
            assert!(waited, "Windows normal recovery must wait after kill before reload");
            assert!(reloaded, "normal recovery must NOT self-invalidate its own gen and skip reload");
            assert_eq!(out, RestartOutcome::Reloaded { killed: true });
        }
        assert!(!lifecycle::is_ready(lbl_normal));

        // 场景 2a：恢复启动前外部代次已变化 —— 在 forget 之前即中止，不清除 READY、不 kill、不 reload
        let lbl_stale = "test-web-watch-external-before";
        lifecycle::mark_ready(lbl_stale);
        let old_gen = current_gen(lbl_stale);
        clear(lbl_stale); // 外部隐藏/重载推进代次
        let mut kill_called = false;
        let mut reload_called = false;
        let out_stale = execute_restart_flow(
            lbl_stale,
            Some(old_gen),
            lifecycle::forget_ready_only,
            |_| {
                kill_called = true;
                true
            },
            || {},
            || {
                reload_called = true;
            },
        );
        assert_eq!(out_stale, RestartOutcome::AbortedBeforeForget);
        assert!(lifecycle::is_ready(lbl_stale), "stale recovery must leave READY untouched");
        assert!(!kill_called);
        assert!(!reload_called);

        // 场景 2b：kill 期间发生外部代次变化 —— 中止 reload，不重载已被重建/重新打开的窗口
        let lbl_mid = "test-web-watch-external-mid";
        lifecycle::mark_ready(lbl_mid);
        let mid_gen = current_gen(lbl_mid);
        let mut mid_reloaded = false;
        let out_mid = execute_restart_flow(
            lbl_mid,
            Some(mid_gen),
            lifecycle::forget_ready_only,
            |active_gen| {
                assert!(is_gen_current(lbl_mid, active_gen));
                // 模拟 kill 异步期间窗口被外部隐藏/重建触发 clear()
                clear(lbl_mid);
                assert!(!is_gen_current(lbl_mid, active_gen));
                false
            },
            || {},
            || {
                mid_reloaded = true;
            },
        );
        assert_eq!(out_mid, RestartOutcome::AbortedBeforeReload);
        assert!(!mid_reloaded, "external clear mid-recovery must prevent reload");

        // 场景 3：COM 查询超时（kill 返回 false）但代次仍有效 —— 走备用 reload() 恢复页面
        let lbl_timeout = "test-web-watch-com-timeout";
        lifecycle::mark_ready(lbl_timeout);
        let timeout_gen = current_gen(lbl_timeout);
        let mut timeout_waited = false;
        let mut timeout_reloaded = false;
        let out_timeout = execute_restart_flow(
            lbl_timeout,
            Some(timeout_gen),
            lifecycle::forget_ready_only,
            |active_gen| {
                assert!(is_gen_current(lbl_timeout, active_gen));
                false // 模拟 2s COM 超时退回
            },
            || {
                timeout_waited = true;
            },
            || {
                timeout_reloaded = true;
            },
        );
        assert!(!timeout_waited, "no post-kill sleep when kill returned false");
        assert!(timeout_reloaded, "COM timeout fallback must still invoke reload()");
        assert_eq!(out_timeout, RestartOutcome::Reloaded { killed: false });
    }

    #[test]
    fn remove_prunes_dynamic_labels_and_keeps_fixed_label_monotonic() {
        for dynamic in ["pin-9991", "notes-editor-abc99", "capture-99"] {
            clear(dynamic);
            let g_before = current_gen(dynamic);
            assert!(g_before > 0);
            remove(dynamic);
            assert!(
                WINDOW_GEN
                    .lock()
                    .as_ref()
                    .is_none_or(|m| !m.contains_key(dynamic)),
                "dynamic label {dynamic} should be removed from WINDOW_GEN"
            );
            clear(dynamic);
            assert!(
                current_gen(dynamic) > g_before,
                "recreated dynamic label {dynamic} must receive a strictly higher gen (no ABA)"
            );
            remove(dynamic);
        }

        let fixed = "test-web-watch-fixed-label";
        clear(fixed);
        let g1 = current_gen(fixed);
        remove(fixed);
        assert!(current_gen(fixed) > g1, "fixed label gen should remain monotonic");
    }
}
