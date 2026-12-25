//! 专注计时器 SQLite 存储层：分类、规则、原子会话/分段、活动切片与近期预设。

use rusqlite::{params, Connection, OptionalExtension, Row};
use uuid::Uuid;

use super::now_ms;
use crate::error::{AppError, AppResult};
use crate::focus::model::{
    normalize_archetype, normalize_fullscreen_policy, normalize_hex_color, normalize_mode,
    normalize_rule_match_kind, normalize_verdict, FocusActivitySliceRow, FocusCategory,
    FocusCategoryInput, FocusCategoryRule, FocusCategoryRuleInput, FocusRecentPreset,
    FocusSessionRow, FocusSpanDto, DEFAULT_CATEGORY_COLOR,
};

const SLICE_MERGE_GAP_MS: i64 = 8_000;
const CAT_COLS: &str = "id, parent_id, name, icon, color, archetype, default_mode, default_duration_ms, auto_pause_static_ms, audio_keeps_alive, fullscreen_policy, sort_order, builtin, archived";
const RULE_COLS: &str = "id, category_id, match_kind, pattern, verdict, priority, enabled, builtin";
const SESS_COLS: &str = "id, category_id, subcategory_id, category_name_snapshot, subcategory_name_snapshot, category_color_snapshot, task_title, mode, target_ms, status, started_at_ms, ended_at_ms, last_heartbeat_ms, auto_pause_static_ms, audio_keeps_alive, auto_pause_count, auto_complete_at_zero, override_rules_json, cached_summary_json";

