//! 输入统计与鼠标物理里程后台聚合服务。
//!
//! 性能与隐私设计：
//! - Raw Input 采集线程 40ms 本地合并鼠标位移 + 暂停态零系统调用短路；
//! - 聚合层持有单槽位热缓存（`hot_delta`），99.9% 的热路径事件零 String 分配、零 HashMap 查表；
//! - 绝不记录击键先后顺序或明文；支持休眠唤醒/锁屏自动清理残留按住态，杜绝假快捷键卡死；
//! - 每 12 秒无空闲锁事务刷盘，无新数据时完全零 SQLite 访问与零 IPC 广播。

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use chrono::{Local, Timelike};
use parking_lot::{Condvar, Mutex};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::error::AppResult;
use crate::events;
use crate::platform::{
    self, InputHardwareSnapshot, InputTelemetryGuard, MouseButton, RawTelemetryEvent,
};
use crate::state::state;
use crate::storage::input_stats::{self as repo, HourlyAppDelta, InputFlushBatch, InputReport, InputReportQuery};

/// 推送给前端的实时轻摘要（侧边栏角标 + 报告页活字刷新）。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InputStatsTick {
    pub today_keystrokes: i64,
    pub today_mouse_meters: f64,
    pub enabled: bool,
    /// 最近一个 2s 心跳窗口内触碰过的无序去重键位集合（按字母序洗牌，仅用于热力键盘呼吸脉动）
    pub recent_keys: Vec<String>,
}

/// 隐私排除弹窗里展示的应用条目（呼应参考图 4 的 App Exclusion Tile Grid）。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KnownInputApp {
    pub app_id: String,
    pub app_name: String,
    pub app_icon: Option<String>,
    pub keystrokes: i64,
    pub excluded: bool,
}

struct TimeCache {
    epoch_sec: i64,
    day: String,
    hour: i32,
}

/// 热路径零分配当前活跃槽位：当前 `(day, hour, app_id)` 不变时所有计数直接累加于此。
#[derive(Default)]
struct HotSlot {
    day: String,
    hour: i32,
    app_id: String,
    dirty: bool,
    delta: HourlyAppDelta,
}

struct Aggregator {
    hot: HotSlot,
    batch: InputFlushBatch,
    held_keys: HashMap<&'static str, Instant>,
    current_app_id: String,
    current_app_name: String,
    current_excluded: bool,
    /// `app_id -> exe_path`（延迟由刷盘线程异步提图标，绝不阻塞 Raw Input 线程）
    pending_icons: HashMap<String, PathBuf>,
    /// 已解析过的 `app_id -> Option<rel_icon>` 缓存
    icon_cache: HashMap<String, Option<String>>,
    /// 活跃时间 10 秒槽位去重
    last_active_slot: i64,
    /// 今日已落盘基数（跨午夜自动重置）
    today_db_day: String,
    today_db_keys: i64,
    today_db_counts: f64,
    /// 今日尚未落盘的实时增量
    unflushed_day: String,
    unflushed_keys: i64,
    unflushed_counts: f64,
    recent_keys: HashSet<&'static str>,
    dirty_tick: bool,
    flusher_parked: bool,
    time_cache: TimeCache,
}

impl Default for Aggregator {
    fn default() -> Self {
        let now = Local::now();
        let day = now.format("%Y-%m-%d").to_string();
        let hour = now.hour() as i32;
        let epoch_sec = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        Self {
            hot: HotSlot {
                day: day.clone(),
                hour,
                app_id: "unknown".into(),
                dirty: false,
                delta: HourlyAppDelta {
                    app_name: "Desktop".into(),
                    ..Default::default()
                },
            },
            batch: InputFlushBatch::default(),
            held_keys: HashMap::with_capacity(16),
            current_app_id: "unknown".into(),
            current_app_name: "Desktop".into(),
            current_excluded: false,
            pending_icons: HashMap::new(),
            icon_cache: HashMap::new(),
            last_active_slot: -1,
            today_db_day: day.clone(),
            today_db_keys: 0,
            today_db_counts: 0.0,
            unflushed_day: day.clone(),
            unflushed_keys: 0,
            unflushed_counts: 0.0,
            recent_keys: HashSet::with_capacity(16),
            dirty_tick: false,
            flusher_parked: false,
            time_cache: TimeCache {
                epoch_sec,
                day,
                hour,
            },
        }
    }
}

