//! 动态引擎核心单测（解析、分段规划、错误分类与失败预算）。

use rusqlite::params;

use crate::storage::screen_record::{self as repo, SrFrameItem};

use super::*;


#[test]
fn extracts_json_from_markdown_fence_and_prose() {
    let fenced = "```json\n{\"title\": \"修复窗口边框\", \"overall_summary\": \"调整了样式\"}\n```";
    let v = extract_json_object(fenced).expect("fenced json");
    assert_eq!(v["title"].as_str(), Some("修复窗口边框"));

    let prose = "好的，结果如下：\n{\"title\": \"测试\", \"steps\": [{\"label\": \"A\"}]}\n完毕";
    let v2 = extract_json_object(prose).expect("prose json");
    assert_eq!(v2["title"].as_str(), Some("测试"));

    // 含思考块、草稿前置花括号与未闭合思考截断
    let with_think = "<think>We need answer only JSON like {\"from_image\": 1}</think>\n{\"title\": \"开发屏幕时间\", \"overall_summary\": \"完成了逻辑修复\"}";
    let v3 = extract_json_object(with_think).expect("think stripped json");
    assert_eq!(v3["title"].as_str(), Some("开发屏幕时间"));

    let unmatched_close = "We need produce JSON only. Let's analyze {bad}.\n</think>\n{\"title\": \"整理设置页\", \"overall_summary\": \"完善了选项\"}";
    let v4 = extract_json_object(unmatched_close).expect("unmatched close json");
    assert_eq!(v4["title"].as_str(), Some("整理设置页"));

    let truncated_think = "<think>We need answer only JSON object. Need analyze screenshots...";
    assert!(extract_json_object(truncated_think).is_none());
}

#[test]
fn detects_leaked_reasoning_and_refuses_fake_completed() {
    assert!(is_malformed_summary_text("We need answer only JSON object. Need analyze sc"));
    assert!(is_malformed_summary_text("我们来分析这些截图和日志。"));
    assert!(is_malformed_summary_text("我们需要输出严格合法 JSON，无 markdown。"));
    assert!(!is_malformed_summary_text("屏幕时间项目截图归档与合并请求审查"));

    let seg = DynamicsSegmentRow {
        id: 1,
        day_key: "2026-12-12".into(),
        start_ms: 1_000_000,
        end_ms: 1_300_000,
        status: "pending".into(),
        error: None,
        frame_count: 5,
        samples_total: 5,
        samples: Vec::new(),
        apps: Vec::new(),
        titles: Vec::new(),
        ai_provider: None,
        ai_model: None,
        output_text: None,
        structured_json: None,
        categories: Vec::new(),
        merged: false,
        merge_attempted: false,
        merge_forced: false,
        merge_prev_id: None,
        merge_decision_reason: None,
        usage: SegmentUsageSummary::default(),
    };
    assert!(normalize_v2_result("We need answer only JSON object.", &seg, &[], "zh-CN").is_err());
    let ok = normalize_v2_result(
        r#"{"title":"调整截图设置","overall_summary":"修改了截屏间隔与格式。","categories":["coding"]}"#,
        &seg,
        &[],
        "zh-CN",
    )
    .expect("valid json");
    assert_eq!(ok.0["title"].as_str(), Some("调整截图设置"));
}

#[test]
fn extracts_live_stream_preview() {
    let partial = r#"{"title": "移植 ScreenMemo 动态页", "overall_summary": "正在编写 Rust 分段"#;
    let p = extract_stream_preview(partial);
    assert!(p.contains("移植 ScreenMemo 动态页"));
    assert!(p.contains("正在编写 Rust 分段"));
}

