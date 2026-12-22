//! 纯 Rust 健康提醒状态机与免打扰推迟队列（零 Tauri / 零 Win32 依赖）。
//!
//! 移植并适配自 Mystic-Stars/echo `echo-core/src/reminder/{mod,snooze,copy}.rs`（GPL-3.0）：
//! - 久坐 / 护眼 20-20-20 / 深夜 / 应用每日额度 四类健康提醒 + 「稍后提醒」Snooze + 「主动休息」；
//! - 全屏 / 演示 / 系统安静时间 / 自定义安静时段免打扰推迟队列（超时作废、休息自动撤销）；
//! - 纯输入 → 纯输出，可在 `cargo test -p clipflow-core` 中秒级验证全部边界条件。

use chrono::{Duration, Local, NaiveDate, TimeZone, Timelike};
use serde::{Deserialize, Serialize};

use crate::convert::{format_duration, stable_index};

pub const HISTORY_LIMIT: usize = 50;
pub const DEFAULT_SNOOZE_MINUTES: u32 = 10;
pub const MAX_SNOOZE_MINUTES: u32 = 240;
/// 深夜窗口终止钟点（默认凌晨 04:00，避免凌晨 1:00 被当成第二天白天）
pub const LATE_NIGHT_END_SECS: i64 = 4 * 3600;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct DndFlags {
    pub fullscreen: bool,
    pub presentation: bool,
    pub focus_assist: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AppLimitRule {
    pub exe_key: String,
    pub display_name: String,
    pub minutes_per_day: u32,
    pub enabled: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReminderConfig {
    pub sedentary_enabled: bool,
    pub sedentary_minutes: u32,
    pub sedentary_break_minutes: u32,
    pub eye_enabled: bool,
    pub eye_interval_minutes: u32,
    pub late_night_enabled: bool,
    pub late_night_after: String,
    pub app_limits: Vec<AppLimitRule>,
    pub dnd_when_fullscreen: bool,
    pub dnd_follow_focus_assist: bool,
    pub dnd_max_defer_minutes: u32,
    pub dnd_quiet_hours: bool,
    pub dnd_quiet_start: String,
    pub dnd_quiet_end: String,
}

impl Default for ReminderConfig {
    fn default() -> Self {
        Self {
            sedentary_enabled: true,
            sedentary_minutes: 50,
            sedentary_break_minutes: 5,
            eye_enabled: false,
            eye_interval_minutes: 20,
            late_night_enabled: true,
            late_night_after: "00:30".into(),
            app_limits: Vec::new(),
            dnd_when_fullscreen: true,
            dnd_follow_focus_assist: true,
            dnd_max_defer_minutes: 30,
            dnd_quiet_hours: false,
            dnd_quiet_start: "23:00".into(),
            dnd_quiet_end: "07:00".into(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ReminderKind {
    Sedentary {
        minutes: u32,
    },
    EyeCare,
    LateNight {
        after: String,
    },
    AppLimit {
        exe_key: String,
        display_name: String,
        limit_minutes: u32,
        used_minutes: u32,
        percent: u8,
    },
}

impl ReminderKind {
    pub fn slot(&self) -> String {
        match self {
            Self::Sedentary { .. } => "sedentary".into(),
            Self::EyeCare => "eye".into(),
            Self::LateNight { .. } => "late_night".into(),
            Self::AppLimit {
                exe_key, percent, ..
            } => format!("limit:{}:{percent}", exe_key.to_ascii_lowercase()),
        }
    }

    pub fn kind_key(&self) -> &'static str {
        match self {
            Self::Sedentary { .. } => "sedentary",
            Self::EyeCare => "eye",
            Self::LateNight { .. } => "late_night",
            Self::AppLimit { .. } => "app_limit",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SnoozeKind {
    Sedentary,
    Eye,
    LateNight,
}

impl SnoozeKind {
    pub fn parse(raw: &str) -> Option<Self> {
        let k = raw.trim().to_ascii_lowercase().replace('-', "_");
        match k.as_str() {
            "sedentary" => Some(Self::Sedentary),
            "eye" | "eye_care" | "eyecare" => Some(Self::Eye),
            "late_night" | "latenight" | "late" => Some(Self::LateNight),
            _ => None,
        }
    }

    pub fn of(kind: &ReminderKind) -> Option<Self> {
        match kind {
            ReminderKind::Sedentary { .. } => Some(Self::Sedentary),
            ReminderKind::EyeCare => Some(Self::Eye),
            ReminderKind::LateNight { .. } => Some(Self::LateNight),
            ReminderKind::AppLimit { .. } => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Snoozed {
    pub kind: SnoozeKind,
    pub due_at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingReminder {
    pub kind: ReminderKind,
    pub due_at: i64,
    #[serde(default)]
    pub deferred: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReminderHistoryEntry {
    pub ts_ms: i64,
    pub kind: String,
    pub title: String,
    pub body: String,
    #[serde(default)]
    pub deferred: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LimitFired {
    pub day: String,
    pub exe_key: String,
    pub percent: u8,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ReminderState {
    pub active_since: Option<i64>,
    pub away_since: Option<i64>,
    pub last_tick: Option<i64>,
    pub sedentary_anchor: Option<i64>,
    pub eye_anchor: Option<i64>,
    pub late_night_day: Option<String>,
    pub limits_fired: Vec<LimitFired>,
    pub pending: Vec<PendingReminder>,
    pub history: Vec<ReminderHistoryEntry>,
    pub snoozed: Vec<Snoozed>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Decision {
    Show { kind: ReminderKind, deferred: bool },
    Defer(ReminderKind),
}

pub struct TickInput<'a> {
    pub now_secs: i64,
    pub active: bool,
    pub away_since_secs: Option<i64>,
    pub dnd: DndFlags,
    pub app_usage_today_secs: &'a [(String, String, i64)],
}

pub fn parse_hhmm_minutes(raw: &str, fallback_mins: u32) -> u32 {
    if let Some((h, m)) = raw.trim().split_once(':') {
        if let (Ok(hh), Ok(mm)) = (h.parse::<u32>(), m.parse::<u32>()) {
            if hh < 24 && mm < 60 {
                return hh * 60 + mm;
            }
        }
    }
    fallback_mins
}

pub fn in_quiet_hours(now_minute_of_day: u32, cfg: &ReminderConfig) -> bool {
    if !cfg.dnd_quiet_hours {
        return false;
    }
    let start = parse_hhmm_minutes(&cfg.dnd_quiet_start, 23 * 60);
    let end = parse_hhmm_minutes(&cfg.dnd_quiet_end, 7 * 60);
    if start == end {
        return false;
    }
    if start < end {
        now_minute_of_day >= start && now_minute_of_day < end
    } else {
        now_minute_of_day >= start || now_minute_of_day < end
    }
}

pub fn in_late_window(secs_of_day: i64, after_secs: i64, day_start_secs: i64) -> bool {
    use std::cmp::Ordering::*;
    match after_secs.cmp(&day_start_secs) {
        Less => (after_secs..day_start_secs).contains(&secs_of_day),
        Greater => secs_of_day >= after_secs || secs_of_day < day_start_secs,
        Equal => false,
    }
}

fn local_day_and_secs(now_secs: i64) -> (NaiveDate, i64, String, String) {
    let dt = Local
        .timestamp_opt(now_secs, 0)
        .earliest()
        .unwrap_or_else(Local::now);
    let secs = i64::from(dt.num_seconds_from_midnight());
    let natural_day_key = dt.date_naive().format("%Y-%m-%d").to_string();
    // 凌晨 04:00 之前归属前一个熬夜逻辑日，避免 00:30 与 01:00 跨日重复弹深夜提醒
    let logical_date = if secs < LATE_NIGHT_END_SECS {
        dt.date_naive() - Duration::days(1)
    } else {
        dt.date_naive()
    };
    let late_night_day_key = logical_date.format("%Y-%m-%d").to_string();
    (logical_date, secs, natural_day_key, late_night_day_key)
}

fn pick<'a>(options: &[&'a str], day: NaiveDate, salt: u64) -> &'a str {
    options[stable_index(day, salt, options.len())]
}

/// 生成 Echo 风格温暖非评判提醒文案（直接移植自 `echo-core/src/reminder/copy.rs`）。
pub fn format_reminder_copy(kind: &ReminderKind, day: NaiveDate) -> (String, String, &'static str) {
    match kind {
        ReminderKind::Sedentary { minutes } => (
            pick(&["歇一会儿吧", "起来动一动", "伸个懒腰"], day, 300).to_string(),
            format!(
                "已经连续活跃了 {}，{}",
                format_duration(i64::from(*minutes) * 60),
                pick(
                    &[
                        "站起来走两步，歇一会再继续",
                        "喝口水，看看窗外吧",
                        "肩膀放松一下，会舒服一点",
                    ],
                    day,
                    301,
                )
            ),
            "好的",
        ),
        ReminderKind::EyeCare => (
            "看看远处".to_string(),
            pick(
                &[
                    "找个 6 米外的地方，远眺 20 秒",
                    "让眼睛休息 20 秒，看看窗外远处的东西",
                ],
                day,
                302,
            )
            .to_string(),
            "好的",
        ),
        ReminderKind::LateNight { after } => (
            "夜深了".to_string(),
            format!(
                "已经过了 {after}，{}",
                pick(
                    &["记得早点休息", "忙完手头这件就睡吧", "夜里安静，也别熬太久"],
                    day,
                    303,
                )
            ),
            "知道了",
        ),
        ReminderKind::AppLimit {
            exe_key,
            display_name,
            limit_minutes,
            used_minutes,
            percent,
        } => {
            let app = if !display_name.trim().is_empty() {
                display_name.trim()
            } else {
                exe_key
                    .strip_suffix(".exe")
                    .or_else(|| exe_key.strip_suffix(".EXE"))
                    .unwrap_or(exe_key)
            };
            let used = format_duration(i64::from(*used_minutes) * 60);
            if *percent >= 100 {
                (
                    format!("{app} 到今天的额度了"),
                    format!("今天已经用了 {used}，要不要换件事做做"),
                    "知道了",
                )
            } else {
                let left = limit_minutes.saturating_sub(*used_minutes);
                (
                    format!("{app} 今天用了 {used}"),
                    format!("离给自己定的额度还有 {left} 分钟"),
                    "知道了",
                )
            }
        }
    }
}

impl ReminderState {
    fn reset_activity(&mut self, at: i64) {
        self.active_since = Some(at);
        self.sedentary_anchor = Some(at);
        self.eye_anchor = Some(at);
        self.snoozed.retain(|s| s.kind == SnoozeKind::LateNight);
        self.pending.retain(|p| {
            !matches!(
                p.kind,
                ReminderKind::Sedentary { .. } | ReminderKind::EyeCare
            )
        });
    }

    /// 主动进入休息（例如灵动岛点击「歇 15m」）：把久坐/护眼锚点向后推迟，并撤销待发同类提醒。
    pub fn pause_for_rest(&mut self, minutes: u32, now_secs: i64) {
        let resume_at = now_secs + i64::from(minutes.clamp(1, MAX_SNOOZE_MINUTES)) * 60;
        self.active_since = Some(resume_at);
        self.sedentary_anchor = Some(resume_at);
        self.eye_anchor = Some(resume_at);
        self.snoozed.retain(|s| s.kind == SnoozeKind::LateNight);
        self.pending.retain(|p| {
            !matches!(
                p.kind,
                ReminderKind::Sedentary { .. } | ReminderKind::EyeCare
            )
        });
    }

    pub fn snooze(&mut self, kind: SnoozeKind, minutes: u32, now_secs: i64) {
        let due = now_secs + i64::from(minutes.clamp(1, MAX_SNOOZE_MINUTES)) * 60;
        self.snoozed.retain(|s| s.kind != kind);
        self.snoozed.push(Snoozed { kind, due_at: due });
        match kind {
            SnoozeKind::Sedentary => self.sedentary_anchor = Some(due),
            SnoozeKind::Eye => self.eye_anchor = Some(due),
            SnoozeKind::LateNight => {}
        }
        self.pending
            .retain(|p| SnoozeKind::of(&p.kind) != Some(kind));
    }

    fn take_due_snoozes(
        &mut self,
        now_secs: i64,
        local_secs: i64,
        cfg: &ReminderConfig,
    ) -> Vec<ReminderKind> {
        let (due, keep): (Vec<Snoozed>, Vec<Snoozed>) =
            self.snoozed.iter().copied().partition(|s| s.due_at <= now_secs);
        self.snoozed = keep;
        let mut out = Vec::new();
        let late_after_secs = i64::from(parse_hhmm_minutes(&cfg.late_night_after, 30)) * 60;
        for s in due {
            match s.kind {
                SnoozeKind::Sedentary if cfg.sedentary_enabled => {
                    let since = self.active_since.unwrap_or(now_secs);
                    out.push(ReminderKind::Sedentary {
                        minutes: ((now_secs - since).max(0) / 60) as u32,
                    });
                    self.sedentary_anchor = Some(now_secs);
                }
                SnoozeKind::Eye if cfg.eye_enabled => {
                    out.push(ReminderKind::EyeCare);
                    self.eye_anchor = Some(now_secs);
                }
                SnoozeKind::LateNight
                    if cfg.late_night_enabled
                        && in_late_window(local_secs, late_after_secs, LATE_NIGHT_END_SECS) =>
                {
                    out.push(ReminderKind::LateNight {
                        after: cfg.late_night_after.clone(),
                    });
                }
                _ => {}
            }
        }
        out
    }

    pub fn tick(&mut self, t: &TickInput<'_>, cfg: &ReminderConfig) -> Vec<Decision> {
        let now = t.now_secs;
        let break_secs = i64::from(cfg.sedentary_break_minutes.max(1)) * 60;
        let (logical_day, local_secs, natural_day_key, late_night_day_key) =
            local_day_and_secs(now);
        let mut due: Vec<ReminderKind> = Vec::new();

        if let Some(last) = self.last_tick {
            if now - last >= break_secs && self.away_since.is_none() {
                self.away_since = Some(last);
            }
        }
        self.last_tick = Some(now);

        if t.active {
            if let Some(a) = self.away_since.take() {
                if now - a >= break_secs {
                    self.reset_activity(now);
                }
            }
            if self.active_since.is_none() {
                self.reset_activity(now);
            }
            if cfg.sedentary_enabled && cfg.sedentary_minutes > 0 {
                let anchor = self.sedentary_anchor.unwrap_or(now);
                if now - anchor >= i64::from(cfg.sedentary_minutes) * 60 {
                    let minutes = ((now - self.active_since.unwrap_or(anchor)).max(60) / 60) as u32;
                    due.push(ReminderKind::Sedentary { minutes });
                    self.sedentary_anchor = Some(now);
                }
            }
            if cfg.eye_enabled && cfg.eye_interval_minutes > 0 {
                let anchor = self.eye_anchor.unwrap_or(now);
                if now - anchor >= i64::from(cfg.eye_interval_minutes) * 60 {
                    due.push(ReminderKind::EyeCare);
                    self.eye_anchor = Some(now);
                }
            }
            let late_after_secs = i64::from(parse_hhmm_minutes(&cfg.late_night_after, 30)) * 60;
            if cfg.late_night_enabled
                && in_late_window(local_secs, late_after_secs, LATE_NIGHT_END_SECS)
                && self.late_night_day.as_deref() != Some(late_night_day_key.as_str())
            {
                self.late_night_day = Some(late_night_day_key.clone());
                due.push(ReminderKind::LateNight {
                    after: cfg.late_night_after.clone(),
                });
            }
            due.extend(self.take_due_snoozes(now, local_secs, cfg));
        } else {
            let since = t.away_since_secs.unwrap_or(now).min(now);
            let a = self.away_since.get_or_insert(since);
            *a = (*a).min(since);
            if now - *a >= break_secs {
                self.active_since = None;
            }
        }

        // 应用每日额度按自然日统计，与 sr_sessions 当日查询窗口保持一致
        due.extend(self.check_limits(t, &natural_day_key, cfg));
        self.decide(due, t, logical_day, local_secs, cfg)
    }

    fn check_limits(
        &mut self,
        t: &TickInput<'_>,
        day_key: &str,
        cfg: &ReminderConfig,
    ) -> Vec<ReminderKind> {
        self.limits_fired.retain(|f| f.day == day_key);
        let mut out = Vec::new();
        for limit in cfg
            .app_limits
            .iter()
            .filter(|l| l.enabled && l.minutes_per_day > 0 && !l.exe_key.trim().is_empty())
        {
            let mut used_secs = 0i64;
            let mut resolved_name = limit.display_name.clone();
            for (exe, dname, secs) in t.app_usage_today_secs {
                if exe.eq_ignore_ascii_case(limit.exe_key.trim()) {
                    used_secs += *secs;
                    if resolved_name.is_empty() && !dname.is_empty() {
                        resolved_name = dname.clone();
                    }
                }
            }
            let limit_secs = i64::from(limit.minutes_per_day) * 60;
            let reached = if used_secs >= limit_secs {
                Some(100u8)
            } else if used_secs * 100 >= limit_secs * 80 {
                Some(80u8)
            } else {
                None
            };
            let Some(pct) = reached else { continue };
            let fired = |p: u8, v: &[LimitFired]| {
                v.iter()
                    .any(|f| f.percent == p && f.exe_key.eq_ignore_ascii_case(&limit.exe_key))
            };
            if fired(pct, &self.limits_fired) {
                continue;
            }
            for p in [80u8, 100].into_iter().filter(|&p| p <= pct) {
                if !fired(p, &self.limits_fired) {
                    self.limits_fired.push(LimitFired {
                        day: day_key.to_string(),
                        exe_key: limit.exe_key.clone(),
                        percent: p,
                    });
                }
            }
            out.push(ReminderKind::AppLimit {
                exe_key: limit.exe_key.clone(),
                display_name: resolved_name,
                limit_minutes: limit.minutes_per_day,
                used_minutes: (used_secs / 60) as u32,
                percent: pct,
            });
        }
        out
    }

    fn decide(
        &mut self,
        due: Vec<ReminderKind>,
        t: &TickInput<'_>,
        day: NaiveDate,
        local_secs: i64,
        cfg: &ReminderConfig,
    ) -> Vec<Decision> {
        let minute = (local_secs / 60) as u32;
        let blocked = (cfg.dnd_when_fullscreen && (t.dnd.fullscreen || t.dnd.presentation))
            || (cfg.dnd_follow_focus_assist && t.dnd.focus_assist)
            || in_quiet_hours(minute, cfg)
            || !t.active;
        let max_defer = i64::from(cfg.dnd_max_defer_minutes.max(5)) * 60;
        let late_after_secs = i64::from(parse_hhmm_minutes(&cfg.late_night_after, 30)) * 60;

        self.pending.retain(|p| {
            if t.now_secs - p.due_at > max_defer {
                return false;
            }
            match &p.kind {
                ReminderKind::LateNight { .. } => {
                    in_late_window(local_secs, late_after_secs, LATE_NIGHT_END_SECS)
                }
                _ => true,
            }
        });

        let mut out = Vec::new();
        if blocked {
            for kind in due {
                let slot = kind.slot();
                self.pending.retain(|p| p.kind.slot() != slot);
                self.pending.push(PendingReminder {
                    kind: kind.clone(),
                    due_at: t.now_secs,
                    deferred: true,
                });
                out.push(Decision::Defer(kind));
            }
            return out;
        }

        let mut show: Vec<(ReminderKind, bool)> = self
            .pending
            .drain(..)
            .map(|p| (p.kind, p.deferred))
            .collect();
        for kind in due {
            let slot = kind.slot();
            show.retain(|(k, _)| k.slot() != slot);
            show.push((kind, false));
        }

        let ts_ms = t.now_secs * 1000;
        for (kind, deferred) in show {
            let (title, body, _) = format_reminder_copy(&kind, day);
            self.history.push(ReminderHistoryEntry {
                ts_ms,
                kind: kind.kind_key().to_string(),
                title,
                body,
                deferred,
            });
            out.push(Decision::Show { kind, deferred });
        }
        let extra = self.history.len().saturating_sub(HISTORY_LIMIT);
        if extra > 0 {
            self.history.drain(..extra);
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sedentary_defers_during_fullscreen_and_flushes_after() {
        let mut cfg = ReminderConfig::default();
        cfg.late_night_enabled = false;
        let mut st = ReminderState::default();
        let t0 = 1_765_440_000i64;

        for min in 0..50 {
            let d = st.tick(
                &TickInput {
                    now_secs: t0 + min * 60,
                    active: true,
                    away_since_secs: None,
                    dnd: DndFlags::default(),
                    app_usage_today_secs: &[],
                },
                &cfg,
            );
            assert!(d.is_empty(), "should not fire before 50m (min={min})");
        }

        let d1 = st.tick(
            &TickInput {
                now_secs: t0 + 50 * 60,
                active: true,
                away_since_secs: None,
                dnd: DndFlags {
                    fullscreen: true,
                    ..Default::default()
                },
                app_usage_today_secs: &[],
            },
            &cfg,
        );
        assert!(matches!(
            d1.as_slice(),
            [Decision::Defer(ReminderKind::Sedentary { .. })]
        ));
        assert_eq!(st.pending.len(), 1);

        let d2 = st.tick(
            &TickInput {
                now_secs: t0 + 52 * 60,
                active: true,
                away_since_secs: None,
                dnd: DndFlags::default(),
                app_usage_today_secs: &[],
            },
            &cfg,
        );
        assert!(matches!(
            d2.as_slice(),
            [Decision::Show {
                kind: ReminderKind::Sedentary { .. },
                deferred: true
            }]
        ));
        assert!(st.pending.is_empty());
        assert_eq!(st.history.len(), 1);
    }

    #[test]
    fn snooze_delays_and_break_cancels() {
        let mut cfg = ReminderConfig::default();
        cfg.late_night_enabled = false;
        let mut st = ReminderState::default();
        let t0 = 1_765_440_000i64;
        let _ = st.tick(
            &TickInput {
                now_secs: t0,
                active: true,
                away_since_secs: None,
                dnd: DndFlags::default(),
                app_usage_today_secs: &[],
            },
            &cfg,
        );
        st.snooze(SnoozeKind::Sedentary, 10, t0);
        for min in 1..10 {
            assert!(st
                .tick(
                    &TickInput {
                        now_secs: t0 + min * 60,
                        active: true,
                        away_since_secs: None,
                        dnd: DndFlags::default(),
                        app_usage_today_secs: &[],
                    },
                    &cfg,
                )
                .is_empty());
        }
        let fired = st.tick(
            &TickInput {
                now_secs: t0 + 10 * 60,
                active: true,
                away_since_secs: None,
                dnd: DndFlags::default(),
                app_usage_today_secs: &[],
            },
            &cfg,
        );
        assert!(matches!(
            fired.as_slice(),
            [Decision::Show {
                kind: ReminderKind::Sedentary { .. },
                deferred: false
            }]
        ));

        let t1 = t0 + 10 * 60;
        st.snooze(SnoozeKind::Sedentary, 10, t1);
        let _ = st.tick(
            &TickInput {
                now_secs: t1 + 60,
                active: false,
                away_since_secs: Some(t1 + 60),
                dnd: DndFlags::default(),
                app_usage_today_secs: &[],
            },
            &cfg,
        );
        let _ = st.tick(
            &TickInput {
                now_secs: t1 + 7 * 60,
                active: true,
                away_since_secs: None,
                dnd: DndFlags::default(),
                app_usage_today_secs: &[],
            },
            &cfg,
        );
        assert!(st.snoozed.is_empty());
    }

    #[test]
    fn app_limit_fires_80_and_100_once() {
        let mut cfg = ReminderConfig::default();
        cfg.sedentary_enabled = false;
        cfg.late_night_enabled = false;
        cfg.app_limits.push(AppLimitRule {
            exe_key: "bilibili.exe".into(),
            display_name: "Bilibili".into(),
            minutes_per_day: 60,
            enabled: true,
        });
        let mut st = ReminderState::default();
        let t0 = 1_765_440_000i64;
        let usage80 = vec![("bilibili.exe".into(), "Bilibili".into(), 48 * 60)];
        let d80 = st.tick(
            &TickInput {
                now_secs: t0,
                active: true,
                away_since_secs: None,
                dnd: DndFlags::default(),
                app_usage_today_secs: &usage80,
            },
            &cfg,
        );
        assert!(matches!(
            d80.as_slice(),
            [Decision::Show {
                kind: ReminderKind::AppLimit { percent: 80, .. },
                ..
            }]
        ));
        let usage50 = vec![("bilibili.exe".into(), "Bilibili".into(), 50 * 60)];
        assert!(st
            .tick(
                &TickInput {
                    now_secs: t0 + 120,
                    active: true,
                    away_since_secs: None,
                    dnd: DndFlags::default(),
                    app_usage_today_secs: &usage50,
                },
                &cfg,
            )
            .is_empty());
    }

    #[test]
    fn rest_break_pushes_sedentary_and_clears_pending() {
        let mut cfg = ReminderConfig::default();
        cfg.late_night_enabled = false;
        let mut st = ReminderState::default();
        let t0 = 1_765_440_000i64;
        for min in 0..50 {
            let _ = st.tick(
                &TickInput {
                    now_secs: t0 + min * 60,
                    active: true,
                    away_since_secs: None,
                    dnd: DndFlags::default(),
                    app_usage_today_secs: &[],
                },
                &cfg,
            );
        }
        let _ = st.tick(
            &TickInput {
                now_secs: t0 + 50 * 60,
                active: true,
                away_since_secs: None,
                dnd: DndFlags {
                    fullscreen: true,
                    ..Default::default()
                },
                app_usage_today_secs: &[],
            },
            &cfg,
        );
        assert_eq!(st.pending.len(), 1);

        st.pause_for_rest(15, t0 + 50 * 60);
        assert!(st.pending.is_empty());
        assert!(st.snoozed.is_empty());
        let d_during = st.tick(
            &TickInput {
                now_secs: t0 + 51 * 60,
                active: true,
                away_since_secs: None,
                dnd: DndFlags::default(),
                app_usage_today_secs: &[],
            },
            &cfg,
        );
        assert!(d_during.is_empty());
    }

    #[test]
    fn quiet_hours_handles_overnight_and_daytime_ranges() {
        let mut cfg = ReminderConfig::default();
        cfg.dnd_quiet_hours = true;
        cfg.dnd_quiet_start = "23:00".into();
        cfg.dnd_quiet_end = "07:00".into();
        assert!(in_quiet_hours(23 * 60 + 30, &cfg));
        assert!(in_quiet_hours(2 * 60, &cfg));
        assert!(!in_quiet_hours(7 * 60, &cfg));
        assert!(!in_quiet_hours(14 * 60, &cfg));

        cfg.dnd_quiet_start = "13:00".into();
        cfg.dnd_quiet_end = "14:30".into();
        assert!(in_quiet_hours(13 * 60 + 15, &cfg));
        assert!(!in_quiet_hours(15 * 60, &cfg));
    }
}
