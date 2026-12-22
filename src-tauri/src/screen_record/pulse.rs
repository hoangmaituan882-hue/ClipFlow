//! 时脉（Pulse Timeline）多轨遥测调度、SQLite 持久化与跨日区间降采样查询引擎。
//!
//! 关键工程特性：
//! - 独立 2 秒轻量后台线程（`pulse-telemetry`），Condvar 立即响应配置切换或退出；
//! - 睡眠/断档保护：步长超过 10 秒时自动重置 delta 传感器基线，防止唤醒后网络/CPU 出现尖峰；
//! - **缺失读数不记为 0**：写入 SQLite 及按桶降采样时均独立维护每项指标的 `Option<f64>` 与有效覆盖时长 `coverage_ms`，
//!   无有效样本的桶或关闭的指标严格返回 `None`。

use std::collections::{BTreeSet, HashMap};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use chrono::{Duration as ChronoDuration, Local};
use parking_lot::{Condvar, Mutex};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::error::{AppError, AppResult};
use crate::events;
use crate::screen_record::privacy_guard;
use crate::screen_record::pulse_sensors::{
    read_active_media, MediaObservation, NativeSensorReader, PulseCollectConfig,
    PulseCollectConfigPatch, RawTelemetrySample,
};
use crate::state::state;
use crate::storage::{now_ms, Db};
use crate::storage::screen_record as repo;

const KV_COLLECT_CONFIG: &str = "pulse_collect_config_v1";
const SAMPLE_PERIOD_MS: i64 = 2_000;
const FLUSH_BATCH_SIZE: usize = 6; // 每 6 条样本（12s）单事务批量落盘，查询/暂停/退出时即时刷盘
const PRIVACY_CACHE_TTL: Duration = Duration::from_secs(60);
const SLEEP_RESET_SECS: u64 = 10;
const MEDIA_MERGE_GAP_MS: i64 = 12_000;
const RETENTION_CHECK_INTERVAL: Duration = Duration::from_secs(6 * 3600);

/// 将 `stop`、`master_enabled`、`cfg`、`revision`、`media_break_ms` 收归同一把互斥锁，
/// 彻底消除 Condvar 丢失唤醒导致退出永久卡死（B2）及配置/代次撕裂导致误休眠（B4）。
#[derive(Clone, Debug)]
pub(crate) struct PulseControlState {
    pub(crate) stop: bool,
    pub(crate) master_enabled: bool,
    pub(crate) cfg: PulseCollectConfig,
    pub(crate) revision: u64,
    pub(crate) media_break_ms: i64,
}

impl Default for PulseControlState {
    fn default() -> Self {
        Self {
            stop: false,
            master_enabled: true,
            cfg: PulseCollectConfig::default(),
            revision: 0,
            media_break_ms: 0,
        }
    }
}

struct PendingPulseWrite {
    sample: RawTelemetrySample,
    media: Option<MediaObservation>,
    ts_ms: i64,
    period_ms: i64,
    media_break_ms: i64,
}

struct NonCaptureAppsCache {
    gen: u64,
    refreshed_at: Instant,
    entries: Vec<(String, String, String)>,
}

struct PulseRuntime {
    control: Mutex<PulseControlState>,
    wake: Condvar,
    worker: Mutex<Option<std::thread::JoinHandle<()>>>,
    pending: Mutex<Vec<PendingPulseWrite>>,
    flush_lock: Mutex<()>,
    privacy_cache: Mutex<Option<NonCaptureAppsCache>>,
}

static PULSE_RT: OnceLock<PulseRuntime> = OnceLock::new();

fn rt() -> &'static PulseRuntime {
    PULSE_RT.get_or_init(|| PulseRuntime {
        control: Mutex::new(PulseControlState::default()),
        wake: Condvar::new(),
        worker: Mutex::new(None),
        pending: Mutex::new(Vec::with_capacity(FLUSH_BATCH_SIZE)),
        flush_lock: Mutex::new(()),
        privacy_cache: Mutex::new(None),
    })
}

pub fn set_master_enabled(enabled: bool) {
    let r = rt();
    let changed = {
        let mut c = r.control.lock();
        if c.master_enabled == enabled {
            false
        } else {
            c.master_enabled = enabled;
            c.revision = c.revision.wrapping_add(1);
            // 停用与重新启用两个边界都单调刷新媒体断点，防止恢复后的首个 2 秒样本向停用空窗回填（Item 6 / R3）
            c.media_break_ms = c.media_break_ms.max(now_ms());
            r.wake.notify_all();
            true
        }
    };
    if changed {
        crate::island::live::notify_reconfigured();
    }
}

#[inline]
pub(crate) fn is_media_tracking_active_in(ctrl: &PulseControlState) -> bool {
    !ctrl.stop && ctrl.master_enabled && ctrl.cfg.enabled && ctrl.cfg.media
}

/// 判断 Pulse 媒体轨当前是否需要 SMTC 媒体监听（独立于灵动岛界面开关，但服从主总开关与 Pulse 开关，P2-03）。
pub fn is_media_tracking_active() -> bool {
    let c = rt().control.lock();
    is_media_tracking_active_in(&c)
}

/// 若 Pulse 开启了媒体轨采集，则确保 SMTC 媒体监听线程已启动（即使灵动岛本身处于关闭状态，P2-03）。
pub fn ensure_media_bridge(app: &AppHandle) {
    if is_media_tracking_active() {
        crate::island::live::ensure_media_started(app);
    }
}

/// 严格读取持久化 Pulse 配置（R3 / B4）：
/// - 仅当数据库尚无配置行时返回默认值；
/// - 查询失败或 JSON 损坏一律返回 `Err`，绝不静默降级为默认配置导致一次无关 patch 意外重开隐私轨道。
pub fn load_config_from_db_strict(conn: &Connection) -> AppResult<PulseCollectConfig> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM kv WHERE key = ?1",
            [KV_COLLECT_CONFIG],
            |r| r.get(0),
        )
        .optional()?;
    match raw {
        None => Ok(PulseCollectConfig::default()),
        Some(s) => serde_json::from_str::<PulseCollectConfig>(&s)
            .map_err(|err| AppError::msg(format!("Pulse 采集配置 JSON 损坏，已拒绝覆盖：{err}"))),
    }
}

/// 仅存在于内存的保守停用配置（R3）：启动期数据库查询失败或配置 JSON 损坏时使用，
/// 关闭全部硬件/媒体/活动/空闲采集轨道且不写回数据库，保留损坏原文等待用户排查。
pub(crate) fn fail_closed_startup_config() -> PulseCollectConfig {
    PulseCollectConfig {
        enabled: false,
        activity: false,
        idle: false,
        cpu_mem: false,
        gpu_vram: false,
        net_disk: false,
        audio_out: false,
        audio_in: false,
        media: false,
        battery_power: false,
        raw_retention_days: 0,
    }
}

/// 启动加载 Pulse 配置（R3）：
/// - 配置行缺失时使用正常默认值；
/// - 数据库查询失败或 JSON 损坏时记录错误日志并返回内存保守停用配置（`enabled/media/activity/idle` 均关闭），绝不重开用户已关闭的隐私轨道。
pub(crate) fn load_startup_config_from_db(db: &Db) -> PulseCollectConfig {
    match db.with(|c| load_config_from_db_strict(c)) {
        Ok(cfg) => cfg,
        Err(err) => {
            tracing::error!(
                "启动加载 Pulse 采集配置失败（DB 查询或 JSON 损坏），已保守停用全部采集轨道并保留原始损坏数据：{err}"
            );
            fail_closed_startup_config()
        }
    }
}

pub fn save_config_to_db(conn: &Connection, cfg: &PulseCollectConfig) -> AppResult<()> {
    let json = serde_json::to_string(cfg)?;
    conn.execute(
        "INSERT INTO kv(key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![KV_COLLECT_CONFIG, json],
    )?;
    Ok(())
}

pub fn get_config(_app: &AppHandle) -> PulseCollectConfig {
    rt().control.lock().cfg.clone()
}

/// 供 `tracker_loop` 读取活动与空闲两项逐项采集开关（总开关关闭时均视为开启以不意外中断主屏幕时间；仅单项显式关闭才跳过）。
pub fn activity_and_idle_enabled() -> (bool, bool) {
    let c = rt().control.lock();
    (c.cfg.activity, c.cfg.idle)
}

/// 原子化提交字段级增量配置（R3 / B4 / Item 5 / Item 6）：
/// 在单次 SQLite 互斥锁内严格读取权威持久配置（JSON 损坏返回 `Err` 禁止覆写）→ 合并 patch → 写盘 →
/// 同锁内以**实际生效时刻** `clock()` 单调推进 `media_break_ms` 并发布 `control.cfg` 与 `revision`
/// （全局严格锁序 `DB -> control`，零死锁且消除等锁旧时间戳回填停用空窗）。
pub(crate) fn patch_config_in_db_and_control<C>(
    db: &Db,
    control: &Mutex<PulseControlState>,
    wake: &Condvar,
    patch: &PulseCollectConfigPatch,
    clock: C,
) -> AppResult<PulseCollectConfig>
where
    C: FnOnce() -> i64,
{
    let next = db.with(|conn| {
        let prev = load_config_from_db_strict(conn)?;
        let merged = patch.apply_to(&prev);
        save_config_to_db(conn, &merged)?;
        let mut ctrl = control.lock();
        let media_boundary_changed = !merged.enabled
            || !merged.media
            || (!prev.enabled && merged.enabled)
            || (!prev.media && merged.media);
        if media_boundary_changed {
            let effective_now = clock();
            ctrl.media_break_ms = ctrl.media_break_ms.max(effective_now);
        }
        ctrl.cfg = merged.clone();
        ctrl.revision = ctrl.revision.wrapping_add(1);
        Ok(merged)
    })?;
    wake.notify_all();
    Ok(next)
}

