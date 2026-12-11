//! 键盘记录与鼠标物理里程 SQLite 聚合读写层。
//!
//! 隐私设计：全部表仅存储「日期 / 小时 / 软件 / 键位」维度的聚合次数，
//! 绝不保存任何击键时间序列或明文内容，物理上无法还原输入文本。

use std::collections::{BTreeMap, HashMap};

use chrono::{Datelike, Duration, Local, NaiveDate};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};

use crate::error::AppResult;

#[derive(Clone, Debug, Default)]
pub struct HourlyAppDelta {
    pub app_name: String,
    pub app_icon: Option<String>,
    pub keystrokes: i64,
    pub mouse_counts: f64,
    pub left_clicks: i64,
    pub right_clicks: i64,
    pub middle_clicks: i64,
    pub scroll_ticks: i64,
    pub active_secs: i64,
}

#[derive(Clone, Debug, Default)]
pub struct InputFlushBatch {
    /// `(day, hour, app_id)` -> 统计增量
    pub hourly: HashMap<(String, i32, String), HourlyAppDelta>,
    /// `(day, hour, app_id, key_code)` -> 次数增量
    pub keys: HashMap<(String, i32, String, String), i64>,
    /// `(day, app_id, combo)` -> 组合键次数增量
    pub combos: HashMap<(String, String, String), i64>,
    /// `(day, bucket_ms)` -> 按键驻留时长分布增量
    pub dwells: HashMap<(String, i32), i64>,
}

impl InputFlushBatch {
    pub fn is_empty(&self) -> bool {
        self.hourly.is_empty()
            && self.keys.is_empty()
            && self.combos.is_empty()
            && self.dwells.is_empty()
    }
}

/// 将内存积累的增量批量事务化写入 SQLite（单事务毫秒级落盘）。
pub fn flush_batch(conn: &mut Connection, batch: &InputFlushBatch) -> AppResult<()> {
    if batch.is_empty() {
        return Ok(());
    }
    let tx = conn.transaction()?;

    {
        let mut stmt = tx.prepare_cached(
            "INSERT INTO input_hourly_stats (
                day, hour, app_id, app_name, app_icon,
                keystrokes, mouse_counts, left_clicks, right_clicks, middle_clicks, scroll_ticks, active_secs
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
            ON CONFLICT(day, hour, app_id) DO UPDATE SET
                app_name      = CASE WHEN excluded.app_name != '' THEN excluded.app_name ELSE input_hourly_stats.app_name END,
                app_icon      = COALESCE(excluded.app_icon, input_hourly_stats.app_icon),
                keystrokes    = input_hourly_stats.keystrokes + excluded.keystrokes,
                mouse_counts  = input_hourly_stats.mouse_counts + excluded.mouse_counts,
                left_clicks   = input_hourly_stats.left_clicks + excluded.left_clicks,
                right_clicks  = input_hourly_stats.right_clicks + excluded.right_clicks,
                middle_clicks = input_hourly_stats.middle_clicks + excluded.middle_clicks,
                scroll_ticks  = input_hourly_stats.scroll_ticks + excluded.scroll_ticks,
                active_secs   = MIN(3600, input_hourly_stats.active_secs + excluded.active_secs)",
        )?;
        for ((day, hour, app_id), d) in &batch.hourly {
            stmt.execute(params![
                day,
                hour,
                app_id,
                d.app_name,
                d.app_icon,
                d.keystrokes,
                d.mouse_counts,
                d.left_clicks,
                d.right_clicks,
                d.middle_clicks,
                d.scroll_ticks,
                d.active_secs,
            ])?;
        }
    }

    {
        let mut stmt = tx.prepare_cached(
            "INSERT INTO input_key_hourly (day, hour, app_id, key_code, count)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(day, hour, app_id, key_code) DO UPDATE SET
                 count = input_key_hourly.count + excluded.count",
        )?;
        for ((day, hour, app_id, key_code), count) in &batch.keys {
            if *count > 0 {
                stmt.execute(params![day, hour, app_id, key_code, count])?;
            }
        }
    }

    {
        let mut stmt = tx.prepare_cached(
            "INSERT INTO input_combo_daily (day, app_id, combo, count)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(day, app_id, combo) DO UPDATE SET
                 count = input_combo_daily.count + excluded.count",
        )?;
        for ((day, app_id, combo), count) in &batch.combos {
            if *count > 0 {
                stmt.execute(params![day, app_id, combo, count])?;
            }
        }
    }

    {
        let mut stmt = tx.prepare_cached(
            "INSERT INTO input_dwell_daily (day, bucket_ms, count)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(day, bucket_ms) DO UPDATE SET
                 count = input_dwell_daily.count + excluded.count",
        )?;
        for ((day, bucket_ms), count) in &batch.dwells {
            if *count > 0 {
                stmt.execute(params![day, bucket_ms, count])?;
            }
        }
    }

    tx.commit()?;
    Ok(())
}