impl Aggregator {
    /// 刷新秒级缓存（每秒最多格式化一次本地日期，同秒内零分配）。
    fn refresh_clock(&mut self) -> i64 {
        let epoch_sec = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(self.time_cache.epoch_sec);
        if epoch_sec != self.time_cache.epoch_sec {
            let now = Local::now();
            self.time_cache.epoch_sec = epoch_sec;
            let next_day = now.format("%Y-%m-%d").to_string();
            let next_hour = now.hour() as i32;
            if next_day != self.time_cache.day {
                self.today_db_day = next_day.clone();
                self.today_db_keys = 0;
                self.today_db_counts = 0.0;
                self.unflushed_day = next_day.clone();
                self.unflushed_keys = 0;
                self.unflushed_counts = 0.0;
            }
            self.time_cache.day = next_day;
            self.time_cache.hour = next_hour;
        }
        epoch_sec
    }

    /// 把热槽位合并进 `batch.hourly`（仅在切换软件、跨整点或落盘时触发）。
    fn commit_hot_slot(&mut self) {
        if !self.hot.dirty {
            return;
        }
        let d = std::mem::take(&mut self.hot.delta);
        self.hot.dirty = false;
        let key = (
            self.hot.day.clone(),
            self.hot.hour,
            self.hot.app_id.clone(),
        );
        let entry = self.batch.hourly.entry(key).or_default();
        if !d.app_name.is_empty() {
            entry.app_name = d.app_name;
        }
        if entry.app_icon.is_none() && d.app_icon.is_some() {
            entry.app_icon = d.app_icon;
        }
        entry.keystrokes += d.keystrokes;
        entry.mouse_counts += d.mouse_counts;
        entry.left_clicks += d.left_clicks;
        entry.right_clicks += d.right_clicks;
        entry.middle_clicks += d.middle_clicks;
        entry.scroll_ticks += d.scroll_ticks;
        entry.active_secs += d.active_secs;
    }

    /// 获取当前 `(day, hour, app_id)` 对应的热槽位可变引用（稳定态零分配、零哈希查表）。
    fn ensure_hot_slot(&mut self) -> &mut HourlyAppDelta {
        if self.hot.hour != self.time_cache.hour
            || self.hot.app_id != self.current_app_id
            || self.hot.day != self.time_cache.day
        {
            self.commit_hot_slot();
            self.hot.day.clone_from(&self.time_cache.day);
            self.hot.hour = self.time_cache.hour;
            self.hot.app_id.clone_from(&self.current_app_id);
            self.hot.delta.app_name.clone_from(&self.current_app_name);
            self.hot.delta.app_icon = self.icon_cache.get(&self.current_app_id).cloned().flatten();
        }
        self.hot.dirty = true;
        &mut self.hot.delta
    }

    fn bump_active(&mut self, epoch_sec: i64) {
        let slot = epoch_sec / 10;
        if slot != self.last_active_slot {
            self.last_active_slot = slot;
            self.ensure_hot_slot().active_secs += 10;
        }
    }

    fn has_pending_data(&self) -> bool {
        self.hot.dirty || !self.batch.is_empty()
    }
}

struct Service {
    enabled: Arc<AtomicBool>,
    stopped: AtomicBool,
    ignore_auto_repeat: AtomicBool,
    mouse_dpi: AtomicU32,
    excluded_apps: Mutex<HashSet<String>>,
    agg: Mutex<Aggregator>,
    wake_cv: Condvar,
    /// 串行化 Raw Input 采集守卫的启停切换（绝不被 `handle_event` 获取），防止并发重配导致双采集线程共存或误伤进程级 `RIDEV_REMOVE`
    guard_op: Mutex<()>,
    _guard: Mutex<Option<InputTelemetryGuard>>,
}

static SERVICE: OnceLock<Arc<Service>> = OnceLock::new();