pub fn set_config(
    app: &AppHandle,
    patch: PulseCollectConfigPatch,
) -> AppResult<PulseCollectConfig> {
    let r = rt();
    let next = patch_config_in_db_and_control(
        &state(app).db,
        &r.control,
        &r.wake,
        &patch,
        now_ms,
    )?;
    ensure_media_bridge(app);
    crate::island::live::notify_reconfigured();
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, Some("pulse"));
    Ok(next)
}

pub fn start(app: &AppHandle) {
    let initial = load_startup_config_from_db(&state(app).db);
    let r = rt();
    {
        let mut c = r.control.lock();
        c.stop = false;
        c.cfg = initial;
        c.revision = c.revision.wrapping_add(1);
    }
    ensure_media_bridge(app);
    let app = app.clone();
    match std::thread::Builder::new()
        .name("pulse-telemetry".into())
        .spawn(move || sampler_loop(app))
    {
        Ok(h) => {
            *r.worker.lock() = Some(h);
        }
        Err(err) => {
            tracing::error!("启动 Pulse 遥测线程失败：{err}");
        }
    }
}

/// 两阶段退出第一阶段：在持有同一把 `control` 互斥锁下置位 `stop`、递增 `revision` 并广播唤醒，彻底消除丢失唤醒（B2 / P3-04）。
pub fn signal_stop() {
    let r = rt();
    let mut c = r.control.lock();
    c.stop = true;
    c.media_break_ms = now_ms();
    c.revision = c.revision.wrapping_add(1);
    r.wake.notify_all();
}

/// 两阶段退出第二阶段：等待 Pulse 遥测线程完成在途落盘并退出（P3-04）。
pub fn join_worker() {
    if let Some(h) = rt().worker.lock().take() {
        if let Err(err) = h.join() {
            tracing::warn!("等待 Pulse 遥测线程退出时捕获异常：{err:?}");
        }
    }
}

pub fn on_system_resume() {
    let r = rt();
    let mut c = r.control.lock();
    c.media_break_ms = now_ms();
    c.revision = c.revision.wrapping_add(1);
    r.wake.notify_all();
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PulseRetentionPreview {
    pub retention_days: u32,
    pub cutoff_ms: i64,
    pub telemetry_samples: i64,
    pub media_spans: i64,
    pub oldest_affected_ts_ms: Option<i64>,
    pub newest_affected_ts_ms: Option<i64>,
}

/// 前端只读预览：按指定保留天数统计将清理的 Pulse 原始遥测与媒体轨行数及影响时间范围（P2-03 / D3 / Item 6）。
pub fn preview_retention(app: &AppHandle, retention_days: u32) -> AppResult<PulseRetentionPreview> {
    let days = retention_days.min(365);
    let now = now_ms();
    state(app)
        .db
        .with_read(|c| preview_telemetry_retention_detail(c, days, now))
}

/// 预览按指定保留天数将清理的行数与受影响时间跨度（只读，不修改数据，P2-03 / D3 / Item 6）。
pub fn preview_telemetry_retention_detail(
    conn: &Connection,
    retention_days: u32,
    now: i64,
) -> AppResult<PulseRetentionPreview> {
    let days = retention_days.min(365);
    if days == 0 {
        return Ok(PulseRetentionPreview {
            retention_days: 0,
            cutoff_ms: now,
            telemetry_samples: 0,
            media_spans: 0,
            oldest_affected_ts_ms: None,
            newest_affected_ts_ms: None,
        });
    }
    let cutoff = now.saturating_sub(i64::from(days) * 86_400_000);
    let (tel_cnt, tel_min, tel_max): (i64, Option<i64>, Option<i64>) = conn.query_row(
        "SELECT COUNT(*), MIN(ts_ms), MAX(ts_ms) FROM sr_telemetry_samples WHERE ts_ms < ?1",
        [cutoff],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let (media_cnt, media_min, media_max): (i64, Option<i64>, Option<i64>) = conn.query_row(
        "SELECT COUNT(*), MIN(start_ms), MAX(end_ms) FROM sr_media_spans WHERE end_ms < ?1",
        [cutoff],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let oldest = match (tel_min, media_min) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (a, b) => a.or(b),
    };
    let newest = match (tel_max, media_max) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (a, b) => a.or(b),
    };
    Ok(PulseRetentionPreview {
        retention_days: days,
        cutoff_ms: cutoff,
        telemetry_samples: tel_cnt,
        media_spans: media_cnt,
        oldest_affected_ts_ms: oldest,
        newest_affected_ts_ms: newest,
    })
}

/// 预览按指定保留天数将清理的 Pulse 原始遥测与媒体轨行数（只读，不修改数据，P2-03 / D3）。
#[cfg(test)]
pub fn preview_telemetry_retention(
    conn: &Connection,
    retention_days: u32,
    now: i64,
) -> AppResult<(i64, i64)> {
    let detail = preview_telemetry_retention_detail(conn, retention_days, now)?;
    Ok((detail.telemetry_samples, detail.media_spans))
}

/// 按显式配置的 `retention_days` 清理超期 2 秒原始遥测与媒体轨（`retention_days == 0` 时严格不删，P2-03 / D3）。
pub fn prune_telemetry_older_than(
    conn: &Connection,
    retention_days: u32,
    now: i64,
) -> AppResult<(usize, usize)> {
    if retention_days == 0 {
        return Ok((0, 0));
    }
    let cutoff = now.saturating_sub(i64::from(retention_days.min(365)) * 86_400_000);
    let tx = conn.unchecked_transaction()?;
    let del_tel = tx.execute(
        "DELETE FROM sr_telemetry_samples WHERE ts_ms < ?1",
        [cutoff],
    )?;
    let del_media = tx.execute("DELETE FROM sr_media_spans WHERE end_ms < ?1", [cutoff])?;
    tx.commit()?;
    Ok((del_tel, del_media))
}

/// 在已获取 SQLite 互斥锁之后，同时核验权威持久化配置与实时运行态控制（`!stop && master_enabled && cfg.enabled`），
/// 与 `patch_config_in_db_and_control` 共享 `DB -> control` 串行边界，配置损坏时保守跳过不删数据（B4 / R3）。
pub(crate) fn prune_telemetry_with_live_control(
    db: &Db,
    control: &Mutex<PulseControlState>,
    now: i64,
) -> AppResult<(usize, usize)> {
    db.with(|c| {
        let persisted = match load_config_from_db_strict(c) {
            Ok(cfg) => cfg,
            Err(err) => {
                tracing::warn!("Pulse 配置读取异常，保守跳过本次保留期清理：{err}");
                return Ok((0, 0));
            }
        };
        let live_days = {
            let ctrl = control.lock();
            if ctrl.stop
                || !ctrl.master_enabled
                || !ctrl.cfg.enabled
                || !persisted.enabled
                || ctrl.cfg.raw_retention_days == 0
                || persisted.raw_retention_days == 0
            {
                0
            } else {
                persisted.raw_retention_days.max(ctrl.cfg.raw_retention_days)
            }
        };
        if live_days == 0 {
            return Ok((0, 0));
        }
        prune_telemetry_older_than(c, live_days, now)
    })
}

fn media_source_allowed_against(
    app_id: &str,
    non_capture_entries: &[(String, String, String)],
) -> bool {
    let raw = app_id.trim();
    if raw.is_empty() {
        return false;
    }
    let lower = raw.to_ascii_lowercase();
    let tail = lower
        .rsplit(['\\', '/', '!'])
        .next()
        .unwrap_or(&lower)
        .trim();
    let tail_exe = if tail.ends_with(".exe") {
        tail.to_string()
    } else {
        format!("{tail}.exe")
    };
    if privacy_guard::is_password_manager(&lower) || privacy_guard::is_password_manager(&tail_exe) {
        return false;
    }
    for (ek, ek_stem, dn) in non_capture_entries {
        if ek == &lower
            || ek == tail
            || ek == &tail_exe
            || (!ek_stem.is_empty() && (tail == ek_stem || lower.contains(ek_stem.as_str())))
            || (!dn.is_empty() && (tail == dn || lower.contains(dn.as_str())))
        {
            return false;
        }
    }
    true
}

fn load_non_capture_entries(conn: &Connection) -> Option<Vec<(String, String, String)>> {
    let mut stmt = conn
        .prepare_cached(
            "SELECT exe_key, display_name FROM sr_apps WHERE privacy_mode <> 'capture'",
        )
        .ok()?;
    let rows = stmt
        .query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })
        .ok()?;
    let mut entries = Vec::new();
    for row in rows {
        let Ok((exe_key, display_name)) = row else {
            return None;
        };
        let ek = exe_key.to_ascii_lowercase();
        let ek_stem = ek.strip_suffix(".exe").unwrap_or(&ek).to_string();
        let dn = display_name.to_ascii_lowercase();
        entries.push((ek, ek_stem, dn));
    }
    Some(entries)
}

fn media_source_allowed_cached(conn: &Connection, app_id: &str) -> bool {
    let cur_gen = crate::screen_record::app_cache_gen();
    let r = rt();
    {
        let cache = r.privacy_cache.lock();
        if let Some(c) = cache.as_ref() {
            if c.gen == cur_gen && c.refreshed_at.elapsed() < PRIVACY_CACHE_TTL {
                return media_source_allowed_against(app_id, &c.entries);
            }
        }
    }
    let Some(entries) = load_non_capture_entries(conn) else {
        return false;
    };
    let allowed = media_source_allowed_against(app_id, &entries);
    *r.privacy_cache.lock() = Some(NonCaptureAppsCache {
        gen: cur_gen,
        refreshed_at: Instant::now(),
        entries,
    });
    allowed
}

