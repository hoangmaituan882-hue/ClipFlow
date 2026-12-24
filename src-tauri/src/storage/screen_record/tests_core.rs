//! 屏幕时间存储核心单元测试（迁移、跨午夜切分、FTS5、重分类与补录）。

use rusqlite::params;

use super::*;
use crate::storage::{now_ms, Db};

#[test]
fn migration_v10_creates_all_screen_record_tables() {
    let db = Db::open_in_memory().unwrap();
    db.with(|c| {
        let count: i64 = c.query_row(
            "SELECT COUNT(*) FROM sqlite_master
             WHERE type = 'table' AND name LIKE 'sr_%'",
            [],
            |r| r.get(0),
        )?;
        assert!(count >= 10, "expected >= 10 sr_* tables, got {count}");
        Ok(())
    })
    .unwrap();
}

#[test]
fn cross_midnight_session_splits_cleanly_at_local_midnight() {
    let db = Db::open_in_memory().unwrap();
    let (day1_start, day1_end) = local_day_bounds("2026-12-10").unwrap();
    let (day2_start, _) = local_day_bounds("2026-12-11").unwrap();
    assert_eq!(day1_end, day2_start);

    let start = day1_end - 20 * 60_000; // 23:40
    let end = day2_start + 25 * 60_000; // 次日 00:25

    db.with(|c| {
        let app = upsert_app(
            c,
            &UpsertAppParams {
                exe_key: "code.exe",
                display_name: "VS Code",
                exe_path: None,
                icon_rel_path: None,
                dominant_color: Some("#007acc"),
                default_stage: "flow",
            },
        )?;
        record_session_slice(
            c,
            &SessionSliceInput {
                start_ms: start,
                end_ms: end,
                app_id: Some(app.id),
                title_id: None,
                stage: "flow",
                project_id: None,
                rule_id: None,
                source: "auto",
                manual_note: None,
                keystrokes_delta: 900,
            },
        )?;

        let d1 = query_day_overview(c, "2026-12-10")?;
        let d2 = query_day_overview(c, "2026-12-11")?;
        assert_eq!(d1.totals.flow_ms, 20 * 60_000);
        assert_eq!(d2.totals.flow_ms, 25 * 60_000);
        assert_eq!(d1.total_keystrokes + d2.total_keystrokes, 900);
        assert!(day1_start < start);
        Ok(())
    })
    .unwrap();
}

#[test]
fn negative_or_zero_duration_is_rejected_safely() {
    assert!(split_across_local_midnights(1000, 1000).is_empty());
    assert!(split_across_local_midnights(2000, 1000).is_empty());
}

#[test]
fn title_dictionary_deduplicates_same_app_and_raw_title() {
    let db = Db::open_in_memory().unwrap();
    db.with(|c| {
        let app = upsert_app(
            c,
            &UpsertAppParams {
                exe_key: "chrome.exe",
                display_name: "Chrome",
                exe_path: None,
                icon_rel_path: None,
                dominant_color: None,
                default_stage: "browse",
            },
        )?;
        let id1 = upsert_title(
            c,
            &TitleDictParams {
                app_id: app.id,
                raw_title: "GitHub - DATO-OCR - Google Chrome",
                subwindow_name: "GitHub - DATO-OCR",
                domain: Some("github.com"),
                file_path: None,
                git_repo: Some("DATO-OCR"),
            },
        )?;
        let id2 = upsert_title(
            c,
            &TitleDictParams {
                app_id: app.id,
                raw_title: "GitHub - DATO-OCR - Google Chrome",
                subwindow_name: "GitHub - DATO-OCR",
                domain: Some("github.com"),
                file_path: None,
                git_repo: Some("DATO-OCR"),
            },
        )?;
        assert_eq!(id1, id2);
        Ok(())
    })
    .unwrap();
}

#[test]
fn empty_db_day_week_month_queries_never_nan_or_panic() {
    let db = Db::open_in_memory().unwrap();
    db.with(|c| {
        let day = query_day_overview(c, "2026-12-11")?;
        assert_eq!(day.totals.active_ms, 0);
        assert_eq!(day.focus_pct, 0.0);
        assert_eq!(day.hourly.len(), 24);

        let week = query_week_overview(c, "2026-12-11")?;
        assert_eq!(week.days.len(), 7);
        assert_eq!(week.heatmap.len(), 7 * 24);
        assert_eq!(week.focus_pct, 0.0);

        let month = query_month_overview(c, 2026, 12)?;
        assert_eq!(month.days.len(), 31);
        assert_eq!(month.daily_avg_ms, 0);
        Ok(())
    })
    .unwrap();
}