fn service() -> Option<&'static Arc<Service>> {
    SERVICE.get()
}

fn sync_telemetry_guard(svc: &Arc<Service>, log_if_unsupported: bool) {
    let _op = svc.guard_op.lock();
    let want = svc.enabled.load(Ordering::Acquire) && !svc.stopped.load(Ordering::Acquire);
    if !want {
        // 在不持 agg 锁的情况下 drop 守卫，避免与采集线程回调争夺 agg 锁
        let old_guard = svc._guard.lock().take();
        drop(old_guard);
        return;
    }
    if svc._guard.lock().is_some() {
        return;
    }
    let svc_cb = Arc::clone(svc);
    let new_guard = platform::start_input_telemetry(
        Arc::clone(&svc.enabled),
        Arc::new(move |ev| {
            handle_event(&svc_cb, ev);
        }),
    );
    if new_guard.is_none() && log_if_unsupported {
        tracing::info!("当前平台未启用原生 Raw Input 键鼠采集（仅保留历史报告浏览）");
    }
    if svc.enabled.load(Ordering::Acquire) && !svc.stopped.load(Ordering::Acquire) {
        *svc._guard.lock() = new_guard;
    } else {
        drop(new_guard);
    }
}

/// 启动后台输入统计服务（在 `lib.rs::on_ready` 中调用一次）。
pub fn start(app: &AppHandle) {
    if SERVICE.get().is_some() {
        return;
    }
    let cfg = state(app).settings().input_stats;
    let excluded: HashSet<String> = cfg.excluded_apps.iter().cloned().collect();

    let mut initial_agg = Aggregator::default();
    if let Ok((db_keys, db_counts)) = load_today_raw(app) {
        initial_agg.today_db_keys = db_keys;
        initial_agg.today_db_counts = db_counts;
    }

    let enabled_flag = Arc::new(AtomicBool::new(cfg.enabled));
    let svc = Arc::new(Service {
        enabled: enabled_flag,
        stopped: AtomicBool::new(false),
        ignore_auto_repeat: AtomicBool::new(cfg.ignore_auto_repeat),
        mouse_dpi: AtomicU32::new(cfg.mouse_dpi.clamp(200, 12_000)),
        excluded_apps: Mutex::new(excluded),
        agg: Mutex::new(initial_agg),
        wake_cv: Condvar::new(),
        guard_op: Mutex::new(()),
        _guard: Mutex::new(None),
    });

    if SERVICE.set(svc.clone()).is_err() {
        return;
    }

    sync_telemetry_guard(&svc, true);

    // 后台事件驱动刷盘（12s 批量写盘 + 2s 活跃心跳）；禁用或无脏数据时在 Condvar 上零唤醒挂起
    let app_bg = app.clone();
    let svc_bg = svc;
    let _ = std::thread::Builder::new()
        .name("input-stats-flusher".into())
        .spawn(move || {
            const TICK_INTERVAL: Duration = Duration::from_secs(2);
            const FLUSH_INTERVAL: Duration = Duration::from_secs(12);
            let mut last_flush_at = Instant::now();
            loop {
                let (should_exit, woke_from_park) = {
                    let mut agg = svc_bg.agg.lock();
                    let mut parked_once = false;
                    loop {
                        if svc_bg.stopped.load(Ordering::Acquire) {
                            break (true, parked_once);
                        }
                        let has_work = agg.has_pending_data()
                            || agg.dirty_tick
                            || !agg.recent_keys.is_empty();
                        if has_work {
                            agg.flusher_parked = false;
                            break (false, parked_once);
                        }
                        parked_once = true;
                        agg.flusher_parked = true;
                        svc_bg.wake_cv.wait(&mut agg);
                    }
                };
                if should_exit {
                    break;
                }
                if woke_from_park {
                    last_flush_at = Instant::now();
                }

                // 若功能已被禁用且仍有未落盘残留，直接刷盘后挂起，不空等 2 秒
                let disabled_now = !svc_bg.enabled.load(Ordering::Acquire);
                if !disabled_now {
                    let stopped_early = {
                        let mut agg = svc_bg.agg.lock();
                        if !svc_bg.stopped.load(Ordering::Acquire)
                            && svc_bg.enabled.load(Ordering::Acquire)
                        {
                            let _ = svc_bg.wake_cv.wait_for(&mut agg, TICK_INTERVAL);
                        }
                        svc_bg.stopped.load(Ordering::Acquire)
                    };
                    if stopped_early {
                        break;
                    }
                    emit_tick_if_dirty(&app_bg, &svc_bg, false);
                } else {
                    let mut agg = svc_bg.agg.lock();
                    agg.dirty_tick = false;
                    agg.recent_keys.clear();
                }

                let should_flush = !svc_bg.enabled.load(Ordering::Acquire)
                    || last_flush_at.elapsed() >= FLUSH_INTERVAL;
                if should_flush {
                    if let Err(err) = flush_now(&app_bg) {
                        tracing::debug!("输入统计落盘失败：{err}");
                    }
                    last_flush_at = Instant::now();
                }
            }
        });
}

