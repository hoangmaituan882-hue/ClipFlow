//! 屏幕时间存储进阶单元测试（DST 25h、48h 并集一致性、3001 帧分页与检索回退）。

use rusqlite::params;

use super::*;
use crate::error::AppResult;
use crate::storage::Db;


#[test]
fn stage4_dst_25h_split_dominant_stage_and_natural_month_top_apps() {
    // 1. 25 小时跨度不再被硬截断为 24 小时（P2-10）
    let (ds, _) = local_day_bounds("2026-11-01").unwrap();
    let slices = split_across_local_midnights(ds, ds + 25 * 3_600_000);
    let total_span: i64 = slices.iter().map(|(a, b)| b - a).sum();
    assert_eq!(total_span, 25 * 3_600_000);

    // 2. 日/月主导阶段按累计时长最大者，而非首段；自然月 top_apps 不混入上月（P2-10 / D5）
    let db = crate::storage::Db::open_in_memory().unwrap();
    db.with(|c| {
        let app_dec = upsert_app(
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
        let app_nov = upsert_app(
            c,
            &UpsertAppParams {
                exe_key: "novonly.exe",
                display_name: "NovOnly",
                exe_path: None,
                icon_rel_path: None,
                dominant_color: None,
                default_stage: "flow",
            },
        )?;
        let (nov28, _) = local_day_bounds("2026-11-28")?;
        let (dec01, _) = local_day_bounds("2026-12-01")?;
        // 11 月 28 日的会话（落在近 30 天内，但不在 12 月自然月内）
        record_session_slice_with_merge(
            c,
            &SessionSliceInput {
                start_ms: nov28 + 3_600_000,
                end_ms: nov28 + 2 * 3_600_000,
                app_id: Some(app_nov.id),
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
        // 12 月 1 日：Chrome 先 5 分钟 browse，再 45 分钟 flow
        record_session_slice_with_merge(
            c,
            &SessionSliceInput {
                start_ms: dec01 + 9 * 3_600_000,
                end_ms: dec01 + 9 * 3_600_000 + 5 * 60_000,
                app_id: Some(app_dec.id),
                title_id: None,
                stage: "browse",
                project_id: None,
                rule_id: None,
                source: "auto",
                manual_note: None,
                keystrokes_delta: 0,
            },
            false,
        )?;
        record_session_slice_with_merge(
            c,
            &SessionSliceInput {
                start_ms: dec01 + 10 * 3_600_000,
                end_ms: dec01 + 10 * 3_600_000 + 45 * 60_000,
                app_id: Some(app_dec.id),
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

        let day_ov = query_day_overview(c, "2026-12-01")?;
        assert_eq!(day_ov.top_apps.len(), 1);
        assert_eq!(day_ov.top_apps[0].stage, "flow", "dominant stage must reflect max duration, not first segment");

        let month_ov = query_month_overview(c, 2026, 12)?;
        assert_eq!(month_ov.top_apps.len(), 1, "natural month top_apps must exclude November sessions");
        assert_eq!(month_ov.top_apps[0].exe_key, "chrome.exe");
        assert_eq!(month_ov.top_apps[0].stage, "flow");
        assert_eq!(month_ov.top_apps[0].duration_ms, 50 * 60_000);
        Ok(())
    })
    .unwrap();
}

#[test]
fn stage4_r2_b7_48h_contiguous_union_week_month_day_parity_and_over26h_reject() {
    let db = crate::storage::Db::open_in_memory().unwrap();
    db.with(|c| {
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

        // 1. 连续两整天（24h + 24h = 48h）同阶段会话在周/月并集消解后合并为单段 48h：
        //    无上限切分后必须严格满足 week/month 总计 == 每日之和 == 独立日统计 == 小时桶之和（B7）
        let (d1_s, d1_e) = local_day_bounds("2026-12-10")?;
        let (d2_s, d2_e) = local_day_bounds("2026-12-11")?;
        assert_eq!(d1_e, d2_s);
        let expected_d1 = d1_e - d1_s;
        let expected_d2 = d2_e - d2_s;
        let expected_48h = expected_d1 + expected_d2;

        c.execute(
            "INSERT INTO sr_sessions (start_ms, end_ms, app_id, stage, source, keystrokes, brief_glance)
             VALUES (?1, ?2, ?3, 'flow', 'auto', 0, 0),
                    (?4, ?5, ?3, 'flow', 'auto', 0, 0)",
            params![d1_s, d1_e, app.id, d2_s, d2_e],
        )?;

        let day1 = query_day_overview(c, "2026-12-10")?;
        let day2 = query_day_overview(c, "2026-12-11")?;
        assert_eq!(day1.totals.active_ms, expected_d1);
        assert_eq!(day2.totals.active_ms, expected_d2);

        let week = query_week_overview(c, "2026-12-11")?;
        assert_eq!(week.totals.active_ms, expected_48h, "week total must be full 48h");
        let week_days_sum: i64 = week.days.iter().map(|d| d.totals.active_ms).sum();
        assert_eq!(week_days_sum, expected_48h, "sum of week.days must equal 48h without 26h truncation");
        let week_heat_sum: i64 = week.heatmap.iter().map(|h| h.active_ms).sum();
        assert_eq!(week_heat_sum, expected_48h, "sum of week hourly heatmap must equal 48h");
        let w_d1 = week.days.iter().find(|d| d.day_key == "2026-12-10").unwrap();
        let w_d2 = week.days.iter().find(|d| d.day_key == "2026-12-11").unwrap();
        assert_eq!(w_d1.totals.active_ms, day1.totals.active_ms);
        assert_eq!(w_d2.totals.active_ms, day2.totals.active_ms);

        let month = query_month_overview(c, 2026, 12)?;
        assert_eq!(month.totals.active_ms, expected_48h, "month total must be full 48h");
        let month_days_sum: i64 = month.days.iter().map(|d| d.totals.active_ms).sum();
        assert_eq!(month_days_sum, expected_48h, "sum of month.days must equal 48h without 26h truncation");
        let m_d1 = month.days.iter().find(|d| d.day_key == "2026-12-10").unwrap();
        let m_d2 = month.days.iter().find(|d| d.day_key == "2026-12-11").unwrap();
        assert_eq!(m_d1.totals.active_ms, day1.totals.active_ms);
        assert_eq!(m_d2.totals.active_ms, day2.totals.active_ms);

        // 2. >26h 手动补录在写入前立即拒绝，绝不先裁剪已有 away 段（B7）
        let (d5_s, _) = local_day_bounds("2026-12-15")?;
        c.execute(
            "INSERT INTO sr_sessions (start_ms, end_ms, stage, source, keystrokes, brief_glance)
             VALUES (?1, ?2, 'away', 'away', 0, 0)",
            params![d5_s + 3_600_000, d5_s + 3 * 3_600_000],
        )?;
        let away_id = c.last_insert_rowid();

        let err = insert_manual_session_multi(
            c,
            &ManualSessionInput {
                start_ms: d5_s,
                end_ms: d5_s + 27 * 3_600_000,
                stage: "flow".into(),
                project_id: None,
                note: "超长补录".into(),
                manual_tag: None,
                conflict_policy: Some("keep_both".into()),
            },
        );
        assert!(err.is_err(), ">26h manual insert must be rejected before carving away");
        let away_bounds: (i64, i64) = c.query_row(
            "SELECT start_ms, end_ms FROM sr_sessions WHERE id = ?1",
            [away_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        assert_eq!(
            away_bounds,
            (d5_s + 3_600_000, d5_s + 3 * 3_600_000),
            "existing away session must remain untouched when >26h manual insert fails"
        );

        // 3. >26h 手动编辑同样在裁剪 away 前拒绝，且原手动记录与 away 均保持完整（B7）
        let man_id = insert_manual_session(
            c,
            &ManualSessionInput {
                start_ms: d5_s + 6 * 3_600_000,
                end_ms: d5_s + 7 * 3_600_000,
                stage: "flow".into(),
                project_id: None,
                note: "原始补录".into(),
                manual_tag: None,
                conflict_policy: Some("keep_both".into()),
            },
        )?;
        let upd_err = update_manual_session(
            c,
            &UpdateManualSessionInput {
                session_id: man_id,
                start_ms: Some(d5_s),
                end_ms: Some(d5_s + 27 * 3_600_000),
                stage: None,
                project_id: None,
                note: None,
                manual_tag: None,
                conflict_policy: Some("keep_both".into()),
            },
        );
        assert!(upd_err.is_err(), ">26h manual update must be rejected before carving away");
        let man_bounds: (i64, i64) = c.query_row(
            "SELECT start_ms, end_ms FROM sr_sessions WHERE id = ?1",
            [man_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        assert_eq!(man_bounds, (d5_s + 6 * 3_600_000, d5_s + 7 * 3_600_000));
        let away_after_upd: (i64, i64) = c.query_row(
            "SELECT start_ms, end_ms FROM sr_sessions WHERE id = ?1",
            [away_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        assert_eq!(away_after_upd, (d5_s + 3_600_000, d5_s + 3 * 3_600_000));
        Ok(())
    })
    .unwrap();
}

#[test]
fn stage5_p207_3001_frames_pagination_even_sampling_and_old_history_total_frames() {
    let db = Db::open_in_memory().unwrap();
    let day_key = "2026-12-10";
    let (day_start, day_end) = local_day_bounds(day_key).unwrap();
    let old_day_key = "2026-09-01";
    let (old_start, _) = local_day_bounds(old_day_key).unwrap();

    db.with(|c| {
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
        let old_app = upsert_app(
            c,
            &UpsertAppParams {
                exe_key: "legacy.exe",
                display_name: "Legacy App",
                exe_path: None,
                icon_rel_path: None,
                dominant_color: None,
                default_stage: "browse",
            },
        )?;

        // 1. 单日插入 3001 帧（含同毫秒帧），验证分页可达首尾且 0 漏行 0 重复
        let tx = c.unchecked_transaction()?;
        let mut inserted_ids = Vec::with_capacity(3001);
        for i in 0..3001i64 {
            let ts = day_start + 1_000 + (i / 2) * 10_000;
            tx.execute(
                "INSERT INTO sr_frames (ts_ms, app_id, rel_path, width, height, bytes, dhash_hex, ocr_text)
                 VALUES (?1, ?2, ?3, 100, 100, 1000, '00', '')",
                params![ts, app.id, format!("f_{i}.webp")],
            )?;
            inserted_ids.push(tx.last_insert_rowid());
        }
        // 仅在 100 天前有一帧的旧应用（month_frames=0, today_frames=0, total_frames=1）
        tx.execute(
            "INSERT INTO sr_frames (ts_ms, app_id, rel_path, width, height, bytes, dhash_hex, ocr_text)
             VALUES (?1, ?2, 'legacy_old.webp', 100, 100, 500, '00', '')",
            params![old_start + 60_000, old_app.id],
        )?;
        tx.commit()?;

        let mut paged_ids = Vec::new();
        let mut offset = 0i64;
        loop {
            let page = query_day_frames_page(c, day_key, Some(app.id), "all", false, 240, offset)?;
            assert_eq!(page.matched_count, 3001);
            paged_ids.extend(page.frames.iter().map(|f| f.id));
            offset += page.frames.len() as i64;
            if !page.has_more {
                break;
            }
            assert!(!page.frames.is_empty());
        }
        assert_eq!(paged_ids.len(), 3001, "pagination must visit all 3001 frames");
        assert_eq!(paged_ids.first().copied(), inserted_ids.first().copied());
        assert_eq!(paged_ids.last().copied(), inserted_ids.last().copied());
        let unique: std::collections::HashSet<i64> = paged_ids.iter().copied().collect();
        assert_eq!(unique.len(), 3001, "pagination must produce 0 duplicates");

        // 2. 回放 800 帧均匀采样必须包含首帧与第 3001 帧，且单调递增
        let sampled = list_frames_in_range_sampled(c, day_start, day_end, Some(app.id), 800)?;
        assert_eq!(sampled.len(), 800);
        assert_eq!(sampled.first().map(|f| f.id), inserted_ids.first().copied());
        assert_eq!(sampled.last().map(|f| f.id), inserted_ids.last().copied());
        assert!(sampled.windows(2).all(|w| (w[0].ts_ms, w[0].id) < (w[1].ts_ms, w[1].id)));

        // 3. GIF 180 帧均匀采样工具验证
        let gif_idx = evenly_sample_indices(500, 180);
        assert_eq!(gif_idx.len(), 180);
        assert_eq!(gif_idx.first().copied(), Some(0));
        assert_eq!(gif_idx.last().copied(), Some(499));
        assert!(gif_idx.windows(2).all(|w| w[0] < w[1]));

        // 4. 仅有 30 天之前历史帧的应用：total_frames 必须为 1，避免误禁用全部删除按钮
        let detail = query_app_detail(c, old_app.id, day_key, 30)?;
        assert_eq!(detail.today_frames, 0);
        assert_eq!(detail.month_frames, 0);
        assert_eq!(detail.total_frames, 1);

        // B3：验证 3001 帧详情返回的是「最近 600 帧」（第 2402–3001 帧，下标 2401..=3000）且按升序排列，默认末帧即第 3001 帧
        let active_detail = query_app_detail(c, app.id, day_key, 1)?;
        assert_eq!(active_detail.frames.len(), 600);
        assert_eq!(active_detail.frames.first().map(|f| f.id), Some(inserted_ids[2401]));
        assert_eq!(active_detail.frames.last().map(|f| f.id), Some(inserted_ids[3000]));
        assert!(active_detail
            .frames
            .windows(2)
            .all(|w| (w[0].ts_ms, w[0].id) < (w[1].ts_ms, w[1].id)));
        assert_eq!(active_detail.range_total_frames, 3001);
        assert_eq!(active_detail.total_frames, 3001);
        Ok(())
    })
    .unwrap();
}

#[test]
fn stage5_r2_b8_week_top_apps_untruncated_cross_stage_delta_and_sankey_total() {
    let db = Db::open_in_memory().unwrap();
    let end_day = "2026-12-14";
    let prev_day = "2026-12-05"; // 上一个 7 日周期（12-01..12-07）内
    let (cur_s, _) = local_day_bounds(end_day).unwrap();
    let (prev_s, _) = local_day_bounds(prev_day).unwrap();

    db.with(|c| {
        let mk_app = |exe: &str, name: &str, stage: &str| -> AppResult<i64> {
            Ok(upsert_app(
                c,
                &UpsertAppParams {
                    exe_key: exe,
                    display_name: name,
                    exe_path: None,
                    icon_rel_path: None,
                    dominant_color: None,
                    default_stage: stage,
                },
            )?
            .id)
        };

        let mut cursor = cur_s + 3_600_000;
        let add_sess = |aid: i64, start: i64, mins: i64, stage: &str| -> AppResult<i64> {
            let end = start + mins * 60_000;
            c.execute(
                "INSERT INTO sr_sessions (start_ms, end_ms, app_id, stage, source, keystrokes, brief_glance)
                 VALUES (?1, ?2, ?3, ?4, 'auto', 0, 0)",
                params![start, end, aid, stage],
            )?;
            Ok(end)
        };

        // 6 个 flow 大户（40–45m）与 6 个 browse 大户（40–45m）
        for i in 0..6i64 {
            let f_id = mk_app(&format!("flow_{i}.exe"), &format!("Flow {i}"), "flow")?;
            cursor = add_sess(f_id, cursor, 45 - i, "flow")?;
            let b_id = mk_app(&format!("browse_{i}.exe"), &format!("Browse {i}"), "browse")?;
            cursor = add_sess(b_id, cursor, 45 - i, "browse")?;
        }

        // AppCross：在 flow 排第 7（35m）、在 browse 排第 7（35m），两处均被 treemap truncate(6) 截断，
        // 但合计 70m 应稳居 top_apps 第 1 名！（B8）
        let cross_id = mk_app("cross.exe", "AppCross", "flow")?;
        cursor = add_sess(cross_id, cursor, 35, "flow")?;
        cursor = add_sess(cross_id, cursor, 35, "browse")?;

        // AppShift：上期仅 browse 60m、本期仅 flow 60m，跨分期转移但总时长不变 -> delta_ms 必须为 0（B8）
        let shift_id = mk_app("shift.exe", "AppShift", "flow")?;
        let _ = add_sess(shift_id, prev_s + 3_600_000, 60, "browse")?;
        let _ = add_sess(shift_id, cursor, 60, "flow")?;

        let wk = query_week_overview(c, end_day)?;
        // 确认 AppCross 确实被截断出 treemap 前 6，却在 top_apps 中排名第 1
        let in_treemap = wk
            .treemap
            .iter()
            .flat_map(|g| g.apps.iter())
            .any(|a| a.app_id == cross_id);
        assert!(!in_treemap, "AppCross is 7th in both stages so treemap(6) drops it");
        assert_eq!(wk.top_apps[0].app_id, cross_id);
        assert_eq!(wk.top_apps[0].duration_ms, 70 * 60_000);

        // 确认 AppShift 跨分期转移环比为 0
        let shift_row = wk
            .top_apps
            .iter()
            .find(|a| a.app_id == shift_id)
            .expect("AppShift must be in top_apps");
        assert_eq!(shift_row.duration_ms, 60 * 60_000);
        assert_eq!(shift_row.delta_ms, 0, "cross-stage transfer with identical duration must have 0 delta");

        // 确认 sankey_total_ms 为未截断全量总和（>= 已截断的 sankey_links 之和）
        let expected_total_mins: i64 = (0..6).map(|i| 2 * (45 - i)).sum::<i64>() + 70 + 60;
        assert_eq!(wk.sankey_total_ms, expected_total_mins * 60_000);
        let links_sum: i64 = wk.sankey_links.iter().map(|l| l.duration_ms).sum();
        assert!(wk.sankey_total_ms >= links_sum);
        Ok(())
    })
    .unwrap();
}

#[test]
fn sidebar_summary_single_pass_matches_stage_totals_and_projects_exactly() {
    let db = Db::open_in_memory().unwrap();
    let day_key = "2026-06-15";
    let (day_s, day_e) = local_day_bounds(day_key).unwrap();

    db.with(|c| {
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
        let proj = upsert_project(
            c,
            &UpsertProjectInput {
                id: Some("proj-alpha".into()),
                group_name: "工作".into(),
                name: "Alpha".into(),
                color: "#5856d6".into(),
                repo_patterns: vec!["alpha".into()],
            },
        )?;

        // 1) 跨前一日午夜切入的 flow 会话（应裁剪至 day_s）
        c.execute(
            "INSERT INTO sr_sessions (start_ms, end_ms, app_id, stage, project_id, source, keystrokes, brief_glance)
             VALUES (?1, ?2, ?3, 'flow', ?4, 'auto', 10, 0)",
            params![day_s - 300_000, day_s + 600_000, app.id, proj.id],
        )?;
        // 2) 与 flow 部分重叠的 create 会话（测试并集去重优先级）
        c.execute(
            "INSERT INTO sr_sessions (start_ms, end_ms, app_id, stage, project_id, source, keystrokes, brief_glance)
             VALUES (?1, ?2, ?3, 'create', NULL, 'auto', 0, 0)",
            params![day_s + 300_000, day_s + 900_000, app.id],
        )?;
        // 3) 短暂一瞥（< BRIEF_GLANCE_MS，未归属项目，不应计入 unassigned_count）
        c.execute(
            "INSERT INTO sr_sessions (start_ms, end_ms, app_id, stage, project_id, source, keystrokes, brief_glance)
             VALUES (?1, ?2, ?3, 'browse', NULL, 'auto', 0, 1)",
            params![day_s + 1_000_000, day_s + 1_000_000 + BRIEF_GLANCE_MS - 1_000, app.id],
        )?;
        // 4) 离开时段（away 计入 totals.away_ms，但不计入项目或 unassigned_count）
        c.execute(
            "INSERT INTO sr_sessions (start_ms, end_ms, app_id, stage, project_id, source, keystrokes, brief_glance)
             VALUES (?1, ?2, NULL, 'away', NULL, 'away', 0, 0)",
            params![day_s + 1_500_000, day_s + 2_100_000],
        )?;
        // 5) 跨次日午夜截断的未归类 distract 会话（应计入 unassigned_count）
        c.execute(
            "INSERT INTO sr_sessions (start_ms, end_ms, app_id, stage, project_id, source, keystrokes, brief_glance)
             VALUES (?1, ?2, ?3, 'distract', NULL, 'auto', 0, 0)",
            params![day_e - 120_000, day_e + 120_000, app.id],
        )?;
        // 6) 插入两帧测试 frame_bytes 汇总与缓存覆写
        c.execute(
            "INSERT INTO sr_frames (ts_ms, app_id, rel_path, width, height, bytes, dhash_hex, ocr_text)
             VALUES (?1, ?2, 'f1.jpg', 100, 100, 12345, '00', ''), (?3, ?2, 'f2.jpg', 100, 100, 54321, '01', '')",
            params![day_s + 10_000, app.id, day_s + 20_000],
        )?;

        let expected_totals = stage_totals_in_range(c, day_s, day_e)?;
        let uncached = query_sidebar_summary(c, day_key, Some("VS Code".into()), Some("flow".into()), true, false, false)?;
        assert_eq!(uncached.totals.flow_ms, expected_totals.flow_ms);
        assert_eq!(uncached.totals.create_ms, expected_totals.create_ms);
        assert_eq!(uncached.totals.browse_ms, expected_totals.browse_ms);
        assert_eq!(uncached.totals.distract_ms, expected_totals.distract_ms);
        assert_eq!(uncached.totals.away_ms, expected_totals.away_ms);
        assert_eq!(uncached.totals.active_ms, expected_totals.active_ms);
        assert_eq!(uncached.unassigned_count, 2); // #2 (create) + #5 (distract); #3 (< BRIEF_GLANCE_MS) & #4 (away) excluded
        assert_eq!(uncached.frame_bytes, 66_666);
        assert_eq!(uncached.projects.len(), 1);
        assert_eq!(uncached.projects[0].today_ms, 600_000);

        let cached = query_sidebar_summary_with_frame_bytes(
            c,
            day_key,
            Some("VS Code".into()),
            Some("flow".into()),
            true,
            false,
            false,
            Some(66_666),
        )?;
        assert_eq!(cached.frame_bytes, 66_666);
        assert_eq!(cached.totals.active_ms, uncached.totals.active_ms);
        assert_eq!(cached.unassigned_count, uncached.unassigned_count);
        assert_eq!(cached.projects[0].today_ms, uncached.projects[0].today_ms);
        Ok(())
    })
    .unwrap();
}

#[test]
fn search_frames_relaxed_or_and_symbol_like_fallback() {
    let db = crate::storage::Db::open_in_memory().unwrap();
    let day_key = "2026-12-20";
    let (day_s, _) = local_day_bounds(day_key).unwrap();
    db.with(|c| {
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
        let f1 = insert_frame(
            c,
            &InsertFrameParams {
                ts_ms: day_s + 60_000,
                session_id: None,
                app_id: app.id,
                title_id: None,
                rel_path: "a.jpg",
                width: 100,
                height: 100,
                bytes: 100,
                dhash_hex: "01",
                ocr_text: "灵动岛样式调整 #ff6b00",
                fts_extra: "",
                ocr_blocks_json: None,
                redactions_json: Some("[]"),
                kpm: 0,
            },
        )?;
        let _f2 = insert_frame(
            c,
            &InsertFrameParams {
                ts_ms: day_s + 120_000,
                session_id: None,
                app_id: app.id,
                title_id: None,
                rel_path: "b.jpg",
                width: 100,
                height: 100,
                bytes: 100,
                dhash_hex: "02",
                ocr_text: "普通终端输出",
                fts_extra: "",
                ocr_blocks_json: None,
                redactions_json: Some("[]"),
                kpm: 0,
            },
        )?;

        // 1. 多词口语查询（严格 AND 零命中 → 宽松 OR 命中 f1）
        let or_hits = search_frames_fts(c, "灵动岛 火星词", None, Some(day_key), false, 20)?;
        assert_eq!(or_hits.len(), 1);
        assert_eq!(or_hits[0].id, f1);

        // 2. 纯符号查询（match_query 为 None → LIKE 精确过滤，绝不误返回全部无关帧）
        let sym_hits = search_frames_fts(c, "#", None, Some(day_key), false, 20)?;
        assert_eq!(sym_hits.len(), 1);
        assert_eq!(sym_hits[0].id, f1);

        let miss_sym = search_frames_fts(c, "@@@", None, Some(day_key), false, 20)?;
        assert!(miss_sym.is_empty());

        // 3. 空查询仍按最新倒序返回两帧
        let all_hits = search_frames_fts(c, "   ", None, Some(day_key), false, 20)?;
        assert_eq!(all_hits.len(), 2);
        Ok(())
    })
    .unwrap();
}