// ───────────────────────── 前端可视化报告查询 DTO ─────────────────────────

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputReportQuery {
    /// `day` | `week` | `month` | `all`
    pub range: String,
    /// 锚点本地日期 `YYYY-MM-DD`（空则默认今天）
    pub anchor_day: Option<String>,
    /// 按某个软件过滤（为空表示全部软件）
    pub app_id: Option<String>,
    /// 范围刷选起点（`day` 时为小时 `"00"`..`"23"`；其他范围为日期 `"YYYY-MM-DD"`）
    pub brush_start: Option<String>,
    /// 范围刷选终点
    pub brush_end: Option<String>,
    /// 鼠标物理 DPI（用于计算物理手腕移动距离米数）
    pub mouse_dpi: Option<u32>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InputTimelineBucket {
    pub id: String,
    pub label: String,
    pub keystrokes: i64,
    pub mouse_meters: f64,
    pub clicks: i64,
    pub active_secs: i64,
    pub top_app_name: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyAppShare {
    pub app_id: String,
    pub app_name: String,
    pub count: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InputKeyStat {
    pub key_code: String,
    pub count: i64,
    pub top_apps: Vec<KeyAppShare>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InputAppStat {
    pub app_id: String,
    pub app_name: String,
    pub app_icon: Option<String>,
    pub keystrokes: i64,
    pub mouse_meters: f64,
    pub left_clicks: i64,
    pub right_clicks: i64,
    pub scroll_ticks: i64,
    pub active_secs: i64,
    pub top_keys: Vec<(String, i64)>,
    /// 8 段迷你节奏 sparkline（用于列表内嵌直方微图）
    pub sparkline: Vec<i64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InputComboStat {
    pub combo: String,
    pub count: i64,
    pub top_app_name: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InputHourClockCell {
    pub hour: i32,
    pub keystrokes: i64,
    pub mouse_meters: f64,
    pub clicks: i64,
    pub active_secs: i64,
    pub top_app_name: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InputDwellBucket {
    pub bucket_ms: i32,
    pub count: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WeeklyDayStack {
    pub day: String,
    pub weekday_idx: u32, // 0=Mon..6=Sun
    pub total_keys: i64,
    pub top1_keys: i64,
    pub top2_keys: i64,
    pub other_keys: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarHeatCell {
    pub day: String,
    pub keystrokes: i64,
    pub mouse_meters: f64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InputReport {
    pub range: String,
    pub start_day: String,
    pub end_day: String,
    pub mouse_dpi: u32,
    pub total_keystrokes: i64,
    pub prev_keystrokes: i64,
    pub total_mouse_meters: f64,
    pub prev_mouse_meters: f64,
    pub total_left_clicks: i64,
    pub total_right_clicks: i64,
    pub total_middle_clicks: i64,
    pub total_scroll_ticks: i64,
    pub total_active_secs: i64,
    pub peak_hour: Option<i32>,
    pub peak_hour_keys: i64,
    pub streak_days: i32,
    pub best_day: Option<(String, i64)>,
    pub all_time_keystrokes: i64,
    pub all_time_mouse_meters: f64,
    pub backspace_count: i64,
    pub combo_total: i64,
    pub timeline: Vec<InputTimelineBucket>,
    pub hourly_clock: Vec<InputHourClockCell>,
    pub keys: Vec<InputKeyStat>,
    pub apps: Vec<InputAppStat>,
    pub combos: Vec<InputComboStat>,
    pub dwell_buckets: Vec<InputDwellBucket>,
    pub tap_count: i64,
    pub hold_count: i64,
    pub median_dwell_ms: i32,
    pub weekly_stack: Vec<WeeklyDayStack>,
    pub weekly_stack_labels: [String; 2],
    pub calendar_days: Vec<CalendarHeatCell>,
}

#[inline]
fn counts_to_meters(mouse_counts: f64, dpi: u32) -> f64 {
    let d = f64::from(dpi.clamp(200, 12000));
    (mouse_counts / d) * 0.0254
}

fn parse_day_or_today(raw: Option<&str>) -> NaiveDate {
    raw.and_then(|s| NaiveDate::parse_from_str(s.trim(), "%Y-%m-%d").ok())
        .unwrap_or_else(|| Local::now().date_naive())
}

fn resolve_window(range: &str, anchor: NaiveDate, conn: &Connection) -> (NaiveDate, NaiveDate, NaiveDate, NaiveDate) {
    match range {
        "week" => {
            // 当前所在自然周（周一至周日）
            let offset = i64::from(anchor.weekday().num_days_from_monday());
            let start = anchor - Duration::days(offset);
            let end = start + Duration::days(6);
            let prev_start = start - Duration::days(7);
            let prev_end = start - Duration::days(1);
            (start, end, prev_start, prev_end)
        }
        "month" => {
            let start = NaiveDate::from_ymd_opt(anchor.year(), anchor.month(), 1).unwrap_or(anchor);
            let next_month = if anchor.month() == 12 {
                NaiveDate::from_ymd_opt(anchor.year() + 1, 1, 1)
            } else {
                NaiveDate::from_ymd_opt(anchor.year(), anchor.month() + 1, 1)
            }
            .unwrap_or(anchor + Duration::days(30));
            let end = next_month - Duration::days(1);
            let prev_end = start - Duration::days(1);
            let prev_start = NaiveDate::from_ymd_opt(prev_end.year(), prev_end.month(), 1).unwrap_or(prev_end);
            (start, end, prev_start, prev_end)
        }
        "all" => {
            let earliest: Option<String> = conn
                .query_row("SELECT MIN(day) FROM input_hourly_stats", [], |r| r.get(0))
                .ok()
                .flatten();
            let start = earliest
                .as_deref()
                .and_then(|s| NaiveDate::parse_from_str(s, "%Y-%m-%d").ok())
                .unwrap_or(anchor - Duration::days(29));
            let end = anchor;
            (start, end, start, start)
        }
        _ => {
            let prev = anchor - Duration::days(1);
            (anchor, anchor, prev, prev)
        }
    }
}

pub fn query_today_summary(conn: &Connection, dpi: u32) -> AppResult<(i64, f64)> {
    let today = Local::now().date_naive().format("%Y-%m-%d").to_string();
    let (keys, counts): (i64, f64) = conn.query_row(
        "SELECT COALESCE(SUM(keystrokes), 0), COALESCE(SUM(mouse_counts), 0.0)
         FROM input_hourly_stats WHERE day = ?1",
        params![today],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    Ok((keys, counts_to_meters(counts, dpi)))
}

pub fn clear_all(conn: &mut Connection) -> AppResult<()> {
    let tx = conn.transaction()?;
    tx.execute_batch(
        "DELETE FROM input_hourly_stats;
         DELETE FROM input_key_hourly;
         DELETE FROM input_combo_daily;
         DELETE FROM input_dwell_daily;",
    )?;
    tx.commit()?;
    Ok(())
}

/// 按用户配置的保留天数自动清理过期统计记录（`retention_days == 0` 表示永久保留）。
pub fn prune_older_than(conn: &mut Connection, retention_days: u32) -> AppResult<usize> {
    if retention_days == 0 {
        return Ok(0);
    }
    let cutoff = (Local::now().date_naive() - Duration::days(i64::from(retention_days)))
        .format("%Y-%m-%d")
        .to_string();
    let tx = conn.transaction()?;
    let mut removed = 0usize;
    for sql in [
        "DELETE FROM input_hourly_stats WHERE day < ?1",
        "DELETE FROM input_key_hourly WHERE day < ?1",
        "DELETE FROM input_combo_daily WHERE day < ?1",
        "DELETE FROM input_dwell_daily WHERE day < ?1",
    ] {
        removed += tx.execute(sql, params![&cutoff])?;
    }
    tx.commit()?;
    Ok(removed)
}

pub fn query_report(conn: &Connection, q: &InputReportQuery) -> AppResult<InputReport> {
    let range = match q.range.as_str() {
        "week" | "month" | "all" => q.range.as_str(),
        _ => "day",
    };
    let dpi = q.mouse_dpi.unwrap_or(800).clamp(200, 12000);
    let anchor = parse_day_or_today(q.anchor_day.as_deref());
    let (start_date, end_date, prev_start, prev_end) = resolve_window(range, anchor, conn);
    let start_day = start_date.format("%Y-%m-%d").to_string();
    let end_day = end_date.format("%Y-%m-%d").to_string();
    let prev_start_str = prev_start.format("%Y-%m-%d").to_string();
    let prev_end_str = prev_end.format("%Y-%m-%d").to_string();
    let app_filter = q
        .app_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    // 1. 拉取当前时间窗口内的所有小时明细（通常几十到几百行，单次扫描毫秒级完成全部分组计算）
    struct Row {
        day: String,
        hour: i32,
        app_id: String,
        app_name: String,
        app_icon: Option<String>,
        keystrokes: i64,
        mouse_counts: f64,
        left_clicks: i64,
        right_clicks: i64,
        middle_clicks: i64,
        scroll_ticks: i64,
        active_secs: i64,
    }
    let mut rows = Vec::new();
    {
        let mut stmt = conn.prepare(
            "SELECT day, hour, app_id, app_name, app_icon,
                    keystrokes, mouse_counts, left_clicks, right_clicks, middle_clicks, scroll_ticks, active_secs
             FROM input_hourly_stats
             WHERE day >= ?1 AND day <= ?2
               AND (?3 IS NULL OR app_id = ?3)",
        )?;
        let iter = stmt.query_map(params![&start_day, &end_day, app_filter], |r| {
            Ok(Row {
                day: r.get(0)?,
                hour: r.get(1)?,
                app_id: r.get(2)?,
                app_name: r.get(3)?,
                app_icon: r.get(4)?,
                keystrokes: r.get(5)?,
                mouse_counts: r.get(6)?,
                left_clicks: r.get(7)?,
                right_clicks: r.get(8)?,
                middle_clicks: r.get(9)?,
                scroll_ticks: r.get(10)?,
                active_secs: r.get(11)?,
            })
        })?;
        for r in iter {
            rows.push(r?);
        }
    }

    // 2. 对比上一周期汇总
    let (prev_keystrokes, prev_mouse_counts): (i64, f64) = if range == "all" {
        (0, 0.0)
    } else {
        conn.query_row(
            "SELECT COALESCE(SUM(keystrokes), 0), COALESCE(SUM(mouse_counts), 0.0)
             FROM input_hourly_stats
             WHERE day >= ?1 AND day <= ?2
               AND (?3 IS NULL OR app_id = ?3)",
            params![&prev_start_str, &prev_end_str, app_filter],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?
    };

    // 3. 24 小时节律钟表聚合 + 时间轴桶聚合 + 软件汇总
    let mut clock_map: Vec<(i64, f64, i64, i64, HashMap<String, i64>)> =
        (0..24).map(|_| (0, 0.0, 0, 0, HashMap::new())).collect();
    let mut timeline_map: BTreeMap<String, (i64, f64, i64, i64, HashMap<String, i64>)> = BTreeMap::new();
    let mut app_agg: HashMap<String, (String, Option<String>, i64, f64, i64, i64, i64, i64, [i64; 8])> =
        HashMap::new();

    // 预填充时间轴空桶，保证图表横轴连续整齐
    if range == "day" {
        for h in 0..24 {
            timeline_map.insert(format!("{h:02}"), (0, 0.0, 0, 0, HashMap::new()));
        }
    } else {
        let span_days = (end_date - start_date).num_days().max(0);
        if span_days <= 62 {
            let mut cur = start_date;
            while cur <= end_date {
                timeline_map.insert(cur.format("%Y-%m-%d").to_string(), (0, 0.0, 0, 0, HashMap::new()));
                cur += Duration::days(1);
            }
        }
    }

    let total_span_days = ((end_date - start_date).num_days() + 1).max(1);

    let mut total_keystrokes = 0i64;
    let mut total_mouse_counts = 0.0f64;
    let mut total_left_clicks = 0i64;
    let mut total_right_clicks = 0i64;
    let mut total_middle_clicks = 0i64;
    let mut total_scroll_ticks = 0i64;
    let mut total_active_secs = 0i64;

    // 刷选范围判定（空表示全选）
    let brush_s = q.brush_start.as_deref().filter(|s| !s.is_empty());
    let brush_e = q.brush_end.as_deref().filter(|s| !s.is_empty());
    let in_brush = |day: &str, hour: i32| -> bool {
        let Some(bs) = brush_s else { return true };
        let Some(be) = brush_e else { return true };
        if range == "day" {
            let h_key = format!("{hour:02}");
            h_key.as_str() >= bs && h_key.as_str() <= be
        } else {
            day >= bs && day <= be
        }
    };

    // 为了让总览数字随刷选区间联动：如果存在刷选，核心 KPI / 键位热力图统计刷选区间，时间轴保留全貌！
    let mut app_names: HashMap<String, String> = HashMap::new();

    for r in &rows {
        let display_name = if r.app_name.is_empty() {
            r.app_id.clone()
        } else {
            r.app_name.clone()
        };
        app_names.entry(r.app_id.clone()).or_insert_with(|| display_name.clone());

        let clicks = r.left_clicks + r.right_clicks + r.middle_clicks;
        let bucket_id = if range == "day" {
            format!("{:02}", r.hour.clamp(0, 23))
        } else {
            r.day.clone()
        };
        let tl = timeline_map
            .entry(bucket_id)
            .or_insert_with(|| (0, 0.0, 0, 0, HashMap::new()));
        tl.0 += r.keystrokes;
        tl.1 += r.mouse_counts;
        tl.2 += clicks;
        tl.3 += r.active_secs;
        *tl.4.entry(display_name.clone()).or_default() += r.keystrokes;

        if !in_brush(&r.day, r.hour) {
            continue;
        }

        total_keystrokes += r.keystrokes;
        total_mouse_counts += r.mouse_counts;
        total_left_clicks += r.left_clicks;
        total_right_clicks += r.right_clicks;
        total_middle_clicks += r.middle_clicks;
        total_scroll_ticks += r.scroll_ticks;
        total_active_secs += r.active_secs;

        let h_idx = r.hour.clamp(0, 23) as usize;
        let cell = &mut clock_map[h_idx];
        cell.0 += r.keystrokes;
        cell.1 += r.mouse_counts;
        cell.2 += clicks;
        cell.3 += r.active_secs;
        *cell.4.entry(display_name.clone()).or_default() += r.keystrokes;

        let spark_idx = if range == "day" {
            ((r.hour.clamp(0, 23) * 8) / 24) as usize
        } else {
            let d = NaiveDate::parse_from_str(&r.day, "%Y-%m-%d").unwrap_or(start_date);
            let offset = (d - start_date).num_days().clamp(0, total_span_days - 1);
            ((offset * 8) / total_span_days).clamp(0, 7) as usize
        };
        let entry = app_agg.entry(r.app_id.clone()).or_insert_with(|| {
            (display_name.clone(), r.app_icon.clone(), 0, 0.0, 0, 0, 0, 0, [0; 8])
        });
        if entry.1.is_none() && r.app_icon.is_some() {
            entry.1 = r.app_icon.clone();
        }
        entry.2 += r.keystrokes;
        entry.3 += r.mouse_counts;
        entry.4 += r.left_clicks;
        entry.5 += r.right_clicks;
        entry.6 += r.scroll_ticks;
        entry.7 += r.active_secs;
        entry.8[spark_idx] += r.keystrokes + clicks;
    }

    // 4. 组装 24h 节律时钟与高峰小时
    let mut peak_hour: Option<i32> = None;
    let mut peak_hour_keys = 0i64;
    let hourly_clock: Vec<InputHourClockCell> = clock_map
        .into_iter()
        .enumerate()
        .map(|(h, (ks, mc, clicks, active, by_app))| {
            if ks > peak_hour_keys {
                peak_hour_keys = ks;
                peak_hour = Some(h as i32);
            }
            let top_app_name = by_app
                .into_iter()
                .max_by_key(|(_, c)| *c)
                .map(|(name, _)| name)
                .unwrap_or_default();
            InputHourClockCell {
                hour: h as i32,
                keystrokes: ks,
                mouse_meters: counts_to_meters(mc, dpi),
                clicks,
                active_secs: active,
                top_app_name,
            }
        })
        .collect();

    let timeline: Vec<InputTimelineBucket> = timeline_map
        .into_iter()
        .map(|(id, (ks, mc, clicks, active, by_app))| {
            let label = if range == "day" {
                format!("{id}:00")
            } else {
                id.get(5..).unwrap_or(&id).to_string()
            };
            let top_app_name = by_app
                .into_iter()
                .max_by_key(|(_, c)| *c)
                .map(|(name, _)| name)
                .unwrap_or_default();
            InputTimelineBucket {
                id,
                label,
                keystrokes: ks,
                mouse_meters: counts_to_meters(mc, dpi),
                clicks,
                active_secs: active,
                top_app_name,
            }
        })
        .collect();

    // 5. 键位频次（带刷选区间 + 每个键的 Top 3 软件分布 + 每个软件的 Top 3 高频键）
    let mut key_totals: HashMap<String, i64> = HashMap::new();
    let mut key_by_app: HashMap<String, HashMap<String, i64>> = HashMap::new();
    let mut app_top_keys_map: HashMap<String, HashMap<String, i64>> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT day, hour, app_id, key_code, count
             FROM input_key_hourly
             WHERE day >= ?1 AND day <= ?2
               AND (?3 IS NULL OR app_id = ?3)",
        )?;
        let iter = stmt.query_map(params![&start_day, &end_day, app_filter], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i32>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, i64>(4)?,
            ))
        })?;
        for item in iter {
            let (day, hour, aid, key_code, cnt) = item?;
            if !in_brush(&day, hour) {
                continue;
            }
            *key_totals.entry(key_code.clone()).or_default() += cnt;
            *key_by_app
                .entry(key_code.clone())
                .or_default()
                .entry(aid.clone())
                .or_default() += cnt;
            *app_top_keys_map
                .entry(aid)
                .or_default()
                .entry(key_code)
                .or_default() += cnt;
        }
    }

    let backspace_count = key_totals.get("Backspace").copied().unwrap_or(0);
    let mut keys: Vec<InputKeyStat> = key_totals
        .into_iter()
        .map(|(key_code, count)| {
            let mut app_list: Vec<KeyAppShare> = key_by_app
                .remove(&key_code)
                .unwrap_or_default()
                .into_iter()
                .map(|(aid, c)| KeyAppShare {
                    app_name: app_names.get(&aid).cloned().unwrap_or_else(|| aid.clone()),
                    app_id: aid,
                    count: c,
                })
                .collect();
            app_list.sort_by(|a, b| b.count.cmp(&a.count));
            app_list.truncate(5);
            InputKeyStat {
                key_code,
                count,
                top_apps: app_list,
            }
        })
        .collect();
    keys.sort_by(|a, b| b.count.cmp(&a.count));

    // 6. 软件输入排行（附带每个软件的 Top 3 键位与 8 格 sparkline）
    let mut apps: Vec<InputAppStat> = app_agg
        .into_iter()
        .map(|(aid, (name, icon, ks, mc, lc, rc, st, active, spark))| {
            let mut klist: Vec<(String, i64)> = app_top_keys_map
                .remove(&aid)
                .unwrap_or_default()
                .into_iter()
                .collect();
            klist.sort_by(|a, b| b.1.cmp(&a.1));
            klist.truncate(4);
            InputAppStat {
                app_id: aid,
                app_name: name,
                app_icon: icon,
                keystrokes: ks,
                mouse_meters: counts_to_meters(mc, dpi),
                left_clicks: lc,
                right_clicks: rc,
                scroll_ticks: st,
                active_secs: active,
                top_keys: klist,
                sparkline: spark.to_vec(),
            }
        })
        .collect();
    apps.sort_by(|a, b| {
        b.keystrokes
            .cmp(&a.keystrokes)
            .then_with(|| (b.left_clicks + b.right_clicks).cmp(&(a.left_clicks + a.right_clicks)))
    });

    // 7. 高频快捷键组合排行
    let (combo_start, combo_end) = if range != "day" {
        (
            brush_s.unwrap_or(&start_day).to_string(),
            brush_e.unwrap_or(&end_day).to_string(),
        )
    } else {
        (start_day.clone(), end_day.clone())
    };
    let mut combo_totals: HashMap<String, (i64, HashMap<String, i64>)> = HashMap::new();
    let mut combo_total = 0i64;
    {
        let mut stmt = conn.prepare(
            "SELECT app_id, combo, SUM(count)
             FROM input_combo_daily
             WHERE day >= ?1 AND day <= ?2
               AND (?3 IS NULL OR app_id = ?3)
             GROUP BY app_id, combo",
        )?;
        let iter = stmt.query_map(params![&combo_start, &combo_end, app_filter], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?))
        })?;
        for row in iter {
            let (aid, combo, cnt) = row?;
            combo_total += cnt;
            let entry = combo_totals.entry(combo).or_insert_with(|| (0, HashMap::new()));
            entry.0 += cnt;
            let name = app_names.get(&aid).cloned().unwrap_or(aid);
            *entry.1.entry(name).or_default() += cnt;
        }
    }
    let mut combos: Vec<InputComboStat> = combo_totals
        .into_iter()
        .map(|(combo, (count, by_app))| {
            let top_app_name = by_app
                .into_iter()
                .max_by_key(|(_, c)| *c)
                .map(|(n, _)| n)
                .unwrap_or_default();
            InputComboStat {
                combo,
                count,
                top_app_name,
            }
        })
        .collect();
    combos.sort_by(|a, b| b.count.cmp(&a.count));
    combos.truncate(16);

    // 8. 按压节奏分布（Tap < 220ms vs Hold >= 220ms + 20ms 步进点阵直方图，呼应参考图 4）
    let mut dwell_map: BTreeMap<i32, i64> = (0..30).map(|i| (i * 20, 0)).collect();
    {
        let mut stmt = conn.prepare(
            "SELECT bucket_ms, SUM(count)
             FROM input_dwell_daily
             WHERE day >= ?1 AND day <= ?2
             GROUP BY bucket_ms",
        )?;
        let iter = stmt.query_map(params![&combo_start, &combo_end], |r| {
            Ok((r.get::<_, i32>(0)?, r.get::<_, i64>(1)?))
        })?;
        for row in iter {
            let (b, c) = row?;
            let clamped = (b / 20 * 20).clamp(0, 580);
            *dwell_map.entry(clamped).or_default() += c;
        }
    }
    let mut tap_count = 0i64;
    let mut hold_count = 0i64;
    let mut dwell_total = 0i64;
    let dwell_buckets: Vec<InputDwellBucket> = dwell_map
        .into_iter()
        .map(|(bucket_ms, count)| {
            dwell_total += count;
            if bucket_ms < 220 {
                tap_count += count;
            } else {
                hold_count += count;
            }
            InputDwellBucket { bucket_ms, count }
        })
        .collect();
    let mut median_dwell_ms = 0i32;
    if dwell_total > 0 {
        let half = dwell_total / 2;
        let mut acc = 0i64;
        for b in &dwell_buckets {
            acc += b.count;
            if acc >= half {
                median_dwell_ms = b.bucket_ms + 10;
                break;
            }
        }
    }

    // 9. 本周（M..S）堆叠柱状图（按 Top 2 应用 + 其他，呼应参考图 3 左下角）
    let week_offset = i64::from(anchor.weekday().num_days_from_monday());
    let wk_start = anchor - Duration::days(week_offset);
    let wk_end = wk_start + Duration::days(6);
    let wk_start_str = wk_start.format("%Y-%m-%d").to_string();
    let wk_end_str = wk_end.format("%Y-%m-%d").to_string();
    let mut wk_app_totals: HashMap<String, (String, i64)> = HashMap::new();
    let mut wk_day_app: HashMap<(String, String), i64> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT day, app_id, MAX(app_name), SUM(keystrokes)
             FROM input_hourly_stats
             WHERE day >= ?1 AND day <= ?2
             GROUP BY day, app_id",
        )?;
        let iter = stmt.query_map(params![&wk_start_str, &wk_end_str], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
            ))
        })?;
        for row in iter {
            let (d, aid, aname, ks) = row?;
            let display = if aname.is_empty() { aid.clone() } else { aname };
            let entry = wk_app_totals.entry(aid.clone()).or_insert_with(|| (display, 0));
            entry.1 += ks;
            *wk_day_app.entry((d, aid)).or_default() += ks;
        }
    }
    let mut wk_ranked: Vec<(String, String, i64)> = wk_app_totals
        .into_iter()
        .map(|(aid, (name, ks))| (aid, name, ks))
        .collect();
    wk_ranked.sort_by(|a, b| b.2.cmp(&a.2));
    let top1_id = wk_ranked.first().map(|x| x.0.clone()).unwrap_or_default();
    let top2_id = wk_ranked.get(1).map(|x| x.0.clone()).unwrap_or_default();
    let weekly_stack_labels = [
        wk_ranked.first().map(|x| x.1.clone()).unwrap_or_default(),
        wk_ranked.get(1).map(|x| x.1.clone()).unwrap_or_default(),
    ];
    let mut weekly_stack = Vec::with_capacity(7);
    for i in 0..7u32 {
        let d = (wk_start + Duration::days(i64::from(i)))
            .format("%Y-%m-%d")
            .to_string();
        let mut total_k = 0i64;
        let mut t1 = 0i64;
        let mut t2 = 0i64;
        for ((row_d, aid), ks) in &wk_day_app {
            if row_d == &d {
                total_k += *ks;
                if !top1_id.is_empty() && aid == &top1_id {
                    t1 += *ks;
                } else if !top2_id.is_empty() && aid == &top2_id {
                    t2 += *ks;
                }
            }
        }
        weekly_stack.push(WeeklyDayStack {
            day: d,
            weekday_idx: i,
            total_keys: total_k,
            top1_keys: t1,
            top2_keys: t2,
            other_keys: (total_k - t1 - t2).max(0),
        });
    }

    // 10. 长期积累：近 18 周（126 天）日历热力矩阵 + 连续活跃天数 Streak + 历史总计/单日最高
    let today = Local::now().date_naive();
    let cal_start = today - Duration::days(125);
    let cal_start_str = cal_start.format("%Y-%m-%d").to_string();
    let mut cal_map: HashMap<String, (i64, f64)> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT day, SUM(keystrokes), SUM(mouse_counts)
             FROM input_hourly_stats
             WHERE day >= ?1
             GROUP BY day",
        )?;
        let iter = stmt.query_map(params![&cal_start_str], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, f64>(2)?))
        })?;
        for row in iter {
            let (d, ks, mc) = row?;
            cal_map.insert(d, (ks, mc));
        }
    }
    let mut calendar_days = Vec::with_capacity(126);
    let mut cur = cal_start;
    while cur <= today {
        let key = cur.format("%Y-%m-%d").to_string();
        let (ks, mc) = cal_map.get(&key).copied().unwrap_or((0, 0.0));
        calendar_days.push(CalendarHeatCell {
            day: key,
            keystrokes: ks,
            mouse_meters: counts_to_meters(mc, dpi),
        });
        cur += Duration::days(1);
    }

    // 计算连续活跃天数（从今天或昨天起往前推）
    let mut streak_days = 0i32;
    let mut probe = today;
    if cal_map.get(&probe.format("%Y-%m-%d").to_string()).map(|x| x.0).unwrap_or(0) == 0 {
        probe -= Duration::days(1);
    }
    while cal_map
        .get(&probe.format("%Y-%m-%d").to_string())
        .map(|x| x.0)
        .unwrap_or(0)
        > 0
    {
        streak_days += 1;
        probe -= Duration::days(1);
    }

    let (all_time_keystrokes, all_time_counts): (i64, f64) = conn.query_row(
        "SELECT COALESCE(SUM(keystrokes), 0), COALESCE(SUM(mouse_counts), 0.0) FROM input_hourly_stats",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let best_day: Option<(String, i64)> = conn
        .query_row(
            "SELECT day, SUM(keystrokes) AS total
             FROM input_hourly_stats
             GROUP BY day
             ORDER BY total DESC
             LIMIT 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .ok();

    Ok(InputReport {
        range: range.to_string(),
        start_day,
        end_day,
        mouse_dpi: dpi,
        total_keystrokes,
        prev_keystrokes,
        total_mouse_meters: counts_to_meters(total_mouse_counts, dpi),
        prev_mouse_meters: counts_to_meters(prev_mouse_counts, dpi),
        total_left_clicks,
        total_right_clicks,
        total_middle_clicks,
        total_scroll_ticks,
        total_active_secs,
        peak_hour,
        peak_hour_keys,
        streak_days,
        best_day,
        all_time_keystrokes,
        all_time_mouse_meters: counts_to_meters(all_time_counts, dpi),
        backspace_count,
        combo_total,
        timeline,
        hourly_clock,
        keys,
        apps,
        combos,
        dwell_buckets,
        tap_count,
        hold_count,
        median_dwell_ms,
        weekly_stack,
        weekly_stack_labels,
        calendar_days,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::Db;

    #[test]
    fn flush_and_query_report_aggregates_keys_apps_combos_and_brush() {
        let db = Db::open_in_memory().unwrap();
        let mut batch = InputFlushBatch::default();
        batch.hourly.insert(
            ("2026-12-09".into(), 10, "code.exe".into()),
            HourlyAppDelta {
                app_name: "VS Code".into(),
                app_icon: None,
                keystrokes: 120,
                mouse_counts: 8000.0, // at 800 DPI = 10 inches = 0.254 m
                left_clicks: 15,
                right_clicks: 2,
                middle_clicks: 0,
                scroll_ticks: 30,
                active_secs: 600,
            },
        );
        batch.hourly.insert(
            ("2026-12-09".into(), 14, "chrome.exe".into()),
            HourlyAppDelta {
                app_name: "Chrome".into(),
                app_icon: None,
                keystrokes: 40,
                mouse_counts: 16000.0,
                left_clicks: 20,
                right_clicks: 1,
                middle_clicks: 0,
                scroll_ticks: 50,
                active_secs: 300,
            },
        );
        batch
            .keys
            .insert(("2026-12-09".into(), 10, "code.exe".into(), "Space".into()), 45);
        batch
            .keys
            .insert(("2026-12-09".into(), 14, "chrome.exe".into(), "Space".into()), 12);
        batch
            .combos
            .insert(("2026-12-09".into(), "code.exe".into(), "Ctrl+C".into()), 9);
        batch.dwells.insert(("2026-12-09".into(), 80), 80);
        batch.dwells.insert(("2026-12-09".into(), 300), 20);

        db.with(|c| flush_batch(c, &batch)).unwrap();

        let report = db
            .with(|c| {
                query_report(
                    c,
                    &InputReportQuery {
                        range: "day".into(),
                        anchor_day: Some("2026-12-09".into()),
                        app_id: None,
                        brush_start: None,
                        brush_end: None,
                        mouse_dpi: Some(800),
                    },
                )
            })
            .unwrap();

        assert_eq!(report.total_keystrokes, 160);
        assert!((report.total_mouse_meters - 0.762).abs() < 1e-4);
        assert_eq!(report.peak_hour, Some(10));
        assert_eq!(report.keys[0].key_code, "Space");
        assert_eq!(report.keys[0].count, 57);
        assert_eq!(report.keys[0].top_apps.len(), 2);
        assert_eq!(report.combos[0].combo, "Ctrl+C");
        assert_eq!(report.tap_count, 80);
        assert_eq!(report.hold_count, 20);

        // 刷选 10:00..11:00 只应包含 VS Code 的 120 次敲击
        let brushed = db
            .with(|c| {
                query_report(
                    c,
                    &InputReportQuery {
                        range: "day".into(),
                        anchor_day: Some("2026-12-09".into()),
                        app_id: None,
                        brush_start: Some("10".into()),
                        brush_end: Some("11".into()),
                        mouse_dpi: Some(800),
                    },
                )
            })
            .unwrap();
        assert_eq!(brushed.total_keystrokes, 120);
        assert_eq!(brushed.keys[0].count, 45);
    }

    #[test]
    fn prune_older_than_deletes_expired_rows_and_preserves_recent() {
        let db = Db::open_in_memory().unwrap();
        let today = Local::now().date_naive();
        let old_day = (today - Duration::days(120)).format("%Y-%m-%d").to_string();
        let recent_day = (today - Duration::days(3)).format("%Y-%m-%d").to_string();

        let mut batch = InputFlushBatch::default();
        for d in [&old_day, &recent_day] {
            batch.hourly.insert(
                (d.clone(), 10, "code.exe".into()),
                HourlyAppDelta {
                    app_name: "VS Code".into(),
                    app_icon: None,
                    keystrokes: 50,
                    mouse_counts: 1000.0,
                    left_clicks: 5,
                    right_clicks: 1,
                    middle_clicks: 0,
                    scroll_ticks: 10,
                    active_secs: 120,
                },
            );
            batch
                .keys
                .insert((d.clone(), 10, "code.exe".into(), "KeyA".into()), 25);
            batch
                .combos
                .insert((d.clone(), "code.exe".into(), "Ctrl+S".into()), 4);
            batch.dwells.insert((d.clone(), 80), 30);
        }
        db.with(|c| flush_batch(c, &batch)).unwrap();

        // retention_days == 0 表示永久保留，不应删除任何行
        let zero_removed = db.with(|c| prune_older_than(c, 0)).unwrap();
        assert_eq!(zero_removed, 0);

        // retention_days == 30 应清除 120 天前的 4 张表记录，完整保留 3 天前的记录
        let removed = db.with(|c| prune_older_than(c, 30)).unwrap();
        assert_eq!(removed, 4);

        let report_old = db
            .with(|c| {
                query_report(
                    c,
                    &InputReportQuery {
                        range: "day".into(),
                        anchor_day: Some(old_day),
                        app_id: None,
                        brush_start: None,
                        brush_end: None,
                        mouse_dpi: Some(800),
                    },
                )
            })
            .unwrap();
        assert_eq!(report_old.total_keystrokes, 0);
        assert!(report_old.keys.is_empty());

        let report_recent = db
            .with(|c| {
                query_report(
                    c,
                    &InputReportQuery {
                        range: "day".into(),
                        anchor_day: Some(recent_day),
                        app_id: None,
                        brush_start: None,
                        brush_end: None,
                        mouse_dpi: Some(800),
                    },
                )
            })
            .unwrap();
        assert_eq!(report_recent.total_keystrokes, 50);
        assert_eq!(report_recent.keys.len(), 1);
    }
}
