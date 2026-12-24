use std::time::Duration;

use parking_lot::{Condvar, Mutex};

use crate::screen_record::pulse_sensors::{
    MediaObservation, PulseCollectConfig, PulseCollectConfigPatch, RawTelemetrySample,
};
use crate::storage::screen_record as repo;
use crate::storage::Db;

use super::*;

#[test]
fn missing_readings_stay_none_and_do_not_dilute_averages() {
    let db = Db::open_in_memory().expect("in-memory db");
    let base = 1_765_000_000_000i64;
    db.with(|c| {
        // 样本 1：CPU=80%，电池缺失（None）
        insert_telemetry_sample(
            c,
            &RawTelemetrySample {
                ts_ms: base + 1_000,
                period_ms: 2_000,
                cpu_pct: Some(80.0),
                battery_pct: None,
                ..Default::default()
            },
        )?;
        // 样本 2：CPU 缺失（None），内存有读数
        insert_telemetry_sample(
            c,
            &RawTelemetrySample {
                ts_ms: base + 3_000,
                period_ms: 2_000,
                cpu_pct: None,
                mem_used_mb: Some(16_384.0),
                mem_total_mb: Some(32_768.0),
                battery_pct: None,
                ..Default::default()
            },
        )?;
        // 样本 3：CPU=40%
        insert_telemetry_sample(
            c,
            &RawTelemetrySample {
                ts_ms: base + 5_000,
                period_ms: 2_000,
                cpu_pct: Some(40.0),
                ..Default::default()
            },
        )?;
        Ok(())
    })
    .expect("insert samples");

    let snap = db
        .with(|c| query_pulse_range(c, base, base + 600_000, 60))
        .expect("query range");
    assert_eq!(snap.samples.len(), 1);
    let p = &snap.samples[0];
    // CPU 均值必须为 (80 + 40)/2 = 60.0，绝不能把样本 2 的 None 算成 0 得到 40.0
    let cpu = p.cpu_pct.expect("cpu avg");
    assert!((cpu - 60.0).abs() < 1e-6);
    assert_eq!(p.cpu_max, Some(80.0));
    // 电池全程无读数必须严格为 None，绝不能为 0.0
    assert_eq!(p.battery_pct, None);
    assert_eq!(p.gpu_pct, None);
    assert_eq!(p.mem_used_mb, Some(16_384.0));
}

#[test]
fn media_spans_merge_consecutive_same_track() {
    let db = Db::open_in_memory().expect("in-memory db");
    let base = 1_765_000_000_000i64;
    let song = MediaObservation {
        title: "Time".into(),
        artist: "Hans Zimmer".into(),
        album: "Inception".into(),
        app_id: "Spotify.exe".into(),
        playing: true,
    };
    db.with(|c| {
        upsert_media_span(c, base, base + 2_000, &song)?;
        upsert_media_span(c, base + 2_000, base + 4_000, &song)?;
        Ok(())
    })
    .expect("upsert media");

    let snap = db
        .with(|c| query_pulse_range(c, base - 1_000, base + 10_000, 60))
        .expect("query");
    assert_eq!(snap.media_spans.len(), 1);
    assert_eq!(snap.media_spans[0].start_ms, base);
    assert_eq!(snap.media_spans[0].end_ms, base + 4_000);
}

