//! ClipFlow「屏幕时间」后台采集、视觉回溯、灵动岛 8 场景联动与服务调度核心。
//!
//! 工程约束：
//! - 2 秒轻量轮询：仅使用单调时钟 `Instant::now()` 累加时长差，绝不受手动改系统时间/夏令时回拨影响；
//! - 内存应用缓存：稳态下零图标提取、零多余磁盘写入，空载 CPU < 0.5%；
//! - 睡眠/锁屏边界：检测到采样步长跳变 > 15s 或 `on_system_resume()` 标志时，
//!   立即将中间断档写入 `source = 'away'`，绝不把睡眠 8 小时算进写代码时长；
//! - 伴随音轨（WASAPI）：每 10 秒低频采样活跃音频应用，写入 `sr_companion_spans`（不重复计入前台）；
//! - 视觉回溯抓帧（Phase 2）：256-bit dHash 帧差去重 + 截前/截后双检隐私守卫 + 敏感区域局部涂黑 + 500 MB 磁盘熔断；
//! - 灵动岛 8 场景桥接（Phase 3）：3 秒防抖窗口 + 状态跃迁定向推送。

pub mod assistant;
pub mod capture_worker;
pub mod dedupe;
pub mod dynamics;
pub mod island_bridge;
pub mod life;
pub mod memory_store;
pub mod privacy_guard;
pub mod pulse;
pub mod pulse_categories;
pub mod pulse_sensors;
pub mod rules;
pub mod storage_stats;
pub mod window;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use chrono::Duration as ChronoDuration;
use parking_lot::Mutex;
use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::error::{AppError, AppResult};
use crate::events;
use crate::screen_record::capture_worker::{CaptureContext, CaptureWorker};
use crate::screen_record::island_bridge::{IslandScreenTimePayload, SceneObservation};
use crate::state::state;
use crate::storage::notes::NoteItem;
use crate::storage::now_ms;
use crate::storage::screen_record::{
    self as repo, AppCardSummary, AppDetailReport, AskMemoryReply, DayOverview, ManualSessionInput,
    MonthOverview, SessionSliceInput, SidebarSummary, SrApp, SrCalendarEvent, SrEventItem,
    SrFrameItem, SrProject, SrRule, TitleDictParams, UpdateAppConfigInput, UpsertAppParams,
    UpsertCalendarEventInput, UpsertProjectInput, UpsertRuleInput, WeekOverview,
};
use crate::{clipboard, imaging, input_stats, platform};

pub use window::{open_window, WINDOW};

const POLL_INTERVAL: Duration = Duration::from_secs(2);
const COMPANION_EVERY_TICKS: u64 = 5; // 每 10 秒采样一次 WASAPI 伴随音频
const SLEEP_GAP_SECS: u64 = 15;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenRecordLiveTick {
    pub day_key: String,
    pub tracking_enabled: bool,
    pub capture_paused: bool,
    pub privacy_blur: bool,
    pub current_app: Option<String>,
    pub current_exe: Option<String>,
    pub current_title: Option<String>,
    pub current_stage: String,
    pub current_scene: String,
    pub is_video_learn: bool,
    pub continuous_stage_ms: i64,
    pub today_active_ms: i64,
    pub today_focus_pct: f64,
}

struct TrackerRuntime {
    enabled: AtomicBool,
    capture_paused: AtomicBool,
    privacy_blur: AtomicBool,
    resume_pending: AtomicBool,
    stop: AtomicBool,
    live: Mutex<LiveState>,
}

#[derive(Default)]
struct LiveState {
    current_app: Option<String>,
    current_exe: Option<String>,
    current_title: Option<String>,
    current_stage: String,
    current_scene: String,
    is_video_learn: bool,
    stage_started_ms: i64,
    last_flow_hwnd: u64,
    last_flow_exe: Option<String>,
    last_flow_app_name: Option<String>,
}

static RUNTIME: OnceLock<TrackerRuntime> = OnceLock::new();

fn rt() -> &'static TrackerRuntime {
    RUNTIME.get_or_init(|| TrackerRuntime {
        enabled: AtomicBool::new(true),
        capture_paused: AtomicBool::new(false),
        privacy_blur: AtomicBool::new(false),
        resume_pending: AtomicBool::new(false),
        stop: AtomicBool::new(false),
        live: Mutex::new(LiveState {
            current_stage: "browse".into(),
            current_scene: "browse".into(),
            ..Default::default()
        }),
    })
}

