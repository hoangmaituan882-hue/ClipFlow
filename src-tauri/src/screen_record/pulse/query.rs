use std::collections::{BTreeSet, HashMap};

use chrono::{Duration as ChronoDuration, Local};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use tauri::AppHandle;

use crate::error::AppResult;
use crate::state::state;
use crate::storage::screen_record as repo;

use super::*;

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
