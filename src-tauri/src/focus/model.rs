//! 专注计时器跨前后端 DTO、内部持久化行模型与纯计算工具。

use serde::{Deserialize, Serialize};

pub const DEFAULT_CATEGORY_COLOR: &str = "#5856d6";
pub const MIN_SAVE_FOCUS_MS: i64 = 60_000;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FocusCategory {
    pub id: String,
    pub parent_id: Option<String>,
    pub name: String,
    pub icon: String,
    pub color: String,
    pub archetype: String,
    pub default_mode: String,
    pub default_duration_ms: i64,
    pub auto_pause_static_ms: i64,
    pub audio_keeps_alive: bool,
    pub fullscreen_policy: String,
    pub sort_order: i64,
    pub builtin: bool,
    pub archived: bool,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FocusCategoryInput {
    pub id: Option<String>,
    pub parent_id: Option<String>,
    pub name: String,
    pub icon: Option<String>,
    pub color: Option<String>,
    pub archetype: Option<String>,
    pub default_mode: Option<String>,
    pub default_duration_ms: Option<i64>,
    pub auto_pause_static_ms: Option<i64>,
    pub audio_keeps_alive: Option<bool>,
    pub fullscreen_policy: Option<String>,
    pub archived: Option<bool>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FocusCategoryRule {
    pub id: i64,
    pub category_id: String,
    pub match_kind: String,
    pub pattern: String,
    pub verdict: String,
    pub priority: i32,
    pub enabled: bool,
    pub builtin: bool,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FocusCategoryRuleInput {
    pub id: Option<i64>,
    pub category_id: String,
    pub match_kind: String,
    pub pattern: String,
    pub verdict: String,
    pub priority: Option<i32>,
    pub enabled: Option<bool>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FocusStartInput {
    pub category_id: Option<String>,
    pub subcategory_id: Option<String>,
    pub task_title: Option<String>,
    pub mode: String,
    pub target_ms: Option<i64>,
    pub auto_pause_static_ms: Option<i64>,
    pub audio_keeps_alive: Option<bool>,
    pub auto_complete_at_zero: Option<bool>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FocusSpanDto {
    pub id: i64,
    pub kind: String,
    pub reason: Option<String>,
    pub start_ms: i64,
    pub end_ms: Option<i64>,
    pub triggered_at_ms: Option<i64>,
    pub undo_token: Option<String>,
    pub reverted: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FocusAutoPauseUndo {
    pub span_id: i64,
    pub undo_token: String,
    pub reason: String,
    pub frozen_since_ms: i64,
    pub triggered_at_ms: i64,
    pub retro_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FocusTimerSnapshot {
    pub active: bool,
    pub session_id: Option<String>,
    pub status: String,
    pub mode: String,
    pub category_id: Option<String>,
    pub subcategory_id: Option<String>,
    pub category_name: Option<String>,
    pub subcategory_name: Option<String>,
    pub category_color: String,
    pub task_title: String,
    pub started_at_ms: i64,
    pub target_ms: Option<i64>,
    pub net_focus_ms: i64,
    pub running_since_ms: Option<i64>,
    pub base_focus_ms: i64,
    pub overtime: bool,
    pub distracted: bool,
    pub current_distract_app: Option<String>,
    pub auto_pause_pending_undo: Option<FocusAutoPauseUndo>,
    pub tracking_supported: bool,
    pub screen_record_enabled: bool,
    pub capture_enabled: bool,
    pub widget_visible: bool,
    pub widget_popped_out: bool,
}

impl FocusTimerSnapshot {
    pub fn idle(tracking_supported: bool, sr_enabled: bool, cap_enabled: bool) -> Self {
        Self {
            active: false, session_id: None, status: "idle".into(), mode: "countdown".into(),
            category_id: None, subcategory_id: None, category_name: None, subcategory_name: None,
            category_color: DEFAULT_CATEGORY_COLOR.into(), task_title: String::new(),
            started_at_ms: 0, target_ms: None, net_focus_ms: 0, running_since_ms: None,
            base_focus_ms: 0, overtime: false, distracted: false, current_distract_app: None,
            auto_pause_pending_undo: None, tracking_supported,
            screen_record_enabled: sr_enabled, capture_enabled: cap_enabled,
            widget_visible: false, widget_popped_out: false,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FocusFinishResult {
    pub session_id: String,
    pub saved: bool,
    pub discarded_short: bool,
    pub review: Option<FocusReviewReport>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FocusTimelineSegment {
    pub start_ms: i64,
    pub end_ms: i64,
    pub kind: String,
    pub span_id: Option<i64>,
    pub undo_token: Option<String>,
    pub app_name: Option<String>,
    pub title: Option<String>,
    pub domain: Option<String>,
    pub exe_key: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FocusAwayAppItem {
    pub key: String,
    pub exe_key: String,
    pub display_name: String,
    pub domain: Option<String>,
    pub sample_title: Option<String>,
    pub total_ms: i64,
    pub visit_count: u32,
    pub max_single_ms: i64,
    pub is_recurring: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FocusStayedScreenItem {
    pub app_name: String,
    pub exe_key: String,
    pub title: String,
    pub domain: Option<String>,
    pub contiguous_ms: i64,
    pub total_ms: i64,
    pub dwell_start_ms: i64,
    pub dwell_end_ms: i64,
    pub frame_id: Option<i64>,
    pub file_rev: Option<i64>,
    pub is_private: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FocusReviewReport {
    pub session_id: String,
    pub status: String,
    pub mode: String,
    pub category_id: Option<String>,
    pub subcategory_id: Option<String>,
    pub category_name: Option<String>,
    pub subcategory_name: Option<String>,
    pub category_color: String,
    pub task_title: String,
    pub started_at_ms: i64,
    pub ended_at_ms: Option<i64>,
    pub target_ms: Option<i64>,
    pub net_focus_ms: i64,
    pub focused_ms: i64,
    pub distracted_ms: i64,
    pub paused_ms: i64,
    pub auto_paused_ms: i64,
    pub focus_rate: f64,
    pub auto_pause_count: i64,
    pub data_source: String,
    pub capture_enabled: bool,
    pub timeline: Vec<FocusTimelineSegment>,
    pub away_apps: Vec<FocusAwayAppItem>,
    pub stayed_screens: Vec<FocusStayedScreenItem>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FocusSessionSummary {
    pub id: String,
    pub category_id: Option<String>,
    pub subcategory_id: Option<String>,
    pub category_name: Option<String>,
    pub subcategory_name: Option<String>,
    pub category_color: String,
    pub task_title: String,
    pub mode: String,
    pub status: String,
    pub started_at_ms: i64,
    pub ended_at_ms: Option<i64>,
    pub net_focus_ms: i64,
    pub distracted_ms: i64,
    pub paused_ms: i64,
    pub focus_rate: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FocusRecentPreset {
    pub category_id: Option<String>,
    pub subcategory_id: Option<String>,
    pub category_name: Option<String>,
    pub subcategory_name: Option<String>,
    pub category_color: String,
    pub task_title: String,
    pub mode: String,
    pub target_ms: Option<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FocusRecurringDistractor {
    pub key: String,
    pub exe_key: String,
    pub display_name: String,
    pub domain: Option<String>,
    pub total_ms: i64,
    pub total_visits: u32,
    pub session_count: u32,
    pub total_sessions: u32,
    pub peak_hour_range: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FocusSubcategoryTotalItem {
    pub id: Option<String>,
    pub name: String,
    pub total_focus_ms: i64,
    pub session_count: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FocusCategoryTotalItem {
    pub id: Option<String>,
    pub name: String,
    pub color: String,
    pub total_focus_ms: i64,
    pub session_count: u32,
    pub subcategories: Vec<FocusSubcategoryTotalItem>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FocusInsightsReport {
    pub days: u32,
    pub total_sessions: u32,
    pub total_net_focus_ms: i64,
    pub total_distracted_ms: i64,
    pub total_paused_ms: i64,
    pub avg_focus_rate: f64,
    pub top_distractors: Vec<FocusRecurringDistractor>,
    pub category_breakdown: Vec<FocusCategoryTotalItem>,
}

/// 单次会话级分心覆盖规则（持久化在 `focus_sessions.override_rules_json`）。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FocusOverrideRule {
    pub match_kind: String,
    pub pattern: String,
    pub verdict: String,
}

/// 数据库 `focus_sessions` 完整行映射。
#[derive(Clone, Debug)]
pub struct FocusSessionRow {
    pub id: String,
    pub category_id: Option<String>,
    pub subcategory_id: Option<String>,
    pub category_name_snapshot: Option<String>,
    pub subcategory_name_snapshot: Option<String>,
    pub category_color_snapshot: Option<String>,
    pub task_title: String,
    pub mode: String,
    pub target_ms: Option<i64>,
    pub status: String,
    pub started_at_ms: i64,
    pub ended_at_ms: Option<i64>,
    pub last_heartbeat_ms: i64,
    pub auto_pause_static_ms: i64,
    pub audio_keeps_alive: bool,
    pub auto_pause_count: i64,
    pub auto_complete_at_zero: bool,
    pub override_rules_json: String,
    pub cached_summary_json: Option<String>,
}

/// 数据库 `focus_activity_slices` 行映射。
#[derive(Clone, Debug)]
pub struct FocusActivitySliceRow {
    pub session_id: String,
    pub start_ms: i64,
    pub end_ms: i64,
    pub app_id: Option<i64>,
    pub title_id: Option<i64>,
    pub exe_key: String,
    pub display_name: String,
    pub subwindow_name: String,
    pub domain: Option<String>,
    pub is_private: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct SpanTotals {
    pub base_focus_ms: i64,
    pub running_since_ms: Option<i64>,
    pub net_focus_ms: i64,
    pub manual_pause_ms: i64,
    pub auto_pause_ms: i64,
}

pub fn compute_span_totals(spans: &[FocusSpanDto], now_ms: i64) -> SpanTotals {
    let mut totals = SpanTotals::default();
    for sp in spans {
        match sp.kind.as_str() {
            "running" => {
                if let Some(end) = sp.end_ms {
                    totals.base_focus_ms += (end - sp.start_ms).max(0);
                } else {
                    totals.running_since_ms = Some(sp.start_ms);
                }
            }
            "manual_pause" => {
                let end = sp.end_ms.unwrap_or(now_ms);
                totals.manual_pause_ms += (end - sp.start_ms).max(0);
            }
            "auto_pause" => {
                let end = sp.end_ms.unwrap_or(now_ms);
                totals.auto_pause_ms += (end - sp.start_ms).max(0);
            }
            _ => {}
        }
    }
    let open_delta = totals
        .running_since_ms
        .map(|s| (now_ms - s).max(0))
        .unwrap_or(0);
    totals.net_focus_ms = totals.base_focus_ms + open_delta;
    totals
}

pub fn normalize_hex_color(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(hex) = trimmed.strip_prefix('#') {
        if hex.len() == 6 && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            return format!("#{}", hex.to_ascii_lowercase());
        }
    }
    DEFAULT_CATEGORY_COLOR.to_string()
}

pub fn parse_hex_rgb(hex: &str) -> u32 {
    let trimmed = hex.trim();
    if let Some(body) = trimmed.strip_prefix('#') {
        if body.len() == 6 {
            if let Ok(v) = u32::from_str_radix(body, 16) {
                return v & 0x00FF_FFFF;
            }
        }
    }
    0x0058_56D6
}

pub fn normalize_mode(raw: &str) -> &'static str {
    if raw.trim().eq_ignore_ascii_case("stopwatch") {
        "stopwatch"
    } else {
        "countdown"
    }
}

pub fn normalize_archetype(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "work" => "work",
        "game" => "game",
        "custom" => "custom",
        _ => "study",
    }
}

pub fn normalize_fullscreen_policy(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "always_on_top" => "always_on_top",
        "hide" => "hide",
        _ => "auto",
    }
}

pub fn normalize_rule_match_kind(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "app" => "app",
        "domain" => "domain",
        "title" => "title",
        _ => "keyword",
    }
}

pub fn normalize_verdict(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "aligned" => "aligned",
        "distract" => "distract",
        _ => "neutral",
    }
}