#[test]
fn migration_012_and_greedy_planner_work_idempotently() {
    let db = crate::storage::Db::open_in_memory().expect("open in-memory db");
    let day_key = "2026-12-11";
    let (day_start, _) = repo::local_day_bounds(day_key).expect("bounds");
    let t0 = day_start + 9 * 3_600_000;
    db.with(|c| {
        let app = repo::upsert_app(
            c,
            &repo::UpsertAppParams {
                exe_key: "code.exe",
                display_name: "VS Code",
                exe_path: None,
                icon_rel_path: None,
                dominant_color: Some("#007acc"),
                default_stage: "flow",
            },
        )?;
        let tid = repo::upsert_title(
            c,
            &repo::TitleDictParams {
                app_id: app.id,
                raw_title: "dynamics.rs - DATO-OCR",
                subwindow_name: "dynamics.rs - DATO-OCR",
                domain: None,
                file_path: None,
                git_repo: Some("DATO-OCR"),
            },
        )?;
        for i in 0..4_i64 {
            c.execute(
                "INSERT INTO sr_frames (ts_ms, app_id, title_id, rel_path, width, height, bytes, dhash_hex, ocr_text, kpm)
                 VALUES (?1, ?2, ?3, ?4, 1920, 1080, 102400, '00', 'fn plan_day_segments', 60)",
                params![t0 + i * 30_000, app.id, tid, format!("screen_record/2026-12-11/f{i}.jpg")],
            )?;
        }
        let now = t0 + 10 * 60_000;
        let first = plan_day_segments_in(c, day_key, now, 300_000, 20_000)?;
        let second = plan_day_segments_in(c, day_key, now, 300_000, 20_000)?;
        assert_eq!(first, 1);
        assert_eq!(second, 0);
        Ok(())
    })
    .expect("plan segments");
}

