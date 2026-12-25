//! 专注计时器审计专项单测：双帧静止确认、双遮罩、全局默认静态阈值继承与跨会话洞察边界校验。

use std::time::{Duration, Instant};

use chrono::{Local, TimeZone};

use crate::focus::insights::{add_segment_to_hour_buckets, build_insights_conn};
use crate::focus::model::{FocusActivitySliceRow, FocusCategoryInput, FocusSessionRow};
use crate::focus::service::resolve_static_pause_ms;
use crate::focus::stasis::{build_ignore_mask, StasisDetector, StasisEval, VisualFingerprint};
use crate::storage::{focus as repo, Db};

fn make_fp(grid: [u8; 272], bounds: (i32, i32, i32, i32), ts_ms: i64) -> VisualFingerprint {
    VisualFingerprint {
        ts_ms,
        captured_mono: Instant::now(),
        monitor_bounds: bounds,
        hash: crate::screen_record::dedupe::dhash_from_grid(&grid),
        grid,
    }
}

fn make_completed_session(
    id: &str,
    cat: Option<&str>,
    sub: Option<&str>,
    cat_snap: Option<&str>,
    sub_snap: Option<&str>,
    start: i64,
) -> FocusSessionRow {
    FocusSessionRow {
        id: id.into(),
        category_id: cat.map(str::to_string),
        subcategory_id: sub.map(str::to_string),
        category_name_snapshot: cat_snap.map(str::to_string),
        subcategory_name_snapshot: sub_snap.map(str::to_string),
        category_color_snapshot: Some("#5856d6".into()),
        task_title: String::new(),
        mode: "countdown".into(),
        target_ms: Some(1_500_000),
        status: "running".into(),
        started_at_ms: start,
        ended_at_ms: None,
        last_heartbeat_ms: start + 60_000,
        auto_pause_static_ms: 300_000,
        audio_keeps_alive: true,
        auto_pause_count: 0,
        auto_complete_at_zero: false,
        override_rules_json: "[]".into(),
        cached_summary_json: None,
    }
}

#[test]
fn stasis_detector_requires_two_matching_frames_before_verified_static() {
    let bounds = (0, 0, 1920, 1080);
    let widget = Some((1680, 20, 220, 44));
    let pill = Some((840, 0, 240, 36));
    let mut det = StasisDetector::new();

    let t0 = Instant::now();
    let wall0 = 10_000_000i64;
    let base_grid = [100u8; 272];

    // 首帧仅建立基线，尚未有第二帧确认，绝不能返回 VerifiedStatic
    let ev1 = det.apply_primary_fingerprint(
        make_fp(base_grid, bounds, wall0 + 30_000),
        30_000,
        t0 + Duration::from_secs(30),
        wall0 + 30_000,
        widget,
        pill,
    );
    assert_eq!(ev1, StasisEval::PendingBaseline);
    assert_eq!(det.current_eval(), StasisEval::PendingBaseline);

    // 第二帧仅在灵动岛药丸与小组件遮罩区域内变化 -> 判定静止并翻转为 VerifiedStatic
    let mut masked_only = base_grid;
    masked_only[8] = 240; // 顶部中央灵动岛药丸区域
    masked_only[16] = 240; // 右上角专注小组件区域
    let ev2 = det.apply_primary_fingerprint(
        make_fp(masked_only, bounds, wall0 + 45_000),
        45_000,
        t0 + Duration::from_secs(45),
        wall0 + 45_000,
        widget,
        pill,
    );
    assert!(matches!(
        ev2,
        StasisEval::VerifiedStatic { since_wall_ms, .. } if since_wall_ms == wall0
    ));

    // 第三帧未遮罩中心区发生有效变化 -> ActiveMotion 且 confirmed_static 归零回 PendingBaseline
    let mut moving = base_grid;
    for col in 4..10 {
        moving[7 * 17 + col] = 210;
    }
    let ev3 = det.apply_primary_fingerprint(
        make_fp(moving, bounds, wall0 + 60_000),
        60_000,
        t0 + Duration::from_secs(60),
        wall0 + 60_000,
        widget,
        pill,
    );
    assert_eq!(ev3, StasisEval::ActiveMotion);
    assert_eq!(det.current_eval(), StasisEval::PendingBaseline);

    // 第四帧与第三帧一致 -> 重新确认为 VerifiedStatic，锚点为第三次动作时刻
    let ev4 = det.apply_primary_fingerprint(
        make_fp(moving, bounds, wall0 + 75_000),
        75_000,
        t0 + Duration::from_secs(75),
        wall0 + 75_000,
        widget,
        pill,
    );
    assert!(matches!(
        ev4,
        StasisEval::VerifiedStatic { since_wall_ms, .. } if since_wall_ms == wall0 + 60_000
    ));

    // reset 清空状态并返回 StaticFallback（无基线）
    det.reset();
    assert_eq!(det.current_eval(), StasisEval::StaticFallback);
}