/// 启动后台屏幕时间采集线程（在 `RunEvent::Ready` 调用一次）。
pub fn start(app: &AppHandle) {
    let cfg = state(app).settings().screen_record;
    let r = rt();
    r.enabled.store(cfg.enabled, Ordering::Relaxed);
    r.capture_paused.store(!cfg.capture_enabled, Ordering::Relaxed);
    r.privacy_blur.store(cfg.privacy_blur, Ordering::Relaxed);

    let app = app.clone();
    pulse::start(&app);
    let _ = std::thread::Builder::new()
        .name("screen-record-tracker".into())
        .spawn(move || tracker_loop(app));
}

pub fn reconfigure(app: &AppHandle) {
    let cfg = state(app).settings().screen_record;
    let r = rt();
    r.enabled.store(cfg.enabled, Ordering::Relaxed);
    r.privacy_blur.store(cfg.privacy_blur, Ordering::Relaxed);
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, ());
}

pub fn on_system_resume() {
    rt().resume_pending.store(true, Ordering::SeqCst);
    pulse::on_system_resume();
}

pub fn shutdown() {
    rt().stop.store(true, Ordering::SeqCst);
    pulse::shutdown();
}

pub fn set_capture_paused(app: &AppHandle, paused: bool) -> bool {
    rt().capture_paused.store(paused, Ordering::Relaxed);
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, ());
    paused
}

pub fn set_privacy_blur(app: &AppHandle, blur: bool) -> bool {
    rt().privacy_blur.store(blur, Ordering::Relaxed);
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, ());
    blur
}

/// 唤回上一个深度心流窗口（供灵动岛分心轻提「切回原窗口 ↩」使用）。
pub fn focus_last_flow_window() -> bool {
    let (hwnd, exe) = {
        let l = rt().live.lock();
        (l.last_flow_hwnd, l.last_flow_exe.clone())
    };
    if hwnd != 0 && platform::focus_window_handle(hwnd) {
        return true;
    }
    if let Some(exe) = exe {
        return platform::focus_window_by_exe(&exe);
    }
    false
}

pub fn live_tick(app: &AppHandle) -> ScreenRecordLiveTick {
    let day_key = repo::today_day_key();
    let (active_ms, focus_pct) = state(app)
        .db
        .with(|c| {
            let day = repo::query_sidebar_summary(c, &day_key, None, None, true, false, false)?;
            Ok((day.totals.active_ms, day.focus_pct))
        })
        .unwrap_or((0, 0.0));

    let r = rt();
    let l = r.live.lock();
    let now = now_ms();
    let continuous = if l.stage_started_ms > 0 {
        (now - l.stage_started_ms).max(0)
    } else {
        0
    };

    ScreenRecordLiveTick {
        day_key,
        tracking_enabled: r.enabled.load(Ordering::Relaxed),
        capture_paused: r.capture_paused.load(Ordering::Relaxed),
        privacy_blur: r.privacy_blur.load(Ordering::Relaxed),
        current_app: l.current_app.clone(),
        current_exe: l.current_exe.clone(),
        current_title: l.current_title.clone(),
        current_stage: l.current_stage.clone(),
        current_scene: l.current_scene.clone(),
        is_video_learn: l.is_video_learn,
        continuous_stage_ms: continuous,
        today_active_ms: active_ms,
        today_focus_pct: focus_pct,
    }
}