#[test]
fn stage4_screenshotless_30m_plans_6x5m_idempotently_and_no_tail_skip() {
    let db = crate::storage::Db::open_in_memory().expect("open in-memory db");
    let day_key = "2026-12-11";
    let (day_start, _) = repo::local_day_bounds(day_key).expect("bounds");
    let t0 = day_start + 9 * 3_600_000;
    let t_end = t0 + 30 * 60_000;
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
        // 单条 30 分钟无截图长会话
        repo::record_session_slice_with_merge(
            c,
            &repo::SessionSliceInput {
                start_ms: t0,
                end_ms: t_end,
                app_id: Some(app.id),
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

        let now = t_end + 10 * 60_000;
        let first = plan_day_segments_in(c, day_key, now, 300_000, 20_000)?;
        assert_eq!(first, 6, "30m screenshot-less session must slice into 6x5m segments (P1-09)");
        let second = plan_day_segments_in(c, day_key, now, 300_000, 20_000)?;
        assert_eq!(second, 0, "second planning pass must be strictly idempotent");

        // 预占中间 5 分钟（09:05..09:10）后，剩余 25 分钟仍完整拆出 5 段不漏尾部
        let t1 = day_start + 11 * 3_600_000;
        let t1_end = t1 + 30 * 60_000;
        repo::record_session_slice_with_merge(
            c,
            &repo::SessionSliceInput {
                start_ms: t1,
                end_ms: t1_end,
                app_id: Some(app.id),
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
             VALUES (?1, ?2, ?3, 'completed', 0, '[]', '[]', '[]', ?4, ?4)",
            params![day_key, t1 + 300_000, t1 + 600_000, now],
        )?;
        let tail_created = plan_day_segments_in(c, day_key, t1_end + 600_000, 300_000, 20_000)?;
        assert_eq!(tail_created, 5, "middle existing segment must not cause trailing 20m to be skipped");
        Ok(())
    })
    .expect("screenshotless slicing");
}

#[test]
fn stage4_model_resolution_missing_image_guard_rebuild_backoff_and_same_day() {
    // 1. P1-11：失效 moments_model 不回落 default_model，正确选到 vision_model
    let providers = vec![
        crate::settings::AiProvider {
            id: "p_vision".into(),
            name: "VisionProvider".into(),
            kind: "openai".into(),
            base_url: "https://api.example.com/v1".into(),
            models: vec!["qwen-vl".into()],
            enabled: true,
        },
        crate::settings::AiProvider {
            id: "p_text".into(),
            name: "TextProvider".into(),
            kind: "openai".into(),
            base_url: "https://api.example.com/v1".into(),
            models: vec!["text-only".into()],
            enabled: true,
        },
    ];
    let picked = pick_first_valid_model_spec(
        &providers,
        &["deleted_prov/old-model", "p_vision/qwen-vl", "p_text/text-only"],
    );
    assert_eq!(picked.as_deref(), Some("p_vision/qwen-vl"));

    // 2. P1-11：磁盘缺图时 sent_frames 与 encoded_images 1:1 同步过滤，证据帧不错位
    let mk_frame = |id: i64, ts_ms: i64| SrFrameItem {
        id,
        ts_ms,
        session_id: None,
        app_id: 1,
        exe_key: "code.exe".into(),
        app_name: "VS Code".into(),
        app_icon: None,
        app_color: None,
        subwindow_name: format!("win-{id}"),
        domain: None,
        rel_path: format!("f{id}.jpg"),
        width: 100,
        height: 100,
        bytes: 1000,
        ocr_text: String::new(),
        redactions_json: Some("[]".into()),
        kpm: 0,
        starred: false,
        note: String::new(),
        ocr_engine: "system".into(),
        ocr_confidence: Some(0.9),
        ocr_degraded: false,
        ocr_upgraded_at: None,
        ocr_status: "done".into(),
        ocr_error: None,
        file_rev: 1,
    };
    let frames = vec![
        mk_frame(101, 1000),
        mk_frame(102, 2000),
        mk_frame(103, 3000),
        mk_frame(104, 4000),
    ];
    let (aligned_frames, aligned_imgs) = filter_attached_frames_with_images(
        frames,
        vec![Some("b1"), None, Some("b3"), Some("b4")],
    );
    assert_eq!(aligned_imgs, vec!["b1", "b3", "b4"]);
    assert_eq!(
        aligned_frames.iter().map(|f| f.id).collect::<Vec<_>>(),
        vec![101, 103, 104]
    );
    let seg = DynamicsSegmentRow {
        id: 1,
        day_key: "2026-12-12".into(),
        start_ms: 1000,
        end_ms: 4000,
        status: "pending".into(),
        error: None,
        frame_count: 3,
        samples_total: 3,
        samples: Vec::new(),
        apps: Vec::new(),
        titles: Vec::new(),
        ai_provider: None,
        ai_model: None,
        output_text: None,
        structured_json: None,
        categories: Vec::new(),
        merged: false,
        merge_attempted: false,
        merge_forced: false,
        merge_prev_id: None,
        merge_decision_reason: None,
        usage: SegmentUsageSummary::default(),
    };
    let (v2, _, _) = normalize_v2_result(
        r#"{"title":"编码调试","overall_summary":"修复证据帧索引。","frames":[{"image":2,"note":"关键画面"}],"categories":["coding"]}"#,
        &seg,
        &aligned_frames,
        "zh-CN",
    )
    .unwrap();
    assert_eq!(
        v2["frames"][0]["frame"].as_str(),
        Some("103"),
        "image #2 after missing frame 102 must map to frame 103"
    );

    // 3. P1-10：RAII BatchRunningGuard 在作用域退出时自动释放 running
    {
        let _g = BatchRunningGuard::try_acquire().expect("acquire guard");
        assert!(BatchRunningGuard::try_acquire().is_none());
    }
    assert!(
        BatchRunningGuard::try_acquire().is_some(),
        "running flag must be cleared on Drop"
    );

    // 4. P1-10：重建失败保留旧版、退避与每日预算持久计数；P1-12：拒绝跨日合并
    assert!(!can_merge_same_day("2026-12-11", "2026-12-12"));
    assert!(can_merge_same_day("2026-12-12", "2026-12-12"));
    assert_eq!(compute_retry_backoff_ms(1), 2 * 60_000);
    assert_eq!(compute_retry_backoff_ms(2), 6 * 60_000);
    assert_eq!(compute_retry_backoff_ms(3), 18 * 60_000);

    let db = crate::storage::Db::open_in_memory().unwrap();
    let dk = "2026-12-12";
    let (ds, _) = repo::local_day_bounds(dk).unwrap();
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
        repo::record_session_slice_with_merge(
            c,
            &repo::SessionSliceInput {
                start_ms: ds + 3_600_000,
                end_ms: ds + 3_600_000 + 300_000,
                app_id: Some(app.id),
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
            "INSERT INTO sr_segments (day_key, start_ms, end_ms, status, frame_count, samples_json, apps_json, titles_json, output_text, created_at, updated_at)
             VALUES (?1, ?2, ?3, 'completed', 0, '[]', '[]', '[]', '旧版完整摘要', ?4, ?4)",
            params![dk, ds + 3_600_000, ds + 3_600_000 + 300_000, ds + 4_000_000],
        )?;
        let orig_id: i64 = c.last_insert_rowid();

        // 模拟暂存重建准备 -> 失败/取消 -> 放弃暂存，主表旧版全程未被修改（B3 / P1-10）
        let batch_id = "rebuild-test-1";
        let q = prepare_staged_rebuild(c, dk, batch_id, ds + 4_500_000, 300_000, 20_000)?;
        assert_eq!(q.len(), 1);
        // 重建进行期间，主表仍完整保留旧版 ID 与摘要
        let during: (i64, String, Option<String>) = c.query_row(
            "SELECT id, status, output_text FROM sr_segments WHERE day_key = ?1",
            [dk],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        assert_eq!(during.0, orig_id);
        assert_eq!(during.1, "completed");
        assert_eq!(during.2.as_deref(), Some("旧版完整摘要"));

        let (rc, next_at) = record_segment_failure_in_db(c, orig_id, "API timeout", None, None, ds + 4_600_000)?;
        assert_eq!(rc, 1);
        assert_eq!(next_at, ds + 4_600_000 + 120_000);

        // 取消/失败放弃暂存后，暂存表清空
        assert_eq!(abort_staged_rebuild(c, batch_id)?, 1);
        let staging_left: i64 = c.query_row("SELECT COUNT(*) FROM sr_segments_staging", [], |r| r.get(0))?;
        assert_eq!(staging_left, 0);

        // 每日失败预算持久递增
        assert_eq!(increment_auto_daily_failures(c, dk)?, 1);
        assert_eq!(get_auto_daily_failures(c, dk), 1);
        Ok(())
    })
    .unwrap();
}

#[test]
fn stage4_r2_b3_b4_b5_staged_rebuild_lock_privacy_skip_and_midnight_clamp() {
    let tmp_dir = std::env::temp_dir().join(format!(
        "dato-ocr-b3-b5-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let db_path = tmp_dir.join("dynamics_r2.db");
    let dk = "2026-12-12";
    let (ds, de) = repo::local_day_bounds(dk).unwrap();

    {
        let db = crate::storage::Db::open(&db_path).unwrap();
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
                    exe_key: "bank.exe",
                    display_name: "Bank",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "browse",
                },
            )?;
            c.execute(
                "UPDATE sr_apps SET privacy_mode = 'track_only' WHERE id = ?1",
                [app_priv.id],
            )?;

            // 插入两段相邻 5 分钟活跃会话用于重建测试
            repo::record_session_slice_with_merge(
                c,
                &repo::SessionSliceInput {
                    start_ms: ds + 9 * 3_600_000,
                    end_ms: ds + 9 * 3_600_000 + 600_000,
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
            // 已有完整旧版主表动态（带 merged_flag 与 samples_json）
            c.execute(
                "INSERT INTO sr_segments (day_key, start_ms, end_ms, status, frame_count, samples_json, apps_json, titles_json, output_text, merged_flag, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'completed', 2, '[11,22]', '[]', '[]', '旧版完整摘要', 1, ?4, ?4)",
                params![dk, ds + 9 * 3_600_000, ds + 9 * 3_600_000 + 600_000, ds + 10 * 3_600_000],
            )?;
            let orig_id = c.last_insert_rowid();

            // 1. B3：暂存重建期间，读取主表仍为完整旧版；若在提交事务内检测到取消则中止且旧版毫发无损
            let bid_cancel = "rebuild-cancel";
            let q = prepare_staged_rebuild(c, dk, bid_cancel, ds + 10 * 3_600_000, 300_000, 20_000)?;
            assert_eq!(q.len(), 2);
            for &sid in &q {
                c.execute(
                    "UPDATE sr_segments_staging SET status = 'completed', output_text = '新版摘要' WHERE id = ?1",
                    [sid],
                )?;
            }
            let committed_cancelled = commit_staged_rebuild(c, dk, bid_cancel, || true)?;
            assert!(!committed_cancelled, "cancel inside commit tx must abort swap");
            let intact: (i64, String, String, i64) = c.query_row(
                "SELECT id, output_text, samples_json, merged_flag FROM sr_segments WHERE day_key = ?1",
                [dk],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )?;
            assert_eq!(intact, (orig_id, "旧版完整摘要".into(), "[11,22]".into(), 1));

            // 2. B3：模拟重建中途崩溃残留暂存行 -> 重启后自动调度先运行，清理暂存且旧版仍完整、队列为空
            let bid_crash = "rebuild-crash";
            let q_crash = prepare_staged_rebuild(c, dk, bid_crash, ds + 10 * 3_600_000, 300_000, 20_000)?;
            assert_eq!(q_crash.len(), 2);
            assert_eq!(cleanup_orphaned_staging(c)?, 2);
            assert!(select_auto_batch_queue(c, dk, ds + 10 * 3_600_000)?.is_empty());
            let intact_after_crash: i64 = c.query_row(
                "SELECT id FROM sr_segments WHERE day_key = ?1",
                [dk],
                |r| r.get(0),
            )?;
            assert_eq!(intact_after_crash, orig_id);

            // 3. B3：完整成功提交暂存重建，验证原子切换与 merged_into_id/merge_prev_id 重映射
            let bid_ok = "rebuild-ok";
            let q_ok = prepare_staged_rebuild(c, dk, bid_ok, ds + 10 * 3_600_000, 300_000, 20_000)?;
            assert_eq!(q_ok.len(), 2);
            c.execute(
                "UPDATE sr_segments_staging
                 SET status = 'completed', output_text = '新版合并根段', merged_flag = 1, merge_prev_id = ?2
                 WHERE id = ?1",
                params![q_ok[0], q_ok[1]],
            )?;
            c.execute(
                "UPDATE sr_segments_staging
                 SET status = 'completed', output_text = '新版被合并段', merged_into_id = ?2
                 WHERE id = ?1",
                params![q_ok[1], q_ok[0]],
            )?;
            assert!(commit_staged_rebuild(c, dk, bid_ok, || false)?);
            let staging_cnt: i64 = c.query_row("SELECT COUNT(*) FROM sr_segments_staging", [], |r| r.get(0))?;
            assert_eq!(staging_cnt, 0);
            let roots: Vec<(i64, Option<String>, Option<i64>)> = {
                let mut stmt = c.prepare(
                    "SELECT id, output_text, merge_prev_id FROM sr_segments
                     WHERE day_key = ?1 AND (merged_into_id IS NULL OR merged_into_id <= 0)",
                )?;
                let rows = stmt
                    .query_map([dk], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                    .collect::<Result<Vec<_>, _>>()?;
                rows
            };
            assert_eq!(roots.len(), 1);
            assert_eq!(roots[0].1.as_deref(), Some("新版合并根段"));
            let child_into: Option<i64> = c.query_row(
                "SELECT merged_into_id FROM sr_segments WHERE id = ?1",
                [roots[0].2.expect("remapped merge_prev_id")],
                |r| r.get(0),
            )?;
            assert_eq!(child_into, Some(roots[0].0), "merged_into_id must remap to new main root id");

            // 4. B5：含隐私排除应用的混合时段标记 skipped 后，连续 6 轮自动调度均不再选中且消耗 0 失败预算；正常段仍可选中
            c.execute(
                "INSERT INTO sr_segments (day_key, start_ms, end_ms, status, frame_count, samples_json, apps_json, titles_json, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'pending', 0, '[]', '[]', '[]', ?4, ?4)",
                params![dk, ds + 11 * 3_600_000, ds + 11 * 3_600_000 + 300_000, ds + 12 * 3_600_000],
            )?;
            let mixed_seg_id = c.last_insert_rowid();
            c.execute(
                "INSERT INTO sr_segments (day_key, start_ms, end_ms, status, frame_count, samples_json, apps_json, titles_json, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'pending', 0, '[]', '[]', '[]', ?4, ?4)",
                params![dk, ds + 12 * 3_600_000, ds + 12 * 3_600_000 + 300_000, ds + 13 * 3_600_000],
            )?;
            let valid_seg_id = c.last_insert_rowid();
            assert!(mark_segment_skipped_in_db(c, mixed_seg_id, "privacy excluded", ds + 13 * 3_600_000)?);

            // 正常段仍被选中，隐私跳过段不被选中
            assert_eq!(select_auto_batch_queue(c, dk, ds + 13 * 3_600_000)?, vec![valid_seg_id]);
            // 正常段经历 MAX_AUTO_SEGMENT_RETRIES 次真实失败后停止自动重试；6 轮调度均不再选中任何段
            let mut t = ds + 13 * 3_600_000;
            for _ in 0..MAX_AUTO_SEGMENT_RETRIES {
                let (_, next_at) = record_segment_failure_in_db(c, valid_seg_id, "HTTP 500", None, None, t)?;
                t = next_at + 1000;
            }
            for _ in 0..6 {
                assert!(
                    select_auto_batch_queue(c, dk, t)?.is_empty(),
                    "skipped privacy segment and retry-exhausted segment must not loop"
                );
            }
            assert_eq!(get_auto_daily_failures(c, dk), 0, "privacy skip must consume 0 daily failure budget");

            // 模拟真实远程失败累计至每日预算上限
            for _ in 0..AUTO_DAILY_FAILURE_BUDGET {
                increment_auto_daily_failures(c, dk)?;
            }

            // 5. S2：23:58 的抓帧段严格钳制在当日 day_end，不跨零点溢出到次日
            let late_ts = de - 120_000;
            c.execute(
                "INSERT INTO sr_frames (ts_ms, app_id, rel_path, width, height, bytes, dhash_hex, ocr_text, redactions_json)
                 VALUES (?1, ?2, 'late.jpg', 100, 100, 1000, '00', 'late', '[]')",
                params![late_ts, app_cap.id],
            )?;
            let late_created = plan_day_segments_in(c, dk, de + 600_000, 300_000, 20_000)?;
            assert!(late_created >= 1);
            let late_end: i64 = c.query_row(
                "SELECT end_ms FROM sr_segments WHERE start_ms = ?1",
                [late_ts],
                |r| r.get(0),
            )?;
            assert_eq!(late_end, de, "frame-planned segment near midnight must clamp to day_end (S2)");
            Ok(())
        })
        .unwrap();
    }

    // 重开磁盘库确认每日自动失败预算持久保留（B5）
    {
        let reopened = crate::storage::Db::open(&db_path).unwrap();
        let fails = reopened.with(|c| Ok(get_auto_daily_failures(c, dk))).unwrap();
        assert_eq!(fails, AUTO_DAILY_FAILURE_BUDGET);
    }

    // 6. B4：全局统一动态写锁双向互斥（合并 <-> 批处理/重建/删除）
    {
        let g_merge = dynamics_mutation_lock().try_lock().expect("acquire merge lock");
        assert!(
            dynamics_mutation_lock().clone().try_lock_owned().is_err(),
            "batch/rebuild must be blocked while force-merge holds mutation lock"
        );
        drop(g_merge);

        let g_batch = dynamics_mutation_lock()
            .clone()
            .try_lock_owned()
            .expect("acquire batch lock");
        assert!(
            dynamics_mutation_lock().try_lock().is_err(),
            "force-merge/delete must be blocked while batch/rebuild holds mutation lock"
        );
        drop(g_batch);
    }

    let _ = std::fs::remove_dir_all(&tmp_dir);
}