#[test]
fn build_ignore_mask_masks_both_widget_and_island_pill_rects() {
    let bounds = (0, 0, 1920, 1080);
    let widget = Some((1680, 20, 220, 44));
    let island = Some((840, 0, 240, 36));
    let mask = build_ignore_mask(bounds, widget, island);

    // 右上角小组件
    assert!(mask[15]);
    assert!(mask[16]);
    // 顶部中央灵动岛药丸
    assert!(mask[7]);
    assert!(mask[8]);
    assert!(mask[9]);
    // 左上角与正中均保持未遮罩
    assert!(!mask[0]);
    assert!(!mask[7 * 17 + 8]);
}

#[test]
fn static_pause_minus_one_inherits_global_default_and_upgrades_untouched_builtins() {
    let db = Db::open_in_memory().unwrap();
    db.with(|c| {
        repo::ensure_default_categories(c)?;
        let study = repo::get_category(c, "cat_study")?.unwrap();
        assert_eq!(study.auto_pause_static_ms, -1);

        // 模拟 Phase 1 遗留未改动的内置分类（updated_at == created_at 且 auto_pause_static_ms = 300000）
        c.execute(
            "UPDATE focus_categories SET auto_pause_static_ms = 300000 WHERE id = 'cat_study'",
            [],
        )?;
        // 模拟用户手动修改过的内置分类（updated_at > created_at），升级时必须保留用户设置
        c.execute(
            "UPDATE focus_categories SET auto_pause_static_ms = 300000, updated_at = created_at + 5000 WHERE id = 'cat_work'",
            [],
        )?;
        repo::ensure_default_categories(c)?;
        assert_eq!(repo::get_category(c, "cat_study")?.unwrap().auto_pause_static_ms, -1);
        assert_eq!(repo::get_category(c, "cat_work")?.unwrap().auto_pause_static_ms, 300_000);

        // save_category 缺省继承 -1，0 保留为关闭，正数钳制在 60s..=1800s
        let inherited = repo::save_category(
            c,
            &FocusCategoryInput { name: "自定义继承".into(), ..Default::default() },
        )?;
        assert_eq!(inherited.auto_pause_static_ms, -1);

        let disabled = repo::save_category(
            c,
            &FocusCategoryInput {
                name: "自定义关闭".into(),
                auto_pause_static_ms: Some(0),
                ..Default::default()
            },
        )?;
        assert_eq!(disabled.auto_pause_static_ms, 0);

        let clamped = repo::save_category(
            c,
            &FocusCategoryInput {
                name: "自定义钳制".into(),
                auto_pause_static_ms: Some(10_000),
                ..Default::default()
            },
        )?;
        assert_eq!(clamped.auto_pause_static_ms, 60_000);
        Ok(())
    })
    .unwrap();

    // 层级解析：input -> sub -> major -> global default
    assert_eq!(resolve_static_pause_ms(None, Some(-1), Some(-1), 600), 600_000);
    assert_eq!(resolve_static_pause_ms(None, Some(-1), Some(-1), 0), 0);
    assert_eq!(resolve_static_pause_ms(None, Some(-1), Some(0), 600), 0);
    assert_eq!(resolve_static_pause_ms(None, Some(180_000), Some(600_000), 300), 180_000);
    assert_eq!(resolve_static_pause_ms(Some(0), Some(180_000), Some(600_000), 300), 0);
    assert_eq!(resolve_static_pause_ms(Some(-1), Some(-1), Some(240_000), 300), 240_000);
}

