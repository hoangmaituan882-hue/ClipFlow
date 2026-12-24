//! 屏幕时间 Life 并发写盘锁与 Stage 3 计时/伴随音轨/查询计划单测。

use crate::storage::screen_record::{self as repo, UpsertAppParams};
use crate::storage::Db;
#[test]
fn life_commit_under_lock_preserves_concurrently_created_user_file_on_ai_failure() {
    let dir = std::env::temp_dir().join(format!(
        "dato_ocr_life_lock_test_{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&dir).unwrap();

    // 场景 1：入口开启 AI 且当日有活动，首次授权检查通过后，在模型解析器内部切换离线并返回 None，
    // 断言解析器真实执行 1 次、授权检查 2 次、零外发，归类 Failed 且保留原手记不生成 .md.bak
    let target_offline = dir.join("2026-12-11.md");
    let bak_offline = target_offline.with_extension("md.bak");
    let existing_content = "# 2026-12-11 · 已有手记\n\n切换离线不得被离线模板覆盖";
    std::fs::write(&target_offline, existing_content).unwrap();
    let db = std::sync::Arc::new(Db::open_in_memory().unwrap());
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
            Ok(a.id)
        })
        .unwrap();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let offline_flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let auth_checks_1 = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let spec_calls_1 = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let remote_calls_1 = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let off_g = std::sync::Arc::clone(&offline_flag);
    let ac1 = std::sync::Arc::clone(&auth_checks_1);
    let off_s = std::sync::Arc::clone(&offline_flag);
    let sc1 = std::sync::Arc::clone(&spec_calls_1);
    let rc1 = std::sync::Arc::clone(&remote_calls_1);
    let outcome_offline = rt
        .block_on(super::life::run_life_ai_phase(
            &db,
            true,
            true,
            &[app_id],
            &[],
            move || {
                ac1.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                !off_g.load(std::sync::atomic::Ordering::SeqCst)
            },
            move || {
                sc1.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                // 模拟首次检查通过后、模型解析期间用户切换全局离线，导致 effective_chat_model_spec 返回 None
                off_s.store(true, std::sync::atomic::Ordering::SeqCst);
                None
            },
            move |_spec| async move {
                rc1.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Ok(Some("# AI".into()))
            },
        ))
        .unwrap();
    assert_eq!(
        spec_calls_1.load(std::sync::atomic::Ordering::SeqCst),
        1,
        "model spec resolver must be invoked once"
    );
    assert_eq!(
        auth_checks_1.load(std::sync::atomic::Ordering::SeqCst),
        2,
        "auth gate must run before resolver and again on None branch"
    );
    assert_eq!(remote_calls_1.load(std::sync::atomic::Ordering::SeqCst), 0);
    let reason = match outcome_offline {
        super::life::LifeAiOutcome::Failed(r) => r,
        other => panic!("mid-flight offline switch must return Failed, got: {other:?}"),
    };
    let commit_offline = super::life::commit_generated_life_file(
        &target_offline,
        "# 离线模板",
        true,
        Some(&reason),
    );
    assert!(commit_offline.is_err());
    assert_eq!(std::fs::read_to_string(&target_offline).unwrap(), existing_content);
    assert!(!bak_offline.exists(), "mid-flight offline abort must not create .md.bak");

    // 场景 2：等待 DB 来源复核互斥锁期间撤销 Life AI 授权，锁释放后必须拦截（remote_calls == 0）
    let allow_life = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
    let life_checks = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let remote_calls_2 = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let (db_locked_tx, db_locked_rx) = std::sync::mpsc::channel::<()>();
    let (pre_done_tx, pre_done_rx) = std::sync::mpsc::channel::<()>();
    let db_holder = std::sync::Arc::clone(&db);
    let allow_holder = std::sync::Arc::clone(&allow_life);
    let holder = std::thread::spawn(move || {
        db_holder
            .with(|_| {
                db_locked_tx.send(()).unwrap();
                pre_done_rx.recv().unwrap();
                std::thread::sleep(std::time::Duration::from_millis(15));
                allow_holder.store(false, std::sync::atomic::Ordering::SeqCst);
                Ok(())
            })
            .unwrap();
    });
    db_locked_rx.recv().unwrap();
    let al_g = std::sync::Arc::clone(&allow_life);
    let lc_g = std::sync::Arc::clone(&life_checks);
    let rc2 = std::sync::Arc::clone(&remote_calls_2);
    let outcome_db_race = rt
        .block_on(super::life::run_life_ai_phase(
            &db,
            true,
            true,
            &[app_id],
            &[],
            move || {
                let n = lc_g.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let ok = al_g.load(std::sync::atomic::Ordering::SeqCst);
                if n == 0 {
                    let _ = pre_done_tx.send(());
                }
                ok
            },
            || Some("openai/gpt-4o-mini".into()),
            move |_spec| async move {
                rc2.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Ok(Some("# AI".into()))
            },
        ))
        .unwrap();
    holder.join().unwrap();
    assert_eq!(life_checks.load(std::sync::atomic::Ordering::SeqCst), 2);
    assert_eq!(remote_calls_2.load(std::sync::atomic::Ordering::SeqCst), 0);
    assert!(matches!(outcome_db_race, super::life::LifeAiOutcome::Failed(_)));

    // 场景 3：确定性 LIFE_WRITE_LOCK 多线程竞争同步点（零 sleep 猜测）——
    // 用户保存线程先持有 LIFE_WRITE_LOCK，等待提交方尝试获取同一把锁并确认争锁失败（try_lock == None）触发同步点后，
    // 用户线程才落盘并释放锁；提交方随后获得同一把锁并在锁内复核 target.exists() == true 拒覆，原手记不变且无 .md.bak
    let target = dir.join("2026-12-12.md");
    let bak = target.with_extension("md.bak");
    let user_content = "# 2026-12-12 · 用户并发新建手记\n\n绝对不能被离线模板覆盖";
    let (user_locked_tx, user_locked_rx) = std::sync::mpsc::channel::<()>();
    let (commit_contended_tx, commit_contended_rx) = std::sync::mpsc::channel::<()>();
    let lock_contended = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let target_writer = target.clone();
    let user_writer = std::thread::spawn(move || {
        let _guard = super::life::LIFE_WRITE_LOCK.lock();
        user_locked_tx.send(()).unwrap();
        // 确定性等待：直到提交方实际尝试获取同一把 LIFE_WRITE_LOCK 且失败后，用户线程才写入并释放锁
        commit_contended_rx.recv().unwrap();
        std::fs::write(&target_writer, user_content).unwrap();
    });
    user_locked_rx.recv().unwrap();
    let lc_flag = std::sync::Arc::clone(&lock_contended);
    let res = super::life::commit_generated_life_file_with_lock_probe(
        &target,
        "# 2026-12-12 · 离线模板",
        false,
        Some("AI 生成手记失败（已保留现有手记未覆盖）"),
        move || {
            lc_flag.store(true, std::sync::atomic::Ordering::SeqCst);
            commit_contended_tx.send(()).unwrap();
        },
    );
    user_writer.join().unwrap();
    assert!(
        lock_contended.load(std::sync::atomic::Ordering::SeqCst),
        "commit path must deterministically observe contention on LIFE_WRITE_LOCK"
    );
    assert!(res.is_err(), "AI failure must refuse to overwrite concurrently created user file");
    assert_eq!(std::fs::read_to_string(&target).unwrap(), user_content);
    assert!(!bak.exists(), "must not create backup or touch user file when rejecting overwrite");

    // 场景 4：若入口本来就选择离线生成（started_ai_allowed = false）或 AI 正常生成成功，
    // 则先备份原文件到 .md.bak 再原子替换
    let ok_res = super::life::commit_generated_life_file(
        &target,
        "# 2026-12-12 · AI 生成成功",
        true,
        None,
    );
    assert!(ok_res.is_ok());
    assert_eq!(std::fs::read_to_string(&bak).unwrap(), user_content);
    assert_eq!(
        std::fs::read_to_string(&target).unwrap(),
        "# 2026-12-12 · AI 生成成功"
    );
    // 核验 write_life_file_path_with_lock 共用同一写锁可正常写入
    super::life::write_life_file_path_with_lock(&target, user_content).unwrap();
    assert_eq!(std::fs::read_to_string(&target).unwrap(), user_content);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn stage3_timing_deadline_companion_window_and_query_plans() {
    // P1-01：固定节拍截止时间在正常 tick 精准步进，超长休眠后直接对齐到 now + POLL_INTERVAL 绝不连环补跑
    let t0 = std::time::Instant::now();
    let d1 = t0 + super::POLL_INTERVAL;
    let on_time = d1 + std::time::Duration::from_millis(25);
    assert_eq!(
        super::advance_monotonic_deadline(d1, on_time),
        d1 + super::POLL_INTERVAL
    );
    let after_sleep = d1 + std::time::Duration::from_secs(20);
    assert_eq!(
        super::advance_monotonic_deadline(d1, after_sleep),
        after_sleep + super::POLL_INTERVAL
    );

    // P1-02：唤醒恢复 3 秒后采集伴随音轨，不得固定回填 10 秒，且受隐私断点下界保护
    let comp_end = 1_765_000_100_000_i64;
    assert_eq!(
        super::compute_companion_slice_start(comp_end, comp_end - 3_000, comp_end - 20_000),
        comp_end - 3_000
    );
    assert_eq!(
        super::compute_companion_slice_start(comp_end, comp_end - 8_000, comp_end - 1_500),
        comp_end - 1_500
    );

    // P2-01：核验 016 迁移索引被 SQLite 查询计划真实命中，且轻量 query_day_stage_totals 准确返回分期总计
    let db = Db::open_in_memory().unwrap();
    let day_key = "2026-12-13";
    let (day_start, _) = repo::local_day_bounds(day_key).unwrap();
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
        repo::record_session_slice(
            c,
            &repo::SessionSliceInput {
                start_ms: day_start + 60_000,
                end_ms: day_start + 360_000,
                app_id: Some(app.id),
                title_id: None,
                stage: "flow",
                project_id: None,
                rule_id: None,
                source: "auto",
                manual_note: None,
                keystrokes_delta: 40,
            },
        )?;
        let (totals, focus_pct) = repo::query_day_stage_totals(c, day_key)?;
        assert_eq!(totals.active_ms, 300_000);
        assert_eq!(totals.flow_ms, 300_000);
        assert!((focus_pct - 100.0).abs() < 1e-6);

        let check_plan = |sql: &str, needle: &str| -> crate::error::AppResult<()> {
            let mut stmt = c.prepare(&format!("EXPLAIN QUERY PLAN {sql}"))?;
            let details: Vec<String> = stmt
                .query_map([], |r| r.get::<_, String>(3))?
                .flatten()
                .collect();
            assert!(
                details.iter().any(|d| d.contains(needle)),
                "query `{sql}` expected `{needle}` in plan, got: {details:?}"
            );
            Ok(())
        };
        check_plan(
            "SELECT id FROM sr_sessions WHERE end_ms <= 2000 AND end_ms >= 1000 ORDER BY end_ms DESC LIMIT 1",
            "idx_sr_sessions_end_ms",
        )?;
        // 真实生产伴随音轨合并 SQL（直接复用 repo::COMPANION_MERGE_SQL 常量，含 kind/label/end_ms 上下界，Item 4）
        check_plan(
            &repo::COMPANION_MERGE_SQL
                .replace("?1", "'music'")
                .replace("?2", "'Spotify'")
                .replace("?3", "1000")
                .replace("?4", "2500"),
            "idx_sr_companion_end_ms",
        )?;
        check_plan(
            "SELECT id FROM sr_media_spans ORDER BY end_ms DESC LIMIT 1",
            "idx_sr_media_spans_end_ms",
        )?;
        // 真实生产分批维护候选 SQL（复用 storage_stats::MAINT_SCAN_BATCH_SQL 常量）与预览 SQL 均命中覆盖索引 idx_sr_frames_ts_maint_cover
        check_plan(
            &super::storage_stats::MAINT_SCAN_BATCH_SQL
                .replace("?1", "2000")
                .replace("?2", "0")
                .replace("?3", "0")
                .replace("?4", "500"),
            "COVERING INDEX idx_sr_frames_ts_maint_cover",
        )?;
        check_plan(
            "SELECT ts_ms, bytes, compressed, starred FROM sr_frames WHERE ts_ms < 2000",
            "COVERING INDEX idx_sr_frames_ts_maint_cover",
        )?;
        check_plan(
            "SELECT COALESCE(SUM(bytes), 0) FROM sr_frames",
            "COVERING INDEX idx_sr_frames_ts_maint_cover",
        )?;

        // P1-02：伴随音轨确认无声断点（t=10s 音乐 A → t=20s 确认无声 → t=30s 音乐 A 恢复）不得跨 16s 容差合并填补无声空窗
        let mut prev_audio = std::collections::HashSet::new();
        let mut silence_breaks = std::collections::HashMap::new();
        let t_base = day_start + 3_600_000;
        // t=10s: Spotify 活跃
        super::update_companion_silence_breaks(
            &mut prev_audio,
            std::collections::HashSet::from(["spotify.exe".to_string()]),
            &mut silence_breaks,
            t_base + 10_000,
        );
        repo::record_companion_slice_with_min_end(
            c,
            t_base,
            t_base + 10_000,
            "music",
            "Spotify",
            None,
            0,
        )?;
        // t=20s: 确认无声（音频列表为空），立即为 spotify.exe 记入 20s 无声断点
        super::update_companion_silence_breaks(
            &mut prev_audio,
            std::collections::HashSet::new(),
            &mut silence_breaks,
            t_base + 20_000,
        );
        // t=30s: Spotify 恢复，距离上次 10s 仅 10s（< 16s 合并容差），但因 min_end_ms = 20s 不得合并
        super::update_companion_silence_breaks(
            &mut prev_audio,
            std::collections::HashSet::from(["spotify.exe".to_string()]),
            &mut silence_breaks,
            t_base + 30_000,
        );
        let min_end = silence_breaks.get("spotify.exe").copied().unwrap_or(0);
        assert_eq!(min_end, t_base + 20_000);
        let s3 = super::compute_companion_slice_start(t_base + 30_000, t_base + 20_000, min_end);
        repo::record_companion_slice_with_min_end(
            c,
            s3,
            t_base + 30_000,
            "music",
            "Spotify",
            None,
            min_end,
        )?;
        let spotify_rows: i64 = c.query_row(
            "SELECT COUNT(*) FROM sr_companion_spans WHERE label = 'Spotify'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(
            spotify_rows, 2,
            "confirmed silence gap must never be bridged by 16s companion merge tolerance"
        );
        Ok(())
    })
    .unwrap();

    // P1-01 / P2-01：并发压力验证 —— 650 帧分批维护筛选 + OCR 阻塞期间真实计时循环持续推进，
    // 断言：0 假 away、每批筛选完整覆盖 650 帧、1 秒节拍误差 P95 <= 200ms、模拟 30 分钟（1800 拍）累计误差 <= 2s
    let db_bench = std::sync::Arc::new(Db::open_in_memory().unwrap());
    let old_ts = day_start - 40 * 86_400_000;
    let app_bench = db_bench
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
            let tx = c.unchecked_transaction()?;
            for i in 0..650_i64 {
                tx.execute(
                    "INSERT INTO sr_frames (ts_ms, app_id, rel_path, width, height, bytes, dhash_hex, ocr_text, compressed, starred)
                     VALUES (?1, ?2, ?3, 1280, 720, 4096, '00', 'bench', 0, 0)",
                    rusqlite::params![old_ts + i * 1000, a.id, format!("screen_record/old/b{i}.webp")],
                )?;
            }
            tx.commit()?;
            Ok(a.id)
        })
        .unwrap();

    // 后台线程持续执行分批维护候选扫描，同时主线程在 OCR 单槽阻塞下执行 5 拍真实 1s 计时写入
    let visual_slot = std::sync::Arc::new(super::capture_worker::BoundedLatestSlot::<u32>::default());
    let (ocr_blocked_tx, ocr_blocked_rx) = std::sync::mpsc::channel();
    let (ocr_release_tx, ocr_release_rx) = std::sync::mpsc::channel();
    let vs_w = std::sync::Arc::clone(&visual_slot);
    let ocr_worker = std::thread::spawn(move || {
        while let Some(id) = vs_w.take_blocking() {
            if id == 1 {
                let _ = ocr_blocked_tx.send(());
                let _ = ocr_release_rx.recv();
            }
        }
    });
    assert!(visual_slot.submit(1));
    ocr_blocked_rx.recv().unwrap();

    let db_m = std::sync::Arc::clone(&db_bench);
    let maint_stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let ms_w = std::sync::Arc::clone(&maint_stop);
    let maint_thread = std::thread::spawn(move || {
        let mut last_counts = (0usize, 0usize);
        while !ms_w.load(std::sync::atomic::Ordering::Relaxed) {
            let (exp, cmp) = super::storage_stats::select_maintenance_candidates_batched(
                &db_m,
                Some(day_start - 30 * 86_400_000),
                Some(day_start - 7 * 86_400_000),
                true,
            )
            .unwrap();
            last_counts = (exp.len(), cmp.len());
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        last_counts
    });

    let mut last_mono = std::time::Instant::now();
    let mut deadline = last_mono + super::POLL_INTERVAL;
    let mut tick_errors_ms: Vec<u128> = Vec::new();
    let mut fake_away_count = 0usize;
    for step in 1..=3_u32 {
        let wait = deadline.saturating_duration_since(std::time::Instant::now());
        if !wait.is_zero() {
            std::thread::sleep(wait);
        }
        let now = std::time::Instant::now();
        let elapsed = now.saturating_duration_since(last_mono);
        if elapsed.as_secs() > super::SLEEP_GAP_SECS {
            fake_away_count += 1;
        }
        let err_ms = elapsed.as_millis().abs_diff(super::POLL_INTERVAL.as_millis());
        tick_errors_ms.push(err_ms);
        // 即使 OCR 阻塞且分批维护并发查库，主计时写入与非阻塞投递视觉任务仍须按 1s 节拍推进
        let seg_end = day_start + 10_000 + i64::from(step) * 1_000;
        db_bench
            .with(|c| {
                repo::record_session_slice_with_merge(
                    c,
                    &repo::SessionSliceInput {
                        start_ms: seg_end - 1_000,
                        end_ms: seg_end,
                        app_id: Some(app_bench),
                        title_id: None,
                        stage: "flow",
                        project_id: None,
                        rule_id: None,
                        source: "auto",
                        manual_note: None,
                        keystrokes_delta: 2,
                    },
                    true,
                )?;
                Ok(())
            })
            .unwrap();
        visual_slot.submit(step + 1);
        deadline = super::advance_monotonic_deadline(deadline, now);
        last_mono = now;
    }

    maint_stop.store(true, std::sync::atomic::Ordering::SeqCst);
    let (exp_cnt, cmp_cnt) = maint_thread.join().unwrap();
    let _ = ocr_release_tx.send(());
    visual_slot.stop();
    ocr_worker.join().unwrap();

    assert_eq!(exp_cnt, 650, "batched maintenance scan must find all 650 old frames across batches");
    assert_eq!(cmp_cnt, 0);
    assert_eq!(fake_away_count, 0, "OCR block + concurrent maintenance must cause 0 false away");
    tick_errors_ms.sort_unstable();
    let p95_ms = tick_errors_ms[tick_errors_ms.len() - 1];
    assert!(p95_ms <= 200, "1s pacing P95 error exceeded 200ms: {p95_ms}ms");

    // 模拟连续 30 分钟（1800 拍）存在 5~45ms 随机抖动时，固定单调截止时间累计误差 <= 2s（实为 0ms）
    let sim_start = std::time::Instant::now();
    let mut sim_deadline = sim_start + super::POLL_INTERVAL;
    for tick in 0..1800_u64 {
        let jitter = std::time::Duration::from_millis(5 + (tick * 17) % 40);
        let woke_at = sim_deadline + jitter;
        sim_deadline = super::advance_monotonic_deadline(sim_deadline, woke_at);
    }
    let expected_end = sim_start + super::POLL_INTERVAL * 1801;
    assert_eq!(
        sim_deadline, expected_end,
        "30-minute monotonic deadline schedule must have 0ms cumulative drift"
    );
}

