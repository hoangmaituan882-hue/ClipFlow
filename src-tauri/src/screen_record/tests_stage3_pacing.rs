//! 屏幕时间 Stage 3 键集分页、异步停机、节拍压测与唤醒序单测。

use crate::storage::screen_record::{self as repo, UpsertAppParams};
use crate::storage::Db;
#[test]
fn stage3_same_ms_keyset_pagination_single_app_detail_and_async_shutdown_gates() {
    let db = std::sync::Arc::new(Db::open_in_memory().unwrap());
    let day_key = "2026-12-13";
    let (day_start, _) = repo::local_day_bounds(day_key).unwrap();
    let same_ts = day_start - 40 * 86_400_000;

    let (app_a_id, app_b_id, target_frame_id) = db
        .with(|c| {
            let a = repo::upsert_app(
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
            let b = repo::upsert_app(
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
            // 1. Item 4：插入 650 条完全相同 ts_ms 的历史帧，校验 (ts_ms, id) SQL 键集分页跨批 0 漏行、0 重复
            let tx = c.unchecked_transaction()?;
            for i in 0..650_i64 {
                tx.execute(
                    "INSERT INTO sr_frames (ts_ms, app_id, rel_path, width, height, bytes, dhash_hex, ocr_text, compressed, starred)
                     VALUES (?1, ?2, ?3, 1280, 720, 2048, '00', 'orig-local', 0, 0)",
                    rusqlite::params![same_ts, a.id, format!("screen_record/same/f{i}.webp")],
                )?;
            }
            // 插入一条当日帧与会话供单应用详情核对
            tx.execute(
                "INSERT INTO sr_frames (ts_ms, app_id, rel_path, width, height, bytes, dhash_hex, ocr_text, compressed, starred)
                 VALUES (?1, ?2, 'screen_record/today/b0.webp', 1280, 720, 4096, '11', 'today-b', 0, 0)",
                rusqlite::params![day_start + 3_600_000, b.id],
            )?;
            tx.commit()?;
            let fid: i64 = c.query_row(
                "SELECT id FROM sr_frames WHERE app_id = ?1 ORDER BY id ASC LIMIT 1",
                [a.id],
                |r| r.get(0),
            )?;
            Ok((a.id, b.id, fid))
        })
        .unwrap();

    let (expired_ids, compress_rows) = super::storage_stats::select_maintenance_candidates_batched(
        &db,
        Some(same_ts + 1),
        None,
        true,
    )
    .unwrap();
    let unique_ids: std::collections::HashSet<i64> = expired_ids.iter().copied().collect();
    assert_eq!(expired_ids.len(), 650, "same-ms keyset pagination must not skip any row");
    assert_eq!(unique_ids.len(), 650, "same-ms keyset pagination must not duplicate any row");
    assert!(compress_rows.is_empty());

    // 2. Item 8：自动维护支持在批次边界即时响应取消信号
    let cancel_flag = std::sync::atomic::AtomicBool::new(true);
    let (c_exp, c_cmp, interrupted) =
        super::storage_stats::select_maintenance_candidates_batched_cancellable(
            &db,
            Some(same_ts + 1),
            None,
            true,
            Some(&cancel_flag),
        )
        .unwrap();
    assert!(interrupted);
    assert!(c_exp.is_empty() && c_cmp.is_empty());

    // 3. Item 3：单应用详情窄查询结果与全量汇总严格一致
    db.with(|c| {
        let full = repo::query_apps_summary(c, day_key)?;
        let b_card = full.iter().find(|x| x.app.id == app_b_id).unwrap();
        let detail = repo::query_app_detail(c, app_b_id, day_key, 7)?;
        assert_eq!(detail.app.id, app_b_id);
        assert_eq!(detail.today_ms, b_card.today_ms);
        assert_eq!(detail.today_frames, b_card.today_frames);
        assert_eq!(detail.week_frames, b_card.week_frames);
        assert_eq!(detail.month_frames, b_card.month_frames);
        assert_eq!(detail.frames.len(), 1);
        let _ = app_a_id;
        Ok(())
    })
    .unwrap();

    // 4. Item 8：后台云端 OCR 等 DB 锁期间收到停机信号，取得锁后必须放弃写库（0 写库）
    let stop_flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let (held_tx, held_rx) = std::sync::mpsc::channel();
    let db_hold = std::sync::Arc::clone(&db);
    let stop_hold = std::sync::Arc::clone(&stop_flag);
    let holder = std::thread::spawn(move || {
        db_hold
            .with(|_| {
                held_tx.send(()).unwrap();
                std::thread::sleep(std::time::Duration::from_millis(25));
                stop_hold.store(true, std::sync::atomic::Ordering::SeqCst);
                Ok(())
            })
            .unwrap();
    });
    held_rx.recv().unwrap();
    let wrote = super::ocr_pipeline::commit_background_ocr_result_if_running(
        &db,
        &stop_flag,
        target_frame_id,
        "cloud-should-not-write",
        "siliconflow",
        Some(0.95),
        day_start + 5_000,
    )
    .unwrap();
    holder.join().unwrap();
    assert!(!wrote, "stop signaled while waiting on DB mutex must abort OCR write");
    let persisted_ocr: String = db
        .with(|c| {
            let s: String = c.query_row(
                "SELECT ocr_text FROM sr_frames WHERE id = ?1",
                [target_frame_id],
                |r| r.get(0),
            )?;
            Ok(s)
        })
        .unwrap();
    assert_eq!(persisted_ocr, "orig-local");

    // 5. R6：OCR WorkerLifecycleController 状态机 —— 真实多线程 Tokio 阻塞任务（无法被 abort 立即终止）
    //    超时后必须维持 Stopping、保留句柄、拒绝二次启动；解除阻塞确认完成后才迁回 Stopped 并允许重启，且旧代次令牌永久失效
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();
    let ctrl = super::ocr_pipeline::WorkerLifecycleController::<tokio::task::JoinHandle<()>>::default();
    let (entered_tx, entered_rx) = std::sync::mpsc::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel();
    let (gen1, cancel1) = ctrl
        .try_start(
            |h| h.is_finished(),
            |_gen, _c| {
                rt.spawn(async move {
                    let _ = entered_tx.send(());
                    // 刻意使用同步 recv 模拟正在阻塞同步段的不可立即取消区间
                    let _ = release_rx.recv();
                })
            },
        )
        .expect("first start must succeed");
    assert_eq!(gen1, 1);
    assert_eq!(ctrl.phase(), super::ocr_pipeline::WorkerLifecycle::Running);
    entered_rx.recv().unwrap();

    // 等待/取消超时：任务仍在阻塞中，不得错误复位为 Stopped
    let finished_early = ctrl.wait_or_abort(
        |h| h.is_finished(),
        |h| h.abort(),
        std::time::Duration::from_millis(20),
        std::time::Duration::from_millis(30),
    );
    assert!(!finished_early, "blocked task must not report finished before unblock");
    assert_eq!(
        ctrl.phase(),
        super::ocr_pipeline::WorkerLifecycle::Stopping,
        "timeout must keep Stopping phase"
    );
    assert!(ctrl.has_tracked_handle(), "timeout must keep tracking old handle");
    assert!(cancel1.load(std::sync::atomic::Ordering::SeqCst));
    // 处于 Stopping 且旧任务未结束时，严禁启动新 worker
    assert!(
        ctrl.try_start(|h| h.is_finished(), |_, _| rt.spawn(async {})).is_none(),
        "second start must be rejected while old task is still Stopping"
    );

    // 解除阻塞并等待真正结束，随后回收成功并允许第 2 代启动
    let _ = release_tx.send(());
    let reap_deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    while ctrl.try_reap(|h| h.is_finished()) != super::ocr_pipeline::WorkerLifecycle::Stopped {
        assert!(std::time::Instant::now() < reap_deadline, "task must finish after unblock");
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    assert!(!ctrl.has_tracked_handle());
    let (gen2, cancel2) = ctrl
        .try_start(|h| h.is_finished(), |_, _| rt.spawn(async {}))
        .expect("start must succeed once old task is confirmed finished");
    assert_eq!(gen2, 2);
    assert!(!cancel2.load(std::sync::atomic::Ordering::SeqCst));
    // 旧代次令牌即使在新一代启动后也永久为 true，绝不会恢复派发或写库
    assert!(cancel1.load(std::sync::atomic::Ordering::SeqCst));
    assert!(
        !super::ocr_pipeline::commit_background_ocr_result_if_running(
            &db,
            &cancel1,
            target_frame_id,
            "stale-gen1-should-not-write",
            "siliconflow",
            Some(0.99),
            day_start + 6_000,
        )
        .unwrap()
    );

    // 6. R7：分页可中断 flush_pending_unlinks_cancellable 与可中断 acquire_maint_lock_cancellable
    let tmp_r7 = std::env::temp_dir().join(format!(
        "dato-ocr-r7-maint-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&tmp_r7).unwrap();
    let db_r7 = std::sync::Arc::new(Db::open_in_memory().unwrap());
    db_r7
        .with(|c| {
            let tx = c.unchecked_transaction()?;
            for i in 0..120_u32 {
                let p = tmp_r7.join(format!("orphan-{i:03}.webp"));
                std::fs::write(&p, b"x").unwrap();
                super::storage_stats::enqueue_pending_unlink_tx(&tx, &p)?;
            }
            tx.commit()?;
            Ok(())
        })
        .unwrap();
    // 预先置停：必须立刻返回 interrupted=true 且保留全部 120 条待删项
    let stop_flush = std::sync::atomic::AtomicBool::new(true);
    let (c_done, c_fail, was_int) =
        super::storage_stats::flush_pending_unlinks_cancellable(&db_r7, Some(&stop_flush));
    assert!(was_int && c_done == 0 && c_fail == 0);
    let remain_unlinks: i64 = db_r7
        .with(|c| {
            let n: i64 = c.query_row(
                "SELECT COUNT(*) FROM kv WHERE key LIKE 'sr:pending_unlink:%'",
                [],
                |r| r.get(0),
            )?;
            Ok(n)
        })
        .unwrap();
    assert_eq!(remain_unlinks, 120);
    // 放开后完整分页清理全部 120 条（跨越 100 条单批上限）
    stop_flush.store(false, std::sync::atomic::Ordering::SeqCst);
    let (all_done, all_fail, all_int) =
        super::storage_stats::flush_pending_unlinks_cancellable(&db_r7, Some(&stop_flush));
    assert!(!all_int && all_done == 120 && all_fail == 0);
    let _ = std::fs::remove_dir_all(&tmp_r7);

    // 另一线程长持维护锁时，自动维护线程收到停止后在有限时间内返回 None，绝不无限等待
    let test_maint_lock = std::sync::Arc::new(parking_lot::Mutex::new(()));
    let maint_cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let _held_guard = test_maint_lock.lock();
    let lock_w = std::sync::Arc::clone(&test_maint_lock);
    let cancel_w = std::sync::Arc::clone(&maint_cancel);
    let waiter = std::thread::spawn(move || {
        let t0 = std::time::Instant::now();
        let got = super::storage_stats::acquire_maint_lock_cancellable(&lock_w, &cancel_w);
        (got.is_some(), t0.elapsed())
    });
    std::thread::sleep(std::time::Duration::from_millis(30));
    maint_cancel.store(true, std::sync::atomic::Ordering::SeqCst);
    let (acquired, wait_dur) = waiter.join().unwrap();
    assert!(!acquired, "cancelled maint lock acquisition must return None");
    assert!(
        wait_dur < std::time::Duration::from_millis(500),
        "cancelled maint lock must return promptly, took {wait_dur:?}"
    );
    drop(_held_guard);

    // 7. Evidence #3：从旧版 016 数据库升级到 017，验证 idx_sr_frames_ts_maint_cover 重建列序与查询计划无 TEMP B-TREE
    let tmp_mig = std::env::temp_dir().join(format!(
        "dato-ocr-mig17-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&tmp_mig).unwrap();
    let mig_db_path = tmp_mig.join("legacy16.db");
    {
        let initial_db = Db::open(&mig_db_path).unwrap();
        // 回退模拟旧版 016 索引与表结构（回滚 017/018/019/020 变更）并设 schema_version=16，验证从 v16 升级到最新全链路
        initial_db
            .with(|c| {
                c.execute_batch(
                    "DROP INDEX IF EXISTS idx_sr_frames_ts_maint_cover;
                     CREATE INDEX idx_sr_frames_ts_maint_cover
                       ON sr_frames(ts_ms, bytes, compressed, starred);
                     ALTER TABLE sr_sessions DROP COLUMN manual_override;
                     ALTER TABLE sr_segments DROP COLUMN retry_count;
                     ALTER TABLE sr_segments DROP COLUMN next_retry_at;
                     DROP TABLE IF EXISTS sr_segments_staging;
                     DELETE FROM schema_version WHERE version >= 17;",
                )?;
                Ok(())
            })
            .unwrap();
    }
    {
        let upgraded = Db::open(&mig_db_path).unwrap();
        upgraded
            .with(|c| {
                let ver: i64 = c.query_row(
                    "SELECT MAX(version) FROM schema_version",
                    [],
                    |r| r.get(0),
                )?;
                assert!(ver >= 17, "migration 017 must apply to legacy v16 database");
                let cols: Vec<String> = {
                    let mut stmt = c.prepare("PRAGMA index_xinfo('idx_sr_frames_ts_maint_cover')")?;
                    let rows = stmt.query_map([], |r| {
                        Ok((r.get::<_, i64>(5)?, r.get::<_, Option<String>>(2)?))
                    })?;
                    let mut out = Vec::new();
                    for r in rows {
                        let (is_key, name) = r?;
                        if is_key != 0 {
                            out.push(name.unwrap_or_else(|| "rowid".into()));
                        }
                    }
                    out
                };
                assert_eq!(
                    cols,
                    vec!["ts_ms", "id", "bytes", "compressed", "starred"],
                    "rebuilt index key columns must place id right after ts_ms"
                );
                let plan_sql = format!(
                    "EXPLAIN QUERY PLAN {}",
                    super::storage_stats::MAINT_SCAN_BATCH_SQL
                        .replace("?1", "2000")
                        .replace("?2", "0")
                        .replace("?3", "0")
                        .replace("?4", "500")
                );
                let mut stmt = c.prepare(&plan_sql)?;
                let details: Vec<String> = stmt
                    .query_map([], |r| r.get::<_, String>(3))?
                    .flatten()
                    .collect();
                assert!(
                    details.iter().any(|d| d.contains("COVERING INDEX idx_sr_frames_ts_maint_cover")),
                    "upgraded v17 plan must use covering index, got: {details:?}"
                );
                assert!(
                    !details.iter().any(|d| d.contains("USE TEMP B-TREE")),
                    "upgraded v17 keyset query must not require TEMP B-TREE, got: {details:?}"
                );
                Ok(())
            })
            .unwrap();
    }
    let _ = std::fs::remove_dir_all(&tmp_mig);
}

/// 阶段 3 实测专项压测（真磁盘 SQLite + 真实 20s OCR 阻塞 + 真实 60s 并发维护扫描 + 60 拍实测 1s 计时节拍）。
/// 手动执行：`cargo test --manifest-path src-tauri/Cargo.toml --lib stage3_real_20s_ocr_60s_maintenance_pacing_benchmark -- --ignored --nocapture`
#[test]
#[ignore]
fn stage3_real_20s_ocr_60s_maintenance_pacing_benchmark() {
    let tmp_dir = std::env::temp_dir().join(format!(
        "dato-ocr-stage3-bench-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let db_path = tmp_dir.join("bench.db");
    let db = std::sync::Arc::new(Db::open(&db_path).unwrap());

    let day_key = "2026-12-13";
    let (day_start, _) = repo::local_day_bounds(day_key).unwrap();
    let old_ts = day_start - 40 * 86_400_000;

    let app_id = db
        .with(|c| {
            let a = repo::upsert_app(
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
            // 写入 3000 帧（含 700 条同毫秒 + 2300 条分布时间戳），构造真实磁盘 WAL 压力
            let tx = c.unchecked_transaction()?;
            for i in 0..3000_i64 {
                let ts = if i < 700 { old_ts } else { old_ts + i * 1_000 };
                tx.execute(
                    "INSERT INTO sr_frames (ts_ms, app_id, rel_path, width, height, bytes, dhash_hex, ocr_text, compressed, starred)
                     VALUES (?1, ?2, ?3, 1280, 720, 16384, 'aa', 'bench ocr payload text', 0, 0)",
                    rusqlite::params![ts, a.id, format!("screen_record/bench/f{i}.webp")],
                )?;
            }
            tx.commit()?;
            Ok(a.id)
        })
        .unwrap();

    // 1. 真实阻塞 20 秒的 OCR 模拟工作线程（验证 BoundedLatestSlot 绝不阻塞主计时线程）
    let visual_slot = std::sync::Arc::new(super::capture_worker::BoundedLatestSlot::<u32>::default());
    let (ocr_started_tx, ocr_started_rx) = std::sync::mpsc::channel();
    let vs_w = std::sync::Arc::clone(&visual_slot);
    let ocr_worker = std::thread::spawn(move || {
        let mut blocked_once = false;
        while let Some(_id) = vs_w.take_blocking() {
            if !blocked_once {
                blocked_once = true;
                let _ = ocr_started_tx.send(());
                std::thread::sleep(std::time::Duration::from_secs(20));
            }
        }
    });
    assert!(visual_slot.submit(1));
    ocr_started_rx.recv().unwrap();

    // 2. 持续 60 秒并发执行真实分批覆盖索引维护扫描 + pending_unlink 刷新
    let db_m = std::sync::Arc::clone(&db);
    let maint_stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let ms_w = std::sync::Arc::clone(&maint_stop);
    let maint_runs = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let mr_w = std::sync::Arc::clone(&maint_runs);
    let maint_thread = std::thread::spawn(move || {
        while !ms_w.load(std::sync::atomic::Ordering::SeqCst) {
            let (exp, _cmp, interrupted) =
                super::storage_stats::select_maintenance_candidates_batched_cancellable(
                    &db_m,
                    Some(day_start - 30 * 86_400_000),
                    Some(day_start - 7 * 86_400_000),
                    true,
                    Some(&ms_w),
                )
                .unwrap();
            if !interrupted {
                assert_eq!(exp.len(), 3000);
                mr_w.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            }
            let _ = super::storage_stats::flush_pending_unlinks(&db_m);
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    });

    // 3. 真实运行 60 秒（60 拍）1 秒绝对单调 deadline 计时循环，使用真实时间戳计算记录时长
    let bench_start = std::time::Instant::now();
    let mut last_mono = bench_start;
    let mut deadline = bench_start + super::POLL_INTERVAL;
    let mut tick_errors_ms: Vec<u128> = Vec::with_capacity(60);
    let mut fake_away_count = 0usize;
    let mut prev_wall_ms = crate::storage::now_ms();

    for step in 1..=60_u32 {
        let wait = deadline.saturating_duration_since(std::time::Instant::now());
        if !wait.is_zero() {
            std::thread::sleep(wait);
        }
        let now_mono = std::time::Instant::now();
        let elapsed = now_mono.saturating_duration_since(last_mono);
        let now_wall_ms = crate::storage::now_ms();
        let wall_gap = now_wall_ms - prev_wall_ms;
        if super::is_sleep_away_gap(false, elapsed, wall_gap) {
            fake_away_count += 1;
        }
        let err_ms = elapsed.as_millis().abs_diff(super::POLL_INTERVAL.as_millis());
        tick_errors_ms.push(err_ms);

        let seg_start = prev_wall_ms.min(now_wall_ms);
        let seg_end = now_wall_ms.max(seg_start + 1);
        db.with(|c| {
            repo::record_session_slice_with_merge(
                c,
                &repo::SessionSliceInput {
                    start_ms: seg_start,
                    end_ms: seg_end,
                    app_id: Some(app_id),
                    title_id: None,
                    stage: "flow",
                    project_id: None,
                    rule_id: None,
                    source: "auto",
                    manual_note: None,
                    keystrokes_delta: 3,
                },
                true,
            )?;
            Ok(())
        })
        .unwrap();
        visual_slot.submit(step + 1);
        prev_wall_ms = seg_end;
        deadline = super::advance_monotonic_deadline(deadline, now_mono);
        last_mono = now_mono;
    }

    let wall_elapsed_ms = bench_start.elapsed().as_millis();
    maint_stop.store(true, std::sync::atomic::Ordering::SeqCst);
    maint_thread.join().unwrap();
    visual_slot.stop();
    ocr_worker.join().unwrap();

    // 直接从真实磁盘 SQLite `sr_sessions` 回查 away 条数与合并后并集持久化时长（Evidence #2）
    let (db_away_count, db_recorded_ms): (i64, i64) = db
        .with(|c| {
            let away_cnt: i64 = c.query_row(
                "SELECT COUNT(*) FROM sr_sessions WHERE stage = 'away'",
                [],
                |r| r.get(0),
            )?;
            let mut stmt = c.prepare(
                "SELECT start_ms, end_ms FROM sr_sessions WHERE stage != 'away' ORDER BY start_ms ASC",
            )?;
            let intervals: Vec<(i64, i64)> = stmt
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            let mut merged_ms = 0i64;
            let mut cur: Option<(i64, i64)> = None;
            for (s, e) in intervals {
                match cur {
                    None => cur = Some((s, e)),
                    Some((cs, ce)) if s <= ce => cur = Some((cs, ce.max(e))),
                    Some((cs, ce)) => {
                        merged_ms += (ce - cs).max(0);
                        cur = Some((s, e));
                    }
                }
            }
            if let Some((cs, ce)) = cur {
                merged_ms += (ce - cs).max(0);
            }
            Ok((away_cnt, merged_ms))
        })
        .unwrap();
    drop(db);
    let _ = std::fs::remove_dir_all(&tmp_dir);

    tick_errors_ms.sort_unstable();
    let p50_ms = tick_errors_ms[tick_errors_ms.len() / 2];
    let p95_idx = ((tick_errors_ms.len() * 95) / 100).min(tick_errors_ms.len() - 1);
    let p95_ms = tick_errors_ms[p95_idx];
    let max_ms = *tick_errors_ms.last().unwrap();
    let completed_maint_scans = maint_runs.load(std::sync::atomic::Ordering::Relaxed);
    let drift_ms = (db_recorded_ms as i128 - wall_elapsed_ms as i128).abs();

    println!(
        "[STAGE3_BENCH_60S] ticks=60 wall_elapsed_ms={} db_recorded_ms={} drift_ms={} fake_away={} db_away={} p50_err_ms={} p95_err_ms={} max_err_ms={} maint_full_scans_3000rows={}",
        wall_elapsed_ms,
        db_recorded_ms,
        drift_ms,
        fake_away_count,
        db_away_count,
        p50_ms,
        p95_ms,
        max_ms,
        completed_maint_scans
    );

    assert_eq!(fake_away_count, 0, "20s visual block + 60s concurrent maint must produce 0 fake away");
    assert_eq!(db_away_count, 0, "persisted sr_sessions must contain 0 away records");
    assert!(p95_ms <= 200, "60s real pacing P95 error must be <= 200ms, got {p95_ms}ms");
    assert!(drift_ms <= 2_000, "60s DB persisted vs wall drift must be <= 2000ms, got {drift_ms}ms");
    assert!(completed_maint_scans > 0, "concurrent 3000-row batched maintenance must complete scans");
}

#[test]
fn tracker_wait_until_wakes_immediately_on_wake_seq_increment() {
    use std::sync::atomic::{AtomicBool, AtomicU64};
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    use parking_lot::{Condvar, Mutex};

    use super::{LiveState, TrackerRuntime};

    let runtime = Arc::new(TrackerRuntime {
        enabled: AtomicBool::new(true),
        capture_enabled: AtomicBool::new(false),
        user_paused: AtomicBool::new(false),
        last_cfg_capture_enabled: AtomicBool::new(false),
        last_cfg_privacy_blur: AtomicBool::new(false),
        privacy_blur: AtomicBool::new(false),
        app_cache_gen: AtomicU64::new(0),
        rules_projects_gen: AtomicU64::new(1),
        frames_bytes_gen: AtomicU64::new(1),
        session_rev: AtomicU64::new(1),
        tick_seq: AtomicU64::new(0),
        frames_bytes_cache: Mutex::new(None),
        resume_pending: AtomicBool::new(false),
        stop: AtomicBool::new(false),
        wake_seq: Mutex::new(0),
        wake_cv: Condvar::new(),
        tracker_thread: Mutex::new(None),
        visual: Mutex::new(None),
        live: Mutex::new(LiveState::default()),
    });

    let rt_bg = Arc::clone(&runtime);
    let observed = runtime.snapshot_wake_seq();
    let t0 = Instant::now();
    let waker = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(30));
        rt_bg.wake_tracker();
    });
    let woken = runtime.wait_until(t0 + Duration::from_secs(30), observed);
    let elapsed = t0.elapsed();
    let _ = waker.join();
    assert!(woken, "wait_until must return true when woken by wake_tracker");
    assert!(
        elapsed < Duration::from_secs(2),
        "wait_until must wake promptly instead of sleeping to deadline, got {:?}",
        elapsed
    );

    // 采样/写库期间到达的切窗唤醒绝不能在下一轮 wait_until 中丢失
    let pre_sample_seq = runtime.snapshot_wake_seq();
    runtime.wake_tracker();
    let t1 = Instant::now();
    let woken_after_work = runtime.wait_until(t1 + Duration::from_secs(30), pre_sample_seq);
    assert!(woken_after_work, "pre-wait wake_tracker must wake wait_until immediately");
    assert!(
        t1.elapsed() < Duration::from_millis(200),
        "pre-wait wake must not sleep to deadline"
    );
}