fn tracker_loop(app: AppHandle) {
    let r = rt();
    let mut last_mono = Instant::now();
    let mut last_wall_ms = now_ms();
    let mut last_keys = input_stats::today_tick(&app).today_keystrokes;
    let mut app_cache: HashMap<String, SrApp> = HashMap::new();
    let mut tick_count: u64 = 0;
    let mut last_emit_stage = String::new();
    let mut last_emit_app = String::new();
    let mut capture_worker = CaptureWorker::default();
    let mut has_active_call = false;

    let mut cached_rules: Vec<SrRule> = Vec::new();
    let mut cached_projects: Vec<SrProject> = Vec::new();

    while !r.stop.load(Ordering::Relaxed) {
        std::thread::sleep(POLL_INTERVAL);
        if r.stop.load(Ordering::Relaxed) {
            break;
        }
        tick_count = tick_count.wrapping_add(1);

        let now_mono = Instant::now();
        let now_wall = now_ms();
        let mono_elapsed = now_mono.saturating_duration_since(last_mono);
        let wall_gap = now_wall - last_wall_ms;
        let resumed = r.resume_pending.swap(false, Ordering::SeqCst);

        if !r.enabled.load(Ordering::Relaxed) {
            last_mono = now_mono;
            last_wall_ms = now_wall;
            last_keys = input_stats::today_tick(&app).today_keystrokes;
            continue;
        }

        let st = state(&app);
        let cfg = st.settings().screen_record;

        // 睡眠 / 合盖休眠 / 唤醒断档保护：中间断档显式记为 away
        if resumed
            || mono_elapsed.as_secs() > SLEEP_GAP_SECS
            || wall_gap > (SLEEP_GAP_SECS as i64 * 1000)
        {
            let away_start = last_wall_ms;
            let away_end = now_wall;
            if away_end > away_start + 5_000 {
                let _ = st.db.with(|c| {
                    repo::record_session_slice(
                        c,
                        &SessionSliceInput {
                            start_ms: away_start,
                            end_ms: away_end,
                            app_id: None,
                            title_id: None,
                            stage: "away",
                            project_id: None,
                            rule_id: None,
                            source: "away",
                            manual_note: None,
                            keystrokes_delta: 0,
                        },
                    )
                });
            }
            last_mono = now_mono;
            last_wall_ms = now_wall;
            last_keys = input_stats::today_tick(&app).today_keystrokes;
            continue;
        }

        let step_ms = mono_elapsed.as_millis().min(15_000) as i64;
        if step_ms <= 0 {
            continue;
        }
        let seg_end = now_wall;
        let seg_start = seg_end - step_ms;

        let cur_keys = input_stats::today_tick(&app).today_keystrokes;
        let keys_delta = (cur_keys - last_keys).max(0);
        last_keys = cur_keys;
        let kpm = ((keys_delta as f64 / (step_ms as f64 / 60_000.0)).round() as i64).clamp(0, 1200);

        if tick_count == 1 || tick_count % 5 == 0 {
            if let Ok((rules, projects)) = st
                .db
                .with(|c| Ok((repo::list_rules(c)?, repo::list_projects(c)?)))
            {
                cached_rules = rules;
                cached_projects = projects;
            }
        }

        // 每 10 秒采集一次 WASAPI 后台伴随音频（音乐 / 语音会议）
        if tick_count % COMPANION_EVERY_TICKS == 0 {
            let audio_apps = platform::list_active_audio_apps();
            has_active_call = audio_apps.iter().any(|a| a.is_call_like);
            if !audio_apps.is_empty() {
                let comp_end = seg_end;
                let comp_start =
                    comp_end - (POLL_INTERVAL.as_millis() as i64 * COMPANION_EVERY_TICKS as i64);
                for a in audio_apps {
                    let kind = if a.is_call_like { "call" } else { "music" };
                    let app_id = app_cache.get(&a.exe_key).map(|c| c.id);
                    let _ = st.db.with(|c| {
                        repo::record_companion_slice(
                            c,
                            comp_start,
                            comp_end,
                            kind,
                            &a.display_name,
                            app_id,
                        )
                    });
                }
            }
        }

        let (collect_activity, collect_idle) = pulse::activity_and_idle_enabled();
        let sample = platform::sample_active_window();
        let idle_limit_ms = cfg.idle_away_secs.clamp(30, 3600) * 1000;
        let is_away = sample.is_locked_or_inactive || sample.idle_ms >= idle_limit_ms;

        if is_away {
            if collect_idle {
                let _ = st.db.with(|c| {
                    repo::record_session_slice(
                        c,
                        &SessionSliceInput {
                            start_ms: seg_start,
                            end_ms: seg_end,
                            app_id: None,
                            title_id: None,
                            stage: "away",
                            project_id: None,
                            rule_id: None,
                            source: "away",
                            manual_note: None,
                            keystrokes_delta: 0,
                        },
                    )
                });
            }
            let mut l = r.live.lock();
            if l.current_stage != "away" {
                l.stage_started_ms = seg_start;
            }
            l.current_app = None;
            l.current_exe = None;
            l.current_title = None;
            l.current_stage = "away".into();
            l.current_scene = "rest".into();
            l.is_video_learn = false;
        } else if !collect_activity {
            let mut l = r.live.lock();
            l.current_app = None;
            l.current_exe = None;
            l.current_title = None;
        } else {
            let app_row = if let Some(c) = app_cache.get(&sample.exe_key) {
                Some(c.clone())
            } else {
                let icon_rel = sample
                    .exe_path
                    .as_deref()
                    .and_then(|p| clipboard::app_icon(&app, p));
                let dom_color = icon_rel.as_deref().and_then(|rel| {
                    let img = imaging::load(&st.paths.abs(rel)).ok()?;
                    let [red, green, blue] = imaging::header_color(&img)?;
                    Some(format!("#{red:02x}{green:02x}{blue:02x}"))
                });
                let default_stage = rules::infer_default_stage(&sample.exe_key);
                let exe_path_str = sample
                    .exe_path
                    .as_ref()
                    .map(|p| p.to_string_lossy().into_owned());

                match st.db.with(|c| {
                    repo::upsert_app(
                        c,
                        &UpsertAppParams {
                            exe_key: &sample.exe_key,
                            display_name: &sample.display_name,
                            exe_path: exe_path_str.as_deref(),
                            icon_rel_path: icon_rel.as_deref(),
                            dominant_color: dom_color.as_deref(),
                            default_stage,
                        },
                    )
                }) {
                    Ok(row) => {
                        app_cache.insert(sample.exe_key.clone(), row.clone());
                        Some(row)
                    }
                    Err(err) => {
                        tracing::debug!("写入屏幕时间应用档案失败：{err}");
                        None
                    }
                }
            };

            if let Some(app_row) = app_row {
                if app_row.privacy_mode != "ignore" {
                    let parsed = rules::parse_window_title(&sample.exe_key, &sample.title);
                    let outcome = rules::classify(
                        &sample.exe_key,
                        Some(app_row.id),
                        &app_row.default_stage,
                        &sample.title,
                        &parsed,
                        &cached_rules,
                        &cached_projects,
                    );

                    let (title_id, session_id) = st
                        .db
                        .with(|c| {
                            let tid = if !sample.title.is_empty() {
                                Some(repo::upsert_title(
                                    c,
                                    &TitleDictParams {
                                        app_id: app_row.id,
                                        raw_title: &sample.title,
                                        subwindow_name: &parsed.subwindow_name,
                                        domain: parsed.domain.as_deref(),
                                        file_path: parsed.file_path.as_deref(),
                                        git_repo: parsed.git_repo.as_deref(),
                                    },
                                )?)
                            } else {
                                None
                            };
                            if let Some(rid) = outcome.rule_id {
                                let _ = repo::increment_rule_hit(c, rid);
                            }
                            let sid = repo::record_session_slice(
                                c,
                                &SessionSliceInput {
                                    start_ms: seg_start,
                                    end_ms: seg_end,
                                    app_id: Some(app_row.id),
                                    title_id: tid,
                                    stage: &outcome.stage,
                                    project_id: outcome.project_id.as_deref(),
                                    rule_id: outcome.rule_id,
                                    source: "auto",
                                    manual_note: None,
                                    keystrokes_delta: keys_delta,
                                },
                            )?;
                            Ok((tid, sid))
                        })
                        .unwrap_or((None, None));

                    let is_private_window = privacy_guard::check_capture_allowed(
                        &app_row.exe_key,
                        &sample.title,
                        &app_row.privacy_mode,
                        cfg.skip_private_windows,
                    )
                    .is_err();

                    // Phase 2: 视觉回溯抓帧（仅在开启抓帧且未暂停、非自身窗口时执行）
                    if !r.capture_paused.load(Ordering::Relaxed) && !sample.is_own_process {
                        let captured = capture_worker.maybe_capture(
                            &app,
                            &CaptureContext {
                                app_row: &app_row,
                                hwnd: sample.hwnd,
                                session_id,
                                title_id,
                                raw_title: &sample.title,
                                subwindow_name: &parsed.subwindow_name,
                                domain: parsed.domain.as_deref(),
                                kpm,
                            },
                        );
                        if captured {
                            let _ = app.emit(events::SCREEN_RECORD_CHANGED, ());
                        }
                    }

                    // 8 大灵动岛场景映射
                    let scene = if is_private_window {
                        "privacy"
                    } else if has_active_call {
                        "call"
                    } else if outcome.is_video_learn {
                        "video_learn"
                    } else if outcome.stage == "distract" {
                        "distract"
                    } else if outcome.stage == "flow" {
                        "flow"
                    } else if outcome.stage == "create" {
                        "create"
                    } else {
                        "browse"
                    };

                    let return_app_name = {
                        let mut l = r.live.lock();
                        if l.current_stage != outcome.stage {
                            l.stage_started_ms = seg_start;
                        }
                        l.current_app = Some(app_row.display_name.clone());
                        l.current_exe = Some(sample.exe_key.clone());
                        l.current_title = Some(parsed.subwindow_name.clone());
                        l.current_stage = outcome.stage.clone();
                        l.current_scene = scene.to_string();
                        l.is_video_learn = outcome.is_video_learn;
                        if matches!(outcome.stage.as_str(), "flow" | "create")
                            && !sample.is_own_process
                        {
                            l.last_flow_hwnd = sample.hwnd;
                            l.last_flow_exe = Some(sample.exe_key.clone());
                            l.last_flow_app_name = Some(app_row.display_name.clone());
                        }
                        l.last_flow_app_name.clone()
                    };

                    // Phase 3: 向灵动岛桥接器上报观察（3 秒防抖 + 状态跃迁定向推送）
                    let day_key = repo::today_day_key();
                    let totals_summary = st
                        .db
                        .with(|c| {
                            repo::query_sidebar_summary(c, &day_key, None, None, true, false, false)
                        })
                        .ok();
                    let today_active_ms = totals_summary
                        .as_ref()
                        .map(|s| s.totals.active_ms)
                        .unwrap_or(0);
                    let today_focus_ms = totals_summary
                        .as_ref()
                        .map(|s| s.totals.flow_ms + s.totals.create_ms)
                        .unwrap_or(0);
                    let today_distract_ms = totals_summary
                        .as_ref()
                        .map(|s| s.totals.distract_ms)
                        .unwrap_or(0);
                    let today_focus_pct = totals_summary
                        .as_ref()
                        .map(|s| s.focus_pct)
                        .unwrap_or(0.0);

                    island_bridge::observe_and_maybe_emit(
                        &app,
                        &SceneObservation {
                            raw_scene: scene,
                            app_name: &app_row.display_name,
                            exe_key: &app_row.exe_key,
                            subwindow_name: &parsed.subwindow_name,
                            domain: parsed.domain.as_deref(),
                            stage: &outcome.stage,
                            return_app_name: return_app_name.as_deref(),
                            today_active_ms,
                            today_focus_ms,
                            today_distract_ms,
                            today_focus_pct,
                            focus_goal_ms: i64::from(cfg.daily_focus_goal_mins.max(30)) * 60_000,
                            distract_budget_ms: i64::from(cfg.daily_distract_budget_mins.max(10))
                                * 60_000,
                            drift_nudge_ms: i64::from(cfg.drift_nudge_mins.max(3)) * 60_000,
                            privacy_shield: is_private_window,
                            capture_paused: r.capture_paused.load(Ordering::Relaxed),
                            island_sync_enabled: cfg.island_sync,
                        },
                    );

                    if last_emit_stage != outcome.stage
                        || last_emit_app != app_row.display_name
                        || tick_count % 5 == 0
                    {
                        last_emit_stage = outcome.stage;
                        last_emit_app = app_row.display_name;
                        let tick = live_tick(&app);
                        let _ = app.emit(events::SCREEN_RECORD_TICK, &tick);
                    }
                }
            }
        }

        if tick_count % 15 == 0 {
            app_cache.clear();
        }

        // 每 5 分钟检查一次后台自动动态归纳（仅开启 auto_summarize 且配置了可用模型时触发）
        if tick_count % 150 == 0
            && cfg.auto_summarize
            && dynamics::effective_moments_model_spec(&app).is_some()
        {
            let _ = dynamics::start_batch_run(app.clone(), None, None, false);
        }

        last_mono = now_mono;
        last_wall_ms = now_wall;
    }
}

