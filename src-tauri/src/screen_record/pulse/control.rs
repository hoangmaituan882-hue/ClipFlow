use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use parking_lot::{Condvar, Mutex};
use rusqlite::{params, Connection, OptionalExtension};
use tauri::{AppHandle, Emitter};

use crate::error::{AppError, AppResult};
use crate::events;
use crate::screen_record::pulse_sensors::{
    MediaObservation, PulseCollectConfig, PulseCollectConfigPatch, RawTelemetrySample,
};
use crate::state::state;
use crate::storage::{now_ms, Db};

use super::*;

pub(super) const KV_COLLECT_CONFIG: &str = "pulse_collect_config_v1";
pub(super) const SAMPLE_PERIOD_MS: i64 = 2_000;
/// 屏幕时间窗口未打开时的后台采样周期（6 秒），将后台 CPU / 磁盘写入降低 3 倍同时保留完整历史时脉曲线。
pub(super) const BACKGROUND_SAMPLE_PERIOD_MS: i64 = 6_000;
/// 无键鼠操作超过 60 秒或锁屏/离开时暂停遥测采样（AFK 0 CPU / 0 SSD 写入）。
pub(super) const PULSE_AFK_IDLE_MS: u64 = 60_000;
/// AFK 休眠期间兜底检查间隔（用户恢复活动时由 `notify_activity_resumed` 即时唤醒）。
pub(super) const AFK_CHECK_INTERVAL: Duration = Duration::from_secs(30);
pub(super) const FLUSH_BATCH_SIZE: usize = 6; // 每 6 条样本单事务批量落盘，查询/暂停/离开/退出时即时刷盘
pub(super) const PRIVACY_CACHE_TTL: Duration = Duration::from_secs(60);
pub(super) const SLEEP_RESET_SECS: u64 = 15;
pub(super) const MEDIA_MERGE_GAP_MS: i64 = 12_000;
pub(super) const RETENTION_CHECK_INTERVAL: Duration = Duration::from_secs(6 * 3600);

/// 将 `stop`、`master_enabled`、`cfg`、`revision`、`media_break_ms` 收归同一把互斥锁，
/// 彻底消除 Condvar 丢失唤醒导致退出永久卡死（B2）及配置/代次撕裂导致误休眠（B4）。
#[derive(Clone, Debug)]
pub(super) struct PulseControlState {
    pub(super) stop: bool,
    pub(super) master_enabled: bool,
    pub(super) cfg: PulseCollectConfig,
    pub(super) revision: u64,
    pub(super) media_break_ms: i64,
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

pub(super) struct PendingPulseWrite {
    pub(super) sample: RawTelemetrySample,
    pub(super) media: Option<MediaObservation>,
    pub(super) ts_ms: i64,
    pub(super) period_ms: i64,
    pub(super) media_break_ms: i64,
}

pub(super) struct NonCaptureAppsCache {
    pub(super) gen: u64,
    pub(super) refreshed_at: Instant,
    pub(super) entries: Vec<(String, String, String)>,
}

pub(super) struct PulseRuntime {
    pub(super) control: Mutex<PulseControlState>,
    pub(super) wake: Condvar,
    pub(super) activity_seq: AtomicU64,
    worker: Mutex<Option<std::thread::JoinHandle<()>>>,
    pub(super) pending: Mutex<Vec<PendingPulseWrite>>,
    pub(super) flush_lock: Mutex<()>,
    pub(super) privacy_cache: Mutex<Option<NonCaptureAppsCache>>,
}

static PULSE_RT: OnceLock<PulseRuntime> = OnceLock::new();

pub(super) fn rt() -> &'static PulseRuntime {
    PULSE_RT.get_or_init(|| PulseRuntime {
        control: Mutex::new(PulseControlState::default()),
        wake: Condvar::new(),
        activity_seq: AtomicU64::new(0),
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
    // 同步唤醒可能因 screen_record.enabled == false 挂起的主计时线程
    crate::screen_record::rt().wake_tracker();
    if changed {
        crate::island::live::notify_reconfigured();
    }
}

/// 当用户从空闲/离开态恢复键鼠活动时即时唤醒挂起中的 Pulse 遥测线程（零 30 秒冷等）。
pub fn notify_activity_resumed() {
    let r = rt();
    let _c = r.control.lock();
    r.activity_seq.fetch_add(1, Ordering::Release);
    r.wake.notify_all();
}

#[inline]
pub(super) fn is_media_tracking_active_in(ctrl: &PulseControlState) -> bool {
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
fn fail_closed_startup_config() -> PulseCollectConfig {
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
pub(super) fn load_startup_config_from_db(db: &Db) -> PulseCollectConfig {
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
pub(super) fn patch_config_in_db_and_control<C>(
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