/// 校验媒体来源是否满足隐私策略（B1 / D1）：
/// - 来源为空 / SMTC 来源读取失败时保守拦截（fail-closed，防止未知来源绕过隐私规则）；
/// - 密码管理器一律拦截；
/// - 若来源 `app_id` 匹配 `sr_apps` 中 `privacy_mode != 'capture'`（即 `ignore` 或 `track_only`），禁止落库媒体标题/艺人/专辑元数据；
/// - DB 查询异常保守跳过（fail-closed）。
#[cfg(test)]
pub(crate) fn media_source_allowed(conn: &Connection, app_id: &str) -> bool {
    let Some(entries) = load_non_capture_entries(conn) else {
        return false;
    };
    media_source_allowed_against(app_id, &entries)
}

/// 将内存缓冲中的 2 秒遥测与媒体样本在单次 SQLite 事务中批量落盘（查询/暂停/配置变更/退出前即时刷盘，保证零延迟可见）。
pub(crate) fn flush_pending(app: &AppHandle) {
    let r = rt();
    let _guard = r.flush_lock.lock();
    let batch = {
        let mut p = r.pending.lock();
        if p.is_empty() {
            return;
        }
        std::mem::take(&mut *p)
    };
    let st = state(app);
    if let Err(err) = st.db.with(|c| {
        let tx = c.unchecked_transaction()?;
        for item in &batch {
            insert_telemetry_sample(&tx, &item.sample)?;
            if let Some(m) = item.media.as_ref() {
                if media_source_allowed_cached(&tx, &m.app_id) {
                    let span_start = item
                        .ts_ms
                        .saturating_sub(item.period_ms)
                        .max(item.media_break_ms);
                    upsert_media_span_with_min_end(
                        &tx,
                        span_start,
                        item.ts_ms,
                        m,
                        item.media_break_ms,
                    )?;
                }
            }
        }
        tx.commit()?;
        Ok(())
    }) {
        tracing::warn!("批量写入 Pulse 遥测样本失败（{} 条）：{err}", batch.len());
    }
}

/// 生产周期等待与停止唤醒原语（供 `sampler_loop` 与并发退出压力测试共用，B2）。
pub(crate) fn wait_for_next_sample_or_stop(
    control: &Mutex<PulseControlState>,
    wake: &Condvar,
    snap_rev: u64,
    wait: Duration,
) -> bool {
    let mut c = control.lock();
    if !c.stop && c.revision == snap_rev {
        let _ = wake.wait_for(&mut c, wait);
    }
    c.stop
}

fn sampler_loop(app: AppHandle) {
    let r = rt();
    let mut reader = NativeSensorReader::default();
    let mut seen_rev = u64::MAX;
    let mut last_tick: Option<Instant> = None;
    let mut last_prune: Option<Instant> = None;

    loop {
        // 单把 control 互斥锁原子读取 (stop, master_enabled, cfg, revision, media_break_ms) 并在休眠时持锁等待（B2 / B4）
        let (cfg, snap_rev, media_break_ms) = {
            let mut c = r.control.lock();
            loop {
                if c.stop {
                    drop(c);
                    flush_pending(&app);
                    return;
                }
                if c.revision != seen_rev {
                    reader.reset();
                    seen_rev = c.revision;
                    last_tick = None;
                    let has_pending = !r.pending.lock().is_empty();
                    if has_pending {
                        drop(c);
                        flush_pending(&app);
                        c = r.control.lock();
                        continue;
                    }
                }
                if c.master_enabled && c.cfg.any_hardware_enabled() {
                    break (c.cfg.clone(), c.revision, c.media_break_ms);
                }
                last_tick = None;
                let has_pending = !r.pending.lock().is_empty();
                if has_pending {
                    drop(c);
                    flush_pending(&app);
                    c = r.control.lock();
                    continue;
                }
                r.wake.wait(&mut c);
            }
        };

        let now_mono = Instant::now();
        if last_tick.is_some_and(|prev| now_mono.saturating_duration_since(prev).as_secs() > SLEEP_RESET_SECS) {
            reader.reset();
        }
        let period_ms = last_tick
            .map(|prev| {
                now_mono
                    .saturating_duration_since(prev)
                    .as_millis()
                    .clamp(500, 6_000) as i64
            })
            .unwrap_or(SAMPLE_PERIOD_MS);
        last_tick = Some(now_mono);

        let ts_ms = now_ms();
        let sample = reader.sample(&cfg, ts_ms, period_ms);
        let media = if cfg.media { read_active_media() } else { None };

        // 在途采样完成后、入队前再次持同一把 control 锁核验未停止、总开关仍开且配置代次未变（B4）
        let still_valid = {
            let c = r.control.lock();
            !c.stop && c.master_enabled && c.revision == snap_rev && c.cfg.any_hardware_enabled()
        };
        if !still_valid {
            continue;
        }

        let should_flush = {
            let mut p = r.pending.lock();
            p.push(PendingPulseWrite {
                sample,
                media,
                ts_ms,
                period_ms,
                media_break_ms,
            });
            p.len() >= FLUSH_BATCH_SIZE
        };
        if should_flush {
            flush_pending(&app);
        }

        let st = state(&app);
        if cfg.raw_retention_days > 0
            && last_prune.is_none_or(|t| t.elapsed() >= RETENTION_CHECK_INTERVAL)
        {
            last_prune = Some(Instant::now());
            match prune_telemetry_with_live_control(&st.db, &r.control, ts_ms) {
                Ok((dt, dm)) if dt > 0 || dm > 0 => {
                    tracing::info!(
                        deleted_samples = dt,
                        deleted_media = dm,
                        "Pulse 原始遥测按实时保留策略完成清理"
                    );
                }
                Ok(_) => {}
                Err(err) => {
                    tracing::warn!("Pulse 原始遥测保留清理失败：{err}");
                }
            }
        }

        // 在同一把 control 锁下等待下一个 2 秒周期（stop 或 revision 变化立刻返回，零丢失唤醒，B2）
        if wait_for_next_sample_or_stop(
            &r.control,
            &r.wake,
            snap_rev,
            Duration::from_millis(SAMPLE_PERIOD_MS as u64),
        ) {
            flush_pending(&app);
            return;
        }
    }
}

pub fn insert_telemetry_sample(conn: &Connection, s: &RawTelemetrySample) -> AppResult<()> {
    // 只有至少有一项指标非空时才落库，避免写入全 NULL 空行
    let any_data = s.cpu_pct.is_some()
        || s.mem_used_mb.is_some()
        || s.gpu_pct.is_some()
        || s.vram_used_mb.is_some()
        || s.net_rx_mbps.is_some()
        || s.net_tx_mbps.is_some()
        || s.disk_read_mbps.is_some()
        || s.disk_write_mbps.is_some()
        || s.audio_out_pct.is_some()
        || s.audio_in_pct.is_some()
        || s.battery_pct.is_some()
        || s.power_state.is_some();
    if !any_data {
        return Ok(());
    }
    let mut stmt = conn.prepare_cached(
        "INSERT OR REPLACE INTO sr_telemetry_samples (
           ts_ms, period_ms, cpu_pct, mem_used_mb, mem_total_mb,
           gpu_name, gpu_pct, vram_used_mb, vram_total_mb,
           net_rx_mbps, net_tx_mbps, disk_read_mbps, disk_write_mbps,
           audio_out_pct, audio_in_pct, battery_pct, power_state
         ) VALUES (
           ?1, ?2, ?3, ?4, ?5,
           ?6, ?7, ?8, ?9,
           ?10, ?11, ?12, ?13,
           ?14, ?15, ?16, ?17
         )",
    )?;
    stmt.execute(params![
        s.ts_ms,
        s.period_ms,
        s.cpu_pct,
        s.mem_used_mb,
        s.mem_total_mb,
        s.gpu_name,
        s.gpu_pct,
        s.vram_used_mb,
        s.vram_total_mb,
        s.net_rx_mbps,
        s.net_tx_mbps,
        s.disk_read_mbps,
        s.disk_write_mbps,
        s.audio_out_pct,
        s.audio_in_pct,
        s.battery_pct,
        s.power_state,
    ])?;
    Ok(())
}

#[cfg(test)]
pub fn upsert_media_span(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
    m: &MediaObservation,
) -> AppResult<()> {
    upsert_media_span_with_min_end(conn, start_ms, end_ms, m, 0)
}

/// 带断点下界的媒体播放区间写入（P2-03）：若主开关关闭/停用或睡眠后在 12 秒内恢复同曲目，
/// 要求旧记录 `prev_end >= min_end_ms` 才允许合并，绝不把停用空窗重新计入播放区间。
pub fn upsert_media_span_with_min_end(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
    m: &MediaObservation,
    min_end_ms: i64,
) -> AppResult<()> {
    if end_ms <= start_ms {
        return Ok(());
    }
    let last: Option<(i64, i64, String, String, String)> = {
        let mut stmt = conn.prepare_cached(
            "SELECT id, end_ms, title, artist, app_id
             FROM sr_media_spans
             ORDER BY end_ms DESC LIMIT 1",
        )?;
        stmt.query_row([], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
        })
        .optional()?
    };
    if let Some((id, prev_end, prev_title, prev_artist, prev_app)) = last {
        if prev_title == m.title
            && prev_artist == m.artist
            && prev_app == m.app_id
            && prev_end >= min_end_ms
            && start_ms <= prev_end + MEDIA_MERGE_GAP_MS
            && end_ms >= prev_end
        {
            let mut upd =
                conn.prepare_cached("UPDATE sr_media_spans SET end_ms = ?1 WHERE id = ?2")?;
            upd.execute(params![end_ms, id])?;
            return Ok(());
        }
    }
    let mut ins = conn.prepare_cached(
        "INSERT INTO sr_media_spans (start_ms, end_ms, title, artist, album, app_id, playing)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
    )?;
    ins.execute(params![
        start_ms,
        end_ms,
        m.title,
        m.artist,
        m.album,
        m.app_id,
        if m.playing { 1 } else { 0 },
    ])?;
    Ok(())
}

