//! OCR 置信度、离线拦截与每日云端配额退还单测。

use parking_lot::Mutex;

use crate::ai;
use crate::error::AppError;
use crate::ocr::siliconflow;
use crate::screen_record::ai_health;
use crate::storage::screen_record as repo;

use super::*;


#[test]
fn siliconflow_ocr_scores_higher_than_local_and_system() {
    let sample = "屏幕时间设置\n自动录制与隐私保护\n每 5 秒截取一帧并建立全文索引";
    let sf = compute_ocr_confidence(OcrEngineTier::SiliconFlowSpecial, None, sample).unwrap();
    let paddle = compute_ocr_confidence(OcrEngineTier::Paddle, Some(0.92), sample).unwrap();
    let rapid = compute_ocr_confidence(OcrEngineTier::Rapid, Some(0.86), sample).unwrap();
    let sys = compute_ocr_confidence(OcrEngineTier::System, Some(1.0), sample).unwrap();
    assert!(sf > paddle, "sf={sf} paddle={paddle}");
    assert!(paddle > rapid, "paddle={paddle} rapid={rapid}");
    assert!(rapid > sys, "rapid={rapid} sys={sys}");
    assert!(sf >= 0.94);
}

#[test]
fn fragmented_system_ocr_receives_penalty_and_empty_is_none() {
    let clean = "这是正常完整的一行中文说明文字\n第二行也是完整的产品界面内容";
    let fragmented = "设\n置\n0\nG\n用\n中\n+\n界\n12";
    let c_clean = compute_ocr_confidence(OcrEngineTier::System, None, clean).unwrap();
    let c_frag = compute_ocr_confidence(OcrEngineTier::System, None, fragmented).unwrap();
    assert!(c_clean - c_frag >= 0.12, "clean={c_clean} frag={c_frag}");
    assert!(compute_ocr_confidence(OcrEngineTier::System, None, "   \n  ").is_none());
}

#[test]
fn local_only_and_offline_mode_block_cloud_ocr() {
    // 旧配置即使为 background_slow，未显式开启 allow_cloud_ocr 时一律禁止（B1）
    assert!(!cloud_ocr_allowed_for_cfg(false, "background_slow", false));
    assert!(!cloud_ocr_allowed_for_cfg(false, "manual", false));
    // 空字符串或未知模式即使 allow_cloud_ocr=true 也 fail-closed 拒绝（B1）
    assert!(!cloud_ocr_allowed_for_cfg(true, "", false));
    assert!(!cloud_ocr_allowed_for_cfg(true, "unknown_mode", false));
    // local_only 与 offline_mode 强制拒绝
    assert!(!cloud_ocr_allowed_for_cfg(true, "local_only", false));
    assert!(!cloud_ocr_allowed_for_cfg(true, "LOCAL_ONLY", false));
    assert!(!cloud_ocr_allowed_for_cfg(true, "background_slow", true));
    assert!(!cloud_ocr_allowed_for_cfg(true, "manual", true));
    // 仅显式授权 + 合法模式 + 在线才放行
    assert!(cloud_ocr_allowed_for_cfg(true, "background_slow", false));
    assert!(cloud_ocr_allowed_for_cfg(true, "smart_low_conf", false));
    assert!(cloud_ocr_allowed_for_cfg(true, "manual", false));
}

#[test]
fn idle_ocr_trigger_and_active_input_abort_predicates() {
    assert!(!should_trigger_idle_ocr(300_000, 0));
    assert!(!should_trigger_idle_ocr(119_999, 120));
    assert!(should_trigger_idle_ocr(120_000, 120));
    assert!(should_trigger_idle_ocr(60_000, 60));

    assert!(should_abort_idle_ocr(0));
    assert!(should_abort_idle_ocr(800));
    assert!(!should_abort_idle_ocr(2_000));
    assert!(!should_abort_idle_ocr(120_000));
}

