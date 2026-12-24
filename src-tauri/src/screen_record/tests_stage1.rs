//! 屏幕时间 Stage 0/1 隐私门禁、查询计划与默认配置单测。

use crate::settings::Settings;
use crate::storage::screen_record::{self as repo, InsertFrameParams, UpsertAppParams};
use crate::storage::Db;

#[test]
fn stage1_settings_defaults_and_drift_nudge_zero_preserved() {
    let mut s = Settings::default();
    assert_eq!(s.screen_record.ocr_upgrade_mode, "local_only");
    assert!(!s.mcp.allow_screen_memory);

    s.screen_record.drift_nudge_mins = 0;
    let sanitized = s.sanitized();
    assert_eq!(
        sanitized.screen_record.drift_nudge_mins, 0,
        "drift_nudge_mins = 0 must remain disabled instead of clamping to 3"
    );
}

#[test]
fn capture_only_queries_exclude_track_only_and_ignored_apps() {
    let db = Db::open_in_memory().unwrap();
    db.with(|c| {
        let cap_app = repo::upsert_app(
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
        let priv_app = repo::upsert_app(
            c,
            &UpsertAppParams {
                exe_key: "bank.exe",
                display_name: "BankApp",
                exe_path: None,
                icon_rel_path: None,
                dominant_color: None,
                default_stage: "browse",
            },
        )?;
        c.execute(
            "UPDATE sr_apps SET privacy_mode = 'track_only' WHERE id = ?1",
            [priv_app.id],
        )?;

        repo::insert_frame(
            c,
            &InsertFrameParams {
                ts_ms: 1_765_500_000_000,
                session_id: None,
                app_id: cap_app.id,
                title_id: None,
                rel_path: "screen_record/2026-12-12/a.webp",
                width: 1280,
                height: 720,
                bytes: 1000,
                dhash_hex: "aa",
                ocr_text: "unique_token_alpha",
                ocr_blocks_json: None,
                redactions_json: None,
                kpm: 0,
                fts_extra: "VS Code",
            },
        )?;
        repo::insert_frame(
            c,
            &InsertFrameParams {
                ts_ms: 1_765_500_010_000,
                session_id: None,
                app_id: priv_app.id,
                title_id: None,
                rel_path: "screen_record/2026-12-12/b.webp",
                width: 1280,
                height: 720,
                bytes: 1000,
                dhash_hex: "bb",
                ocr_text: "unique_token_alpha secret_bank_balance",
                ocr_blocks_json: None,
                redactions_json: None,
                kpm: 0,
                fts_extra: "BankApp",
            },
        )?;

        let hits = repo::search_frames_fts_capture_only(
            c,
            "unique_token_alpha",
            None,
            None,
            false,
            10,
        )?;
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].app_id, cap_app.id);

        let range = repo::list_frames_in_range_capture_only(
            c,
            1_765_499_000_000,
            1_765_501_000_000,
            None,
            10,
        )?;
        assert_eq!(range.len(), 1);
        assert_eq!(range[0].app_id, cap_app.id);
        Ok(())
    })
    .unwrap();
}

#[test]
fn stage1_legacy_settings_require_explicit_ai_and_cloud_consent() {
    // B1 / D2：模拟老版本 settings.json（含旧 background_slow 与 autoSummarize: true，不含新授权字段）
    let legacy_json = r#"{
        "screenRecord": {
            "ocrUpgradeMode": "background_slow",
            "autoSummarize": true,
            "driftNudgeMins": 0
        },
        "mcp": {
            "enabled": true
        }
    }"#;
    let s: Settings = serde_json::from_str(legacy_json).unwrap();
    let sanitized = s.sanitized();
    assert!(!sanitized.screen_record.allow_cloud_ocr);
    assert!(!sanitized.screen_record.allow_ai_moments);
    assert!(!sanitized.screen_record.allow_ai_assistant);
    assert!(!sanitized.screen_record.allow_ai_life);
    assert!(!sanitized.mcp.allow_screen_memory);
    assert_eq!(sanitized.screen_record.drift_nudge_mins, 0);
    // 即使旧配置写着 background_slow，没有显式 allow_cloud_ocr 也绝不允许联网 OCR
    assert!(!super::ocr_pipeline::cloud_ocr_allowed_for_cfg(
        sanitized.screen_record.allow_cloud_ocr,
        &sanitized.screen_record.ocr_upgrade_mode,
        sanitized.general.offline_mode,
    ));

    // 未知或空 ocr_upgrade_mode 规范化为 local_only
    let mut bad = Settings::default();
    bad.screen_record.ocr_upgrade_mode = "unknown_mode".into();
    assert_eq!(bad.sanitized().screen_record.ocr_upgrade_mode, "local_only");
}

