use chrono::{Local, TimeZone};

use crate::paths::AppPaths;
use crate::settings::ScreenRecordSettings;
use crate::storage::screen_record::{
    self as repo, insert_frame, today_day_key, upsert_app, InsertFrameParams, UpsertAppParams,
};
use crate::storage::{now_ms, Db};

use super::*;

#[test]
fn storage_stats_and_maintenance_preview_respect_starred_and_compressed() {
    let db = Db::open_in_memory().unwrap();
    let now = now_ms();
    let day_40_ago = now - 40 * 86_400_000;
    let day_100_ago = now - 100 * 86_400_000;

    db.with(|c| {
        let app = upsert_app(
            c,
            &UpsertAppParams {
                exe_key: "code.exe",
                display_name: "VS Code",
                exe_path: None,
                icon_rel_path: None,
                dominant_color: Some("#2f6fe4"),
                default_stage: "flow",
            },
        )?;

        // 1. 今日原图（不压缩不过期）
        insert_frame(
            c,
            &InsertFrameParams {
                ts_ms: now - 30_000,
                session_id: None,
                app_id: app.id,
                title_id: None,
                rel_path: "screen_record/today/1.jpg",
                width: 1920,
                height: 1080,
                bytes: 400_000,
                dhash_hex: "aa",
                ocr_text: "hello",
                ocr_blocks_json: None,
                redactions_json: None,
                kpm: 10,
                fts_extra: "VS Code",
            },
        )?;
        // 2. 40 天前原图（应进入待压缩）
        insert_frame(
            c,
            &InsertFrameParams {
                ts_ms: day_40_ago,
                session_id: None,
                app_id: app.id,
                title_id: None,
                rel_path: "screen_record/old/2.jpg",
                width: 1920,
                height: 1080,
                bytes: 500_000,
                dhash_hex: "bb",
                ocr_text: "",
                ocr_blocks_json: None,
                redactions_json: None,
                kpm: 0,
                fts_extra: "VS Code",
            },
        )?;
        // 3. 100 天前普通原图（应进入待删除）
        insert_frame(
            c,
            &InsertFrameParams {
                ts_ms: day_100_ago,
                session_id: None,
                app_id: app.id,
                title_id: None,
                rel_path: "screen_record/ancient/3.jpg",
                width: 1920,
                height: 1080,
                bytes: 600_000,
                dhash_hex: "cc",
                ocr_text: "",
                ocr_blocks_json: None,
                redactions_json: None,
                kpm: 0,
                fts_extra: "VS Code",
            },
        )?;
        // 4. 100 天前已收藏原图（keep_starred=true 时必须保留）
        let starred_id = insert_frame(
            c,
            &InsertFrameParams {
                ts_ms: day_100_ago - 10_000,
                session_id: None,
                app_id: app.id,
                title_id: None,
                rel_path: "screen_record/ancient/4.jpg",
                width: 1920,
                height: 1080,
                bytes: 700_000,
                dhash_hex: "dd",
                ocr_text: "",
                ocr_blocks_json: None,
                redactions_json: None,
                kpm: 0,
                fts_extra: "VS Code",
            },
        )?;
        c.execute("UPDATE sr_frames SET starred = 1 WHERE id = ?1", [starred_id])?;

        let (summary, days, _app_days, apps, _hours) =
            query_db_storage_stats(c, &today_day_key())?;
        assert_eq!(summary.count, 4);
        assert_eq!(summary.starred_count, 1);
        assert_eq!(summary.bytes, 2_200_000);
        assert_eq!(days.len(), 3);
        assert_eq!(apps.len(), 1);
        assert_eq!(apps[0].spark30d.len(), 30);

        let pv = preview_maintenance_from_db(
            c,
            &MaintenancePolicyInput {
                compress_after_days: 30,
                compress_target_kb: 240,
                expire_after_days: 90,
                keep_starred: true,
                auto_maintenance: false,
            },
            now,
        )?;
        assert_eq!(pv.compress_count, 1);
        assert_eq!(pv.compress_bytes, 500_000);
        assert_eq!(pv.expire_count, 1);
        assert_eq!(pv.expire_bytes, 600_000);
        assert_eq!(pv.expire_starred_kept, 1);
        Ok(())
    })
    .unwrap();
}