// ───────────────────────── 对外查询 / 写入门面 ─────────────────────────

pub fn query_day_overview(app: &AppHandle, day_key: Option<&str>) -> AppResult<DayOverview> {
    let dk = day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    state(app).db.with(|c| repo::query_day_overview(c, &dk))
}

pub fn query_week_overview(app: &AppHandle, end_day_key: Option<&str>) -> AppResult<WeekOverview> {
    let dk = end_day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    state(app).db.with(|c| repo::query_week_overview(c, &dk))
}

pub fn query_month_overview(app: &AppHandle, year: i32, month: u32) -> AppResult<MonthOverview> {
    state(app)
        .db
        .with(|c| repo::query_month_overview(c, year, month))
}

pub fn query_sidebar_summary(app: &AppHandle, day_key: Option<&str>) -> AppResult<SidebarSummary> {
    let dk = day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    let r = rt();
    let (cur_app, cur_stage) = {
        let l = r.live.lock();
        (l.current_app.clone(), Some(l.current_stage.clone()))
    };
    state(app).db.with(|c| {
        repo::query_sidebar_summary(
            c,
            &dk,
            cur_app,
            cur_stage,
            r.enabled.load(Ordering::Relaxed),
            r.capture_paused.load(Ordering::Relaxed),
            r.privacy_blur.load(Ordering::Relaxed),
        )
    })
}

