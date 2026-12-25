//! 专注计时器核心存储、状态机恢复、三层分心判定与复盘聚合单元测试。

use std::time::{Duration, Instant};

use chrono::{Local, TimeZone};

use crate::focus::insights::build_insights_conn;
use crate::focus::light_tracker::StaticIdleTracker;
use crate::focus::model::{
    compute_span_totals, parse_hex_rgb, FocusActivitySliceRow, FocusCategoryInput,
    FocusCategoryRuleInput, FocusSessionRow,
};
use crate::focus::review::{
    build_review_report_conn, load_rule_context, mark_app_aligned_conn, resolve_verdict,
    ActivityVerdict,
};
use crate::focus::service::normalize_task_title;
use crate::focus::stasis::{build_ignore_mask, is_visually_changed, StasisEval, VisualFingerprint};
use crate::focus::recover_stale_sessions_conn;
use crate::settings::Settings;
use crate::storage::{focus as repo, Db};

fn make_session(id: &str, cat: Option<&str>, sub: Option<&str>, start: i64) -> FocusSessionRow {
    FocusSessionRow {
        id: id.into(),
        category_id: cat.map(str::to_string),
        subcategory_id: sub.map(str::to_string),
        category_name_snapshot: Some("日语".into()),
        subcategory_name_snapshot: Some("听力".into()),
        category_color_snapshot: Some("#30b0c7".into()),
        task_title: "N1 听力精听".into(),
        mode: "countdown".into(),
        target_ms: Some(1_500_000),
        status: "running".into(),
        started_at_ms: start,
        ended_at_ms: None,
        last_heartbeat_ms: start + 60_000,
        auto_pause_static_ms: 300_000,
        audio_keeps_alive: true,
        auto_pause_count: 0,
        auto_complete_at_zero: false,
        override_rules_json: "[]".into(),
        cached_summary_json: None,
    }
}

#[test]
fn migration_v26_seeds_default_categories_and_rules_idempotently() {
    let db = Db::open_in_memory().unwrap();
    db.with(|c| {
        repo::ensure_default_categories(c)?;
        repo::ensure_default_categories(c)?; // 幂等
        let cats = repo::list_categories(c, false)?;
        let majors: Vec<_> = cats.iter().filter(|x| x.parent_id.is_none()).collect();
        let subs: Vec<_> = cats.iter().filter(|x| x.parent_id.is_some()).collect();
        assert_eq!(majors.len(), 5);
        assert_eq!(subs.len(), 14);

        let jp_listen_rules = repo::list_rules(c, Some("sub_jp_listen"))?;
        assert_eq!(jp_listen_rules.len(), 2);
        assert!(jp_listen_rules.iter().any(|r| r.pattern == "bilibili.com" && r.verdict == "aligned"));

        let game_rules = repo::list_rules(c, Some("cat_game"))?;
        assert_eq!(game_rules.len(), 6);
        assert!(game_rules.iter().any(|r| r.pattern == "steam.exe"));
        Ok(())
    })
    .unwrap();
}

#[test]
fn category_delete_archive_merge_preserve_session_snapshots() {
    let db = Db::open_in_memory().unwrap();
    db.with(|c| {
        repo::ensure_default_categories(c)?;
        let custom = repo::save_category(
            c,
            &FocusCategoryInput {
                name: "科研".into(),
                color: Some("#ff2d55".into()),
                archetype: Some("study".into()),
                ..Default::default()
            },
        )?;
        let mut sess = make_session("s1", Some(&custom.id), None, 1_000);
        sess.category_name_snapshot = None;
        sess.category_color_snapshot = None;
        repo::create_session_with_span(c, &sess)?;

        // 删除后外键置空，但快照被自动补全并保留
        repo::delete_or_archive_category(c, &custom.id, "delete", None)?;
        let reloaded = repo::get_session(c, "s1")?.unwrap();
        assert!(reloaded.category_id.is_none());
        assert_eq!(reloaded.category_name_snapshot.as_deref(), Some("科研"));
        assert_eq!(reloaded.category_color_snapshot.as_deref(), Some("#ff2d55"));

        // 合并模式将历史会话迁移至目标大类
        let c2 = repo::save_category(
            c,
            &FocusCategoryInput { name: "副业".into(), ..Default::default() },
        )?;
        let s2 = make_session("s2", Some(&c2.id), None, 2_000);
        repo::create_session_with_span(c, &s2)?;
        repo::delete_or_archive_category(c, &c2.id, "merge", Some("cat_work"))?;
        assert_eq!(repo::get_session(c, "s2")?.unwrap().category_id.as_deref(), Some("cat_work"));

        // 归档模式隐藏自身及子分类
        repo::delete_or_archive_category(c, "cat_create", "archive", None)?;
        let active_cats = repo::list_categories(c, false)?;
        assert!(!active_cats.iter().any(|x| x.id == "cat_create" || x.id == "sub_create_write"));
        Ok(())
    })
    .unwrap();
}

