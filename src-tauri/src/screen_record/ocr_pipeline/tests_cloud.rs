//! 云端 OCR 实时门禁、防重定向与自定义 VLM 切换单测。

use crate::ai;
use crate::ocr::siliconflow;
use crate::screen_record::ai_health;
use crate::storage::screen_record as repo;

use super::*;


#[test]
fn stage4_r4_b1a_b1b_b5a_auto_in_memory_gate_no_redirect_and_bad_request_prep() {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();

    let tmp_dir = std::env::temp_dir().join(format!(
        "dato-ocr-r4-b1-b5-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let db_path = tmp_dir.join("ocr_r4.db");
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
                 VALUES (2000000, ?1, 'f2.jpg', 100, 100, 1000, '00', 'hi', '[]', 'system', 0.40)",
                [app.id],
            )?;
            Ok(c.last_insert_rowid())
        })
        .unwrap();

    let spawn_raw_http = |responses: Vec<(u16, String, String, Option<Arc<AtomicBool>>)>| -> (String, Arc<AtomicUsize>) {
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = hits.clone();
        let listener = rt.block_on(TcpListener::bind("127.0.0.1:0")).unwrap();
        let addr = listener.local_addr().unwrap();
        rt.spawn(async move {
            for (status, extra_headers, body, revoke_flag) in responses {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = [0u8; 4096];
                let _ = sock.read(&mut buf).await;
                hits_srv.fetch_add(1, Ordering::SeqCst);
                if let Some(f) = revoke_flag {
                    f.store(false, Ordering::SeqCst);
                }
                let reason = match status {
                    200 => "OK",
                    307 => "Temporary Redirect",
                    308 => "Permanent Redirect",
                    _ => "Error",
                };
                let resp = format!(
                    "HTTP/1.1 {status} {reason}\r\n{extra_headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.shutdown().await;
            }
        });
        (format!("http://{addr}"), hits)
    };

    let openai_ok_json = r#"{"choices":[{"message":{"content":"OCR OK 2026"}}]}"#.to_string();
    let mk_auto_settings = |base_url: &str| {
        let mut s = crate::settings::Settings::default();
        s.general.offline_mode = false;
        s.screen_record.allow_cloud_ocr = true;
        s.screen_record.ocr_upgrade_mode = "smart_low_conf".into();
        s.screen_record.ocr_primary_engine = "auto".into();
        s.screen_record.ocr_siliconflow_model = "ocr-m".into();
        s.ocr.siliconflow_base_url = base_url.to_string();
        s
    };
    let mk_sf_target = |base_url: &str| PreparedCloudOcrTarget::SiliconFlow {
        canonical: "siliconflow:ocr-m".into(),
        target_fingerprint: format!("siliconflow:{base_url}/ocr-m"),
        client: crate::net::test_no_redirect_client(),
        url: siliconflow::openai_compat_endpoint_url(base_url),
        api_key: "sk-test".into(),
        model: "ocr-m".into(),
        data_url: "data:image/png;base64,iVBORw0KGgo=".into(),
    };

    // ── B1-A：默认 auto + SiliconFlow 走真实生产纯内存门禁 evaluate_live_ocr_gate_in_memory ──

    // A1：准备/门禁阶段撤权 -> HTTP 0、额度 0、熔断 0
    {
        let dk = "2026-12-20";
        let (base_url, hits) = spawn_raw_http(vec![(200, "Content-Type: application/json\r\n".into(), openai_ok_json.clone(), None)]);
        let mut s = mk_auto_settings(&base_url);
        s.screen_record.allow_cloud_ocr = false;
        let res = rt.block_on(execute_prepared_background_ocr_gated(
            &db,
            frame_id,
            "siliconflow",
            mk_sf_target(&base_url),
            Some((dk, 5)),
            || evaluate_live_ocr_gate_in_memory(&s, false, "siliconflow"),
        ));
        assert!(matches!(res, Ok(BackgroundOcrDispatch::Skipped)));
        assert_eq!(hits.load(Ordering::SeqCst), 0);
        assert_eq!(db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap(), 0);
        assert_eq!(ai_health::breaker_snapshot().consecutive_failures, 0);
    }

    // A2：auto + SiliconFlow，预算预留后切离线 -> HTTP 0、额度退回 0、原任务放回队头
    {
        let dk = "2026-12-21";
        let (base_url, hits) = spawn_raw_http(vec![(200, "Content-Type: application/json\r\n".into(), openai_ok_json.clone(), None)]);
        let s_online = mk_auto_settings(&base_url);
        let mut s_offline = s_online.clone();
        s_offline.general.offline_mode = true;
        let call_n = Arc::new(AtomicUsize::new(0));
        let res = rt.block_on(execute_prepared_background_ocr_gated(
            &db,
            frame_id,
            "siliconflow",
            mk_sf_target(&base_url),
            Some((dk, 5)),
            move || {
                if call_n.fetch_add(1, Ordering::SeqCst) == 0 {
                    evaluate_live_ocr_gate_in_memory(&s_online, false, "siliconflow")
                } else {
                    evaluate_live_ocr_gate_in_memory(&s_offline, false, "siliconflow")
                }
            },
        ));
        assert!(matches!(res, Ok(BackgroundOcrDispatch::PausedRequeue)));
        assert_eq!(hits.load(Ordering::SeqCst), 0);
        let used = db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap();
        assert_eq!(used, 0);
        let mut q = UpgradeQueueState::default();
        apply_background_ocr_outcome_to_queue(
            &mut q,
            UpgradeJob { frame_id, priority: 2 },
            "siliconflow",
            BackgroundOcrOutcome::PausedRequeue,
            used,
        );
        assert_eq!(q.jobs.front().map(|j| j.frame_id), Some(frame_id));
    }

    // A3：auto + SiliconFlow，最终检查前取消 -> HTTP 0、额度 0
    {
        let dk = "2026-12-22";
        let (base_url, hits) = spawn_raw_http(vec![(200, "Content-Type: application/json\r\n".into(), openai_ok_json.clone(), None)]);
        let s = mk_auto_settings(&base_url);
        let call_n = Arc::new(AtomicUsize::new(0));
        let res = rt.block_on(execute_prepared_background_ocr_gated(
            &db,
            frame_id,
            "siliconflow",
            mk_sf_target(&base_url),
            Some((dk, 5)),
            move || {
                let stopped = call_n.fetch_add(1, Ordering::SeqCst) >= 1;
                evaluate_live_ocr_gate_in_memory(&s, stopped, "siliconflow")
            },
        ));
        assert!(matches!(res, Ok(BackgroundOcrDispatch::Skipped)));
        assert_eq!(hits.load(Ordering::SeqCst), 0);
        assert_eq!(db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap(), 0);
    }

    // A4：auto 正常授权且目标有效 -> HTTP 1、持久计数 1
    {
        let dk = "2026-12-23";
        let (base_url, hits) = spawn_raw_http(vec![(200, "Content-Type: application/json\r\n".into(), openai_ok_json.clone(), None)]);
        let s = mk_auto_settings(&base_url);
        let res = rt.block_on(execute_prepared_background_ocr_gated(
            &db,
            frame_id,
            "siliconflow",
            mk_sf_target(&base_url),
            Some((dk, 5)),
            || evaluate_live_ocr_gate_in_memory(&s, false, "siliconflow"),
        ));
        assert!(matches!(res, Ok(BackgroundOcrDispatch::Dispatched((_, ref text, _))) if text.trim() == "OCR OK 2026"));
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        assert_eq!(db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap(), 1);
    }

    // ── B1-B：双回环监听器 A/B 验证 307/308 严禁自动重定向（覆盖 Anthropic 与 SiliconFlow/OpenAI-compat）──

    // B1：Anthropic + 307 重定向到 B（日额度 1，且响应前撤权）-> A=1、B=0、磁盘计数=1
    {
        let dk = "2026-12-24";
        let (base_b, hits_b) = spawn_raw_http(vec![(200, "Content-Type: text/event-stream\r\n".into(), "data: {\"type\":\"message_stop\"}\n\n".into(), None)]);
        let allowed = Arc::new(AtomicBool::new(true));
        let (base_a, hits_a) = spawn_raw_http(vec![(
            307,
            format!("Location: {base_b}/v1/messages\r\nContent-Type: application/json\r\n"),
            r#"{"error":{"message":"redirect"}}"#.into(),
            Some(allowed.clone()),
        )]);
        let target = PreparedCloudOcrTarget::CustomAnthropic {
            canonical: "custom_vlm:prov_a/claude-vision".into(),
            target_fingerprint: format!("custom_vlm:prov_a/{base_a}/claude-vision"),
            prepared: ai::PreparedExplicitStream {
                provider: crate::settings::AiProvider {
                    id: "prov_a".into(),
                    name: "Anthropic".into(),
                    kind: "anthropic".into(),
                    base_url: base_a.clone(),
                    models: vec!["claude-vision".into()],
                    enabled: true,
                },
                model_name: "claude-vision".into(),
                key: Some("k".into()),
                client: crate::net::test_no_redirect_client(),
            },
            img_b64: "iVBORw0KGgo=".into(),
        };
        let fp = target.target_fingerprint().to_string();
        let allowed_g = allowed.clone();
        let res = rt.block_on(execute_prepared_background_ocr_gated(
            &db,
            frame_id,
            "custom_vlm",
            target,
            Some((dk, 1)),
            move || LiveOcrGate {
                allowed: allowed_g.load(Ordering::SeqCst),
                offline: false,
                primary: "custom_vlm".into(),
                target_fingerprint: fp.clone(),
            },
        ));
        assert!(res.is_err(), "307 redirect must fail as single attempt without auto-following");
        assert_eq!(hits_a.load(Ordering::SeqCst), 1);
        assert_eq!(hits_b.load(Ordering::SeqCst), 0, "redirect target B must receive 0 requests");
        assert_eq!(db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap(), 1);
    }

    // B2：SiliconFlow/OpenAI 兼容 + 308 重定向到 B（日额度 1）-> A=1、B=0、磁盘计数=1
    {
        let dk = "2026-12-25";
        let (base_b, hits_b) = spawn_raw_http(vec![(200, "Content-Type: application/json\r\n".into(), openai_ok_json.clone(), None)]);
        let (base_a, hits_a) = spawn_raw_http(vec![(
            308,
            format!("Location: {base_b}/chat/completions\r\nContent-Type: application/json\r\n"),
            r#"{"error":{"message":"permanent redirect"}}"#.into(),
            None,
        )]);
        let s = mk_auto_settings(&base_a);
        let res = rt.block_on(execute_prepared_background_ocr_gated(
            &db,
            frame_id,
            "siliconflow",
            mk_sf_target(&base_a),
            Some((dk, 1)),
            || evaluate_live_ocr_gate_in_memory(&s, false, "siliconflow"),
        ));
        assert!(res.is_err(), "308 redirect must fail as single attempt without auto-following");
        assert_eq!(hits_a.load(Ordering::SeqCst), 1);
        assert_eq!(hits_b.load(Ordering::SeqCst), 0, "redirect target B must receive 0 requests");
        assert_eq!(db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap(), 1);
    }

    // ── B5-A：云 OCR 本地请求构造失败（错误 URL / 非 HTTP 协议 / 非法请求头）-> HTTP 0、额度 0、熔断 0 ──
    {
        let dk = "2026-12-26";
        let bad_cases = [
            ("https://bad host/v1", "sk-ok"),
            ("ftp://bad.local/v1", "sk-ok"),
            ("http://127.0.0.1:9/v1", "bad\r\nheader"),
        ];
        for (bad_url, bad_key) in bad_cases {
            // SiliconFlow / OpenAI 兼容分支
            let sf_target = PreparedCloudOcrTarget::SiliconFlow {
                canonical: "siliconflow:ocr-m".into(),
                target_fingerprint: format!("siliconflow:{bad_url}/ocr-m"),
                client: crate::net::test_no_redirect_client(),
                url: siliconflow::openai_compat_endpoint_url(bad_url),
                api_key: bad_key.into(),
                model: "ocr-m".into(),
                data_url: "data:image/png;base64,iVBORw0KGgo=".into(),
            };
            let fp = sf_target.target_fingerprint().to_string();
            let r1 = rt.block_on(execute_prepared_background_ocr_gated(
                &db,
                frame_id,
                "siliconflow",
                sf_target,
                Some((dk, 5)),
                move || LiveOcrGate {
                    allowed: true,
                    offline: false,
                    primary: "siliconflow".into(),
                    target_fingerprint: fp.clone(),
                },
            ));
            assert!(matches!(r1, Ok(BackgroundOcrDispatch::Skipped)), "bad OpenAI OCR request must skip before budget");

            // Anthropic 分支
            let ant_target = PreparedCloudOcrTarget::CustomAnthropic {
                canonical: "custom_vlm:p/m".into(),
                target_fingerprint: format!("custom_vlm:p/{bad_url}/m"),
                prepared: ai::PreparedExplicitStream {
                    provider: crate::settings::AiProvider {
                        id: "p".into(),
                        name: "A".into(),
                        kind: "anthropic".into(),
                        base_url: bad_url.into(),
                        models: vec!["m".into()],
                        enabled: true,
                    },
                    model_name: "m".into(),
                    key: Some(bad_key.into()),
                    client: crate::net::test_no_redirect_client(),
                },
                img_b64: "iVBORw0KGgo=".into(),
            };
            let fp2 = ant_target.target_fingerprint().to_string();
            let r2 = rt.block_on(execute_prepared_background_ocr_gated(
                &db,
                frame_id,
                "custom_vlm",
                ant_target,
                Some((dk, 5)),
                move || LiveOcrGate {
                    allowed: true,
                    offline: false,
                    primary: "custom_vlm".into(),
                    target_fingerprint: fp2.clone(),
                },
            ));
            assert!(matches!(r2, Ok(BackgroundOcrDispatch::Skipped)), "bad Anthropic OCR request must skip before budget");
        }
        assert_eq!(db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap(), 0);
        assert_eq!(ai_health::breaker_snapshot().consecutive_failures, 0);
    }

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[test]
fn stage4_r5_b1a_custom_vlm_switch_to_auto_blocks_upload_refunds_and_stops_retry() {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    let breaker_before = ai_health::breaker_snapshot().consecutive_failures;
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();

    let tmp_dir = std::env::temp_dir().join(format!(
        "dato-ocr-r5-b1a-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let db_path = tmp_dir.join("ocr_r5.db");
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
                 VALUES (3000000, ?1, 'f3.jpg', 100, 100, 1000, '00', 'hi', '[]', 'system', 0.40)",
                [app.id],
            )?;
            Ok(c.last_insert_rowid())
        })
        .unwrap();

    let spawn_raw_http =
        |responses: Vec<(u16, String, String, Option<Arc<AtomicBool>>)>| -> (String, Arc<AtomicUsize>) {
            let hits = Arc::new(AtomicUsize::new(0));
            let hits_srv = hits.clone();
            let listener = rt.block_on(TcpListener::bind("127.0.0.1:0")).unwrap();
            let addr = listener.local_addr().unwrap();
            rt.spawn(async move {
                for (status, extra_headers, body, flip_flag) in responses {
                    let Ok((mut sock, _)) = listener.accept().await else {
                        break;
                    };
                    let mut buf = [0u8; 4096];
                    let _ = sock.read(&mut buf).await;
                    hits_srv.fetch_add(1, Ordering::SeqCst);
                    if let Some(f) = flip_flag {
                        f.store(true, Ordering::SeqCst);
                    }
                    let reason = match status {
                        200 => "OK",
                        400 => "Bad Request",
                        _ => "Error",
                    };
                    let resp = format!(
                        "HTTP/1.1 {status} {reason}\r\n{extra_headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                    let _ = sock.shutdown().await;
                }
            });
            (format!("http://{addr}"), hits)
        };

    let mk_vlm_settings = |base_url: &str, primary_engine: &str| {
        let mut s = crate::settings::Settings::default();
        s.general.offline_mode = false;
        s.screen_record.allow_cloud_ocr = true;
        s.screen_record.ocr_upgrade_mode = "smart_low_conf".into();
        s.screen_record.ocr_primary_engine = primary_engine.into();
        // 故意保留合法的 ocr_custom_model 与 provider，验证切到 auto 后依然拦截 custom_vlm
        s.screen_record.ocr_custom_model = "prov_vlm/claude-vision".into();
        s.ai.providers.push(crate::settings::AiProvider {
            id: "prov_vlm".into(),
            name: "Anthropic".into(),
            kind: "anthropic".into(),
            base_url: base_url.to_string(),
            models: vec!["claude-vision".into()],
            enabled: true,
        });
        s
    };

    let mk_vlm_target = |base_url: &str| PreparedCloudOcrTarget::CustomAnthropic {
        canonical: "custom_vlm:prov_vlm/claude-vision".into(),
        target_fingerprint: format!("custom_vlm:prov_vlm/{base_url}/claude-vision"),
        prepared: ai::PreparedExplicitStream {
            provider: crate::settings::AiProvider {
                id: "prov_vlm".into(),
                name: "Anthropic".into(),
                kind: "anthropic".into(),
                base_url: base_url.to_string(),
                models: vec!["claude-vision".into()],
                enabled: true,
            },
            model_name: "claude-vision".into(),
            key: Some("k".into()),
            client: crate::net::test_no_redirect_client(),
        },
        img_b64: "iVBORw0KGgo=".into(),
    };

    let sse_ok = concat!(
        "event: content_block_delta\n",
        "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"OK\"}}\n\n",
        "event: message_stop\n",
        "data: {\"type\":\"message_stop\"}\n\n"
    )
    .to_string();

    // 场景 1：已准备 custom_vlm，在首次门禁前将 ocr_primary_engine 切回 auto（ocr_custom_model 仍有效）
    // -> Skipped、HTTP 0、持久化预算 0、熔断计数 0
    {
        let dk = "2026-12-27";
        let (base_url, hits) = spawn_raw_http(vec![(
            200,
            "Content-Type: text/event-stream\r\n".into(),
            sse_ok.clone(),
            None,
        )]);
        let s_auto = mk_vlm_settings(&base_url, "auto");
        let res = rt.block_on(execute_prepared_background_ocr_gated(
            &db,
            frame_id,
            "custom_vlm",
            mk_vlm_target(&base_url),
            Some((dk, 5)),
            || evaluate_live_ocr_gate_in_memory(&s_auto, false, "custom_vlm"),
        ));
        assert!(
            matches!(res, Ok(BackgroundOcrDispatch::Skipped)),
            "custom_vlm switched to auto before gate must skip, got {res:?}"
        );
        assert_eq!(hits.load(Ordering::SeqCst), 0);
        assert_eq!(db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap(), 0);
        assert_eq!(ai_health::breaker_snapshot().consecutive_failures, breaker_before);
    }

    // 场景 2：已准备 custom_vlm，DB 锁前门禁仍为 custom_vlm，预算预留后切回 auto
    // -> 退回预留额度、Skipped、HTTP 0、持久化预算 0、熔断计数 0
    {
        let dk = "2026-12-28";
        let (base_url, hits) = spawn_raw_http(vec![(
            200,
            "Content-Type: text/event-stream\r\n".into(),
            sse_ok.clone(),
            None,
        )]);
        let s_vlm = mk_vlm_settings(&base_url, "custom_vlm");
        let s_auto = mk_vlm_settings(&base_url, "auto");
        let call_n = Arc::new(AtomicUsize::new(0));
        let res = rt.block_on(execute_prepared_background_ocr_gated(
            &db,
            frame_id,
            "custom_vlm",
            mk_vlm_target(&base_url),
            Some((dk, 5)),
            move || {
                if call_n.fetch_add(1, Ordering::SeqCst) == 0 {
                    evaluate_live_ocr_gate_in_memory(&s_vlm, false, "custom_vlm")
                } else {
                    evaluate_live_ocr_gate_in_memory(&s_auto, false, "custom_vlm")
                }
            },
        ));
        assert!(
            matches!(res, Ok(BackgroundOcrDispatch::Skipped)),
            "custom_vlm switched to auto after budget reserve must refund and skip, got {res:?}"
        );
        assert_eq!(hits.load(Ordering::SeqCst), 0);
        assert_eq!(db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap(), 0);
        assert_eq!(ai_health::breaker_snapshot().consecutive_failures, breaker_before);
    }

    // 场景 3：Anthropic custom_vlm 首次 400 响应前将 ocr_primary_engine 切回 auto
    // -> 第二次降级重试被真实 evaluate_live_ocr_gate_in_memory 阻断，HTTP 仅 1 次、持久化预算 1
    {
        let dk = "2026-12-29";
        let switched_to_auto = Arc::new(AtomicBool::new(false));
        let (base_url, hits) = spawn_raw_http(vec![
            (
                400,
                "Content-Type: application/json\r\n".into(),
                r#"{"error":{"message":"unsupported effort"}}"#.into(),
                Some(switched_to_auto.clone()),
            ),
            (
                200,
                "Content-Type: text/event-stream\r\n".into(),
                sse_ok,
                None,
            ),
        ]);
        let s_vlm = mk_vlm_settings(&base_url, "custom_vlm");
        let s_auto = mk_vlm_settings(&base_url, "auto");
        let switched_g = switched_to_auto.clone();
        let res = rt.block_on(execute_prepared_background_ocr_gated(
            &db,
            frame_id,
            "custom_vlm",
            mk_vlm_target(&base_url),
            Some((dk, 5)),
            move || {
                if switched_g.load(Ordering::SeqCst) {
                    evaluate_live_ocr_gate_in_memory(&s_auto, false, "custom_vlm")
                } else {
                    evaluate_live_ocr_gate_in_memory(&s_vlm, false, "custom_vlm")
                }
            },
        ));
        assert!(
            res.is_err(),
            "second Anthropic fallback attempt must be blocked after switch to auto, got {res:?}"
        );
        assert_eq!(hits.load(Ordering::SeqCst), 1, "must not send 2nd HTTP retry after switching to auto");
        assert_eq!(db.with(|c| Ok(get_daily_cloud_ocr_requests(c, dk))).unwrap(), 1);
    }

    let _ = std::fs::remove_dir_all(&tmp_dir);
}