pub fn query_apps_summary(app: &AppHandle, day_key: Option<&str>) -> AppResult<Vec<AppCardSummary>> {
    let dk = day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    state(app).db.with(|c| repo::query_apps_summary(c, &dk))
}

pub fn query_app_detail(
    app: &AppHandle,
    app_id: i64,
    day_key: Option<&str>,
    range_days: i64,
) -> AppResult<AppDetailReport> {
    let dk = day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    state(app)
        .db
        .with(|c| repo::query_app_detail(c, app_id, &dk, range_days))
}

pub fn search_frames(
    app: &AppHandle,
    query: &str,
    app_id: Option<i64>,
    day_key: Option<&str>,
    starred_only: bool,
    limit: i64,
) -> AppResult<Vec<SrFrameItem>> {
    state(app)
        .db
        .with(|c| repo::search_frames_fts(c, query, app_id, day_key, starred_only, limit))
}

pub fn list_replay_frames(
    app: &AppHandle,
    end_day_key: Option<&str>,
    range_days: i64,
    app_id: Option<i64>,
) -> AppResult<Vec<SrFrameItem>> {
    let dk = end_day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    let end_date = repo::parse_day_key(&dk)?;
    let start_date = end_date - ChronoDuration::days(range_days.clamp(1, 30) - 1);
    let (start_ms, _) = repo::local_day_bounds(&start_date.format("%Y-%m-%d").to_string())?;
    let (_, end_ms) = repo::local_day_bounds(&dk)?;
    state(app)
        .db
        .with(|c| repo::list_frames_in_range(c, start_ms, end_ms, app_id, 800))
}