#[test]
fn fts5_chinese_and_english_frame_search_and_delete_app_frames_work() {
    let db = Db::open_in_memory().unwrap();
    let (day_start, _) = local_day_bounds("2026-12-11").unwrap();
    db.with(|c| {
        let app = upsert_app(
            c,
            &UpsertAppParams {
                exe_key: "code.exe",
                display_name: "VS Code",
                exe_path: None,
                icon_rel_path: None,
                dominant_color: Some("#007acc"),
                default_stage: "flow",
            },
        )?;
        let tid = upsert_title(
            c,
            &TitleDictParams {
                app_id: app.id,
                raw_title: "IslandView.tsx - DATO-OCR",
                subwindow_name: "IslandView.tsx",
                domain: None,
                file_path: Some("IslandView.tsx"),
                git_repo: Some("DATO-OCR"),
            },
        )?;
        insert_frame(
            c,
            &InsertFrameParams {
                ts_ms: day_start + 3_600_000,
                session_id: None,
                app_id: app.id,
                title_id: Some(tid),
                rel_path: "screen_record/2026-12-11/f1.jpg",
                width: 1920,
                height: 1080,
                bytes: 42_000,
                dhash_hex: &"0".repeat(64),
                ocr_text: "灵动岛物理弹簧与防抖算法配置",
                ocr_blocks_json: None,
                redactions_json: None,
                kpm: 88,
                fts_extra: "VS Code IslandView.tsx",
            },
        )?;

        let zh_hits = search_frames_fts(c, "物理弹簧", None, Some("2026-12-11"), false, 10)?;
        assert_eq!(zh_hits.len(), 1);
        let en_hits = search_frames_fts(c, "IslandView", None, None, false, 10)?;
        assert_eq!(en_hits.len(), 1);
        // 验证 starred_only 筛选
        assert!(search_frames_fts(c, "物理弹簧", None, None, true, 10)?.is_empty());
        c.execute("UPDATE sr_frames SET starred = 1 WHERE id = ?1", [zh_hits[0].id])?;
        let starred_hits = search_frames_fts(c, "物理弹簧", None, None, true, 10)?;
        assert_eq!(starred_hits.len(), 1);
        assert!(starred_hits[0].starred);

        // 验证当日 OCR 质量统计
        let q0 = query_day_ocr_quality_stats(c, "2026-12-11", 0.78)?;
        assert_eq!(q0.total_frames, 1);
        assert_eq!(q0.text_frames, 1);
        assert_eq!(q0.low_conf_frames, 1);
        update_frame_ocr(
            c,
            zh_hits[0].id,
            "灵动岛物理弹簧与防抖算法配置",
            "siliconflow:deepseek-ai/DeepSeek-OCR",
            Some(0.95),
            false,
            Some(day_start + 3_610_000),
        )?;
        let q1 = query_day_ocr_quality_stats(c, "2026-12-11", 0.78)?;
        assert_eq!(q1.high_conf_frames, 1);
        assert_eq!(q1.upgraded_frames, 1);
        assert_eq!(q1.low_conf_frames, 0);

        // 验证自然语言问记忆（去停用词拆词召回 + 总帧数统计）
        let recall = answer_memory_question(c, "帮我找一下刚才关于物理弹簧的画面", Some("2026-12-11"))?;
        assert_eq!(recall.total_frames, 1);
        assert_eq!(recall.matched_frames.len(), 1);
        assert!(recall.ambient_frames.is_empty());

        let deleted_paths = delete_app_frames(c, app.id)?;
        assert_eq!(deleted_paths, vec!["screen_record/2026-12-11/f1.jpg"]);
        // 删除全部截图后应用档案仍在，且 FTS5 同步清空
        assert!(get_app_by_key(c, "code.exe")?.is_some());
        assert!(search_frames_fts(c, "物理弹簧", None, None, false, 10)?.is_empty());
        Ok(())
    })
    .unwrap();
}