type SeedRule = (&'static str, &'static str, &'static str);
type SeedSub = (&'static str, &'static str, &'static [SeedRule]);
type SeedCat = (
    &'static str, &'static str, &'static str, &'static str, &'static str,
    &'static str, i64, &'static str, i64, &'static [SeedRule], &'static [SeedSub],
);

const DEFAULT_SEEDS: &[SeedCat] = &[
    ("cat_study", "学习", "book-open", "#5856d6", "study", "countdown", 1, "auto", 10, &[], &[
        ("sub_study_read", "阅读", &[]), ("sub_study_notes", "笔记", &[]), ("sub_study_practice", "刷题", &[]),
    ]),
    ("cat_jp", "日语", "languages", "#30b0c7", "study", "countdown", 1, "auto", 20, &[], &[
        ("sub_jp_read", "阅读", &[]), ("sub_jp_vocab", "单词", &[]),
        ("sub_jp_listen", "听力", &[("domain", "bilibili.com", "aligned"), ("domain", "youtube.com", "aligned")]),
        ("sub_jp_exam", "刷题", &[]),
    ]),
    ("cat_work", "工作", "briefcase", "#007aff", "work", "countdown", 1, "auto", 30, &[], &[
        ("sub_work_code", "编码", &[]), ("sub_work_doc", "文档", &[]), ("sub_work_meet", "会议", &[]),
    ]),
    ("cat_game", "游戏", "gamepad-2", "#34c759", "game", "stopwatch", 1, "always_on_top", 40, &[
        ("app", "steam.exe", "aligned"), ("app", "genshinimpact.exe", "aligned"),
        ("app", "starrail.exe", "aligned"), ("app", "valorant.exe", "aligned"),
        ("app", "epicgameslauncher.exe", "aligned"), ("app", "wegame.exe", "aligned"),
    ], &[("sub_game_solo", "单机", &[]), ("sub_game_coop", "联机", &[])]),
    ("cat_create", "创作", "pen-tool", "#ff9500", "study", "countdown", 1, "auto", 50, &[], &[
        ("sub_create_write", "写作", &[]), ("sub_create_design", "设计", &[]),
    ]),
];

/// 首次启动时幂等写入内置专注分类与默认规则（表非空时跳过）。
pub fn ensure_default_categories(conn: &Connection) -> AppResult<()> {
    let count: i64 = conn.query_row("SELECT COUNT(*) FROM focus_categories", [], |r| r.get(0))?;
    if count > 0 {
        conn.execute(
            "UPDATE focus_categories SET auto_pause_static_ms = -1 WHERE builtin = 1 AND updated_at = created_at AND auto_pause_static_ms = 300000",
            [],
        )?;
        return Ok(());
    }
    let now = now_ms();
    let tx = conn.unchecked_transaction()?;
    let ins_cat = "INSERT INTO focus_categories (id, parent_id, name, icon, color, archetype, default_mode, default_duration_ms, auto_pause_static_ms, audio_keeps_alive, fullscreen_policy, sort_order, builtin, archived, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,1500000,-1,?8,?9,?10,1,0,?11,?11)";
    let ins_rule = "INSERT INTO focus_category_rules (category_id, match_kind, pattern, verdict, priority, enabled, builtin, created_at) VALUES (?1,?2,?3,?4,50,1,1,?5)";
    for &(id, name, icon, color, arch, mode, audio, fs, sort, rules, subs) in DEFAULT_SEEDS {
        tx.execute(ins_cat, params![id, Option::<&str>::None, name, icon, color, arch, mode, audio, fs, sort, now])?;
        for &(k, p, v) in rules { tx.execute(ins_rule, params![id, k, p, v, now])?; }
        for (i, &(sid, sname, srules)) in subs.iter().enumerate() {
            tx.execute(ins_cat, params![sid, Some(id), sname, icon, color, arch, mode, audio, fs, (i as i64 + 1) * 10, now])?;
            for &(k, p, v) in srules { tx.execute(ins_rule, params![sid, k, p, v, now])?; }
        }
    }
    tx.commit()?;
    Ok(())
}

// ───────────────────────── 分类 CRUD ─────────────────────────

fn row_to_category(r: &Row<'_>) -> rusqlite::Result<FocusCategory> {
    Ok(FocusCategory {
        id: r.get(0)?, parent_id: r.get(1)?, name: r.get(2)?, icon: r.get(3)?,
        color: r.get(4)?, archetype: r.get(5)?, default_mode: r.get(6)?,
        default_duration_ms: r.get(7)?, auto_pause_static_ms: r.get(8)?,
        audio_keeps_alive: r.get::<_, i64>(9)? != 0, fullscreen_policy: r.get(10)?,
        sort_order: r.get(11)?, builtin: r.get::<_, i64>(12)? != 0, archived: r.get::<_, i64>(13)? != 0,
    })
}

pub fn list_categories(conn: &Connection, include_archived: bool) -> AppResult<Vec<FocusCategory>> {
    let filter = if include_archived { "" } else { "WHERE archived = 0" };
    let sql = format!("SELECT {CAT_COLS} FROM focus_categories {filter} ORDER BY (parent_id IS NOT NULL) ASC, sort_order ASC, created_at ASC");
    let mut stmt = conn.prepare_cached(&sql)?;
    let rows = stmt.query_map([], row_to_category)?.collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn get_category(conn: &Connection, id: &str) -> AppResult<Option<FocusCategory>> {
    let sql = format!("SELECT {CAT_COLS} FROM focus_categories WHERE id = ?1");
    let mut stmt = conn.prepare_cached(&sql)?;
    Ok(stmt.query_row([id], row_to_category).optional()?)
}

pub fn save_category(conn: &Connection, input: &FocusCategoryInput) -> AppResult<FocusCategory> {
    let name: String = input.name.trim().chars().take(40).collect();
    if name.is_empty() { return Err(AppError::msg("分类名称不能为空")); }
    let req_id = input.id.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let existing = match req_id { Some(id) => get_category(conn, id)?, None => None };
    let id = existing.as_ref().map(|c| c.id.clone()).or_else(|| req_id.map(str::to_string))
        .unwrap_or_else(|| format!("cat_{}", Uuid::new_v4().simple()));
    let parent_id = input.parent_id.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    if parent_id.as_deref() == Some(id.as_str()) { return Err(AppError::msg("不能将分类设为自己的父分类")); }
    if parent_id.is_some() && existing.is_some() {
        let has_children: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM focus_categories WHERE parent_id = ?1)",
            [&id],
            |r| r.get::<_, i64>(0),
        )? != 0;
        if has_children {
            return Err(AppError::msg("已有小分类的大分类不能降级为小分类"));
        }
    }
    let parent = match parent_id.as_deref() {
        Some(pid) => {
            let p = get_category(conn, pid)?.ok_or_else(|| AppError::NotFound("父分类".into()))?;
            if p.parent_id.is_some() { return Err(AppError::msg("最多支持两级分类")); }
            Some(p)
        }
        None => None,
    };
    let fb = existing.as_ref().or(parent.as_ref());
    let icon = input.icon.as_deref().map(str::trim).filter(|s| !s.is_empty())
        .map(|s| s.chars().take(32).collect::<String>())
        .or_else(|| fb.map(|c| c.icon.clone())).unwrap_or_else(|| "timer".into());
    let color = input.color.as_deref().map(normalize_hex_color)
        .or_else(|| fb.map(|c| c.color.clone())).unwrap_or_else(|| DEFAULT_CATEGORY_COLOR.into());
    let arch = input.archetype.as_deref().map(normalize_archetype)
        .or_else(|| fb.map(|c| normalize_archetype(&c.archetype))).unwrap_or("study");
    let mode = input.default_mode.as_deref().map(normalize_mode)
        .or_else(|| fb.map(|c| normalize_mode(&c.default_mode))).unwrap_or("countdown");
    let dur = input.default_duration_ms.or_else(|| fb.map(|c| c.default_duration_ms)).unwrap_or(1_500_000).clamp(60_000, 14_400_000);
    let raw_st = input.auto_pause_static_ms.or_else(|| fb.map(|c| c.auto_pause_static_ms)).unwrap_or(-1);
    let static_ms = if raw_st < 0 { -1 } else if raw_st == 0 { 0 } else { raw_st.clamp(60_000, 1_800_000) };
    let audio = i64::from(input.audio_keeps_alive.or_else(|| fb.map(|c| c.audio_keeps_alive)).unwrap_or(true));
    let fs_pol = input.fullscreen_policy.as_deref().map(normalize_fullscreen_policy)
        .or_else(|| fb.map(|c| normalize_fullscreen_policy(&c.fullscreen_policy))).unwrap_or("auto");
    let archived = i64::from(input.archived.or_else(|| existing.as_ref().map(|c| c.archived)).unwrap_or(false));
    let now = now_ms();
    if existing.is_some() {
        conn.execute(
            "UPDATE focus_categories SET parent_id=?1, name=?2, icon=?3, color=?4, archetype=?5, default_mode=?6, default_duration_ms=?7, auto_pause_static_ms=?8, audio_keeps_alive=?9, fullscreen_policy=?10, archived=?11, updated_at=?12 WHERE id=?13",
            params![parent_id, name, icon, color, arch, mode, dur, static_ms, audio, fs_pol, archived, now, id],
        )?;
    } else {
        let sort: i64 = conn.query_row("SELECT COALESCE(MAX(sort_order), 0) + 10 FROM focus_categories WHERE parent_id IS ?1", params![parent_id], |r| r.get(0))?;
        conn.execute(
            "INSERT INTO focus_categories (id, parent_id, name, icon, color, archetype, default_mode, default_duration_ms, auto_pause_static_ms, audio_keeps_alive, fullscreen_policy, sort_order, builtin, archived, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,0,?13,?14,?14)",
            params![id, parent_id, name, icon, color, arch, mode, dur, static_ms, audio, fs_pol, sort, archived, now],
        )?;
    }
    get_category(conn, &id)?.ok_or_else(|| AppError::msg("保存分类后读取失败"))
}

pub fn delete_or_archive_category(conn: &Connection, id: &str, mode: &str, merge_into: Option<&str>) -> AppResult<()> {
    let cat = get_category(conn, id)?.ok_or_else(|| AppError::NotFound("分类".into()))?;
    let now = now_ms();
    let tx = conn.unchecked_transaction()?;
    tx.execute("UPDATE focus_sessions SET category_name_snapshot=COALESCE(category_name_snapshot,?1), category_color_snapshot=COALESCE(category_color_snapshot,?2) WHERE category_id=?3", params![cat.name, cat.color, id])?;
    tx.execute("UPDATE focus_sessions SET subcategory_name_snapshot=COALESCE(subcategory_name_snapshot,?1) WHERE subcategory_id=?2", params![cat.name, id])?;
    tx.execute("UPDATE focus_sessions SET subcategory_name_snapshot=COALESCE(subcategory_name_snapshot,(SELECT name FROM focus_categories WHERE id=focus_sessions.subcategory_id)) WHERE subcategory_id IN (SELECT id FROM focus_categories WHERE parent_id=?1)", [id])?;
    match mode.trim().to_ascii_lowercase().as_str() {
        "delete" => {
            tx.execute(
                "UPDATE focus_sessions SET cached_summary_json=NULL, updated_at=?1
                 WHERE category_id=?2 OR subcategory_id=?2
                    OR subcategory_id IN (SELECT id FROM focus_categories WHERE parent_id=?2)",
                params![now, id],
            )?;
            tx.execute("DELETE FROM focus_categories WHERE id=?1", [id])?;
        }
        "merge" => {
            let tid = merge_into.map(str::trim).filter(|s| !s.is_empty()).ok_or_else(|| AppError::msg("合并模式需要指定目标分类"))?;
            if tid == id { return Err(AppError::msg("不能将分类合并到自身")); }
            let target = get_category(&tx, tid)?.ok_or_else(|| AppError::NotFound("目标分类".into()))?;
            if target.parent_id.as_deref() == Some(id) {
                return Err(AppError::msg("不能将大分类合并到自己的小分类中"));
            }
            if cat.parent_id.is_none() {
                let maj = target.parent_id.as_deref().unwrap_or(target.id.as_str());
                tx.execute(
                    "UPDATE focus_sessions SET category_id=?1, cached_summary_json=NULL, updated_at=?2 WHERE category_id=?3",
                    params![maj, now, id],
                )?;
                tx.execute(
                    "UPDATE focus_sessions SET cached_summary_json=NULL, updated_at=?1
                     WHERE subcategory_id IN (SELECT id FROM focus_categories WHERE parent_id=?2)",
                    params![now, id],
                )?;
                tx.execute("UPDATE focus_categories SET parent_id=?1, updated_at=?2 WHERE parent_id=?3", params![maj, now, id])?;
            } else if let Some(ref tp) = target.parent_id {
                tx.execute(
                    "UPDATE focus_sessions SET category_id=?1, subcategory_id=?2, cached_summary_json=NULL, updated_at=?3 WHERE subcategory_id=?4",
                    params![tp, target.id, now, id],
                )?;
            } else {
                tx.execute(
                    "UPDATE focus_sessions SET category_id=?1, subcategory_id=NULL, cached_summary_json=NULL, updated_at=?2 WHERE subcategory_id=?3",
                    params![target.id, now, id],
                )?;
            }
            tx.execute("UPDATE focus_category_rules SET category_id=?1 WHERE category_id=?2", params![target.id, id])?;
            invalidate_summaries_for_category(&tx, &target.id)?;
            tx.execute("DELETE FROM focus_categories WHERE id=?1", [id])?;
        }
        _ => { tx.execute("UPDATE focus_categories SET archived=1, updated_at=?1 WHERE id=?2 OR parent_id=?2", params![now, id])?; }
    }
    tx.commit()?;
    Ok(())
}

// ───────────────────────── 规则 CRUD ─────────────────────────

fn row_to_rule(r: &Row<'_>) -> rusqlite::Result<FocusCategoryRule> {
    Ok(FocusCategoryRule {
        id: r.get(0)?, category_id: r.get(1)?, match_kind: r.get(2)?, pattern: r.get(3)?,
        verdict: r.get(4)?, priority: r.get(5)?, enabled: r.get::<_, i64>(6)? != 0, builtin: r.get::<_, i64>(7)? != 0,
    })
}

pub fn list_rules(conn: &Connection, category_id: Option<&str>) -> AppResult<Vec<FocusCategoryRule>> {
    if let Some(cid) = category_id {
        let mut stmt = conn.prepare_cached(&format!("SELECT {RULE_COLS} FROM focus_category_rules WHERE category_id=?1 ORDER BY priority ASC, id ASC"))?;
        let rows = stmt.query_map([cid], row_to_rule)?.collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    } else {
        let mut stmt = conn.prepare_cached(&format!("SELECT {RULE_COLS} FROM focus_category_rules ORDER BY category_id ASC, priority ASC, id ASC"))?;
        let rows = stmt.query_map([], row_to_rule)?.collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }
}

pub fn invalidate_summaries_for_category(conn: &Connection, category_id: &str) -> AppResult<()> {
    conn.execute(
        "UPDATE focus_sessions SET cached_summary_json=NULL
         WHERE category_id=?1 OR subcategory_id=?1
            OR subcategory_id IN (SELECT id FROM focus_categories WHERE parent_id=?1)",
        [category_id],
    )?;
    Ok(())
}

pub fn save_rule(conn: &Connection, input: &FocusCategoryRuleInput) -> AppResult<FocusCategoryRule> {
    let (cid, pat) = (input.category_id.trim(), input.pattern.trim());
    if cid.is_empty() || pat.is_empty() { return Err(AppError::msg("规则分类与匹配内容不能为空")); }
    if get_category(conn, cid)?.is_none() { return Err(AppError::NotFound("分类".into())); }
    let (kind, verdict, prio, en) = (
        normalize_rule_match_kind(&input.match_kind), normalize_verdict(&input.verdict),
        input.priority.unwrap_or(100).clamp(1, 1000), i64::from(input.enabled.unwrap_or(true)),
    );
    let old_cid: Option<String> = match input.id {
        Some(id) => conn.query_row("SELECT category_id FROM focus_category_rules WHERE id=?1", [id], |r| r.get(0)).optional()?,
        None => None,
    };
    let rule_id = if let Some(id) = input.id {
        let n = conn.execute("UPDATE focus_category_rules SET category_id=?1, match_kind=?2, pattern=?3, verdict=?4, priority=?5, enabled=?6 WHERE id=?7", params![cid, kind, pat, verdict, prio, en, id])?;
        if n == 0 { return Err(AppError::NotFound("分类规则".into())); }
        id
    } else {
        conn.execute("INSERT INTO focus_category_rules (category_id, match_kind, pattern, verdict, priority, enabled, builtin, created_at) VALUES (?1,?2,?3,?4,?5,?6,0,?7)", params![cid, kind, pat, verdict, prio, en, now_ms()])?;
        conn.last_insert_rowid()
    };
    invalidate_summaries_for_category(conn, cid)?;
    if let Some(prev_cid) = old_cid.filter(|p| p != cid) {
        invalidate_summaries_for_category(conn, &prev_cid)?;
    }
    Ok(conn.query_row(&format!("SELECT {RULE_COLS} FROM focus_category_rules WHERE id=?1"), [rule_id], row_to_rule)?)
}

pub fn delete_rule(conn: &Connection, id: i64) -> AppResult<()> {
    let cid: Option<String> = conn
        .query_row("SELECT category_id FROM focus_category_rules WHERE id=?1", [id], |r| r.get(0))
        .optional()?;
    conn.execute("DELETE FROM focus_category_rules WHERE id=?1", [id])?;
    if let Some(cid) = cid {
        invalidate_summaries_for_category(conn, &cid)?;
    }
    Ok(())
}

pub fn upsert_aligned_rule(conn: &Connection, category_id: &str, match_kind: &str, pattern: &str) -> AppResult<FocusCategoryRule> {
    let (kind, pat) = (normalize_rule_match_kind(match_kind), pattern.trim());
    let existing_id: Option<i64> = conn.query_row(
        "SELECT id FROM focus_category_rules WHERE category_id=?1 AND match_kind=?2 AND LOWER(pattern)=LOWER(?3) LIMIT 1",
        params![category_id, kind, pat], |r| r.get(0),
    ).optional()?;
    save_rule(conn, &FocusCategoryRuleInput {
        id: existing_id, category_id: category_id.into(), match_kind: kind.into(),
        pattern: pat.into(), verdict: "aligned".into(), priority: Some(20), enabled: Some(true),
    })
}

// ───────────────────────── 会话与原子分段 ─────────────────────────

fn row_to_session(r: &Row<'_>) -> rusqlite::Result<FocusSessionRow> {
    Ok(FocusSessionRow {
        id: r.get(0)?, category_id: r.get(1)?, subcategory_id: r.get(2)?,
        category_name_snapshot: r.get(3)?, subcategory_name_snapshot: r.get(4)?,
        category_color_snapshot: r.get(5)?, task_title: r.get(6)?, mode: r.get(7)?,
        target_ms: r.get(8)?, status: r.get(9)?, started_at_ms: r.get(10)?,
        ended_at_ms: r.get(11)?, last_heartbeat_ms: r.get(12)?,
        auto_pause_static_ms: r.get(13)?, audio_keeps_alive: r.get::<_, i64>(14)? != 0,
        auto_pause_count: r.get(15)?, auto_complete_at_zero: r.get::<_, i64>(16)? != 0,
        override_rules_json: r.get(17)?, cached_summary_json: r.get(18)?,
    })
}

fn row_to_span(r: &Row<'_>) -> rusqlite::Result<FocusSpanDto> {
    Ok(FocusSpanDto {
        id: r.get(0)?, kind: r.get(1)?, reason: r.get(2)?, start_ms: r.get(3)?,
        end_ms: r.get(4)?, triggered_at_ms: r.get(5)?, undo_token: r.get(6)?,
        reverted: r.get::<_, i64>(7)? != 0,
    })
}

pub fn create_session_with_span(conn: &Connection, s: &FocusSessionRow) -> AppResult<FocusSpanDto> {
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO focus_sessions (id, category_id, subcategory_id, category_name_snapshot, subcategory_name_snapshot, category_color_snapshot, task_title, mode, target_ms, status, started_at_ms, ended_at_ms, last_heartbeat_ms, auto_pause_static_ms, audio_keeps_alive, auto_pause_count, auto_complete_at_zero, override_rules_json, cached_summary_json, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?20)",
        params![
            s.id, s.category_id, s.subcategory_id, s.category_name_snapshot, s.subcategory_name_snapshot,
            s.category_color_snapshot, s.task_title, s.mode, s.target_ms, s.status, s.started_at_ms,
            s.ended_at_ms, s.last_heartbeat_ms, s.auto_pause_static_ms, i64::from(s.audio_keeps_alive),
            s.auto_pause_count, i64::from(s.auto_complete_at_zero), s.override_rules_json, s.cached_summary_json, s.started_at_ms
        ],
    )?;
    tx.execute("INSERT INTO focus_spans (session_id, kind, reason, start_ms, end_ms, triggered_at_ms, undo_token, reverted) VALUES (?1,'running',NULL,?2,NULL,NULL,NULL,0)", params![s.id, s.started_at_ms])?;
    let id = tx.last_insert_rowid();
    tx.commit()?;
    Ok(FocusSpanDto { id, kind: "running".into(), reason: None, start_ms: s.started_at_ms, end_ms: None, triggered_at_ms: None, undo_token: None, reverted: false })
}