#[test]
fn spans_atomic_pause_resume_undo_and_crash_recovery() {
    let db = Db::open_in_memory().unwrap();
    db.with(|c| {
        repo::ensure_default_categories(c)?;
        let s = make_session("s_run", Some("cat_study"), Some("sub_study_read"), 10_000);
        repo::create_session_with_span(c, &s)?;

        // 模拟崩溃重启恢复：在 last_heartbeat_ms(70_000) 截断为 auto_paused
        let rec = recover_stale_sessions_conn(c, 500_000)?.unwrap();
        assert_eq!(rec.0.status, "auto_paused");
        assert_eq!(rec.0.auto_pause_count, 1);
        let undo = rec.2.unwrap();
        assert_eq!(undo.reason, "app_restart");
        assert_eq!(undo.frozen_since_ms, 70_000);
        assert_eq!(undo.retro_ms, 430_000);

        // 撤销自动暂停后自动恢复为 running 且 span 转为 running
        let ok = repo::undo_auto_pause_tx(c, "s_run", &undo.undo_token, "full_span", 510_000)?;
        assert!(ok);
        let sess = repo::get_session(c, "s_run")?.unwrap();
        assert_eq!(sess.status, "running");
        assert_eq!(sess.auto_pause_count, 0);
        let spans = repo::list_spans(c, "s_run")?;
        let totals = compute_span_totals(&spans, 520_000);
        assert_eq!(totals.net_focus_ms, 510_000); // 60s + 450s

        // 手动暂停 + 恢复 + 重分类
        let mp = repo::pause_open_span(c, "s_run", "manual_pause", None, 520_000, None, None)?;
        repo::resume_with_new_span(c, "s_run", 580_000)?;
        repo::reclassify_span(c, "s_run", mp.id, "running")?;
        let spans2 = repo::list_spans(c, "s_run")?;
        assert!(spans2.iter().all(|sp| sp.kind == "running"));
        Ok(())
    })
    .unwrap();
}

#[test]
fn three_layer_resolver_handles_own_shell_jp_listen_game_and_overrides() {
    let db = Db::open_in_memory().unwrap();
    db.with(|c| {
        repo::ensure_default_categories(c)?;

        // 1. 日语 -> 听力：B 站娱乐视频被子类规则放行
        let s_jp = make_session("s_jp", Some("cat_jp"), Some("sub_jp_listen"), 1_000);
        let ctx_jp = load_rule_context(c, &s_jp)?;
        assert_eq!(
            resolve_verdict(&ctx_jp, "chrome.exe", "日本新闻精听 - bilibili - Google Chrome", Some("bilibili.com"), false, false),
            ActivityVerdict::Aligned
        );
        // ClipFlow 自身进程与系统壳层始终 Inherit，绝不判为分心
        assert_eq!(resolve_verdict(&ctx_jp, "chenocr.exe", "ClipFlow", None, false, false), ActivityVerdict::Inherit);
        assert_eq!(resolve_verdict(&ctx_jp, "searchhost.exe", "Search", None, false, false), ActivityVerdict::Inherit);
        assert_eq!(resolve_verdict(&ctx_jp, "any.exe", "x", None, false, true), ActivityVerdict::Inherit);
        // 社媒仍判为 Distract
        assert_eq!(
            resolve_verdict(&ctx_jp, "chrome.exe", "微博热搜 - 微博 - Google Chrome", Some("weibo.com"), false, false),
            ActivityVerdict::Distract
        );

        // 2. 游戏原型：Steam / 原神默认 Aligned
        let s_game = make_session("s_game", Some("cat_game"), Some("sub_game_solo"), 1_000);
        let ctx_game = load_rule_context(c, &s_game)?;
        assert_eq!(resolve_verdict(&ctx_game, "steam.exe", "Steam", None, false, false), ActivityVerdict::Aligned);
        assert_eq!(resolve_verdict(&ctx_game, "genshinimpact.exe", "原神", None, false, false), ActivityVerdict::Aligned);
        Ok(())
    })
    .unwrap();
}

