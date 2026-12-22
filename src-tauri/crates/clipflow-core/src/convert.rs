//! 温暖换算与非评判文案系统（移植并适配自 Mystic-Stars/echo `echo-core/src/convert/`，GPL-3.0）。
//!
//! - 把冷冰冰的按键/点击/鼠标里程/滚轮/屏幕时长翻译成人能直观感受到的日常画面；
//! - 采用 `splitmix64` 按日期 + 盐值稳定选取模板，保证同一天/同一周打开不会每次刷新跳词。

use chrono::{Datelike, NaiveDate};

pub const KEYS_PER_CHAR: f64 = 2.5;
pub const CHARS_PER_PAGE: f64 = 300.0;
pub const CHARS_PER_WEIBO: f64 = 140.0;
pub const CHARS_PER_ESSAY: f64 = 800.0;
pub const NOTES_PER_CANON: f64 = 1000.0;

pub const TRACK_LAP_MM: f64 = 400_000.0;
pub const TIANANMEN_TO_PALACE_MM: f64 = 600_000.0;
pub const FOOTBALL_PITCH_MM: f64 = 105_000.0;

pub const SCROLL_MM_PER_NOTCH: f64 = 26.5;
pub const FLOOR_HEIGHT_MM: f64 = 3000.0;

pub const MOVIE_SECS: f64 = 7200.0;
pub const SONG_SECS: f64 = 240.0;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct InputSummaryCounts {
    pub keys: i64,
    pub clicks: i64,
    pub scroll: i64,
    pub mouse_mm: i64,
}

impl InputSummaryCounts {
    pub fn is_zero(self) -> bool {
        self.keys <= 0 && self.clicks <= 0 && self.scroll <= 0 && self.mouse_mm <= 0
    }
}

pub fn chars_typed(keys: i64) -> f64 {
    keys.max(0) as f64 / KEYS_PER_CHAR
}

pub fn book_pages(keys: i64) -> f64 {
    chars_typed(keys) / CHARS_PER_PAGE
}

pub fn weibo_posts(keys: i64) -> f64 {
    chars_typed(keys) / CHARS_PER_WEIBO
}

pub fn essays(keys: i64) -> f64 {
    chars_typed(keys) / CHARS_PER_ESSAY
}

pub fn canon_plays(keys: i64) -> f64 {
    keys.max(0) as f64 / NOTES_PER_CANON
}

pub fn track_laps(mouse_mm: i64) -> f64 {
    mouse_mm.max(0) as f64 / TRACK_LAP_MM
}

pub fn palace_walks(mouse_mm: i64) -> f64 {
    mouse_mm.max(0) as f64 / TIANANMEN_TO_PALACE_MM
}

pub fn football_pitches(mouse_mm: i64) -> f64 {
    mouse_mm.max(0) as f64 / FOOTBALL_PITCH_MM
}

pub fn scroll_floors(notches: i64) -> f64 {
    notches.max(0) as f64 * SCROLL_MM_PER_NOTCH / FLOOR_HEIGHT_MM
}

pub fn movies(secs: i64) -> f64 {
    secs.max(0) as f64 / MOVIE_SECS
}

pub fn songs(secs: i64) -> f64 {
    secs.max(0) as f64 / SONG_SECS
}

/// 换算数字：< 10 保留一位小数（去掉 `.0`），< 1 万取整，≥ 1 万用「万」。
pub fn format_amount(v: f64) -> String {
    let v = if v.is_finite() { v.max(0.0) } else { 0.0 };
    if v < 10.0 {
        let s = format!("{v:.1}");
        s.strip_suffix(".0").map(str::to_string).unwrap_or(s)
    } else if v < 10_000.0 {
        format!("{}", v.round() as i64)
    } else {
        let w = format!("{:.1}", v / 10_000.0);
        format!("{} 万", w.strip_suffix(".0").unwrap_or(&w))
    }
}

/// 时长：`3 小时 12 分`、`45 分钟`、`不到 1 分钟`。
pub fn format_duration(secs: i64) -> String {
    let mins = secs.max(0) / 60;
    match (mins / 60, mins % 60) {
        (0, 0) => "不到 1 分钟".to_string(),
        (0, m) => format!("{m} 分钟"),
        (h, 0) => format!("{h} 小时"),
        (h, m) => format!("{h} 小时 {m} 分"),
    }
}

