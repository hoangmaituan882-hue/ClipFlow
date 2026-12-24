use rusqlite::params;

use crate::platform::PhysicalRect;
use crate::storage::Db;

use super::*;

#[test]
fn thread_prefs_rename_merge_and_split_roundtrip() {
    let db = Db::open_in_memory().unwrap();
    db.with(|c| {
        c.execute(
            "INSERT INTO sr_apps (id, exe_key, display_name, default_stage, privacy_mode, updated_at)
             VALUES (1, 'code.exe', 'VS Code', 'flow', 'capture', 1)",
            [],
        )?;
        let t0 = 1_760_000_000_000i64;
        c.execute(
            "INSERT INTO sr_sessions (id, start_ms, end_ms, app_id, stage, source, keystrokes, brief_glance)
             VALUES (10, ?1, ?2, 1, 'flow', 'auto', 100, 0)",
            params![t0, t0 + 600_000],
        )?;
        let meta = serialize_frame_meta(
            Some([0.1, 0.1, 0.6, 0.7]),
            &[FrameOcrBox {
                t: "hello world rust".into(),
                b: [0.2, 0.3, 0.25, 0.04],
            }],
        );
        c.execute(
            "INSERT INTO sr_frames (id, ts_ms, session_id, app_id, rel_path, width, height, bytes, dhash_hex, ocr_text, ocr_blocks_json, kpm)
             VALUES (101, ?1, 10, 1, 'a.webp', 1280, 720, 1000, '0', 'hello world rust', ?3, 10),
                    (102, ?2, 10, 1, 'b.webp', 1280, 720, 1000, '0', 'world', NULL, 10)",
            params![t0 + 100_000, t0 + 400_000, meta],
        )?;

        rename_thread(c, "app:code.exe", "ClipFlow 开发")?;
        set_thread_category(c, "app:code.exe", "work")?;
        merge_thread(c, "site:github.com", "app:code.exe")?;

        let prefs = load_prefs(c);
        assert_eq!(
            resolve_merged_key("site:github.com", &prefs.merges),
            "app:code.exe"
        );
        assert_eq!(
            prefs.renames.get("app:code.exe").map(String::as_str),
            Some("ClipFlow 开发")
        );

        // 验证窗口裁剪坐标保留 + 延迟补识 OCR 词块合并
        merge_frame_ocr_blocks(
            c,
            101,
            &[FrameOcrBox {
                t: "ClipFlow MatchMark".into(),
                b: [0.15, 0.25, 0.3, 0.05],
            }],
        )?;
        let loaded = load_frame_meta_map(c, &[101]);
        let m101 = loaded.get(&101).unwrap();
        assert_eq!(m101.crop, Some([0.1, 0.1, 0.6, 0.7]));
        assert_eq!(find_match_rects(&m101.blocks, "matchmark").len(), 1);

        // 验证窗口归一化裁剪边界（半屏保留，全屏跳过）
        let mon = PhysicalRect::new(0, 0, 1920, 1080);
        assert!(compute_window_crop(Some(PhysicalRect::new(192, 108, 1152, 756)), mon).is_some());
        assert!(compute_window_crop(Some(PhysicalRect::new(0, 0, 1920, 1080)), mon).is_none());

        let new_id = split_moment(c, 10, t0 + 300_000)?;
        let reassigned: i64 = c.query_row(
            "SELECT session_id FROM sr_frames WHERE id = 102",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(reassigned, new_id);

        // 验证拆分后刷新 query_day 不会静默重新合并，且左右两段各自的帧绝不跨界串帧
        let dk = ms_to_day_key(t0);
        let day_after_split = query_day(c, &dk)?;
        assert_eq!(day_after_split.all_moments.len(), 2);
        assert_eq!(day_after_split.all_moments[0].id, 10);
        assert_eq!(day_after_split.all_moments[1].id, new_id);
        assert_eq!(day_after_split.all_moments[0].frame_count, 1);
        assert_eq!(day_after_split.all_moments[1].frame_count, 1);
        // 验证单日抽样预览帧序列完整且携带窗口裁剪坐标
        let left_samples = day_after_split.moment_frames.get(&10).unwrap();
        assert_eq!(left_samples.len(), 1);
        assert_eq!(left_samples[0].id, 101);
        assert_eq!(left_samples[0].window_crop, Some([0.1, 0.1, 0.6, 0.7]));
        assert!(left_samples[0].ocr_text.is_empty());
        // 验证列表页剥离 ocr_text，而详情页保留完整 ocr_text
        assert!(day_after_split.all_moments[0]
            .cover
            .as_ref()
            .unwrap()
            .ocr_text
            .is_empty());
        let detail_left = query_moment_detail(c, &dk, 10)?;
        assert_eq!(detail_left.frames.len(), 1);
        assert_eq!(detail_left.frames[0].id, 101);
        assert!(detail_left.frames[0].ocr_text.contains("hello world"));

        // 模拟多会话合并后的 Moment：传入首会话 ID=10，但拆分时间戳落在后续会话 new_id 中，也应自动定位拆分
        let third_id = split_moment(c, 10, t0 + 450_000)?;
        assert_ne!(third_id, new_id);
        let day_three = query_day(c, &dk)?;
        assert_eq!(day_three.all_moments.len(), 3);

        // 验证 Resume 唤回浮层将当前正在用的应用置底并标记 is_current=true
        c.execute(
            "INSERT INTO sr_apps (id, exe_key, display_name, default_stage, privacy_mode, updated_at)
             VALUES (2, 'chrome.exe', 'Chrome', 'browse', 'capture', 1)",
            [],
        )?;
        c.execute(
            "INSERT INTO sr_sessions (id, start_ms, end_ms, app_id, stage, source, keystrokes, brief_glance)
             VALUES (20, ?1, ?2, 2, 'browse', 'auto', 10, 0)",
            params![t0 + 620_000, t0 + 900_000],
        )?;
        let palette = query_resume_palette(c, &dk, Some("chrome.exe"))?;
        assert_eq!(palette.rows.len(), 2);
        assert!(!palette.rows[0].is_current);
        assert!(palette.rows[1].is_current);
        assert!(palette.rows[1]
            .places
            .iter()
            .any(|p| p.exe_key.eq_ignore_ascii_case("chrome.exe")));

        // 验证 search 返回准确的 pending_ocr_count
        c.execute(
            "INSERT INTO sr_frames (id, ts_ms, session_id, app_id, rel_path, width, height, bytes, dhash_hex, ocr_text, ocr_status, kpm)
             VALUES (103, ?1, 20, 2, 'c.webp', 1280, 720, 1000, '0', '', 'pending', 0)",
            params![t0 + 700_000],
        )?;
        let empty_search = search(c, "nonexistent_term_xyz", None, 20)?;
        assert_eq!(empty_search.total, 0);
        assert_eq!(empty_search.pending_ocr_count, 1);

        // 验证删除清理 KV 残留
        cleanup_deleted_sessions(c, &[new_id, third_id])?;
        let prefs_after = load_prefs(c);
        assert!(!prefs_after.split_breaks.contains(&new_id));
        assert!(!prefs_after.split_breaks.contains(&third_id));

        // 验证同主题连续切换标签页（tracker_loop 产生的 -1ms 微重叠）能正确合并为单个 Moment，不拆成大量 0m 碎卡
        c.execute(
            "INSERT INTO sr_sessions (id, start_ms, end_ms, app_id, stage, source, keystrokes, brief_glance)
             VALUES (21, ?1, ?2, 2, 'browse', 'auto', 5, 0),
                    (22, ?3, ?4, 2, 'browse', 'auto', 5, 0)",
            params![t0 + 900_000 - 1, t0 + 920_000, t0 + 920_000 - 1, t0 + 980_000],
        )?;
        let day_merged = query_day(c, &dk)?;
        let chrome_moments: Vec<&SimpleMoment> = day_merged
            .all_moments
            .iter()
            .filter(|m| m.exe_key == "chrome.exe")
            .collect();
        assert_eq!(chrome_moments.len(), 1);
        assert_eq!(chrome_moments[0].session_ids, vec![20, 21, 22]);
        assert_eq!(chrome_moments[0].duration_ms, 360_000);
        Ok(())
    })
    .unwrap();
}

#[test]
fn all_history_pagination_title_denoising_dwell_cover_and_learning() {
    let db = Db::open_in_memory().unwrap();
    db.with(|c| {
        c.execute(
            "INSERT INTO sr_apps (id, exe_key, display_name, default_stage, privacy_mode, updated_at)
             VALUES (1, 'antigravity.exe', 'Antigravity', 'flow', 'capture', 1),
                    (2, 'msedge.exe', 'Microsoft Edge', 'browse', 'capture', 1),
                    (3, 'wechat.exe', 'WeChat', 'distract', 'capture', 1)",
            [],
        )?;
        c.execute(
            "INSERT INTO sr_title_dict (id, app_id, raw_title, subwindow_name, domain, git_repo)
             VALUES (1, 1, 'simple_mode.rs - jtieban - Antigravity', 'simple_mode.rs - jtieban - Antigravity', NULL, NULL),
                    (2, 2, '(3) yahorbarkouski/screencap 和另外 8 个页面 - 个人 - Microsoft\u{200b} Edge', '(3) yahorbarkouski/screencap 和另外 8 个页面 - 个人 - Microsoft\u{200b} Edge', 'github.com', NULL),
                    (3, 2, '新标签页 - Microsoft Edge', '新标签页', NULL, NULL)",
            [],
        )?;

        // 1. 验证窗口标题去噪（含桌面端自身截短的 `... - Antigrav...` 后缀）
        assert_eq!(
            clean_window_title_text("simple_mode.rs - jtieban - Antigravity", "Antigravity"),
            "simple_mode.rs - jtieban"
        );
        assert_eq!(
            clean_window_title_text("屏幕时间 - jtieban - Antigrav...", "Antigravity"),
            "屏幕时间 - jtieban"
        );
        assert_eq!(
            clean_window_title_text(
                "(3) yahorbarkouski/screencap 和另外 8 个页面 - 个人 - Microsoft\u{200b} Edge",
                "Microsoft Edge"
            ),
            "yahorbarkouski/screencap"
        );

        // 2. 验证 <35s 短途切屏折叠（Detour Folding）+ 最长驻留代表帧选图 + sr_segments 零成本融合
        let day3_ts = 1_765_000_000_000i64;
        let day2_ts = day3_ts - 20 * 86_400_000;
        let day1_ts = day3_ts - 45 * 86_400_000; // 45 天前（突破旧版 14/30 天上限）

        c.execute(
            "INSERT INTO sr_sessions (id, start_ms, end_ms, app_id, title_id, stage, source, keystrokes, brief_glance)
             VALUES (100, ?1, ?2, 1, 1, 'flow', 'auto', 50, 0),
                    (101, ?3, ?4, 1, 1, 'flow', 'auto', 60, 0),
                    (200, ?5, ?6, 1, 1, 'flow', 'auto', 80, 0),
                    (201, ?7, ?8, 3, NULL, 'distract', 'auto', 2, 1),
                    (202, ?9, ?10, 1, 1, 'flow', 'auto', 90, 0)",
            params![
                day1_ts,
                day1_ts + 300_000,
                day2_ts,
                day2_ts + 420_000,
                day3_ts,
                day3_ts + 300_000,
                day3_ts + 300_000,
                day3_ts + 320_000, // 20s WeChat 短暂切屏
                day3_ts + 320_000,
                day3_ts + 620_000,
            ],
        )?;

        // 在会话 200..202 中放入短暂「新标签页」帧 (5s) 与长期驻留代码帧 (260s)
        c.execute(
            "INSERT INTO sr_frames (id, ts_ms, session_id, app_id, title_id, rel_path, width, height, bytes, dhash_hex, ocr_text, kpm)
             VALUES (501, ?1, 200, 1, 3, 'transient.webp', 1280, 720, 1000, '0', '', 0),
                    (502, ?2, 200, 1, 1, 'dwell_main.webp', 1280, 720, 1000, '0', 'fn query_thread_detail', 20),
                    (503, ?3, 202, 1, 1, 'tail.webp', 1280, 720, 1000, '0', 'tail', 10)",
            params![day3_ts + 5_000, day3_ts + 10_000, day3_ts + 600_000],
        )?;

        // 写入一条已完成的 sr_segments 5min 动态归纳，验证自动注入干净标题与详细摘要
        let dk3 = ms_to_day_key(day3_ts);
        c.execute(
            "INSERT INTO sr_segments (day_key, start_ms, end_ms, status, frame_count, apps_json, titles_json, structured_json, created_at, updated_at)
             VALUES (?1, ?2, ?3, 'completed', 3, '[{\"exeKey\":\"antigravity.exe\"}]', '[]',
                     '{\"v\":2,\"title\":\"重构话题全历史分页查询\",\"overall_summary\":\"实现按活跃日游标分页与最长驻留代表帧算法。\"}', 1, 1)",
            params![dk3, day3_ts, day3_ts + 620_000],
        )?;

        let day3 = query_day(c, &dk3)?;
        let ag_moments: Vec<&SimpleMoment> = day3
            .all_moments
            .iter()
            .filter(|m| m.thread_key == "app:antigravity.exe")
            .collect();
        // 200 与 202 跨过 20s WeChat 切屏自然合为 1 个连续工作 Moment，且不重复计入 WeChat 的 20s
        assert_eq!(ag_moments.len(), 1);
        assert_eq!(ag_moments[0].session_ids, vec![200, 202]);
        assert_eq!(ag_moments[0].duration_ms, 600_000);
        assert_eq!(ag_moments[0].cover.as_ref().unwrap().id, 502);
        assert_eq!(ag_moments[0].title, "重构话题全历史分页查询");
        assert!(ag_moments[0].caption.contains("按活跃日游标分页"));

        // 3. 验证跨 45 天全历史话题详情与活跃日游标分页（每页 2 个活跃日）
        let page1 = query_thread_detail(c, "app:antigravity.exe", &dk3, 0, None, 2)?;
        assert_eq!(page1.active_day_count, 3);
        assert_eq!(page1.total_moment_count, 3);
        assert_eq!(page1.total_ms, 300_000 + 420_000 + 600_000);
        assert_eq!(page1.days.len(), 2);
        assert!(page1.has_more);
        let cursor = page1.next_before_day_key.as_deref().unwrap();

        let page2 = query_thread_detail(c, "app:antigravity.exe", &dk3, 0, Some(cursor), 2)?;
        assert_eq!(page2.days.len(), 1);
        assert!(!page2.has_more);
        assert_eq!(page2.days[0].day_key, ms_to_day_key(day1_ts));

        // 4. 验证纠偏特征记忆：把某具体 GitHub 仓库页面移动到 Antigravity 主题后，次日同页面新会话自动归入该主题
        c.execute(
            "INSERT INTO sr_sessions (id, start_ms, end_ms, app_id, title_id, stage, source, keystrokes, brief_glance)
             VALUES (300, ?1, ?2, 2, 2, 'browse', 'auto', 10, 0)",
            params![day2_ts + 500_000, day2_ts + 620_000],
        )?;
        move_moment(c, &[300], Some("app:antigravity.exe"), None)?;

        c.execute(
            "INSERT INTO sr_sessions (id, start_ms, end_ms, app_id, title_id, stage, source, keystrokes, brief_glance)
             VALUES (301, ?1, ?2, 2, 2, 'browse', 'auto', 10, 0)",
            params![day3_ts + 900_000, day3_ts + 1_020_000],
        )?;
        let day3_after_learn = query_day(c, &dk3)?;
        let learned_m = day3_after_learn
            .all_moments
            .iter()
            .find(|m| m.session_ids.contains(&301))
            .unwrap();
        assert_eq!(learned_m.thread_key, "app:antigravity.exe");
        assert_eq!(learned_m.thread_name, "Antigravity");

        Ok(())
    })
    .unwrap();
}

#[test]
fn truncated_git_repo_heals_back_to_app_thread_and_clean_title() {
    let db = Db::open_in_memory().unwrap();
    db.with(|c| {
        c.execute(
            "INSERT INTO sr_apps (id, exe_key, display_name, default_stage, privacy_mode, updated_at)
             VALUES (1, 'antigravity.exe', 'Antigravity', 'flow', 'capture', 1)",
            [],
        )?;
        c.execute(
            "INSERT INTO sr_title_dict (id, app_id, raw_title, subwindow_name, domain, git_repo)
             VALUES (4, 1, '屏幕时间 - jtieban - Antigrav...', '屏幕时间 - jtieban - Antigrav...', NULL, 'Antigrav...'),
                    (5, 1, 'Pond 仓库本地部署指南 - shyd - An...', 'Pond 仓库本地部署指南 - shyd - An...', NULL, 'An...')",
            [],
        )?;
        let ts = 1_764_000_000_000i64;
        c.execute(
            "INSERT INTO sr_sessions (id, start_ms, end_ms, app_id, title_id, stage, source, keystrokes, brief_glance)
             VALUES (99, ?1, ?2, 1, 4, 'flow', 'auto', 10, 0),
                    (100, ?3, ?4, 1, 5, 'flow', 'auto', 10, 0)",
            params![ts, ts + 120_000, ts + 900_000, ts + 1_020_000],
        )?;
        let dk = ms_to_day_key(ts);
        let day = query_day(c, &dk)?;
        assert_eq!(day.threads.len(), 1);
        assert_eq!(day.threads[0].key, "app:antigravity.exe");
        assert_eq!(day.threads[0].name, "Antigravity");

        let healed = day.all_moments.iter().find(|m| m.id == 99).unwrap();
        assert_eq!(healed.thread_key, "app:antigravity.exe");
        assert_eq!(healed.thread_name, "Antigravity");
        assert_eq!(healed.title, "屏幕时间 - jtieban");

        let detail = query_thread_detail(c, "app:antigravity.exe", &dk, 0, None, 14)?;
        assert_eq!(detail.name, "Antigravity");
        assert_eq!(detail.total_moment_count, 2);
        Ok(())
    })
    .unwrap();
}

#[test]
fn screencap_episode_merging_and_slash_workspace_clustering() {
    let db = Db::open_in_memory().unwrap();
    db.with(|c| {
        c.execute(
            "INSERT INTO sr_apps (id, exe_key, display_name, default_stage, privacy_mode, updated_at)
             VALUES (1, 't3 code (beta).exe', 'T3 Code (Beta)', 'flow', 'capture', 1),
                    (2, 'tabbit browser.exe', 'Tabbit Browser', 'browse', 'capture', 1),
                    (3, 'antigravity.exe', 'Antigravity', 'flow', 'capture', 1)",
            [],
        )?;
        // 故意让历史 sr_title_dict.git_repo = NULL，验证读取时自动识别 `<workspace> / <task>` 并剥离卡片前缀
        c.execute(
            "INSERT INTO sr_title_dict (id, app_id, raw_title, subwindow_name, domain, git_repo)
             VALUES (1, 1, 'ue5biji / 类似 Spatial 的新一代开源白板软件', 'ue5biji / 类似 Spatial 的新一代开源白板软件', NULL, NULL),
                    (2, 1, 'fushi gemini / 替换 WebView，优化多语言规范排版', 'fushi gemini / 替换 WebView，优化多语言规范排版', NULL, NULL),
                    (3, 2, '主页 / X - Tabbit', '主页 / X - Tabbit', NULL, NULL),
                    (4, 3, '屏幕时间 - jtieban - Antigrav...', '屏幕时间 - jtieban - Antigrav...', NULL, NULL)",
            [],
        )?;

        let t0 = 1_766_000_000_000i64;
        // 模拟真实多窗口穿插：
        // 1) ue5biji 6m -> 切 Tabbit 2m + Antigravity 1.5m（合计 3.5m <= 6m 桥接窗口）-> 回到 ue5biji 8m -> 应合并为 1 条 14m 动态
        // 2) 同一主题跨过 25m 软上限后（t0 + 26m 再次回到 ue5biji 6m），应自然切出第 2 条动态，避免拉成超长单卡
        // 3) 40m 后孤立的 2s Alt-Tab 闪过 ue5biji，在总时长保留的同时不作为详情页噪点卡片刷屏
        c.execute(
            "INSERT INTO sr_sessions (id, start_ms, end_ms, app_id, title_id, stage, source, keystrokes, brief_glance)
             VALUES (10, ?1, ?2, 1, 1, 'flow', 'auto', 50, 0),
                    (11, ?3, ?4, 2, 3, 'browse', 'auto', 10, 0),
                    (12, ?5, ?6, 3, 4, 'flow', 'auto', 10, 0),
                    (13, ?7, ?8, 1, 1, 'flow', 'auto', 80, 0),
                    (14, ?9, ?10, 1, 2, 'flow', 'auto', 30, 0),
                    (15, ?11, ?12, 1, 1, 'flow', 'auto', 70, 0),
                    (16, ?13, ?14, 1, 1, 'flow', 'auto', 0, 1)",
            params![
                t0,
                t0 + 6 * 60_000,
                t0 + 6 * 60_000,
                t0 + 8 * 60_000,
                t0 + 8 * 60_000,
                t0 + 9 * 60_000 + 30_000,
                t0 + 9 * 60_000 + 30_000,
                t0 + 17 * 60_000 + 30_000,
                t0 + 18 * 60_000,
                t0 + 21 * 60_000,
                t0 + 22 * 60_000,
                t0 + 28 * 60_000,
                t0 + 48 * 60_000,
                t0 + 48 * 60_000 + 2_000,
            ],
        )?;

        let dk = ms_to_day_key(t0);
        let day = query_day(c, &dk)?;

        // Tabbit 浏览器与 Edge/Chrome 一致：按站点拆主题并识别域名（`主页 / X` -> `site:x.com`，绝不误拆为 `repo:主页`）
        assert!(day.threads.iter().any(|t| t.key == "site:x.com" && t.name == "X"));
        assert!(!day.threads.iter().any(|t| t.key == "repo:主页"));

        // 验证 >10m 合并动态仍能命中 5m AI 动态总结，且缺帧回退绝不跨工作区串图（即使隔壁工作区帧距中点仅 15s）
        c.execute(
            "INSERT INTO sr_frames (id, ts_ms, session_id, app_id, title_id, rel_path, width, height, bytes, dhash_hex, ocr_text, kpm)
             VALUES (801, ?1, 14, 1, 2, 'fushi.webp', 1280, 720, 1000, '0', 'fushi', 10)",
            params![t0 + 9 * 60_000],
        )?;
        c.execute(
            "INSERT INTO sr_segments (day_key, start_ms, end_ms, status, frame_count, apps_json, titles_json, structured_json, created_at, updated_at)
             VALUES (?1, ?2, ?3, 'completed', 5, '[{\"exeKey\":\"t3 code (beta).exe\"}]', '[]',
                     '{\"v\":2,\"title\":\"白板核心布局与渲染改造\",\"overall_summary\":\"在 ue5biji 工作区推进白板原型。\"}', 1, 1)",
            params![dk, t0, t0 + 5 * 60_000],
        )?;
        let day_with_seg = query_day(c, &dk)?;
        let ue_seg = day_with_seg
            .all_moments
            .iter()
            .find(|m| m.id == 10)
            .unwrap();
        // 14m 动态跨度 17.5m，命中 5m sr_segments，且绝不借用仅隔 30s 的隔壁工作区 fushi.webp
        assert_eq!(ue_seg.title, "白板核心布局与渲染改造");
        assert!(ue_seg.cover.is_none());

        // T3 Code 拆分为独立工作区 `ue5biji` 与 `fushi gemini`
        let ue_moments: Vec<&SimpleMoment> = day
            .all_moments
            .iter()
            .filter(|m| m.thread_key == "repo:ue5biji")
            .collect();
        // 10 + 13 跨过 2 个应用（3.5m）自然合并为第 1 条（14m），15 因跨度达 28m>25m 切为第 2 条（6m），16 为 20m 后的 2s 闪过
        assert_eq!(ue_moments.len(), 3);
        assert_eq!(ue_moments[0].session_ids, vec![10, 13]);
        assert_eq!(ue_moments[0].duration_ms, 14 * 60_000);
        assert_eq!(ue_moments[0].thread_name, "ue5biji");
        assert_eq!(ue_moments[0].title, "类似 Spatial 的新一代开源白板软件");
        assert_eq!(ue_moments[1].session_ids, vec![15]);
        assert_eq!(ue_moments[1].duration_ms, 6 * 60_000);

        // DayStrip 保持真实不重叠时钟分段（10 与 13 之间仍保留 Tabbit 与 Antigravity 彩条，且都指向父级 moment_id=10）
        let strip_for_ep1: Vec<&SimpleStripSegment> =
            day.strip.iter().filter(|seg| seg.moment_id == 10).collect();
        assert_eq!(strip_for_ep1.len(), 2);

        // 详情页过滤 <5s 的 2s 闪过卡片（仅显示 2 条正式动态），同时 total_ms 完整保留那 2s
        let detail = query_thread_detail(c, "repo:ue5biji", &dk, 0, None, 14)?;
        assert_eq!(detail.name, "ue5biji");
        assert_eq!(detail.total_moment_count, 2);
        assert_eq!(detail.total_ms, 20 * 60_000 + 2_000);
        assert_eq!(detail.days[0].moments.len(), 2);

        let fushi = query_thread_detail(c, "repo:fushi gemini", &dk, 0, None, 14)?;
        assert_eq!(fushi.name, "fushi gemini");
        assert_eq!(fushi.days[0].moments[0].title, "替换 WebView，优化多语言规范排版");
        Ok(())
    })
    .unwrap();
}