#[test]
fn historical_frame_dirs_collects_custom_absolute_roots() {
    let db = Db::open_in_memory().unwrap();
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
        let custom_file = std::env::temp_dir()
            .join("clipflow-custom-frames")
            .join("2026-12-12")
            .join("a.webp");
        let custom_str = custom_file.to_string_lossy().replace('\\', "/");
        repo::insert_frame(
            c,
            &InsertFrameParams {
                ts_ms: 1_765_500_000_000,
                session_id: None,
                app_id: app.id,
                title_id: None,
                rel_path: &custom_str,
                width: 1280,
                height: 720,
                bytes: 1000,
                dhash_hex: "aa",
                ocr_text: "",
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
                app_id: app.id,
                title_id: None,
                rel_path: "screen_record/2026-12-12/b.webp",
                width: 1280,
                height: 720,
                bytes: 1000,
                dhash_hex: "bb",
                ocr_text: "",
                ocr_blocks_json: None,
                redactions_json: None,
                kpm: 0,
                fts_extra: "VS Code",
            },
        )?;

        let dirs = list_historical_frame_dirs(c)?;
        assert_eq!(dirs.len(), 1);
        assert_eq!(dirs[0], std::env::temp_dir().join("clipflow-custom-frames"));
        Ok(())
    })
    .unwrap();
}

#[test]
fn collect_referenced_icon_names_checks_sr_clipboard_and_input_stats() {
    let db = Db::open_in_memory().unwrap();
    db.with(|c| {
        repo::upsert_app(
            c,
            &UpsertAppParams {
                exe_key: "code.exe",
                display_name: "VS Code",
                exe_path: None,
                icon_rel_path: Some("app-icons/VSCode.png"),
                dominant_color: None,
                default_stage: "flow",
            },
        )?;
        c.execute(
            "INSERT INTO clipboard_items (type, hash, source_icon, created_at, last_used_at)
             VALUES ('text', 'h1', 'app-icons/Chrome.PNG', 1, 1)",
            [],
        )?;
        c.execute(
            "INSERT INTO input_hourly_stats (day, hour, app_id, app_name, app_icon, keystrokes)
             VALUES ('2026-12-12', 10, 'wt.exe', 'Terminal', 'app-icons/Terminal.png', 10)",
            [],
        )?;

        let set = collect_referenced_icon_names(c)?;
        assert!(set.contains("vscode.png"));
        assert!(set.contains("chrome.png"));
        assert!(set.contains("terminal.png"));
        Ok(())
    })
    .unwrap();
}

