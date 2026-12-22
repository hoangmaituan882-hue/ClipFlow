//! 灵动岛「屏幕使用时间」仪表盘聚合查询（日 / 周 / 月三视图 + 五大语义分类 + 单日/单周零延迟下钻）。
//!
//! 性能与设计约束：
//! - 依赖入库侧跨午夜分片不变量（`MAX_SINGLE_WRITE_SPAN_MS = 26h`），以 48h 安全回看下界命中 `idx_sr_sessions_time(start_ms, end_ms)` 区间定位；
//! - 预加载小表 `sr_apps` 与非空 `sr_title_dict.domain` 到内存查表，主查询零 JOIN、零字符串分配直出紧凑 `Copy` 切片；
//! - 预计算本地日界 / 小时界并单调游标切片，零逐行时区转换与 `String` 克隆；上周期均值流式聚合零中间数组。

use std::collections::HashMap;

use chrono::{Datelike, Duration, Local, NaiveDate, TimeZone, Timelike};
use rusqlite::{params, Connection};
use serde::Serialize;

use crate::error::{AppError, AppResult};
use crate::screen_record::rules;
use crate::storage::screen_record::{local_day_bounds, today_day_key};

const AWAY_GAP_UNLOCK_MS: i64 = 180_000;
const MIDNIGHT_CARRYOVER_MS: i64 = 5 * 60_000;
const FOCUS_BRIDGE_GAP_MS: i64 = 60_000;
/// 写入侧强制跨本地午夜拆分（单条最长 <= 26h），48h 回看保证 100% 无遗漏且双侧命中时间索引。
const SESSION_LOOKBACK_MS: i64 = 48 * 3_600_000;
const STANDARD_DAY_MS: i64 = 24 * 3_600_000;

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IslandCategoryTotals {
    pub productivity_ms: i64,
    pub social_ms: i64,
    pub browsing_ms: i64,
    pub entertainment_ms: i64,
    pub other_ms: i64,
    pub total_ms: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CatKind {
    Productivity,
    Social,
    Browsing,
    Entertainment,
    Other,
}

impl IslandCategoryTotals {
    #[inline]
    fn add_kind(&mut self, cat: CatKind, dur_ms: i64) {
        if dur_ms <= 0 {
            return;
        }
        match cat {
            CatKind::Productivity => self.productivity_ms += dur_ms,
            CatKind::Social => self.social_ms += dur_ms,
            CatKind::Browsing => self.browsing_ms += dur_ms,
            CatKind::Entertainment => self.entertainment_ms += dur_ms,
            CatKind::Other => self.other_ms += dur_ms,
        }
        self.total_ms += dur_ms;
    }

    #[inline]
    fn merge_from(&mut self, other: &Self) {
        self.productivity_ms += other.productivity_ms;
        self.social_ms += other.social_ms;
        self.browsing_ms += other.browsing_ms;
        self.entertainment_ms += other.entertainment_ms;
        self.other_ms += other.other_ms;
        self.total_ms += other.total_ms;
    }

    fn dominant(&self) -> &'static str {
        let pairs = [
            ("productivity", self.productivity_ms),
            ("browsing", self.browsing_ms),
            ("social", self.social_ms),
            ("entertainment", self.entertainment_ms),
            ("other", self.other_ms),
        ];
        pairs
            .into_iter()
            .max_by_key(|(_, ms)| *ms)
            .filter(|(_, ms)| *ms > 0)
            .map(|(cat, _)| cat)
            .unwrap_or("other")
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IslandAppUsage {
    pub app_id: i64,
    pub exe_key: String,
    pub display_name: String,
    pub icon_rel_path: Option<String>,
    pub dominant_color: Option<String>,
    pub category: String,
    pub duration_ms: i64,
    pub by_category: IslandCategoryTotals,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IslandBucket {
    pub key: String,
    pub index: u32,
    /// 0 = 周日 .. 6 = 周六
    pub weekday: u32,
    pub is_current: bool,
    pub cats: IslandCategoryTotals,
    pub unlocks: i64,
    pub first_active_ms: Option<i64>,
    pub switches: i64,
    pub longest_focus_ms: i64,
    pub longest_focus_app: Option<String>,
    pub apps: Vec<IslandAppUsage>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IslandWeekBand {
    pub id: String,
    pub start_day: u32,
    pub end_day: u32,
    pub start_day_key: String,
    pub end_day_key: String,
    pub is_current: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IslandScreenTimeDashboard {
    pub mode: String,
    pub anchor_day_key: String,
    pub start_day_key: String,
    pub end_day_key: String,
    pub today_day_key: String,
    pub current_hour: u32,
    pub can_go_next: bool,
    pub totals: IslandCategoryTotals,
    pub daily_avg_ms: i64,
    pub active_days: u32,
    pub prev_avg_ms: i64,
    pub delta_pct: Option<i32>,
    pub unlocks: i64,
    pub first_active_ms: Option<i64>,
    pub switches: i64,
    pub longest_focus_ms: i64,
    pub longest_focus_app: Option<String>,
    pub longest_focus_day_key: Option<String>,
    pub buckets: Vec<IslandBucket>,
    pub week_bands: Vec<IslandWeekBand>,
    pub apps: Vec<IslandAppUsage>,
}

const SOCIAL_EXES: &[&str] = &[
    "wechat.exe",
    "weixin.exe",
    "qq.exe",
    "tim.exe",
    "telegram.exe",
    "discord.exe",
    "whatsapp.exe",
    "slack.exe",
    "feishu.exe",
    "lark.exe",
    "dingtalk.exe",
    "teams.exe",
    "ms-teams.exe",
    "zoom.exe",
    "wemeetapp.exe",
    "skype.exe",
    "thunderbird.exe",
    "olk.exe",
    "outlook.exe",
    "hxoutlook.exe",
    "mailmaster.exe",
    "foxmail.exe",
];

const SOCIAL_DOMAINS: &[&str] = &[
    "x.com",
    "twitter.com",
    "weibo.com",
    "reddit.com",
    "xiaohongshu.com",
    "discord.com",
    "web.whatsapp.com",
    "whatsapp.com",
    "web.telegram.org",
    "t.me",
    "bsky.app",
    "threads.net",
    "instagram.com",
    "facebook.com",
    "linkedin.com",
    "slack.com",
    "feishu.cn",
];

const ENTERTAINMENT_EXES: &[&str] = &[
    "steam.exe",
    "steamwebhelper.exe",
    "epicgameslauncher.exe",
    "wegame.exe",
    "bilibili.exe",
    "douyin.exe",
    "potplayermini64.exe",
    "vlc.exe",
    "mpv.exe",
    "cloudmusic.exe",
    "qqmusic.exe",
    "spotify.exe",
    "kugou.exe",
    "kuwo.exe",
    "iqiyi.exe",
    "qqlive.exe",
    "youku.exe",
    "genshinimpact.exe",
    "starrail.exe",
    "valorant.exe",
    "leagueclientux.exe",
];

const ENTERTAINMENT_DOMAINS: &[&str] = &[
    "bilibili.com",
    "youtube.com",
    "youtu.be",
    "twitch.tv",
    "douyu.com",
    "huya.com",
    "douyin.com",
    "tiktok.com",
    "netflix.com",
    "iqiyi.com",
    "v.qq.com",
    "music.163.com",
    "y.qq.com",
    "open.spotify.com",
];

const PRODUCTIVITY_DOMAINS: &[&str] = &[
    "github.com",
    "gitlab.com",
    "chatgpt.com",
    "claude.ai",
    "gemini.google.com",
    "aistudio.google.com",
    "chat.deepseek.com",
    "perplexity.ai",
    "stackoverflow.com",
    "developer.mozilla.org",
    "docs.rs",
    "crates.io",
    "npmjs.com",
    "figma.com",
    "notion.so",
    "linear.app",
    "vercel.com",
];

#[inline]
fn domain_matches(dom: &str, list: &[&str]) -> bool {
    if dom.is_empty() {
        return false;
    }
    let dom_bytes = dom.as_bytes();
    list.iter().any(|&d| {
        dom == d
            || (dom.len() > d.len()
                && dom_bytes[dom.len() - d.len() - 1] == b'.'
                && dom.ends_with(d))
    })
}

// ───────────────────────── 零 JOIN 紧凑元数据与会话扫描 ─────────────────────────

#[derive(Clone, Copy, Default)]
struct AppFlags {
    is_social: bool,
    is_entertainment: bool,
    is_ide: bool,
    is_browser: bool,
}

impl AppFlags {
    fn from_exe(exe_key: &str) -> Self {
        let exe_lower = exe_key.trim().to_ascii_lowercase();
        Self {
            is_social: SOCIAL_EXES.iter().any(|&s| s == exe_lower),
            is_entertainment: ENTERTAINMENT_EXES.iter().any(|&e| e == exe_lower),
            is_ide: rules::is_ide_exe(&exe_lower),
            is_browser: rules::is_browser_exe(&exe_lower),
        }
    }
}

struct AppMeta {
    app_id: i64,
    exe_key: String,
    display_name: String,
    icon_rel_path: Option<String>,
    dominant_color: Option<String>,
    flags: AppFlags,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum DomainClass {
    None,
    Social,
    Entertainment,
    Productivity,
}

impl DomainClass {
    fn from_domain(raw: &str) -> Self {
        let dom = raw.trim().to_ascii_lowercase();
        if domain_matches(&dom, SOCIAL_DOMAINS) {
            Self::Social
        } else if domain_matches(&dom, ENTERTAINMENT_DOMAINS) {
            Self::Entertainment
        } else if domain_matches(&dom, PRODUCTIVITY_DOMAINS) {
            Self::Productivity
        } else {
            Self::None
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SessionStage {
    Away,
    Flow,
    Create,
    Distract,
    Other,
}

impl SessionStage {
    #[inline]
    fn from_str(s: &str) -> Self {
        match s {
            "away" => Self::Away,
            "flow" => Self::Flow,
            "create" => Self::Create,
            "distract" => Self::Distract,
            _ => Self::Other,
        }
    }
}

#[inline]
fn classify_fast(flags: AppFlags, dom: DomainClass, stage: SessionStage) -> CatKind {
    if flags.is_social || dom == DomainClass::Social {
        return CatKind::Social;
    }
    if stage == SessionStage::Distract || flags.is_entertainment {
        return CatKind::Entertainment;
    }
    if !matches!(stage, SessionStage::Flow | SessionStage::Create)
        && dom == DomainClass::Entertainment
    {
        return CatKind::Entertainment;
    }
    if matches!(stage, SessionStage::Flow | SessionStage::Create)
        || flags.is_ide
        || dom == DomainClass::Productivity
    {
        return CatKind::Productivity;
    }
    if flags.is_browser {
        return CatKind::Browsing;
    }
    CatKind::Other
}

/// 零堆分配的应用归并键（常见会话直接命中 `Id(i64)`，仅罕见手动离线活动使用池化索引）。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum AppKey {
    Id(i64),
    Manual(u32),
    Away,
}

#[derive(Default)]
struct ManualNamePool {
    names: Vec<String>,
    index: HashMap<String, u32>,
}

impl ManualNamePool {
    fn intern(&mut self, name: String) -> u32 {
        if let Some(&id) = self.index.get(&name) {
            return id;
        }
        let id = self.names.len() as u32;
        self.index.insert(name.clone(), id);
        self.names.push(name);
        id
    }

    fn get(&self, id: u32) -> &str {
        self.names
            .get(id as usize)
            .map(String::as_str)
            .unwrap_or("离线活动")
    }
}

/// 紧凑会话片段（仅 32 字节 `Copy`，跨午夜切片零堆分配）。
#[derive(Clone, Copy)]
struct LightSession {
    start_ms: i64,
    end_ms: i64,
    app_id: Option<i64>,
    app_key: AppKey,
    stage: SessionStage,
    cat: CatKind,
}

struct LookupTables {
    apps: HashMap<i64, AppMeta>,
    domains: HashMap<i64, DomainClass>,
    manual_names: ManualNamePool,
}

impl LookupTables {
    fn load(conn: &Connection) -> AppResult<Self> {
        let mut apps = HashMap::with_capacity(96);
        {
            let mut stmt = conn.prepare_cached(
                "SELECT id, COALESCE(exe_key, ''), COALESCE(display_name, ''), icon_rel_path, dominant_color
                 FROM sr_apps",
            )?;
            let rows = stmt.query_map([], |r| {
                let app_id: i64 = r.get(0)?;
                let exe_key: String = r.get(1)?;
                let display_name: String = r.get(2)?;
                let icon_rel_path: Option<String> = r.get(3)?;
                let dominant_color: Option<String> = r.get(4)?;
                Ok((app_id, exe_key, display_name, icon_rel_path, dominant_color))
            })?;
            for row in rows {
                let (app_id, exe_key, display_name, icon_rel_path, dominant_color) = row?;
                let flags = AppFlags::from_exe(&exe_key);
                apps.insert(
                    app_id,
                    AppMeta {
                        app_id,
                        exe_key,
                        display_name,
                        icon_rel_path,
                        dominant_color,
                        flags,
                    },
                );
            }
        }

        // 仅加载非空域名并一次性判定语义类别，中性域名直接跳过
        let mut domains = HashMap::with_capacity(64);
        {
            let mut stmt = conn.prepare_cached(
                "SELECT id, domain FROM sr_title_dict WHERE domain IS NOT NULL AND domain != ''",
            )?;
            let rows = stmt.query_map([], |r| {
                let id: i64 = r.get(0)?;
                let dom_raw = r.get_ref(1)?.as_str().unwrap_or("");
                Ok((id, DomainClass::from_domain(dom_raw)))
            })?;
            for row in rows {
                let (id, class) = row?;
                if class != DomainClass::None {
                    domains.insert(id, class);
                }
            }
        }

        Ok(Self {
            apps,
            domains,
            manual_names: ManualNamePool::default(),
        })
    }

    fn resolve_display_name(&self, key: AppKey) -> String {
        match key {
            AppKey::Id(aid) => self
                .apps
                .get(&aid)
                .filter(|m| !m.display_name.is_empty())
                .map(|m| m.display_name.clone())
                .unwrap_or_else(|| "离线活动".into()),
            AppKey::Manual(idx) => self.manual_names.get(idx).to_string(),
            AppKey::Away => "离开电脑".into(),
        }
    }

    fn finalize_apps(
        &self,
        map: HashMap<AppKey, IslandCategoryTotals>,
        limit: usize,
    ) -> Vec<IslandAppUsage> {
        let mut ranked: Vec<(AppKey, IslandCategoryTotals)> = map
            .into_iter()
            .filter(|(_, tot)| tot.total_ms > 0)
            .collect();
        ranked.sort_by(|a, b| b.1.total_ms.cmp(&a.1.total_ms));
        ranked.truncate(limit);

        ranked
            .into_iter()
            .map(|(key, by_category)| {
                let category = by_category.dominant().to_string();
                let duration_ms = by_category.total_ms;
                match key {
                    AppKey::Id(aid) => {
                        if let Some(meta) = self.apps.get(&aid) {
                            let display_name = if meta.display_name.is_empty() {
                                "离线活动".into()
                            } else {
                                meta.display_name.clone()
                            };
                            IslandAppUsage {
                                app_id: meta.app_id,
                                exe_key: meta.exe_key.clone(),
                                display_name,
                                icon_rel_path: meta.icon_rel_path.clone(),
                                dominant_color: meta.dominant_color.clone(),
                                category,
                                duration_ms,
                                by_category,
                            }
                        } else {
                            IslandAppUsage {
                                app_id: aid,
                                exe_key: String::new(),
                                display_name: "离线活动".into(),
                                icon_rel_path: None,
                                dominant_color: None,
                                category,
                                duration_ms,
                                by_category,
                            }
                        }
                    }
                    AppKey::Manual(idx) => IslandAppUsage {
                        app_id: 0,
                        exe_key: String::new(),
                        display_name: self.manual_names.get(idx).to_string(),
                        icon_rel_path: None,
                        dominant_color: None,
                        category,
                        duration_ms,
                        by_category,
                    },
                    AppKey::Away => IslandAppUsage {
                        app_id: 0,
                        exe_key: String::new(),
                        display_name: "离开电脑".into(),
                        icon_rel_path: None,
                        dominant_color: None,
                        category,
                        duration_ms,
                        by_category,
                    },
                }
            })
            .collect()
    }
}

fn load_light_sessions(
    conn: &Connection,
    range_lo: i64,
    range_hi: i64,
    tables: &mut LookupTables,
) -> AppResult<Vec<LightSession>> {
    let lookback_lo = range_lo.saturating_sub(SESSION_LOOKBACK_MS);
    let mut stmt = conn.prepare_cached(
        "SELECT s.start_ms, s.end_ms, s.app_id, s.title_id, s.stage, s.source, s.manual_note
         FROM sr_sessions s
         WHERE s.start_ms >= ?1 AND s.start_ms < ?2 AND s.end_ms > ?3
         ORDER BY s.start_ms ASC",
    )?;

    let mut rows = stmt.query(params![lookback_lo, range_hi, range_lo])?;
    let mut out = Vec::with_capacity(512);
    while let Some(r) = rows.next()? {
        let raw_start: i64 = r.get(0)?;
        let raw_end: i64 = r.get(1)?;
        let start_ms = raw_start.max(range_lo);
        let end_ms = raw_end.min(range_hi);
        if end_ms <= start_ms {
            continue;
        }
        let stage = SessionStage::from_str(r.get_ref(4)?.as_str().unwrap_or(""));
        let app_id: Option<i64> = r.get(2)?;

        if stage == SessionStage::Away {
            out.push(LightSession {
                start_ms,
                end_ms,
                app_id,
                app_key: AppKey::Away,
                stage,
                cat: CatKind::Other,
            });
            continue;
        }

        let (app_key, app_flags) = if let Some(aid) = app_id {
            let flags = tables.apps.get(&aid).map(|m| m.flags).unwrap_or_default();
            (AppKey::Id(aid), flags)
        } else {
            let source = r.get_ref(5)?.as_str().unwrap_or("");
            if source == "manual" {
                let note: Option<String> = r.get(6)?;
                let label = note.unwrap_or_else(|| "离线活动".into());
                let idx = tables.manual_names.intern(label);
                (AppKey::Manual(idx), AppFlags::default())
            } else {
                (AppKey::Away, AppFlags::default())
            }
        };

        let title_id: Option<i64> = r.get(3)?;
        let dom_class = title_id
            .and_then(|tid| tables.domains.get(&tid).copied())
            .unwrap_or(DomainClass::None);
        let cat = classify_fast(app_flags, dom_class, stage);

        out.push(LightSession {
            start_ms,
            end_ms,
            app_id,
            app_key,
            stage,
            cat,
        });
    }
    Ok(out)
}

fn parse_day_key(raw: Option<&str>) -> NaiveDate {
    let fallback = Local::now().date_naive();
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|s| NaiveDate::parse_from_str(s, "%Y-%m-%d").ok())
        .unwrap_or(fallback)
}

fn format_day_key(d: NaiveDate) -> String {
    d.format("%Y-%m-%d").to_string()
}

/// 0 = 周日 .. 6 = 周六
fn weekday_sun0(d: NaiveDate) -> u32 {
    d.weekday().num_days_from_sunday()
}

/// 切分单条会话到各自然小时槽（夏令时非 24h 日回退路径，常规 24h 日走纯整数快路径）。
fn split_into_hours_dst(start_ms: i64, end_ms: i64) -> Vec<(usize, i64)> {
    let mut out = Vec::new();
    let mut cur = start_ms;
    while cur < end_ms {
        let Some(dt) = Local.timestamp_millis_opt(cur).earliest() else {
            break;
        };
        let hour = dt.hour() as usize;
        let next_hour_dt = dt
            .with_minute(0)
            .and_then(|t| t.with_second(0))
            .and_then(|t| t.with_nanosecond(0))
            .map(|t| t + Duration::hours(1));
        let next_ms = next_hour_dt
            .map(|t| t.timestamp_millis())
            .filter(|t| *t > cur)
            .unwrap_or(end_ms)
            .min(end_ms);
        let span = (next_ms - cur).max(0);
        if hour < 24 && span > 0 {
            out.push((hour, span));
        }
        cur = next_ms;
    }
    out
}

#[derive(Default)]
struct DayStatsAccum {
    cats: IslandCategoryTotals,
    unlocks: i64,
    first_active_ms: Option<i64>,
    switches: i64,
    longest_focus_ms: i64,
    longest_focus_key: Option<AppKey>,
    apps: HashMap<AppKey, IslandCategoryTotals>,
}

/// 在单日范围内聚合分类时长、唤醒/解锁次数、切换次数、最长专注及应用排行（全程零字符串分配）。
fn compute_day_stats(day_start_ms: i64, sessions: &[LightSession]) -> DayStatsAccum {
    let mut acc = DayStatsAccum::default();
    let mut prev_active_end: Option<i64> = None;
    let mut prev_was_away = false;
    let mut prev_app_id: Option<i64> = None;

    // 连续专注段追踪：同一应用连续使用（允许 <= 60s 间隔）
    let mut focus_key: Option<AppKey> = None;
    let mut focus_end_ms: i64 = 0;
    let mut focus_dur_ms: i64 = 0;

    for s in sessions {
        let dur_ms = s.end_ms - s.start_ms;
        if dur_ms <= 0 {
            continue;
        }
        if s.stage == SessionStage::Away {
            if dur_ms >= AWAY_GAP_UNLOCK_MS {
                prev_was_away = true;
                focus_key = None;
                focus_dur_ms = 0;
            }
            continue;
        }

        acc.cats.add_kind(s.cat, dur_ms);
        acc.apps
            .entry(s.app_key)
            .or_default()
            .add_kind(s.cat, dur_ms);

        // 首次活跃时刻 & 唤醒/解锁计数
        if acc.first_active_ms.is_none() {
            acc.first_active_ms = Some(s.start_ms);
            if s.start_ms - day_start_ms >= MIDNIGHT_CARRYOVER_MS {
                acc.unlocks += 1;
            }
        } else if prev_was_away
            || prev_active_end.is_some_and(|pe| s.start_ms - pe >= AWAY_GAP_UNLOCK_MS)
        {
            acc.unlocks += 1;
        }
        prev_was_away = false;
        prev_active_end = Some(prev_active_end.map_or(s.end_ms, |pe| pe.max(s.end_ms)));

        // 应用切换次数
        if let Some(aid) = s.app_id {
            if let Some(prev) = prev_app_id {
                if prev != aid {
                    acc.switches += 1;
                }
            }
            prev_app_id = Some(aid);
        }

        // 最长单应用专注段
        let same_focus = focus_key == Some(s.app_key) && s.start_ms - focus_end_ms <= FOCUS_BRIDGE_GAP_MS;
        if same_focus {
            focus_dur_ms += dur_ms;
            focus_end_ms = focus_end_ms.max(s.end_ms);
        } else {
            focus_key = Some(s.app_key);
            focus_dur_ms = dur_ms;
            focus_end_ms = s.end_ms;
        }
        if focus_dur_ms > acc.longest_focus_ms {
            acc.longest_focus_ms = focus_dur_ms;
            acc.longest_focus_key = focus_key;
        }
    }

    acc
}

/// 仅查询上周期活跃日均时长：单表双列索引范围流式扫描，零 JOIN / 零中间 Vec / 零 HashMap。
fn compute_prev_period_daily_avg(
    conn: &Connection,
    start_date: NaiveDate,
    end_date: NaiveDate,
) -> AppResult<i64> {
    let num_days = ((end_date - start_date).num_days() + 1).max(1) as usize;
    let mut bounds = Vec::with_capacity(num_days);
    for offset in 0..num_days {
        let dk = format_day_key(start_date + Duration::days(offset as i64));
        bounds.push(local_day_bounds(&dk)?);
    }
    let lo = bounds[0].0;
    let hi = bounds[num_days - 1].1;
    let lookback_lo = lo.saturating_sub(SESSION_LOOKBACK_MS);

    let mut day_totals = vec![0i64; num_days];
    let mut stmt = conn.prepare_cached(
        "SELECT s.start_ms, s.end_ms
         FROM sr_sessions s
         WHERE s.start_ms >= ?1 AND s.start_ms < ?2 AND s.end_ms > ?3 AND s.stage != 'away'
         ORDER BY s.start_ms ASC",
    )?;
    let mut rows = stmt.query(params![lookback_lo, hi, lo])?;
    let mut cursor = 0usize;
    while let Some(r) = rows.next()? {
        let raw_start: i64 = r.get(0)?;
        let raw_end: i64 = r.get(1)?;
        let s_lo = raw_start.max(lo);
        let s_hi = raw_end.min(hi);
        if s_hi <= s_lo {
            continue;
        }
        while cursor < num_days && bounds[cursor].1 <= s_lo {
            cursor += 1;
        }
        let mut i = cursor;
        while i < num_days && bounds[i].0 < s_hi {
            let d_lo = s_lo.max(bounds[i].0);
            let d_hi = s_hi.min(bounds[i].1);
            if d_hi > d_lo {
                day_totals[i] += d_hi - d_lo;
            }
            i += 1;
        }
    }

    let mut active_days = 0i64;
    let mut total = 0i64;
    for ms in day_totals {
        if ms > 0 {
            active_days += 1;
            total += ms;
        }
    }
    if active_days == 0 {
        return Ok(0);
    }
    Ok(total / active_days)
}

fn compute_delta_pct(cur: i64, prev: i64) -> Option<i32> {
    if prev <= 0 {
        return None;
    }
    let pct = (((cur - prev) as f64 / prev as f64) * 100.0).round() as i32;
    Some(pct)
}

fn shift_month(year: i32, month: u32, delta_months: i32) -> (i32, u32) {
    let total = year * 12 + (month as i32 - 1) + delta_months;
    let ny = total.div_euclid(12);
    let nm = (total.rem_euclid(12) + 1) as u32;
    (ny, nm)
}

fn month_days(year: i32, month: u32) -> u32 {
    let first = NaiveDate::from_ymd_opt(year, month, 1).unwrap_or_else(|| Local::now().date_naive());
    let (ny, nm) = shift_month(year, month, 1);
    let next = NaiveDate::from_ymd_opt(ny, nm, 1).unwrap_or(first + Duration::days(30));
    (next - first).num_days().max(1) as u32
}

/// 灵动岛「屏幕使用时间」主查询入口。
pub fn query_island_dashboard(
    conn: &Connection,
    mode: &str,
    anchor_day_key: Option<&str>,
    monday_first: bool,
) -> AppResult<IslandScreenTimeDashboard> {
    let now_local = Local::now();
    let today_date = now_local.date_naive();
    let today_key = today_day_key();
    let current_hour = now_local.hour();
    let anchor = parse_day_key(anchor_day_key);

    match mode {
        "week" => query_week_dashboard(conn, anchor, today_date, &today_key, current_hour, monday_first),
        "month" => query_month_dashboard(conn, anchor, today_date, &today_key, current_hour, monday_first),
        _ => query_day_dashboard(conn, anchor, today_date, &today_key, current_hour),
    }
}

fn query_day_dashboard(
    conn: &Connection,
    anchor: NaiveDate,
    today_date: NaiveDate,
    today_key: &str,
    current_hour: u32,
) -> AppResult<IslandScreenTimeDashboard> {
    let day_key = format_day_key(anchor);
    let (day_start_ms, day_end_ms) = local_day_bounds(&day_key)?;
    let mut tables = LookupTables::load(conn)?;
    let sessions = load_light_sessions(conn, day_start_ms, day_end_ms, &mut tables)?;
    let stats = compute_day_stats(day_start_ms, &sessions);

    let mut hour_cats: [IslandCategoryTotals; 24] = std::array::from_fn(|_| IslandCategoryTotals::default());
    let mut hour_apps: [HashMap<AppKey, IslandCategoryTotals>; 24] =
        std::array::from_fn(|_| HashMap::new());
    let mut hour_switches = [0i64; 24];
    let mut prev_app_id: Option<i64> = None;
    let uniform_24h = day_end_ms - day_start_ms == STANDARD_DAY_MS;

    for s in &sessions {
        if s.stage == SessionStage::Away || s.end_ms <= s.start_ms {
            continue;
        }
        if uniform_24h {
            let mut cur = s.start_ms;
            while cur < s.end_ms {
                let h = ((cur - day_start_ms) / 3_600_000) as usize;
                let next_ms = (day_start_ms + (h as i64 + 1) * 3_600_000).min(s.end_ms);
                let span = next_ms - cur;
                if h < 24 && span > 0 {
                    let room = (3_600_000 - hour_cats[h].total_ms).max(0);
                    let add = span.min(room);
                    if add > 0 {
                        hour_cats[h].add_kind(s.cat, add);
                    }
                    hour_apps[h]
                        .entry(s.app_key)
                        .or_default()
                        .add_kind(s.cat, span);
                }
                cur = next_ms;
            }
        } else {
            for (h, span) in split_into_hours_dst(s.start_ms, s.end_ms) {
                if h < 24 {
                    let room = (3_600_000 - hour_cats[h].total_ms).max(0);
                    let add = span.min(room);
                    if add > 0 {
                        hour_cats[h].add_kind(s.cat, add);
                    }
                    hour_apps[h]
                        .entry(s.app_key)
                        .or_default()
                        .add_kind(s.cat, span);
                }
            }
        }

        if let Some(aid) = s.app_id {
            if let Some(prev) = prev_app_id {
                if prev != aid {
                    let hour_opt = if uniform_24h {
                        Some(((s.start_ms - day_start_ms) / 3_600_000) as usize)
                    } else {
                        Local
                            .timestamp_millis_opt(s.start_ms)
                            .earliest()
                            .map(|dt| dt.hour() as usize)
                    };
                    if let Some(h) = hour_opt {
                        if h < 24 {
                            hour_switches[h] += 1;
                        }
                    }
                }
            }
            prev_app_id = Some(aid);
        }
    }

    let is_today = anchor == today_date;
    let wd = weekday_sun0(anchor);
    let mut buckets = Vec::with_capacity(24);
    for h in 0..24 {
        buckets.push(IslandBucket {
            key: h.to_string(),
            index: h as u32,
            weekday: wd,
            is_current: is_today && h as u32 == current_hour,
            cats: std::mem::take(&mut hour_cats[h]),
            unlocks: 0,
            first_active_ms: None,
            switches: hour_switches[h],
            longest_focus_ms: 0,
            longest_focus_app: None,
            apps: tables.finalize_apps(std::mem::take(&mut hour_apps[h]), 12),
        });
    }

    let total_ms = stats.cats.total_ms;
    let active_days = u32::from(total_ms > 0);
    let longest_focus_app = stats
        .longest_focus_key
        .map(|k| tables.resolve_display_name(k));
    let apps = tables.finalize_apps(stats.apps, 24);

    Ok(IslandScreenTimeDashboard {
        mode: "day".into(),
        anchor_day_key: day_key.clone(),
        start_day_key: day_key.clone(),
        end_day_key: day_key.clone(),
        today_day_key: today_key.to_string(),
        current_hour,
        can_go_next: anchor < today_date,
        totals: stats.cats,
        daily_avg_ms: total_ms,
        active_days,
        prev_avg_ms: 0,
        delta_pct: None,
        unlocks: stats.unlocks,
        first_active_ms: stats.first_active_ms,
        switches: stats.switches,
        longest_focus_ms: stats.longest_focus_ms,
        longest_focus_app,
        longest_focus_day_key: Some(day_key),
        buckets,
        week_bands: Vec::new(),
        apps,
    })
}

fn query_multi_day_range(
    conn: &Connection,
    mode: &str,
    anchor: NaiveDate,
    start_date: NaiveDate,
    end_date: NaiveDate,
    prev_start: NaiveDate,
    prev_end: NaiveDate,
    today_date: NaiveDate,
    today_key: &str,
    current_hour: u32,
    week_bands: Vec<IslandWeekBand>,
) -> AppResult<IslandScreenTimeDashboard> {
    let num_days = ((end_date - start_date).num_days() + 1).max(1) as usize;
    let mut day_metas = Vec::with_capacity(num_days);
    for offset in 0..num_days {
        let d = start_date + Duration::days(offset as i64);
        let dk = format_day_key(d);
        let (d_start, d_end) = local_day_bounds(&dk)?;
        day_metas.push((d, dk, d_start, d_end));
    }
    let start_key = day_metas[0].1.clone();
    let end_key = day_metas[num_days - 1].1.clone();
    let range_lo = day_metas[0].2;
    let range_hi = day_metas[num_days - 1].3;

    let mut tables = LookupTables::load(conn)?;
    let sessions = load_light_sessions(conn, range_lo, range_hi, &mut tables)?;

    // 单调游标切分到各自然日桶（零时区格式化、零 String 克隆）
    let mut day_slices: Vec<Vec<LightSession>> = (0..num_days).map(|_| Vec::new()).collect();
    let mut cursor = 0usize;
    for s in sessions {
        while cursor < num_days && day_metas[cursor].3 <= s.start_ms {
            cursor += 1;
        }
        let mut i = cursor;
        while i < num_days && day_metas[i].2 < s.end_ms {
            let d_lo = s.start_ms.max(day_metas[i].2);
            let d_hi = s.end_ms.min(day_metas[i].3);
            if d_hi > d_lo {
                let mut piece = s;
                piece.start_ms = d_lo;
                piece.end_ms = d_hi;
                day_slices[i].push(piece);
            }
            i += 1;
        }
    }

    let mut totals = IslandCategoryTotals::default();
    let mut total_apps: HashMap<AppKey, IslandCategoryTotals> = HashMap::with_capacity(48);
    let mut total_unlocks = 0i64;
    let mut total_switches = 0i64;
    let mut active_days = 0u32;
    let mut longest_focus_ms = 0i64;
    let mut longest_focus_key: Option<AppKey> = None;
    let mut longest_focus_day_key: Option<String> = None;
    let mut buckets = Vec::with_capacity(num_days);

    for (offset, (d, dk, d_start, _)) in day_metas.into_iter().enumerate() {
        let st = compute_day_stats(d_start, &day_slices[offset]);

        if st.cats.total_ms > 0 {
            active_days += 1;
        }
        totals.merge_from(&st.cats);
        total_unlocks += st.unlocks;
        total_switches += st.switches;

        if st.longest_focus_ms > longest_focus_ms {
            longest_focus_ms = st.longest_focus_ms;
            longest_focus_key = st.longest_focus_key;
            longest_focus_day_key = Some(dk.clone());
        }

        // 合入周期级应用排行（零字符串克隆）
        for (&k, app_tot) in &st.apps {
            total_apps.entry(k).or_default().merge_from(app_tot);
        }

        let day_focus_app = st
            .longest_focus_key
            .map(|k| tables.resolve_display_name(k));

        buckets.push(IslandBucket {
            key: dk,
            index: d.day(),
            weekday: weekday_sun0(d),
            is_current: d == today_date,
            cats: st.cats,
            unlocks: st.unlocks,
            first_active_ms: st.first_active_ms,
            switches: st.switches,
            longest_focus_ms: st.longest_focus_ms,
            longest_focus_app: day_focus_app,
            apps: tables.finalize_apps(st.apps, 16),
        });
    }

    let daily_avg_ms = if active_days > 0 {
        totals.total_ms / i64::from(active_days)
    } else {
        0
    };
    let prev_avg_ms = compute_prev_period_daily_avg(conn, prev_start, prev_end)?;
    let delta_pct = compute_delta_pct(daily_avg_ms, prev_avg_ms);
    let longest_focus_app = longest_focus_key.map(|k| tables.resolve_display_name(k));

    Ok(IslandScreenTimeDashboard {
        mode: mode.into(),
        anchor_day_key: format_day_key(anchor),
        start_day_key: start_key,
        end_day_key: end_key,
        today_day_key: today_key.to_string(),
        current_hour,
        can_go_next: end_date < today_date,
        totals,
        daily_avg_ms,
        active_days,
        prev_avg_ms,
        delta_pct,
        unlocks: total_unlocks,
        first_active_ms: None,
        switches: total_switches,
        longest_focus_ms,
        longest_focus_app,
        longest_focus_day_key,
        buckets,
        week_bands,
        apps: tables.finalize_apps(total_apps, 28),
    })
}

fn query_week_dashboard(
    conn: &Connection,
    anchor: NaiveDate,
    today_date: NaiveDate,
    today_key: &str,
    current_hour: u32,
    monday_first: bool,
) -> AppResult<IslandScreenTimeDashboard> {
    let offset = if monday_first {
        anchor.weekday().num_days_from_monday() as i64
    } else {
        anchor.weekday().num_days_from_sunday() as i64
    };
    let start_date = anchor - Duration::days(offset);
    let end_date = start_date + Duration::days(6);
    let prev_start = start_date - Duration::days(7);
    let prev_end = start_date - Duration::days(1);

    query_multi_day_range(
        conn,
        "week",
        anchor,
        start_date,
        end_date,
        prev_start,
        prev_end,
        today_date,
        today_key,
        current_hour,
        Vec::new(),
    )
}

fn query_month_dashboard(
    conn: &Connection,
    anchor: NaiveDate,
    today_date: NaiveDate,
    today_key: &str,
    current_hour: u32,
    monday_first: bool,
) -> AppResult<IslandScreenTimeDashboard> {
    let year = anchor.year();
    let month = anchor.month();
    let first = NaiveDate::from_ymd_opt(year, month, 1)
        .ok_or_else(|| AppError::msg(format!("无效年月：{year}-{month}")))?;
    let days = month_days(year, month);
    let last = first + Duration::days(i64::from(days) - 1);

    let (py, pm) = shift_month(year, month, -1);
    let prev_first = NaiveDate::from_ymd_opt(py, pm, 1)
        .ok_or_else(|| AppError::msg(format!("无效上月：{py}-{pm}")))?;
    let prev_last = prev_first + Duration::days(i64::from(month_days(py, pm)) - 1);

    // 按周边界将当月切为 4–6 个周区间（如 1-5, 6-12, 13-19, 20-26, 27-31）
    let mut week_bands = Vec::new();
    let mut cur_start = 1u32;
    while cur_start <= days {
        let d_start = first + Duration::days(i64::from(cur_start - 1));
        let pos_in_week = if monday_first {
            d_start.weekday().num_days_from_monday()
        } else {
            d_start.weekday().num_days_from_sunday()
        };
        let rem_in_week = 6 - pos_in_week;
        let cur_end = (cur_start + rem_in_week).min(days);
        let d_end = first + Duration::days(i64::from(cur_end - 1));
        week_bands.push(IslandWeekBand {
            id: if cur_start == cur_end {
                format!("{cur_start}")
            } else {
                format!("{cur_start}–{cur_end}")
            },
            start_day: cur_start,
            end_day: cur_end,
            start_day_key: format_day_key(d_start),
            end_day_key: format_day_key(d_end),
            is_current: today_date >= d_start && today_date <= d_end,
        });
        cur_start = cur_end + 1;
    }

    query_multi_day_range(
        conn,
        "month",
        anchor,
        first,
        last,
        prev_first,
        prev_last,
        today_date,
        today_key,
        current_hour,
        week_bands,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn classify_island_category(exe_key: &str, domain: Option<&str>, stage: &str) -> &'static str {
        let flags = AppFlags::from_exe(exe_key);
        let dom = DomainClass::from_domain(domain.unwrap_or(""));
        match classify_fast(flags, dom, SessionStage::from_str(stage)) {
            CatKind::Productivity => "productivity",
            CatKind::Social => "social",
            CatKind::Browsing => "browsing",
            CatKind::Entertainment => "entertainment",
            CatKind::Other => "other",
        }
    }

    #[test]
    fn classifies_five_semantic_categories_cleanly() {
        assert_eq!(classify_island_category("code.exe", None, "flow"), "productivity");
        assert_eq!(
            classify_island_category("chrome.exe", Some("github.com"), "browse"),
            "productivity"
        );
        assert_eq!(classify_island_category("wechat.exe", None, "browse"), "social");
        assert_eq!(
            classify_island_category("msedge.exe", Some("x.com"), "browse"),
            "social"
        );
        assert_eq!(
            classify_island_category("chrome.exe", Some("example.org"), "browse"),
            "browsing"
        );
        assert_eq!(
            classify_island_category("tabbit browser.exe", None, "browse"),
            "browsing"
        );
        assert_eq!(
            classify_island_category("bilibili.exe", None, "distract"),
            "entertainment"
        );
        assert_eq!(
            classify_island_category("chrome.exe", Some("bilibili.com"), "flow"),
            "productivity"
        );
        assert_eq!(
            classify_island_category("explorer.exe", None, "browse"),
            "other"
        );
    }

    #[test]
    fn domain_matching_handles_subdomains_without_false_positives() {
        assert!(domain_matches("github.com", PRODUCTIVITY_DOMAINS));
        assert!(domain_matches("gist.github.com", PRODUCTIVITY_DOMAINS));
        assert!(!domain_matches("fakegithub.com", PRODUCTIVITY_DOMAINS));
        assert!(!domain_matches("", PRODUCTIVITY_DOMAINS));
    }
}