#[test]
fn reclassify_recent_and_calendar_note_sync_work() {
    let db = crate::storage::Db::open_in_memory().unwrap();
    let now = now_ms();
    let start = now - 30 * 60_000;
    let end = now - 10 * 60_000;

    db.with(|c| {
        let app = upsert_app(
            c,
            &UpsertAppParams {
                exe_key: "chrome.exe",
                display_name: "Chrome",
                exe_path: None,
                icon_rel_path: None,
                dominant_color: None,
                default_stage: "browse",
            },
        )?;
        let tid = upsert_title(
            c,
            &TitleDictParams {
                app_id: app.id,
                raw_title: "Rust 教程 - Bilibili",
                subwindow_name: "Rust 教程 - Bilibili",
                domain: Some("bilibili.com"),
                file_path: None,
                git_repo: None,
            },
        )?;
        let sid = record_session_slice(
            c,
            &SessionSliceInput {
                start_ms: start,
                end_ms: end,
                app_id: Some(app.id),
                title_id: Some(tid),
                stage: "distract",
                project_id: None,
                rule_id: None,
                source: "auto",
                manual_note: None,
                keystrokes_delta: 0,
            },
        )?
        .unwrap();

        // 创建新规则把 Rust 教程归为创作，验证近 7 天重算立刻生效
        create_rule(
            c,
            &UpsertRuleInput {
                match_kind: "title".into(),
                pattern: "Rust 教程".into(),
                app_id: None,
                target_stage: Some("create".into()),
                target_project_id: None,
                priority: Some(10),
                origin: Some("user".into()),
            },
        )?;
        let changed = reclassify_recent_sessions(c, 7)?;
        assert_eq!(changed, 1);
        let new_stage: String =
            c.query_row("SELECT stage FROM sr_sessions WHERE id = ?1", [sid], |r| r.get(0))?;
        assert_eq!(new_stage, "create");

        // 验证便签定时提醒自动映射 + 独立日程 CRUD
        c.execute(
            "INSERT INTO notes (id, title, body, color, status, sort_order, created_at, updated_at)
             VALUES ('n1', '评审会', '下午3点评审', 'blue', 'active', 0, ?1, ?1)",
            [now],
        )?;
        c.execute(
            "INSERT INTO note_triggers (id, note_id, token_key, raw_token, line_preview, kind, fire_at_ms, duration_ms, paused, app_armed_after_leave, status, updated_at)
             VALUES ('t1', 'n1', 'k1', '@15点', '架构评审会议', 'clock', ?1, 1800000, 0, 0, 'armed', ?2)",
            params![start, now],
        )?;
        let standalone = upsert_calendar_event(
            c,
            &UpsertCalendarEventInput {
                id: None,
                title: "深度编码时段".into(),
                start_ms: start + 3_600_000,
                end_ms: start + 5_400_000,
                calendar_name: None,
                color: Some("#5856d6".into()),
            },
        )?;
        let events = load_calendar_in_range(c, start - 60_000, start + 7_200_000)?;
        assert_eq!(events.len(), 2);
        assert!(events.iter().any(|e| e.source == "note" && e.title == "架构评审会议"));
        assert!(events.iter().any(|e| e.source == "manual" && e.id == standalone.id));
        assert!(delete_calendar_event(c, &standalone.id)?);

        // 验证 apps_summary 返回 total_frames / total_bytes / last_seen_ms / latest_frame_rel_path
        insert_frame(
            c,
            &InsertFrameParams {
                ts_ms: start + 120_000,
                session_id: Some(sid),
                app_id: app.id,
                title_id: Some(tid),
                rel_path: "screen_record/2026-12-11/f1.jpg",
                width: 1920,
                height: 1080,
                bytes: 120_000,
                dhash_hex: "aa",
                ocr_text: "old",
                fts_extra: "",
                ocr_blocks_json: None,
                redactions_json: None,
                kpm: 0,
            },
        )?;
        insert_frame(
            c,
            &InsertFrameParams {
                ts_ms: start + 240_000,
                session_id: Some(sid),
                app_id: app.id,
                title_id: Some(tid),
                rel_path: "screen_record/2026-12-11/f2.jpg",
                width: 1920,
                height: 1080,
                bytes: 80_000,
                dhash_hex: "bb",
                ocr_text: "new",
                fts_extra: "",
                ocr_blocks_json: None,
                redactions_json: None,
                kpm: 0,
            },
        )?;
        let summaries = query_apps_summary(c, &today_day_key())?;
        assert_eq!(summaries.len(), 1);
        assert_eq!(summaries[0].total_frames, 2);
        assert_eq!(summaries[0].total_bytes, 200_000);
        assert_eq!(summaries[0].last_seen_ms, end);
        assert_eq!(
            summaries[0].latest_frame_rel_path.as_deref(),
            Some("screen_record/2026-12-11/f2.jpg")
        );

        // 验证单帧备注、FTS5 同步与全屏视觉时间线聚合
        let today = today_day_key();
        let snap0 = query_day_frames_page(c, &today, None, "all", true, 100, 0)?;
        assert_eq!(snap0.total_count, 2);
        assert_eq!(snap0.noted_count, 0);
        let newest_id = snap0.frames[0].id;
        assert!(update_frame_note(c, newest_id, "复盘关键架构截图")?);
        let snap1 = query_day_frames_page(c, &today, None, "noted", true, 100, 0)?;
        assert_eq!(snap1.total_count, 2);
        assert_eq!(snap1.noted_count, 1);
        assert_eq!(snap1.frames.len(), 1);
        assert_eq!(snap1.frames[0].note, "复盘关键架构截图");
        let note_hits = search_frames_fts(c, "架构截图", None, None, false, 10)?;
        assert_eq!(note_hits.len(), 1);
        Ok(())
    })
    .unwrap();
}

