//! 跨块敏感凭据脱敏 fail-closed 与延迟 OCR 导出阻断单测。

use crate::screen_record::storage_stats;

use super::*;


#[test]
fn stage6_sec2_split_block_credential_fails_closed_instead_of_checked_clean() {
    use crate::ocr::reflow::{reflow, OcrBlock};
    use crate::ocr::OcrResult;
    use crate::screen_record::capture_worker::{
        commit_encoded_frame_under_gate, finalize_captured_frame_after_local_ocr,
        write_frame_file_atomic_new,
    };
    use crate::storage::screen_record::{
        insert_frame_with_ocr, upsert_app, InsertFrameParams, UpsertAppParams,
    };
    use crate::storage::Db;
    use parking_lot::Mutex;

    // 严格经由生产 `ocr::reflow::reflow` 重排文本生成 `OcrResult`（不手工伪造 plain_text/raw_text）
    let build_via_reflow = |blocks: Vec<OcrBlock>| -> OcrResult {
        let r = reflow(&blocks);
        OcrResult {
            blocks,
            paragraphs: r.paragraphs,
            plain_text: r.plain_text,
            raw_text: r.raw_text,
            engine: "paddle".into(),
            elapsed_ms: 10,
        }
    };

    let db = Db::open_in_memory().unwrap();
    let app_id = db
        .with(|c| {
            Ok(upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: "code.exe",
                    display_name: "VS Code",
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: "flow",
                },
            )?
            .id)
        })
        .unwrap();
    let gate = Mutex::new(());
    let tmp_dir = std::env::temp_dir().join(format!(
        "dato-ocr-s6-sec2-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&tmp_dir).unwrap();

    // 共用生产后段控制流 `finalize_captured_frame_after_local_ocr` + 真实写盘 + 真实入库 + 入云回调，
    // 返回 `(redactions_json, state, committed, (disk_writes, db_inserts, cloud_enqueues))`（Stage 6 B1-2）
    let run_production_pipeline =
        |tag: &str, img: &mut image::RgbaImage, res: &OcrResult, ts_ms: i64| {
            let (redactions_json, state) = evaluate_local_redaction_and_mask(img, res, true);
            let mut disk_writes = 0usize;
            let mut db_inserts = 0usize;
            let mut cloud_enqueues = 0usize;
            let rel_path = format!("screen_record/frames/2026-12-14/{tag}.png");
            let abs_path = tmp_dir.join(format!("{tag}.png"));
            let committed = finalize_captured_frame_after_local_ocr(
                true,
                state,
                || {
                    commit_encoded_frame_under_gate(
                        &gate,
                        &db,
                        app_id,
                        || Some((rel_path.clone(), abs_path.clone())),
                        |p| {
                            disk_writes += 1;
                            write_frame_file_atomic_new(p, b"png-bytes")
                        },
                        |c, rel| {
                            db_inserts += 1;
                            insert_frame_with_ocr(
                                c,
                                &InsertFrameParams {
                                    ts_ms,
                                    session_id: None,
                                    app_id,
                                    title_id: None,
                                    rel_path: rel,
                                    width: i64::from(img.width()),
                                    height: i64::from(img.height()),
                                    bytes: 9,
                                    dhash_hex: tag,
                                    ocr_text: "",
                                    ocr_blocks_json: None,
                                    redactions_json: redactions_json.as_deref(),
                                    kpm: 0,
                                    fts_extra: "VS Code",
                                },
                                "paddle",
                                Some(0.95),
                                false,
                            )
                        },
                    )
                },
                |_fid| {
                    cloud_enqueues += 1;
                },
            );
            (
                redactions_json,
                state,
                committed,
                (disk_writes, db_inserts, cloud_enqueues),
                abs_path,
            )
        };

    // 1. 零面积退化敏感四点框 -> CheckFailed，(写盘, 入库, 入云) == (0, 0, 0)
    let mut img_zero = image::RgbaImage::from_pixel(200, 60, image::Rgba([255, 255, 255, 255]));
    let zero_res = build_via_reflow(vec![OcrBlock {
        text: "ghp_1234567890abcdef1234567890".into(),
        score: 0.95,
        quad: [[50.0, 20.0], [50.0, 20.0], [50.0, 20.0], [50.0, 20.0]],
    }]);
    let (j_zero, s_zero, c_zero, cnt_zero, p_zero) =
        run_production_pipeline("zero", &mut img_zero, &zero_res, 1_765_000_000_000);
    assert_eq!(s_zero, RedactionCheckState::CheckFailed);
    assert_eq!(j_zero, None);
    assert!(!c_zero);
    assert_eq!(cnt_zero, (0, 0, 0));
    assert!(!p_zero.exists());

    // 2. 完全右越界敏感四点框（x=220..280 超出 200px 宽）-> CheckFailed，边缘像素(199,20)未被伪涂黑，(0,0,0)（Stage 6 B1-1）
    let mut img_right =
        image::RgbaImage::from_pixel(200, 60, image::Rgba([255, 255, 255, 255]));
    let right_res = build_via_reflow(vec![OcrBlock {
        text: "ghp_1234567890abcdef1234567890".into(),
        score: 0.95,
        quad: [[220.0, 10.0], [280.0, 10.0], [280.0, 30.0], [220.0, 30.0]],
    }]);
    let (j_right, s_right, c_right, cnt_right, p_right) =
        run_production_pipeline("oob_right", &mut img_right, &right_res, 1_765_000_001_000);
    assert_eq!(s_right, RedactionCheckState::CheckFailed);
    assert_eq!(j_right, None);
    assert!(!c_right);
    assert_eq!(cnt_right, (0, 0, 0));
    assert!(!p_right.exists());
    assert_eq!(
        img_right.get_pixel(199, 20).0,
        [255, 255, 255, 255],
        "right-edge pixel must not be falsely masked for fully out-of-bounds box"
    );

    // 3. 完全下越界敏感四点框（y=70..90 超出 60px 高）-> CheckFailed，底边像素(20,59)未被伪涂黑，(0,0,0)（Stage 6 B1-1）
    let mut img_bottom =
        image::RgbaImage::from_pixel(200, 60, image::Rgba([255, 255, 255, 255]));
    let bottom_res = build_via_reflow(vec![OcrBlock {
        text: "ghp_1234567890abcdef1234567890".into(),
        score: 0.95,
        quad: [[10.0, 70.0], [180.0, 70.0], [180.0, 90.0], [10.0, 90.0]],
    }]);
    let (j_bot, s_bot, c_bot, cnt_bot, p_bot) =
        run_production_pipeline("oob_bottom", &mut img_bottom, &bottom_res, 1_765_000_002_000);
    assert_eq!(s_bot, RedactionCheckState::CheckFailed);
    assert_eq!(j_bot, None);
    assert!(!c_bot);
    assert_eq!(cnt_bot, (0, 0, 0));
    assert!(!p_bot.exists());
    assert_eq!(
        img_bottom.get_pixel(20, 59).0,
        [255, 255, 255, 255],
        "bottom-edge pixel must not be falsely masked for fully out-of-bounds box"
    );

    // 4. 跨块拆分敏感文本经生产 reflow 重排合并 -> CheckFailed，(0, 0, 0)
    let mut img_split =
        image::RgbaImage::from_pixel(220, 60, image::Rgba([255, 255, 255, 255]));
    let split_res = build_via_reflow(vec![
        OcrBlock {
            text: "OPENAI_API_KEY=sk-proj-".into(),
            score: 0.95,
            quad: [[10.0, 10.0], [90.0, 10.0], [90.0, 30.0], [10.0, 30.0]],
        },
        OcrBlock {
            text: "1234567890abcdef1234".into(),
            score: 0.95,
            quad: [[90.5, 10.0], [190.0, 10.0], [190.0, 30.0], [90.5, 30.0]],
        },
    ]);
    assert!(
        split_res.raw_text.contains("sk-proj-1234567890abcdef1234"),
        "production reflow must join adjacent same-line blocks, got: {:?}",
        split_res.raw_text
    );
    let (j_split, s_split, c_split, cnt_split, p_split) =
        run_production_pipeline("split", &mut img_split, &split_res, 1_765_000_003_000);
    assert_eq!(s_split, RedactionCheckState::CheckFailed);
    assert_eq!(j_split, None);
    assert!(!c_split);
    assert_eq!(cnt_split, (0, 0, 0));
    assert!(!p_split.exists());

    // 确认前 4 组失败场景后 DB 中真实帧数严格为 0
    let db_count_after_fails: i64 = db
        .with(|c| Ok(c.query_row("SELECT COUNT(*) FROM sr_frames", [], |r| r.get(0))?))
        .unwrap();
    assert_eq!(db_count_after_fails, 0);

    // 5. 部分越界敏感四点框（x=180..240 与 [0,200) 有有效交集 [180,200)）-> 正确涂黑有效交集且允许提交入队 (1,1,1)（Stage 6 B1-1）
    let mut img_partial =
        image::RgbaImage::from_pixel(200, 60, image::Rgba([255, 255, 255, 255]));
    let partial_res = build_via_reflow(vec![OcrBlock {
        text: "OPENAI_API_KEY=sk-proj-1234567890abcdef1234".into(),
        score: 0.95,
        quad: [[180.0, 10.0], [240.0, 10.0], [240.0, 30.0], [180.0, 30.0]],
    }]);
    let (j_part, s_part, c_part, cnt_part, p_part) =
        run_production_pipeline("partial_oob", &mut img_partial, &partial_res, 1_765_000_004_000);
    assert_eq!(s_part, RedactionCheckState::Redacted);
    assert!(j_part.is_some());
    assert!(c_part);
    assert_eq!(cnt_part, (1, 1, 1));
    assert!(p_part.exists());
    assert_eq!(img_partial.get_pixel(190, 20).0, [18, 18, 22, 255]);
    assert_eq!(img_partial.get_pixel(100, 20).0, [255, 255, 255, 255]);

    // 6. 合法完整框 -> 像素涂黑成功，且生产提交与入队观测链路实际返回 (1, 1, 1)（Stage 6 B1-2）
    let mut img_ok = image::RgbaImage::from_pixel(220, 60, image::Rgba([255, 255, 255, 255]));
    let full_res = build_via_reflow(vec![OcrBlock {
        text: "OPENAI_API_KEY=sk-proj-1234567890abcdef1234".into(),
        score: 0.95,
        quad: [[10.0, 10.0], [190.0, 10.0], [190.0, 30.0], [10.0, 30.0]],
    }]);
    let (j_ok, s_ok, c_ok, cnt_ok, p_ok) =
        run_production_pipeline("full_ok", &mut img_ok, &full_res, 1_765_000_005_000);
    assert_eq!(s_ok, RedactionCheckState::Redacted);
    assert!(j_ok.is_some());
    assert!(c_ok);
    assert_eq!(cnt_ok, (1, 1, 1));
    assert!(p_ok.exists());
    assert_eq!(img_ok.get_pixel(20, 20).0, [18, 18, 22, 255]);

    // 确认仅 2 组合法场景实际落库
    let db_count_final: i64 = db
        .with(|c| Ok(c.query_row("SELECT COUNT(*) FROM sr_frames", [], |r| r.get(0))?))
        .unwrap();
    assert_eq!(db_count_final, 2);

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[test]
fn option_y_deferred_ocr_blocks_all_exports_and_commits_atomically_preserving_user_metadata() {
    use crate::storage::screen_record::{
        assert_frame_export_ready, commit_local_ocr_redaction_tx, insert_frame_with_ocr_status,
        list_frames_in_range_capture_only, list_pending_ocr_frame_ids_cursor,
        mark_frame_local_ocr_failed, pending_ocr_counts, sample_ambient_frames,
        search_frames_fts_capture_only, upsert_app, InsertFrameParams, UpsertAppParams,
    };
    use crate::storage::Db;

    let tmp_dir = std::env::temp_dir().join(format!(
        "clipflow-option-y-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let db = Db::open(&tmp_dir.join("test.db")).unwrap();

    let (app_id, pending_id, done_id, failed_id) = db
        .with(|c| {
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
            let old_ts = 1_700_000_000_000i64;
            let p_id = insert_frame_with_ocr_status(
                c,
                &InsertFrameParams {
                    ts_ms: old_ts,
                    session_id: None,
                    app_id: app.id,
                    title_id: None,
                    rel_path: "2026-12-15/pending.webp",
                    width: 1920,
                    height: 1080,
                    bytes: 80_000,
                    dhash_hex: "00",
                    ocr_text: "",
                    ocr_blocks_json: None,
                    redactions_json: None,
                    kpm: 0,
                    fts_extra: "VS Code AlphaSecret",
                },
                "pending",
                None,
                false,
                "pending",
            )?;
            let d_id = insert_frame_with_ocr_status(
                c,
                &InsertFrameParams {
                    ts_ms: old_ts + 1_000,
                    session_id: None,
                    app_id: app.id,
                    title_id: None,
                    rel_path: "2026-12-15/done.webp",
                    width: 1920,
                    height: 1080,
                    bytes: 80_000,
                    dhash_hex: "11",
                    ocr_text: "AlphaSecret ready text",
                    ocr_blocks_json: None,
                    redactions_json: Some("[]"),
                    kpm: 0,
                    fts_extra: "VS Code",
                },
                "rapid",
                Some(0.88),
                false,
                "done",
            )?;
            let f_id = insert_frame_with_ocr_status(
                c,
                &InsertFrameParams {
                    ts_ms: old_ts + 2_000,
                    session_id: None,
                    app_id: app.id,
                    title_id: None,
                    rel_path: "2026-12-15/failed.webp",
                    width: 1920,
                    height: 1080,
                    bytes: 80_000,
                    dhash_hex: "22",
                    ocr_text: "",
                    ocr_blocks_json: None,
                    redactions_json: None,
                    kpm: 0,
                    fts_extra: "VS Code AlphaSecret",
                },
                "pending",
                None,
                false,
                "pending",
            )?;
            mark_frame_local_ocr_failed(c, f_id, 1, "simulated local ocr fail")?;
            // 模拟用户在待补识期间给 pending 帧加星标和备注
            c.execute(
                "UPDATE sr_frames SET starred = 1, note = 'keep-my-note' WHERE id = ?1",
                [p_id],
            )?;
            Ok((app.id, p_id, d_id, f_id))
        })
        .unwrap();
    assert!(app_id > 0);

    // 1. 待补识/失败计数与游标分页校验
    let (p_cnt, f_cnt) = db.with(|c| pending_ocr_counts(c, None)).unwrap();
    assert_eq!((p_cnt, f_cnt), (1, 1));
    let only_pending = db
        .with(|c| list_pending_ocr_frame_ids_cursor(c, None, false, None, 10))
        .unwrap();
    assert_eq!(only_pending.len(), 1);
    assert_eq!(only_pending[0].0, pending_id);
    let with_failed = db
        .with(|c| list_pending_ocr_frame_ids_cursor(c, None, true, None, 10))
        .unwrap();
    assert_eq!(with_failed.len(), 2);

    // 2. MCP / AI FTS / AI 范围帧 / Ambient 帧 / 文件导出门禁均严格屏蔽 pending 与 failed
    let fts_hits = db
        .with(|c| search_frames_fts_capture_only(c, "AlphaSecret", None, None, false, 10))
        .unwrap();
    assert_eq!(fts_hits.iter().map(|f| f.id).collect::<Vec<_>>(), vec![done_id]);

    let range_hits = db
        .with(|c| {
            list_frames_in_range_capture_only(
                c,
                1_699_999_000_000,
                1_700_001_000_000,
                None,
                20,
            )
        })
        .unwrap();
    assert_eq!(range_hits.iter().map(|f| f.id).collect::<Vec<_>>(), vec![done_id]);

    let ambient_hits = db.with(|c| sample_ambient_frames(c, &[], 10)).unwrap();
    assert_eq!(
        ambient_hits.iter().map(|f| f.id).collect::<Vec<_>>(),
        vec![done_id]
    );

    assert!(db.with(|c| assert_frame_export_ready(c, pending_id)).is_err());
    assert!(db.with(|c| assert_frame_export_ready(c, failed_id)).is_err());
    assert!(db.with(|c| assert_frame_export_ready(c, done_id)).is_ok());

    // 3. 维护压缩候选列表严格跳过 pending 与 failed（仅选中 done_id）
    let (_exp, to_compress) = storage_stats::select_maintenance_candidates_batched(
        &db,
        None,
        Some(1_800_000_000_000),
        false,
    )
    .unwrap();
    assert_eq!(
        to_compress.iter().map(|(id, _)| *id).collect::<Vec<_>>(),
        vec![done_id]
    );

    // 4. 过期 file_rev 乐观锁保护：提交被拒绝，状态不变
    let stale_res = db
        .with(|c| {
            commit_local_ocr_redaction_tx(
                c,
                pending_id,
                999,
                "2026-12-15/pending.webp",
                None,
                None,
                "should not write",
                "rapid",
                Some(0.9),
                false,
                Some("[]"),
                None,
            )
        })
        .unwrap();
    assert!(stale_res.is_none());

    // 5. 原子提交脱敏新文件：保留并发 starred/note、登记 old_abs 到 pending_unlink、更新 FTS 并放行导出
    let old_abs = tmp_dir.join("pending.webp");
    std::fs::write(&old_abs, b"old-unredacted").unwrap();
    let (committed_frame, pending_key) = db
        .with(|c| {
            commit_local_ocr_redaction_tx(
                c,
                pending_id,
                1,
                "2026-12-15/pending.webp",
                Some("2026-12-15/pending_redacted.webp"),
                Some(72_000),
                "PostBackfillKeyword hello",
                "rapid",
                Some(0.91),
                false,
                Some("[{\"x\":0,\"y\":0,\"w\":10,\"h\":10}]"),
                Some(&old_abs),
            )
        })
        .unwrap()
        .unwrap();
    assert_eq!(committed_frame.ocr_status, "done");
    assert!(committed_frame.starred, "must preserve concurrent starred=1");
    assert_eq!(committed_frame.note, "keep-my-note", "must preserve concurrent note");
    assert_eq!(committed_frame.rel_path, "2026-12-15/pending_redacted.webp");
    assert!(pending_key.is_some());

    // 现已允许导出且可被 MCP/AI 检索命中
    assert!(db.with(|c| assert_frame_export_ready(c, pending_id)).is_ok());
    let after_fts = db
        .with(|c| search_frames_fts_capture_only(c, "PostBackfillKeyword", None, None, false, 10))
        .unwrap();
    assert_eq!(after_fts.iter().map(|f| f.id).collect::<Vec<_>>(), vec![pending_id]);

    // 冲刷 pending_unlink 删除旧未脱敏原图
    let (cleaned, failed) = storage_stats::flush_pending_unlinks(&db);
    assert_eq!((cleaned, failed), (1, 0));
    assert!(!old_abs.exists());

    let _ = std::fs::remove_dir_all(&tmp_dir);
}
