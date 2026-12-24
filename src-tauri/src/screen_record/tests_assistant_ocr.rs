//! 屏幕时间 AI 助手持久化、审计继承与后台云端 OCR 门禁单测。

use crate::storage::screen_record::{self as repo, InsertFrameParams, UpsertAppParams};
use crate::storage::Db;
#[test]
fn assistant_real_db_roundtrip_preserves_normal_and_segment_only_user_messages() {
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
        let seg_apps = serde_json::to_string(&vec![super::dynamics::SegmentAppShare {
            app_id: Some(cap_app.id),
            exe_key: "code.exe".into(),
            display_name: "VS Code".into(),
            icon_rel_path: None,
            dominant_color: None,
            frames: 0,
            duration_ms: 60_000,
        }])
        .unwrap();
        c.execute(
            "INSERT INTO sr_segments (day_key, start_ms, end_ms, status, frame_count, samples_json, apps_json, titles_json, created_at, updated_at)
             VALUES (?1, ?2, ?3, 'completed', 0, '[]', ?4, '[]', ?5, ?5)",
            rusqlite::params![day_key, t0, t0 + 60_000, seg_apps, t0],
        )?;
        let clean_seg_id = c.last_insert_rowid();

        let conv_id = "conv-real-roundtrip";
        c.execute(
            "INSERT INTO sr_ai_conversations (id, title, scope_kind, scope_day_key, created_at, updated_at)
             VALUES (?1, 'Roundtrip', 'day', ?2, ?3, ?3)",
            rusqlite::params![conv_id, day_key, t0],
        )?;

        let clean_ev_json = serde_json::to_string(&super::assistant::SrAiEvidence {
            audit_sources: Some(super::assistant::SrAiAuditSources {
                app_ids: vec![cap_app.id],
                segment_ids: vec![clean_seg_id],
                frame_ids: Vec::new(),
            }),
            ..Default::default()
        })
        .unwrap();
        let default_user_ev_json =
            serde_json::to_string(&super::assistant::SrAiEvidence::default()).unwrap();
        let seg_ref_json = serde_json::to_string(&super::assistant::SrAiSegmentRef {
            id: clean_seg_id,
            day_key: day_key.into(),
            start_ms: t0,
            end_ms: t0 + 60_000,
            title: "编写核心测试".into(),
        })
        .unwrap();

        // 1) 历史库中旧版普通用户消息写入 "{}"（无 frames/segments 键）→ 必须正常反序列化保留
        c.execute(
            "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, attached_segment_json, created_at)
             VALUES (?1, 'user', 'legacy plain question', '{}', NULL, ?2)",
            rusqlite::params![conv_id, t0 + 1],
        )?;
        c.execute(
            "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, attached_segment_json, created_at)
             VALUES (?1, 'assistant', 'legacy plain answer', ?2, NULL, ?3)",
            rusqlite::params![conv_id, clean_ev_json, t0 + 2],
        )?;

        // 2) 新版仅附动态片段的用户消息（完整默认 JSON + attached_segment_json）→ 必须正常保留
        c.execute(
            "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, attached_segment_json, created_at)
             VALUES (?1, 'user', 'segment-only question', ?2, ?3, ?4)",
            rusqlite::params![conv_id, default_user_ev_json, seg_ref_json, t0 + 3],
        )?;
        c.execute(
            "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, attached_segment_json, created_at)
             VALUES (?1, 'assistant', 'segment-only answer', ?2, NULL, ?3)",
            rusqlite::params![conv_id, clean_ev_json, t0 + 4],
        )?;

        // 3) 真正损坏的 evidence_json → 必须标记 evidence_corrupt 并整组剔除
        c.execute(
            "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, attached_segment_json, created_at)
             VALUES (?1, 'user', 'bad json question', '{corrupt', NULL, ?2)",
            rusqlite::params![conv_id, t0 + 5],
        )?;
        c.execute(
            "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, attached_segment_json, created_at)
             VALUES (?1, 'assistant', 'bad json answer', ?2, NULL, ?3)",
            rusqlite::params![conv_id, clean_ev_json, t0 + 6],
        )?;

        // 4) 缺少 audit_sources 的老版助手回复（"{}"）→ 必须整组剔除
        c.execute(
            "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, attached_segment_json, created_at)
             VALUES (?1, 'user', 'unaudited turn question', '{}', NULL, ?2)",
            rusqlite::params![conv_id, t0 + 7],
        )?;
        c.execute(
            "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, attached_segment_json, created_at)
             VALUES (?1, 'assistant', 'unaudited legacy answer', '{}', NULL, ?2)",
            rusqlite::params![conv_id, t0 + 8],
        )?;

        // 5) 当前新提问
        c.execute(
            "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, attached_segment_json, created_at)
             VALUES (?1, 'user', 'current question', ?2, NULL, ?3)",
            rusqlite::params![conv_id, default_user_ev_json, t0 + 9],
        )?;
        let current_id = c.last_insert_rowid();

        let loaded = super::assistant::load_messages_in(c, conv_id)?;
        assert_eq!(loaded.len(), 9);
        assert!(!loaded[0].evidence_corrupt, "legacy '{{}}' user message must not be corrupt");
        assert!(!loaded[2].evidence_corrupt, "segment-only user message must not be corrupt");
        assert!(loaded[4].evidence_corrupt, "malformed JSON must be flagged corrupt");

        let (clean_hist, hist_audit) =
            super::assistant::filter_capture_clean_history(c, &loaded, current_id);
        let texts: Vec<&str> = clean_hist.iter().map(|p| p.text.as_str()).collect();
        assert_eq!(
            texts,
            vec![
                "legacy plain question",
                "legacy plain answer",
                "segment-only question",
                "segment-only answer",
                "current question",
            ]
        );
        assert!(hist_audit.app_ids.contains(&cap_app.id));
        assert!(hist_audit.segment_ids.contains(&clean_seg_id));
        Ok(())
    })
    .unwrap();
}