pub fn export_replay_gif(
    app: &AppHandle,
    rel_paths: &[String],
    fps: u16,
) -> AppResult<String> {
    let st = state(app);
    let out_dir = st.paths.root().join("screen_record").join("exports");
    let file_name = format!("replay-{}.gif", chrono::Local::now().format("%Y%m%d-%H%M%S"));
    let out_path: PathBuf = out_dir.join(file_name);
    capture_worker::export_replay_gif(app, rel_paths, fps, &out_path)?;
    Ok(out_path.to_string_lossy().into_owned())
}

pub fn delete_app_frames(app: &AppHandle, app_id: i64) -> AppResult<usize> {
    let st = state(app);
    let cfg = st.settings().screen_record;
    let rels = st.db.with(|c| repo::delete_app_frames(c, app_id))?;
    let count = rels.len();
    for rel in rels {
        let _ = std::fs::remove_file(storage_stats::resolve_frame_abs_path(&st.paths, &cfg, &rel));
    }
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, ());
    Ok(count)
}

pub fn delete_frame(app: &AppHandle, frame_id: i64) -> AppResult<bool> {
    let st = state(app);
    let cfg = st.settings().screen_record;
    let rel = st.db.with(|c| repo::delete_frame_by_id(c, frame_id))?;
    if let Some(rel) = rel {
        let _ = std::fs::remove_file(storage_stats::resolve_frame_abs_path(&st.paths, &cfg, &rel));
        let _ = app.emit(events::SCREEN_RECORD_CHANGED, ());
        return Ok(true);
    }
    Ok(false)
}

pub fn insert_manual_session(app: &AppHandle, input: ManualSessionInput) -> AppResult<i64> {
    let id = state(app)
        .db
        .with(|c| repo::insert_manual_session(c, &input))?;
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, ());
    Ok(id)
}

pub fn list_projects(app: &AppHandle) -> AppResult<Vec<SrProject>> {
    state(app).db.with(|c| repo::list_projects(c))
}