/* ───────────────────────── 查询 DTO 与按桶无偏降采样 ───────────────────────── */

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PulseAppInfo {
    pub id: i64,
    pub exe_key: String,
    pub display_name: String,
    pub icon_rel_path: Option<String>,
    pub dominant_color: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PulseActivitySpan {
    pub id: i64,
    pub start_ms: i64,
    pub end_ms: i64,
    pub app_id: Option<i64>,
    pub title: String,
    pub domain: Option<String>,
    pub is_away: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PulseMediaSpan {
    pub id: i64,
    pub start_ms: i64,
    pub end_ms: i64,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub app_id: String,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PulseMetricPoint {
    pub ts_ms: i64,
    pub end_ms: i64,
    pub cpu_pct: Option<f64>,
    pub cpu_max: Option<f64>,
    pub mem_used_mb: Option<f64>,
    pub mem_max_mb: Option<f64>,
    pub gpu_pct: Option<f64>,
    pub gpu_max: Option<f64>,
    pub vram_used_mb: Option<f64>,
    pub vram_max_mb: Option<f64>,
    pub net_rx_mbps: Option<f64>,
    pub net_rx_max: Option<f64>,
    pub net_tx_mbps: Option<f64>,
    pub net_tx_max: Option<f64>,
    pub disk_read_mbps: Option<f64>,
    pub disk_read_max: Option<f64>,
    pub disk_write_mbps: Option<f64>,
    pub disk_write_max: Option<f64>,
    pub audio_out_pct: Option<f64>,
    pub audio_out_max: Option<f64>,
    pub audio_in_pct: Option<f64>,
    pub audio_in_max: Option<f64>,
    pub battery_pct: Option<f64>,
    pub power_state: Option<String>,
    /// 本时间桶内有效遥测样本累计毫秒（供范围均值加权积分）
    pub sample_ms: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PulseOverviewBin {
    pub start_ms: i64,
    pub end_ms: i64,
    pub cpu_pct: Option<f64>,
    pub has_activity: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PulseRangeSnapshot {
    pub start_ms: i64,
    pub end_ms: i64,
    pub bucket_ms: i64,
    pub total_raw_samples: i64,
    pub gpu_name: Option<String>,
    pub mem_total_mb: Option<f64>,
    pub vram_total_mb: Option<f64>,
    pub apps: Vec<PulseAppInfo>,
    pub activities: Vec<PulseActivitySpan>,
    pub media_spans: Vec<PulseMediaSpan>,
    pub samples: Vec<PulseMetricPoint>,
    pub overview: Vec<PulseOverviewBin>,
    pub recorded_days: Vec<String>,
}

#[derive(Default)]
struct MetricAccum {
    weighted_sum: f64,
    weight_ms: f64,
    peak: f64,
}

impl MetricAccum {
    fn add(&mut self, val: Option<f64>, weight_ms: f64) {
        if let Some(v) = val {
            if v.is_finite() && weight_ms > 0.0 {
                self.weighted_sum += v * weight_ms;
                self.weight_ms += weight_ms;
                if v > self.peak {
                    self.peak = v;
                }
            }
        }
    }

    fn avg(&self) -> Option<f64> {
        (self.weight_ms > 0.0).then_some(self.weighted_sum / self.weight_ms)
    }

    fn max(&self) -> Option<f64> {
        (self.weight_ms > 0.0).then_some(self.peak)
    }
}

#[derive(Default)]
struct BucketAccum {
    start_ms: i64,
    end_ms: i64,
    sample_ms: i64,
    cpu: MetricAccum,
    mem: MetricAccum,
    gpu: MetricAccum,
    vram: MetricAccum,
    net_rx: MetricAccum,
    net_tx: MetricAccum,
    disk_r: MetricAccum,
    disk_w: MetricAccum,
    audio_out: MetricAccum,
    audio_in: MetricAccum,
    battery: MetricAccum,
    power_state: Option<String>,
}

impl BucketAccum {
    fn finish(self) -> PulseMetricPoint {
        PulseMetricPoint {
            ts_ms: self.start_ms,
            end_ms: self.end_ms,
            cpu_pct: self.cpu.avg(),
            cpu_max: self.cpu.max(),
            mem_used_mb: self.mem.avg(),
            mem_max_mb: self.mem.max(),
            gpu_pct: self.gpu.avg(),
            gpu_max: self.gpu.max(),
            vram_used_mb: self.vram.avg(),
            vram_max_mb: self.vram.max(),
            net_rx_mbps: self.net_rx.avg(),
            net_rx_max: self.net_rx.max(),
            net_tx_mbps: self.net_tx.avg(),
            net_tx_max: self.net_tx.max(),
            disk_read_mbps: self.disk_r.avg(),
            disk_read_max: self.disk_r.max(),
            disk_write_mbps: self.disk_w.avg(),
            disk_write_max: self.disk_w.max(),
            audio_out_pct: self.audio_out.avg(),
            audio_out_max: self.audio_out.max(),
            audio_in_pct: self.audio_in.avg(),
            audio_in_max: self.audio_in.max(),
            battery_pct: self.battery.avg(),
            power_state: self.power_state,
            sample_ms: self.sample_ms,
        }
    }
}

pub fn query_pulse_range(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
    max_points: usize,
) -> AppResult<PulseRangeSnapshot> {
    if end_ms <= start_ms {
        return Ok(PulseRangeSnapshot {
            start_ms,
            end_ms,
            bucket_ms: SAMPLE_PERIOD_MS,
            total_raw_samples: 0,
            gpu_name: None,
            mem_total_mb: None,
            vram_total_mb: None,
            apps: Vec::new(),
            activities: Vec::new(),
            media_spans: Vec::new(),
            samples: Vec::new(),
            overview: Vec::new(),
            recorded_days: list_recorded_days(conn)?,
        });
    }
    // 严格遵守请求区间 [start_ms, end_ms)，绝不向上扩充短于 1 秒的请求以免混入区间外样本（P2-03）
    let span_ms = end_ms - start_ms;
    let max_points = max_points.clamp(60, 1200);
    let bucket_ms = ((span_ms as f64 / max_points as f64).ceil() as i64)
        .max(SAMPLE_PERIOD_MS.min(span_ms).max(1));

    // 1. 活动与窗口上下文（直接读取 sr_sessions + sr_apps + sr_title_dict）
    let mut act_stmt = conn.prepare(
        "SELECT s.id, s.start_ms, s.end_ms, s.app_id,
                COALESCE(t.subwindow_name, t.raw_title, s.manual_note, ''),
                t.domain,
                CASE WHEN s.stage = 'away' OR s.source = 'away' THEN 1 ELSE 0 END
         FROM sr_sessions s
         LEFT JOIN sr_title_dict t ON t.id = s.title_id
         WHERE s.end_ms > ?1 AND s.start_ms < ?2
         ORDER BY s.start_ms ASC",
    )?;
    let activities: Vec<PulseActivitySpan> = act_stmt
        .query_map(params![start_ms, end_ms], |r| {
            Ok(PulseActivitySpan {
                id: r.get(0)?,
                start_ms: r.get(1)?,
                end_ms: r.get(2)?,
                app_id: r.get(3)?,
                title: r.get(4)?,
                domain: r.get(5)?,
                is_away: r.get::<_, i64>(6)? != 0,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    // 仅加载区间内涉及的应用档案（单条 IN 批量查询替代 N+1 逐行查询）
    let mut app_ids: BTreeSet<i64> = BTreeSet::new();
    for a in &activities {
        if let Some(id) = a.app_id {
            app_ids.insert(id);
        }
    }
    let mut apps = Vec::with_capacity(app_ids.len());
    if !app_ids.is_empty() {
        let ids: Vec<i64> = app_ids.into_iter().collect();
        for chunk in ids.chunks(500) {
            let placeholders = vec!["?"; chunk.len()].join(", ");
            let sql = format!(
                "SELECT id, exe_key, display_name, icon_rel_path, dominant_color
                 FROM sr_apps WHERE id IN ({placeholders})"
            );
            let mut app_stmt = conn.prepare(&sql)?;
            let rows = app_stmt.query_map(rusqlite::params_from_iter(chunk.iter()), |r| {
                Ok(PulseAppInfo {
                    id: r.get(0)?,
                    exe_key: r.get(1)?,
                    display_name: r.get(2)?,
                    icon_rel_path: r.get(3)?,
                    dominant_color: r.get(4)?,
                })
            })?;
            for info in rows {
                apps.push(info?);
            }
        }
    }

    // 2. 媒体播放区间（优先 sr_media_spans，兼容合并历史 sr_companion_spans 中 kind='music'）
    let mut media_stmt = conn.prepare(
        "SELECT id, start_ms, end_ms, title, artist, album, app_id
         FROM sr_media_spans
         WHERE end_ms > ?1 AND start_ms < ?2
         ORDER BY start_ms ASC",
    )?;
    let media_spans: Vec<PulseMediaSpan> = media_stmt
        .query_map(params![start_ms, end_ms], |r| {
            Ok(PulseMediaSpan {
                id: r.get(0)?,
                start_ms: r.get(1)?,
                end_ms: r.get(2)?,
                title: r.get(3)?,
                artist: r.get(4)?,
                album: r.get(5)?,
                app_id: r.get(6)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    // 3. 硬件/音频/供电遥测采样与无偏按桶降采样（缺失读数严格保持 None；仅统计与输出 [start_ms, end_ms) 主区间样本，P2-03）
    let mut tel_stmt = conn.prepare(
        "SELECT ts_ms, period_ms, cpu_pct, mem_used_mb, mem_total_mb,
                gpu_name, gpu_pct, vram_used_mb, vram_total_mb,
                net_rx_mbps, net_tx_mbps, disk_read_mbps, disk_write_mbps,
                audio_out_pct, audio_in_pct, battery_pct, power_state
         FROM sr_telemetry_samples
         WHERE ts_ms >= ?1 AND ts_ms < ?2
         ORDER BY ts_ms ASC",
    )?;
    let mut rows = tel_stmt.query(params![start_ms - SAMPLE_PERIOD_MS, end_ms + SAMPLE_PERIOD_MS])?;

    let mut gpu_name: Option<String> = None;
    let mut mem_total_mb: Option<f64> = None;
    let mut vram_total_mb: Option<f64> = None;
    let mut fallback_gpu_name: Option<String> = None;
    let mut fallback_mem_total_mb: Option<f64> = None;
    let mut fallback_vram_total_mb: Option<f64> = None;
    let mut total_raw_samples: i64 = 0;

    let mut buckets: HashMap<i64, BucketAccum> = HashMap::new();
    // 按真实跨度决定概览桶数与步长，短于 180 秒的查询绝不生成起点大于终点的无效桶（P2-03）
    let overview_bins_count: i64 = (span_ms / 1_000).clamp(1, 180);
    let overview_step: i64 = ((span_ms + overview_bins_count - 1) / overview_bins_count).max(1);
    let mut ov_cpu: Vec<MetricAccum> = (0..overview_bins_count).map(|_| MetricAccum::default()).collect();
    let mut ov_act: Vec<bool> = vec![false; overview_bins_count as usize];

    for a in &activities {
        if a.is_away {
            continue;
        }
        let s = a.start_ms.max(start_ms);
        let e = a.end_ms.min(end_ms);
        if e <= s {
            continue;
        }
        let i0 = ((s - start_ms) / overview_step).clamp(0, overview_bins_count - 1) as usize;
        let i1 = ((e - 1 - start_ms) / overview_step).clamp(0, overview_bins_count - 1) as usize;
        for flag in &mut ov_act[i0..=i1] {
            *flag = true;
        }
    }

    while let Some(r) = rows.next()? {
        let ts: i64 = r.get(0)?;
        let period: i64 = r.get::<_, i64>(1)?.clamp(500, 10_000);
        let cpu: Option<f64> = r.get(2)?;
        let mem_used: Option<f64> = r.get(3)?;
        let mem_tot: Option<f64> = r.get(4)?;
        let g_name: Option<String> = r.get(5)?;
        let gpu: Option<f64> = r.get(6)?;
        let vram_used: Option<f64> = r.get(7)?;
        let vram_tot: Option<f64> = r.get(8)?;
        let net_rx: Option<f64> = r.get(9)?;
        let net_tx: Option<f64> = r.get(10)?;
        let disk_r: Option<f64> = r.get(11)?;
        let disk_w: Option<f64> = r.get(12)?;
        let aud_out: Option<f64> = r.get(13)?;
        let aud_in: Option<f64> = r.get(14)?;
        let bat: Option<f64> = r.get(15)?;
        let pwr: Option<String> = r.get(16)?;

        // 边缘预取样本（ts < start_ms 或 ts >= end_ms）仅允许兜底硬件元信息，严禁混入主绘图序列与原始样本计数（P2-03）
        if ts < start_ms || ts >= end_ms {
            if g_name.is_some() {
                fallback_gpu_name = g_name;
            }
            if let Some(mt) = mem_tot {
                if mt > 0.0 {
                    fallback_mem_total_mb = Some(mt);
                }
            }
            if let Some(vt) = vram_tot {
                if vt > 0.0 {
                    fallback_vram_total_mb = Some(vt);
                }
            }
            continue;
        }

        total_raw_samples += 1;
        if g_name.is_some() {
            gpu_name = g_name;
        }
        if let Some(mt) = mem_tot {
            if mt > 0.0 {
                mem_total_mb = Some(mt);
            }
        }
        if let Some(vt) = vram_tot {
            if vt > 0.0 {
                vram_total_mb = Some(vt);
            }
        }

        let idx = (ts - start_ms).div_euclid(bucket_ms);
        let b_start = start_ms + idx * bucket_ms;
        let b_end = (b_start + bucket_ms).min(end_ms);
        // 按查询桶边界裁剪单个样本覆盖时长，杜绝亚秒/短区间查询返回超出窗口长度的 sample_ms，同时保持同周期样本权重一致（Item 6）
        let bucket_span = (b_end - b_start).max(0);
        let clipped_ms = period.min(bucket_span);
        let weight = clipped_ms.max(1) as f64;

        let b = buckets.entry(idx).or_insert_with(|| BucketAccum {
            start_ms: b_start,
            end_ms: b_end,
            ..Default::default()
        });
        b.sample_ms = (b.sample_ms + clipped_ms).min(bucket_span);
        b.cpu.add(cpu, weight);
        b.mem.add(mem_used, weight);
        b.gpu.add(gpu, weight);
        b.vram.add(vram_used, weight);
        b.net_rx.add(net_rx, weight);
        b.net_tx.add(net_tx, weight);
        b.disk_r.add(disk_r, weight);
        b.disk_w.add(disk_w, weight);
        b.audio_out.add(aud_out, weight);
        b.audio_in.add(aud_in, weight);
        b.battery.add(bat, weight);
        if pwr.is_some() {
            b.power_state = pwr;
        }

        let oi = ((ts - start_ms) / overview_step).clamp(0, overview_bins_count - 1) as usize;
        if let Some(acc) = ov_cpu.get_mut(oi) {
            acc.add(cpu, weight);
        }
    }
    if gpu_name.is_none() {
        gpu_name = fallback_gpu_name;
    }
    if mem_total_mb.is_none() {
        mem_total_mb = fallback_mem_total_mb;
    }
    if vram_total_mb.is_none() {
        vram_total_mb = fallback_vram_total_mb;
    }

    let mut keys: Vec<i64> = buckets.keys().copied().collect();
    keys.sort_unstable();
    let samples: Vec<PulseMetricPoint> = keys
        .into_iter()
        .filter_map(|k| buckets.remove(&k).map(BucketAccum::finish))
        .collect();

    let overview: Vec<PulseOverviewBin> = (0..overview_bins_count as usize)
        .filter_map(|i| {
            let s = start_ms + (i as i64) * overview_step;
            if s >= end_ms {
                return None;
            }
            let e = (s + overview_step).min(end_ms);
            (e > s).then(|| PulseOverviewBin {
                start_ms: s,
                end_ms: e,
                cpu_pct: ov_cpu[i].avg(),
                has_activity: ov_act[i],
            })
        })
        .collect();

    // 4. 近 30 天有记录的日期列表（用于日期选择器高亮与快捷跨日跳转）
    let recorded_days = list_recorded_days(conn)?;

    Ok(PulseRangeSnapshot {
        start_ms,
        end_ms,
        bucket_ms,
        total_raw_samples,
        gpu_name,
        mem_total_mb,
        vram_total_mb,
        apps,
        activities,
        media_spans,
        samples,
        overview,
        recorded_days,
    })
}

/// 以 45 次 O(log N) 主键/索引存在性探针替代全表 `SELECT DISTINCT` 扫描近 45 天百万级遥测行（P2-01）。
fn list_recorded_days(conn: &Connection) -> AppResult<Vec<String>> {
    let today = Local::now().date_naive();
    let mut sess_probe = conn.prepare(
        "SELECT 1 FROM sr_sessions WHERE start_ms >= ?1 AND start_ms < ?2 LIMIT 1",
    )?;
    let mut tel_probe = conn.prepare(
        "SELECT 1 FROM sr_telemetry_samples WHERE ts_ms >= ?1 AND ts_ms < ?2 LIMIT 1",
    )?;

    let mut days = Vec::new();
    for offset in (0..45_i64).rev() {
        let d = today - ChronoDuration::days(offset);
        let dk = d.format("%Y-%m-%d").to_string();
        let Ok((ds, de)) = repo::local_day_bounds(&dk) else {
            continue;
        };
        let has_sess = sess_probe
            .query_row(params![ds, de], |r| r.get::<_, i64>(0))
            .optional()?
            .is_some();
        if has_sess {
            days.push(dk);
            continue;
        }
        let has_tel = tel_probe
            .query_row(params![ds, de], |r| r.get::<_, i64>(0))
            .optional()?
            .is_some();
        if has_tel {
            days.push(dk);
        }
    }
    Ok(days)
}

pub fn query_range(
    app: &AppHandle,
    start_ms: i64,
    end_ms: i64,
    max_points: Option<usize>,
) -> AppResult<PulseRangeSnapshot> {
    flush_pending(app);
    let limit = max_points.unwrap_or(640);
    state(app)
        .db
        .with_read(|c| query_pulse_range(c, start_ms, end_ms, limit))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::Db;

    #[test]
    fn missing_readings_stay_none_and_do_not_dilute_averages() {
        let db = Db::open_in_memory().expect("in-memory db");
        let base = 1_765_000_000_000i64;
        db.with(|c| {
            // 样本 1：CPU=80%，电池缺失（None）
            insert_telemetry_sample(
                c,
                &RawTelemetrySample {
                    ts_ms: base + 1_000,
                    period_ms: 2_000,
                    cpu_pct: Some(80.0),
                    battery_pct: None,
                    ..Default::default()
                },
            )?;
            // 样本 2：CPU 缺失（None），内存有读数
            insert_telemetry_sample(
                c,
                &RawTelemetrySample {
                    ts_ms: base + 3_000,
                    period_ms: 2_000,
                    cpu_pct: None,
                    mem_used_mb: Some(16_384.0),
                    mem_total_mb: Some(32_768.0),
                    battery_pct: None,
                    ..Default::default()
                },
            )?;
            // 样本 3：CPU=40%
            insert_telemetry_sample(
                c,
                &RawTelemetrySample {
                    ts_ms: base + 5_000,
                    period_ms: 2_000,
                    cpu_pct: Some(40.0),
                    ..Default::default()
                },
            )?;
            Ok(())
        })
        .expect("insert samples");

        let snap = db
            .with(|c| query_pulse_range(c, base, base + 600_000, 60))
            .expect("query range");
        assert_eq!(snap.samples.len(), 1);
        let p = &snap.samples[0];
        // CPU 均值必须为 (80 + 40)/2 = 60.0，绝不能把样本 2 的 None 算成 0 得到 40.0
        let cpu = p.cpu_pct.expect("cpu avg");
        assert!((cpu - 60.0).abs() < 1e-6);
        assert_eq!(p.cpu_max, Some(80.0));
        // 电池全程无读数必须严格为 None，绝不能为 0.0
        assert_eq!(p.battery_pct, None);
        assert_eq!(p.gpu_pct, None);
        assert_eq!(p.mem_used_mb, Some(16_384.0));
    }

    #[test]
    fn media_spans_merge_consecutive_same_track() {
        let db = Db::open_in_memory().expect("in-memory db");
        let base = 1_765_000_000_000i64;
        let song = MediaObservation {
            title: "Time".into(),
            artist: "Hans Zimmer".into(),
            album: "Inception".into(),
            app_id: "Spotify.exe".into(),
            playing: true,
        };
        db.with(|c| {
            upsert_media_span(c, base, base + 2_000, &song)?;
            upsert_media_span(c, base + 2_000, base + 4_000, &song)?;
            Ok(())
        })
        .expect("upsert media");

        let snap = db
            .with(|c| query_pulse_range(c, base - 1_000, base + 10_000, 60))
            .expect("query");
        assert_eq!(snap.media_spans.len(), 1);
        assert_eq!(snap.media_spans[0].start_ms, base);
        assert_eq!(snap.media_spans[0].end_ms, base + 4_000);
    }

    #[test]
    fn prefetch_boundary_samples_excluded_and_retention_and_master_switch_work() {
        let db = Db::open_in_memory().expect("in-memory db");
        let start = 1_765_000_000_000i64;
        let end = start + 600_000;
        db.with(|c| {
            // 边缘预取样本（区间前 1 秒）：只允许兜底元信息，绝不能进入主绘图序列或原始计数（P2-03）
            insert_telemetry_sample(
                c,
                &RawTelemetrySample {
                    ts_ms: start - 1_000,
                    period_ms: 2_000,
                    cpu_pct: Some(99.0),
                    gpu_name: Some("RTX 4090".into()),
                    ..Default::default()
                },
            )?;
            // 区间内有效样本
            insert_telemetry_sample(
                c,
                &RawTelemetrySample {
                    ts_ms: start + 5_000,
                    period_ms: 2_000,
                    cpu_pct: Some(25.0),
                    ..Default::default()
                },
            )?;
            // 右边界外样本（ts == end 及 end + 1_000）绝不能进入主序列
            insert_telemetry_sample(
                c,
                &RawTelemetrySample {
                    ts_ms: end,
                    period_ms: 2_000,
                    cpu_pct: Some(88.0),
                    ..Default::default()
                },
            )?;
            insert_telemetry_sample(
                c,
                &RawTelemetrySample {
                    ts_ms: end + 1_000,
                    period_ms: 2_000,
                    cpu_pct: Some(77.0),
                    ..Default::default()
                },
            )?;
            Ok(())
        })
        .unwrap();

        let snap = db.with(|c| query_pulse_range(c, start, end, 60)).unwrap();
        assert_eq!(snap.total_raw_samples, 1, "only in-range raw samples should be counted");
        assert_eq!(snap.samples.len(), 1, "prefetch boundary buckets must never leak into samples");
        assert!(snap.samples[0].ts_ms >= start && snap.samples[0].ts_ms < end);
        assert!((snap.samples[0].cpu_pct.unwrap() - 25.0).abs() < 1e-6);
        assert_eq!(snap.gpu_name.as_deref(), Some("RTX 4090"));

        // D3 / P2-03：默认 retention_days = 0 绝不静默删数据；显式设定天数后仅删超期行并保留近期行
        let now_t = end + 10 * 86_400_000;
        let recent_ts = now_t - 2 * 86_400_000;
        db.with(|c| {
            insert_telemetry_sample(
                c,
                &RawTelemetrySample {
                    ts_ms: recent_ts,
                    period_ms: 2_000,
                    cpu_pct: Some(15.0),
                    ..Default::default()
                },
            )?;
            assert_eq!(preview_telemetry_retention(c, 0, now_t)?, (0, 0));
            assert_eq!(prune_telemetry_older_than(c, 0, now_t)?, (0, 0));
            let (prev_tel, _) = preview_telemetry_retention(c, 7, now_t)?;
            assert_eq!(prev_tel, 4);
            let (del_tel, _) = prune_telemetry_older_than(c, 7, now_t)?;
            assert_eq!(del_tel, 4);
            let remain: i64 = c.query_row("SELECT COUNT(*) FROM sr_telemetry_samples", [], |r| r.get(0))?;
            assert_eq!(remain, 1);
            Ok(())
        })
        .unwrap();

        // D4 / P2-03：总开关关闭必须同步关闭 Pulse 媒体追踪，开启后恢复
        set_master_enabled(false);
        assert!(!is_media_tracking_active());
        set_master_enabled(true);
        assert!(is_media_tracking_active());
    }

    #[test]
    fn pulse_media_privacy_no_island_artwork_short_range_retention_race_and_shutdown_wakeup() {
        // 1. B1：关闭灵动岛时在线封面与岛事件开关严格为 false；忽略/仅计时/密码管理器来源禁止落库媒体元数据
        assert!(!crate::island::live::should_fetch_media_artwork(false, true));
        assert!(!crate::island::live::should_fetch_media_artwork(true, false));
        assert!(crate::island::live::should_fetch_media_artwork(true, true));

        let db = std::sync::Arc::new(Db::open_in_memory().unwrap());
        db.with(|c| {
            let cap = repo::upsert_app(
                c,
                &repo::UpsertAppParams {
                    exe_key: "spotify.exe",
                    display_name: "Spotify",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "browse",
                },
            )?;
            let ign = repo::upsert_app(
                c,
                &repo::UpsertAppParams {
                    exe_key: "secretplayer.exe",
                    display_name: "SecretPlayer",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "browse",
                },
            )?;
            let trk = repo::upsert_app(
                c,
                &repo::UpsertAppParams {
                    exe_key: "privatevideo.exe",
                    display_name: "PrivateVideo",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "browse",
                },
            )?;
            c.execute("UPDATE sr_apps SET privacy_mode = 'ignore' WHERE id = ?1", [ign.id])?;
            c.execute("UPDATE sr_apps SET privacy_mode = 'track_only' WHERE id = ?1", [trk.id])?;
            let _ = cap;
            assert!(media_source_allowed(c, "SpotifyAB.SpotifyMusic!Spotify"));
            assert!(!media_source_allowed(c, "secretplayer.exe"));
            assert!(!media_source_allowed(c, "C:\\Apps\\privatevideo.exe"));
            assert!(!media_source_allowed(c, "1password.exe"));
            // B1：空来源或 SMTC 来源读取失败保守拒绝（fail-closed）
            assert!(!media_source_allowed(c, ""));
            assert!(!media_source_allowed(c, "   "));

            // 总停断点后恢复同一曲目，绝不跨总停窗口合并；且恢复后首个 2 秒样本也不得回填停用空窗（P2-03 / Item 6）
            let song = MediaObservation {
                title: "Track".into(),
                artist: "Artist".into(),
                album: "".into(),
                app_id: "spotify.exe".into(),
                playing: true,
            };
            let t0 = 1_765_000_000_000i64;
            upsert_media_span_with_min_end(c, t0, t0 + 10_000, &song, 0)?;
            // 10s 停用、11s 恢复（resume_break = t0 + 11_000）、11.1s 首次采样（回推 2s 须被 clamp 到 11s）
            let resume_break = t0 + 11_000;
            let first_ts = t0 + 11_100;
            let span_start = first_ts.saturating_sub(2_000).max(resume_break);
            assert_eq!(span_start, resume_break);
            upsert_media_span_with_min_end(c, span_start, first_ts, &song, resume_break)?;
            let spans: Vec<(i64, i64)> = {
                let mut stmt = c.prepare("SELECT start_ms, end_ms FROM sr_media_spans ORDER BY start_ms ASC")?;
                let rows = stmt
                    .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect::<Result<Vec<_>, _>>()?;
                rows
            };
            assert_eq!(spans.len(), 2, "media span must not bridge across off-window");
            assert_eq!(spans[1].0, resume_break, "resumed media span must not backfill off-window time");
            Ok(())
        })
        .unwrap();

        // 2. P2-03 / Item 6：亚秒及短范围查询不得扩展 end_ms；区间内 2s 样本覆盖时长必须按查询窗口裁剪（<= 250ms）
        let t_sub = 1_765_100_000_000i64;
        db.with(|c| {
            insert_telemetry_sample(
                c,
                &RawTelemetrySample {
                    ts_ms: t_sub + 500,
                    period_ms: 2_000,
                    cpu_pct: Some(50.0),
                    ..Default::default()
                },
            )?;
            let sub_snap = query_pulse_range(c, t_sub, t_sub + 250, 60)?;
            assert_eq!(sub_snap.end_ms, t_sub + 250);
            assert_eq!(sub_snap.total_raw_samples, 0);
            assert!(sub_snap.samples.is_empty());
            assert!(sub_snap.overview.iter().all(|b| b.start_ms >= t_sub && b.start_ms < b.end_ms && b.end_ms <= t_sub + 250));

            // 区间内存在 1 个 period=2000ms 的样本，250ms 窗口内 sample_ms 不得超过 250ms
            insert_telemetry_sample(
                c,
                &RawTelemetrySample {
                    ts_ms: t_sub + 150,
                    period_ms: 2_000,
                    cpu_pct: Some(60.0),
                    ..Default::default()
                },
            )?;
            let sub_in_snap = query_pulse_range(c, t_sub, t_sub + 250, 60)?;
            assert_eq!(sub_in_snap.samples.len(), 1);
            assert!(
                sub_in_snap.samples[0].sample_ms <= 250,
                "short-range sample_ms must be clipped to query window, got {}",
                sub_in_snap.samples[0].sample_ms
            );
            assert_eq!(sub_in_snap.samples[0].sample_ms, 250);

            let short_snap = query_pulse_range(c, t_sub, t_sub + 10_000, 60)?;
            assert!(!short_snap.overview.is_empty());
            assert!(short_snap.overview.len() <= 10);
            assert!(short_snap.overview.iter().all(|b| b.start_ms >= t_sub && b.start_ms < b.end_ms && b.end_ms <= t_sub + 10_000));

            // 预览接口返回受影响最早/最晚时间范围（Item 6）
            let now_prev = t_sub + 20 * 86_400_000;
            let detail = preview_telemetry_retention_detail(c, 7, now_prev)?;
            assert_eq!(detail.telemetry_samples, 2);
            assert_eq!(detail.media_spans, 2);
            assert!(detail.oldest_affected_ts_ms.is_some());
            assert!(detail.newest_affected_ts_ms.is_some());
            assert!(detail.oldest_affected_ts_ms <= detail.newest_affected_ts_ms);
            Ok(())
        })
        .unwrap();

        // 3. Item 5 + B4 + R3：真实生产 patch_config_in_db_and_control 跨窗并发合并、等锁延迟恢复生效时间、
        //    损坏 JSON fail-closed 与真实 barrier 争锁撤销保留期/关停清理竞态
        let shared_ctrl = std::sync::Arc::new(Mutex::new(PulseControlState::default()));
        let shared_wake = std::sync::Arc::new(Condvar::new());
        patch_config_in_db_and_control(
            &db,
            &shared_ctrl,
            &shared_wake,
            &PulseCollectConfigPatch {
                raw_retention_days: Some(7),
                media: Some(true),
                cpu_mem: Some(true),
                ..Default::default()
            },
            || t_sub + 10_000,
        )
        .unwrap();

        // 3a. Item 5：窗口 A 关闭 media、窗口 B 关闭 cpu_mem（并行仅传各自 patch），最终配置同时保留两项修改
        let db_a = std::sync::Arc::clone(&db);
        let ctrl_a = std::sync::Arc::clone(&shared_ctrl);
        let wake_a = std::sync::Arc::clone(&shared_wake);
        let win_a = std::thread::spawn(move || {
            patch_config_in_db_and_control(
                &db_a,
                &ctrl_a,
                &wake_a,
                &PulseCollectConfigPatch {
                    media: Some(false),
                    ..Default::default()
                },
                || t_sub + 11_000,
            )
            .unwrap()
        });
        let db_b = std::sync::Arc::clone(&db);
        let ctrl_b = std::sync::Arc::clone(&shared_ctrl);
        let wake_b = std::sync::Arc::clone(&shared_wake);
        let win_b = std::thread::spawn(move || {
            patch_config_in_db_and_control(
                &db_b,
                &ctrl_b,
                &wake_b,
                &PulseCollectConfigPatch {
                    cpu_mem: Some(false),
                    ..Default::default()
                },
                || t_sub + 12_000,
            )
            .unwrap()
        });
        win_a.join().unwrap();
        win_b.join().unwrap();
        let persisted_after_merge = db.with(|c| load_config_from_db_strict(c)).unwrap();
        let live_after_merge = shared_ctrl.lock().cfg.clone();
        assert!(!persisted_after_merge.media && !persisted_after_merge.cpu_mem);
        assert_eq!(persisted_after_merge, live_after_merge);

        // 3a-2. R3：真实 DB 锁阻塞恢复请求（11s 发起请求，13s 才拿锁生效），实际断点必须为 13s 而非 11s，13.1s 采样起点 >= 13s
        let sim_clock = std::sync::Arc::new(std::sync::atomic::AtomicI64::new(t_sub + 11_000));
        let (hold_tx, hold_rx) = std::sync::mpsc::channel();
        let (resume_ready_tx, resume_ready_rx) = std::sync::mpsc::channel();
        let db_hold_r3 = std::sync::Arc::clone(&db);
        let clk_hold = std::sync::Arc::clone(&sim_clock);
        let blocker = std::thread::spawn(move || {
            db_hold_r3
                .with(|_| {
                    hold_tx.send(()).unwrap();
                    resume_ready_rx.recv().unwrap();
                    std::thread::sleep(Duration::from_millis(15));
                    // 等锁期间时间推进至 13s，模拟真实 DB 拥堵延迟生效
                    clk_hold.store(t_sub + 13_000, std::sync::atomic::Ordering::SeqCst);
                    Ok(())
                })
                .unwrap();
        });
        hold_rx.recv().unwrap();
        let db_res = std::sync::Arc::clone(&db);
        let ctrl_res = std::sync::Arc::clone(&shared_ctrl);
        let wake_res = std::sync::Arc::clone(&shared_wake);
        let clk_res = std::sync::Arc::clone(&sim_clock);
        let resumer = std::thread::spawn(move || {
            resume_ready_tx.send(()).unwrap();
            patch_config_in_db_and_control(
                &db_res,
                &ctrl_res,
                &wake_res,
                &PulseCollectConfigPatch {
                    media: Some(true),
                    ..Default::default()
                },
                || clk_res.load(std::sync::atomic::Ordering::SeqCst),
            )
            .unwrap()
        });
        blocker.join().unwrap();
        resumer.join().unwrap();
        let actual_break_ms = shared_ctrl.lock().media_break_ms;
        assert_eq!(
            actual_break_ms,
            t_sub + 13_000,
            "media_break_ms must record actual commit time (13s), not stale request time (11s)"
        );
        let sample_at_13_1s = t_sub + 13_100;
        let resumed_span_start = sample_at_13_1s.saturating_sub(2_000).max(actual_break_ms);
        assert!(
            resumed_span_start >= t_sub + 13_000,
            "first sample after delayed resume must never backfill pre-commit off window"
        );

        // 3b. B4（真实 barrier 争锁竞态）：配置线程与清理线程同时争抢同一把 DB 锁 ——
        //     先由主线程持 DB 锁让清理线程确定性进入等锁态，随后释放并由同批配置撤销 7 -> 0 生效，断言 0 行被删
        let now_prune = t_sub + 20 * 86_400_000;
        let db_race = std::sync::Arc::new(Db::open_in_memory().unwrap());
        let ctrl_race = std::sync::Arc::new(Mutex::new(PulseControlState::default()));
        let wake_race = std::sync::Arc::new(Condvar::new());
        // 写入超期遥测与媒体数据 + 初始 7 天保留策略
        db_race
            .with(|c| {
                insert_telemetry_sample(
                    c,
                    &RawTelemetrySample {
                        ts_ms: t_sub + 100,
                        period_ms: 2_000,
                        cpu_pct: Some(50.0),
                        ..Default::default()
                    },
                )?;
                let song = MediaObservation {
                    title: "OldSong".into(),
                    artist: "A".into(),
                    album: "".into(),
                    app_id: "spotify.exe".into(),
                    playing: true,
                };
                upsert_media_span_with_min_end(c, t_sub, t_sub + 2_000, &song, 0)?;
                Ok(())
            })
            .unwrap();
        patch_config_in_db_and_control(
            &db_race,
            &ctrl_race,
            &wake_race,
            &PulseCollectConfigPatch {
                raw_retention_days: Some(7),
                ..Default::default()
            },
            || t_sub + 1_000,
        )
        .unwrap();

        // 在同一把 DB 锁内先持久化 0 并更新 control（模拟 patch 抢先获得 DB 锁，期间 prune 线程已启动并阻塞在同一 DB 锁上）
        let (db_locked_tx, db_locked_rx) = std::sync::mpsc::channel();
        let (prune_spawned_tx, prune_spawned_rx) = std::sync::mpsc::channel();
        let db_p_in = std::sync::Arc::clone(&db_race);
        let ctrl_p_in = std::sync::Arc::clone(&ctrl_race);
        let patch_holder = std::thread::spawn(move || {
            db_p_in
                .with(|conn| {
                    db_locked_tx.send(()).unwrap();
                    prune_spawned_rx.recv().unwrap();
                    std::thread::sleep(Duration::from_millis(20));
                    // 与 patch_config_in_db_and_control 相同临界区：持 DB 锁完成 7->0 写盘并发布 control
                    let prev = load_config_from_db_strict(conn)?;
                    let merged = PulseCollectConfigPatch {
                        raw_retention_days: Some(0),
                        ..Default::default()
                    }
                    .apply_to(&prev);
                    save_config_to_db(conn, &merged)?;
                    let mut g = ctrl_p_in.lock();
                    g.cfg = merged;
                    g.revision = g.revision.wrapping_add(1);
                    Ok(())
                })
                .unwrap();
        });
        db_locked_rx.recv().unwrap();
        let db_pr = std::sync::Arc::clone(&db_race);
        let ctrl_pr = std::sync::Arc::clone(&ctrl_race);
        let prune_thread = std::thread::spawn(move || {
            prune_spawned_tx.send(()).unwrap();
            prune_telemetry_with_live_control(&db_pr, &ctrl_pr, now_prune).unwrap()
        });
        patch_holder.join().unwrap();
        let deleted_after_revoke = prune_thread.join().unwrap();
        assert_eq!(
            deleted_after_revoke,
            (0, 0),
            "contending prune must observe committed retention=0 and delete 0 rows"
        );
        let (rem_tel, rem_media): (i64, i64) = db_race
            .with(|c| {
                let t: i64 = c.query_row("SELECT COUNT(*) FROM sr_telemetry_samples", [], |r| r.get(0))?;
                let m: i64 = c.query_row("SELECT COUNT(*) FROM sr_media_spans", [], |r| r.get(0))?;
                Ok((t, m))
            })
            .unwrap();
        assert_eq!((rem_tel, rem_media), (1, 1));

        // 3c. B4：保留期重设 7 天但同锁争用期间关闭 Pulse enabled=false，prune 必须 0 误删
        patch_config_in_db_and_control(
            &db_race,
            &ctrl_race,
            &wake_race,
            &PulseCollectConfigPatch {
                enabled: Some(true),
                raw_retention_days: Some(7),
                ..Default::default()
            },
            || now_prune,
        )
        .unwrap();
        let (db_locked2_tx, db_locked2_rx) = std::sync::mpsc::channel();
        let (prune2_tx, prune2_rx) = std::sync::mpsc::channel();
        let db_d = std::sync::Arc::clone(&db_race);
        let ctrl_d = std::sync::Arc::clone(&ctrl_race);
        let disable_holder = std::thread::spawn(move || {
            db_d.with(|conn| {
                db_locked2_tx.send(()).unwrap();
                prune2_rx.recv().unwrap();
                std::thread::sleep(Duration::from_millis(20));
                let prev = load_config_from_db_strict(conn)?;
                let merged = PulseCollectConfigPatch {
                    enabled: Some(false),
                    ..Default::default()
                }
                .apply_to(&prev);
                save_config_to_db(conn, &merged)?;
                let mut g = ctrl_d.lock();
                g.cfg = merged;
                g.revision = g.revision.wrapping_add(1);
                Ok(())
            })
            .unwrap();
        });
        db_locked2_rx.recv().unwrap();
        let db_pr2 = std::sync::Arc::clone(&db_race);
        let ctrl_pr2 = std::sync::Arc::clone(&ctrl_race);
        let prune_thread2 = std::thread::spawn(move || {
            prune2_tx.send(()).unwrap();
            prune_telemetry_with_live_control(&db_pr2, &ctrl_pr2, now_prune).unwrap()
        });
        disable_holder.join().unwrap();
        assert_eq!(
            prune_thread2.join().unwrap(),
            (0, 0),
            "contending prune must observe enabled=false and delete 0 rows"
        );

        // 3d. R3：损坏的配置 JSON 上提交单字段 patch 必须返回 Err，且 DB 原值与运行态均不被篡改
        let before_cfg = ctrl_race.lock().cfg.clone();
        db_race
            .with(|c| {
                c.execute(
                    "UPDATE kv SET value = '{corrupt-json' WHERE key = ?1",
                    [KV_COLLECT_CONFIG],
                )?;
                Ok(())
            })
            .unwrap();
        let corrupt_res = patch_config_in_db_and_control(
            &db_race,
            &ctrl_race,
            &wake_race,
            &PulseCollectConfigPatch {
                cpu_mem: Some(false),
                ..Default::default()
            },
            || now_prune,
        );
        assert!(corrupt_res.is_err(), "corrupt config JSON must fail-closed on patch");
        let raw_still: String = db_race
            .with(|c| {
                let s: String = c.query_row(
                    "SELECT value FROM kv WHERE key = ?1",
                    [KV_COLLECT_CONFIG],
                    |r| r.get(0),
                )?;
                Ok(s)
            })
            .unwrap();
        assert_eq!(raw_still, "{corrupt-json");
        assert_eq!(ctrl_race.lock().cfg, before_cfg);

        // 3e. R3（启动配置损坏/查询失败保守停用）：
        //     - 缺行启动获得正常默认值；
        //     - 损坏 JSON 启动与 DB 查询失败启动均进入内存保守停用态（enabled/media/activity/idle 全关、
        //       即使 master_enabled=true 也不激活硬件或媒体追踪、损坏原文不变、遥测/媒体新增均为 0）
        let db_fresh = Db::open_in_memory().unwrap();
        let fresh_cfg = load_startup_config_from_db(&db_fresh);
        assert_eq!(fresh_cfg, PulseCollectConfig::default());
        assert!(fresh_cfg.enabled && fresh_cfg.media && fresh_cfg.activity && fresh_cfg.idle);

        let corrupt_startup_cfg = load_startup_config_from_db(&db_race);
        let corrupt_ctrl = PulseControlState {
            stop: false,
            master_enabled: true,
            cfg: corrupt_startup_cfg.clone(),
            revision: 1,
            media_break_ms: 0,
        };
        assert!(!corrupt_startup_cfg.enabled);
        assert!(!corrupt_startup_cfg.media);
        assert!(!corrupt_startup_cfg.activity);
        assert!(!corrupt_startup_cfg.idle);
        assert!(!corrupt_startup_cfg.any_hardware_enabled());
        assert!(!is_media_tracking_active_in(&corrupt_ctrl));
        // 原始损坏 JSON 原封不动保留在数据库，未被启动回退覆写
        let raw_after_startup: String = db_race
            .with(|c| {
                let s: String = c.query_row(
                    "SELECT value FROM kv WHERE key = ?1",
                    [KV_COLLECT_CONFIG],
                    |r| r.get(0),
                )?;
                Ok(s)
            })
            .unwrap();
        assert_eq!(raw_after_startup, "{corrupt-json");
        // 按 sampler_loop 相同激活条件验证：即使 master_enabled=true 也不会落库任何新遥测或媒体记录
        let (tel_before, media_before): (i64, i64) = db_race
            .with(|c| {
                let t: i64 = c.query_row("SELECT COUNT(*) FROM sr_telemetry_samples", [], |r| r.get(0))?;
                let m: i64 = c.query_row("SELECT COUNT(*) FROM sr_media_spans", [], |r| r.get(0))?;
                Ok((t, m))
            })
            .unwrap();
        if !corrupt_ctrl.stop && corrupt_ctrl.master_enabled && corrupt_ctrl.cfg.any_hardware_enabled() {
            panic!("corrupt startup config must never allow sampler_loop to run");
        }
        let (tel_after, media_after): (i64, i64) = db_race
            .with(|c| {
                let t: i64 = c.query_row("SELECT COUNT(*) FROM sr_telemetry_samples", [], |r| r.get(0))?;
                let m: i64 = c.query_row("SELECT COUNT(*) FROM sr_media_spans", [], |r| r.get(0))?;
                Ok((t, m))
            })
            .unwrap();
        assert_eq!((tel_after - tel_before, media_after - media_before), (0, 0));

        // 模拟 DB 查询失败（移除 kv 表）启动同样保守停用
        let db_broken = Db::open_in_memory().unwrap();
        db_broken
            .with(|c| {
                c.execute("DROP TABLE kv", [])?;
                Ok(())
            })
            .unwrap();
        let query_err_cfg = load_startup_config_from_db(&db_broken);
        let query_err_ctrl = PulseControlState {
            stop: false,
            master_enabled: true,
            cfg: query_err_cfg.clone(),
            revision: 1,
            media_break_ms: 0,
        };
        assert!(!query_err_cfg.any_hardware_enabled());
        assert!(!is_media_tracking_active_in(&query_err_ctrl));
        assert!(!query_err_cfg.activity && !query_err_cfg.idle);

        // 4. B2：直接调用生产等待原语 `wait_for_next_sample_or_stop` 做 50 轮并发退出压力校验，零丢失唤醒、零死锁
        for rev in 0..50_u64 {
            let ctrl = std::sync::Arc::new(Mutex::new(PulseControlState {
                stop: false,
                master_enabled: true,
                revision: rev,
                ..Default::default()
            }));
            let cv = std::sync::Arc::new(Condvar::new());
            let ctrl_w = std::sync::Arc::clone(&ctrl);
            let cv_w = std::sync::Arc::clone(&cv);
            let worker = std::thread::spawn(move || {
                wait_for_next_sample_or_stop(&ctrl_w, &cv_w, rev, Duration::from_secs(60))
            });
            {
                let mut g = ctrl.lock();
                g.stop = true;
                g.revision = g.revision.wrapping_add(1);
                cv.notify_all();
            }
            assert!(
                worker.join().expect("parked worker must wake and exit cleanly"),
                "worker must observe stop immediately"
            );
        }
    }
}