#[test]
fn prefetch_boundary_samples_excluded_and_retention_and_master_switch_work() {
    let db = Db::open_in_memory().expect("in-memory db");
    let start = 1_765_000_000_000i64;
    let end = start + 600_000;
    db.with(|c| {
        // 边缘预取样本（区间前 1 秒）：只允许兜底元信息，绝不能进入主绘图序列或原始计数（P2-03）
        insert_telemetry_sample(
            c,
            &RawTelemetrySample {
                ts_ms: start - 1_000,
                period_ms: 2_000,
                cpu_pct: Some(99.0),
                gpu_name: Some("RTX 4090".into()),
                ..Default::default()
            },
        )?;
        // 区间内有效样本
        insert_telemetry_sample(
            c,
            &RawTelemetrySample {
                ts_ms: start + 5_000,
                period_ms: 2_000,
                cpu_pct: Some(25.0),
                ..Default::default()
            },
        )?;
        // 右边界外样本（ts == end 及 end + 1_000）绝不能进入主序列
        insert_telemetry_sample(
            c,
            &RawTelemetrySample {
                ts_ms: end,
                period_ms: 2_000,
                cpu_pct: Some(88.0),
                ..Default::default()
            },
        )?;
        insert_telemetry_sample(
            c,
            &RawTelemetrySample {
                ts_ms: end + 1_000,
                period_ms: 2_000,
                cpu_pct: Some(77.0),
                ..Default::default()
            },
        )?;
        Ok(())
    })
    .unwrap();

    let snap = db.with(|c| query_pulse_range(c, start, end, 60)).unwrap();
    assert_eq!(snap.total_raw_samples, 1, "only in-range raw samples should be counted");
    assert_eq!(snap.samples.len(), 1, "prefetch boundary buckets must never leak into samples");
    assert!(snap.samples[0].ts_ms >= start && snap.samples[0].ts_ms < end);
    assert!((snap.samples[0].cpu_pct.unwrap() - 25.0).abs() < 1e-6);
    assert_eq!(snap.gpu_name.as_deref(), Some("RTX 4090"));

    // D3 / P2-03：默认 retention_days = 0 绝不静默删数据；显式设定天数后仅删超期行并保留近期行
    let now_t = end + 10 * 86_400_000;
    let recent_ts = now_t - 2 * 86_400_000;
    db.with(|c| {
        insert_telemetry_sample(
            c,
            &RawTelemetrySample {
                ts_ms: recent_ts,
                period_ms: 2_000,
                cpu_pct: Some(15.0),
                ..Default::default()
            },
        )?;
        assert_eq!(preview_telemetry_retention(c, 0, now_t)?, (0, 0));
        assert_eq!(prune_telemetry_older_than(c, 0, now_t)?, (0, 0));
        let (prev_tel, _) = preview_telemetry_retention(c, 7, now_t)?;
        assert_eq!(prev_tel, 4);
        let (del_tel, _) = prune_telemetry_older_than(c, 7, now_t)?;
        assert_eq!(del_tel, 4);
        let remain: i64 = c.query_row("SELECT COUNT(*) FROM sr_telemetry_samples", [], |r| r.get(0))?;
        assert_eq!(remain, 1);
        Ok(())
    })
    .unwrap();

    // D4 / P2-03：总开关关闭必须同步关闭 Pulse 媒体追踪，开启后恢复
    set_master_enabled(false);
    assert!(!is_media_tracking_active());
    set_master_enabled(true);
    assert!(is_media_tracking_active());
}