/// splitmix64：把种子打散，保证相邻日期选到的模板也不一样。
fn mix(mut x: u64) -> u64 {
    x = x.wrapping_add(0x9E37_79B9_7F4A_7C15);
    x = (x ^ (x >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    x = (x ^ (x >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    x ^ (x >> 31)
}

pub fn stable_index(day: NaiveDate, salt: u64, len: usize) -> usize {
    if len == 0 {
        return 0;
    }
    let ord = i64::from(day.num_days_from_ce()) as u64;
    let seed = ord.wrapping_mul(31).wrapping_add(salt);
    (mix(seed) % len as u64) as usize
}

type Conv = (&'static str, fn(i64) -> f64);

const KEYS_TEMPLATES: &[Conv] = &[
    ("敲下的字，够打完 {n} 页《小王子》", book_pages),
    ("这些按键，差不多能写 {n} 条短动态", weibo_posts),
    ("这些字攒起来，够写 {n} 篇 800 字的作文", essays),
    ("敲键盘的力气，够弹 {n} 遍《卡农》啦", canon_plays),
];

const MOUSE_TEMPLATES: &[Conv] = &[
    ("鼠标绕着标准操场跑了 {n} 圈", track_laps),
    ("鼠标走的路，够从天安门走到故宫 {n} 次", palace_walks),
    ("鼠标跑过了 {n} 个标准足球场", football_pitches),
];

const SCROLL_TEMPLATES: &[&str] = &[
    "滚轮滑过了 {n} 层楼高的页面",
    "一路往下滚，划过了 {n} 层楼的高度",
];

const CLICK_TEMPLATES: &[&str] = &[
    "这些点击，够点 {n} 次赞",
    "点了 {n} 次赞的力气，都花在屏幕里了",
];

const SCREEN_TEMPLATES: &[Conv] = &[
    ("够看 {n} 部电影", movies),
    ("够听 {n} 首歌", songs),
];

fn pick_fn(templates: &[Conv], v: i64, day: NaiveDate, salt: u64) -> String {
    let (t, f) = templates[stable_index(day, salt, templates.len())];
    t.replace("{n}", &format_amount(f(v)))
}

pub fn pick_keys(keys: i64, day: NaiveDate) -> String {
    if keys <= 0 {
        return "键盘这段时间很安静".to_string();
    }
    pick_fn(KEYS_TEMPLATES, keys, day, 1)
}

pub fn pick_mouse(mouse_mm: i64, day: NaiveDate) -> String {
    if mouse_mm <= 0 {
        return "鼠标还没怎么出门".to_string();
    }
    pick_fn(MOUSE_TEMPLATES, mouse_mm, day, 2)
}

pub fn pick_scroll(notches: i64, day: NaiveDate) -> String {
    if notches <= 0 {
        return "滚轮很安静".to_string();
    }
    let idx = stable_index(day, 3, SCROLL_TEMPLATES.len());
    SCROLL_TEMPLATES[idx].replace("{n}", &format_amount(scroll_floors(notches)))
}

pub fn pick_clicks(clicks: i64, day: NaiveDate) -> String {
    if clicks <= 0 {
        return "还没点过几下".to_string();
    }
    let idx = stable_index(day, 4, CLICK_TEMPLATES.len());
    CLICK_TEMPLATES[idx].replace("{n}", &format_amount(clicks.max(0) as f64))
}

pub fn pick_screen_chip(secs: i64, day: NaiveDate) -> String {
    if secs < 60 {
        return "刚刚开始记录".to_string();
    }
    pick_fn(SCREEN_TEMPLATES, secs, day, 5)
}

pub fn pick_fun(input: InputSummaryCounts, screen_secs: i64, day: NaiveDate) -> Option<String> {
    let mut pool = Vec::new();
    if input.keys >= 100 {
        pool.push(pick_keys(input.keys, day));
    }
    if input.mouse_mm >= 20_000 {
        pool.push(pick_mouse(input.mouse_mm, day));
    }
    if input.scroll >= 80 {
        pool.push(pick_scroll(input.scroll, day));
    }
    if screen_secs >= 1800 {
        pool.push(format!("这段屏幕时间，{}", pick_screen_chip(screen_secs, day)));
    }
    if pool.is_empty() {
        return None;
    }
    let i = stable_index(day, 17, pool.len());
    Some(pool.swap_remove(i))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReportPeriodKind {
    Week,
    Month,
    Year,
}

impl ReportPeriodKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Week => "week",
            Self::Month => "month",
            Self::Year => "year",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "month" => Self::Month,
            "year" => Self::Year,
            _ => Self::Week,
        }
    }

    pub fn noun(self) -> &'static str {
        match self {
            Self::Week => "这一周",
            Self::Month => "这个月",
            Self::Year => "这一年",
        }
    }
}

/// 报告结尾总结句（只陈述，不评判多少好坏；`top_app = None` 时生成完全匿名的脱敏总结）。
pub fn report_summary_line(
    period: ReportPeriodKind,
    total_secs: i64,
    input: InputSummaryCounts,
    top_app: Option<&str>,
    seed_day: NaiveDate,
) -> String {
    let noun = period.noun();
    if total_secs <= 0 && input.is_zero() {
        return format!("{noun}我们没怎么见面，下次见");
    }
    let mut pool = vec![format!(
        "{noun}，你和屏幕一起度过了 {}",
        format_duration(total_secs)
    )];
    if let Some(app) = top_app.filter(|a| !a.trim().is_empty()) {
        pool.push(format!("{noun}，{app} 是你最常打开的那扇窗"));
    }
    if input.keys > 0 {
        pool.push(format!(
            "{noun}敲下的字，够打完 {} 页《小王子》",
            format_amount(book_pages(input.keys))
        ));
    }
    if input.mouse_mm > 0 {
        pool.push(format!(
            "{noun}鼠标绕操场跑了 {} 圈，辛苦啦",
            format_amount(track_laps(input.mouse_mm))
        ));
    }
    let i = stable_index(seed_day, 200 + period as u64, pool.len());
    pool.swap_remove(i)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stable_conversions_and_anonymous_summary_never_leak_app() {
        let day = NaiveDate::from_ymd_opt(2026, 12, 14).unwrap();
        assert_eq!(pick_keys(10_000, day), pick_keys(10_000, day));
        assert_eq!(format_duration(3 * 3600 + 12 * 60), "3 小时 12 分");
        assert_eq!(format_duration(45 * 60), "45 分钟");
        assert_eq!(format_duration(20), "不到 1 分钟");
        let anon = report_summary_line(
            ReportPeriodKind::Week,
            24 * 3600,
            InputSummaryCounts {
                keys: 50_000,
                clicks: 12_000,
                scroll: 3_000,
                mouse_mm: 800_000,
            },
            None,
            day,
        );
        assert!(!anon.contains("Chrome"));
    }
}