#[test]
fn stage4_double_backfill_no_doubling_union_totals_and_edit_carves_splits() {
    let db = crate::storage::Db::open_in_memory().unwrap();
    let dk = "2026-12-10";
    let (day_start, day_end) = local_day_bounds(dk).unwrap();
    let t10 = day_start + 10 * 3_600_000;
    let t11 = day_start + 11 * 3_600_000;
    let t10_30 = day_start + 10 * 3_600_000 + 30 * 60_000;

    db.with(|c| {
        // 1. 同一区间用默认 fill_gaps_only 补录两次：第二次被拒且总活跃时长不翻倍（P1-07）
        let first_ids = insert_manual_session_multi(
            c,
            &ManualSessionInput {
                start_ms: t10,
                end_ms: t11,
                stage: "flow".into(),
                project_id: None,
                note: "深度阅读".into(),
                manual_tag: Some("study".into()),
                conflict_policy: None,
            },
        )?;
        assert_eq!(first_ids.len(), 1);
        let second_res = insert_manual_session_multi(
            c,
            &ManualSessionInput {
                start_ms: t10,
                end_ms: t11,
                stage: "flow".into(),
                project_id: None,
                note: "重复补录".into(),
                manual_tag: None,
                conflict_policy: Some("fill_gaps_only".into()),
            },
        );
        assert!(second_res.is_err(), "double backfill in fill_gaps_only must not add extra time");
        let ov1 = query_day_overview(c, dk)?;
        assert_eq!(ov1.totals.active_ms, 3_600_000);
        assert_eq!(ov1.totals.flow_ms, 3_600_000);

        // 2. 即使显式 keep_both 产生重叠段，日/周/月统计仍严格按并集计算不翻倍（P1-07 / D4）
        insert_manual_session_multi(
            c,
            &ManualSessionInput {
                start_ms: t10_30,
                end_ms: t11 + 30 * 60_000,
                stage: "distract".into(),
                project_id: None,
                note: "叠加测试".into(),
                manual_tag: None,
                conflict_policy: Some("keep_both".into()),
            },
        )?;
        let ov2 = query_day_overview(c, dk)?;
        // 并集 [10:00..11:30) = 90 分钟；重叠段 [10:30..11:00) flow 优先于 distract
        assert_eq!(ov2.totals.active_ms, 90 * 60_000);
        assert_eq!(ov2.totals.flow_ms, 60 * 60_000);
        assert_eq!(ov2.totals.distract_ms, 30 * 60_000);
        assert!(ov2.focus_pct <= 100.0);

        let wk = query_week_overview(c, dk)?;
        assert_eq!(wk.totals.active_ms, 90 * 60_000);
        let mo = query_month_overview(c, 2026, 12)?;
        assert_eq!(mo.totals.active_ms, 90 * 60_000);

        // 3. 编辑已有手动记录跨午夜：自动切分为两日切片且在 SAVEPOINT 内原子生效（P1-07）
        let edit_id = insert_manual_session(
            c,
            &ManualSessionInput {
                start_ms: day_end - 60 * 60_000,
                end_ms: day_end - 30 * 60_000,
                stage: "create".into(),
                project_id: None,
                note: "夜间写作".into(),
                manual_tag: None,
                conflict_policy: Some("fill_gaps_only".into()),
            },
        )?;
        let updated = update_manual_session(
            c,
            &UpdateManualSessionInput {
                session_id: edit_id,
                start_ms: Some(day_end - 30 * 60_000),
                end_ms: Some(day_end + 30 * 60_000),
                stage: None,
                project_id: None,
                note: Some("跨午夜写作".into()),
                manual_tag: None,
                conflict_policy: Some("fill_gaps_only".into()),
            },
        )?;
        assert!(updated);
        let count_night: i64 = c.query_row(
            "SELECT COUNT(*) FROM sr_sessions WHERE manual_note = '跨午夜写作'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(count_night, 2, "cross-midnight manual edit must split into 2 daily slices");
        Ok(())
    })
    .unwrap();
}

#[test]
fn stage4_tri_state_patch_deserialization_and_db_roundtrip() {
    // 1. 缺省 vs 显式 null vs 赋值三态反序列化（P1-08）
    let omitted: UpdateAppConfigInput =
        serde_json::from_str(r#"{"appId": 1, "customEnabled": true}"#).unwrap();
    assert_eq!(omitted.custom_interval_s, None);
    assert_eq!(omitted.custom_target_kb, None);

    let cleared: UpdateAppConfigInput =
        serde_json::from_str(r#"{"appId": 1, "customIntervalS": null}"#).unwrap();
    assert_eq!(cleared.custom_interval_s, Some(None));
    assert_eq!(cleared.custom_target_kb, None);

    let assigned: UpdateAppConfigInput =
        serde_json::from_str(r#"{"appId": 1, "customIntervalS": 15, "customTargetKb": 240}"#)
            .unwrap();
    assert_eq!(assigned.custom_interval_s, Some(Some(15)));
    assert_eq!(assigned.custom_target_kb, Some(Some(240)));

    let man_clear: UpdateManualSessionInput =
        serde_json::from_str(r#"{"sessionId": 9, "projectId": null}"#).unwrap();
    assert_eq!(man_clear.project_id, Some(None));
    assert_eq!(man_clear.manual_tag, None);

    // 2. DB 端到端往返：赋值 -> 缺省不覆盖 -> null 清空
    let db = crate::storage::Db::open_in_memory().unwrap();
    db.with(|c| {
        let app = upsert_app(
            c,
            &UpsertAppParams {
                exe_key: "code.exe",
                display_name: "VS Code",
                exe_path: None,
                icon_rel_path: None,
                dominant_color: None,
                default_stage: "flow",
            },
        )?;
        let a1 = update_app_config(
            c,
            &UpdateAppConfigInput {
                app_id: app.id,
                default_stage: None,
                privacy_mode: None,
                custom_enabled: Some(true),
                custom_interval_s: Some(Some(15)),
                custom_target_kb: Some(Some(240)),
            },
        )?;
        assert_eq!(a1.custom_interval_s, Some(15));
        assert_eq!(a1.custom_target_kb, Some(240));

        // 仅清空 custom_interval_s，缺省的 custom_target_kb 必须保持 240
        let a2 = update_app_config(
            c,
            &UpdateAppConfigInput {
                app_id: app.id,
                default_stage: None,
                privacy_mode: None,
                custom_enabled: None,
                custom_interval_s: Some(None),
                custom_target_kb: None,
            },
        )?;
        assert_eq!(a2.custom_interval_s, None);
        assert_eq!(a2.custom_target_kb, Some(240));

        // reclassify_session 三态：赋值 -> 缺省保留 -> Some(None) 清空
        let proj = upsert_project(
            c,
            &UpsertProjectInput {
                id: Some("p-alpha".into()),
                group_name: "Work".into(),
                name: "Alpha".into(),
                color: "#2f6fe4".into(),
                repo_patterns: vec!["alpha".into()],
            },
        )?;
        let (ds, _) = local_day_bounds("2026-12-10")?;
        let sid = record_session_slice(
            c,
            &SessionSliceInput {
                start_ms: ds + 3_600_000,
                end_ms: ds + 3_720_000,
                app_id: Some(app.id),
                title_id: None,
                stage: "browse",
                project_id: None,
                rule_id: None,
                source: "auto",
                manual_note: None,
                keystrokes_delta: 0,
            },
        )?
        .unwrap();
        assert!(reclassify_session(c, sid, Some("flow"), Some(Some(&proj.id)))?);
        assert!(reclassify_session(c, sid, Some("create"), None)?);
        let (st1, pid1): (String, Option<String>) = c.query_row(
            "SELECT stage, project_id FROM sr_sessions WHERE id = ?1",
            [sid],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        assert_eq!(st1, "create");
        assert_eq!(pid1.as_deref(), Some("p-alpha"));

        assert!(reclassify_session(c, sid, None, Some(None))?);
        let pid2: Option<String> = c.query_row(
            "SELECT project_id FROM sr_sessions WHERE id = ?1",
            [sid],
            |r| r.get(0),
        )?;
        assert_eq!(pid2, None);
        Ok(())
    })
    .unwrap();
}

#[test]
fn stage4_manual_override_priority_survives_rule_reclassification() {
    let db = crate::storage::Db::open_in_memory().unwrap();
    let now = now_ms();
    db.with(|c| {
        let app = upsert_app(
            c,
            &UpsertAppParams {
                exe_key: "chrome.exe",
                display_name: "Chrome",
                exe_path: None,
                icon_rel_path: None,
                dominant_color: None,
                default_stage: "browse",
            },
        )?;
        let tid = upsert_title(
            c,
            &TitleDictParams {
                app_id: app.id,
                raw_title: "Daily News - Google Chrome",
                subwindow_name: "Daily News",
                domain: None,
                file_path: None,
                git_repo: None,
            },
        )?;
        let sid_override = record_session_slice_with_merge(
            c,
            &SessionSliceInput {
                start_ms: now - 600_000,
                end_ms: now - 480_000,
                app_id: Some(app.id),
                title_id: Some(tid),
                stage: "browse",
                project_id: None,
                rule_id: None,
                source: "auto",
                manual_note: None,
                keystrokes_delta: 0,
            },
            false,
        )?
        .unwrap();
        let sid_auto = record_session_slice_with_merge(
            c,
            &SessionSliceInput {
                start_ms: now - 300_000,
                end_ms: now - 180_000,
                app_id: Some(app.id),
                title_id: Some(tid),
                stage: "browse",
                project_id: None,
                rule_id: None,
                source: "auto",
                manual_note: None,
                keystrokes_delta: 0,
            },
            false,
        )?
        .unwrap();

        // 人工纠偏第一条会话为 flow
        assert!(reclassify_session(c, sid_override, Some("flow"), None)?);

        // 新建规则把 Daily News 归为 distract 并重算近 7 天
        create_rule(
            c,
            &UpsertRuleInput {
                match_kind: "title".into(),
                pattern: "daily news".into(),
                app_id: None,
                target_stage: Some("distract".into()),
                target_project_id: None,
                priority: Some(10),
                origin: Some("user".into()),
            },
        )?;
        let changed = reclassify_recent_sessions(c, 7)?;
        assert_eq!(changed, 1, "only non-overridden auto session should be updated");

        let st_override: String = c.query_row(
            "SELECT stage FROM sr_sessions WHERE id = ?1",
            [sid_override],
            |r| r.get(0),
        )?;
        let st_auto: String = c.query_row(
            "SELECT stage FROM sr_sessions WHERE id = ?1",
            [sid_auto],
            |r| r.get(0),
        )?;
        assert_eq!(st_override, "flow", "manual_override must survive rule recompute (D4)");
        assert_eq!(st_auto, "distract");
        Ok(())
    })
    .unwrap();
}