#[test]
fn stage4_offline_pauses_custom_vlm_and_persists_daily_ocr_budget() {
    // 1. 离线态暂停全部云端/自定义 VLM 引擎且保留队列不误耗（P2-04）
    assert_eq!(
        decide_upgrade_worker_action(true, "smart_low_conf", true, "custom_vlm"),
        UpgradeWorkerAction::PauseKeepQueue
    );
    assert_eq!(
        decide_upgrade_worker_action(true, "background_slow", true, "siliconflow"),
        UpgradeWorkerAction::PauseKeepQueue
    );
    assert_eq!(
        decide_upgrade_worker_action(true, "manual", false, "custom_vlm"),
        UpgradeWorkerAction::ClearAndPause
    );
    assert_eq!(
        decide_upgrade_worker_action(true, "smart_low_conf", false, "custom_vlm"),
        UpgradeWorkerAction::Run
    );

    // 2. 日额度按请求持久化在 SQLite kv，重读/重启不重置，达上限立即拦截（P2-04 / D5）
    let db = crate::storage::Db::open_in_memory().unwrap();
    let dk = "2026-12-12";
    db.with(|c| {
        assert_eq!(get_daily_cloud_ocr_requests(c, dk), 0);
        assert_eq!(try_consume_daily_cloud_ocr_budget(c, dk, 2)?, (true, 1));
        assert_eq!(try_consume_daily_cloud_ocr_budget(c, dk, 2)?, (true, 2));
        assert_eq!(try_consume_daily_cloud_ocr_budget(c, dk, 2)?, (false, 2));
        assert_eq!(get_daily_cloud_ocr_requests(c, dk), 2);
        Ok(())
    })
    .unwrap();
}

