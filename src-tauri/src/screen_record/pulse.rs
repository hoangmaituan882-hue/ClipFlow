//! 时脉（Pulse Timeline）多轨遥测调度、SQLite 持久化与跨日区间降采样查询引擎。
//!
//! 关键工程特性：
//! - 独立 2 秒轻量后台线程（`pulse-telemetry`），Condvar 立即响应配置切换或退出；
//! - 睡眠/断档保护：步长超过 10 秒时自动重置 delta 传感器基线，防止唤醒后网络/CPU 出现尖峰；
//! - **缺失读数不记为 0**：写入 SQLite 及按桶降采样时均独立维护每项指标的 `Option<f64>` 与有效覆盖时长 `coverage_ms`，
//!   无有效样本的桶或关闭的指标严格返回 `None`。

use std::collections::{BTreeSet, HashMap};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use chrono::{Local, TimeZone};
use parking_lot::{Condvar, Mutex};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::error::AppResult;
use crate::events;
use crate::screen_record::pulse_sensors::{
    read_active_media, MediaObservation, NativeSensorReader, PulseCollectConfig, RawTelemetrySample,
};
use crate::state::state;
use crate::storage::now_ms;

const KV_COLLECT_CONFIG: &str = "pulse_collect_config_v1";
const SAMPLE_PERIOD_MS: i64 = 2_000;
const SLEEP_RESET_SECS: u64 = 10;
const MEDIA_MERGE_GAP_MS: i64 = 12_000;

struct PulseRuntime {
    stop: AtomicBool,
    cfg: Mutex<PulseCollectConfig>,
    revision: Mutex<u64>,
    wake: Condvar,
}

static PULSE_RT: OnceLock<PulseRuntime> = OnceLock::new();

fn rt() -> &'static PulseRuntime {
    PULSE_RT.get_or_init(|| PulseRuntime {
        stop: AtomicBool::new(false),
        cfg: Mutex::new(PulseCollectConfig::default()),
        revision: Mutex::new(0),
        wake: Condvar::new(),
    })
}

pub fn load_config_from_db(conn: &Connection) -> PulseCollectConfig {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM kv WHERE key = ?1",
            [KV_COLLECT_CONFIG],
            |r| r.get(0),
        )
        .optional()
        .ok()
        .flatten();
    raw.and_then(|s| serde_json::from_str::<PulseCollectConfig>(&s).ok())
        .unwrap_or_default()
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
    rt().cfg.lock().clone()
}

/// 供 `tracker_loop` 读取活动与空闲两项逐项采集开关（总开关关闭时均视为开启以不意外中断主屏幕时间；仅单项显式关闭才跳过）。
pub fn activity_and_idle_enabled() -> (bool, bool) {
    let c = rt().cfg.lock();
    (c.activity, c.idle)
}

pub fn set_config(app: &AppHandle, next: PulseCollectConfig) -> AppResult<PulseCollectConfig> {
    state(app).db.with(|c| save_config_to_db(c, &next))?;
    let r = rt();
    *r.cfg.lock() = next.clone();
    {
        let mut rev = r.revision.lock();
        *rev = rev.wrapping_add(1);
    }
    r.wake.notify_all();
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, ());
    Ok(next)
}

pub fn start(app: &AppHandle) {
    let initial = state(app)
        .db
        .with(|c| Ok(load_config_from_db(c)))
        .unwrap_or_default();
    let r = rt();
    *r.cfg.lock() = initial;
    let app = app.clone();
    let _ = std::thread::Builder::new()
        .name("pulse-telemetry".into())
        .spawn(move || sampler_loop(app));
}

pub fn shutdown() {
    let r = rt();
    r.stop.store(true, Ordering::SeqCst);
    r.wake.notify_all();
}

pub fn on_system_resume() {
    let r = rt();
    let mut rev = r.revision.lock();
    *rev = rev.wrapping_add(1);
    r.wake.notify_all();
}

