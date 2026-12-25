//! 屏幕时间 1 秒前台窗口采集、伴随音轨、健康提醒与灵动岛桥接主循环。

use std::collections::{HashMap, HashSet};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter, Manager};

use crate::events;
use crate::screen_record::capture_worker::{CaptureJob, VisualCaptureDispatcher};
use crate::screen_record::island_bridge::SceneObservation;
use crate::state::state;
use crate::storage::now_ms;
use crate::storage::screen_record::{
    self as repo, SessionSliceInput, SrApp, SrProject, SrRule, TitleDictParams, UpsertAppParams,
};
use crate::{clipboard, imaging, input_stats, platform};

use super::*;

#[derive(Clone)]
struct PrevActiveSegment {
    hwnd: u64,
    exe_key: String,
    raw_title: String,
    app_id: i64,
    title_id: Option<i64>,
    stage: String,
    project_id: Option<String>,
    rule_id: Option<i64>,
    is_track_only: bool,
    custom_interval_s: Option<u32>,
}

pub(super) fn tracker_loop(app: AppHandle, visual: Arc<VisualCaptureDispatcher>) {
    let r = rt();
    // 订阅 Windows 多订阅者前台窗口/标题切换事件，切窗时 <5ms 立刻唤醒计时循环；
    // 稳态驻留同窗期间自适应放宽心跳步长至 3–5 秒，显著降低空闲唤醒与 CPU（B1）；
    // 主开关关闭时卸载钩子并无限期挂起在 Condvar 上（零唤醒）。
    let mut fg_guard = if r.enabled.load(Ordering::Acquire) {
        platform::watch_foreground_and_title(Arc::new(|_| {
            rt().wake_tracker();
        }))
    } else {
        None
    };
    let mut has_fg_hook = fg_guard.is_some();

    let mut last_mono = Instant::now();
    let mut next_tick_deadline = last_mono + POLL_INTERVAL;
    let mut last_wall_ms = now_ms();
    let mut last_companion_ms = last_wall_ms;
    let mut last_companion_mono = last_mono;
    let mut last_totals_sync_mono: Option<Instant> = None;
    let mut last_tick_emit_mono = last_mono;
    let mut last_cache_clear_mono = last_mono;
    let mut last_dynamics_mono = last_mono;
    let mut last_reminder_mono = last_mono - Duration::from_secs(25);
    let mut last_reminder_away = false;
    let mut last_pulse_afk = false;
    let mut last_idle_ocr_probe_mono: Option<Instant> = None;
    let mut last_keys = input_stats::today_tick(&app).today_keystrokes;
    let mut app_cache: HashMap<String, SrApp> = HashMap::new();
    let mut seen_cache_gen = r.app_cache_gen.load(Ordering::Relaxed);
    let mut last_emit_stage = String::new();
    let mut last_emit_app = String::new();
    let mut has_active_call = false;
    let mut prev_active_audio_keys: HashSet<String> = HashSet::new();
    let mut audio_silence_breaks: HashMap<String, i64> = HashMap::new();
    let mut prev_active: Option<PrevActiveSegment> = None;
    // 隐私窗口 / 忽略应用 / 离线断档后阻断下一次活跃切片与伴随音轨合并，避免把中间空窗桥接进前一段时长（I2 / I1-1）
    let mut privacy_gap_broken = false;
    let mut last_privacy_break_ms: i64 = last_wall_ms;

    // 轻量内存缓存当日分期总计（仅在屏幕时间窗口或灵动岛可见时每 5 秒或跨日走只读连接刷新，P2-01）
    let mut cached_totals_day = String::new();
    let mut cached_active_ms: i64 = 0;
    let mut cached_focus_ms: i64 = 0;
    let mut cached_distract_ms: i64 = 0;
    let mut cached_focus_pct: f64 = 0.0;

    let mut cached_rules: Vec<SrRule> = Vec::new();
    let mut cached_projects: Vec<SrProject> = Vec::new();
    let mut seen_rules_gen: u64 = 0;
    let mut last_auto_session_id: Option<i64> = None;
    let mut observed_wake_seq = r.snapshot_wake_seq();

    while !r.stop.load(Ordering::Relaxed) {
        if !r.enabled.load(Ordering::Acquire) {
            drop(fg_guard.take());
            let now_wall = now_ms();
            prev_active = None;
            privacy_gap_broken = true;
            last_privacy_break_ms = now_wall;
            last_totals_sync_mono = None;
            last_pulse_afk = false;
            has_active_call = false;
            prev_active_audio_keys.clear();
            {
                let mut l = r.live.lock();
                l.current_app = None;
                l.current_exe = None;
                l.current_title = None;
            }
            let cfg_sync = state(&app).with_settings(|s| s.screen_record.island_sync);
            island_bridge::clear_scene(
                &app,
                "browse",
                r.privacy_blur.load(Ordering::Relaxed),
                r.is_capture_paused(),
                cfg_sync,
            );
            {
                let mut seq = r.wake_seq.lock();
                while !r.stop.load(Ordering::Acquire) && !r.enabled.load(Ordering::Acquire) {
                    r.wake_cv.wait(&mut seq);
                }
                observed_wake_seq = *seq;
            }
            if r.stop.load(Ordering::Acquire) {
                break;
            }
            fg_guard = platform::watch_foreground_and_title(Arc::new(|_| {
                rt().wake_tracker();
            }));
            has_fg_hook = fg_guard.is_some();
            let resume_mono = Instant::now();
            let resume_wall = now_ms();
            last_mono = resume_mono;
            last_wall_ms = resume_wall;
            next_tick_deadline = resume_mono + POLL_INTERVAL;
            last_companion_ms = resume_wall;
            last_companion_mono = resume_mono;
            last_keys = input_stats::today_tick(&app).today_keystrokes;
            continue;
        }

        let _woken_early = r.wait_until(next_tick_deadline, observed_wake_seq);
        if r.stop.load(Ordering::Relaxed) {
            break;
        }
        // 在执行采样与 DB 写入前先拍摄 wake_seq：采样期间若到达切窗事件，下轮 wait_until 立即唤醒绝不丢信号
        observed_wake_seq = r.snapshot_wake_seq();

        if !r.enabled.load(Ordering::Acquire) {
            continue;
        }

        let now_mono = Instant::now();
        let steady_step = if has_fg_hook {
            if r.is_capture_paused() {
                Duration::from_secs(5)
            } else {
                let global_secs = state(&app)
                    .with_settings(|s| s.screen_record.capture_interval_secs)
                    .clamp(1, 5);
                let effective_secs = prev_active
                    .as_ref()
                    .and_then(|p| p.custom_interval_s)
                    .unwrap_or(global_secs)
                    .clamp(1, 5);
                Duration::from_secs(u64::from(effective_secs).min(3))
            }
        } else {
            POLL_INTERVAL
        };
        next_tick_deadline = if has_fg_hook {
            now_mono + steady_step
        } else {
            advance_monotonic_deadline(next_tick_deadline, now_mono)
        };
        let now_wall = now_ms();
        let mono_elapsed = now_mono.saturating_duration_since(last_mono);
        let wall_gap = now_wall - last_wall_ms;
        let resumed = r.resume_pending.swap(false, Ordering::SeqCst);

        let cur_cache_gen = r.app_cache_gen.load(Ordering::SeqCst);
        if cur_cache_gen != seen_cache_gen {
            seen_cache_gen = cur_cache_gen;
            app_cache.clear();
        }

        let st = state(&app);
        let cfg = st.screen_record_settings();

        // 睡眠 / 合盖休眠 / 唤醒断档保护：中间断档显式记为 away，且重置伴随音轨基线不回填固定 10 秒（P1-02）
        if is_sleep_away_gap(resumed, mono_elapsed, wall_gap) {
            prev_active = None;
            privacy_gap_broken = true;
            last_privacy_break_ms = now_wall;
            last_companion_ms = now_wall;
            last_companion_mono = now_mono;
            has_active_call = false;
            prev_active_audio_keys.clear();
            let away_start = last_wall_ms;
            let away_end = now_wall;
            if away_end > away_start + 5_000 {
                if let Err(err) = st.db.with(|c| {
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
                }) {
                    tracing::warn!("写入睡眠/唤醒 away 断档失败：{err}");
                } else {
                    bump_session_rev();
                }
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

        let cur_rules_gen = r.rules_projects_gen.load(Ordering::SeqCst);
        if cur_rules_gen != seen_rules_gen {
            match st
                .db
                .with(|c| Ok((repo::list_rules(c)?, repo::list_projects(c)?)))
            {
                Ok((rules, projects)) => {
                    cached_rules = rules;
                    cached_projects = projects;
                    seen_rules_gen = cur_rules_gen;
                }
                Err(err) => {
                    tracing::warn!("刷新屏幕时间规则/项目缓存失败：{err}");
                }
            }
        }

        let (collect_activity, collect_idle) = pulse::activity_and_idle_enabled();
        let sample = platform::sample_active_window();
        crate::focus::on_tracker_observation(&app, &sample);
        let real_idle_ms = u64::from(sample.idle_ms);
        // 空闲自动本地 OCR 与脱敏（与「无操作记离开」完全解耦）：
        // 一旦检测到键鼠活动立刻中断空闲补识并释放引擎内存；达到用户设定的空闲秒数后自动后台补识待处理帧。
        if ocr_pipeline::should_abort_idle_ocr(real_idle_ms) {
            ocr_pipeline::cancel_auto_idle_backfill_and_release();
            crate::library_ocr::cancel_auto_idle();
        } else if ocr_pipeline::should_trigger_idle_ocr(real_idle_ms, cfg.idle_ocr_after_secs)
            && !ocr_pipeline::is_local_ocr_backfill_running()
            && !crate::library_ocr::is_running()
            && last_idle_ocr_probe_mono
                .is_none_or(|t| t.elapsed() >= Duration::from_secs(15))
        {
            last_idle_ocr_probe_mono = Some(now_mono);
            let pending_frames = st
                .db
                .with_read(|c| repo::pending_ocr_counts(c, None))
                .map(|(p, _)| p)
                .unwrap_or(0);
            if pending_frames > 0 {
                if let Err(err) = ocr_pipeline::start_idle_auto_ocr_backfill(&app) {
                    tracing::debug!("空闲自动本地 OCR 启动跳过：{err}");
                }
            } else if st.settings.read().capture.library_auto_ocr
                && crate::library_ocr::has_actionable_idle_pending(&app)
            {
                if let Err(err) = crate::library_ocr::start_idle_auto(&app) {
                    tracing::debug!("空闲自动截图库 OCR 启动跳过：{err}");
                }
            }
        }
        let idle_limit_ms = cfg.idle_away_secs.clamp(30, 3600) * 1000;
        let is_away = sample.is_locked_or_inactive || sample.idle_ms >= idle_limit_ms;
        let pulse_afk = is_away || real_idle_ms >= 60_000;
        if last_pulse_afk && !pulse_afk {
            pulse::notify_activity_resumed();
        }
        last_pulse_afk = pulse_afk;

        // Echo 风格健康提醒状态机（久坐 / 护眼 / 深夜 / 应用额度 + 全屏免打扰推迟队列）：
        // 仅在活跃/离开切换或每 20 秒驱动一次，稳态几乎零开销。
        if is_away != last_reminder_away
            || now_mono.saturating_duration_since(last_reminder_mono) >= Duration::from_secs(20)
        {
            last_reminder_away = is_away;
            last_reminder_mono = now_mono;
            let away_since_ms = if is_away {
                Some(seg_end.saturating_sub(i64::from(sample.idle_ms)))
            } else {
                None
            };
            reminders::tick(&app, !is_away, away_since_ms);
        }

        // 事件驱动唤醒时先结算上一已授权活动段（B1）：若本次已切窗/标题变化/离开/进隐私，
        // 将 `seg_start..seg_end` 精确归属给刚刚离开的旧活动段，绝不把旧窗口停留时间误算到新窗口或吞掉。
        let switched_away_from_prev = prev_active.as_ref().is_some_and(|prev| {
            is_away
                || !collect_activity
                || sample.hwnd != prev.hwnd
                || sample.exe_key != prev.exe_key
                || (!prev.is_track_only && sample.title != prev.raw_title)
        });
        let mut keys_for_current = keys_delta;
        let mut current_seg_start = seg_start;
        if switched_away_from_prev {
            if let Some(prev) = prev_active.take() {
                if !is_away {
                    let prev_keys = if prev.is_track_only { 0 } else { keys_delta };
                    let _ = st.db.with(|c| {
                        repo::record_session_slice_with_merge(
                            c,
                            &SessionSliceInput {
                                start_ms: seg_start,
                                end_ms: seg_end,
                                app_id: Some(prev.app_id),
                                title_id: prev.title_id,
                                stage: &prev.stage,
                                project_id: prev.project_id.as_deref(),
                                rule_id: prev.rule_id,
                                source: "auto",
                                manual_note: None,
                                keystrokes_delta: prev_keys,
                            },
                            !privacy_gap_broken,
                        )
                    });
                    bump_session_rev();
                    keys_for_current = 0;
                    // 新窗口立即在 seg_end 启动，后续切片自然续写
                    current_seg_start = seg_end.saturating_sub(1);
                }
            }
        }

        if is_away {
            prev_active = None;
            privacy_gap_broken = true;
            last_privacy_break_ms = seg_end;
            last_companion_ms = seg_end;
            last_companion_mono = now_mono;
            has_active_call = false;
            prev_active_audio_keys.clear();
            if collect_idle {
                if let Err(err) = st.db.with(|c| {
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
                }) {
                    tracing::warn!("写入空闲 away 切片失败：{err}");
                }
            }
            let mut l = r.live.lock();
            if l.current_stage != "away" {
                l.stage_started_ms = seg_start;
                bump_session_rev();
            }
            l.current_app = None;
            l.current_exe = None;
            l.current_title = None;
            l.current_stage = "away".into();
            l.current_scene = "rest".into();
            l.is_video_learn = false;
            drop(l);
            island_bridge::clear_scene(
                &app,
                "rest",
                r.privacy_blur.load(Ordering::Relaxed),
                r.is_capture_paused(),
                cfg.island_sync,
            );
        } else if !collect_activity {
            prev_active = None;
            privacy_gap_broken = true;
            last_privacy_break_ms = seg_end;
            last_companion_ms = seg_end;
            last_companion_mono = now_mono;
            has_active_call = false;
            prev_active_audio_keys.clear();
            let mut l = r.live.lock();
            l.current_app = None;
            l.current_exe = None;
            l.current_title = None;
            drop(l);
            island_bridge::clear_scene(
                &app,
                "browse",
                r.privacy_blur.load(Ordering::Relaxed),
                r.is_capture_paused(),
                cfg.island_sync,
            );
        } else if privacy_guard::is_private_session_window(
            &sample.exe_key,
            &sample.title,
            cfg.skip_private_windows,
        ) {
            prev_active = None;
            // 按 D1 / I2：隐私窗口（无痕浏览器 / 密码管理器）在 upsert_app 与伴随音轨写入之前即刻拦截，不留应用档案、会话、音轨、标题或截图
            privacy_gap_broken = true;
            last_privacy_break_ms = seg_end;
            last_companion_ms = seg_end;
            last_companion_mono = now_mono;
            has_active_call = false;
            prev_active_audio_keys.clear();
            let mut l = r.live.lock();
            if l.current_stage != "privacy" {
                l.stage_started_ms = seg_start;
                bump_session_rev();
            }
            l.current_app = None;
            l.current_exe = None;
            l.current_title = None;
            l.current_stage = "privacy".into();
            l.current_scene = "privacy".into();
            l.is_video_learn = false;
            drop(l);
            island_bridge::clear_scene(
                &app,
                "privacy",
                r.privacy_blur.load(Ordering::Relaxed),
                r.is_capture_paused(),
                cfg.island_sync,
            );
            if last_emit_stage != "privacy" {
                last_emit_stage = "privacy".into();
                last_emit_app.clear();
                last_tick_emit_mono = now_mono;
                let tick = live_tick(&app);
                let _ = app.emit(events::SCREEN_RECORD_TICK, &tick);
            }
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
                        tracing::warn!(exe = %sample.exe_key, "写入屏幕时间应用档案失败：{err}");
                        None
                    }
                }
            };

            let Some(app_row) = app_row else {
                // 应用档案写入失败时建立断点，避免下次恢复后把缺失间隔并入旧会话或沿用旧通话状态（P1-02）
                privacy_gap_broken = true;
                last_privacy_break_ms = seg_end;
                last_companion_ms = seg_end;
                has_active_call = false;
                prev_active_audio_keys.clear();
                last_mono = now_mono;
                last_wall_ms = now_wall;
                continue;
            };

            if app_row.privacy_mode == "ignore" {
                    prev_active = None;
                    // 按 D1 / I2：完全忽略的应用不留活动、不留伴随音轨、不留标题/截图，并阻断前后会话合并
                    privacy_gap_broken = true;
                    last_privacy_break_ms = seg_end;
                    last_companion_ms = seg_end;
                    last_companion_mono = now_mono;
                    has_active_call = false;
                    prev_active_audio_keys.clear();
                    let mut l = r.live.lock();
                    l.current_app = None;
                    l.current_exe = None;
                    l.current_title = None;
                    l.current_stage = "browse".into();
                    l.current_scene = "browse".into();
                    l.is_video_learn = false;
                    drop(l);
                    island_bridge::clear_scene(
                        &app,
                        "browse",
                        r.privacy_blur.load(Ordering::Relaxed),
                        r.is_capture_paused(),
                        cfg.island_sync,
                    );
                } else {
                    // 仅在非 away / 非隐私窗口 / 非 ignore 的活跃态下采集 WASAPI 伴随音频（I1-1）
                    // 直接实时查 DB 获取音频应用 privacy_mode（绝不依赖 app_cache），DB 异常保守跳过；
                    // 合并候选严格要求旧记录 end_ms >= last_privacy_break_ms，杜绝 A→隐私空窗→B→A 跨断点桥接。
                    if now_mono.saturating_duration_since(last_companion_mono)
                        >= Duration::from_secs(COMPANION_EVERY_TICKS)
                    {
                        last_companion_mono = now_mono;
                        let audio_apps: Vec<platform::ActiveAudioApp> =
                            platform::list_active_audio_apps()
                                .into_iter()
                                .filter(|a| !privacy_guard::is_password_manager(&a.exe_key))
                                .collect();
                        let mut allowed_audio: Vec<(platform::ActiveAudioApp, Option<i64>)> =
                            Vec::new();
                        if !audio_apps.is_empty() {
                            let meta_by_exe: Option<HashMap<String, (i64, String)>> = st
                                .db
                                .with_read(|c| {
                                    let placeholders = vec!["?"; audio_apps.len()].join(", ");
                                    let sql = format!(
                                        "SELECT exe_key, id, privacy_mode FROM sr_apps WHERE exe_key IN ({placeholders})"
                                    );
                                    let mut stmt = c.prepare(&sql)?;
                                    let rows = stmt.query_map(
                                        rusqlite::params_from_iter(
                                            audio_apps.iter().map(|a| a.exe_key.as_str()),
                                        ),
                                        |r| {
                                            Ok((
                                                r.get::<_, String>(0)?,
                                                r.get::<_, i64>(1)?,
                                                r.get::<_, String>(2)?,
                                            ))
                                        },
                                    )?;
                                    let mut map = HashMap::with_capacity(audio_apps.len());
                                    for row in rows {
                                        let (ek, id, pm) = row?;
                                        map.insert(ek, (id, pm));
                                    }
                                    Ok(map)
                                })
                                .ok();
                            // DB 查询失败时保守跳过全部音频应用，不把查询异常误当成未登记应用放行（I1-1）
                            if let Some(meta_map) = meta_by_exe {
                                for a in audio_apps {
                                    let app_meta = meta_map.get(&a.exe_key);
                                    if app_meta.is_some_and(|(_, pm)| pm == "ignore") {
                                        continue;
                                    }
                                    allowed_audio.push((a, app_meta.map(|(id, _)| *id)));
                                }
                            }
                        }
                        has_active_call = allowed_audio.iter().any(|(a, _)| a.is_call_like);
                        let comp_end = seg_end;
                        let cur_audio_keys: HashSet<String> = allowed_audio
                            .iter()
                            .map(|(a, _)| a.exe_key.clone())
                            .collect();
                        update_companion_silence_breaks(
                            &mut prev_active_audio_keys,
                            cur_audio_keys,
                            &mut audio_silence_breaks,
                            comp_end,
                        );
                        let prev_comp_ms = last_companion_ms;
                        last_companion_ms = comp_end;
                        if !allowed_audio.is_empty() {
                            for (a, app_id) in allowed_audio {
                                let min_end_ms = last_privacy_break_ms.max(
                                    audio_silence_breaks.get(&a.exe_key).copied().unwrap_or(0),
                                );
                                let comp_start = compute_companion_slice_start(
                                    comp_end,
                                    prev_comp_ms,
                                    min_end_ms,
                                );
                                if comp_end <= comp_start {
                                    continue;
                                }
                                let kind = if a.is_call_like { "call" } else { "music" };
                                if let Err(err) = st.db.with(|c| {
                                    repo::record_companion_slice_with_min_end(
                                        c,
                                        comp_start,
                                        comp_end,
                                        kind,
                                        &a.display_name,
                                        app_id,
                                        min_end_ms,
                                    )
                                }) {
                                    tracing::warn!(app = %a.display_name, "写入伴随音轨失败：{err}");
                                    audio_silence_breaks.insert(a.exe_key.clone(), comp_end);
                                }
                            }
                        }
                    }

                    let is_track_only = app_row.privacy_mode == "track_only";
                    let effective_title = if is_track_only { "" } else { sample.title.as_str() };
                    let parsed = rules::parse_window_title(&sample.exe_key, effective_title);
                    // 按 D1 / I1：仅计时应用（track_only）不跑规则分类、不累计规则命中、不归属项目、不记录按键与标题
                    let (
                        effective_stage,
                        effective_project_id,
                        effective_rule_id,
                        effective_rule_ids,
                        is_video_learn,
                    ) = if is_track_only {
                        (app_row.default_stage.clone(), None, None, Vec::new(), false)
                    } else {
                        let outcome = rules::classify(
                            &sample.exe_key,
                            Some(app_row.id),
                            &app_row.default_stage,
                            effective_title,
                            &parsed,
                            &cached_rules,
                            &cached_projects,
                        );
                        (
                            outcome.stage,
                            outcome.project_id,
                            outcome.rule_id,
                            outcome.matched_rule_ids,
                            outcome.is_video_learn,
                        )
                    };
                    let effective_keys_delta = if is_track_only { 0 } else { keys_for_current };
                    let allow_merge = !privacy_gap_broken;

                    let session_write = st.db.with(|c| {
                        let tid = if !is_track_only && !effective_title.is_empty() {
                            Some(repo::upsert_title(
                                c,
                                &TitleDictParams {
                                    app_id: app_row.id,
                                    raw_title: effective_title,
                                    subwindow_name: &parsed.subwindow_name,
                                    domain: parsed.domain.as_deref(),
                                    file_path: parsed.file_path.as_deref(),
                                    git_repo: parsed.git_repo.as_deref(),
                                },
                            )?)
                        } else {
                            None
                        };
                        let sid = repo::record_session_slice_with_merge(
                            c,
                            &SessionSliceInput {
                                start_ms: current_seg_start,
                                end_ms: seg_end,
                                app_id: Some(app_row.id),
                                title_id: tid,
                                stage: &effective_stage,
                                project_id: effective_project_id.as_deref(),
                                rule_id: effective_rule_id,
                                source: "auto",
                                manual_note: None,
                                keystrokes_delta: effective_keys_delta,
                            },
                            allow_merge,
                        )?;
                        // 仅在新会话创建时按会话口径累计规则命中，与重算口径一致（P2-06）
                        if sid.is_some() && sid != last_auto_session_id {
                            bump_session_rev();
                            for rid in &effective_rule_ids {
                                if let Err(err) = repo::increment_rule_hit(c, *rid) {
                                    tracing::warn!(rule_id = *rid, "更新规则命中计数失败：{err}");
                                }
                            }
                        }
                        Ok((tid, sid))
                    });
                    let (title_id, session_id) = match session_write {
                        Ok(pair) => {
                            privacy_gap_broken = false;
                            last_auto_session_id = pair.1;
                            let app_custom_interval = if app_row.custom_enabled {
                                app_row.custom_interval_s.map(|v| v.clamp(1, 300) as u32)
                            } else {
                                None
                            };
                            if has_fg_hook && !r.is_capture_paused() {
                                if let Some(custom_s) = app_custom_interval {
                                    let tight_step = Duration::from_secs(u64::from(custom_s.clamp(1, 3)));
                                    next_tick_deadline = next_tick_deadline.min(now_mono + tight_step);
                                }
                            }
                            prev_active = Some(PrevActiveSegment {
                                hwnd: sample.hwnd,
                                exe_key: sample.exe_key.clone(),
                                raw_title: sample.title.clone(),
                                app_id: app_row.id,
                                title_id: pair.0,
                                stage: effective_stage.clone(),
                                project_id: effective_project_id.clone(),
                                rule_id: effective_rule_id,
                                is_track_only,
                                custom_interval_s: app_custom_interval,
                            });
                            pair
                        }
                        Err(err) => {
                            // 核心会话写入失败时保留断点、可见告警且不推进内存汇总或触发孤立抓帧（P3-04）
                            tracing::warn!(app = %app_row.display_name, "写入前台活动会话失败：{err}");
                            privacy_gap_broken = true;
                            last_privacy_break_ms = seg_end;
                            last_mono = now_mono;
                            last_wall_ms = now_wall;
                            continue;
                        }
                    };

                    let is_private_window = privacy_guard::check_capture_allowed(
                        &app_row.exe_key,
                        &sample.title,
                        &app_row.privacy_mode,
                        cfg.skip_private_windows,
                    )
                    .is_err();

                    // Phase 2: 非阻塞投递视觉回溯抓帧至独立 `screen-record-visual` 线程（P1-01 / B3），
                    // 本地 OCR / 编码耗时绝不再拖慢 1 秒计时主线程或引发假 away
                    if !is_track_only && !r.is_capture_paused() && !sample.is_own_process {
                        visual.try_schedule(
                            &app,
                            CaptureJob {
                                app_row: app_row.clone(),
                                hwnd: sample.hwnd,
                                session_id,
                                title_id,
                                raw_title: sample.title.clone(),
                                subwindow_name: parsed.subwindow_name.clone(),
                                domain: parsed.domain.clone(),
                                kpm,
                                requested_mono: now_mono,
                                policy_gen: visual.current_policy_gen(),
                            },
                        );
                    }

                    // 8 大灵动岛场景映射
                    let scene = if is_private_window && !is_track_only {
                        "privacy"
                    } else if has_active_call {
                        "call"
                    } else if is_video_learn {
                        "video_learn"
                    } else if effective_stage == "distract" {
                        "distract"
                    } else if effective_stage == "flow" {
                        "flow"
                    } else if effective_stage == "create" {
                        "create"
                    } else {
                        "browse"
                    };

                    let return_app_name = {
                        let mut l = r.live.lock();
                        if l.current_stage != effective_stage {
                            l.stage_started_ms = seg_start;
                        }
                        l.current_app = Some(app_row.display_name.clone());
                        l.current_exe = Some(sample.exe_key.clone());
                        l.current_title = if is_track_only {
                            None
                        } else {
                            Some(parsed.subwindow_name.clone())
                        };
                        l.current_stage = effective_stage.clone();
                        l.current_scene = scene.to_string();
                        l.is_video_learn = is_video_learn;
                        if matches!(effective_stage.as_str(), "flow" | "create")
                            && !sample.is_own_process
                        {
                            l.last_flow_hwnd = sample.hwnd;
                            l.last_flow_exe = Some(sample.exe_key.clone());
                            l.last_flow_app_name = Some(app_row.display_name.clone());
                        }
                        l.last_flow_app_name.clone()
                    };

                    // Phase 3: 向灵动岛桥接器上报观察（3 秒防抖 + 状态跃迁定向推送）
                    // 仅当主窗口/屏幕时间窗口或灵动岛可见时才走只读连接刷新当日分期总计，纯后台零多余 SQLite 扫描（P2-01）
                    let has_live_subscriber = [
                        crate::wm::MAIN,
                        window::WINDOW,
                        window::SIMPLE_WINDOW,
                    ]
                    .iter()
                    .any(|lbl| {
                        app.get_webview_window(lbl)
                            .and_then(|w| w.is_visible().ok())
                            .unwrap_or(false)
                    });
                    let island_visible = cfg.island_sync
                        && app
                            .get_webview_window(crate::island::WINDOW)
                            .and_then(|w| w.is_visible().ok())
                            .unwrap_or(false);
                    let need_totals = has_live_subscriber || island_visible;
                    let day_key = repo::today_day_key();
                    if need_totals {
                        let need_totals_refresh = cached_totals_day != day_key
                            || last_totals_sync_mono.is_none_or(|t| {
                                now_mono.saturating_duration_since(t) >= Duration::from_secs(5)
                            });
                        if need_totals_refresh {
                            match st.db.with_read(|c| repo::query_day_stage_totals(c, &day_key)) {
                                Ok((totals, focus_pct)) => {
                                    cached_totals_day = day_key.clone();
                                    cached_active_ms = totals.active_ms;
                                    cached_focus_ms = totals.flow_ms + totals.create_ms;
                                    cached_distract_ms = totals.distract_ms;
                                    cached_focus_pct = focus_pct;
                                    last_totals_sync_mono = Some(now_mono);
                                }
                                Err(err) => {
                                    tracing::warn!("刷新当日分期总计失败：{err}");
                                }
                            }
                        } else {
                            cached_active_ms = cached_active_ms.saturating_add(step_ms);
                            if matches!(effective_stage.as_str(), "flow" | "create") {
                                cached_focus_ms = cached_focus_ms.saturating_add(step_ms);
                            } else if effective_stage == "distract" {
                                cached_distract_ms = cached_distract_ms.saturating_add(step_ms);
                            }
                            cached_focus_pct = if cached_active_ms > 0 {
                                ((cached_focus_ms as f64 / cached_active_ms as f64) * 100.0)
                                    .clamp(0.0, 100.0)
                            } else {
                                0.0
                            };
                        }
                    } else {
                        last_totals_sync_mono = None;
                    }
                    let today_active_ms = cached_active_ms;
                    let today_focus_ms = cached_focus_ms;
                    let today_distract_ms = cached_distract_ms;
                    let today_focus_pct = cached_focus_pct;

                    // 仅在当日汇总有效刷新时同步热缓存到 LiveState，供 `live_tick(&app)` 零查库复用（B2）
                    if need_totals && last_totals_sync_mono.is_some() {
                        let rev = r.session_rev.load(Ordering::Acquire);
                        let mut l = r.live.lock();
                        l.cached_totals_day = day_key;
                        l.cached_active_ms = today_active_ms;
                        l.cached_focus_pct = today_focus_pct;
                        l.cached_totals_at_ms = now_wall;
                        l.cached_totals_rev = rev;
                    }

                    let drift_nudge_ms = if cfg.drift_nudge_mins == 0 {
                        0
                    } else {
                        i64::from(cfg.drift_nudge_mins.clamp(3, 60)) * 60_000
                    };

                    island_bridge::observe_and_maybe_emit(
                        &app,
                        &SceneObservation {
                            raw_scene: scene,
                            app_name: &app_row.display_name,
                            exe_key: &app_row.exe_key,
                            subwindow_name: if is_track_only {
                                ""
                            } else {
                                &parsed.subwindow_name
                            },
                            domain: if is_track_only {
                                None
                            } else {
                                parsed.domain.as_deref()
                            },
                            stage: &effective_stage,
                            return_app_name: return_app_name.as_deref(),
                            today_active_ms,
                            today_focus_ms,
                            today_distract_ms,
                            today_focus_pct,
                            focus_goal_ms: i64::from(cfg.daily_focus_goal_mins.max(30)) * 60_000,
                            distract_budget_ms: i64::from(cfg.daily_distract_budget_mins.max(10))
                                * 60_000,
                            drift_nudge_ms,
                            privacy_shield: is_private_window && !is_track_only,
                            privacy_blur: r.privacy_blur.load(Ordering::Relaxed),
                            capture_paused: r.is_capture_paused(),
                            island_sync_enabled: cfg.island_sync,
                        },
                    );

                    if last_emit_stage != effective_stage
                        || last_emit_app != app_row.display_name
                        || now_mono.saturating_duration_since(last_tick_emit_mono) >= Duration::from_secs(5)
                    {
                        last_emit_stage = effective_stage;
                        last_emit_app = app_row.display_name;
                        last_tick_emit_mono = now_mono;
                        // 仅在主窗口或屏幕时间窗口可见时才广播实时心跳，避免纯后台驻留期间反复序列化 IPC
                        if has_live_subscriber {
                            let tick = live_tick(&app);
                            let _ = app.emit(events::SCREEN_RECORD_TICK, &tick);
                        }
                    }
                }
        }

        // 应用隐私/别名变更已通过 app_cache_gen 显式失效；仅在缓存条目数超限时按上限重置，
        // 避免每 15 秒无条件清空导致前台应用图标反复 PNG 解码与重复 upsert_app 写库
        if app_cache.len() > 256
            && now_mono.saturating_duration_since(last_cache_clear_mono) >= Duration::from_secs(60)
        {
            last_cache_clear_mono = now_mono;
            app_cache.clear();
        }

        // 每 5 分钟异步触发后台自动动态归纳（脱离主计时线程，绝不在计时循环内同步进入 DB 规划，P1-01 / P1-10）
        if now_mono.saturating_duration_since(last_dynamics_mono) >= Duration::from_secs(300)
            && cfg.auto_summarize
            && cfg.allow_ai_moments
            && dynamics::effective_moments_model_spec(&app).is_some()
        {
            last_dynamics_mono = now_mono;
            let app_dyn = app.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(err) = dynamics::start_auto_batch_run(app_dyn) {
                    tracing::warn!("自动后台动态归纳启动失败：{err}");
                }
            });
        }

        last_mono = now_mono;
        last_wall_ms = now_wall;
    }
}