/// 系统从睡眠/休眠唤醒时清理任何遗留按住态（防止睡眠前未收到的 KeyUp 导致假组合键）。
pub fn on_system_resume() {
    if let Some(svc) = service() {
        svc.agg.lock().held_keys.clear();
    }
}

/// 设置变更后即时同步开关、DPI、连发过滤、保留策略与隐私排除名单。
/// 关闭时真正销毁 Raw Input 守卫（`RIDEV_REMOVE`）停止 1000–8000Hz `WM_INPUT` 唤醒；重开时重新注册。
pub fn reconfigure(app: &AppHandle) {
    let Some(svc) = service() else { return };
    let cfg = state(app).settings().input_stats;
    svc.enabled.store(cfg.enabled, Ordering::Release);
    svc.ignore_auto_repeat
        .store(cfg.ignore_auto_repeat, Ordering::Release);
    svc.mouse_dpi
        .store(cfg.mouse_dpi.clamp(200, 12_000), Ordering::Release);
    {
        let mut ex = svc.excluded_apps.lock();
        ex.clear();
        ex.extend(cfg.excluded_apps.iter().cloned());
        let mut agg = svc.agg.lock();
        agg.current_excluded = is_excluded(&ex, &agg.current_app_id, &agg.current_app_name);
        if !cfg.enabled {
            agg.held_keys.clear();
        }
        svc.wake_cv.notify_all();
    }
    sync_telemetry_guard(svc, false);
    if cfg.retention_days > 0 {
        let app_bg = app.clone();
        std::thread::spawn(move || {
            let _ = prune_old_data(&app_bg);
        });
    }
    emit_tick_if_dirty(app, svc, true);
}

/// 按设置中的 `retention_days` 清理过期历史统计（在启动维护与修改设置时调用）。
pub fn prune_old_data(app: &AppHandle) -> AppResult<usize> {
    let days = state(app).settings().input_stats.retention_days;
    if days == 0 {
        return Ok(0);
    }
    let removed = state(app).db.with(|c| repo::prune_older_than(c, days))?;
    if removed > 0 {
        tracing::info!(removed, retention_days = days, "已按保留周期自动清理过期输入统计");
    }
    Ok(removed)
}