#[test]
fn crash_safe_expire_compress_migrate_and_pending_unlink_queue() {
    let tmp_root = std::env::temp_dir().join(format!(
        "clipflow-sr-storage-test-{}",
        uuid::Uuid::new_v4().simple()
    ));
    let paths = AppPaths::for_test(tmp_root.clone());
    let db = Db::open_in_memory().unwrap();
    let cfg = ScreenRecordSettings::default();

    // 生成一张真实的高熵大图（确保 JPEG 压缩后确实比原图小）
    let mut raw_img = image::RgbaImage::new(320, 240);
    for (x, y, p) in raw_img.enumerate_pixels_mut() {
        *p = image::Rgba([
            ((x * 3) % 256) as u8,
            ((y * 5) % 256) as u8,
            (((x + y) * 7) % 256) as u8,
            255,
        ]);
    }

    let day_dir = paths.root().join("screen_record").join("2026-12-12");
    std::fs::create_dir_all(&day_dir).unwrap();
    let compress_rel = "screen_record/2026-12-12/orig.png";
    let compress_abs = paths.abs(compress_rel);
    raw_img.save(&compress_abs).unwrap();
    let real_disk_sz = file_size(&compress_abs);
    assert!(real_disk_sz > 10_000);

    let expire_rel = "screen_record/2026-12-12/old.jpg";
    let expire_abs = paths.abs(expire_rel);
    std::fs::write(&expire_abs, vec![1u8; 4096]).unwrap();

    let starred_rel = "screen_record/2026-12-12/starred.jpg";
    let starred_abs = paths.abs(starred_rel);
    std::fs::write(&starred_abs, vec![2u8; 4096]).unwrap();

    let (compress_id, expire_id, starred_id) = db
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
            // 故意把 DB bytes 设成远大于磁盘真实体积的旧值，验证 I6 绝不虚报 bytes_freed
            let cid = insert_frame(
                c,
                &InsertFrameParams {
                    ts_ms: 1_765_500_000_000,
                    session_id: None,
                    app_id: app.id,
                    title_id: None,
                    rel_path: compress_rel,
                    width: 320,
                    height: 240,
                    bytes: (real_disk_sz as i64) + 5_000_000,
                    dhash_hex: "aa",
                    ocr_text: "compress me",
                    ocr_blocks_json: None,
                    redactions_json: None,
                    kpm: 0,
                    fts_extra: "VS Code",
                },
            )?;
            let eid = insert_frame(
                c,
                &InsertFrameParams {
                    ts_ms: 1_765_500_010_000,
                    session_id: None,
                    app_id: app.id,
                    title_id: None,
                    rel_path: expire_rel,
                    width: 320,
                    height: 240,
                    bytes: 4096,
                    dhash_hex: "bb",
                    ocr_text: "expire me",
                    ocr_blocks_json: None,
                    redactions_json: None,
                    kpm: 0,
                    fts_extra: "VS Code",
                },
            )?;
            let sid = insert_frame(
                c,
                &InsertFrameParams {
                    ts_ms: 1_765_500_020_000,
                    session_id: None,
                    app_id: app.id,
                    title_id: None,
                    rel_path: starred_rel,
                    width: 320,
                    height: 240,
                    bytes: 4096,
                    dhash_hex: "cc",
                    ocr_text: "starred keep",
                    ocr_blocks_json: None,
                    redactions_json: None,
                    kpm: 0,
                    fts_extra: "VS Code",
                },
            )?;
            c.execute("UPDATE sr_frames SET starred = 1 WHERE id = ?1", [sid])?;
            Ok((cid, eid, sid))
        })
        .unwrap();

    // 1. 验证 keep_starred 保护：starred_id 被跳过且文件与记录保留
    assert!(matches!(
        expire_frame_in_db(&db, &paths, &cfg, starred_id, true),
        FrameOpOutcome::Skipped
    ));
    assert!(starred_abs.exists());

    // 2. 验证过期删除：移除 DB 行 + FTS + 磁盘文件，返回真实释放体积
    match expire_frame_in_db(&db, &paths, &cfg, expire_id, true) {
        FrameOpOutcome::Done { bytes_freed } => assert_eq!(bytes_freed, 4096),
        _ => panic!("expected expire Done"),
    }
    assert!(!expire_abs.exists());

    // 3. 验证压缩：写新唯一文件名、更新 DB rel_path/bytes/compressed、删除旧文件、且 bytes_freed 按真实磁盘体积计算
    match compress_frame_in_db(&db, &paths, &cfg, compress_id, compress_rel, 40, true) {
        FrameOpOutcome::Done { bytes_freed } => {
            assert!(bytes_freed > 0 && bytes_freed < real_disk_sz);
        }
        _ => panic!("expected compress Done"),
    }
    assert!(!compress_abs.exists(), "old original should be unlinked after DB commit");
    let (new_rel, new_bytes, compressed): (String, i64, i64) = db
        .with(|c| {
            Ok(c.query_row(
                "SELECT rel_path, bytes, compressed FROM sr_frames WHERE id = ?1",
                [compress_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )?)
        })
        .unwrap();
    assert_ne!(new_rel, compress_rel);
    assert_eq!(compressed, 1);
    let new_abs = paths.abs(&new_rel);
    assert!(new_abs.exists());
    assert_eq!(file_size(&new_abs) as i64, new_bytes);

    // 4. 验证目录迁移目标碰撞保护（I5）：目标目录已存在同名文件时绝不覆盖既有文件
    let custom_dir = tmp_root.join("custom_dst");
    let dt = Local.timestamp_millis_opt(1_765_500_000_000).single().unwrap();
    let dk = dt.format("%Y-%m-%d").to_string();
    let existing_same_name = custom_dir
        .join(&dk)
        .join(new_abs.file_name().unwrap());
    std::fs::create_dir_all(existing_same_name.parent().unwrap()).unwrap();
    std::fs::write(&existing_same_name, b"pre-existing-precious-file").unwrap();

    let mut next_cfg = cfg.clone();
    next_cfg.capture_dir = custom_dir.to_string_lossy().to_string();
    assert!(matches!(
        migrate_frame_in_db(
            &db,
            &paths,
            &cfg,
            &next_cfg,
            compress_id,
            &new_rel,
            1_765_500_000_000,
        ),
        FrameOpOutcome::Done { .. }
    ));
    assert_eq!(
        std::fs::read(&existing_same_name).unwrap(),
        b"pre-existing-precious-file",
        "migration must never overwrite an existing file at destination"
    );
    assert!(!new_abs.exists(), "source file should be unlinked after migration");

    // 5. 验证 pending_unlinks 崩溃恢复冲刷（B6）
    let orphan = tmp_root.join("orphan.tmp");
    std::fs::write(&orphan, b"orphan").unwrap();
    db.with(|c| {
        let tx = c.unchecked_transaction()?;
        enqueue_pending_unlink_tx(&tx, &orphan)?;
        tx.commit()?;
        Ok(())
    })
    .unwrap();
    let (cleaned, failed) = flush_pending_unlinks(&db);
    assert_eq!(cleaned, 1);
    assert_eq!(failed, 0);
    assert!(!orphan.exists());

    let _ = std::fs::remove_dir_all(&tmp_root);
}