#[test]
fn review_engine_merges_brief_glance_away_visits_and_guards_frame_privacy() {
    let db = Db::open_in_memory().unwrap();
    db.with(|c| {
        repo::ensure_default_categories(c)?;
        let base = 1_000_000i64;
        let s = make_session("s_rev", Some("cat_work"), Some("sub_work_code"), base);
        repo::create_session_with_span(c, &s)?;
        repo::finish_session(c, "s_rev", "completed", base + 120_000, None)?;

        // 活动流：
        // [0..40s] VS Code (focus)
        // [40..43s] 微博 3s 短暂瞥视 -> 必须被吸收进 focus，绝不计分心
        // [43..70s] VS Code (focus)
        // [70..85s] 微博 15s (distract visit #1 part A)
        // [85..95s] VS Code 10s (focus, 间隔 < 15s)
        // [95..110s] 微博 15s (distract visit #1 part B，与 part A 间隔 10s < 15s，合并为 1 次访问!)
        // [110..120s] VS Code (focus)
        let raw_slices = [
            (0, 40_000, "code.exe", "VS Code", "service.rs - DATO-OCR", None),
            (40_000, 43_000, "chrome.exe", "Google Chrome", "热搜 - 微博", Some("weibo.com")),
            (43_000, 70_000, "code.exe", "VS Code", "service.rs - DATO-OCR", None),
            (70_000, 85_000, "chrome.exe", "Google Chrome", "热搜 - 微博", Some("weibo.com")),
            (85_000, 95_000, "code.exe", "VS Code", "service.rs - DATO-OCR", None),
            (95_000, 110_000, "chrome.exe", "Google Chrome", "热搜 - 微博", Some("weibo.com")),
            (110_000, 120_000, "code.exe", "VS Code", "review.rs - DATO-OCR", None),
        ];
        for (a, b, exe, disp, title, dom) in raw_slices {
            repo::append_or_merge_activity_slice(
                c,
                &FocusActivitySliceRow {
                    session_id: "s_rev".into(),
                    start_ms: base + a,
                    end_ms: base + b,
                    app_id: None,
                    title_id: None,
                    exe_key: exe.into(),
                    display_name: disp.into(),
                    subwindow_name: title.into(),
                    domain: dom.map(str::to_string),
                    is_private: false,
                },
            )?;
        }

        // 在 sr_apps / sr_frames 写入 code.exe (capture) 与一帧截图，验证停留画面命中 frameId + fileRev
        c.execute(
            "INSERT INTO sr_apps (id, exe_key, display_name, default_stage, privacy_mode, updated_at)
             VALUES (1, 'code.exe', 'VS Code', 'flow', 'capture', ?1)",
            [base],
        )?;
        c.execute(
            "INSERT INTO sr_frames (id, ts_ms, app_id, rel_path, width, height, bytes, dhash_hex, ocr_text, file_rev)
             VALUES (42, ?1, 1, 'sr/f42.webp', 1920, 1080, 12000, '00', '', 3)",
            [base + 35_000],
        )?;

        let rep = build_review_report_conn(c, "s_rev", true, true, base + 120_000)?;
        assert_eq!(rep.net_focus_ms, 120_000);
        assert_eq!(rep.distracted_ms, 30_000); // 3s 瞥视已被吸收，只算 15s + 15s
        assert_eq!(rep.focused_ms, 90_000);
        assert_eq!(rep.away_apps.len(), 1);
        assert_eq!(rep.away_apps[0].total_ms, 30_000);
        assert_eq!(rep.away_apps[0].visit_count, 1); // 两次间隔 10s < 15s 合并为 1 次
        assert!(!rep.away_apps[0].is_recurring);
        assert_eq!(rep.stayed_screens[0].exe_key, "code.exe");
        assert_eq!(rep.stayed_screens[0].frame_id, Some(42));
        assert_eq!(rep.stayed_screens[0].file_rev, Some(3));

        // 改为 track_only 后绝不能附带截图帧
        c.execute("UPDATE sr_apps SET privacy_mode = 'track_only' WHERE id = 1", [])?;
        let rep_no_cap = build_review_report_conn(c, "s_rev", true, true, base + 120_000)?;
        assert_eq!(rep_no_cap.stayed_screens[0].frame_id, None);

        // 标为专注应用（session 作用域）后立刻重算：分心归零
        let rep_aligned = mark_app_aligned_conn(
            c, "s_rev", None, "domain", "weibo.com", "session", true, true, base + 120_000,
        )?;
        assert_eq!(rep_aligned.distracted_ms, 0);
        assert!(rep_aligned.away_apps.is_empty());
        assert_eq!(rep_aligned.focus_rate, 1.0);
        Ok(())
    })
    .unwrap();
}

#[test]
fn settings_focus_sanitization_and_hex_rgb() {
    let mut s = Settings::default();
    s.focus.display_mode = "invalid".into();
    s.focus.fullscreen_policy = "bad".into();
    s.focus.default_static_pause_secs = 20; // <60 钳制为 60
    s.focus.widget_x = Some(f64::NAN);
    let s = s.sanitized();
    assert_eq!(s.focus.display_mode, "auto");
    assert_eq!(s.focus.fullscreen_policy, "auto");
    assert_eq!(s.focus.default_static_pause_secs, 60);
    assert!(s.focus.widget_x.is_none());

    let mut s0 = Settings::default();
    s0.focus.default_static_pause_secs = 0; // 0 = 关闭，保持 0
    assert_eq!(s0.sanitized().focus.default_static_pause_secs, 0);

    assert_eq!(parse_hex_rgb("#30b0c7"), 0x0030_B0C7);
    assert_eq!(parse_hex_rgb("bad"), 0x0058_56D6);
}