pub fn upsert_project(app: &AppHandle, input: UpsertProjectInput) -> AppResult<SrProject> {
    let proj = state(app).db.with(|c| repo::upsert_project(c, &input))?;
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, ());
    Ok(proj)
}

pub fn delete_project(app: &AppHandle, id: &str) -> AppResult<bool> {
    let ok = state(app).db.with(|c| repo::delete_project(c, id))?;
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, ());
    Ok(ok)
}

pub fn list_rules(app: &AppHandle) -> AppResult<Vec<SrRule>> {
    state(app).db.with(|c| repo::list_rules(c))
}

pub fn create_rule(app: &AppHandle, input: UpsertRuleInput) -> AppResult<SrRule> {
    let rule = state(app).db.with(|c| {
        let r = repo::create_rule(c, &input)?;
        let _ = repo::reclassify_recent_sessions(c, 7);
        Ok(r)
    })?;
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, ());
    Ok(rule)
}

pub fn toggle_rule(app: &AppHandle, id: i64, enabled: bool) -> AppResult<bool> {
    let ok = state(app).db.with(|c| {
        let changed = repo::toggle_rule(c, id, enabled)?;
        if changed {
            let _ = repo::reclassify_recent_sessions(c, 7);
        }
        Ok(changed)
    })?;
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, ());
    Ok(ok)
}

pub fn delete_rule(app: &AppHandle, id: i64) -> AppResult<bool> {
    let ok = state(app).db.with(|c| {
        let changed = repo::delete_rule(c, id)?;
        if changed {
            let _ = repo::reclassify_recent_sessions(c, 7);
        }
        Ok(changed)
    })?;
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, ());
    Ok(ok)
}

pub fn reclassify_recent_sessions(app: &AppHandle, days: i64) -> AppResult<usize> {
    let count = state(app)
        .db
        .with(|c| repo::reclassify_recent_sessions(c, days))?;
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, ());
    Ok(count)
}

pub fn upsert_calendar_event(
    app: &AppHandle,
    input: UpsertCalendarEventInput,
) -> AppResult<SrCalendarEvent> {
    let ev = state(app)
        .db
        .with(|c| repo::upsert_calendar_event(c, &input))?;
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, ());
    Ok(ev)
}

pub fn delete_calendar_event(app: &AppHandle, id: &str) -> AppResult<bool> {
    let ok = state(app)
        .db
        .with(|c| repo::delete_calendar_event(c, id))?;
    if ok {
        let _ = app.emit(events::SCREEN_RECORD_CHANGED, ());
    }
    Ok(ok)
}

/// 一键复制回溯截帧原图到系统剪贴板（供 Lightbox 生产力动作使用）。
pub fn copy_frame_image(app: &AppHandle, frame_id: i64) -> AppResult<()> {
    let st = state(app);
    let cfg = st.settings().screen_record;
    let Some(frame) = st.db.with(|c| repo::get_frame_by_id(c, frame_id))? else {
        return Err(AppError::msg("未找到对应的回溯截帧"));
    };
    let abs = storage_stats::resolve_frame_abs_path(&st.paths, &cfg, &frame.rel_path);
    if !abs.is_file() {
        return Err(AppError::msg("截帧图片文件不存在"));
    }
    let bytes = std::fs::read(&abs)?;
    let img = image::load_from_memory(&bytes)
        .map_err(|e| AppError::msg(format!("解码截帧图片失败：{e}")))?
        .to_rgba8();
    let payload = platform::ClipboardPayload::Image {
        image: img,
        png: None,
    };
    clipboard::write_own(app, &payload, None)
}