#[test]
fn stage4_r2_b1_budget_refund_on_revoke_offline_requeue_and_disk_persistence() {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{mpsc, Arc};

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();

    let tmp_dir = std::env::temp_dir().join(format!(
        "dato-ocr-b1-budget-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let db_path = tmp_dir.join("ocr_budget.db");
    let dk = "2026-12-12";

    let db = Arc::new(crate::storage::Db::open(&db_path).unwrap());
    let frame_id: i64 = db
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
            c.execute(
                "INSERT INTO sr_frames (ts_ms, app_id, rel_path, width, height, bytes, dhash_hex, ocr_text, redactions_json, ocr_engine, ocr_confidence)
                 VALUES (1000000, ?1, 'f1.jpg', 100, 100, 1000, '00', 'hi', '[]', 'system', 0.45)",
                [app.id],
            )?;
            Ok(c.last_insert_rowid())
        })
        .unwrap();

    // 场景 1：DB 锁阻塞期间撤权/切 local_only -> 锁后复核拦截，远程调用 0 次，日额度完整退回 0（B1）
    {
        let allowed = Arc::new(AtomicBool::new(true));
        let remote_calls = Arc::new(AtomicUsize::new(0));
        let (locked_tx, locked_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let db_bg = db.clone();
        let allowed_bg = allowed.clone();

        let holder = std::thread::spawn(move || {
            db_bg
                .with(|_| {
                    locked_tx.send(()).unwrap();
                    release_rx.recv().unwrap();
                    // 在释放 DB 锁前撤权，确保调用方拿锁预留后在锁外最终复核命中撤权
                    allowed_bg.store(false, Ordering::SeqCst);
                    Ok(())
                })
                .unwrap();
        });
        locked_rx.recv().unwrap();

        let db_for_task = db.clone();
        let allowed_for_gate = allowed.clone();
        let calls_for_dispatch = remote_calls.clone();
        let release_after_first_gate = Arc::new(AtomicUsize::new(0));
        let release_tx_opt = Arc::new(parking_lot::Mutex::new(Some(release_tx)));

        let outcome = rt.block_on(verify_reserve_and_dispatch_background_ocr(
            &db_for_task,
            frame_id,
            "siliconflow",
            Some((dk, 2)),
            move || {
                let n = release_after_first_gate.fetch_add(1, Ordering::SeqCst);
                if n == 0 {
                    // 首次锁前门禁通过后释放后台持锁线程（后台线程会在解锁前把 allowed 改为 false）
                    if let Some(tx) = release_tx_opt.lock().take() {
                        let _ = tx.send(());
                    }
                }
                LiveOcrGate {
                    allowed: allowed_for_gate.load(Ordering::SeqCst),
                    offline: false,
                    primary: "siliconflow".into(),
                    target_fingerprint: "siliconflow".into(),
                }
            },
            move |_| {
                let c = calls_for_dispatch.clone();
                async move {
                    c.fetch_add(1, Ordering::SeqCst);
                    Ok::<_, AppError>(("siliconflow".to_string(), "ok".to_string(), Some(0.95)))
                }
            },
        ));
        holder.join().unwrap();

        assert!(matches!(outcome, Ok(BackgroundOcrDispatch::Skipped)));
        assert_eq!(remote_calls.load(Ordering::SeqCst), 0, "revoked auth must trigger 0 remote calls");
        let used_after_revoke = db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap();
        assert_eq!(used_after_revoke, 0, "reserved budget must be refunded when revoked");
    }

    // 场景 2：取任务/预算预留后切离线 -> 返回 PausedRequeue，零外发，额度退回 0，熔断器不计失败（B1）
    {
        let gate_calls = Arc::new(AtomicUsize::new(0));
        let remote_calls = Arc::new(AtomicUsize::new(0));
        let calls_for_dispatch = remote_calls.clone();

        let outcome = rt.block_on(verify_reserve_and_dispatch_background_ocr(
            &db,
            frame_id,
            "siliconflow",
            Some((dk, 2)),
            move || {
                let n = gate_calls.fetch_add(1, Ordering::SeqCst);
                let offline = n >= 1; // 预留后立即切离线
                LiveOcrGate {
                    allowed: !offline,
                    offline,
                    primary: "siliconflow".into(),
                    target_fingerprint: "siliconflow".into(),
                }
            },
            move |_| {
                let c = calls_for_dispatch.clone();
                async move {
                    c.fetch_add(1, Ordering::SeqCst);
                    Ok::<_, AppError>(("siliconflow".to_string(), "ok".to_string(), Some(0.95)))
                }
            },
        ));
        assert!(matches!(outcome, Ok(BackgroundOcrDispatch::PausedRequeue)));
        assert_eq!(remote_calls.load(Ordering::SeqCst), 0, "offline switch must trigger 0 remote calls");
        let used_after_offline = db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap();
        assert_eq!(used_after_offline, 0, "reserved budget must be refunded on offline pause");
        assert_eq!(
            ai_health::breaker_snapshot().consecutive_failures,
            0,
            "offline pause must not trip shared circuit breaker"
        );
    }

    // 场景 3：真实远程失败（429/timeout）各消耗 1 次持久化额度，重开磁盘库仍为 2，第 3 次在发包前被拦截（B1 / D5）
    {
        let remote_calls = Arc::new(AtomicUsize::new(0));
        for err_msg in ["HTTP 429 rate limit", "request timeout"] {
            let c_ref = remote_calls.clone();
            let res = rt.block_on(verify_reserve_and_dispatch_background_ocr(
                &db,
                frame_id,
                "siliconflow",
                Some((dk, 2)),
                || LiveOcrGate {
                    allowed: true,
                    offline: false,
                    primary: "siliconflow".into(),
                    target_fingerprint: "siliconflow".into(),
                },
                move |_| {
                    let c_ref = c_ref.clone();
                    async move {
                        c_ref.fetch_add(1, Ordering::SeqCst);
                        Err::<(String, String, Option<f64>), AppError>(AppError::msg(err_msg))
                    }
                },
            ));
            assert!(res.is_err(), "remote error must propagate");
        }
        assert_eq!(remote_calls.load(Ordering::SeqCst), 2);

        // 模拟应用重启：关闭句柄后重新打开同一磁盘库
        drop(db);
        let reopened = crate::storage::Db::open(&db_path).unwrap();
        let persisted = reopened
            .with(|c| Ok(get_daily_cloud_ocr_requests(c, dk)))
            .unwrap();
        assert_eq!(persisted, 2, "persisted daily cloud OCR budget must survive DB reopen");

        // 第 3 次达到日上限，必须在发包前被跳过（零新增远程调用）
        let c_ref = remote_calls.clone();
        let third = rt.block_on(verify_reserve_and_dispatch_background_ocr(
            &reopened,
            frame_id,
            "siliconflow",
            Some((dk, 2)),
            || LiveOcrGate {
                allowed: true,
                offline: false,
                primary: "siliconflow".into(),
                target_fingerprint: "siliconflow".into(),
            },
            move |_| {
                let c_ref = c_ref.clone();
                async move {
                    c_ref.fetch_add(1, Ordering::SeqCst);
                    Ok::<_, AppError>(("siliconflow".to_string(), "ok".to_string(), Some(0.95)))
                }
            },
        ));
        assert!(matches!(third, Ok(BackgroundOcrDispatch::Skipped)));
        assert_eq!(remote_calls.load(Ordering::SeqCst), 2, "exhausted daily cap must block 3rd remote call");
    }

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[test]
fn stage4_r3_b1_real_http_per_attempt_gate_retry_budget_fingerprint_and_requeue() {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{mpsc, Arc};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();

    let tmp_dir = std::env::temp_dir().join(format!(
        "dato-ocr-r3-b1-http-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let db_path = tmp_dir.join("ocr_r3_http.db");

    let db = Arc::new(crate::storage::Db::open(&db_path).unwrap());
    let frame_id: i64 = db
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
            c.execute(
                "INSERT INTO sr_frames (ts_ms, app_id, rel_path, width, height, bytes, dhash_hex, ocr_text, redactions_json, ocr_engine, ocr_confidence)
                 VALUES (1000000, ?1, 'f1.jpg', 100, 100, 1000, '00', 'hi', '[]', 'system', 0.45)",
                [app.id],
            )?;
            Ok(c.last_insert_rowid())
        })
        .unwrap();

    // 构造真实本地回环 HTTP 模拟服务器（按 scripted responses 逐次响应并精确计数）
    let spawn_mock_http = |responses: Vec<(u16, String, Option<Arc<AtomicBool>>)>| -> (String, Arc<AtomicUsize>) {
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = hits.clone();
        let listener = rt.block_on(TcpListener::bind("127.0.0.1:0")).unwrap();
        let addr = listener.local_addr().unwrap();
        rt.spawn(async move {
            for (status, body, revoke_on_hit) in responses {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = [0u8; 4096];
                let _ = sock.read(&mut buf).await;
                hits_srv.fetch_add(1, Ordering::SeqCst);
                if let Some(flag) = revoke_on_hit {
                    flag.store(false, Ordering::SeqCst);
                }
                let reason = match status {
                    200 => "OK",
                    400 => "Bad Request",
                    422 => "Unprocessable Entity",
                    _ => "Error",
                };
                let content_type = if status == 200 {
                    "text/event-stream"
                } else {
                    "application/json"
                };
                let resp = format!(
                    "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.shutdown().await;
            }
        });
        (format!("http://{addr}"), hits)
    };

    let mk_anthropic_target = |base_url: &str| PreparedCloudOcrTarget::CustomAnthropic {
        canonical: "custom_vlm:prov_a/claude-vision".into(),
        target_fingerprint: format!("custom_vlm:prov_a/{base_url}/claude-vision"),
        prepared: ai::PreparedExplicitStream {
            provider: crate::settings::AiProvider {
                id: "prov_a".into(),
                name: "Anthropic Mock".into(),
                kind: "anthropic".into(),
                base_url: base_url.to_string(),
                models: vec!["claude-vision".into()],
                enabled: true,
            },
            model_name: "claude-vision".into(),
            key: Some("test-key".into()),
            client: reqwest::Client::builder().no_proxy().build().unwrap(),
        },
        img_b64: "iVBORw0KGgo=".into(),
    };

    let anthropic_ok_sse = "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"OCR OK 2026\"}}\n\ndata: {\"type\":\"message_stop\"}\n\n".to_string();

    // 1. Anthropic DB 锁阻塞期间撤权 -> HTTP 0 次、额度 0、熔断 0
    {
        let dk = "2026-12-01";
        let (base_url, hits) = spawn_mock_http(vec![(200, anthropic_ok_sse.clone(), None)]);
        let target = mk_anthropic_target(&base_url);
        let fp = target.target_fingerprint().to_string();

        let allowed = Arc::new(AtomicBool::new(true));
        let (locked_tx, locked_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let db_bg = db.clone();
        let allowed_bg = allowed.clone();
        let holder = std::thread::spawn(move || {
            db_bg
                .with(|_| {
                    locked_tx.send(()).unwrap();
                    release_rx.recv().unwrap();
                    allowed_bg.store(false, Ordering::SeqCst);
                    Ok(())
                })
                .unwrap();
        });
        locked_rx.recv().unwrap();

        let gate_calls = Arc::new(AtomicUsize::new(0));
        let release_opt = Arc::new(Mutex::new(Some(release_tx)));
        let allowed_gate = allowed.clone();
        let res = rt.block_on(execute_prepared_background_ocr_gated(
            &db,
            frame_id,
            "custom_vlm",
            target,
            Some((dk, 5)),
            move || {
                if gate_calls.fetch_add(1, Ordering::SeqCst) == 0 {
                    if let Some(tx) = release_opt.lock().take() {
                        let _ = tx.send(());
                    }
                }
                LiveOcrGate {
                    allowed: allowed_gate.load(Ordering::SeqCst),
                    offline: false,
                    primary: "custom_vlm".into(),
                    target_fingerprint: fp.clone(),
                }
            },
        ));
        holder.join().unwrap();

        assert!(matches!(res, Ok(BackgroundOcrDispatch::Skipped)));
        assert_eq!(hits.load(Ordering::SeqCst), 0);
        assert_eq!(db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap(), 0);
        assert_eq!(ai_health::breaker_snapshot().consecutive_failures, 0);
    }

    // 2. SiliconFlow 预编码完成后切离线 -> HTTP 0、额度 0，驱动真实队列更新把任务放回队头且熔断 0
    {
        let dk = "2026-12-02";
        let (base_url, hits) = spawn_mock_http(vec![(200, "{}".into(), None)]);
        let img = siliconflow::make_probe_image();
        let data_url = siliconflow::prepare_openai_compat_data_url(&img).unwrap();
        let target = PreparedCloudOcrTarget::SiliconFlow {
            canonical: "siliconflow:ocr-m".into(),
            target_fingerprint: format!("siliconflow:{base_url}/ocr-m"),
            client: reqwest::Client::builder().no_proxy().build().unwrap(),
            url: siliconflow::openai_compat_endpoint_url(&base_url),
            api_key: "sk-test".into(),
            model: "ocr-m".into(),
            data_url,
        };
        let fp = target.target_fingerprint().to_string();
        let n = Arc::new(AtomicUsize::new(0));
        let res = rt.block_on(execute_prepared_background_ocr_gated(
            &db,
            frame_id,
            "siliconflow",
            target,
            Some((dk, 5)),
            move || {
                let offline = n.fetch_add(1, Ordering::SeqCst) >= 1;
                LiveOcrGate {
                    allowed: !offline,
                    offline,
                    primary: "siliconflow".into(),
                    target_fingerprint: fp.clone(),
                }
            },
        ));
        assert!(matches!(res, Ok(BackgroundOcrDispatch::PausedRequeue)));
        assert_eq!(hits.load(Ordering::SeqCst), 0);
        let used = db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap();
        assert_eq!(used, 0);

        let mut q = UpgradeQueueState::default();
        let job = UpgradeJob { frame_id, priority: 2 };
        apply_background_ocr_outcome_to_queue(
            &mut q,
            job,
            "siliconflow",
            BackgroundOcrOutcome::PausedRequeue,
            used,
        );
        assert_eq!(q.jobs.front().map(|j| j.frame_id), Some(frame_id), "offline pause must requeue job at front");
        assert_eq!(ai_health::breaker_snapshot().consecutive_failures, 0);
    }

    // 3. 同为 custom_vlm，准备后禁用服务商或移除模型（target_fingerprint 失效）-> 0 请求、0 额度
    {
        let dk = "2026-12-03";
        let (base_url, hits) = spawn_mock_http(vec![(200, "{}".into(), None)]);
        let target = PreparedCloudOcrTarget::CustomOpenAi {
            canonical: "custom_vlm:prov_a/m1".into(),
            target_fingerprint: format!("custom_vlm:prov_a/{base_url}/m1"),
            client: reqwest::Client::builder().no_proxy().build().unwrap(),
            url: siliconflow::openai_compat_endpoint_url(&base_url),
            api_key: "k".into(),
            model: "m1".into(),
            data_url: "data:image/png;base64,iVBORw0KGgo=".into(),
        };
        let res = rt.block_on(execute_prepared_background_ocr_gated(
            &db,
            frame_id,
            "custom_vlm",
            target,
            Some((dk, 5)),
            || LiveOcrGate {
                allowed: true,
                offline: false,
                primary: "custom_vlm".into(),
                // 服务商被禁用或模型被移除后指纹变为空/其他目标
                target_fingerprint: String::new(),
            },
        ));
        assert!(matches!(res, Ok(BackgroundOcrDispatch::Skipped)));
        assert_eq!(hits.load(Ordering::SeqCst), 0);
        assert_eq!(db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap(), 0);
    }

    // 4. 日额度为 1，首个 Anthropic 请求返回 400 -> 仅发 1 次 HTTP，第 2 次降级重试被日额度拦截，持久计数 = 1
    {
        let dk = "2026-12-04";
        let (base_url, hits) = spawn_mock_http(vec![
            (400, r#"{"error":{"message":"effort unsupported"}}"#.into(), None),
            (200, anthropic_ok_sse.clone(), None),
        ]);
        let target = mk_anthropic_target(&base_url);
        let fp = target.target_fingerprint().to_string();
        let res = rt.block_on(execute_prepared_background_ocr_gated(
            &db,
            frame_id,
            "custom_vlm",
            target,
            Some((dk, 1)),
            move || LiveOcrGate {
                allowed: true,
                offline: false,
                primary: "custom_vlm".into(),
                target_fingerprint: fp.clone(),
            },
        ));
        assert!(res.is_err(), "2nd fallback attempt must be blocked by daily_cap=1");
        assert_eq!(hits.load(Ordering::SeqCst), 1, "HTTP calls must be strictly 1");
        assert_eq!(db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap(), 1);
    }

    // 5. 首次请求在等待响应期间被撤权，随后返回 400 -> 严禁发出第 2 次降级重试，HTTP 总计 1 次，计数 = 1
    {
        let dk = "2026-12-05";
        let allowed = Arc::new(AtomicBool::new(true));
        let (base_url, hits) = spawn_mock_http(vec![
            (400, r#"{"error":{"message":"effort unsupported"}}"#.into(), Some(allowed.clone())),
            (200, anthropic_ok_sse.clone(), None),
        ]);
        let target = mk_anthropic_target(&base_url);
        let fp = target.target_fingerprint().to_string();
        let allowed_gate = allowed.clone();
        let res = rt.block_on(execute_prepared_background_ocr_gated(
            &db,
            frame_id,
            "custom_vlm",
            target,
            Some((dk, 5)),
            move || LiveOcrGate {
                allowed: allowed_gate.load(Ordering::SeqCst),
                offline: false,
                primary: "custom_vlm".into(),
                target_fingerprint: fp.clone(),
            },
        ));
        assert!(res.is_err(), "revoked auth before 400 retry must block 2nd upload");
        assert_eq!(hits.load(Ordering::SeqCst), 1, "total HTTP calls must be 1");
        assert_eq!(db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap(), 1);
    }

    // 6. 日额度为 2，首个请求返回 422，第 2 个成功 -> HTTP = 2，重开磁盘库持久计数仍为 2
    {
        let dk = "2026-12-06";
        let (base_url, hits) = spawn_mock_http(vec![
            (422, r#"{"error":{"message":"thinking invalid"}}"#.into(), None),
            (200, anthropic_ok_sse, None),
        ]);
        let target = mk_anthropic_target(&base_url);
        let fp = target.target_fingerprint().to_string();
        let res = rt.block_on(execute_prepared_background_ocr_gated(
            &db,
            frame_id,
            "custom_vlm",
            target,
            Some((dk, 2)),
            move || LiveOcrGate {
                allowed: true,
                offline: false,
                primary: "custom_vlm".into(),
                target_fingerprint: fp.clone(),
            },
        ));
        match res {
            Ok(BackgroundOcrDispatch::Dispatched((_, text, _))) => {
                assert_eq!(text.trim(), "OCR OK 2026");
            }
            other => panic!("expected Dispatched after 422 fallback, got {other:?}"),
        }
        assert_eq!(hits.load(Ordering::SeqCst), 2, "must count both 422 attempt and retry attempt");
        drop(db);
        let reopened = crate::storage::Db::open(&db_path).unwrap();
        assert_eq!(
            reopened.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap(),
            2,
            "persisted budget=2 must survive DB reopen"
        );
    }

    let _ = std::fs::remove_dir_all(&tmp_dir);
}
