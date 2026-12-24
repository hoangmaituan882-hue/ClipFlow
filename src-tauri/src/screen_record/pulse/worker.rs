use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use parking_lot::{Condvar, Mutex};
use rusqlite::{params, Connection, OptionalExtension};
use tauri::{AppHandle, Manager};

use crate::error::AppResult;
use crate::screen_record::pulse_sensors::{
    read_active_media, MediaObservation, NativeSensorReader, RawTelemetrySample,
};
use crate::state::state;
use crate::storage::now_ms;

use super::*;

/// 将内存缓冲中的 2 秒遥测与媒体样本在单次 SQLite 事务中批量落盘（查询/暂停/配置变更/退出前即时刷盘，保证零延迟可见）。
pub(super) fn flush_pending(app: &AppHandle) {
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
pub(super) fn wait_for_next_sample_or_stop(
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

fn is_pulse_ui_open(app: &AppHandle) -> bool {
    app.get_webview_window(crate::screen_record::WINDOW)
        .and_then(|w| w.is_visible().ok())
        .unwrap_or(false)
}

fn is_user_afk_or_locked() -> bool {
    if crate::platform::system_idle_ms() >= PULSE_AFK_IDLE_MS {
        return true;
    }
    crate::screen_record::rt().live.lock().current_stage == "away"
}

pub(super) fn sampler_loop(app: AppHandle) {
    let r = rt();
    let mut reader = NativeSensorReader::default();
    let mut seen_rev = u64::MAX;
    let mut last_tick: Option<Instant> = None;
    let mut last_prune: Option<Instant> = None;
    let mut in_afk = false;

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
                    in_afk = false;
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
                in_afk = false;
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

        // 用户离开/空闲超过 60 秒或锁屏时：即时刷盘、释放传感器句柄并暂停采样，实现 AFK 零 CPU / 零 SSD 唤醒
        let snap_act = r.activity_seq.load(Ordering::Acquire);
        if is_user_afk_or_locked() {
            if !in_afk {
                in_afk = true;
                flush_pending(&app);
                reader.reset();
                last_tick = None;
            }
            let stopped = {
                let mut c = r.control.lock();
                if !c.stop
                    && c.revision == snap_rev
                    && r.activity_seq.load(Ordering::Acquire) == snap_act
                {
                    let _ = r.wake.wait_for(&mut c, AFK_CHECK_INTERVAL);
                }
                c.stop
            };
            if stopped {
                flush_pending(&app);
                return;
            }
            continue;
        }
        in_afk = false;

        let target_period_ms = if is_pulse_ui_open(&app) {
            SAMPLE_PERIOD_MS
        } else {
            BACKGROUND_SAMPLE_PERIOD_MS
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
                    .clamp(500, 10_000) as i64
            })
            .unwrap_or(target_period_ms);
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

        // 在同一把 control 锁下等待下一个采样周期（UI 打开 2s / 关闭 6s；stop 或 revision 变化立刻返回，零丢失唤醒，B2）
        if wait_for_next_sample_or_stop(
            &r.control,
            &r.wake,
            snap_rev,
            Duration::from_millis(target_period_ms as u64),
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
