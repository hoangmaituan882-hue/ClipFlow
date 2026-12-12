//! LUCI 风格「Life · 本机日常手记文件夹」：
//! - 将每日屏幕活动、日程事件与已归纳动态沉淀为人类可读、外部 AI Agent（Claude Code / Cursor / Codex）
//!   可直接读取的纯文本 Markdown（`screen_record/life/daily/YYYY-MM-DD.md` + `screen_record/Memory.md`）；
//! - 支持一键由已配置的 ClipFlow AI 模型自动撰写叙事手记，未配置 AI 或离线时自动优雅降级为本机确定性手记；
//! - 严格路径白名单校验与原子落盘（临时文件 → sync_all → rename），零跨目录穿越风险。

use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use chrono::{Duration as ChronoDuration, Local, NaiveDate, TimeZone, Timelike};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::ai::{self, Prepared};
use crate::error::{AppError, AppResult};
use crate::paths::AppPaths;
use crate::screen_record::dynamics::effective_chat_model_spec;
use crate::screen_record::memory_store;
use crate::state::state;
use crate::storage::screen_record::{self as repo, local_day_bounds, today_day_key};

const MAX_LIFE_MD_BYTES: usize = 128 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LifeHighlightPill {
    pub kind: String,
    pub label: String,
    pub time_label: String,
    pub count: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LifeDayRow {
    pub day_key: String,
    pub summary: String,
    pub recorded_ms: i64,
    pub focus_pct: i64,
    /// 24 小时活跃刻度（0=无，1=轻度，2=中度，3=深度专注），用于 LUCI 风格橙灰微刻度条
    pub hourly_ticks: Vec<u8>,
    pub highlights: Vec<LifeHighlightPill>,
    pub has_md_file: bool,
    pub md_rel_path: String,
    pub md_updated_at_ms: Option<i64>,
    pub written_by: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LifeProjectRow {
    pub id: String,
    pub name: String,
    pub color: String,
    pub group_name: String,
    pub days_count: i64,
    pub total_ms: i64,
    pub last_day_key: String,
    pub top_apps: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LifeFileEntry {
    pub rel_path: String,
    pub kind: String,
    pub bytes: u64,
    pub updated_at_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LifeOverview {
    pub folder_path: String,
    pub days_written: i64,
    pub total_recorded_days: i64,
    pub last_written_by: Option<String>,
    pub last_written_at_ms: Option<i64>,
    pub days: Vec<LifeDayRow>,
    pub projects: Vec<LifeProjectRow>,
    pub files: Vec<LifeFileEntry>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LifeFileContent {
    pub rel_path: String,
    pub abs_path: String,
    pub content: String,
    pub updated_at_ms: i64,
    pub written_by: Option<String>,
}

pub fn life_root(paths: &AppPaths) -> PathBuf {
    paths.root().join("screen_record").join("life")
}

pub fn daily_dir(paths: &AppPaths) -> PathBuf {
    life_root(paths).join("daily")
}

/// 严格校验相对路径：只允许 `Memory.md` 或 `daily/YYYY-MM-DD.md`。
pub fn resolve_life_rel_path_in_root(root: &Path, rel_path: &str) -> AppResult<(PathBuf, String)> {
    let norm = rel_path.trim().replace('\\', "/");
    if norm == "Memory.md" {
        return Ok((root.join("screen_record").join("Memory.md"), "Memory.md".into()));
    }
    if let Some(stem) = norm
        .strip_prefix("daily/")
        .and_then(|s| s.strip_suffix(".md"))
    {
        if stem.len() == 10
            && !stem.contains('/')
            && !stem.contains("..")
            && NaiveDate::parse_from_str(stem, "%Y-%m-%d").is_ok()
        {
            let clean = format!("daily/{stem}.md");
            return Ok((
                root.join("screen_record")
                    .join("life")
                    .join("daily")
                    .join(format!("{stem}.md")),
                clean,
            ));
        }
    }
    Err(AppError::msg(format!("无效的手记文件路径：{rel_path}")))
}

pub fn resolve_life_rel_path(paths: &AppPaths, rel_path: &str) -> AppResult<(PathBuf, String)> {
    resolve_life_rel_path_in_root(paths.root(), rel_path)
}

fn file_mtime_ms(path: &Path) -> i64 {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn atomic_write_md(path: &Path, content: &str) -> AppResult<()> {
    if content.len() > MAX_LIFE_MD_BYTES {
        return Err(AppError::msg("手记 Markdown 文件超过 128 KB 上限"));
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("md.tmp");
    {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(content.as_bytes())?;
        f.sync_all()?;
    }
    if let Err(err) = std::fs::rename(&tmp, path) {
        let _ = std::fs::copy(&tmp, path);
        let _ = std::fs::remove_file(&tmp);
        if !path.exists() {
            return Err(AppError::msg(format!("保存手记失败：{err}")));
        }
    }
    Ok(())
}

/// 从 Markdown frontmatter + 首段正文提取 `written_by` 与一句话叙事摘要。
pub fn parse_life_md_meta(content: &str) -> (Option<String>, Option<String>) {
    let mut written_by: Option<String> = None;
    let mut front_summary: Option<String> = None;
    let mut body_start = 0usize;

    let normalized = content.replace("\r\n", "\n");
    if let Some(rest) = normalized.strip_prefix("---\n") {
        if let Some(end_idx) = rest.find("\n---") {
            let fm = &rest[..end_idx];
            for line in fm.lines() {
                if let Some(v) = line.strip_prefix("written_by:") {
                    let s = v.trim().trim_matches('"').trim_matches('\'');
                    if !s.is_empty() {
                        written_by = Some(s.to_string());
                    }
                } else if let Some(v) = line.strip_prefix("summary:") {
                    let s = v.trim().trim_matches('"').trim_matches('\'');
                    if !s.is_empty() {
                        front_summary = Some(s.to_string());
                    }
                }
            }
            body_start = 4 + end_idx + 4;
        }
    }

    if front_summary.is_some() {
        return (written_by, front_summary);
    }

    let body = normalized.get(body_start..).unwrap_or(&normalized);
    let mut first_para: Option<String> = None;
    for line in body.lines() {
        let t = line.trim();
        if t.is_empty()
            || t.starts_with('#')
            || t.starts_with("---")
            || t.starts_with("```")
            || t.starts_with('>')
        {
            continue;
        }
        let cleaned = t.trim_start_matches(['-', '*', '•', ' ']).trim();
        if cleaned.chars().count() >= 6 {
            let truncated: String = cleaned.chars().take(140).collect();
            first_para = Some(truncated);
            break;
        }
    }
    (written_by, first_para)
}

fn fmt_hm(ms: i64) -> String {
    Local
        .timestamp_millis_opt(ms)
        .earliest()
        .map(|dt| dt.format("%H:%M").to_string())
        .unwrap_or_default()
}

fn fmt_dur_zh(ms: i64, english: bool) -> String {
    let mins = (ms / 60_000).max(0);
    if mins <= 0 {
        return if english { "0m".into() } else { "0 分钟".into() };
    }
    let h = mins / 60;
    let m = mins % 60;
    if english {
        if h > 0 && m > 0 {
            format!("{h}h {m}m")
        } else if h > 0 {
            format!("{h}h")
        } else {
            format!("{m}m")
        }
    } else if h > 0 && m > 0 {
        format!("{h} 小时 {m} 分钟")
    } else if h > 0 {
        format!("{h} 小时")
    } else {
        format!("{m} 分钟")
    }
}

/// 扫描本地 `life/daily/*.md` 与 `Memory.md`。
fn list_life_files(paths: &AppPaths) -> Vec<LifeFileEntry> {
    let mut out = Vec::new();
    let ddir = daily_dir(paths);
    if let Ok(rd) = std::fs::read_dir(&ddir) {
        for entry in rd.flatten() {
            let p = entry.path();
            if p.extension().and_then(|e| e.to_str()) != Some("md") {
                continue;
            }
            let Some(name) = p.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            let stem = name.trim_end_matches(".md");
            if NaiveDate::parse_from_str(stem, "%Y-%m-%d").is_err() {
                continue;
            }
            let bytes = entry.metadata().map(|m| m.len()).unwrap_or(0);
            out.push(LifeFileEntry {
                rel_path: format!("daily/{name}"),
                kind: "daily".into(),
                bytes,
                updated_at_ms: file_mtime_ms(&p),
            });
        }
    }
    out.sort_by(|a, b| b.rel_path.cmp(&a.rel_path));

    let mem_path = memory_store::memory_path(paths);
    if mem_path.exists() {
        let bytes = std::fs::metadata(&mem_path).map(|m| m.len()).unwrap_or(0);
        out.push(LifeFileEntry {
            rel_path: "Memory.md".into(),
            kind: "memory".into(),
            bytes,
            updated_at_ms: file_mtime_ms(&mem_path),
        });
    }
    out
}

pub fn query_life_overview(app: &AppHandle, max_days: i64) -> AppResult<LifeOverview> {
    let st = state(app);
    let paths = &st.paths;
    let lookback = max_days.clamp(7, 60);
    let today_str = today_day_key();
    let today_date =
        NaiveDate::parse_from_str(&today_str, "%Y-%m-%d").unwrap_or_else(|_| Local::now().date_naive());
    let start_date = today_date - ChronoDuration::days(lookback - 1);
    let (range_start, _) = local_day_bounds(&start_date.format("%Y-%m-%d").to_string())?;
    let (_, range_end) = local_day_bounds(&today_str)?;

    let files = list_life_files(paths);
    let mut md_by_day: HashMap<String, (i64, Option<String>, Option<String>)> = HashMap::new();
    let mut last_written_by: Option<String> = None;
    let mut last_written_at_ms: Option<i64> = None;
    let mut days_written = 0i64;

    for f in &files {
        if f.kind != "daily" {
            continue;
        }
        days_written += 1;
        let dk = f
            .rel_path
            .trim_start_matches("daily/")
            .trim_end_matches(".md")
            .to_string();
        let abs = daily_dir(paths).join(format!("{dk}.md"));
        let content = std::fs::read_to_string(&abs).unwrap_or_default();
        let (wb, sum) = parse_life_md_meta(&content);
        if last_written_at_ms.is_none_or(|prev| f.updated_at_ms > prev) {
            last_written_at_ms = Some(f.updated_at_ms);
            last_written_by = wb.clone().or_else(|| Some("本地手记".into()));
        }
        md_by_day.insert(dk, (f.updated_at_ms, wb, sum));
    }

    let english = crate::i18n::english();

    let (days, projects) = st.db.with(|c| {
        // 1. 聚合每日会话时长、专注时长、24h 活跃刻度与 Top 应用
        struct DayAccum {
            recorded_ms: i64,
            focus_ms: i64,
            hour_ms: [i64; 24],
            app_ms: HashMap<String, i64>,
            top_sub: Option<(String, i64)>,
        }
        let mut day_map: BTreeMap<String, DayAccum> = BTreeMap::new();

        // 项目统计（近 lookback 天）
        struct ProjAccum {
            name: String,
            color: String,
            group_name: String,
            days: HashSet<String>,
            total_ms: i64,
            last_day_key: String,
            app_ms: HashMap<String, i64>,
        }
        let mut proj_map: HashMap<String, ProjAccum> = HashMap::new();

        {
            let mut stmt = c.prepare(
                "SELECT s.start_ms, s.end_ms, s.stage,
                        COALESCE(a.display_name, ''),
                        COALESCE(td.subwindow_name, s.manual_note, ''),
                        s.project_id,
                        COALESCE(p.name, ''),
                        COALESCE(p.color, ''),
                        COALESCE(p.group_name, '')
                 FROM sr_sessions s
                 LEFT JOIN sr_apps a ON a.id = s.app_id
                 LEFT JOIN sr_title_dict td ON td.id = s.title_id
                 LEFT JOIN sr_projects p ON p.id = s.project_id
                 WHERE s.stage != 'away' AND s.end_ms > ?1 AND s.start_ms < ?2",
            )?;
            let rows = stmt.query_map(params![range_start, range_end], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, Option<String>>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, String>(7)?,
                    r.get::<_, String>(8)?,
                ))
            })?;
            for r in rows {
                let (s_ms, e_ms, stage, app_name, sub_title, proj_id, proj_name, proj_color, proj_group) = r?;
                let cs = s_ms.max(range_start);
                let ce = e_ms.min(range_end);
                let dur = (ce - cs).max(0);
                if dur <= 0 {
                    continue;
                }
                let Some(dt) = Local.timestamp_millis_opt(cs).earliest() else {
                    continue;
                };
                let dk = dt.format("%Y-%m-%d").to_string();
                let hour = (dt.hour() as usize).min(23);
                let acc = day_map.entry(dk.clone()).or_insert_with(|| DayAccum {
                    recorded_ms: 0,
                    focus_ms: 0,
                    hour_ms: [0; 24],
                    app_ms: HashMap::new(),
                    top_sub: None,
                });
                acc.recorded_ms += dur;
                if matches!(stage.as_str(), "flow" | "create") {
                    acc.focus_ms += dur;
                }
                acc.hour_ms[hour] += dur;
                if !app_name.is_empty() {
                    *acc.app_ms.entry(app_name.clone()).or_insert(0) += dur;
                }
                if !sub_title.trim().is_empty()
                    && acc.top_sub.as_ref().is_none_or(|(_, prev_d)| dur > *prev_d)
                {
                    acc.top_sub = Some((sub_title.trim().chars().take(48).collect(), dur));
                }

                if let Some(pid) = proj_id {
                    let pa = proj_map.entry(pid).or_insert_with(|| ProjAccum {
                        name: if proj_name.is_empty() {
                            "未命名项目".into()
                        } else {
                            proj_name
                        },
                        color: if proj_color.is_empty() {
                            "#5856d6".into()
                        } else {
                            proj_color
                        },
                        group_name: proj_group,
                        days: HashSet::new(),
                        total_ms: 0,
                        last_day_key: dk.clone(),
                        app_ms: HashMap::new(),
                    });
                    pa.total_ms += dur;
                    pa.days.insert(dk.clone());
                    if dk > pa.last_day_key {
                        pa.last_day_key = dk;
                    }
                    if !app_name.is_empty() {
                        *pa.app_ms.entry(app_name).or_insert(0) += dur;
                    }
                }
            }
        }

        // 2. 收集已归纳动态卡片（作为每日摘要与高亮胶囊优先来源）
        let mut segs_by_day: HashMap<String, Vec<(String, i64, i64)>> = HashMap::new();
        {
            let mut stmt = c.prepare(
                "SELECT day_key, start_ms, frame_count, structured_json, output_text
                 FROM sr_segments
                 WHERE start_ms >= ?1 AND start_ms < ?2
                   AND status = 'completed'
                   AND (merged_into_id IS NULL OR merged_into_id <= 0)
                 ORDER BY start_ms DESC",
            )?;
            let rows = stmt.query_map(params![range_start, range_end], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, Option<String>>(4)?,
                ))
            })?;
            for r in rows.flatten() {
                let (dk, s_ms, f_cnt, sj, out_text) = r;
                let title = sj
                    .as_deref()
                    .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
                    .and_then(|v| v["title"].as_str().map(str::trim).map(str::to_string))
                    .filter(|s| !s.is_empty())
                    .or_else(|| {
                        out_text
                            .as_deref()
                            .and_then(|t| t.lines().next())
                            .map(|l| l.trim().trim_start_matches('#').trim().to_string())
                            .filter(|s| !s.is_empty())
                    });
                if let Some(t) = title {
                    segs_by_day.entry(dk).or_default().push((t, s_ms, f_cnt));
                }
            }
        }

        // 3. 收集日程事件与便签定时提醒（作为 LUCI 会议/日程胶囊）
        let cal_events = repo::load_calendar_in_range(c, range_start, range_end)?;
        let mut cal_by_day: HashMap<String, Vec<(String, i64)>> = HashMap::new();
        for ev in cal_events {
            if let Some(dt) = Local.timestamp_millis_opt(ev.start_ms).earliest() {
                let dk = dt.format("%Y-%m-%d").to_string();
                cal_by_day.entry(dk).or_default().push((ev.title, ev.start_ms));
            }
        }

        // 把有本地 .md 但没有会话记录的日期也并入
        let mut all_days: HashSet<String> = day_map.keys().cloned().collect();
        for dk in md_by_day.keys() {
            all_days.insert(dk.clone());
        }
        if !all_days.contains(&today_str) && (!day_map.is_empty() || !md_by_day.is_empty()) {
            all_days.insert(today_str.clone());
        }

        let mut sorted_days: Vec<String> = all_days.into_iter().collect();
        sorted_days.sort_by(|a, b| b.cmp(a));

        let mut day_rows = Vec::with_capacity(sorted_days.len());
        for dk in sorted_days {
            let acc = day_map.get(&dk);
            let recorded_ms = acc.map(|a| a.recorded_ms).unwrap_or(0);
            let focus_ms = acc.map(|a| a.focus_ms).unwrap_or(0);
            let focus_pct = if recorded_ms > 0 {
                ((focus_ms as f64 / recorded_ms as f64) * 100.0).round() as i64
            } else {
                0
            };

            let hourly_ticks: Vec<u8> = match acc {
                Some(a) => a
                    .hour_ms
                    .iter()
                    .map(|&ms| {
                        if ms <= 0 {
                            0
                        } else if ms < 10 * 60_000 {
                            1
                        } else if ms < 30 * 60_000 {
                            2
                        } else {
                            3
                        }
                    })
                    .collect(),
                None => vec![0; 24],
            };

            let mut highlights: Vec<LifeHighlightPill> = Vec::new();
            if let Some(cals) = cal_by_day.get(&dk) {
                for (title, ts) in cals.iter().take(2) {
                    highlights.push(LifeHighlightPill {
                        kind: "schedule".into(),
                        label: title.chars().take(36).collect(),
                        time_label: fmt_hm(*ts),
                        count: 0,
                    });
                }
            }
            if let Some(segs) = segs_by_day.get(&dk) {
                for (title, ts, cnt) in segs.iter().take(3usize.saturating_sub(highlights.len())) {
                    highlights.push(LifeHighlightPill {
                        kind: "event".into(),
                        label: title.chars().take(36).collect(),
                        time_label: fmt_hm(*ts),
                        count: *cnt,
                    });
                }
            }

            let md_info = md_by_day.get(&dk);
            let summary = if let Some((_, _, Some(s))) = md_info {
                s.clone()
            } else if let Some(segs) = segs_by_day.get(&dk) {
                segs.iter()
                    .take(2)
                    .map(|(t, _, _)| t.as_str())
                    .collect::<Vec<_>>()
                    .join(if english { "; " } else { "；" })
            } else if let Some(a) = acc {
                let mut top_apps: Vec<(&String, &i64)> = a.app_ms.iter().collect();
                top_apps.sort_by(|x, y| y.1.cmp(x.1));
                let apps_str = top_apps
                    .iter()
                    .take(3)
                    .map(|(n, ms)| format!("{n} {}", fmt_dur_zh(**ms, english)))
                    .collect::<Vec<_>>()
                    .join(" · ");
                if let Some((sub, _)) = &a.top_sub {
                    if english {
                        format!("Focused on {sub} ({apps_str}).")
                    } else {
                        format!("主要围绕「{sub}」推进（{apps_str}）。")
                    }
                } else if !apps_str.is_empty() {
                    if english {
                        format!("Worked across {apps_str}.")
                    } else {
                        format!("当日主要使用 {apps_str}。")
                    }
                } else if english {
                    "Activity recorded locally.".into()
                } else {
                    "已记录屏幕活动，点击可整理成今日手记。".into()
                }
            } else if english {
                "No screen activity recorded yet.".into()
            } else {
                "暂未记录活跃时段，点击可整理手记。".into()
            };

            day_rows.push(LifeDayRow {
                day_key: dk.clone(),
                summary,
                recorded_ms,
                focus_pct,
                hourly_ticks,
                highlights,
                has_md_file: md_info.is_some(),
                md_rel_path: format!("daily/{dk}.md"),
                md_updated_at_ms: md_info.map(|(ts, _, _)| *ts),
                written_by: md_info.and_then(|(_, wb, _)| wb.clone()),
            });
        }

        let mut project_rows: Vec<LifeProjectRow> = proj_map
            .into_iter()
            .map(|(id, p)| {
                let mut apps: Vec<(String, i64)> = p.app_ms.into_iter().collect();
                apps.sort_by(|a, b| b.1.cmp(&a.1));
                LifeProjectRow {
                    id,
                    name: p.name,
                    color: p.color,
                    group_name: p.group_name,
                    days_count: p.days.len() as i64,
                    total_ms: p.total_ms,
                    last_day_key: p.last_day_key,
                    top_apps: apps.into_iter().take(4).map(|(n, _)| n).collect(),
                }
            })
            .collect();
        project_rows.sort_by(|a, b| b.total_ms.cmp(&a.total_ms));

        Ok((day_rows, project_rows))
    })?;

    Ok(LifeOverview {
        folder_path: life_root(paths).to_string_lossy().to_string(),
        days_written,
        total_recorded_days: days.len() as i64,
        last_written_by,
        last_written_at_ms,
        days,
        projects,
        files,
    })
}

pub fn read_life_file(app: &AppHandle, rel_path: &str) -> AppResult<LifeFileContent> {
    let paths = &state(app).paths;
    let (abs, clean) = resolve_life_rel_path(paths, rel_path)?;
    let content = if clean == "Memory.md" {
        memory_store::read_memory(paths)?
    } else if abs.exists() {
        std::fs::read_to_string(&abs)?
    } else {
        String::new()
    };
    let (written_by, _) = parse_life_md_meta(&content);
    Ok(LifeFileContent {
        rel_path: clean,
        abs_path: abs.to_string_lossy().to_string(),
        content,
        updated_at_ms: if abs.exists() { file_mtime_ms(&abs) } else { 0 },
        written_by,
    })
}

pub fn write_life_file(app: &AppHandle, rel_path: &str, content: &str) -> AppResult<LifeFileContent> {
    let paths = &state(app).paths;
    let (abs, clean) = resolve_life_rel_path(paths, rel_path)?;
    if clean == "Memory.md" {
        memory_store::write_memory(paths, content)?;
    } else {
        atomic_write_md(&abs, content)?;
    }
    read_life_file(app, &clean)
}

pub fn open_life_folder(app: &AppHandle) -> AppResult<String> {
    use tauri_plugin_opener::OpenerExt;
    let paths = &state(app).paths;
    let root = life_root(paths);
    std::fs::create_dir_all(daily_dir(paths))?;
    app.opener()
        .open_path(root.to_string_lossy(), None::<&str>)
        .map_err(|e| AppError::msg(e.to_string()))?;
    Ok(root.to_string_lossy().to_string())
}

/// 组装离线确定性手记 Markdown（无 AI 或模型失败时兜底）。
fn build_offline_daily_md(day_key: &str, ov: &repo::DayOverview, seg_titles: &[String], english: bool) -> String {
    let now_str = Local::now().format("%Y-%m-%d %H:%M").to_string();
    let active = fmt_dur_zh(ov.totals.active_ms, english);
    let focus_pct = if ov.totals.active_ms > 0 {
        (((ov.totals.flow_ms + ov.totals.create_ms) as f64 / ov.totals.active_ms as f64) * 100.0)
            .round() as i64
    } else {
        0
    };

    let mut app_totals: HashMap<String, i64> = HashMap::new();
    let mut sub_totals: HashMap<String, i64> = HashMap::new();
    for s in &ov.sessions {
        if s.stage == "away" {
            continue;
        }
        *app_totals.entry(s.app_name.clone()).or_insert(0) += s.duration_ms;
        let sub = if !s.subwindow_name.trim().is_empty() {
            s.subwindow_name.trim().to_string()
        } else if let Some(n) = &s.manual_note {
            n.trim().to_string()
        } else {
            String::new()
        };
        if !sub.is_empty() {
            *sub_totals.entry(sub).or_insert(0) += s.duration_ms;
        }
    }
    let mut top_apps: Vec<(String, i64)> = app_totals.into_iter().collect();
    top_apps.sort_by(|a, b| b.1.cmp(&a.1));
    let mut top_subs: Vec<(String, i64)> = sub_totals.into_iter().collect();
    top_subs.sort_by(|a, b| b.1.cmp(&a.1));

    let lead = if !seg_titles.is_empty() {
        seg_titles.iter().take(3).cloned().collect::<Vec<_>>().join(if english { "; " } else { "；" })
    } else if !top_apps.is_empty() {
        let app_str = top_apps
            .iter()
            .take(3)
            .map(|(n, ms)| format!("{n}（{}）", fmt_dur_zh(*ms, english)))
            .collect::<Vec<_>>()
            .join("、");
        if english {
            format!("Recorded {active} ({focus_pct}% focused), primarily in {app_str}.")
        } else {
            format!("全天共记录活跃 {active}（专注度 {focus_pct}%），主要投入在 {app_str}。")
        }
    } else if english {
        "No screen activity recorded for this day yet.".into()
    } else {
        "当日暂无屏幕活跃记录。".into()
    };

    let writer = if english { "Local Engine" } else { "本地引擎" };
    let mut md = format!(
        "---\ndate: {day_key}\nwritten_by: {writer}\nupdated_at: {now_str}\n---\n\n# {day_key} · {}\n\n{lead}\n\n",
        if english { "Daily Journal" } else { "日常手记" }
    );

    md.push_str(if english { "## Highlights\n" } else { "## 核心脉络\n" });
    if !seg_titles.is_empty() {
        for t in seg_titles.iter().take(6) {
            md.push_str(&format!("- {t}\n"));
        }
    } else if !top_subs.is_empty() {
        for (sub, ms) in top_subs.iter().take(6) {
            md.push_str(&format!("- {sub}（{}）\n", fmt_dur_zh(*ms, english)));
        }
    } else {
        md.push_str(if english { "- No highlights captured yet.\n" } else { "- 暂无重点片段\n" });
    }

    if !ov.calendar_events.is_empty() {
        md.push_str(if english { "\n## Schedule & Reminders\n" } else { "\n## 日程与便签提醒\n" });
        for ev in ov.calendar_events.iter().take(8) {
            md.push_str(&format!("- {} · {}\n", fmt_hm(ev.start_ms), ev.title));
        }
    }

    md.push_str(if english { "\n## Time Summary\n" } else { "\n## 时长概览\n" });
    md.push_str(&format!(
        "- {}：{active} · {}：{focus_pct}%\n",
        if english { "Active" } else { "活跃时长" },
        if english { "Focus" } else { "专注占比" }
    ));
    for (n, ms) in top_apps.iter().take(6) {
        md.push_str(&format!("- {n}：{}\n", fmt_dur_zh(*ms, english)));
    }
    md
}

/// 生成或更新指定日期的 `life/daily/YYYY-MM-DD.md`：若已配置 AI 模型则由 AI 撰写自然语言编辑风手记，否则离线生成。
pub async fn generate_life_day_md(app: AppHandle, day_key: Option<String>) -> AppResult<LifeFileContent> {
    let dk = day_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(today_day_key);
    if NaiveDate::parse_from_str(&dk, "%Y-%m-%d").is_err() {
        return Err(AppError::msg(format!("无效的日期格式：{dk}")));
    }

    let english = crate::i18n::english();
    let (ov, seg_titles, memory_md) = state(&app).db.with(|c| {
        let ov = repo::query_day_overview(c, &dk)?;
        let (ds, de) = local_day_bounds(&dk)?;
        let mut stmt = c.prepare(
            "SELECT structured_json, output_text FROM sr_segments
             WHERE start_ms >= ?1 AND start_ms < ?2 AND status = 'completed'
               AND (merged_into_id IS NULL OR merged_into_id <= 0)
             ORDER BY start_ms ASC LIMIT 16",
        )?;
        let segs: Vec<String> = stmt
            .query_map(params![ds, de], |r| {
                Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?))
            })?
            .flatten()
            .filter_map(|(sj, out)| {
                sj.as_deref()
                    .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
                    .and_then(|v| {
                        let t = v["title"].as_str()?.trim();
                        if t.is_empty() {
                            return None;
                        }
                        let nar = v["narrative"]
                            .as_array()
                            .and_then(|arr| arr.first())
                            .and_then(|x| x.as_str())
                            .map(str::trim)
                            .unwrap_or("");
                        if nar.is_empty() {
                            Some(t.to_string())
                        } else {
                            Some(format!("{t}：{nar}"))
                        }
                    })
                    .or_else(|| {
                        out.as_deref()
                            .and_then(|t| t.lines().next())
                            .map(|l| l.trim().trim_start_matches('#').trim().to_string())
                            .filter(|s| !s.is_empty())
                    })
            })
            .collect();
        let mem = memory_store::read_memory(&state(&app).paths).unwrap_or_default();
        Ok((ov, segs, mem))
    })?;

    let mut md_content = build_offline_daily_md(&dk, &ov, &seg_titles, english);

    // 若已配置 AI 模型且当日有有效活动，尝试让 AI 润色为 LUCI 风格编辑叙事手记
    if ov.totals.active_ms > 0 {
        if let Some(model_spec) = effective_chat_model_spec(&app) {
            let sys_prompt = if english {
                "You write concise, calm, editorial daily journal entries from local computer activity logs. \
                 Return clean Markdown starting with a 1–2 sentence narrative lead paragraph (no YAML frontmatter, no H1 title), \
                 followed by `## Highlights` (3–6 crisp bullets) and `## Open items` (1–3 concise bullets if any). \
                 Never fabricate events not present in the source log."
            } else {
                "你是一位克制、专业的个人工作手记编辑。请根据用户的本机屏幕活动记录，撰写一份简洁、可读性强的中文日常手记 Markdown。\
                 输出要求：不要输出 YAML frontmatter，也不要输出一级标题；第一段直接写 1–2 句自然流畅的叙事总览（像真人复盘日记，而非流水账），\
                 接着写 `## 核心推进`（3–6 条精炼要点）和 `## 待续事项`（1–3 条未完成或可跟进事项，若无则省略）。严禁编造记录中不存在的内容。"
            };
            let user_prompt = format!(
                "日期：{dk}\n\n原始结构化记录：\n{}\n\n用户偏好记忆（Memory.md 节选）：\n{}",
                md_content,
                memory_md.chars().take(800).collect::<String>()
            );
            let prepared = vec![Prepared {
                role: "user".into(),
                text: user_prompt,
                images: Vec::new(),
            }];
            let temperature = state(&app).settings().ai.temperature.min(0.6);
            if let Ok(comp) = ai::stream_custom(
                &app,
                Some(&model_spec),
                sys_prompt,
                &prepared,
                temperature,
                900,
                |_| {},
            )
            .await
            {
                let body = comp.text.trim();
                if !body.is_empty() {
                    let now_str = Local::now().format("%Y-%m-%d %H:%M").to_string();
                    let writer = format!("{} · {}", comp.provider_name, comp.model);
                    md_content = format!(
                        "---\ndate: {dk}\nwritten_by: {writer}\nupdated_at: {now_str}\n---\n\n# {dk} · {}\n\n{body}\n",
                        if english { "Daily Journal" } else { "日常手记" }
                    );
                }
            }
        }
    }

    let rel = format!("daily/{dk}.md");
    write_life_file(&app, &rel, &md_content)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_life_frontmatter_and_lead_summary() {
        let md = "---\ndate: 2026-12-11\nwritten_by: DeepSeek · deepseek-chat\n---\n\n# 2026-12-11 · 日常手记\n\n上午完成屏幕时间多屏抓帧修复，下午推进 LUCI 日常手记页面。\n\n## 核心推进\n- 多屏归属\n";
        let (wb, summary) = parse_life_md_meta(md);
        assert_eq!(wb.as_deref(), Some("DeepSeek · deepseek-chat"));
        assert_eq!(
            summary.as_deref(),
            Some("上午完成屏幕时间多屏抓帧修复，下午推进 LUCI 日常手记页面。")
        );
    }

    #[test]
    fn rejects_path_traversal_in_life_rel_path() {
        let root = std::env::temp_dir().join("clipflow-life-test");
        assert!(resolve_life_rel_path_in_root(&root, "../secret.txt").is_err());
        assert!(resolve_life_rel_path_in_root(&root, "daily/../../etc.md").is_err());
        assert!(resolve_life_rel_path_in_root(&root, "daily/not-a-date.md").is_err());
        assert!(resolve_life_rel_path_in_root(&root, "daily/2026-12-11.md").is_ok());
        assert!(resolve_life_rel_path_in_root(&root, "Memory.md").is_ok());
    }
}
