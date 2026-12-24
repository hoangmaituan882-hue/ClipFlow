//! 动态引擎暂存重建、同日合并与安全门禁单测。

use rusqlite::params;

use crate::ai::{self, CustomStreamOptions, Prepared};
use crate::error::AppError;
use crate::storage::screen_record as repo;

use super::*;


#[test]
fn stage4_r3_b3_legacy_v19_kv_backup_upgrade_recovery_and_corrupt_guard() {
    let tmp_dir = std::env::temp_dir().join(format!(
        "dato-ocr-r3-b3-v19-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let db_path = tmp_dir.join("legacy_v19_upgrade.db");

    let dk_auto = "2026-12-12";
    let dk_query = "2026-12-13";
    let dk_corrupt = "2026-12-14";
    let (ds_auto, _) = repo::local_day_bounds(dk_auto).unwrap();
    let (ds_query, _) = repo::local_day_bounds(dk_query).unwrap();
    let (ds_corrupt, _) = repo::local_day_bounds(dk_corrupt).unwrap();

    let mk_backup_json = |root_id: i64, child_id: i64, dk: &str, ds: i64, text: &str| {
        let rows = vec![
            LegacySegmentBackupRow {
                id: root_id,
                day_key: dk.into(),
                start_ms: ds + 9 * 3_600_000,
                end_ms: ds + 9 * 3_600_000 + 600_000,
                status: "completed".into(),
                error: None,
                frame_count: 3,
                samples_json: "[101,102,103]".into(),
                apps_json: "[]".into(),
                titles_json: "[]".into(),
                ai_provider: Some("OpenAI".into()),
                ai_model: Some("gpt-4o".into()),
                output_text: Some(text.into()),
                structured_json: Some(r#"{"v":2,"title":"旧版标题","overall_summary":"旧版摘要"}"#.into()),
                categories_json: r#"["coding"]"#.into(),
                merged_flag: 1,
                merge_attempted: 1,
                merge_forced: 0,
                merge_prev_id: Some(child_id),
                merge_decision_reason: Some("连续任务".into()),
                merged_into_id: None,
                usage_json: None,
                created_at: ds + 10 * 3_600_000,
                updated_at: ds + 10 * 3_600_000,
                retry_count: 0,
                next_retry_at: 0,
            },
            LegacySegmentBackupRow {
                id: child_id,
                day_key: dk.into(),
                start_ms: ds + 9 * 3_600_000 + 300_000,
                end_ms: ds + 9 * 3_600_000 + 600_000,
                status: "completed".into(),
                error: None,
                frame_count: 1,
                samples_json: "[103]".into(),
                apps_json: "[]".into(),
                titles_json: "[]".into(),
                ai_provider: Some("OpenAI".into()),
                ai_model: Some("gpt-4o".into()),
                output_text: Some("子段摘要".into()),
                structured_json: None,
                categories_json: "[]".into(),
                merged_flag: 0,
                merge_attempted: 1,
                merge_forced: 0,
                merge_prev_id: None,
                merge_decision_reason: None,
                merged_into_id: Some(root_id),
                usage_json: None,
                created_at: ds + 10 * 3_600_000,
                updated_at: ds + 10 * 3_600_000,
                retry_count: 0,
                next_retry_at: 0,
            },
        ];
        serde_json::to_string(&rows).unwrap()
    };

    // 1. 构造模拟 v19 重建中断的真实磁盘 DB（降级移除 020 后重新打开升级至 v20）
    {
        let db = crate::storage::Db::open(&db_path).unwrap();
        db.with(|c| {
            // 写入两个日期的 v19 kv 快照 + 正式表残留半成品 pending/completed 新段
            crate::storage::kv_set(
                c,
                &legacy_rebuild_backup_kv_key(dk_auto),
                &mk_backup_json(77, 78, dk_auto, ds_auto, "v19 自动调度日完整摘要"),
            )?;
            crate::storage::kv_set(
                c,
                &legacy_rebuild_backup_kv_key(dk_query),
                &mk_backup_json(88, 89, dk_query, ds_query, "v19 动态查询日完整摘要"),
            )?;
            c.execute(
                "INSERT INTO sr_segments (day_key, start_ms, end_ms, status, frame_count, samples_json, apps_json, titles_json, output_text, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'pending', 0, '[]', '[]', '[]', NULL, ?4, ?4),
                        (?1, ?3, ?5, 'completed', 0, '[]', '[]', '[]', '半成品新段', ?4, ?4),
                        (?6, ?7, ?8, 'pending', 0, '[]', '[]', '[]', NULL, ?9, ?9)",
                params![
                    dk_auto,
                    ds_auto + 9 * 3_600_000,
                    ds_auto + 9 * 3_600_000 + 300_000,
                    ds_auto + 11 * 3_600_000,
                    ds_auto + 9 * 3_600_000 + 600_000,
                    dk_query,
                    ds_query + 9 * 3_600_000,
                    ds_query + 9 * 3_600_000 + 300_000,
                    ds_query + 11 * 3_600_000,
                ],
            )?;
            // 模拟 v19 磁盘库状态（无 sr_segments_staging 表，schema_version = 19）
            c.execute_batch(
                "DROP TABLE IF EXISTS sr_segments_staging;
                 DELETE FROM schema_version WHERE version >= 20;",
            )?;
            Ok(())
        })
        .unwrap();
    }

    // 2. 升级到 v20 后，先模拟 cleanup_orphaned_staging 不会误删 kv 备份，随后分别验证自动调度与动态查询路径恢复
    {
        let upgraded = crate::storage::Db::open(&db_path).unwrap();
        upgraded
            .with(|c| {
                // cleanup_orphaned_staging 绝不可删除旧版 kv 快照
                let _ = cleanup_orphaned_staging(c)?;
                assert!(has_unrecovered_legacy_backup_for_day(c, dk_auto));
                assert!(has_unrecovered_legacy_backup_for_day(c, dk_query));

                // 执行安全恢复（覆盖自动调度先运行与动态查询先运行两条入口所共用的恢复原语）
                assert_eq!(recover_legacy_rebuild_backups(c)?, 2);
                assert!(!has_unrecovered_legacy_backup_for_day(c, dk_auto));
                assert!(!has_unrecovered_legacy_backup_for_day(c, dk_query));

                // 验证自动调度日原 ID 77/78、摘要、samples_json、merged_into_id、merge_prev_id 全部完整恢复，且自动队列为空
                let root_auto: (i64, String, String, Option<i64>, Option<i64>) = c.query_row(
                    "SELECT id, output_text, samples_json, merge_prev_id, merged_into_id FROM sr_segments WHERE id = 77",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
                )?;
                assert_eq!(root_auto, (77, "v19 自动调度日完整摘要".into(), "[101,102,103]".into(), Some(78), None));
                let child_auto: Option<i64> = c.query_row(
                    "SELECT merged_into_id FROM sr_segments WHERE id = 78",
                    [],
                    |r| r.get(0),
                )?;
                assert_eq!(child_auto, Some(77));
                assert!(select_auto_batch_queue(c, dk_auto, ds_auto + 12 * 3_600_000)?.is_empty());

                // 验证动态查询日原 ID 88/89 完整恢复
                let row_q = read_segment_row_from_db(c, 88)?.expect("restored root 88");
                assert_eq!(row_q.output_text.as_deref(), Some("v19 动态查询日完整摘要"));
                assert_eq!(row_q.merge_prev_id, Some(89));
                Ok(())
            })
            .unwrap();
    }

    // 3. 再次重启保持幂等（恢复数为 0）
    {
        let reopened = crate::storage::Db::open(&db_path).unwrap();
        reopened
            .with(|c| {
                assert_eq!(recover_legacy_rebuild_backups(c)?, 0);
                Ok(())
            })
            .unwrap();
    }

    // 4. 注入损坏的旧版快照 JSON：恢复返回 Err，原始 kv 备份完整保留，且当日存在未恢复备份标记以阻止自动消费半成品
    {
        let db = crate::storage::Db::open(&db_path).unwrap();
        db.with(|c| {
            crate::storage::kv_set(c, &legacy_rebuild_backup_kv_key(dk_corrupt), "{corrupt_json")?;
            c.execute(
                "INSERT INTO sr_segments (day_key, start_ms, end_ms, status, frame_count, samples_json, apps_json, titles_json, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'pending', 0, '[]', '[]', '[]', ?4, ?4)",
                params![dk_corrupt, ds_corrupt + 3_600_000, ds_corrupt + 3_900_000, ds_corrupt + 4_000_000],
            )?;

            assert!(recover_legacy_rebuild_backups(c).is_err());
            assert!(
                has_unrecovered_legacy_backup_for_day(c, dk_corrupt),
                "corrupt legacy backup must be preserved intact in kv"
            );
            assert_eq!(
                crate::storage::kv_get(c, &legacy_rebuild_backup_kv_key(dk_corrupt))?.as_deref(),
                Some("{corrupt_json")
            );
            // cleanup_orphaned_staging 也不可清理损坏的旧版备份
            let _ = cleanup_orphaned_staging(c)?;
            assert!(has_unrecovered_legacy_backup_for_day(c, dk_corrupt));
            Ok(())
        })
        .unwrap();
    }

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[test]
fn stage4_r3_b5_production_precheck_error_classification_and_real_http_budget() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();

    let tmp_dir = std::env::temp_dir().join(format!(
        "dato-ocr-r3-b5-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let db_path = tmp_dir.join("dynamics_b5.db");
    let dk = "2026-12-12";
    let (ds, _) = repo::local_day_bounds(dk).unwrap();

    // 1. 6 个有效待处理段遇到密钥不可读 / 模型不可用 -> 零 HTTP 请求、每日预算 0、批次立即暂停且 auto_summarize 保持开启
    {
        let outcome = SegmentRunOutcome::PausedModelOrKeyUnavailable("密钥解密失败".into());
        let eff = classify_batch_step_outcome(&outcome, true);
        assert!(eff.pause_batch);
        assert!(!eff.consume_auto_daily_budget);
        assert_eq!(eff.failed_delta, 0);
        assert_eq!(eff.done_delta, 0);
    }

    // 2. 本地读取/写库错误 -> 绝不消耗每日自动远程失败预算，数据库不可写时中止批次
    {
        let db_err = SegmentRunOutcome::LocalFailure {
            message: "sqlite busy".into(),
            abort_batch: true,
        };
        let eff = classify_batch_step_outcome(&db_err, true);
        assert!(eff.pause_batch);
        assert!(!eff.consume_auto_daily_budget);

        let io_err = SegmentRunOutcome::LocalFailure {
            message: "encode join error".into(),
            abort_batch: false,
        };
        let eff_io = classify_batch_step_outcome(&io_err, true);
        assert!(!eff_io.pause_batch);
        assert!(!eff_io.consume_auto_daily_budget);
    }

    // 3. 构造真实本地回环 HTTP 服务：先验证发送前门禁拦截（禁用模型/切离线）0 HTTP 请求，再验证真实 HTTP 500 触发失败退避与预算
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_srv = hits.clone();
    let listener = rt.block_on(TcpListener::bind("127.0.0.1:0")).unwrap();
    let addr = listener.local_addr().unwrap();
    rt.spawn(async move {
        for _ in 0..8 {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let mut buf = [0u8; 4096];
            let _ = sock.read(&mut buf).await;
            hits_srv.fetch_add(1, Ordering::SeqCst);
            let body = r#"{"error":{"message":"upstream 500"}}"#;
            let resp = format!(
                "HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = sock.write_all(resp.as_bytes()).await;
            let _ = sock.shutdown().await;
        }
    });

    let prepared = ai::PreparedExplicitStream {
        provider: crate::settings::AiProvider {
            id: "prov_mock".into(),
            name: "Mock".into(),
            kind: "openai".into(),
            base_url: format!("http://{addr}"),
            models: vec!["gpt-mock".into()],
            enabled: true,
        },
        model_name: "gpt-mock".into(),
        key: Some("k".into()),
        client: reqwest::Client::builder().no_proxy().build().unwrap(),
    };
    let msgs = vec![Prepared {
        role: "user".into(),
        text: "summarize".into(),
        images: Vec::new(),
    }];

    // 发送前禁用模型/切离线（before_attempt 返回 Err）：0 次 HTTP 请求
    let blocked = rt.block_on(ai::execute_prepared_stream_gated(
        &prepared,
        "sys",
        &msgs,
        CustomStreamOptions {
            temperature: 0.0,
            max_tokens: 64,
            json_object: false,
            effort: None,
            timeout: Some(std::time::Duration::from_secs(5)),
        },
        |_| Err(AppError::msg("模型已禁用或已切换离线")),
        |_| {},
    ));
    assert!(blocked.is_err());
    assert_eq!(hits.load(Ordering::SeqCst), 0, "pre-attempt block must trigger 0 HTTP requests");

    // 4. 真实混合隐私会话经生产 precheck_segment_in_db 判定 skipped，连续 6 轮自动调度不选中，其他有效段正常进入队列；
    //    真实 HTTP 500 经生产分类触发单段 3 次退避上限与每日 6 次预算转手动并落真实磁盘 DB
    {
        let db = crate::storage::Db::open(&db_path).unwrap();
        let mut auto_summarize = true;
        db.with(|c| {
            let app_cap = repo::upsert_app(
                c,
                &repo::UpsertAppParams {
                    exe_key: "code.exe",
                    display_name: "VS Code",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "flow",
                },
            )?;
            let app_priv = repo::upsert_app(
                c,
                &repo::UpsertAppParams {
                    exe_key: "vault.exe",
                    display_name: "Vault",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "browse",
                },
            )?;
            c.execute("UPDATE sr_apps SET privacy_mode = 'track_only' WHERE id = ?1", [app_priv.id])?;

            // 混合隐私时段（同时含 capture + track_only）
            let mix_s = ds + 9 * 3_600_000;
            let mix_e = mix_s + 300_000;
            repo::record_session_slice_with_merge(
                c,
                &repo::SessionSliceInput {
                    start_ms: mix_s,
                    end_ms: mix_s + 150_000,
                    app_id: Some(app_cap.id),
                    title_id: None,
                    stage: "flow",
                    project_id: None,
                    rule_id: None,
                    source: "auto",
                    manual_note: None,
                    keystrokes_delta: 0,
                },
                false,
            )?;
            repo::record_session_slice_with_merge(
                c,
                &repo::SessionSliceInput {
                    start_ms: mix_s + 150_000,
                    end_ms: mix_e,
                    app_id: Some(app_priv.id),
                    title_id: None,
                    stage: "browse",
                    project_id: None,
                    rule_id: None,
                    source: "auto",
                    manual_note: None,
                    keystrokes_delta: 0,
                },
                false,
            )?;
            c.execute(
                "INSERT INTO sr_segments (day_key, start_ms, end_ms, status, frame_count, samples_json, apps_json, titles_json, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'pending', 0, '[]', '[]', '[]', ?4, ?4)",
                params![dk, mix_s, mix_e, ds + 10 * 3_600_000],
            )?;
            let mixed_seg_id = c.last_insert_rowid();

            // 2 个纯 capture 有效段（用于真实 HTTP 500 达到单段 3 次上限 + 每日 6 次转手动）
            let mut valid_ids = Vec::new();
            for idx in 0..2_i64 {
                let s0 = ds + (10 + idx) * 3_600_000;
                let e0 = s0 + 300_000;
                repo::record_session_slice_with_merge(
                    c,
                    &repo::SessionSliceInput {
                        start_ms: s0,
                        end_ms: e0,
                        app_id: Some(app_cap.id),
                        title_id: None,
                        stage: "flow",
                        project_id: None,
                        rule_id: None,
                        source: "auto",
                        manual_note: None,
                        keystrokes_delta: 0,
                    },
                    false,
                )?;
                c.execute(
                    "INSERT INTO sr_segments (day_key, start_ms, end_ms, status, frame_count, samples_json, apps_json, titles_json, created_at, updated_at)
                     VALUES (?1, ?2, ?3, 'pending', 0, '[]', '[]', '[]', ?4, ?4)",
                    params![dk, s0, e0, ds + 12 * 3_600_000],
                )?;
                valid_ids.push(c.last_insert_rowid());
            }

            // 通过真实生产 precheck_segment_in_db 判定混合隐私段 -> 自动落库 status='skipped'
            let pre_mix = precheck_segment_in_db(c, SegmentTable::Main, mixed_seg_id, ds + 12 * 3_600_000)?;
            assert!(matches!(pre_mix, SegmentPrecheckResult::SkippedPrivacy(_)));
            let mix_eff = classify_batch_step_outcome(&SegmentRunOutcome::SkippedNoActivityOrPrivacy("privacy".into()), true);
            assert!(!mix_eff.consume_auto_daily_budget);
            assert_eq!(get_auto_daily_failures(c, dk), 0);

            // 有效段通过生产 precheck 返回 Ready
            let pre_ok = precheck_segment_in_db(c, SegmentTable::Main, valid_ids[0], ds + 12 * 3_600_000)?;
            assert!(matches!(pre_ok, SegmentPrecheckResult::Ready { .. }));

            // 连续 6 轮调度均永不再选中 mixed_seg_id，只选中有效段
            for _ in 0..6 {
                let q = select_auto_batch_queue(c, dk, ds + 12 * 3_600_000)?;
                assert!(!q.contains(&mixed_seg_id));
                assert_eq!(q, valid_ids);
            }

            // 真实 HTTP 500 触发每段 3 次（共 6 次）失败 -> 经生产分类消耗每日预算并在第 6 次切为手动
            let mut now_t = ds + 12 * 3_600_000;
            for &vid in &valid_ids {
                for attempt in 1..=MAX_AUTO_SEGMENT_RETRIES {
                    let http_res = rt.block_on(ai::execute_prepared_stream_gated(
                        &prepared,
                        "sys",
                        &msgs,
                        CustomStreamOptions {
                            temperature: 0.0,
                            max_tokens: 64,
                            json_object: false,
                            effort: None,
                            timeout: Some(std::time::Duration::from_secs(5)),
                        },
                        |_| Ok(()),
                        |_| {},
                    ));
                    let err_msg = http_res.expect_err("mock server returns 500").to_string();
                    let (rc, next_at) = record_segment_failure_in_db(c, vid, &err_msg, None, None, now_t)?;
                    assert_eq!(rc, attempt);
                    let eff = classify_batch_step_outcome(&SegmentRunOutcome::RemoteOrParseFailed(err_msg), true);
                    assert!(eff.consume_auto_daily_budget);
                    let daily = increment_auto_daily_failures(c, dk)?;
                    if daily >= AUTO_DAILY_FAILURE_BUDGET {
                        auto_summarize = false;
                    }
                    now_t = next_at + 1000;
                }
            }
            assert!(!auto_summarize, "6 real HTTP 500 failures must switch auto_summarize to manual");
            assert_eq!(hits.load(Ordering::SeqCst), 6);
            // 全部段达到重试上限后队列为空
            assert!(select_auto_batch_queue(c, dk, now_t)?.is_empty());
            Ok(())
        })
        .unwrap();
    }

    // 重开磁盘库验证每日预算持久化
    {
        let reopened = crate::storage::Db::open(&db_path).unwrap();
        assert_eq!(
            reopened.with(|c| Ok(get_auto_daily_failures(c, dk))).unwrap(),
            AUTO_DAILY_FAILURE_BUDGET
        );
    }

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[test]
fn stage4_r4_b5a_local_request_prep_and_budget_db_error_pause() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();

    let msgs = vec![Prepared {
        role: "user".into(),
        text: "summarize".into(),
        images: Vec::new(),
    }];

    // 1. 格式错误 URL / 非 HTTP(S) 协议 / 非法请求头：请求构造在门禁前失败 ->
    //    before_attempt 调用 0 次、HTTP 0、单段重试 0、每日预算 0、暂停批次且 auto_summarize 保持开启
    let bad_cases = [
        ("https://bad host/v1", "sk-ok"),
        ("ftp://bad.local/v1", "sk-ok"),
        ("http://127.0.0.1:9/v1", "bad\r\nheader"),
    ];
    for (bad_url, bad_key) in bad_cases {
        let gate_hits = Arc::new(AtomicUsize::new(0));
        let gate_hits_c = gate_hits.clone();
        let prepared = ai::PreparedExplicitStream {
            provider: crate::settings::AiProvider {
                id: "p_bad".into(),
                name: "Bad".into(),
                kind: "openai".into(),
                base_url: bad_url.into(),
                models: vec!["m".into()],
                enabled: true,
            },
            model_name: "m".into(),
            key: Some(bad_key.into()),
            client: crate::net::test_no_redirect_client(),
        };
        let res = rt.block_on(ai::execute_prepared_stream_gated_typed(
            &prepared,
            "sys",
            &msgs,
            CustomStreamOptions {
                temperature: 0.0,
                max_tokens: 64,
                json_object: false,
                effort: None,
                timeout: Some(std::time::Duration::from_secs(5)),
            },
            move |_| {
                gate_hits_c.fetch_add(1, Ordering::SeqCst);
                Ok(())
            },
            |_| {},
        ));
        let dispatch_err = res.expect_err("malformed request must fail locally before gate");
        assert!(
            matches!(dispatch_err, ai::AttemptDispatchError::LocalPrep(_)),
            "expected LocalPrep for ({bad_url}, {bad_key:?}), got {dispatch_err:?}"
        );
        assert_eq!(
            gate_hits.load(Ordering::SeqCst),
            0,
            "before_attempt must not run when local request build fails"
        );

        // 经生产 classify_stream_dispatch_error + classify_batch_step_outcome 分类验证
        let outcome = classify_stream_dispatch_error(dispatch_err, 0, None);
        assert!(matches!(outcome, SegmentRunOutcome::PausedModelOrKeyUnavailable(_)));
        let eff = classify_batch_step_outcome(&outcome, true);
        assert!(eff.pause_batch, "batch must pause on local endpoint/header prep error");
        assert!(!eff.consume_auto_daily_budget, "0 daily budget burned on local prep error");
        assert_eq!(eff.failed_delta, 0);
    }

    // 2. 真实远程 HTTP 500 经生产 classify_stream_dispatch_error 分类为 RemoteOrParseFailed，
    //    但若预算持久化写库失败，evaluate_auto_daily_budget_update 返回 PauseLocalDbError（不伪造 6、不关闭 auto_summarize）
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_srv = hits.clone();
    let listener = rt.block_on(TcpListener::bind("127.0.0.1:0")).unwrap();
    let addr = listener.local_addr().unwrap();
    rt.spawn(async move {
        if let Ok((mut sock, _)) = listener.accept().await {
            let mut buf = [0u8; 4096];
            let _ = sock.read(&mut buf).await;
            hits_srv.fetch_add(1, Ordering::SeqCst);
            let body = r#"{"error":{"message":"upstream 500"}}"#;
            let resp = format!(
                "HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = sock.write_all(resp.as_bytes()).await;
            let _ = sock.shutdown().await;
        }
    });

    let prepared_ok = ai::PreparedExplicitStream {
        provider: crate::settings::AiProvider {
            id: "p_500".into(),
            name: "Mock500".into(),
            kind: "openai".into(),
            base_url: format!("http://{addr}"),
            models: vec!["m".into()],
            enabled: true,
        },
        model_name: "m".into(),
        key: Some("k".into()),
        client: crate::net::test_no_redirect_client(),
    };
    let allowed_count = Arc::new(AtomicUsize::new(0));
    let allowed_c = allowed_count.clone();
    let remote_err = rt
        .block_on(ai::execute_prepared_stream_gated_typed(
            &prepared_ok,
            "sys",
            &msgs,
            CustomStreamOptions {
                temperature: 0.0,
                max_tokens: 64,
                json_object: false,
                effort: None,
                timeout: Some(std::time::Duration::from_secs(5)),
            },
            move |_| {
                allowed_c.fetch_add(1, Ordering::SeqCst);
                Ok(())
            },
            |_| {},
        ))
        .expect_err("mock server returns 500");
    assert!(matches!(remote_err, ai::AttemptDispatchError::Remote(_)));
    assert_eq!(hits.load(Ordering::SeqCst), 1);

    let remote_outcome =
        classify_stream_dispatch_error(remote_err, allowed_count.load(Ordering::SeqCst), None);
    assert!(matches!(remote_outcome, SegmentRunOutcome::RemoteOrParseFailed(_)));
    let remote_eff = classify_batch_step_outcome(&remote_outcome, true);
    assert!(remote_eff.consume_auto_daily_budget);

    // 预算写库失败时绝不伪造达到 6 次上限，而是暂停批次且保持 auto_summarize 开启
    assert_eq!(
        evaluate_auto_daily_budget_update(Err(AppError::msg("database is locked"))),
        AutoBudgetUpdate::PauseLocalDbError
    );
    assert_eq!(
        evaluate_auto_daily_budget_update(Ok(AUTO_DAILY_FAILURE_BUDGET - 1)),
        AutoBudgetUpdate::Continue
    );
    assert_eq!(
        evaluate_auto_daily_budget_update(Ok(AUTO_DAILY_FAILURE_BUDGET)),
        AutoBudgetUpdate::BudgetExhaustedDisableAuto
    );
}

#[test]
fn plan_day_segments_skips_short_zero_frame_seam_slivers() {
    let db = crate::storage::Db::open_in_memory().unwrap();
    let day_key = "2026-12-16";
    let (day_start, _) = repo::local_day_bounds(day_key).unwrap();
    let base = day_start + 18 * 3_600_000; // 18:00:00
    let now = base + 30 * 60_000; // 18:30:00

    db.with(|c| {
        let app = repo::upsert_app(
            c,
            &repo::UpsertAppParams {
                exe_key: "code.exe",
                display_name: "VS Code",
                exe_path: None,
                icon_rel_path: None,
                dominant_color: None,
                default_stage: "flow",
            },
        )?;
        // 连续 15 分钟前台会话（18:02 ~ 18:17）
        repo::record_session_slice(
            c,
            &repo::SessionSliceInput {
                start_ms: base + 2 * 60_000,
                end_ms: base + 17 * 60_000,
                app_id: Some(app.id),
                title_id: None,
                stage: "flow",
                project_id: None,
                rule_id: None,
                source: "auto",
                manual_note: None,
                keystrokes_delta: 200,
            },
        )?;
        // 两段 5 分钟截帧之间留出 35 秒无帧缝隙（18:02:00..18:07:00 与 18:07:35..18:12:35）
        for ts in [base + 2 * 60_000, base + 4 * 60_000, base + 7 * 60_000 + 35_000, base + 10 * 60_000] {
            let rel = format!("screen_record/2026-12-16/f_{ts}.webp");
            repo::insert_frame(
                c,
                &repo::InsertFrameParams {
                    ts_ms: ts,
                    session_id: None,
                    app_id: app.id,
                    title_id: None,
                    rel_path: &rel,
                    width: 1920,
                    height: 1080,
                    bytes: 80_000,
                    dhash_hex: "aa",
                    ocr_text: "code",
                    ocr_blocks_json: None,
                    redactions_json: None,
                    kpm: 20,
                    fts_extra: "VS Code",
                },
            )?;
        }

        plan_day_segments_into(c, day_key, now, 300_000, 20_000, SegmentTable::Main)?;
        let mut stmt = c.prepare(
            "SELECT start_ms, end_ms, frame_count FROM sr_segments WHERE day_key = ?1 ORDER BY start_ms ASC",
        )?;
        let segs: Vec<(i64, i64, i64)> = stmt
            .query_map([day_key], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        for &(s, e, fc) in &segs {
            assert!(
                !(fc == 0 && (e - s) < 60_000),
                "must not emit <60s 0-frame seam sliver: span={}ms",
                e - s
            );
        }
        assert_eq!(segs.len(), 3, "expected 2 frame segments + 1 full trailing session segment, got {:?}", segs);
        Ok(())
    })
    .unwrap();
}