#[test]
fn assistant_equal_length_backfill_and_transitive_audit_inheritance() {
    let db = Db::open_in_memory().unwrap();
    let day_key = "2026-12-12";
    let (day_start, _) = repo::local_day_bounds(day_key).unwrap();
    let t0 = day_start + 11 * 3_600_000;
    db.with(|c| {
        let app_a = repo::upsert_app(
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
        let app_b = repo::upsert_app(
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
        let frame_b = repo::insert_frame(
            c,
            &InsertFrameParams {
                ts_ms: t0,
                session_id: None,
                app_id: app_b.id,
                title_id: None,
                rel_path: "screen_record/2026-12-12/bank_ref.webp",
                width: 1280,
                height: 720,
                bytes: 12_000,
                dhash_hex: "01",
                ocr_text: "sensitive balance",
                ocr_blocks_json: None,
                redactions_json: Some("[]"),
                kpm: 0,
                fts_extra: "BankApp",
            },
        )?;

        // (A) 等长补位场景：5 组历史问答 + 当前提问（预算 10 条保留最近 4 组 + 当前 = 9 条）
        let conv_backfill = "conv-equal-len-backfill";
        c.execute(
            "INSERT INTO sr_ai_conversations (id, title, scope_kind, scope_day_key, created_at, updated_at)
             VALUES (?1, 'Backfill', 'day', ?2, ?3, ?3)",
            rusqlite::params![conv_backfill, day_key, t0],
        )?;
        let ev_a = serde_json::to_string(&super::assistant::SrAiEvidence {
            audit_sources: Some(super::assistant::SrAiAuditSources {
                app_ids: vec![app_a.id],
                segment_ids: Vec::new(),
                frame_ids: Vec::new(),
            }),
            ..Default::default()
        })
        .unwrap();
        let ev_b = serde_json::to_string(&super::assistant::SrAiEvidence {
            audit_sources: Some(super::assistant::SrAiAuditSources {
                app_ids: vec![app_b.id],
                segment_ids: Vec::new(),
                frame_ids: vec![frame_b],
            }),
            ..Default::default()
        })
        .unwrap();
        let user_ev =
            serde_json::to_string(&super::assistant::SrAiEvidence::default()).unwrap();

        for turn in 1..=5_i64 {
            c.execute(
                "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, created_at)
                 VALUES (?1, 'user', ?2, ?3, ?4)",
                rusqlite::params![conv_backfill, format!("q{turn}"), user_ev, t0 + turn * 10],
            )?;
            let ans_ev = if turn == 4 { &ev_b } else { &ev_a };
            c.execute(
                "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, created_at)
                 VALUES (?1, 'assistant', ?2, ?3, ?4)",
                rusqlite::params![conv_backfill, format!("a{turn}"), ans_ev, t0 + turn * 10 + 1],
            )?;
        }
        c.execute(
            "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, created_at)
             VALUES (?1, 'user', 'q_now', ?2, ?3)",
            rusqlite::params![conv_backfill, user_ev, t0 + 100],
        )?;
        let cur_id = c.last_insert_rowid();

        let before_msgs = super::assistant::load_messages_in(c, conv_backfill)?;
        let (hist_before, _) =
            super::assistant::filter_capture_clean_history(c, &before_msgs, cur_id);
        assert_eq!(hist_before.len(), 9);
        assert!(hist_before.iter().any(|p| p.text == "a4"));
        assert!(!hist_before.iter().any(|p| p.text == "a1"));

        // 异步间隙内将 BankApp 改为 ignore：第 4 组被剔除、第 1 组补位，长度依然是 9，但现场重算的 live_history 绝不包含 q4/a4
        c.execute(
            "UPDATE sr_apps SET privacy_mode = 'ignore' WHERE id = ?1",
            [app_b.id],
        )?;
        let after_msgs = super::assistant::load_messages_in(c, conv_backfill)?;
        let (live_history, _) =
            super::assistant::filter_capture_clean_history(c, &after_msgs, cur_id);
        assert_eq!(live_history.len(), 9, "earlier clean pair should backfill to length 9");
        assert!(live_history.iter().any(|p| p.text == "a1"));
        assert!(
            live_history.iter().all(|p| p.text != "q4" && p.text != "a4"),
            "live_history must never contain excluded turn 4"
        );
        Ok(())
    })
    .unwrap();

    // (B) 多轮传递来源继承：第 1 轮引用 frame_b，
    // 第 2 轮走真实生产入口 `verify_and_dispatch_assistant` + `persist_assistant_reply_in` 自动继承合并历史审计来源；
    // 随后撤销 BankApp 权限，第 3 轮重算时第 1 轮与第 2 轮必须同步失效
    let (app_a_id, app_b_id, frame_b_id, turn2_user_id, conv_trans, user_ev) = {
        let db2 = Db::open_in_memory().unwrap();
        let ids = db2
            .with(|c| {
                let app_a = repo::upsert_app(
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
                let app_b = repo::upsert_app(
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
                let frame_b = repo::insert_frame(
                    c,
                    &InsertFrameParams {
                        ts_ms: t0,
                        session_id: None,
                        app_id: app_b.id,
                        title_id: None,
                        rel_path: "screen_record/2026-12-12/bank_ref2.webp",
                        width: 1280,
                        height: 720,
                        bytes: 12_000,
                        dhash_hex: "02",
                        ocr_text: "sensitive balance",
                        ocr_blocks_json: None,
                        redactions_json: Some("[]"),
                        kpm: 0,
                        fts_extra: "BankApp",
                    },
                )?;
                let ev_b = serde_json::to_string(&super::assistant::SrAiEvidence {
                    audit_sources: Some(super::assistant::SrAiAuditSources {
                        app_ids: vec![app_b.id],
                        segment_ids: Vec::new(),
                        frame_ids: vec![frame_b],
                    }),
                    ..Default::default()
                })
                .unwrap();
                let u_ev =
                    serde_json::to_string(&super::assistant::SrAiEvidence::default()).unwrap();
                let cid = "conv-transitive-audit-real";
                c.execute(
                    "INSERT INTO sr_ai_conversations (id, title, scope_kind, scope_day_key, created_at, updated_at)
                     VALUES (?1, 'TransitiveReal', 'day', ?2, ?3, ?3)",
                    rusqlite::params![cid, day_key, t0],
                )?;
                c.execute(
                    "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, created_at)
                     VALUES (?1, 'user', 'turn1 ask about bank frame', ?2, ?3)",
                    rusqlite::params![cid, u_ev, t0 + 1],
                )?;
                c.execute(
                    "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, created_at)
                     VALUES (?1, 'assistant', 'turn1 cites bank frame', ?2, ?3)",
                    rusqlite::params![cid, ev_b, t0 + 2],
                )?;
                c.execute(
                    "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, created_at)
                     VALUES (?1, 'user', 'turn2 summarize previous answer', ?2, ?3)",
                    rusqlite::params![cid, u_ev, t0 + 3],
                )?;
                let t2_uid = c.last_insert_rowid();
                Ok((app_a.id, app_b.id, frame_b, t2_uid, cid.to_string(), u_ev))
            })
            .unwrap();

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let direct_audit = super::assistant::SrAiAuditSources {
            app_ids: vec![ids.0],
            segment_ids: Vec::new(),
            frame_ids: Vec::new(),
        };
        // 第 2 轮经生产门禁 verify_and_dispatch_assistant 执行，并由 persist_assistant_reply_in 落库自动合并历史来源
        let ((sent_texts, reply_text), live_hist_audit) = rt
            .block_on(super::assistant::verify_and_dispatch_assistant(
                &db2,
                &ids.4,
                ids.3,
                &direct_audit,
                None,
                None,
                || true,
                |live_history| async move {
                    let texts: Vec<String> =
                        live_history.into_iter().map(|p| p.text).collect();
                    (texts, "turn2 derived summary from bank frame".to_string())
                },
            ))
            .expect("clean turn 2 must dispatch");
        assert!(sent_texts.iter().any(|t| t == "turn1 cites bank frame"));
        assert!(live_hist_audit.frame_ids.contains(&ids.2));
        assert!(live_hist_audit.app_ids.contains(&ids.1));

        db2.with(|c| {
            super::assistant::persist_assistant_reply_in(
                c,
                &ids.4,
                reply_text,
                None,
                super::assistant::SrAiEvidence {
                    audit_sources: Some(direct_audit.clone()),
                    ..Default::default()
                },
                &live_hist_audit,
                "Mock · model".into(),
                t0 + 4,
            )?;
            c.execute(
                "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, created_at)
                 VALUES (?1, 'user', 'turn3 new question', ?2, ?3)",
                rusqlite::params![&ids.4, &ids.5, t0 + 5],
            )?;
            let turn3_user_id = c.last_insert_rowid();

            // 撤销 BankApp 权限后，第 1 轮与依赖它的第 2 轮必须同时被过滤
            c.execute(
                "UPDATE sr_apps SET privacy_mode = 'ignore' WHERE id = ?1",
                [ids.1],
            )?;
            let turn3_msgs = super::assistant::load_messages_in(c, &ids.4)?;
            let (turn3_hist, _) =
                super::assistant::filter_capture_clean_history(c, &turn3_msgs, turn3_user_id);
            let turn3_texts: Vec<&str> = turn3_hist.iter().map(|p| p.text.as_str()).collect();
            assert_eq!(
                turn3_texts,
                vec!["turn3 new question"],
                "both turn1 and transitively dependent turn2 must be excluded after app_b revocation"
            );
            Ok(())
        })
        .unwrap();
        ids
    };
    let _ = (app_a_id, app_b_id, frame_b_id, turn2_user_id, conv_trans, user_ev);

    // (C) 并发同步点验证：助手通过前置授权检查后等待 SQLite 互斥锁期间撤销 allow_ai_assistant，
    // 持锁释放后 post-DB 复核必须拦截，远程调用次数严格为 0
    let db_conc = std::sync::Arc::new(Db::open_in_memory().unwrap());
    let (conv_c, user_c_id, audit_c) = db_conc
        .with(|c| {
            let app_a = repo::upsert_app(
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
            let u_ev =
                serde_json::to_string(&super::assistant::SrAiEvidence::default()).unwrap();
            let cid = "conv-db-lock-revoke";
            c.execute(
                "INSERT INTO sr_ai_conversations (id, title, scope_kind, scope_day_key, created_at, updated_at)
                 VALUES (?1, 'LockRevoke', 'day', ?2, ?3, ?3)",
                rusqlite::params![cid, day_key, t0],
            )?;
            c.execute(
                "INSERT INTO sr_ai_messages (conv_id, role, content, evidence_json, created_at)
                 VALUES (?1, 'user', 'concurrent question', ?2, ?3)",
                rusqlite::params![cid, u_ev, t0 + 1],
            )?;
            let uid = c.last_insert_rowid();
            Ok((
                cid.to_string(),
                uid,
                super::assistant::SrAiAuditSources {
                    app_ids: vec![app_a.id],
                    segment_ids: Vec::new(),
                    frame_ids: Vec::new(),
                },
            ))
        })
        .unwrap();

    let allow_assistant = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
    let auth_check_count = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let remote_calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let (db_locked_tx, db_locked_rx) = std::sync::mpsc::channel::<()>();
    let (pre_auth_done_tx, pre_auth_done_rx) = std::sync::mpsc::channel::<()>();

    let db_holder = std::sync::Arc::clone(&db_conc);
    let allow_holder = std::sync::Arc::clone(&allow_assistant);
    let holder = std::thread::spawn(move || {
        db_holder
            .with(|_| {
                db_locked_tx.send(()).unwrap();
                // 等主线程通过前置授权检查并开始等待 DB 互斥锁后，模拟用户撤销助手授权再释放 DB 锁
                pre_auth_done_rx.recv().unwrap();
                std::thread::sleep(std::time::Duration::from_millis(15));
                allow_holder.store(false, std::sync::atomic::Ordering::SeqCst);
                Ok(())
            })
            .unwrap();
    });

    db_locked_rx.recv().unwrap();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let allow_gate = std::sync::Arc::clone(&allow_assistant);
    let count_gate = std::sync::Arc::clone(&auth_check_count);
    let calls_dispatch = std::sync::Arc::clone(&remote_calls);
    let res = rt.block_on(super::assistant::verify_and_dispatch_assistant(
        &db_conc,
        &conv_c,
        user_c_id,
        &audit_c,
        None,
        None,
        move || {
            let n = count_gate.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let ok = allow_gate.load(std::sync::atomic::Ordering::SeqCst);
            if n == 0 {
                let _ = pre_auth_done_tx.send(());
            }
            ok
        },
        move |_live_history| async move {
            calls_dispatch.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        },
    ));
    holder.join().unwrap();

    assert!(res.is_err(), "revoking allow_ai_assistant while waiting on DB lock must block dispatch");
    assert_eq!(
        auth_check_count.load(std::sync::atomic::Ordering::SeqCst),
        2,
        "must run both pre-DB and post-DB auth checks"
    );
    assert_eq!(
        remote_calls.load(std::sync::atomic::Ordering::SeqCst),
        0,
        "remote AI call count must be zero after mid-flight revocation"
    );
}

#[test]
fn background_cloud_ocr_gate_rejects_manual_while_manual_gate_allows_it() {
    assert!(!super::ocr_pipeline::background_cloud_ocr_allowed_for_cfg(
        true, "manual", false
    ));
    assert!(!super::ocr_pipeline::background_cloud_ocr_allowed_for_cfg(
        true, "local_only", false
    ));
    assert!(!super::ocr_pipeline::background_cloud_ocr_allowed_for_cfg(
        true, "", false
    ));
    assert!(!super::ocr_pipeline::background_cloud_ocr_allowed_for_cfg(
        false,
        "background_slow",
        false
    ));
    assert!(!super::ocr_pipeline::background_cloud_ocr_allowed_for_cfg(
        true,
        "smart_low_conf",
        true
    ));
    assert!(super::ocr_pipeline::background_cloud_ocr_allowed_for_cfg(
        true,
        "background_slow",
        false
    ));
    assert!(super::ocr_pipeline::background_cloud_ocr_allowed_for_cfg(
        true,
        "smart_low_conf",
        false
    ));
    // 手动单帧重识别通道仍允许 manual 模式
    assert!(super::ocr_pipeline::cloud_ocr_allowed_for_cfg(
        true, "manual", false
    ));

    // 并发同步点验证 1 & 2：已出队后台任务通过前置校验后等待 DB 锁期间，
    // 分别（1）切换为 manual 模式、（2）将首选引擎由 siliconflow 更换为 custom_vlm，
    // 两种情况下 DB 锁释放后的二次复核都必须拦截，远程调用次数严格为 0
    let run_race_case = |mutate_while_locked: fn(&parking_lot::Mutex<(String, String)>)| {
        let db = std::sync::Arc::new(Db::open_in_memory().unwrap());
        let frame_id = db
            .with(|c| {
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
                repo::insert_frame(
                    c,
                    &InsertFrameParams {
                        ts_ms: 1_700_000_000_000,
                        session_id: None,
                        app_id: app.id,
                        title_id: None,
                        rel_path: "screen_record/2026-12-12/bg_race.webp",
                        width: 1280,
                        height: 720,
                        bytes: 10_000,
                        dhash_hex: "03",
                        ocr_text: "low conf",
                        ocr_blocks_json: None,
                        redactions_json: Some("[]"),
                        kpm: 0,
                        fts_extra: "VS Code",
                    },
                )
            })
            .unwrap();

        // (upgrade_mode, primary_engine)
        let cfg_state = std::sync::Arc::new(parking_lot::Mutex::new((
            "background_slow".to_string(),
            "siliconflow".to_string(),
        )));
        let gate_checks = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let remote_calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (db_locked_tx, db_locked_rx) = std::sync::mpsc::channel::<()>();
        let (pre_gate_tx, pre_gate_rx) = std::sync::mpsc::channel::<()>();

        let db_holder = std::sync::Arc::clone(&db);
        let cfg_holder = std::sync::Arc::clone(&cfg_state);
        let holder = std::thread::spawn(move || {
            db_holder
                .with(|_| {
                    db_locked_tx.send(()).unwrap();
                    pre_gate_rx.recv().unwrap();
                    std::thread::sleep(std::time::Duration::from_millis(15));
                    mutate_while_locked(&cfg_holder);
                    Ok(())
                })
                .unwrap();
        });

        db_locked_rx.recv().unwrap();
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let cfg_gate = std::sync::Arc::clone(&cfg_state);
        let checks_gate = std::sync::Arc::clone(&gate_checks);
        let calls_dispatch = std::sync::Arc::clone(&remote_calls);
        let out = rt
            .block_on(super::ocr_pipeline::verify_and_dispatch_background_ocr(
                &db,
                frame_id,
                "siliconflow",
                move || {
                    let n = checks_gate.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let (mode, prim) = cfg_gate.lock().clone();
                    let allowed = super::ocr_pipeline::background_cloud_ocr_allowed_for_cfg(
                        true, &mode, false,
                    );
                    if n == 0 {
                        let _ = pre_gate_tx.send(());
                    }
                    (allowed, prim)
                },
                move |_live_primary| async move {
                    calls_dispatch.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    Ok("siliconflow".to_string())
                },
            ))
            .unwrap();
        holder.join().unwrap();
        assert!(out.is_none(), "post-DB gate must abort stale background upload");
        assert_eq!(gate_checks.load(std::sync::atomic::Ordering::SeqCst), 2);
        assert_eq!(remote_calls.load(std::sync::atomic::Ordering::SeqCst), 0);
    };

    run_race_case(|cfg| {
        cfg.lock().0 = "manual".into();
    });
    run_race_case(|cfg| {
        cfg.lock().1 = "custom_vlm".into();
    });
}