/// 立即把内存增量写入 SQLite（无待写数据时零锁快速返回）。
pub fn flush_now(app: &AppHandle) -> AppResult<()> {
    let Some(svc) = service() else {
        return Ok(());
    };

    // 1. 取出待解析的 exe 路径（无待写数据且无待解析图标时零 I/O 直接返回）
    let pending_icons: Vec<(String, PathBuf)> = {
        let mut agg = svc.agg.lock();
        if !agg.has_pending_data() && agg.pending_icons.is_empty() {
            return Ok(());
        }
        agg.pending_icons.drain().collect()
    };
    let mut resolved_icons: Vec<(String, Option<String>)> = Vec::with_capacity(pending_icons.len());
    for (aid, exe) in pending_icons {
        let rel = crate::clipboard::app_icon(app, &exe);
        resolved_icons.push((aid, rel));
    }

    // 2. 合并热槽位、换出增量批次并补全图标路径
    let batch = {
        let mut agg = svc.agg.lock();
        for (aid, rel) in resolved_icons {
            agg.icon_cache.insert(aid, rel);
        }
        agg.commit_hot_slot();
        if agg.batch.is_empty() {
            return Ok(());
        }
        let mut batch = std::mem::take(&mut agg.batch);
        for ((_, _, aid), delta) in batch.hourly.iter_mut() {
            if delta.app_icon.is_none() {
                if let Some(Some(icon)) = agg.icon_cache.get(aid) {
                    delta.app_icon = Some(icon.clone());
                }
            }
        }
        batch
    };

    // 3. 单事务写 SQLite
    let st = state(app);
    st.db.with(|c| repo::flush_batch(c, &batch))?;

    // 4. 刷新今日基数，重置未落盘计数
    if let Ok((db_keys, db_counts)) = load_today_raw(app) {
        let mut agg = svc.agg.lock();
        let today = Local::now().format("%Y-%m-%d").to_string();
        agg.today_db_day = today.clone();
        agg.today_db_keys = db_keys;
        agg.today_db_counts = db_counts;
        agg.unflushed_day = today;
        agg.unflushed_keys = 0;
        agg.unflushed_counts = 0.0;
    }
    Ok(())
}

/// 停止采集并强制刷盘（在 `lib.rs::shutdown` 中调用）。
pub fn shutdown(app: &AppHandle) {
    if let Some(svc) = service() {
        svc.enabled.store(false, Ordering::Release);
        svc.stopped.store(true, Ordering::Release);
        sync_telemetry_guard(svc, false);
        {
            let _agg = svc.agg.lock();
            svc.wake_cv.notify_all();
        }
    }
    if let Err(err) = flush_now(app) {
        tracing::warn!("退出前刷盘输入统计失败：{err}");
    }
}

/// 查询完整可视化报告（仅在存在未落盘数据时才触发一次刷盘）。
pub fn query_report(app: &AppHandle, mut query: InputReportQuery) -> AppResult<InputReport> {
    let _ = flush_now(app);
    let st = state(app);
    if query.mouse_dpi.is_none() {
        query.mouse_dpi = Some(st.settings().input_stats.mouse_dpi);
    }
    st.db.with(|c| repo::query_report(c, &query))
}

/// 枚举本机物理键盘与鼠标及实时测得的回报率（供 3D 硬件可视化与自动适配使用）。
pub fn detect_hardware() -> InputHardwareSnapshot {
    platform::detect_input_hardware()
}

/// 查询今日实时摘要（供侧栏与顶部初始化调用）。
pub fn today_tick(app: &AppHandle) -> InputStatsTick {
    let cfg = state(app).settings().input_stats;
    if let Some(svc) = service() {
        let mut agg = svc.agg.lock();
        agg.refresh_clock();
        let keys = agg.today_db_keys + agg.unflushed_keys;
        let counts = agg.today_db_counts + agg.unflushed_counts;
        let dpi = f64::from(svc.mouse_dpi.load(Ordering::Relaxed).clamp(200, 12_000));
        return InputStatsTick {
            today_keystrokes: keys,
            today_mouse_meters: (counts / dpi) * 0.0254,
            enabled: svc.enabled.load(Ordering::Relaxed),
            recent_keys: Vec::new(),
        };
    }
    let (keys, meters) = state(app)
        .db
        .with(|c| repo::query_today_summary(c, cfg.mouse_dpi))
        .unwrap_or((0, 0.0));
    InputStatsTick {
        today_keystrokes: keys,
        today_mouse_meters: meters,
        enabled: cfg.enabled,
        recent_keys: Vec::new(),
    }
}

/// 清空全部输入统计历史。
pub fn clear_all(app: &AppHandle) -> AppResult<()> {
    if let Some(svc) = service() {
        let mut agg = svc.agg.lock();
        agg.hot.dirty = false;
        agg.hot.delta = HourlyAppDelta::default();
        agg.batch = InputFlushBatch::default();
        agg.today_db_keys = 0;
        agg.today_db_counts = 0.0;
        agg.unflushed_keys = 0;
        agg.unflushed_counts = 0.0;
        agg.recent_keys.clear();
        agg.dirty_tick = true;
    }
    state(app).db.with(repo::clear_all)?;
    if let Some(svc) = service() {
        emit_tick_if_dirty(app, svc, true);
    }
    Ok(())
}