#[test]
fn stage1_privacy_gap_prevents_session_bridging_and_filters_ai_and_mcp_outputs() {
    let db = Db::open_in_memory().unwrap();
    let day_key = "2026-12-12";
    let (day_start, _) = repo::local_day_bounds(day_key).unwrap();
    let t0 = day_start + 10 * 3_600_000;

    db.with(|c| {
        let cap_app = repo::upsert_app(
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
        let priv_app = repo::upsert_app(
            c,
            &UpsertAppParams {
                exe_key: "bank.exe",
                display_name: "BankApp",
                exe_path: None,
                icon_rel_path: None,
                dominant_color: None,
                default_stage: "browse",
            },
        )?;
        c.execute(
            "UPDATE sr_apps SET privacy_mode = 'track_only' WHERE id = ?1",
            [priv_app.id],
        )?;

        // I2：中间隔着 1 秒隐私窗口（allow_merge = false）时绝不桥接合并为连续会话
        let s1 = repo::record_session_slice_with_merge(
            c,
            &repo::SessionSliceInput {
                start_ms: t0,
                end_ms: t0 + 5_000,
                app_id: Some(cap_app.id),
                title_id: None,
                stage: "flow",
                project_id: None,
                rule_id: None,
                source: "auto",
                manual_note: None,
                keystrokes_delta: 5,
            },
            true,
        )?;
        let s2 = repo::record_session_slice_with_merge(
            c,
            &repo::SessionSliceInput {
                start_ms: t0 + 6_000,
                end_ms: t0 + 11_000,
                app_id: Some(cap_app.id),
                title_id: None,
                stage: "flow",
                project_id: None,
                rule_id: None,
                source: "auto",
                manual_note: None,
                keystrokes_delta: 5,
            },
            false,
        )?;
        assert_ne!(s1, s2, "intervening privacy gap must split sessions instead of bridging");

        // 写入一条 track_only 应用会话用于验证 B2 / B3 过滤
        repo::record_session_slice_with_merge(
            c,
            &repo::SessionSliceInput {
                start_ms: t0 + 20_000,
                end_ms: t0 + 50_000,
                app_id: Some(priv_app.id),
                title_id: None,
                stage: "browse",
                project_id: None,
                rule_id: None,
                source: "auto",
                manual_note: None,
                keystrokes_delta: 0,
            },
            true,
        )?;

        // B2/B3：capture_only 日总览与日报只含 VS Code，完全排除 BankApp
        let ov = repo::query_day_overview_capture_only(c, day_key)?;
        assert_eq!(ov.top_apps.len(), 1);
        assert_eq!(ov.top_apps[0].app_id, cap_app.id);
        let standup = repo::generate_markdown_standup_capture_only(c, day_key)?;
        assert!(standup.contains("VS Code"));
        assert!(!standup.contains("BankApp"));

        // B2：segment_is_capture_clean 对纯 capture 时段返回 true，对包含 track_only 应用的时段返回 false
        let clean_apps = serde_json::to_string(&vec![super::dynamics::SegmentAppShare {
            app_id: Some(cap_app.id),
            exe_key: "code.exe".into(),
            display_name: "VS Code".into(),
            icon_rel_path: None,
            dominant_color: None,
            frames: 0,
            duration_ms: 10_000,
        }])
        .unwrap();
        assert!(super::dynamics::segment_is_capture_clean(
            c,
            t0,
            t0 + 12_000,
            &clean_apps
        ));
        assert!(
            !super::dynamics::segment_is_capture_clean(c, t0, t0 + 60_000, &clean_apps),
            "segment overlapping a track_only session must fail capture-clean check"
        );
        Ok(())
    })
    .unwrap();
}

#[test]
fn blocker_gates_cover_backfill_redaction_history_standup_companion_and_settings_merge() {
    // Blocker 1：自然语言补录必须遵守 allow_ai_assistant 与 offline_mode
    assert!(!super::manual_backfill::backfill_ai_allowed(false, false));
    assert!(!super::manual_backfill::backfill_ai_allowed(true, true));
    assert!(super::manual_backfill::backfill_ai_allowed(true, false));

    // Blocker 4：无论自动脱敏开关当前状态如何，未检查帧（redactions_json = None）永远不可外发云端
    assert!(!super::ocr_pipeline::frame_eligible_for_cloud_upload(
        "capture", None
    ));
    assert!(super::ocr_pipeline::frame_eligible_for_cloud_upload(
        "capture",
        Some("[]")
    ));
    assert!(!super::ocr_pipeline::frame_eligible_for_cloud_upload(
        "track_only",
        Some("[]")
    ));

    // Important 4：跨窗口三路合并保留服务端已撤销的云授权与更新过的目录
    let mut srv = serde_json::json!({
        "screenRecord": {
            "allowCloudOcr": false,
            "captureDir": "E:/NewDir",
            "captureIntervalSecs": 3
        }
    });
    let client_base = serde_json::json!({
        "screenRecord": {
            "allowCloudOcr": true,
            "captureDir": "",
            "captureIntervalSecs": 3
        }
    });
    let client_next = serde_json::json!({
        "screenRecord": {
            "allowCloudOcr": true,
            "captureDir": "",
            "captureIntervalSecs": 5
        }
    });
    crate::commands::system::merge_json_three_way(&mut srv, &client_base, &client_next);
    assert_eq!(srv["screenRecord"]["allowCloudOcr"], false);
    assert_eq!(srv["screenRecord"]["captureDir"], "E:/NewDir");
    assert_eq!(srv["screenRecord"]["captureIntervalSecs"], 5);

    // Blocker 2 + Blocker 3 + Important 1 + Suggestion 1
    let db = Db::open_in_memory().unwrap();
    let day_key = "2026-12-12";
    let (day_start, _) = repo::local_day_bounds(day_key).unwrap();
    let t0 = day_start + 14 * 3_600_000;

    db.with(|c| {
        // Suggestion 1：损坏的 apps_json 或空来源绝不能通过 capture-clean
        assert!(!super::dynamics::segment_is_capture_clean(
            c,
            t0,
            t0 + 60_000,
            "{bad-json"
        ));
        assert!(!super::dynamics::segment_is_capture_clean(
            c,
            t0,
            t0 + 60_000,
            "[]"
        ));

        let cap_app = repo::upsert_app(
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
        let priv_app = repo::upsert_app(
            c,
            &UpsertAppParams {
                exe_key: "bank.exe",
                display_name: "BankApp",
                exe_path: None,
                icon_rel_path: None,
                dominant_color: None,
                default_stage: "browse",
            },
        )?;
        c.execute(
            "UPDATE sr_apps SET privacy_mode = 'track_only' WHERE id = ?1",
            [priv_app.id],
        )?;

        // 混合 15 分钟窗口：5 分钟 VS Code + 10 分钟 BankApp
        repo::record_session_slice(
            c,
            &repo::SessionSliceInput {
                start_ms: t0,
                end_ms: t0 + 5 * 60_000,
                app_id: Some(cap_app.id),
                title_id: None,
                stage: "flow",
                project_id: None,
                rule_id: None,
                source: "auto",
                manual_note: None,
                keystrokes_delta: 20,
            },
        )?;
        repo::record_session_slice(
            c,
            &repo::SessionSliceInput {
                start_ms: t0 + 5 * 60_000,
                end_ms: t0 + 15 * 60_000,
                app_id: Some(priv_app.id),
                title_id: None,
                stage: "browse",
                project_id: None,
                rule_id: None,
                source: "auto",
                manual_note: None,
                keystrokes_delta: 0,
            },
        )?;

        let standup = repo::generate_markdown_standup_capture_only(c, day_key)?;
        assert!(standup.contains("VS Code"));
        assert!(!standup.contains("BankApp"));
        assert!(standup.contains("5m"), "standup must exclude BankApp's 10m from active time");
        assert!(!standup.contains("15m"));

        // Blocker 2：历史消息包含（a）11 条截断边界的旧版 `[参考画面 ...]` 问答对、（b）第 7 个超出 UI 截断范围的审计片段被排除、
        // 以及（c）损坏的 evidence_json，均必须整组剔除且不被截断拆散
        let seg7_id: i64 = {
            let priv_apps = serde_json::to_string(&vec![super::dynamics::SegmentAppShare {
                app_id: Some(priv_app.id),
                exe_key: "bank.exe".into(),
                display_name: "BankApp".into(),
                icon_rel_path: None,
                dominant_color: None,
                frames: 0,
                duration_ms: 60_000,
            }])
            .unwrap();
            c.execute(
                "INSERT INTO sr_segments (day_key, start_ms, end_ms, status, frame_count, samples_json, apps_json, titles_json, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'completed', 0, '[]', ?4, '[]', ?5, ?5)",
                rusqlite::params![day_key, t0 + 300_000, t0 + 360_000, priv_apps, t0],
            )?;
            c.last_insert_rowid()
        };
        let clean_audit = Some(super::assistant::SrAiAuditSources {
            app_ids: vec![cap_app.id],
            segment_ids: Vec::new(),
            frame_ids: Vec::new(),
        });
        let mut msgs: Vec<super::assistant::SrAiMessage> = vec![
            // 索引 0-1（11 条中第 1 组）：旧版拼接 [参考画面 ...] 的 user + 看似无帧的 assistant，先配对剔除后绝不能残留索引 1 的 assistant
            super::assistant::SrAiMessage {
                id: 1,
                conv_id: "c1".into(),
                role: "user".into(),
                content: "[参考画面 14:00 · BankApp]\nsecret".into(),
                reasoning: None,
                evidence: Default::default(),
                attached_segment: None,
                model_label: None,
                created_at: t0,
                evidence_corrupt: false,
            },
            super::assistant::SrAiMessage {
                id: 2,
                conv_id: "c1".into(),
                role: "assistant".into(),
                content: "leaked reply from legacy frame".into(),
                reasoning: None,
                evidence: super::assistant::SrAiEvidence {
                    audit_sources: clean_audit.clone(),
                    ..Default::default()
                },
                attached_segment: None,
                model_label: None,
                created_at: t0 + 100,
                evidence_corrupt: false,
            },
            // 索引 2-3：展示证据截断为空，但完整 audit_sources 中包含第 7 个已排除片段 seg7_id → 整组剔除
            super::assistant::SrAiMessage {
                id: 3,
                conv_id: "c1".into(),
                role: "user".into(),
                content: "ask about 7th segment".into(),
                reasoning: None,
                evidence: Default::default(),
                attached_segment: None,
                model_label: None,
                created_at: t0 + 200,
                evidence_corrupt: false,
            },
            super::assistant::SrAiMessage {
                id: 4,
                conv_id: "c1".into(),
                role: "assistant".into(),
                content: "reply citing 7th segment".into(),
                reasoning: None,
                evidence: super::assistant::SrAiEvidence {
                    audit_sources: Some(super::assistant::SrAiAuditSources {
                        app_ids: vec![cap_app.id],
                        segment_ids: vec![seg7_id],
                        frame_ids: Vec::new(),
                    }),
                    ..Default::default()
                },
                attached_segment: None,
                model_label: None,
                created_at: t0 + 300,
                evidence_corrupt: false,
            },
            // 索引 4-5：evidence_corrupt = true 的损坏记录 → 整组剔除
            super::assistant::SrAiMessage {
                id: 5,
                conv_id: "c1".into(),
                role: "user".into(),
                content: "corrupt turn".into(),
                reasoning: None,
                evidence: Default::default(),
                attached_segment: None,
                model_label: None,
                created_at: t0 + 400,
                evidence_corrupt: false,
            },
            super::assistant::SrAiMessage {
                id: 6,
                conv_id: "c1".into(),
                role: "assistant".into(),
                content: "corrupt reply".into(),
                reasoning: None,
                evidence: Default::default(),
                attached_segment: None,
                model_label: None,
                created_at: t0 + 500,
                evidence_corrupt: true,
            },
        ];
        // 补 2 组干净问答 + 当前最新提问（共 11 条消息）
        for k in 0..2_i64 {
            msgs.push(super::assistant::SrAiMessage {
                id: 7 + k * 2,
                conv_id: "c1".into(),
                role: "user".into(),
                content: format!("clean q{k}"),
                reasoning: None,
                evidence: Default::default(),
                attached_segment: None,
                model_label: None,
                created_at: t0 + 600 + k * 200,
                evidence_corrupt: false,
            });
            msgs.push(super::assistant::SrAiMessage {
                id: 8 + k * 2,
                conv_id: "c1".into(),
                role: "assistant".into(),
                content: format!("clean a{k}"),
                reasoning: None,
                evidence: super::assistant::SrAiEvidence {
                    audit_sources: clean_audit.clone(),
                    ..Default::default()
                },
                attached_segment: None,
                model_label: None,
                created_at: t0 + 700 + k * 200,
                evidence_corrupt: false,
            });
        }
        msgs.push(super::assistant::SrAiMessage {
            id: 11,
            conv_id: "c1".into(),
            role: "user".into(),
            content: "clean current question".into(),
            reasoning: None,
            evidence: Default::default(),
            attached_segment: None,
            model_label: None,
            created_at: t0 + 2000,
            evidence_corrupt: false,
        });
        let (clean_hist, _hist_audit) = super::assistant::filter_capture_clean_history(c, &msgs, 11);
        assert_eq!(clean_hist.len(), 5, "only 2 clean pairs + current question should remain");
        assert!(clean_hist.iter().all(|p| !p.text.contains("leaked") && !p.text.contains("7th") && !p.text.contains("corrupt")));
        assert_eq!(clean_hist.last().unwrap().text, "clean current question");

        // I7-1：验证跨 15 分钟窗口的长会话（09:10–09:40）在 capture_only 日报中覆盖全部 3 个时间窗
        let t_long = day_start + 9 * 3_600_000 + 10 * 60_000;
        repo::record_session_slice(
            c,
            &repo::SessionSliceInput {
                start_ms: t_long,
                end_ms: t_long + 30 * 60_000,
                app_id: Some(cap_app.id),
                title_id: None,
                stage: "flow",
                project_id: None,
                rule_id: None,
                source: "auto",
                manual_note: None,
                keystrokes_delta: 0,
            },
        )?;
        let standup_multi = repo::generate_markdown_standup_capture_only(c, day_key)?;
        assert!(standup_multi.contains("09:00–09:15"));
        assert!(standup_multi.contains("09:15–09:30"));
        assert!(standup_multi.contains("09:30–09:45"));

        // I1-1：伴随音轨 A → 隐私断点 → B → A，即使 B 先恢复写入，A 也不得与断点前的旧记录合并
        let break_ms = t0 + 11_000;
        repo::record_companion_slice_with_min_end(c, t0, t0 + 10_000, "music", "Spotify", None, 0)?;
        repo::record_companion_slice_with_min_end(c, t0 + 12_000, t0 + 14_000, "call", "Zoom", None, break_ms)?;
        repo::record_companion_slice_with_min_end(c, t0 + 15_000, t0 + 25_000, "music", "Spotify", None, break_ms)?;
        let comp_cnt: i64 = c.query_row(
            "SELECT COUNT(*) FROM sr_companion_spans WHERE label = 'Spotify'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(comp_cnt, 2, "A -> privacy break -> B -> A must never bridge A across break");
        Ok(())
    })
    .unwrap();
}

#[test]
fn stage0_query_plans_and_latency_baseline() {
    let db = Db::open_in_memory().unwrap();
    let day_key = "2026-12-12";
    let (day_start, day_end) = repo::local_day_bounds(day_key).unwrap();
    db.with(|c| {
        let app = repo::upsert_app(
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
        for i in 0..200_i64 {
            let s = day_start + i * 60_000;
            repo::record_session_slice_with_merge(
                c,
                &repo::SessionSliceInput {
                    start_ms: s,
                    end_ms: s + 45_000,
                    app_id: Some(app.id),
                    title_id: None,
                    stage: "flow",
                    project_id: None,
                    rule_id: None,
                    source: "auto",
                    manual_note: None,
                    keystrokes_delta: 10,
                },
                false,
            )?;
            repo::insert_frame(
                c,
                &InsertFrameParams {
                    ts_ms: s + 5_000,
                    session_id: None,
                    app_id: app.id,
                    title_id: None,
                    rel_path: &format!("screen_record/2026-12-12/f{i}.webp"),
                    width: 1280,
                    height: 720,
                    bytes: 50_000,
                    dhash_hex: "00",
                    ocr_text: "baseline benchmark token",
                    ocr_blocks_json: None,
                    redactions_json: Some("[]"),
                    kpm: 30,
                    fts_extra: "VS Code",
                },
            )?;
        }

        // 核验核心按时间范围查询命中索引而非全表扫描
        let mut stmt = c.prepare(
            "EXPLAIN QUERY PLAN SELECT id FROM sr_frames WHERE ts_ms >= ?1 AND ts_ms < ?2",
        )?;
        let frame_plan: Vec<String> = stmt
            .query_map(rusqlite::params![day_start, day_end], |r| r.get::<_, String>(3))?
            .flatten()
            .collect();
        assert!(
            frame_plan.iter().any(|p| p.contains("INDEX")),
            "sr_frames range query must use index, got: {frame_plan:?}"
        );

        let mut stmt2 = c.prepare(
            "EXPLAIN QUERY PLAN SELECT id FROM sr_sessions WHERE start_ms < ?2 AND end_ms > ?1",
        )?;
        let sess_plan: Vec<String> = stmt2
            .query_map(rusqlite::params![day_start, day_end], |r| r.get::<_, String>(3))?
            .flatten()
            .collect();
        assert!(
            sess_plan.iter().any(|p| p.contains("INDEX")),
            "sr_sessions range query must use index, got: {sess_plan:?}"
        );

        // 核验 200 会话 + 200 帧下核心日查询与 capture_only 日报查询延迟处于毫秒级
        let t_start = std::time::Instant::now();
        let ov = repo::query_day_overview_capture_only(c, day_key)?;
        let standup = repo::generate_markdown_standup_capture_only(c, day_key)?;
        let elapsed_ms = t_start.elapsed().as_millis();
        assert_eq!(ov.sessions.len(), 200);
        assert!(standup.contains("VS Code"));
        assert!(
            elapsed_ms < 500,
            "day overview + standup exceeded 500ms budget: {elapsed_ms}ms"
        );
        Ok(())
    })
    .unwrap();
}