#[test]
fn insights_uncategorized_empty_name_parent_sub_filter_absorbed_exclusion_and_hour_clamp() {
    let db = Db::open_in_memory().unwrap();
    db.with(|c| {
        repo::ensure_default_categories(c)?;
        let local_ms = |y: i32, m: u32, d: u32, h: u32, min: u32, sec: u32, ms: u32| -> i64 {
            Local
                .with_ymd_and_hms(y, m, d, h, min, sec)
                .single()
                .unwrap()
                .timestamp_millis()
                + i64::from(ms)
        };
        let t_now = local_ms(2026, 6, 15, 18, 0, 0, 0);
        let t_s1 = local_ms(2026, 6, 15, 14, 0, 0, 0);
        let t_s2 = local_ms(2026, 6, 15, 15, 0, 0, 0);

        // 1. 未分类会话（category_id=None, name_snapshot=None），含一次 3s 被吸收瞥视
        let s1 = make_completed_session("aud_uncat", None, None, None, None, t_s1);
        repo::create_session_with_span(c, &s1)?;
        repo::finish_session(c, "aud_uncat", "completed", t_s1 + 120_000, None)?;
        for (a, b, exe, disp, title, dom) in [
            (0, 40_000, "code.exe", "VS Code", "main.rs", None),
            (40_000, 43_000, "chrome.exe", "Chrome", "微博热搜 - 微博", Some("weibo.com")),
            (43_000, 120_000, "code.exe", "VS Code", "main.rs", None),
        ] {
            repo::append_or_merge_activity_slice(
                c,
                &FocusActivitySliceRow {
                    session_id: "aud_uncat".into(),
                    start_ms: t_s1 + a,
                    end_ms: t_s1 + b,
                    app_id: None,
                    title_id: None,
                    exe_key: exe.into(),
                    display_name: disp.into(),
                    subwindow_name: title.into(),
                    domain: dom.map(str::to_string),
                    is_private: false,
                },
            )?;
        }

        // 2. 仅关联子分类（category_id=None, subcategory_id='sub_jp_read'）的会话：按父大类 cat_jp 筛选也必须命中！
        let s2 = make_completed_session("aud_subonly", None, Some("sub_jp_read"), None, None, t_s2);
        repo::create_session_with_span(c, &s2)?;
        repo::finish_session(c, "aud_subonly", "completed", t_s2 + 120_000, None)?;

        let all = build_insights_conn(c, 7, None, false, false, t_now)?;
        assert_eq!(all.total_sessions, 2);
        // 3s 被吸收瞥视绝不能出现在 top_distractors
        assert!(all.top_distractors.is_empty());
        // 未分类名称必须为空字符串 ""，绝不能是 "快速专注"
        let uncat = all.category_breakdown.iter().find(|it| it.id.is_none()).unwrap();
        assert_eq!(uncat.name, "");

        // 按父大类 cat_jp 筛选必须包含 subcategory_id IN (SELECT id FROM focus_categories WHERE parent_id='cat_jp')
        let jp_only = build_insights_conn(c, 7, Some("cat_jp"), false, false, t_now)?;
        assert_eq!(jp_only.total_sessions, 1);
        assert_eq!(jp_only.total_net_focus_ms, 120_000);

        // 2 小时整点边界亚秒切分：01:59:59.500..02:00:00.500 必须精确拆分 500ms / 500ms
        let mut buckets = [0i64; 12];
        let b_start = local_ms(2026, 6, 15, 1, 59, 59, 500);
        let b_end = local_ms(2026, 6, 15, 2, 0, 0, 500);
        add_segment_to_hour_buckets(&mut buckets, b_start, b_end);
        assert_eq!(buckets[0], 500);
        assert_eq!(buckets[1], 500);
        Ok(())
    })
    .unwrap();
}