fn sampler_loop(app: AppHandle) {
    let r = rt();
    let mut reader = NativeSensorReader::default();
    let mut seen_rev = u64::MAX;
    let mut last_tick: Option<Instant> = None;

    while !r.stop.load(Ordering::Relaxed) {
        let cfg = r.cfg.lock().clone();
        let cur_rev = *r.revision.lock();
        if cur_rev != seen_rev {
            reader.reset();
            seen_rev = cur_rev;
            last_tick = None;
        }

        if !cfg.any_hardware_enabled() {
            last_tick = None;
            let mut rev = r.revision.lock();
            if !r.stop.load(Ordering::Relaxed) && *rev == seen_rev {
                r.wake.wait(&mut rev);
            }
            continue;
        }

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

        let st = state(&app);
        let _ = st.db.with(|c| {
            insert_telemetry_sample(c, &sample)?;
            if let Some(m) = media.as_ref() {
                upsert_media_span(c, ts_ms.saturating_sub(period_ms), ts_ms, m)?;
            }
            Ok(())
        });

        // 阻塞等待下一个 2 秒周期（配置变更或关闭会立刻唤醒）
        let mut rev = r.revision.lock();
        if !r.stop.load(Ordering::Relaxed) && *rev == seen_rev {
            let _ = r.wake.wait_for(&mut rev, Duration::from_millis(SAMPLE_PERIOD_MS as u64));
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
    conn.execute(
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
        params![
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
        ],
    )?;
    Ok(())
}

pub fn upsert_media_span(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
    m: &MediaObservation,
) -> AppResult<()> {
    if end_ms <= start_ms {
        return Ok(());
    }
    let last: Option<(i64, i64, String, String, String)> = conn
        .query_row(
            "SELECT id, end_ms, title, artist, app_id
             FROM sr_media_spans
             ORDER BY end_ms DESC LIMIT 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()?;
    if let Some((id, prev_end, prev_title, prev_artist, prev_app)) = last {
        if prev_title == m.title
            && prev_artist == m.artist
            && prev_app == m.app_id
            && start_ms <= prev_end + MEDIA_MERGE_GAP_MS
            && end_ms >= prev_end
        {
            conn.execute(
                "UPDATE sr_media_spans SET end_ms = ?1 WHERE id = ?2",
                params![end_ms, id],
            )?;
            return Ok(());
        }
    }
    conn.execute(
        "INSERT INTO sr_media_spans (start_ms, end_ms, title, artist, album, app_id, playing)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            start_ms,
            end_ms,
            m.title,
            m.artist,
            m.album,
            m.app_id,
            if m.playing { 1 } else { 0 },
        ],
    )?;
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
    let end_ms = end_ms.max(start_ms + 1_000);
    let span_ms = end_ms - start_ms;
    let max_points = max_points.clamp(60, 1200);
    let bucket_ms = ((span_ms as f64 / max_points as f64).ceil() as i64).max(SAMPLE_PERIOD_MS);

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

    // 仅加载区间内涉及的应用档案（避免全表搬运）
    let mut app_ids: BTreeSet<i64> = BTreeSet::new();
    for a in &activities {
        if let Some(id) = a.app_id {
            app_ids.insert(id);
        }
    }
    let mut apps = Vec::with_capacity(app_ids.len());
    if !app_ids.is_empty() {
        let mut app_stmt = conn.prepare(
            "SELECT id, exe_key, display_name, icon_rel_path, dominant_color
             FROM sr_apps WHERE id = ?1",
        )?;
        for id in app_ids {
            if let Some(info) = app_stmt
                .query_row([id], |r| {
                    Ok(PulseAppInfo {
                        id: r.get(0)?,
                        exe_key: r.get(1)?,
                        display_name: r.get(2)?,
                        icon_rel_path: r.get(3)?,
                        dominant_color: r.get(4)?,
                    })
                })
                .optional()?
            {
                apps.push(info);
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

    // 3. 硬件/音频/供电遥测采样与无偏按桶降采样（缺失读数严格保持 None）
    let mut tel_stmt = conn.prepare(
        "SELECT ts_ms, period_ms, cpu_pct, mem_used_mb, mem_total_mb,
                gpu_name, gpu_pct, vram_used_mb, vram_total_mb,
                net_rx_mbps, net_tx_mbps, disk_read_mbps, disk_write_mbps,
                audio_out_pct, audio_in_pct, battery_pct, power_state
         FROM sr_telemetry_samples
         WHERE ts_ms >= ?1 AND ts_ms <= ?2
         ORDER BY ts_ms ASC",
    )?;
    let mut rows = tel_stmt.query(params![start_ms - SAMPLE_PERIOD_MS, end_ms + SAMPLE_PERIOD_MS])?;

    let mut gpu_name: Option<String> = None;
    let mut mem_total_mb: Option<f64> = None;
    let mut vram_total_mb: Option<f64> = None;
    let mut total_raw_samples: i64 = 0;

    let mut buckets: HashMap<i64, BucketAccum> = HashMap::new();
    let overview_bins_count: i64 = 180;
    let overview_step = (span_ms / overview_bins_count).max(1_000);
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
        total_raw_samples += 1;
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
        let b_end = b_start + bucket_ms;
        let weight = period as f64;

        let b = buckets.entry(idx).or_insert_with(|| BucketAccum {
            start_ms: b_start,
            end_ms: b_end,
            ..Default::default()
        });
        b.sample_ms += period;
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

        if ts >= start_ms && ts < end_ms {
            let oi = ((ts - start_ms) / overview_step).clamp(0, overview_bins_count - 1) as usize;
            if let Some(acc) = ov_cpu.get_mut(oi) {
                acc.add(cpu, weight);
            }
        }
    }

    let mut keys: Vec<i64> = buckets.keys().copied().collect();
    keys.sort_unstable();
    let samples: Vec<PulseMetricPoint> = keys
        .into_iter()
        .filter_map(|k| buckets.remove(&k).map(BucketAccum::finish))
        .collect();

    let overview: Vec<PulseOverviewBin> = (0..overview_bins_count as usize)
        .map(|i| {
            let s = start_ms + (i as i64) * overview_step;
            let e = (s + overview_step).min(end_ms);
            PulseOverviewBin {
                start_ms: s,
                end_ms: e,
                cpu_pct: ov_cpu[i].avg(),
                has_activity: ov_act[i],
            }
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

fn list_recorded_days(conn: &Connection) -> AppResult<Vec<String>> {
    let cutoff = now_ms() - 45 * 86_400_000;
    let mut days = BTreeSet::new();

    let mut s1 = conn.prepare(
        "SELECT DISTINCT CAST(start_ms / 3600000 AS INTEGER) * 3600000
         FROM sr_sessions WHERE start_ms >= ?1",
    )?;
    for ts in s1
        .query_map([cutoff], |r| r.get::<_, i64>(0))?
        .flatten()
    {
        if let Some(dt) = Local.timestamp_millis_opt(ts).single() {
            days.insert(dt.format("%Y-%m-%d").to_string());
        }
    }

    let mut s2 = conn.prepare(
        "SELECT DISTINCT CAST(ts_ms / 3600000 AS INTEGER) * 3600000
         FROM sr_telemetry_samples WHERE ts_ms >= ?1",
    )?;
    for ts in s2
        .query_map([cutoff], |r| r.get::<_, i64>(0))?
        .flatten()
    {
        if let Some(dt) = Local.timestamp_millis_opt(ts).single() {
            days.insert(dt.format("%Y-%m-%d").to_string());
        }
    }

    Ok(days.into_iter().collect())
}

pub fn query_range(
    app: &AppHandle,
    start_ms: i64,
    end_ms: i64,
    max_points: Option<usize>,
) -> AppResult<PulseRangeSnapshot> {
    let limit = max_points.unwrap_or(640);
    state(app)
        .db
        .with(|c| query_pulse_range(c, start_ms, end_ms, limit))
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
}