#[test]
fn pending_unlinks_survive_real_disk_db_reopen_and_reap_orphan_file() {
    let tmp_root = std::env::temp_dir().join(format!(
        "clipflow-sr-reopen-test-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&tmp_root).unwrap();
    let db_path = tmp_root.join("chenocr.db");
    let orphan = tmp_root.join("after_crash.webp");
    std::fs::write(&orphan, b"stale frame bytes").unwrap();

    // 进程 1：事务登记待删后立即落盘退出（模拟删库提交后进程崩溃，文件尚未 unlink）
    {
        let db1 = Db::open(&db_path).unwrap();
        db1.with(|c| {
            let tx = c.unchecked_transaction()?;
            enqueue_pending_unlink_tx(&tx, &orphan)?;
            tx.commit()?;
            Ok(())
        })
        .unwrap();
    }
    assert!(orphan.exists());

    // 进程 2：重新打开磁盘 SQLite 库并冲刷待删队列
    {
        let db2 = Db::open(&db_path).unwrap();
        let (cleaned, failed) = flush_pending_unlinks(&db2);
        assert_eq!(cleaned, 1);
        assert_eq!(failed, 0);
        assert!(!orphan.exists(), "reopened process must reap persisted pending unlink");
        let remaining: i64 = db2
            .with(|c| {
                Ok(c.query_row(
                    "SELECT COUNT(*) FROM kv WHERE key LIKE ?1",
                    [format!("{PENDING_UNLINK_PREFIX}%")],
                    |r| r.get(0),
                )?)
            })
            .unwrap();
        assert_eq!(remaining, 0);
    }

    // I3-1：模拟自定义保存目录暂时离线（capture_root 不存在），NotFound 不得误删待删队列；目录恢复后再回收
    let offline_root = tmp_root.join("offline_mount");
    let offline_file = offline_root.join("2026-12-12").join("stale.webp");
    {
        let db3 = Db::open(&db_path).unwrap();
        db3.with(|c| {
            let tx = c.unchecked_transaction()?;
            enqueue_pending_unlink_tx(&tx, &offline_file)?;
            tx.commit()?;
            Ok(())
        })
        .unwrap();
        // 离线态冲刷：保留在队列中
        let (cleaned, failed) = flush_pending_unlinks(&db3);
        assert_eq!(cleaned, 0);
        assert_eq!(failed, 1);

        // 目录恢复上线且文件重新可见 → 再次冲刷成功删除并清空队列
        std::fs::create_dir_all(offline_file.parent().unwrap()).unwrap();
        std::fs::write(&offline_file, b"recovered orphan").unwrap();
        let (cleaned2, failed2) = flush_pending_unlinks(&db3);
        assert_eq!(cleaned2, 1);
        assert_eq!(failed2, 0);
        assert!(!offline_file.exists());
    }

    let _ = std::fs::remove_dir_all(&tmp_root);
}

#[test]
fn legacy_recompress_converts_large_frames_and_respects_pending_and_starred() {
    let tmp_root = std::env::temp_dir().join(format!(
        "clipflow-sr-recompress-test-{}",
        uuid::Uuid::new_v4().simple()
    ));
    let paths = AppPaths::for_test(tmp_root.clone());
    let db = Db::open_in_memory().unwrap();
    let cfg = ScreenRecordSettings::default();

    // 构造 1600×900 高熵 PNG（> 300 KB）模拟历史无损大图
    let mut raw_img = image::RgbaImage::new(1600, 900);
    for (x, y, p) in raw_img.enumerate_pixels_mut() {
        *p = image::Rgba([
            ((x.wrapping_mul(3) ^ y) & 255) as u8,
            ((y.wrapping_mul(5) + x) & 255) as u8,
            ((x ^ y.wrapping_mul(7)) & 255) as u8,
            255,
        ]);
    }
    let day_dir = paths.root().join("screen_record").join("2026-12-16");
    std::fs::create_dir_all(&day_dir).unwrap();
    let big_rel = "screen_record/2026-12-16/big.png";
    let big_abs = paths.abs(big_rel);
    raw_img.save(&big_abs).unwrap();
    let orig_bytes = file_size(&big_abs) as i64;
    assert!(orig_bytes > LEGACY_RECOMPRESS_MIN_BYTES);

    let big_id = db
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
            let id_ok = insert_frame(
                c,
                &InsertFrameParams {
                    ts_ms: 1_765_800_000_000,
                    session_id: None,
                    app_id: app.id,
                    title_id: None,
                    rel_path: big_rel,
                    width: 1600,
                    height: 900,
                    bytes: orig_bytes,
                    dhash_hex: "aa",
                    ocr_text: "ready",
                    ocr_blocks_json: None,
                    redactions_json: None,
                    kpm: 0,
                    fts_extra: "VS Code",
                },
            )?;
            // 待补识帧必须跳过
            crate::storage::screen_record::insert_frame_with_ocr_status(
                c,
                &InsertFrameParams {
                    ts_ms: 1_765_800_010_000,
                    session_id: None,
                    app_id: app.id,
                    title_id: None,
                    rel_path: "screen_record/2026-12-16/pending.png",
                    width: 1600,
                    height: 900,
                    bytes: 500_000,
                    dhash_hex: "bb",
                    ocr_text: "",
                    ocr_blocks_json: None,
                    redactions_json: None,
                    kpm: 0,
                    fts_extra: "VS Code",
                },
                "pending",
                None,
                false,
                "pending",
            )?;
            // 已收藏帧在 keep_starred=true 时必须跳过
            let sid = insert_frame(
                c,
                &InsertFrameParams {
                    ts_ms: 1_765_800_020_000,
                    session_id: None,
                    app_id: app.id,
                    title_id: None,
                    rel_path: "screen_record/2026-12-16/starred.png",
                    width: 1600,
                    height: 900,
                    bytes: 500_000,
                    dhash_hex: "cc",
                    ocr_text: "starred",
                    ocr_blocks_json: None,
                    redactions_json: None,
                    kpm: 0,
                    fts_extra: "VS Code",
                },
            )?;
            c.execute("UPDATE sr_frames SET starred = 1 WHERE id = ?1", [sid])?;

            let pv = preview_legacy_recompress_from_db(c, true)?;
            assert_eq!(pv.eligible_count, 1);
            assert_eq!(pv.pending_ocr_skipped, 1);
            assert_eq!(pv.starred_skipped, 1);
            Ok(id_ok)
        })
        .unwrap();

    match recompress_legacy_frame_in_db(&db, &paths, &cfg, big_id, big_rel, true) {
        FrameOpOutcome::Done { bytes_freed } => {
            assert!(bytes_freed > 0, "expected bytes freed from PNG -> lossy WebP");
        }
        _ => panic!("expected Done"),
    }
    assert!(!big_abs.exists());
    assert!(crate::screen_record::thumbs::thumb_file_path(&paths, big_id, 2).is_file());
    let _ = std::fs::remove_dir_all(&tmp_root);
}