/// 一键将当前视觉回溯截帧（图片 + OCR 文字）生成一张 ClipFlow 桌面便签并立即弹出。
pub fn frame_to_note(app: &AppHandle, frame_id: i64) -> AppResult<NoteItem> {
    let st = state(app);
    let cfg = st.settings().screen_record;
    let Some(frame) = st.db.with(|c| repo::get_frame_by_id(c, frame_id))? else {
        return Err(AppError::msg("未找到对应的回溯截帧"));
    };
    let abs = storage_stats::resolve_frame_abs_path(&st.paths, &cfg, &frame.rel_path);
    if !abs.is_file() {
        return Err(AppError::msg("截帧图片文件不存在"));
    }
    let ext = abs
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .filter(|e| matches!(e.as_str(), "jpg" | "jpeg" | "png" | "webp"))
        .unwrap_or_else(|| "jpg".into());
    let note_rel = st.paths.new_rel_file("notes", &ext)?;
    let note_abs = st.paths.abs(&note_rel);
    std::fs::copy(&abs, &note_abs)?;

    let clock = chrono::TimeZone::timestamp_millis_opt(&chrono::Local, frame.ts_ms)
        .single()
        .map(|dt| dt.format("%m-%d %H:%M").to_string())
        .unwrap_or_default();
    let title = format!("{} · {}", frame.app_name, clock);
    let alt_clean = frame
        .subwindow_name
        .replace(['[', ']', '(', ')', '|', '\r', '\n'], " ");
    let alt: String = alt_clean.trim().chars().take(40).collect();
    let alt_label = if alt.is_empty() { "screen" } else { &alt };

    let mut body = format!("![{alt_label}](clipflow-note://{note_rel})");
    if !frame.subwindow_name.trim().is_empty() {
        body.push_str(&format!("\n\n**{}**", frame.subwindow_name.trim()));
        if let Some(dom) = frame.domain.as_deref().filter(|d| !d.is_empty()) {
            body.push_str(&format!(" (`{dom}`)"));
        }
    }
    let ocr_trim = frame.ocr_text.trim();
    if !ocr_trim.is_empty() {
        let excerpt: String = ocr_trim.chars().take(800).collect();
        body.push_str("\n\n");
        body.push_str(&excerpt);
    }

    crate::notes::quick_create(app, Some(title), Some(body), None, true, None)
}

pub fn update_app_config(app: &AppHandle, input: UpdateAppConfigInput) -> AppResult<SrApp> {
    let row = state(app)
        .db
        .with(|c| repo::update_app_config(c, &input))?;
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, ());
    Ok(row)
}

pub fn reclassify_session(
    app: &AppHandle,
    session_id: i64,
    stage: Option<&str>,
    project_id: Option<Option<&str>>,
) -> AppResult<bool> {
    let ok = state(app)
        .db
        .with(|c| repo::reclassify_session(c, session_id, stage, project_id))?;
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, ());
    Ok(ok)
}

pub fn read_memory_md(app: &AppHandle) -> AppResult<String> {
    memory_store::read_memory(&state(app).paths)
}

pub fn write_memory_md(app: &AppHandle, content: &str) -> AppResult<String> {
    let saved = memory_store::write_memory(&state(app).paths, content)?;
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, ());
    Ok(saved)
}

/// 灵动岛「不算分心」一键纠偏：立即写入持久化正向规则 + 追加到 `Memory.md`，后续不再打扰。
pub fn island_mark_not_drift(
    app: &AppHandle,
    match_kind: &str,
    pattern: &str,
    label: &str,
) -> AppResult<SrRule> {
    let rule = state(app).db.with(|c| {
        let r = repo::create_rule(
            c,
            &UpsertRuleInput {
                match_kind: match_kind.to_string(),
                pattern: pattern.to_string(),
                app_id: None,
                target_stage: Some("create".into()),
                target_project_id: None,
                priority: Some(20),
                origin: Some("island_not_drift".into()),
            },
        )?;
        let _ = repo::reclassify_recent_sessions(c, 7);
        Ok(r)
    })?;
    let _ = memory_store::append_not_drift_note(&state(app).paths, label);
    let _ = app.emit(events::SCREEN_RECORD_CHANGED, ());
    Ok(rule)
}

pub fn island_state() -> Option<IslandScreenTimePayload> {
    island_bridge::latest_payload()
}

pub fn list_events(
    app: &AppHandle,
    day_key: Option<&str>,
    window_mins: i64,
    force_rebuild: bool,
) -> AppResult<Vec<SrEventItem>> {
    let dk = day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    state(app)
        .db
        .with(|c| repo::list_events_for_day(c, &dk, window_mins, force_rebuild))
}

pub fn export_standup_md(app: &AppHandle, day_key: Option<&str>) -> AppResult<String> {
    let dk = day_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(repo::today_day_key);
    state(app)
        .db
        .with(|c| repo::generate_markdown_standup(c, &dk))
}

pub fn ask_memory(
    app: &AppHandle,
    question: &str,
    day_key: Option<&str>,
) -> AppResult<AskMemoryReply> {
    state(app)
        .db
        .with(|c| repo::answer_memory_question(c, question, day_key))
}