/// 列出曾记录过的所有软件及当前排除名单，供「隐私屏蔽软件矩阵」勾选切换。
pub fn known_apps(app: &AppHandle) -> AppResult<Vec<KnownInputApp>> {
    let _ = flush_now(app);
    let st = state(app);
    let excluded_list = st.settings().input_stats.excluded_apps;
    let excluded_set: HashSet<String> = excluded_list.iter().cloned().collect();

    let mut rows: Vec<KnownInputApp> = st.db.with(|c| {
        let mut stmt = c.prepare(
            "SELECT app_id, MAX(app_name), MAX(app_icon), SUM(keystrokes)
             FROM input_hourly_stats
             GROUP BY app_id
             ORDER BY SUM(keystrokes) DESC
             LIMIT 48",
        )?;
        let iter = stmt.query_map([], |r| {
            let app_id: String = r.get(0)?;
            let app_name: String = r.get::<_, Option<String>>(1)?.unwrap_or_default();
            let app_icon: Option<String> = r.get(2)?;
            let keystrokes: i64 = r.get(3)?;
            Ok((app_id, app_name, app_icon, keystrokes))
        })?;
        let mut out = Vec::new();
        for item in iter {
            let (app_id, app_name, app_icon, keystrokes) = item?;
            let display = if app_name.is_empty() {
                app_id.clone()
            } else {
                app_name
            };
            let excluded = is_excluded(&excluded_set, &app_id, &display);
            out.push(KnownInputApp {
                app_id,
                app_name: display,
                app_icon,
                keystrokes,
                excluded,
            });
        }
        Ok(out)
    })?;

    for ex_id in excluded_list {
        if !rows.iter().any(|r| r.app_id.eq_ignore_ascii_case(&ex_id)) {
            let pretty = ex_id
                .strip_suffix(".exe")
                .unwrap_or(&ex_id)
                .to_string();
            rows.push(KnownInputApp {
                app_id: ex_id,
                app_name: pretty,
                app_icon: None,
                keystrokes: 0,
                excluded: true,
            });
        }
    }
    Ok(rows)
}