#[test]
fn audio_keep_alive_anchor_delays_pause_and_resets_on_input_or_switch() {
    let t0 = Instant::now();
    let wall0 = 1_000_000i64;
    let threshold = 300_000i64; // 5 min
    let mut tracker = StaticIdleTracker::new(t0);

    // t = 5m00s: 达到阈值，首次允许探测音频；音频活跃后更新锚点，不触发暂停
    let t5m = t0 + Duration::from_secs(300);
    assert!(tracker.should_probe_audio(t5m, 300_000, threshold, true, false));
    tracker.record_audio_probe(t5m, true);
    assert_eq!(tracker.evaluate_auto_pause(t5m, wall0 + 300_000, 300_000, threshold, wall0, false), None);

    // t = 5m05s: 距离上次探测仅 5s < 10s，节流不探测
    let t5m05 = t0 + Duration::from_secs(305);
    assert!(!tracker.should_probe_audio(t5m05, 305_000, threshold, true, false));

    // t = 9m50s: 音频仍活跃，推进锚点至 9m50s
    let t9m50 = t0 + Duration::from_secs(590);
    assert!(tracker.should_probe_audio(t9m50, 590_000, threshold, true, false));
    tracker.record_audio_probe(t9m50, true);
    assert_eq!(tracker.evaluate_auto_pause(t9m50, wall0 + 590_000, 590_000, threshold, wall0, false), None);

    // t = 10m00s: 音频刚停（静音仅 10s），绝不能立刻暂停或回溯掉前 10 分钟
    let t10m = t0 + Duration::from_secs(600);
    assert!(tracker.should_probe_audio(t10m, 600_000, threshold, true, false));
    tracker.record_audio_probe(t10m, false);
    assert_eq!(tracker.evaluate_auto_pause(t10m, wall0 + 600_000, 600_000, threshold, wall0, false), None);

    // t = 14m50s: 音频静音满 5 分钟，触发暂停且冻结起点为音频停止锚点 (wall0 + 9m50s)，保留前 9m50s 听课
    let t14m50 = t0 + Duration::from_secs(890);
    assert_eq!(
        tracker.evaluate_auto_pause(t14m50, wall0 + 890_000, 890_000, threshold, wall0, false),
        Some(wall0 + 590_000)
    );

    // 输入恢复或切窗必须清空音频锚点
    tracker.on_input_active();
    assert!(tracker.last_audio_alive_mono.is_none());
    tracker.record_audio_probe(t14m50, true);
    tracker.on_foreground_changed(t14m50 + Duration::from_secs(1));
    assert!(tracker.last_audio_alive_mono.is_none());
    assert_eq!(
        tracker.evaluate_auto_pause(t14m50 + Duration::from_secs(2), wall0 + 892_000, 892_000, threshold, wall0, false),
        None // 切窗后 unchanged_ms < threshold
    );
}