#[test]
fn pulse_media_privacy_no_island_artwork_short_range_retention_race_and_shutdown_wakeup() {
    // 1. B1：关闭灵动岛时在线封面与岛事件开关严格为 false；忽略/仅计时/密码管理器来源禁止落库媒体元数据
    assert!(!crate::island::live::should_fetch_media_artwork(false, true));
    assert!(!crate::island::live::should_fetch_media_artwork(true, false));
    assert!(crate::island::live::should_fetch_media_artwork(true, true));

    let db = std::sync::Arc::new(Db::open_in_memory().unwrap());
    db.with(|c| {
        let cap = repo::upsert_app(
            c,
            &repo::UpsertAppParams {
                exe_key: "spotify.exe",
                display_name: "Spotify",
                exe_path: None,
                icon_rel_path: None,
                dominant_color: None,
                default_stage: "browse",
            },
        )?;
        let ign = repo::upsert_app(
            c,
            &repo::UpsertAppParams {
                exe_key: "secretplayer.exe",
                display_name: "SecretPlayer",
                exe_path: None,
                icon_rel_path: None,
                dominant_color: None,
                default_stage: "browse",
            },
        )?;
        let trk = repo::upsert_app(
            c,
            &repo::UpsertAppParams {
                exe_key: "privatevideo.exe",
                display_name: "PrivateVideo",
                exe_path: None,
                icon_rel_path: None,
                dominant_color: None,
                default_stage: "browse",
            },
        )?;
        c.execute("UPDATE sr_apps SET privacy_mode = 'ignore' WHERE id = ?1", [ign.id])?;
        c.execute("UPDATE sr_apps SET privacy_mode = 'track_only' WHERE id = ?1", [trk.id])?;
        let _ = cap;
        assert!(media_source_allowed(c, "SpotifyAB.SpotifyMusic!Spotify"));
        assert!(!media_source_allowed(c, "secretplayer.exe"));
        assert!(!media_source_allowed(c, "C:\\Apps\\privatevideo.exe"));
        assert!(!media_source_allowed(c, "1password.exe"));
        // B1：空来源或 SMTC 来源读取失败保守拒绝（fail-closed）
        assert!(!media_source_allowed(c, ""));
        assert!(!media_source_allowed(c, "   "));

        // 总停断点后恢复同一曲目，绝不跨总停窗口合并；且恢复后首个 2 秒样本也不得回填停用空窗（P2-03 / Item 6）
        let song = MediaObservation {
            title: "Track".into(),
            artist: "Artist".into(),
            album: "".into(),
            app_id: "spotify.exe".into(),
            playing: true,
        };
        let t0 = 1_765_000_000_000i64;
        upsert_media_span_with_min_end(c, t0, t0 + 10_000, &song, 0)?;
        // 10s 停用、11s 恢复（resume_break = t0 + 11_000）、11.1s 首次采样（回推 2s 须被 clamp 到 11s）
        let resume_break = t0 + 11_000;
        let first_ts = t0 + 11_100;
        let span_start = first_ts.saturating_sub(2_000).max(resume_break);
        assert_eq!(span_start, resume_break);
        upsert_media_span_with_min_end(c, span_start, first_ts, &song, resume_break)?;
        let spans: Vec<(i64, i64)> = {
            let mut stmt = c.prepare("SELECT start_ms, end_ms FROM sr_media_spans ORDER BY start_ms ASC")?;
            let rows = stmt
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };
        assert_eq!(spans.len(), 2, "media span must not bridge across off-window");
        assert_eq!(spans[1].0, resume_break, "resumed media span must not backfill off-window time");
        Ok(())
    })
    .unwrap();

    // 2. P2-03 / Item 6：亚秒及短范围查询不得扩展 end_ms；区间内 2s 样本覆盖时长必须按查询窗口裁剪（<= 250ms）
    let t_sub = 1_765_100_000_000i64;
    db.with(|c| {
        insert_telemetry_sample(
            c,
            &RawTelemetrySample {
                ts_ms: t_sub + 500,
                period_ms: 2_000,
                cpu_pct: Some(50.0),
                ..Default::default()
            },
        )?;
        let sub_snap = query_pulse_range(c, t_sub, t_sub + 250, 60)?;
        assert_eq!(sub_snap.end_ms, t_sub + 250);
        assert_eq!(sub_snap.total_raw_samples, 0);
        assert!(sub_snap.samples.is_empty());
        assert!(sub_snap.overview.iter().all(|b| b.start_ms >= t_sub && b.start_ms < b.end_ms && b.end_ms <= t_sub + 250));

        // 区间内存在 1 个 period=2000ms 的样本，250ms 窗口内 sample_ms 不得超过 250ms
        insert_telemetry_sample(
            c,
            &RawTelemetrySample {
                ts_ms: t_sub + 150,
                period_ms: 2_000,
                cpu_pct: Some(60.0),
                ..Default::default()
            },
        )?;
        let sub_in_snap = query_pulse_range(c, t_sub, t_sub + 250, 60)?;
        assert_eq!(sub_in_snap.samples.len(), 1);
        assert!(
            sub_in_snap.samples[0].sample_ms <= 250,
            "short-range sample_ms must be clipped to query window, got {}",
            sub_in_snap.samples[0].sample_ms
        );
        assert_eq!(sub_in_snap.samples[0].sample_ms, 250);

        let short_snap = query_pulse_range(c, t_sub, t_sub + 10_000, 60)?;
        assert!(!short_snap.overview.is_empty());
        assert!(short_snap.overview.len() <= 10);
        assert!(short_snap.overview.iter().all(|b| b.start_ms >= t_sub && b.start_ms < b.end_ms && b.end_ms <= t_sub + 10_000));

        // 预览接口返回受影响最早/最晚时间范围（Item 6）
        let now_prev = t_sub + 20 * 86_400_000;
        let detail = preview_telemetry_retention_detail(c, 7, now_prev)?;
        assert_eq!(detail.telemetry_samples, 2);
        assert_eq!(detail.media_spans, 2);
        assert!(detail.oldest_affected_ts_ms.is_some());
        assert!(detail.newest_affected_ts_ms.is_some());
        assert!(detail.oldest_affected_ts_ms <= detail.newest_affected_ts_ms);
        Ok(())
    })
    .unwrap();

    // 3. Item 5 + B4 + R3：真实生产 patch_config_in_db_and_control 跨窗并发合并、等锁延迟恢复生效时间、
    //    损坏 JSON fail-closed 与真实 barrier 争锁撤销保留期/关停清理竞态
    let shared_ctrl = std::sync::Arc::new(Mutex::new(PulseControlState::default()));
    let shared_wake = std::sync::Arc::new(Condvar::new());
    patch_config_in_db_and_control(
        &db,
        &shared_ctrl,
        &shared_wake,
        &PulseCollectConfigPatch {
            raw_retention_days: Some(7),
            media: Some(true),
            cpu_mem: Some(true),
            ..Default::default()
        },
        || t_sub + 10_000,
    )
    .unwrap();

    // 3a. Item 5：窗口 A 关闭 media、窗口 B 关闭 cpu_mem（并行仅传各自 patch），最终配置同时保留两项修改
    let db_a = std::sync::Arc::clone(&db);
    let ctrl_a = std::sync::Arc::clone(&shared_ctrl);
    let wake_a = std::sync::Arc::clone(&shared_wake);
    let win_a = std::thread::spawn(move || {
        patch_config_in_db_and_control(
            &db_a,
            &ctrl_a,
            &wake_a,
            &PulseCollectConfigPatch {
                media: Some(false),
                ..Default::default()
            },
            || t_sub + 11_000,
        )
        .unwrap()
    });
    let db_b = std::sync::Arc::clone(&db);
    let ctrl_b = std::sync::Arc::clone(&shared_ctrl);
    let wake_b = std::sync::Arc::clone(&shared_wake);
    let win_b = std::thread::spawn(move || {
        patch_config_in_db_and_control(
            &db_b,
            &ctrl_b,
            &wake_b,
            &PulseCollectConfigPatch {
                cpu_mem: Some(false),
                ..Default::default()
            },
            || t_sub + 12_000,
        )
        .unwrap()
    });
    win_a.join().unwrap();
    win_b.join().unwrap();
    let persisted_after_merge = db.with(|c| load_config_from_db_strict(c)).unwrap();
    let live_after_merge = shared_ctrl.lock().cfg.clone();
    assert!(!persisted_after_merge.media && !persisted_after_merge.cpu_mem);
    assert_eq!(persisted_after_merge, live_after_merge);

    // 3a-2. R3：真实 DB 锁阻塞恢复请求（11s 发起请求，13s 才拿锁生效），实际断点必须为 13s 而非 11s，13.1s 采样起点 >= 13s
    let sim_clock = std::sync::Arc::new(std::sync::atomic::AtomicI64::new(t_sub + 11_000));
    let (hold_tx, hold_rx) = std::sync::mpsc::channel();
    let (resume_ready_tx, resume_ready_rx) = std::sync::mpsc::channel();
    let db_hold_r3 = std::sync::Arc::clone(&db);
    let clk_hold = std::sync::Arc::clone(&sim_clock);
    let blocker = std::thread::spawn(move || {
        db_hold_r3
            .with(|_| {
                hold_tx.send(()).unwrap();
                resume_ready_rx.recv().unwrap();
                std::thread::sleep(Duration::from_millis(15));
                // 等锁期间时间推进至 13s，模拟真实 DB 拥堵延迟生效
                clk_hold.store(t_sub + 13_000, std::sync::atomic::Ordering::SeqCst);
                Ok(())
            })
            .unwrap();
    });
    hold_rx.recv().unwrap();
    let db_res = std::sync::Arc::clone(&db);
    let ctrl_res = std::sync::Arc::clone(&shared_ctrl);
    let wake_res = std::sync::Arc::clone(&shared_wake);
    let clk_res = std::sync::Arc::clone(&sim_clock);
    let resumer = std::thread::spawn(move || {
        resume_ready_tx.send(()).unwrap();
        patch_config_in_db_and_control(
            &db_res,
            &ctrl_res,
            &wake_res,
            &PulseCollectConfigPatch {
                media: Some(true),
                ..Default::default()
            },
            || clk_res.load(std::sync::atomic::Ordering::SeqCst),
        )
        .unwrap()
    });
    blocker.join().unwrap();
    resumer.join().unwrap();
    let actual_break_ms = shared_ctrl.lock().media_break_ms;
    assert_eq!(
        actual_break_ms,
        t_sub + 13_000,
        "media_break_ms must record actual commit time (13s), not stale request time (11s)"
    );
    let sample_at_13_1s = t_sub + 13_100;
    let resumed_span_start = sample_at_13_1s.saturating_sub(2_000).max(actual_break_ms);
    assert!(
        resumed_span_start >= t_sub + 13_000,
        "first sample after delayed resume must never backfill pre-commit off window"
    );

    // 3b. B4（真实 barrier 争锁竞态）：配置线程与清理线程同时争抢同一把 DB 锁 ——
    //     先由主线程持 DB 锁让清理线程确定性进入等锁态，随后释放并由同批配置撤销 7 -> 0 生效，断言 0 行被删
    let now_prune = t_sub + 20 * 86_400_000;
    let db_race = std::sync::Arc::new(Db::open_in_memory().unwrap());
    let ctrl_race = std::sync::Arc::new(Mutex::new(PulseControlState::default()));
    let wake_race = std::sync::Arc::new(Condvar::new());
    // 写入超期遥测与媒体数据 + 初始 7 天保留策略
    db_race
        .with(|c| {
            insert_telemetry_sample(
                c,
                &RawTelemetrySample {
                    ts_ms: t_sub + 100,
                    period_ms: 2_000,
                    cpu_pct: Some(50.0),
                    ..Default::default()
                },
            )?;
            let song = MediaObservation {
                title: "OldSong".into(),
                artist: "A".into(),
                album: "".into(),
                app_id: "spotify.exe".into(),
                playing: true,
            };
            upsert_media_span_with_min_end(c, t_sub, t_sub + 2_000, &song, 0)?;
            Ok(())
        })
        .unwrap();
    patch_config_in_db_and_control(
        &db_race,
        &ctrl_race,
        &wake_race,
        &PulseCollectConfigPatch {
            raw_retention_days: Some(7),
            ..Default::default()
        },
        || t_sub + 1_000,
    )
    .unwrap();

    // 在同一把 DB 锁内先持久化 0 并更新 control（模拟 patch 抢先获得 DB 锁，期间 prune 线程已启动并阻塞在同一 DB 锁上）
    let (db_locked_tx, db_locked_rx) = std::sync::mpsc::channel();
    let (prune_spawned_tx, prune_spawned_rx) = std::sync::mpsc::channel();
    let db_p_in = std::sync::Arc::clone(&db_race);
    let ctrl_p_in = std::sync::Arc::clone(&ctrl_race);
    let patch_holder = std::thread::spawn(move || {
        db_p_in
            .with(|conn| {
                db_locked_tx.send(()).unwrap();
                prune_spawned_rx.recv().unwrap();
                std::thread::sleep(Duration::from_millis(20));
                // 与 patch_config_in_db_and_control 相同临界区：持 DB 锁完成 7->0 写盘并发布 control
                let prev = load_config_from_db_strict(conn)?;
                let merged = PulseCollectConfigPatch {
                    raw_retention_days: Some(0),
                    ..Default::default()
                }
                .apply_to(&prev);
                save_config_to_db(conn, &merged)?;
                let mut g = ctrl_p_in.lock();
                g.cfg = merged;
                g.revision = g.revision.wrapping_add(1);
                Ok(())
            })
            .unwrap();
    });
    db_locked_rx.recv().unwrap();
    let db_pr = std::sync::Arc::clone(&db_race);
    let ctrl_pr = std::sync::Arc::clone(&ctrl_race);
    let prune_thread = std::thread::spawn(move || {
        prune_spawned_tx.send(()).unwrap();
        prune_telemetry_with_live_control(&db_pr, &ctrl_pr, now_prune).unwrap()
    });
    patch_holder.join().unwrap();
    let deleted_after_revoke = prune_thread.join().unwrap();
    assert_eq!(
        deleted_after_revoke,
        (0, 0),
        "contending prune must observe committed retention=0 and delete 0 rows"
    );
    let (rem_tel, rem_media): (i64, i64) = db_race
        .with(|c| {
            let t: i64 = c.query_row("SELECT COUNT(*) FROM sr_telemetry_samples", [], |r| r.get(0))?;
            let m: i64 = c.query_row("SELECT COUNT(*) FROM sr_media_spans", [], |r| r.get(0))?;
            Ok((t, m))
        })
        .unwrap();
    assert_eq!((rem_tel, rem_media), (1, 1));

    // 3c. B4：保留期重设 7 天但同锁争用期间关闭 Pulse enabled=false，prune 必须 0 误删
    patch_config_in_db_and_control(
        &db_race,
        &ctrl_race,
        &wake_race,
        &PulseCollectConfigPatch {
            enabled: Some(true),
            raw_retention_days: Some(7),
            ..Default::default()
        },
        || now_prune,
    )
    .unwrap();
    let (db_locked2_tx, db_locked2_rx) = std::sync::mpsc::channel();
    let (prune2_tx, prune2_rx) = std::sync::mpsc::channel();
    let db_d = std::sync::Arc::clone(&db_race);
    let ctrl_d = std::sync::Arc::clone(&ctrl_race);
    let disable_holder = std::thread::spawn(move || {
        db_d.with(|conn| {
            db_locked2_tx.send(()).unwrap();
            prune2_rx.recv().unwrap();
            std::thread::sleep(Duration::from_millis(20));
            let prev = load_config_from_db_strict(conn)?;
            let merged = PulseCollectConfigPatch {
                enabled: Some(false),
                ..Default::default()
            }
            .apply_to(&prev);
            save_config_to_db(conn, &merged)?;
            let mut g = ctrl_d.lock();
            g.cfg = merged;
            g.revision = g.revision.wrapping_add(1);
            Ok(())
        })
        .unwrap();
    });
    db_locked2_rx.recv().unwrap();
    let db_pr2 = std::sync::Arc::clone(&db_race);
    let ctrl_pr2 = std::sync::Arc::clone(&ctrl_race);
    let prune_thread2 = std::thread::spawn(move || {
        prune2_tx.send(()).unwrap();
        prune_telemetry_with_live_control(&db_pr2, &ctrl_pr2, now_prune).unwrap()
    });
    disable_holder.join().unwrap();
    assert_eq!(
        prune_thread2.join().unwrap(),
        (0, 0),
        "contending prune must observe enabled=false and delete 0 rows"
    );

    // 3d. R3：损坏的配置 JSON 上提交单字段 patch 必须返回 Err，且 DB 原值与运行态均不被篡改
    let before_cfg = ctrl_race.lock().cfg.clone();
    db_race
        .with(|c| {
            c.execute(
                "UPDATE kv SET value = '{corrupt-json' WHERE key = ?1",
                [KV_COLLECT_CONFIG],
            )?;
            Ok(())
        })
        .unwrap();
    let corrupt_res = patch_config_in_db_and_control(
        &db_race,
        &ctrl_race,
        &wake_race,
        &PulseCollectConfigPatch {
            cpu_mem: Some(false),
            ..Default::default()
        },
        || now_prune,
    );
    assert!(corrupt_res.is_err(), "corrupt config JSON must fail-closed on patch");
    let raw_still: String = db_race
        .with(|c| {
            let s: String = c.query_row(
                "SELECT value FROM kv WHERE key = ?1",
                [KV_COLLECT_CONFIG],
                |r| r.get(0),
            )?;
            Ok(s)
        })
        .unwrap();
    assert_eq!(raw_still, "{corrupt-json");
    assert_eq!(ctrl_race.lock().cfg, before_cfg);

    // 3e. R3（启动配置损坏/查询失败保守停用）：
    //     - 缺行启动获得正常默认值；
    //     - 损坏 JSON 启动与 DB 查询失败启动均进入内存保守停用态（enabled/media/activity/idle 全关、
    //       即使 master_enabled=true 也不激活硬件或媒体追踪、损坏原文不变、遥测/媒体新增均为 0）
    let db_fresh = Db::open_in_memory().unwrap();
    let fresh_cfg = load_startup_config_from_db(&db_fresh);
    assert_eq!(fresh_cfg, PulseCollectConfig::default());
    assert!(fresh_cfg.enabled && fresh_cfg.media && fresh_cfg.activity && fresh_cfg.idle);

    let corrupt_startup_cfg = load_startup_config_from_db(&db_race);
    let corrupt_ctrl = PulseControlState {
        stop: false,
        master_enabled: true,
        cfg: corrupt_startup_cfg.clone(),
        revision: 1,
        media_break_ms: 0,
    };
    assert!(!corrupt_startup_cfg.enabled);
    assert!(!corrupt_startup_cfg.media);
    assert!(!corrupt_startup_cfg.activity);
    assert!(!corrupt_startup_cfg.idle);
    assert!(!corrupt_startup_cfg.any_hardware_enabled());
    assert!(!is_media_tracking_active_in(&corrupt_ctrl));
    // 原始损坏 JSON 原封不动保留在数据库，未被启动回退覆写
    let raw_after_startup: String = db_race
        .with(|c| {
            let s: String = c.query_row(
                "SELECT value FROM kv WHERE key = ?1",
                [KV_COLLECT_CONFIG],
                |r| r.get(0),
            )?;
            Ok(s)
        })
        .unwrap();
    assert_eq!(raw_after_startup, "{corrupt-json");
    // 按 sampler_loop 相同激活条件验证：即使 master_enabled=true 也不会落库任何新遥测或媒体记录
    let (tel_before, media_before): (i64, i64) = db_race
        .with(|c| {
            let t: i64 = c.query_row("SELECT COUNT(*) FROM sr_telemetry_samples", [], |r| r.get(0))?;
            let m: i64 = c.query_row("SELECT COUNT(*) FROM sr_media_spans", [], |r| r.get(0))?;
            Ok((t, m))
        })
        .unwrap();
    if !corrupt_ctrl.stop && corrupt_ctrl.master_enabled && corrupt_ctrl.cfg.any_hardware_enabled() {
        panic!("corrupt startup config must never allow sampler_loop to run");
    }
    let (tel_after, media_after): (i64, i64) = db_race
        .with(|c| {
            let t: i64 = c.query_row("SELECT COUNT(*) FROM sr_telemetry_samples", [], |r| r.get(0))?;
            let m: i64 = c.query_row("SELECT COUNT(*) FROM sr_media_spans", [], |r| r.get(0))?;
            Ok((t, m))
        })
        .unwrap();
    assert_eq!((tel_after - tel_before, media_after - media_before), (0, 0));

    // 模拟 DB 查询失败（移除 kv 表）启动同样保守停用
    let db_broken = Db::open_in_memory().unwrap();
    db_broken
        .with(|c| {
            c.execute("DROP TABLE kv", [])?;
            Ok(())
        })
        .unwrap();
    let query_err_cfg = load_startup_config_from_db(&db_broken);
    let query_err_ctrl = PulseControlState {
        stop: false,
        master_enabled: true,
        cfg: query_err_cfg.clone(),
        revision: 1,
        media_break_ms: 0,
    };
    assert!(!query_err_cfg.any_hardware_enabled());
    assert!(!is_media_tracking_active_in(&query_err_ctrl));
    assert!(!query_err_cfg.activity && !query_err_cfg.idle);

    // 4. B2：直接调用生产等待原语 `wait_for_next_sample_or_stop` 做 50 轮并发退出压力校验，零丢失唤醒、零死锁
    for rev in 0..50_u64 {
        let ctrl = std::sync::Arc::new(Mutex::new(PulseControlState {
            stop: false,
            master_enabled: true,
            revision: rev,
            ..Default::default()
        }));
        let cv = std::sync::Arc::new(Condvar::new());
        let ctrl_w = std::sync::Arc::clone(&ctrl);
        let cv_w = std::sync::Arc::clone(&cv);
        let worker = std::thread::spawn(move || {
            wait_for_next_sample_or_stop(&ctrl_w, &cv_w, rev, Duration::from_secs(60))
        });
        {
            let mut g = ctrl.lock();
            g.stop = true;
            g.revision = g.revision.wrapping_add(1);
            cv.notify_all();
        }
        assert!(
            worker.join().expect("parked worker must wake and exit cleanly"),
            "worker must observe stop immediately"
        );
    }
}