pub fn get_active_session(conn: &Connection) -> AppResult<Option<FocusSessionRow>> {
    Ok(conn.query_row(&format!("SELECT {SESS_COLS} FROM focus_sessions WHERE status IN ('running','paused','auto_paused') ORDER BY started_at_ms DESC LIMIT 1"), [], row_to_session).optional()?)
}

pub fn get_session(conn: &Connection, id: &str) -> AppResult<Option<FocusSessionRow>> {
    Ok(conn.query_row(&format!("SELECT {SESS_COLS} FROM focus_sessions WHERE id=?1"), [id], row_to_session).optional()?)
}

pub fn list_spans(conn: &Connection, session_id: &str) -> AppResult<Vec<FocusSpanDto>> {
    let mut stmt = conn.prepare_cached("SELECT id, kind, reason, start_ms, end_ms, triggered_at_ms, undo_token, reverted FROM focus_spans WHERE session_id=?1 ORDER BY start_ms ASC, id ASC")?;
    let rows = stmt.query_map([session_id], row_to_span)?.collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn pause_open_span(
    conn: &Connection, session_id: &str, pause_kind: &str, reason: Option<&str>,
    cut_ms: i64, triggered_at_ms: Option<i64>, undo_token: Option<&str>,
) -> AppResult<FocusSpanDto> {
    let (now, is_auto) = (now_ms(), pause_kind == "auto_pause");
    let status = if is_auto { "auto_paused" } else { "paused" };
    let tx = conn.unchecked_transaction()?;
    let open_start: Option<i64> = tx.query_row(
        "SELECT start_ms FROM focus_spans WHERE session_id=?1 AND kind='running' AND end_ms IS NULL ORDER BY id DESC LIMIT 1",
        [session_id], |r| r.get(0),
    ).optional()?;
    let cut = open_start.map(|s| cut_ms.max(s)).unwrap_or(cut_ms);
    tx.execute("UPDATE focus_spans SET end_ms=MAX(start_ms,?1) WHERE session_id=?2 AND end_ms IS NULL", params![cut, session_id])?;
    tx.execute("INSERT INTO focus_spans (session_id, kind, reason, start_ms, end_ms, triggered_at_ms, undo_token, reverted) VALUES (?1,?2,?3,?4,NULL,?5,?6,0)", params![session_id, pause_kind, reason, cut, triggered_at_ms, undo_token])?;
    let id = tx.last_insert_rowid();
    tx.execute("UPDATE focus_sessions SET status=?1, last_heartbeat_ms=?2, auto_pause_count=auto_pause_count+?3, updated_at=?2 WHERE id=?4", params![status, now, i64::from(is_auto), session_id])?;
    tx.commit()?;
    Ok(FocusSpanDto { id, kind: pause_kind.into(), reason: reason.map(str::to_string), start_ms: cut, end_ms: None, triggered_at_ms, undo_token: undo_token.map(str::to_string), reverted: false })
}

pub fn resume_with_new_span(conn: &Connection, session_id: &str, at_ms: i64) -> AppResult<FocusSpanDto> {
    let tx = conn.unchecked_transaction()?;
    tx.execute("UPDATE focus_spans SET end_ms=MAX(start_ms,?1) WHERE session_id=?2 AND end_ms IS NULL", params![at_ms, session_id])?;
    tx.execute("INSERT INTO focus_spans (session_id, kind, reason, start_ms, end_ms, triggered_at_ms, undo_token, reverted) VALUES (?1,'running',NULL,?2,NULL,NULL,NULL,0)", params![session_id, at_ms])?;
    let id = tx.last_insert_rowid();
    tx.execute("UPDATE focus_sessions SET status='running', last_heartbeat_ms=?1, updated_at=?1 WHERE id=?2", params![at_ms, session_id])?;
    tx.commit()?;
    Ok(FocusSpanDto { id, kind: "running".into(), reason: None, start_ms: at_ms, end_ms: None, triggered_at_ms: None, undo_token: None, reverted: false })
}

pub fn finish_session(conn: &Connection, session_id: &str, status: &str, ended_at_ms: i64, cached_summary_json: Option<&str>) -> AppResult<()> {
    let tx = conn.unchecked_transaction()?;
    tx.execute("UPDATE focus_spans SET end_ms=MAX(start_ms,?1) WHERE session_id=?2 AND end_ms IS NULL", params![ended_at_ms, session_id])?;
    tx.execute("UPDATE focus_sessions SET status=?1, ended_at_ms=?2, last_heartbeat_ms=?2, cached_summary_json=COALESCE(?3, cached_summary_json), updated_at=?4 WHERE id=?5", params![status, ended_at_ms, cached_summary_json, now_ms(), session_id])?;
    tx.commit()?;
    Ok(())
}

pub fn delete_session(conn: &Connection, session_id: &str) -> AppResult<()> {
    conn.execute("DELETE FROM focus_sessions WHERE id=?1", [session_id])?;
    Ok(())
}

pub fn update_heartbeat(conn: &Connection, session_id: &str, at_ms: i64) -> AppResult<()> {
    conn.execute("UPDATE focus_sessions SET last_heartbeat_ms=?1, updated_at=?1 WHERE id=?2", params![at_ms, session_id])?;
    Ok(())
}

pub fn extend_target(conn: &Connection, session_id: &str, delta_ms: i64, at_ms: i64) -> AppResult<i64> {
    let cur: Option<i64> = conn.query_row("SELECT target_ms FROM focus_sessions WHERE id=?1", [session_id], |r| r.get(0)).optional()?.flatten();
    let next = cur.unwrap_or(1_500_000).saturating_add(delta_ms).clamp(60_000, 43_200_000);
    conn.execute("UPDATE focus_sessions SET mode='countdown', target_ms=?1, updated_at=?2 WHERE id=?3", params![next, at_ms, session_id])?;
    Ok(next)
}

pub fn reclassify_span(conn: &Connection, session_id: &str, span_id: i64, new_kind: &str) -> AppResult<()> {
    let kind = match new_kind.trim().to_ascii_lowercase().as_str() {
        "running" => "running", "manual_pause" => "manual_pause", "auto_pause" => "auto_pause",
        _ => return Err(AppError::msg("无效的分段类型")),
    };
    let tx = conn.unchecked_transaction()?;
    let end_ms: Option<Option<i64>> = tx
        .query_row("SELECT end_ms FROM focus_spans WHERE id=?1 AND session_id=?2", params![span_id, session_id], |r| r.get(0))
        .optional()?;
    match end_ms {
        None => return Err(AppError::NotFound("专注分段".into())),
        Some(None) => return Err(AppError::msg("进行中的分段无法重分类，请先暂停或结束")),
        Some(Some(_)) => {}
    }
    tx.execute(
        "UPDATE focus_spans SET kind=?1, reverted=CASE WHEN ?1='running' THEN 1 WHEN ?1='auto_pause' THEN 0 ELSE reverted END WHERE id=?2 AND session_id=?3",
        params![kind, span_id, session_id],
    )?;
    tx.execute(
        "UPDATE focus_sessions
         SET auto_pause_count=(SELECT COUNT(*) FROM focus_spans WHERE session_id=?1 AND kind='auto_pause' AND reverted=0),
             cached_summary_json=NULL,
             updated_at=?2
         WHERE id=?1",
        params![session_id, now_ms()],
    )?;
    tx.commit()?;
    Ok(())
}

pub fn find_session_by_undo_token(conn: &Connection, undo_token: &str) -> AppResult<Option<String>> {
    Ok(conn.query_row("SELECT session_id FROM focus_spans WHERE undo_token=?1 LIMIT 1", [undo_token], |r| r.get(0)).optional()?)
}

pub fn undo_auto_pause_tx(conn: &Connection, session_id: &str, undo_token: &str, scope: &str, at_ms: i64) -> AppResult<bool> {
    let tx = conn.unchecked_transaction()?;
    let row: Option<(i64, i64, Option<i64>, Option<i64>)> = tx.query_row(
        "SELECT id, start_ms, end_ms, triggered_at_ms FROM focus_spans WHERE session_id=?1 AND undo_token=?2 AND kind='auto_pause' AND reverted=0 LIMIT 1",
        params![session_id, undo_token], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    ).optional()?;
    let Some((span_id, start_ms, end_ms, triggered_at_ms)) = row else { return Ok(false); };
    let retro_only = scope.trim().eq_ignore_ascii_case("retro_only");
    match (retro_only, end_ms) {
        (true, None) => {
            let trig = triggered_at_ms.unwrap_or(at_ms).clamp(start_ms, at_ms);
            tx.execute("UPDATE focus_spans SET kind='running', end_ms=?1, reverted=1 WHERE id=?2", params![trig, span_id])?;
            if at_ms > trig {
                tx.execute(
                    "INSERT INTO focus_spans (session_id, kind, reason, start_ms, end_ms, triggered_at_ms, undo_token, reverted) VALUES (?1,'manual_pause','post_auto_pause',?2,?3,NULL,NULL,0)",
                    params![session_id, trig, at_ms],
                )?;
            }
            tx.execute(
                "INSERT INTO focus_spans (session_id, kind, reason, start_ms, end_ms, triggered_at_ms, undo_token, reverted) VALUES (?1,'running',NULL,?2,NULL,NULL,NULL,0)",
                params![session_id, at_ms],
            )?;
            tx.execute(
                "UPDATE focus_sessions SET status='running', last_heartbeat_ms=?1, auto_pause_count=(SELECT COUNT(*) FROM focus_spans WHERE session_id=?2 AND kind='auto_pause' AND reverted=0), cached_summary_json=NULL, updated_at=?1 WHERE id=?2",
                params![at_ms, session_id],
            )?;
        }
        (true, Some(orig_end)) => {
            let trig = triggered_at_ms.unwrap_or(orig_end).clamp(start_ms, orig_end);
            if trig < orig_end {
                tx.execute("UPDATE focus_spans SET kind='running', end_ms=?1, reverted=1 WHERE id=?2", params![trig, span_id])?;
                tx.execute(
                    "INSERT INTO focus_spans (session_id, kind, reason, start_ms, end_ms, triggered_at_ms, undo_token, reverted) VALUES (?1,'manual_pause','post_auto_pause',?2,?3,NULL,NULL,0)",
                    params![session_id, trig, orig_end],
                )?;
            } else {
                tx.execute("UPDATE focus_spans SET kind='running', reverted=1 WHERE id=?1", [span_id])?;
            }
            tx.execute(
                "UPDATE focus_sessions SET auto_pause_count=(SELECT COUNT(*) FROM focus_spans WHERE session_id=?2 AND kind='auto_pause' AND reverted=0), cached_summary_json=NULL, updated_at=?1 WHERE id=?2",
                params![at_ms, session_id],
            )?;
        }
        (false, None) => {
            tx.execute("UPDATE focus_spans SET kind='running', reverted=1 WHERE id=?1", [span_id])?;
            tx.execute(
                "UPDATE focus_sessions SET status='running', last_heartbeat_ms=?1, auto_pause_count=(SELECT COUNT(*) FROM focus_spans WHERE session_id=?2 AND kind='auto_pause' AND reverted=0), cached_summary_json=NULL, updated_at=?1 WHERE id=?2",
                params![at_ms, session_id],
            )?;
        }
        (false, Some(_)) => {
            tx.execute("UPDATE focus_spans SET kind='running', reverted=1 WHERE id=?1", [span_id])?;
            tx.execute(
                "UPDATE focus_sessions SET auto_pause_count=(SELECT COUNT(*) FROM focus_spans WHERE session_id=?2 AND kind='auto_pause' AND reverted=0), cached_summary_json=NULL, updated_at=?1 WHERE id=?2",
                params![at_ms, session_id],
            )?;
        }
    }
    tx.commit()?;
    Ok(true)
}

pub fn update_session_overrides(conn: &Connection, session_id: &str, overrides_json: &str) -> AppResult<()> {
    conn.execute("UPDATE focus_sessions SET override_rules_json=?1, cached_summary_json=NULL, updated_at=?2 WHERE id=?3", params![overrides_json, now_ms(), session_id])?;
    Ok(())
}

pub fn update_cached_summary(conn: &Connection, session_id: &str, summary_json: &str) -> AppResult<()> {
    conn.execute("UPDATE focus_sessions SET cached_summary_json=?1 WHERE id=?2", params![summary_json, session_id])?;
    Ok(())
}

pub fn list_recent_sessions(conn: &Connection, limit: usize, category_id: Option<&str>) -> AppResult<Vec<FocusSessionRow>> {
    let lim = limit.clamp(1, 200) as i64;
    if let Some(cid) = category_id.map(str::trim).filter(|s| !s.is_empty()) {
        let mut stmt = conn.prepare_cached(&format!("SELECT {SESS_COLS} FROM focus_sessions WHERE status IN ('completed','abandoned') AND (category_id=?1 OR subcategory_id=?1) ORDER BY started_at_ms DESC LIMIT ?2"))?;
        let rows = stmt.query_map(params![cid, lim], row_to_session)?.collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    } else {
        let mut stmt = conn.prepare_cached(&format!("SELECT {SESS_COLS} FROM focus_sessions WHERE status IN ('completed','abandoned') ORDER BY started_at_ms DESC LIMIT ?1"))?;
        let rows = stmt.query_map([lim], row_to_session)?.collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }
}

pub fn list_recent_presets(conn: &Connection, limit: usize) -> AppResult<Vec<FocusRecentPreset>> {
    let lim = limit.clamp(1, 30) as i64;
    let mut stmt = conn.prepare_cached(
        "SELECT s.category_id, s.subcategory_id, COALESCE(c.name, s.category_name_snapshot), COALESCE(sc.name, s.subcategory_name_snapshot), COALESCE(c.color, s.category_color_snapshot, ?1), s.task_title, s.mode, s.target_ms
         FROM focus_sessions s
         LEFT JOIN focus_categories c ON c.id=s.category_id
         LEFT JOIN focus_categories sc ON sc.id=s.subcategory_id
         WHERE s.status IN ('completed','running','paused','auto_paused')
         GROUP BY s.category_id, s.subcategory_id, s.task_title, s.mode, s.target_ms
         ORDER BY MAX(s.started_at_ms) DESC LIMIT ?2",
    )?;
    let rows = stmt.query_map(params![DEFAULT_CATEGORY_COLOR, lim], |r| Ok(FocusRecentPreset {
        category_id: r.get(0)?, subcategory_id: r.get(1)?, category_name: r.get(2)?,
        subcategory_name: r.get(3)?, category_color: r.get(4)?, task_title: r.get(5)?,
        mode: r.get(6)?, target_ms: r.get(7)?,
    }))?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

// ───────────────────────── 活动切片 ─────────────────────────

pub fn append_or_merge_activity_slice(conn: &Connection, slice: &FocusActivitySliceRow) -> AppResult<()> {
    if slice.end_ms <= slice.start_ms { return Ok(()); }
    let last: Option<(i64, i64, String, String, Option<String>, bool)> = conn.query_row(
        "SELECT id, end_ms, exe_key, subwindow_name, domain, is_private FROM focus_activity_slices WHERE session_id=?1 ORDER BY start_ms DESC, id DESC LIMIT 1",
        [&slice.session_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get::<_, i64>(5)? != 0)),
    ).optional()?;
    if let Some((lid, lend, lexe, lsub, ldom, lpriv)) = last {
        if lexe == slice.exe_key && lsub == slice.subwindow_name && ldom == slice.domain
            && lpriv == slice.is_private && slice.start_ms <= lend.saturating_add(SLICE_MERGE_GAP_MS)
        {
            conn.execute("UPDATE focus_activity_slices SET end_ms=MAX(end_ms,?1), app_id=COALESCE(app_id,?2), title_id=COALESCE(title_id,?3) WHERE id=?4", params![slice.end_ms, slice.app_id, slice.title_id, lid])?;
            return Ok(());
        }
    }
    conn.execute(
        "INSERT INTO focus_activity_slices (session_id, start_ms, end_ms, app_id, title_id, exe_key, display_name, subwindow_name, domain, is_private) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
        params![slice.session_id, slice.start_ms, slice.end_ms, slice.app_id, slice.title_id, slice.exe_key, slice.display_name, slice.subwindow_name, slice.domain, i64::from(slice.is_private)],
    )?;
    Ok(())
}

pub fn list_activity_slices(conn: &Connection, session_id: &str) -> AppResult<Vec<FocusActivitySliceRow>> {
    let mut stmt = conn.prepare_cached("SELECT session_id, start_ms, end_ms, app_id, title_id, exe_key, display_name, subwindow_name, domain, is_private FROM focus_activity_slices WHERE session_id=?1 ORDER BY start_ms ASC, id ASC")?;
    let rows = stmt.query_map([session_id], |r| Ok(FocusActivitySliceRow {
        session_id: r.get(0)?, start_ms: r.get(1)?, end_ms: r.get(2)?,
        app_id: r.get(3)?, title_id: r.get(4)?, exe_key: r.get(5)?, display_name: r.get(6)?,
        subwindow_name: r.get(7)?, domain: r.get(8)?, is_private: r.get::<_, i64>(9)? != 0,
    }))?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}
