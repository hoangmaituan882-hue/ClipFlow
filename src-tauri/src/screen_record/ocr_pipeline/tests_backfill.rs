//! 本地延迟 OCR 失败态、前置条件跳过与生命周期串行化单测。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use parking_lot::Mutex;

use crate::storage::screen_record as repo;

use super::*;


#[test]
fn p0_2_total_local_ocr_failure_marks_failed_even_without_auto_redact() {
    // auto_redact_sensitive = false 且全部本地引擎失败：必须判为失败，严禁落盘为 done
    assert!(evaluate_local_ocr_failure(false, false, RedactionCheckState::Disabled).is_some());
    assert!(evaluate_local_ocr_failure(true, false, RedactionCheckState::CheckFailed).is_some());
    // 引擎成功运行（即使画面空白 0 文字）允许提交 done
    assert!(evaluate_local_ocr_failure(false, true, RedactionCheckState::Disabled).is_none());
    assert!(evaluate_local_ocr_failure(true, true, RedactionCheckState::CheckedClean).is_none());
    assert!(evaluate_local_ocr_failure(true, true, RedactionCheckState::Redacted).is_none());
    // 开启脱敏且脱敏检查失败必须拦截
    assert!(evaluate_local_ocr_failure(true, true, RedactionCheckState::CheckFailed).is_some());

    // 真实 DB 校验：标记 failed 后被全部导出/检索/压缩门禁拦截
    let db = crate::storage::Db::open_in_memory().unwrap();
    let fid = db
        .with(|c| {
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
            repo::insert_frame_with_ocr_status(
                c,
                &repo::InsertFrameParams {
                    ts_ms: 1_700_000_000_000,
                    session_id: None,
                    app_id: app.id,
                    title_id: None,
                    rel_path: "2026-12-15/fail_case.webp",
                    width: 1920,
                    height: 1080,
                    bytes: 50_000,
                    dhash_hex: "00112233",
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
            )
        })
        .unwrap();

    let msg = evaluate_local_ocr_failure(false, false, RedactionCheckState::Disabled).unwrap();
    let marked = db
        .with(|c| repo::mark_frame_local_ocr_failed(c, fid, 1, msg))
        .unwrap();
    assert!(marked);
    assert!(db.with(|c| repo::assert_frame_export_ready(c, fid)).is_err());
    let snap = db
        .with(|c| repo::load_frame_for_local_ocr(c, fid))
        .unwrap()
        .unwrap();
    assert_eq!(snap.ocr_status, "failed");
}

#[test]
fn p1_3_batch_precondition_skips_frame_after_manual_reocr_updates_status_or_rev() {
    let db = crate::storage::Db::open_in_memory().unwrap();
    let fid = db
        .with(|c| {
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
            repo::insert_frame_with_ocr_status(
                c,
                &repo::InsertFrameParams {
                    ts_ms: 1_700_000_000_000,
                    session_id: None,
                    app_id: app.id,
                    title_id: None,
                    rel_path: "2026-12-15/batch_race.webp",
                    width: 1920,
                    height: 1080,
                    bytes: 40_000,
                    dhash_hex: "aabbccdd",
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
            )
        })
        .unwrap();

    // 批处理队列在 rev=1 时预取到该帧
    let batch_pre = LocalOcrPrecondition {
        expected_file_rev: Some(1),
        allow_done_or_legacy: false,
        include_failed: false,
    };
    let snap_before = db
        .with(|c| repo::load_frame_for_local_ocr(c, fid))
        .unwrap()
        .unwrap();
    assert!(snapshot_matches_precondition(&snap_before, batch_pre));

    // 排队期间用户手动完成了高精重识（状态变为 done，file_rev 推进至 2）
    let committed = db
        .with(|c| {
            repo::commit_local_ocr_redaction_tx(
                c,
                fid,
                1,
                "2026-12-15/batch_race.webp",
                None,
                None,
                "Manual high quality OCR result",
                "paddle",
                Some(0.95),
                false,
                Some("[]"),
                None,
            )
        })
        .unwrap();
    assert!(committed.is_some());

    // 轮到批处理拿锁复核时：无论检查 file_rev 还是 ocr_status，都必须直接跳过，绝不覆盖手动结果
    let snap_after = db
        .with(|c| repo::load_frame_for_local_ocr(c, fid))
        .unwrap()
        .unwrap();
    assert_eq!(snap_after.ocr_status, "done");
    assert_eq!(snap_after.file_rev, 2);
    assert!(!snapshot_matches_precondition(&snap_after, batch_pre));

    // 即使仅状态变 done 而 file_rev 未变（如手工单帧 update_frame_ocr），批量前置条件仍跳过
    let mut done_same_rev = snap_before.clone();
    done_same_rev.ocr_status = "done".into();
    assert!(!snapshot_matches_precondition(&done_same_rev, batch_pre));
}

#[test]
fn p1_b_local_ocr_lifecycle_serializes_start_stop_wait_and_spawn_failure() {
    use std::sync::mpsc;

    // 1. 先 signal_stop 再启动：必须直接拒绝且 spawn_fn 一次也不调用
    let rt_stopped = Arc::new(LocalOcrSchedulerRuntime::new());
    rt_stopped.signal_stop();
    let mut spawn_called = false;
    let res = rt_stopped.try_launch_job(
        "job-after-stop".into(),
        "day".into(),
        Some("2026-12-15".into()),
        5,
        5,
        0,
        |_, _| {
            spawn_called = true;
            Err(std::io::Error::other("should never run"))
        },
    );
    assert!(res.is_err());
    assert!(!spawn_called);
    assert!(!rt_stopped.job.lock().running);
    assert!(rt_stopped.job.lock().worker_handle.is_none());

    // 2. 启动后与两阶段停机交错：确定性通道验证 worker 已被启动、重复启动被拒、wait_worker 必取消并完整 join
    let rt = Arc::new(LocalOcrSchedulerRuntime::new());
    let (entered_tx, entered_rx) = mpsc::channel::<()>();
    let (allow_exit_tx, allow_exit_rx) = mpsc::channel::<()>();
    let exited_cleanly = Arc::new(AtomicBool::new(false));
    let exited_bg = Arc::clone(&exited_cleanly);
    let rt_bg = Arc::clone(&rt);

    let launched = rt
        .try_launch_job(
            "job-live".into(),
            "day".into(),
            Some("2026-12-15".into()),
            3,
            3,
            0,
            move |cancel, initial| {
                assert!(initial.running);
                std::thread::Builder::new().spawn(move || {
                    let _ = entered_tx.send(());
                    // 等取消信号到达
                    while !cancel.load(Ordering::SeqCst) {
                        std::thread::yield_now();
                    }
                    // 等测试放行退出，确定性验证 wait_worker 真在阻塞等待 join
                    let _ = allow_exit_rx.recv();
                    exited_bg.store(true, Ordering::SeqCst);
                    rt_bg.finish_job("job-live");
                })
            },
        )
        .unwrap();
    assert!(launched.running);
    entered_rx.recv_timeout(Duration::from_secs(2)).unwrap();

    // 运行期间并发二次启动必须被拒绝，且不能覆盖已有 worker_handle
    let dup = rt.try_launch_job(
        "job-dup".into(),
        "day".into(),
        None,
        1,
        1,
        0,
        |_, _| Err(std::io::Error::other("must not spawn duplicate")),
    );
    assert!(dup.is_err());
    assert!(rt.job.lock().worker_handle.is_some());

    // 启动两阶段退出：signal_stop 置停机标志与 cancel，wait_worker 阻塞直至 worker 退出
    rt.signal_stop();
    let rt_wait = Arc::clone(&rt);
    let wait_done = Arc::new(AtomicBool::new(false));
    let wait_done_bg = Arc::clone(&wait_done);
    let waiter = std::thread::spawn(move || {
        rt_wait.wait_worker();
        wait_done_bg.store(true, Ordering::SeqCst);
    });
    // 放行 worker 退出并等待 wait_worker 完成
    allow_exit_tx.send(()).unwrap();
    waiter.join().unwrap();

    assert!(wait_done.load(Ordering::SeqCst));
    assert!(exited_cleanly.load(Ordering::SeqCst), "wait_worker must join worker to completion");
    assert!(!rt.job.lock().running);
    assert!(rt.job.lock().worker_handle.is_none());

    // wait_worker 返回后仍处于 stopping，不可再拉起新任务；reset_for_start 后恢复可启动
    assert!(rt
        .try_launch_job("job-still-stopped".into(), "all".into(), None, 1, 1, 0, |_, _| {
            Err(std::io::Error::other("still stopped"))
        })
        .is_err());
    rt.reset_for_start();

    // 3. spawn 失败必须立即复位 running=false 且不阻塞后续重试（P2-3）
    let fail_res = rt.try_launch_job(
        "job-spawn-fail".into(),
        "all".into(),
        None,
        2,
        2,
        0,
        |_, _| Err(std::io::Error::other("os thread limit")),
    );
    assert!(fail_res.is_err());
    assert!(!rt.job.lock().running);
    assert!(rt.job.lock().worker_handle.is_none());

    // 失败后立即可重新成功启动
    let rt_retry = Arc::clone(&rt);
    let ok_retry = rt
        .try_launch_job("job-retry-ok".into(), "all".into(), None, 1, 1, 0, move |_, _| {
            std::thread::Builder::new().spawn(move || {
                rt_retry.finish_job("job-retry-ok");
            })
        })
        .unwrap();
    assert!(ok_retry.running);
    rt.wait_worker();
    assert!(!rt.job.lock().running);
}

#[test]
fn p1_b_worker_owns_event_sequence_on_cancel_interleave_and_db_count_failure() {
    use std::sync::mpsc;

    let rt = Arc::new(LocalOcrSchedulerRuntime::new());
    let events: Arc<Mutex<Vec<LocalOcrBackfillStatus>>> = Arc::new(Mutex::new(Vec::new()));
    let (entered_tx, entered_rx) = mpsc::channel::<()>();
    let (proceed_finish_tx, proceed_finish_rx) = mpsc::channel::<()>();

    let rt_bg = Arc::clone(&rt);
    let events_bg = Arc::clone(&events);
    rt.try_launch_job(
        "job-evt-seq".into(),
        "day".into(),
        Some("2026-12-15".into()),
        4,
        4,
        0,
        move |cancel, initial| {
            std::thread::Builder::new().spawn(move || {
                if !cancel.load(Ordering::SeqCst) {
                    events_bg.lock().push(initial);
                }
                let _ = entered_tx.send(());
                while !cancel.load(Ordering::SeqCst) {
                    std::thread::yield_now();
                }
                let _ = proceed_finish_rx.recv();
                // 模拟最终 DB 计数查询失败（None）：仍必须使用内存估计值 (2, 1) 发送 running=false 终态
                let terminal = rt_bg.build_terminal_status(None, (2, 1));
                events_bg.lock().push(terminal);
                rt_bg.finish_job("job-evt-seq");
            })
        },
    )
    .unwrap();

    entered_rx.recv_timeout(Duration::from_secs(2)).unwrap();

    // 模拟取消命令并发执行：先设置取消位并拿到一个当时仍为 running=true 的快照，
    // 随后 worker 广播终态 running=false 并退出；由于取消命令不广播进度事件，
    // 事件总线最后一个事件严格保持 running=false，不会被旧快照覆盖（P1-B）。
    let cancel_day = rt.cancel_current();
    assert_eq!(cancel_day.as_deref(), Some("2026-12-15"));
    let stale_cancel_snapshot = status_from_job(&rt.job.lock(), 4, 0);
    assert!(stale_cancel_snapshot.running);

    proceed_finish_tx.send(()).unwrap();
    rt.wait_worker();

    let emitted = events.lock().clone();
    assert_eq!(emitted.len(), 2, "must emit exactly [initial(running=true), terminal(running=false)]");
    assert!(emitted[0].running);
    assert!(!emitted[1].running);
    assert_eq!(emitted[1].active_frame_id, None);
    assert_eq!(emitted[1].pending_count, 2, "must fall back to in-memory pending count when DB count fails");
    assert_eq!(emitted[1].failed_count, 1, "must fall back to in-memory failed count when DB count fails");
}