fn load_today_raw(app: &AppHandle) -> AppResult<(i64, f64)> {
    let today = Local::now().format("%Y-%m-%d").to_string();
    state(app).db.with(|c| {
        let pair: (i64, f64) = c.query_row(
            "SELECT COALESCE(SUM(keystrokes), 0), COALESCE(SUM(mouse_counts), 0.0)
             FROM input_hourly_stats WHERE day = ?1",
            rusqlite::params![today],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        Ok(pair)
    })
}

fn emit_tick_if_dirty(app: &AppHandle, svc: &Service, force: bool) {
    // 仅定向推送给可见的主窗口：主窗口收进托盘时零 IPC 序列化，也绝不唤醒边缘便签/剪贴板等副 WebView
    let main_visible = app
        .get_webview_window("main")
        .and_then(|w| w.is_visible().ok())
        .unwrap_or(false);
    if !force && !main_visible {
        let mut agg = svc.agg.lock();
        agg.dirty_tick = false;
        if !agg.recent_keys.is_empty() {
            agg.recent_keys.clear();
        }
        return;
    }

    let payload = {
        let mut agg = svc.agg.lock();
        if !force && !agg.dirty_tick {
            return;
        }
        agg.dirty_tick = false;
        agg.refresh_clock();
        let keys = agg.today_db_keys + agg.unflushed_keys;
        let counts = agg.today_db_counts + agg.unflushed_counts;
        let dpi = f64::from(svc.mouse_dpi.load(Ordering::Relaxed).clamp(200, 12_000));
        let mut recent: Vec<String> = agg.recent_keys.drain().map(str::to_string).collect();
        recent.sort_unstable();
        InputStatsTick {
            today_keystrokes: keys,
            today_mouse_meters: (counts / dpi) * 0.0254,
            enabled: svc.enabled.load(Ordering::Relaxed),
            recent_keys: recent,
        }
    };
    let _ = app.emit_to("main", events::INPUT_STATS_TICK, payload);
}

fn is_excluded(set: &HashSet<String>, app_id: &str, app_name: &str) -> bool {
    if set.is_empty() {
        return false;
    }
    let id_l = app_id.to_lowercase();
    if set.contains(&id_l) {
        return true;
    }
    let stem = id_l.strip_suffix(".exe").unwrap_or(&id_l);
    if set.contains(stem) {
        return true;
    }
    let name_l = app_name.to_lowercase();
    set.contains(&name_l)
}

fn handle_event(svc: &Service, ev: RawTelemetryEvent) {
    if let RawTelemetryEvent::ForegroundApp {
        app_id,
        app_name,
        exe_path,
    } = ev
    {
        let excluded = {
            let ex = svc.excluded_apps.lock();
            is_excluded(&ex, &app_id, &app_name)
        };
        let mut agg = svc.agg.lock();
        agg.commit_hot_slot();
        agg.held_keys.clear();
        if let Some(exe) = exe_path {
            if !agg.icon_cache.contains_key(&app_id) {
                agg.pending_icons.entry(app_id.clone()).or_insert(exe);
            }
        }
        agg.current_app_id = app_id;
        agg.current_app_name = app_name;
        agg.current_excluded = excluded;
        return;
    }

    if !svc.enabled.load(Ordering::Relaxed) {
        return;
    }

    let mut agg = svc.agg.lock();
    if agg.current_excluded {
        return;
    }

    let epoch_sec = agg.refresh_clock();

    match ev {
        RawTelemetryEvent::KeyDown {
            key_code,
            is_modifier,
        } => {
            let now = Instant::now();
            // 清理超过 4 秒未收到 KeyUp 的过期修饰键（防 Win+L 锁屏 / UAC 安全桌面吞掉抬起事件导致假组合键）
            agg.held_keys
                .retain(|k, t| *k == key_code || now.duration_since(*t) < Duration::from_secs(4));

            if let Some(&prev) = agg.held_keys.get(key_code) {
                if svc.ignore_auto_repeat.load(Ordering::Relaxed)
                    && now.duration_since(prev) < Duration::from_secs(15)
                {
                    return;
                }
            }
            agg.held_keys.insert(key_code, now);

            agg.ensure_hot_slot().keystrokes += 1;
            let day = agg.time_cache.day.clone();
            let hour = agg.time_cache.hour;
            let app_id = agg.current_app_id.clone();
            *agg.batch
                .keys
                .entry((day.clone(), hour, app_id.clone(), key_code.to_string()))
                .or_default() += 1;
            agg.bump_active(epoch_sec);
            agg.unflushed_keys += 1;
            agg.recent_keys.insert(key_code);
            agg.dirty_tick = true;

            if !is_modifier {
                if let Some(combo) = build_combo(&agg.held_keys, key_code) {
                    let is_lock_shortcut = combo == "Win+L";
                    *agg.batch.combos.entry((day, app_id, combo)).or_default() += 1;
                    // Win+L 会立即进入安全桌面导致 KeyUp 丢失，主动清空按住态
                    if is_lock_shortcut {
                        agg.held_keys.clear();
                    }
                }
            }
        }
        RawTelemetryEvent::KeyUp { key_code } => {
            if let Some(down_at) = agg.held_keys.remove(key_code) {
                let ms = down_at.elapsed().as_millis() as i32;
                if (1..=2000).contains(&ms) {
                    let bucket = (ms / 20 * 20).clamp(0, 580);
                    let day = agg.time_cache.day.clone();
                    *agg.batch.dwells.entry((day, bucket)).or_default() += 1;
                }
            }
        }
        RawTelemetryEvent::MouseDistance { counts } => {
            if counts <= 0.0 || !counts.is_finite() {
                return;
            }
            // 零分配直接累加进热槽位
            agg.ensure_hot_slot().mouse_counts += counts;
            if counts >= 4.0 {
                agg.bump_active(epoch_sec);
            }
            agg.unflushed_counts += counts;
            agg.dirty_tick = true;
        }
        RawTelemetryEvent::MouseClick { button } => {
            let entry = agg.ensure_hot_slot();
            match button {
                MouseButton::Left => entry.left_clicks += 1,
                MouseButton::Right => entry.right_clicks += 1,
                MouseButton::Middle => entry.middle_clicks += 1,
            }
            agg.bump_active(epoch_sec);
            agg.dirty_tick = true;
        }
        RawTelemetryEvent::MouseScroll { ticks } => {
            agg.ensure_hot_slot().scroll_ticks += i64::from(ticks.max(1));
            agg.bump_active(epoch_sec);
            agg.dirty_tick = true;
        }
        RawTelemetryEvent::ForegroundApp { .. } => {}
    }

    if agg.flusher_parked && (agg.has_pending_data() || agg.dirty_tick || !agg.recent_keys.is_empty())
    {
        agg.flusher_parked = false;
        svc.wake_cv.notify_one();
    }
}

fn build_combo(held: &HashMap<&'static str, Instant>, trigger: &str) -> Option<String> {
    let ctrl = held.contains_key("ControlLeft") || held.contains_key("ControlRight");
    let alt = held.contains_key("AltLeft") || held.contains_key("AltRight");
    let meta = held.contains_key("MetaLeft") || held.contains_key("MetaRight");
    if !(ctrl || alt || meta) {
        return None;
    }
    let shift = held.contains_key("ShiftLeft") || held.contains_key("ShiftRight");
    let mut parts: Vec<&str> = Vec::with_capacity(5);
    if ctrl {
        parts.push("Ctrl");
    }
    if alt {
        parts.push("Alt");
    }
    if shift {
        parts.push("Shift");
    }
    if meta {
        parts.push("Win");
    }
    parts.push(combo_key_label(trigger));
    Some(parts.join("+"))
}

fn combo_key_label(code: &str) -> &str {
    if let Some(letter) = code.strip_prefix("Key") {
        return letter;
    }
    if let Some(digit) = code.strip_prefix("Digit") {
        return digit;
    }
    match code {
        "Escape" => "Esc",
        "Backspace" => "Backspace",
        "Backquote" => "`",
        "Minus" => "-",
        "Equal" => "=",
        "BracketLeft" => "[",
        "BracketRight" => "]",
        "Backslash" => "\\",
        "Semicolon" => ";",
        "Quote" => "'",
        "Comma" => ",",
        "Period" => ".",
        "Slash" => "/",
        "ArrowUp" => "↑",
        "ArrowDown" => "↓",
        "ArrowLeft" => "←",
        "ArrowRight" => "→",
        "PageUp" => "PgUp",
        "PageDown" => "PgDn",
        "Delete" => "Del",
        "Insert" => "Ins",
        "PrintScreen" => "PrtSc",
        "ScrollLock" => "ScrLk",
        "ContextMenu" => "Menu",
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn combo_builder_ignores_plain_shift_and_formats_shortcuts() {
        let mut held = HashMap::new();
        held.insert("ShiftLeft", Instant::now());
        assert_eq!(build_combo(&held, "KeyA"), None);

        held.insert("ControlLeft", Instant::now());
        assert_eq!(
            build_combo(&held, "KeyP"),
            Some("Ctrl+Shift+P".to_string())
        );

        held.clear();
        held.insert("AltLeft", Instant::now());
        assert_eq!(build_combo(&held, "Tab"), Some("Alt+Tab".to_string()));
    }

    #[test]
    fn excluded_matcher_handles_exe_and_stem() {
        let mut ex = HashSet::new();
        ex.insert("1password.exe".into());
        ex.insert("bitwarden".into());
        assert!(is_excluded(&ex, "1Password.exe", "1Password"));
        assert!(is_excluded(&ex, "bitwarden.exe", "Bitwarden"));
        assert!(!is_excluded(&ex, "code.exe", "Visual Studio Code"));
    }
}
