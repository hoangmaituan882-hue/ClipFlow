use std::time::Instant;

use parking_lot::Mutex;
use rusqlite::Connection;
use serde::Serialize;
use tauri::AppHandle;

use crate::error::AppResult;
use crate::screen_record::privacy_guard;
use crate::state::state;
use crate::storage::{now_ms, Db};

use super::*;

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
pub(super) fn prune_telemetry_with_live_control(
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

pub(super) fn media_source_allowed_cached(conn: &Connection, app_id: &str) -> bool {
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
pub(super) fn media_source_allowed(conn: &Connection, app_id: &str) -> bool {
    let Some(entries) = load_non_capture_entries(conn) else {
        return false;
    };
    media_source_allowed_against(app_id, &entries)
}