#[test]
fn category_merge_rejects_merge_into_child_and_three_level_demotion() {
    let db = Db::open_in_memory().unwrap();
    db.with(|c| {
        repo::ensure_default_categories(c)?;

        // 1. 拒绝将大分类合并到自己的小分类中
        let err = repo::delete_or_archive_category(c, "cat_jp", "merge", Some("sub_jp_listen")).unwrap_err();
        assert!(err.to_string().contains("不能将大分类合并到自己的小分类中"));

        // 2. 拒绝将已有小分类的大分类降级为小分类（防止出现 3 级层级）
        let demote_err = repo::save_category(
            c,
            &FocusCategoryInput {
                id: Some("cat_jp".into()),
                parent_id: Some("cat_study".into()),
                name: "日语".into(),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert!(demote_err.to_string().contains("已有小分类的大分类不能降级为小分类"));

        // 3. 子类合并到大类时清空 subcategory_id 与 cached_summary_json
        let mut s1 = make_session("s_sub_to_maj", Some("cat_jp"), Some("sub_jp_vocab"), 1_000);
        s1.cached_summary_json = Some("{\"stale\":true}".into());
        repo::create_session_with_span(c, &s1)?;
        repo::delete_or_archive_category(c, "sub_jp_vocab", "merge", Some("cat_work"))?;
        let r1 = repo::get_session(c, "s_sub_to_maj")?.unwrap();
        assert_eq!(r1.category_id.as_deref(), Some("cat_work"));
        assert!(r1.subcategory_id.is_none());
        assert!(r1.cached_summary_json.is_none());

        // 4. 子类合并到另一子类时同步更新父大类与子类并清空摘要缓存
        let mut s2 = make_session("s_sub_to_sub", Some("cat_jp"), Some("sub_jp_read"), 2_000);
        s2.cached_summary_json = Some("{\"stale\":true}".into());
        repo::create_session_with_span(c, &s2)?;
        repo::delete_or_archive_category(c, "sub_jp_read", "merge", Some("sub_work_code"))?;
        let r2 = repo::get_session(c, "s_sub_to_sub")?.unwrap();
        assert_eq!(r2.category_id.as_deref(), Some("cat_work"));
        assert_eq!(r2.subcategory_id.as_deref(), Some("sub_work_code"));
        assert!(r2.cached_summary_json.is_none());
        Ok(())
    })
    .unwrap();
}

#[test]
fn open_span_reclassify_rejected_and_closed_span_syncs_auto_pause_count() {
    let db = Db::open_in_memory().unwrap();
    db.with(|c| {
        repo::ensure_default_categories(c)?;
        let s = make_session("s_open_reclass", Some("cat_study"), None, 10_000);
        let open_sp = repo::create_session_with_span(c, &s)?;

        // 进行中的未闭合分段必须拒绝重分类
        let err = repo::reclassify_span(c, "s_open_reclass", open_sp.id, "manual_pause").unwrap_err();
        assert!(err.to_string().contains("进行中的分段无法重分类"));

        // 触发自动暂停并恢复后，重分类已闭合的 auto_pause 分段应同步更新 auto_pause_count 与清缓存
        let ap = repo::pause_open_span(c, "s_open_reclass", "auto_pause", Some("static_idle"), 40_000, Some(70_000), Some("tok1"))?;
        repo::resume_with_new_span(c, "s_open_reclass", 90_000)?;
        repo::update_cached_summary(c, "s_open_reclass", "{\"stale\":1}")?;
        assert_eq!(repo::get_session(c, "s_open_reclass")?.unwrap().auto_pause_count, 1);

        repo::reclassify_span(c, "s_open_reclass", ap.id, "running")?;
        let reloaded = repo::get_session(c, "s_open_reclass")?.unwrap();
        assert_eq!(reloaded.auto_pause_count, 0);
        assert!(reloaded.cached_summary_json.is_none());

        // extend_target 同步落库 mode = 'countdown'
        let mut sw = make_session("s_sw_ext", Some("cat_study"), None, 20_000);
        sw.mode = "stopwatch".into();
        sw.target_ms = None;
        repo::create_session_with_span(c, &sw)?;
        let next = repo::extend_target(c, "s_sw_ext", 300_000, 25_000)?;
        let sw_reloaded = repo::get_session(c, "s_sw_ext")?.unwrap();
        assert_eq!(sw_reloaded.mode, "countdown");
        assert_eq!(sw_reloaded.target_ms, Some(next));
        Ok(())
    })
    .unwrap();
}

#[test]
fn absorbed_brief_glances_excluded_from_stayed_screens_and_away_apps() {
    let db = Db::open_in_memory().unwrap();
    db.with(|c| {
        repo::ensure_default_categories(c)?;
        let base = 2_000_000i64;
        let s = make_session("s_absorb", Some("cat_work"), Some("sub_work_code"), base);
        repo::create_session_with_span(c, &s)?;
        repo::finish_session(c, "s_absorb", "completed", base + 120_000, None)?;

        // 1. [0..40s] VS Code (focus)
        // 2. [40..43s] 微博 3s 短暂瞥视 -> 被吸收进 focus，绝不能污染 stayed_screens！
        // 3. [43..70s] VS Code (focus)
        // 4. [70..90s] 微博 20s (distract)
        // 5. [90..93s] Notepad 3s 短暂回切 -> 被吸收进 distract，绝不能污染 away_apps！
        // 6. [93..120s] 微博 27s (distract)
        let slices = [
            (0, 40_000, "code.exe", "VS Code", "main.rs - DATO-OCR", None),
            (40_000, 43_000, "chrome.exe", "Google Chrome", "热搜 - 微博", Some("weibo.com")),
            (43_000, 70_000, "code.exe", "VS Code", "main.rs - DATO-OCR", None),
            (70_000, 90_000, "chrome.exe", "Google Chrome", "热搜 - 微博", Some("weibo.com")),
            (90_000, 93_000, "code.exe", "VS Code", "brief.rs - DATO-OCR", None),
            (93_000, 120_000, "chrome.exe", "Google Chrome", "热搜 - 微博", Some("weibo.com")),
        ];
        for (a, b, exe, disp, title, dom) in slices {
            repo::append_or_merge_activity_slice(
                c,
                &FocusActivitySliceRow {
                    session_id: "s_absorb".into(),
                    start_ms: base + a,
                    end_ms: base + b,
                    app_id: None,
                    title_id: None,
                    exe_key: exe.into(),
                    display_name: disp.into(),
                    subwindow_name: title.into(),
                    domain: dom.map(str::to_string),
                    is_private: false,
                },
            )?;
        }

        let rep = build_review_report_conn(c, "s_absorb", false, false, base + 120_000)?;
        assert_eq!(rep.focused_ms, 70_000);
        assert_eq!(rep.distracted_ms, 50_000);
        // 被吸收的 3s 微博绝不能出现在 stayed_screens
        assert!(!rep.stayed_screens.iter().any(|it| it.exe_key == "chrome.exe"));
        // 被吸收的 3s VS Code 绝不能出现在 away_apps
        assert!(!rep.away_apps.iter().any(|it| it.exe_key == "code.exe"));
        assert_eq!(rep.away_apps.len(), 1);
        assert_eq!(rep.away_apps[0].domain.as_deref(), Some("weibo.com"));

        // 已有 distract 覆盖规则时，mark_app_aligned(session) 应覆写为 aligned；规则变更也清缓存
        let mut s_ov = make_session("s_ov", Some("cat_work"), Some("sub_work_code"), base);
        s_ov.override_rules_json = r#"[{"matchKind":"domain","pattern":"weibo.com","verdict":"distract"}]"#.into();
        s_ov.cached_summary_json = Some("{\"stale\":1}".into());
        repo::create_session_with_span(c, &s_ov)?;
        repo::finish_session(c, "s_ov", "completed", base + 60_000, Some("{\"stale\":1}"))?;
        repo::append_or_merge_activity_slice(
            c,
            &FocusActivitySliceRow {
                session_id: "s_ov".into(),
                start_ms: base,
                end_ms: base + 60_000,
                app_id: None,
                title_id: None,
                exe_key: "chrome.exe".into(),
                display_name: "Google Chrome".into(),
                subwindow_name: "动态首页".into(),
                domain: Some("weibo.com".into()),
                is_private: false,
            },
        )?;
        let before_align = build_review_report_conn(c, "s_ov", false, false, base + 60_000)?;
        assert_eq!(before_align.distracted_ms, 60_000);
        let after_align = mark_app_aligned_conn(c, "s_ov", None, "domain", "weibo.com", "session", false, false, base + 60_000)?;
        assert_eq!(after_align.distracted_ms, 0);

        let rule = repo::save_rule(
            c,
            &FocusCategoryRuleInput {
                category_id: "cat_work".into(),
                match_kind: "domain".into(),
                pattern: "example.com".into(),
                verdict: "aligned".into(),
                ..Default::default()
            },
        )?;
        assert!(repo::get_session(c, "s_ov")?.unwrap().cached_summary_json.is_none());
        repo::update_cached_summary(c, "s_ov", "{\"stale\":2}")?;
        repo::delete_rule(c, rule.id)?;
        assert!(repo::get_session(c, "s_ov")?.unwrap().cached_summary_json.is_none());
        Ok(())
    })
    .unwrap();
}

#[test]
fn empty_task_title_is_preserved_without_backfill() {
    assert_eq!(normalize_task_title(None), "");
    assert_eq!(normalize_task_title(Some("")), "");
    assert_eq!(normalize_task_title(Some("   \t\n  ")), "");
    assert_eq!(normalize_task_title(Some("  背单词  ")), "背单词");
    assert_eq!(normalize_task_title(Some(&"a".repeat(150))).len(), 120);
}

#[test]
fn undo_auto_pause_retro_only_splits_open_span_and_resumes() {
    let db = Db::open_in_memory().unwrap();
    db.with(|c| {
        repo::ensure_default_categories(c)?;
        let s = make_session("s_retro", Some("cat_study"), Some("sub_study_read"), 100_000);
        repo::create_session_with_span(c, &s)?;

        // [100s..400s] running, 自动暂停在 t=700s 触发并回溯冻结至 t=400s
        let _ap = repo::pause_open_span(
            c,
            "s_retro",
            "auto_pause",
            Some("static_idle"),
            400_000,
            Some(700_000),
            Some("tok_retro"),
        )?;

        // 用户在 t=900s 点击 retro_only：
        // - [400s..700s] 恢复为 running (reverted=1)
        // - [700s..900s] 保留为 manual_pause (reason='post_auto_pause')
        // - [900s..NULL] 开启新的 running 分段
        let ok = repo::undo_auto_pause_tx(c, "s_retro", "tok_retro", "retro_only", 900_000)?;
        assert!(ok);

        let sess = repo::get_session(c, "s_retro")?.unwrap();
        assert_eq!(sess.status, "running");
        assert_eq!(sess.auto_pause_count, 0);

        let spans = repo::list_spans(c, "s_retro")?;
        assert_eq!(spans.len(), 4);
        assert_eq!((spans[0].kind.as_str(), spans[0].start_ms, spans[0].end_ms), ("running", 100_000, Some(400_000)));
        assert_eq!((spans[1].kind.as_str(), spans[1].start_ms, spans[1].end_ms, spans[1].reverted), ("running", 400_000, Some(700_000), true));
        assert_eq!(
            (spans[2].kind.as_str(), spans[2].reason.as_deref(), spans[2].start_ms, spans[2].end_ms),
            ("manual_pause", Some("post_auto_pause"), 700_000, Some(900_000))
        );
        assert_eq!((spans[3].kind.as_str(), spans[3].start_ms, spans[3].end_ms), ("running", 900_000, None));

        let totals = compute_span_totals(&spans, 950_000);
        assert_eq!(totals.net_focus_ms, 650_000); // 300s + 300s + 50s
        assert_eq!(totals.manual_pause_ms, 200_000); // 700s..900s
        assert_eq!(totals.auto_pause_ms, 0);
        Ok(())
    })
    .unwrap();
}

fn make_fp(grid: [u8; 272], bounds: (i32, i32, i32, i32)) -> VisualFingerprint {
    VisualFingerprint {
        ts_ms: 0,
        captured_mono: Instant::now(),
        monitor_bounds: bounds,
        hash: crate::screen_record::dedupe::dhash_from_grid(&grid),
        grid,
    }
}

#[test]
fn stasis_ignore_mask_masks_taskbar_and_widget_and_distinguishes_motion() {
    let bounds = (0, 0, 1920, 1080);
    let widget = (1680, 20, 220, 44);
    let pill = (840, 0, 240, 36);
    let mask = build_ignore_mask(bounds, Some(widget), Some(pill));

    // 底行任务栏全部 17 格必须被遮罩
    for col in 0..17 {
        assert!(mask[15 * 17 + col], "bottom row col {col} must be masked");
    }
    // 右上角悬浮小组件与顶部中央原生灵动岛药丸覆盖的网格必须被遮罩，中心区保持未遮罩
    assert!(mask[15]);
    assert!(mask[16]);
    assert!(mask[8]);
    assert!(!mask[7 * 17 + 8]);

    // 负坐标副屏同样准确遮罩
    let neg_mask = build_ignore_mask((-1920, 0, 1920, 1080), Some((-240, 20, 220, 44)), None);
    assert!(neg_mask[15]);
    assert!(neg_mask[16]);
    assert!(!neg_mask[7 * 17 + 8]);

    let base_grid = [120u8; 272];
    let base_fp = make_fp(base_grid, bounds);

    // 1. 仅底行任务栏时钟跳秒 + 小组件区域跳秒 + 1 格光标闪烁 => 必须判定静止
    let mut static_grid = base_grid;
    for col in 0..17 {
        static_grid[15 * 17 + col] = 240;
    }
    static_grid[15] = 10;
    static_grid[16] = 250;
    static_grid[5 * 17 + 5] = 200; // 单格光标闪烁 (< 4 格)
    assert!(!is_visually_changed(&base_fp, &make_fp(static_grid, bounds), &mask));

    // 2. 未遮罩区域视频播放（>= 4 格亮度变化 >= 18）=> 必须判定动态
    let mut video_grid = base_grid;
    for col in 4..10 {
        video_grid[6 * 17 + col] = 180;
    }
    assert!(is_visually_changed(&base_fp, &make_fp(video_grid, bounds), &mask));

    // 3. 双门控评估：视频播放中 ActiveMotion 绝不误暂停；视频结束后静止满 5 分钟准确回溯至定格锚点
    let t0 = Instant::now();
    let wall0 = 10_000_000i64;
    let threshold = 300_000i64;
    let mut tracker = StaticIdleTracker::new(t0);
    let t7m = t0 + Duration::from_secs(420);
    assert_eq!(
        tracker.evaluate_with_stasis(StasisEval::ActiveMotion, t7m, wall0 + 420_000, 420_000, threshold, wall0, false),
        None
    );
    let t12m = t0 + Duration::from_secs(720);
    assert_eq!(
        tracker.evaluate_with_stasis(
            StasisEval::VerifiedStatic { since_mono: t7m, since_wall_ms: wall0 + 420_000 },
            t12m, wall0 + 720_000, 720_000, threshold, wall0, false
        ),
        Some((wall0 + 420_000, "auto_static_5m"))
    );
    // 音频仍在播放时即使视觉静止也不暂停
    tracker.record_audio_probe(t12m - Duration::from_secs(10), true);
    assert_eq!(
        tracker.evaluate_with_stasis(
            StasisEval::VerifiedStatic { since_mono: t7m, since_wall_ms: wall0 + 420_000 },
            t12m, wall0 + 720_000, 720_000, threshold, wall0, false
        ),
        None
    );
}

#[test]
fn insights_aggregates_recurring_distractors_peak_hour_and_two_level_categories() {
    let db = Db::open_in_memory().unwrap();
    db.with(|c| {
        repo::ensure_default_categories(c)?;

        // 构造本地时区 2026-06-15 20:10 / 20:40 / 10:15 三个已完成会话 + 1 个 20 天前会话
        let local_ms = |y: i32, m: u32, d: u32, h: u32, min: u32| -> i64 {
            Local.with_ymd_and_hms(y, m, d, h, min, 0).single().unwrap().timestamp_millis()
        };
        let t_now = local_ms(2026, 6, 15, 22, 0);
        let t_s1 = local_ms(2026, 6, 15, 20, 10);
        let t_s2 = local_ms(2026, 6, 15, 20, 40);
        let t_s3 = local_ms(2026, 6, 14, 10, 15);
        let t_old = local_ms(2026, 5, 20, 15, 0);

        // Session 1: 日语 · 阅读，20m 专注 + 1m 手动暂停；内含 2 次微博分心（各 1m，间隔 2m > 15s）
        let mut s1 = make_session("ins_s1", Some("cat_jp"), Some("sub_jp_read"), t_s1);
        s1.category_name_snapshot = Some("日语".into());
        s1.subcategory_name_snapshot = Some("阅读".into());
        repo::create_session_with_span(c, &s1)?;
        repo::pause_open_span(c, "ins_s1", "manual_pause", None, t_s1 + 600_000, None, None)?;
        repo::resume_with_new_span(c, "ins_s1", t_s1 + 660_000)?;
        repo::finish_session(c, "ins_s1", "completed", t_s1 + 1_260_000, None)?;
        for (a, b, exe, disp, title, dom) in [
            (0, 60_000, "chrome.exe", "Chrome", "热搜 - 微博", Some("weibo.com")),
            (180_000, 240_000, "chrome.exe", "Chrome", "热搜 - 微博", Some("weibo.com")),
        ] {
            repo::append_or_merge_activity_slice(c, &FocusActivitySliceRow {
                session_id: "ins_s1".into(), start_ms: t_s1 + a, end_ms: t_s1 + b,
                app_id: None, title_id: None, exe_key: exe.into(), display_name: disp.into(),
                subwindow_name: title.into(), domain: dom.map(str::to_string), is_private: false,
            })?;
        }

        // Session 2: 日语 · 听力，20m 专注；内含 3m 微博分心 + 1m 抖音分心
        let mut s2 = make_session("ins_s2", Some("cat_jp"), Some("sub_jp_listen"), t_s2);
        s2.category_name_snapshot = Some("日语".into());
        s2.subcategory_name_snapshot = Some("听力".into());
        repo::create_session_with_span(c, &s2)?;
        repo::finish_session(c, "ins_s2", "completed", t_s2 + 1_200_000, None)?;
        for (a, b, title, dom) in [
            (0, 180_000, "微博首页", "weibo.com"),
            (300_000, 360_000, "推荐 - 抖音", "douyin.com"),
        ] {
            repo::append_or_merge_activity_slice(c, &FocusActivitySliceRow {
                session_id: "ins_s2".into(), start_ms: t_s2 + a, end_ms: t_s2 + b,
                app_id: None, title_id: None, exe_key: "chrome.exe".into(), display_name: "Chrome".into(),
                subwindow_name: title.into(), domain: Some(dom.into()), is_private: false,
            })?;
        }

        // Session 3: 工作 · 编码，30m 专注；内含 1m 抖音分心
        let mut s3 = make_session("ins_s3", Some("cat_work"), Some("sub_work_code"), t_s3);
        s3.category_name_snapshot = Some("工作".into());
        s3.subcategory_name_snapshot = Some("编码".into());
        repo::create_session_with_span(c, &s3)?;
        repo::finish_session(c, "ins_s3", "completed", t_s3 + 1_800_000, None)?;
        repo::append_or_merge_activity_slice(c, &FocusActivitySliceRow {
            session_id: "ins_s3".into(), start_ms: t_s3, end_ms: t_s3 + 60_000,
            app_id: None, title_id: None, exe_key: "chrome.exe".into(), display_name: "Chrome".into(),
            subwindow_name: "推荐 - 抖音".into(), domain: Some("douyin.com".into()), is_private: false,
        })?;

        // Session 4: 20 天前已完成，近 7 天应排除，近 30 天应包含
        let s_old = make_session("ins_old", Some("cat_work"), Some("sub_work_code"), t_old);
        repo::create_session_with_span(c, &s_old)?;
        repo::finish_session(c, "ins_old", "completed", t_old + 600_000, None)?;

        let rep7 = build_insights_conn(c, 7, None, false, false, t_now)?;
        assert_eq!(rep7.days, 7);
        assert_eq!(rep7.total_sessions, 3);
        assert_eq!(rep7.total_net_focus_ms, 4_200_000); // 20m + 20m + 30m
        assert_eq!(rep7.total_distracted_ms, 420_000);  // 2m + 4m + 1m
        assert_eq!(rep7.total_paused_ms, 60_000);       // 1m
        assert!((rep7.avg_focus_rate - 0.9).abs() < 1e-4);

        assert_eq!(rep7.top_distractors.len(), 2);
        let top0 = &rep7.top_distractors[0];
        assert_eq!(top0.key, "domain:weibo.com");
        assert_eq!(top0.total_ms, 300_000);
        assert_eq!(top0.total_visits, 3);
        assert_eq!(top0.session_count, 2);
        assert_eq!(top0.total_sessions, 3);
        assert_eq!(top0.peak_hour_range.as_deref(), Some("20:00\u{2013}22:00"));

        let top1 = &rep7.top_distractors[1];
        assert_eq!(top1.key, "domain:douyin.com");
        assert_eq!(top1.total_ms, 120_000);
        assert_eq!(top1.session_count, 2);

        // 两级分类汇总：日语(40m, 2 sessions, 2 subs) 排在 工作(30m, 1 session, 1 sub) 之前
        assert_eq!(rep7.category_breakdown.len(), 2);
        assert_eq!(rep7.category_breakdown[0].id.as_deref(), Some("cat_jp"));
        assert_eq!(rep7.category_breakdown[0].total_focus_ms, 2_400_000);
        assert_eq!(rep7.category_breakdown[0].session_count, 2);
        assert_eq!(rep7.category_breakdown[0].subcategories.len(), 2);
        assert_eq!(rep7.category_breakdown[1].id.as_deref(), Some("cat_work"));
        assert_eq!(rep7.category_breakdown[1].total_focus_ms, 1_800_000);
        assert_eq!(rep7.category_breakdown[1].subcategories[0].id.as_deref(), Some("sub_work_code"));

        // 按分类筛选与 30 天范围
        let rep_jp = build_insights_conn(c, 7, Some("cat_jp"), false, false, t_now)?;
        assert_eq!(rep_jp.total_sessions, 2);
        let rep30 = build_insights_conn(c, 30, None, false, false, t_now)?;
        assert_eq!(rep30.total_sessions, 4);
        Ok(())
    })
    .unwrap();
}
