//! 边缘便签触发器与记忆应用存储层。
//!
//! - `note_triggers`：与便签正文中的 `@15点` / `@到13点` / `@15min` / `@番茄 25min` / `@微信` 同步，
//!   增量同步时严格保留运行中倒计时的 `fire_at_ms`、`paused`、`remaining_ms` 与已完成态，
//!   正文其他位置打字绝不重置计时。
//! - `note_known_apps`：按需抓取一次当前运行窗口后记住，支持常见中英文缩写联想，杜绝后台轮询。

use std::collections::{HashMap, HashSet};

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::now_ms;
use crate::error::AppResult;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NoteTrigger {
    pub id: String,
    pub note_id: String,
    pub token_key: String,
    pub raw_token: String,
    pub line_preview: String,
    /// `clock` | `countdown` | `pomodoro` | `app`
    pub kind: String,
    pub fire_at_ms: Option<i64>,
    pub duration_ms: Option<i64>,
    pub remaining_ms: Option<i64>,
    pub paused: bool,
    pub app_key: Option<String>,
    pub app_label: Option<String>,
    pub app_armed_after_leave: bool,
    /// `armed` | `fired` | `snoozed` | `done` | `dismissed`
    pub status: String,
    pub fired_at_ms: Option<i64>,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteTriggerSpec {
    pub token_key: String,
    pub raw_token: String,
    #[serde(default)]
    pub line_preview: String,
    /// `clock` | `countdown` | `pomodoro` | `app`
    pub kind: String,
    pub fire_at_ms: Option<i64>,
    pub duration_ms: Option<i64>,
    pub app_key: Option<String>,
    pub app_label: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KnownAppEntry {
    pub app_key: String,
    pub display_name: String,
    pub aliases: String,
    pub last_seen_at: i64,
}

fn normalize_kind(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "clock" => "clock",
        "pomodoro" => "pomodoro",
        "app" => "app",
        _ => "countdown",
    }
}

fn from_row(r: &Row<'_>) -> rusqlite::Result<NoteTrigger> {
    Ok(NoteTrigger {
        id: r.get(0)?,
        note_id: r.get(1)?,
        token_key: r.get(2)?,
        raw_token: r.get(3)?,
        line_preview: r.get(4)?,
        kind: r.get(5)?,
        fire_at_ms: r.get(6)?,
        duration_ms: r.get(7)?,
        remaining_ms: r.get(8)?,
        paused: r.get::<_, i64>(9)? != 0,
        app_key: r.get(10)?,
        app_label: r.get(11)?,
        app_armed_after_leave: r.get::<_, i64>(12)? != 0,
        status: r.get(13)?,
        fired_at_ms: r.get(14)?,
        updated_at: r.get(15)?,
    })
}

const SELECT_COLS: &str =
    "id, note_id, token_key, raw_token, line_preview, kind, fire_at_ms, duration_ms,
     remaining_ms, paused, app_key, app_label, app_armed_after_leave, status, fired_at_ms, updated_at";

pub fn list_all(conn: &Connection) -> AppResult<Vec<NoteTrigger>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {SELECT_COLS} FROM note_triggers
         WHERE note_id IN (SELECT id FROM notes WHERE status = 'active')
         ORDER BY updated_at DESC"
    ))?;
    let rows = stmt
        .query_map([], from_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn list_for_note(conn: &Connection, note_id: &str) -> AppResult<Vec<NoteTrigger>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {SELECT_COLS} FROM note_triggers WHERE note_id = ?1 ORDER BY updated_at ASC"
    ))?;
    let rows = stmt
        .query_map([note_id], from_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn get(conn: &Connection, id: &str) -> AppResult<Option<NoteTrigger>> {
    Ok(conn
        .query_row(
            &format!("SELECT {SELECT_COLS} FROM note_triggers WHERE id = ?1"),
            [id],
            from_row,
        )
        .optional()?)
}

/// 将便签正文解析出的行内触发器增量同步到数据库，并返回 `(当前列表, 是否真实写入)`：
/// - 已存在同 `(note_id, token_key)` 的触发器：保留计时进度、暂停状态与完成态，仅在文案变化时更新；
/// - 新增触发器：以 `armed` 写入（若为 `app` 且当前前台正好是该应用，则记 `app_armed_after_leave = 1`，避免刚敲完就误弹）；
/// - 正文中已删除或已勾选 `[x]` 的触发器：自动移除；
/// - 若无任何增删改则直接返回现有快照且 `mutated = false`，跳过事务与二次查询。
pub fn sync_for_note_tracked(
    conn: &mut Connection,
    note_id: &str,
    specs: &[NoteTriggerSpec],
    current_fg_app_key: Option<&str>,
) -> AppResult<(Vec<NoteTrigger>, bool)> {
    let existing = list_for_note(conn, note_id)?;
    if existing.is_empty() && specs.is_empty() {
        return Ok((Vec::new(), false));
    }

    let existing_map: HashMap<&str, &NoteTrigger> = existing
        .iter()
        .map(|t| (t.token_key.as_str(), t))
        .collect();

    // 预检是否有真实变更：无增删改时直接返回现有快照，省去 SQLite 写事务与全窗口广播
    let mut seen_keys: HashSet<&str> = HashSet::with_capacity(specs.len());
    let mut dedup_specs: Vec<(&str, &str, String, &NoteTriggerSpec)> =
        Vec::with_capacity(specs.len());
    let mut needs_write = false;

    for spec in specs {
        let key = spec.token_key.trim();
        if key.is_empty() || !seen_keys.insert(key) {
            continue;
        }
        let kind = normalize_kind(&spec.kind);
        let preview: String = spec.line_preview.trim().chars().take(120).collect();
        match existing_map.get(key) {
            Some(old) => {
                if old.raw_token != spec.raw_token || old.line_preview != preview {
                    needs_write = true;
                }
            }
            None => {
                needs_write = true;
            }
        }
        dedup_specs.push((key, kind, preview, spec));
    }

    if !needs_write && seen_keys.len() == existing_map.len() {
        return Ok((existing, false));
    }

    let now = now_ms();
    let tx = conn.unchecked_transaction()?;

    for (key, kind, preview, spec) in &dedup_specs {
        if let Some(old) = existing_map.get(key) {
            if old.raw_token != spec.raw_token || old.line_preview != *preview {
                tx.execute(
                    "UPDATE note_triggers SET raw_token = ?1, line_preview = ?2, updated_at = ?3
                     WHERE id = ?4",
                    params![spec.raw_token, preview, now, old.id],
                )?;
            }
            continue;
        }

        let id = Uuid::new_v4().to_string();
        let app_key = spec
            .app_key
            .as_deref()
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty());
        let app_label = spec
            .app_label
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let armed_after_leave = if *kind == "app" {
            match (app_key.as_deref(), current_fg_app_key) {
                (Some(k), Some(fg)) => k == fg,
                _ => false,
            }
        } else {
            false
        };

        tx.execute(
            "INSERT INTO note_triggers
             (id, note_id, token_key, raw_token, line_preview, kind, fire_at_ms, duration_ms,
              remaining_ms, paused, app_key, app_label, app_armed_after_leave, status, fired_at_ms, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, 0, ?9, ?10, ?11, 'armed', NULL, ?12)",
            params![
                id,
                note_id,
                key,
                spec.raw_token,
                preview,
                kind,
                spec.fire_at_ms,
                spec.duration_ms,
                app_key,
                app_label,
                i64::from(armed_after_leave),
                now,
            ],
        )?;
    }

    for (old_key, old) in &existing_map {
        if !seen_keys.contains(old_key) {
            tx.execute("DELETE FROM note_triggers WHERE id = ?1", [&old.id])?;
        }
    }

    tx.commit()?;
    Ok((list_for_note(conn, note_id)?, true))
}

/// 查最近一条将要到期的定时/倒计时触发器（仅看活跃便签、未暂停、armed/snoozed）。
pub fn next_timed_fire_at(conn: &Connection) -> AppResult<Option<i64>> {
    Ok(conn
        .query_row(
            "SELECT MIN(t.fire_at_ms)
             FROM note_triggers t
             JOIN notes n ON n.id = t.note_id
             WHERE n.status = 'active'
               AND t.kind IN ('clock', 'countdown', 'pomodoro')
               AND t.status IN ('armed', 'snoozed')
               AND t.paused = 0
               AND t.fire_at_ms IS NOT NULL",
            [],
            |r| r.get::<_, Option<i64>>(0),
        )?)
}

/// 捞出所有已到点（`fire_at_ms <= now`）的活跃定时/倒计时触发器并原子标为 `fired`。
pub fn claim_due_timed(conn: &mut Connection, now: i64) -> AppResult<Vec<NoteTrigger>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT t.id, t.note_id, t.token_key, t.raw_token, t.line_preview, t.kind,
                t.fire_at_ms, t.duration_ms, t.remaining_ms, t.paused, t.app_key, t.app_label,
                t.app_armed_after_leave, t.status, t.fired_at_ms, t.updated_at
         FROM note_triggers t
         JOIN notes n ON n.id = t.note_id
         WHERE n.status = 'active'
           AND t.kind IN ('clock', 'countdown', 'pomodoro')
           AND t.status IN ('armed', 'snoozed')
           AND t.paused = 0
           AND t.fire_at_ms IS NOT NULL
           AND t.fire_at_ms <= ?1
         ORDER BY t.fire_at_ms ASC"
    ))?;
    let mut due = stmt
        .query_map([now], from_row)?
        .collect::<Result<Vec<_>, _>>()?;
    drop(stmt);

    if due.is_empty() {
        return Ok(due);
    }

    let tx = conn.unchecked_transaction()?;
    for item in &mut due {
        tx.execute(
            "UPDATE note_triggers
             SET status = 'fired', fired_at_ms = ?1, remaining_ms = 0, updated_at = ?1
             WHERE id = ?2",
            params![now, item.id],
        )?;
        item.status = "fired".into();
        item.fired_at_ms = Some(now);
        item.remaining_ms = Some(0);
        item.updated_at = now;
    }
    tx.commit()?;
    Ok(due)
}

/// 当前活跃的「下次打开某软件」触发器数量（用于按需挂载/摘除系统前台钩子）。
pub fn active_app_trigger_count(conn: &Connection) -> AppResult<i64> {
    Ok(conn.query_row(
        "SELECT COUNT(*)
         FROM note_triggers t
         JOIN notes n ON n.id = t.note_id
         WHERE n.status = 'active'
           AND t.kind = 'app'
           AND t.status IN ('armed', 'snoozed')
           AND t.app_key IS NOT NULL",
        [],
        |r| r.get(0),
    )?)
}

/// 前台窗口切换到 `fg_app_key` 时处理软件触发器：
/// 1. 凡是 `app_armed_after_leave = 1` 且当前已离开目标应用的触发器，解除“等离开”标记；
/// 2. 命中目标应用且无冷却冲突（10 分钟防重复打扰）的 `armed/snoozed` 触发器标记为 `fired` 并返回。
pub fn on_foreground_app_changed(
    conn: &mut Connection,
    fg_app_key: &str,
    now: i64,
    cooldown_ms: i64,
) -> AppResult<Vec<NoteTrigger>> {
    let fg = fg_app_key.trim().to_ascii_lowercase();
    if fg.is_empty() {
        return Ok(Vec::new());
    }

    let tx = conn.unchecked_transaction()?;
    // 离开目标软件后，正式进入待触发态
    tx.execute(
        "UPDATE note_triggers
         SET app_armed_after_leave = 0, updated_at = ?1
         WHERE kind = 'app'
           AND status IN ('armed', 'snoozed')
           AND app_armed_after_leave = 1
           AND app_key IS NOT NULL
           AND app_key != ?2",
        params![now, fg],
    )?;

    let mut stmt = tx.prepare(
        "SELECT t.id, t.note_id, t.token_key, t.raw_token, t.line_preview, t.kind,
                t.fire_at_ms, t.duration_ms, t.remaining_ms, t.paused, t.app_key, t.app_label,
                t.app_armed_after_leave, t.status, t.fired_at_ms, t.updated_at
         FROM note_triggers t
         JOIN notes n ON n.id = t.note_id
         WHERE n.status = 'active'
           AND t.kind = 'app'
           AND t.status IN ('armed', 'snoozed')
           AND t.app_armed_after_leave = 0
           AND t.app_key = ?1
           AND (t.fired_at_ms IS NULL OR (?2 - t.fired_at_ms) >= ?3)
         ORDER BY t.updated_at ASC",
    )?;
    let mut matched = stmt
        .query_map(params![fg, now, cooldown_ms], from_row)?
        .collect::<Result<Vec<_>, _>>()?;
    drop(stmt);

    for item in &mut matched {
        tx.execute(
            "UPDATE note_triggers
             SET status = 'fired', fired_at_ms = ?1, updated_at = ?1
             WHERE id = ?2",
            params![now, item.id],
        )?;
        item.status = "fired".into();
        item.fired_at_ms = Some(now);
        item.updated_at = now;
    }

    tx.commit()?;
    Ok(matched)
}

/// 暂停运行中的倒计时/番茄。
pub fn pause(conn: &Connection, id: &str) -> AppResult<Option<NoteTrigger>> {
    let Some(mut item) = get(conn, id)? else {
        return Ok(None);
    };
    if item.paused || !matches!(item.kind.as_str(), "countdown" | "pomodoro") {
        return Ok(Some(item));
    }
    let now = now_ms();
    let rem = item
        .fire_at_ms
        .map(|f| (f - now).max(1_000))
        .or(item.remaining_ms)
        .or(item.duration_ms)
        .unwrap_or(60_000);
    conn.execute(
        "UPDATE note_triggers
         SET paused = 1, remaining_ms = ?1, fire_at_ms = NULL, updated_at = ?2
         WHERE id = ?3",
        params![rem, now, id],
    )?;
    item.paused = true;
    item.remaining_ms = Some(rem);
    item.fire_at_ms = None;
    item.updated_at = now;
    Ok(Some(item))
}

/// 恢复暂停中的倒计时/番茄。
pub fn resume(conn: &Connection, id: &str) -> AppResult<Option<NoteTrigger>> {
    let Some(mut item) = get(conn, id)? else {
        return Ok(None);
    };
    if !item.paused {
        return Ok(Some(item));
    }
    let now = now_ms();
    let rem = item
        .remaining_ms
        .or(item.duration_ms)
        .unwrap_or(60_000)
        .max(1_000);
    let next_fire = now + rem;
    conn.execute(
        "UPDATE note_triggers
         SET paused = 0, fire_at_ms = ?1, remaining_ms = NULL, status = 'armed', updated_at = ?2
         WHERE id = ?3",
        params![next_fire, now, id],
    )?;
    item.paused = false;
    item.fire_at_ms = Some(next_fire);
    item.remaining_ms = None;
    item.status = "armed".into();
    item.updated_at = now;
    Ok(Some(item))
}

/// 推迟 / 加时（如 `+5m` = 300_000ms）。
pub fn snooze(conn: &Connection, id: &str, delta_ms: i64) -> AppResult<Option<NoteTrigger>> {
    let Some(mut item) = get(conn, id)? else {
        return Ok(None);
    };
    let now = now_ms();
    let delta = delta_ms.clamp(10_000, 24 * 3_600_000);
    let next_fire = match item.fire_at_ms {
        Some(f) if f > now && !item.paused => f + delta,
        _ if item.paused => {
            let rem = item.remaining_ms.unwrap_or(0) + delta;
            conn.execute(
                "UPDATE note_triggers
                 SET remaining_ms = ?1, duration_ms = COALESCE(duration_ms, 0) + ?2, updated_at = ?3
                 WHERE id = ?4",
                params![rem, delta, now, id],
            )?;
            item.remaining_ms = Some(rem);
            item.duration_ms = Some(item.duration_ms.unwrap_or(0) + delta);
            item.updated_at = now;
            return Ok(Some(item));
        }
        _ => now + delta,
    };
    let next_dur = if matches!(item.kind.as_str(), "countdown" | "pomodoro") {
        Some(
            item.duration_ms
                .map(|d| d.max(next_fire - now))
                .unwrap_or(delta),
        )
    } else {
        item.duration_ms
    };
    conn.execute(
        "UPDATE note_triggers
         SET fire_at_ms = ?1, duration_ms = ?2, remaining_ms = NULL, paused = 0,
             status = 'snoozed', updated_at = ?3
         WHERE id = ?4",
        params![next_fire, next_dur, now, id],
    )?;
    item.fire_at_ms = Some(next_fire);
    item.duration_ms = next_dur;
    item.remaining_ms = None;
    item.paused = false;
    item.status = "snoozed".into();
    item.updated_at = now;
    Ok(Some(item))
}

/// 重新武装软件触发器（「下次再说」：若当前就在该软件里，则等离开后再切回触发）。
pub fn rearm_app(
    conn: &Connection,
    id: &str,
    current_fg_app_key: Option<&str>,
) -> AppResult<Option<NoteTrigger>> {
    let Some(mut item) = get(conn, id)? else {
        return Ok(None);
    };
    let now = now_ms();
    let after_leave = match (item.app_key.as_deref(), current_fg_app_key) {
        (Some(k), Some(fg)) => k == fg,
        _ => true,
    };
    conn.execute(
        "UPDATE note_triggers
         SET status = 'armed', app_armed_after_leave = ?1, fired_at_ms = NULL, updated_at = ?2
         WHERE id = ?3",
        params![i64::from(after_leave), now, id],
    )?;
    item.status = "armed".into();
    item.app_armed_after_leave = after_leave;
    item.fired_at_ms = None;
    item.updated_at = now;
    Ok(Some(item))
}

/// 标记完成或忽略（`done` | `dismissed`）。
pub fn set_status(conn: &Connection, id: &str, status: &str) -> AppResult<Option<NoteTrigger>> {
    let Some(mut item) = get(conn, id)? else {
        return Ok(None);
    };
    let norm = match status {
        "done" => "done",
        "dismissed" => "dismissed",
        _ => "done",
    };
    let now = now_ms();
    conn.execute(
        "UPDATE note_triggers
         SET status = ?1, paused = 0, updated_at = ?2
         WHERE id = ?3",
        params![norm, now, id],
    )?;
    item.status = norm.into();
    item.paused = false;
    item.updated_at = now;
    Ok(Some(item))
}

// ───────────────────────── 记忆应用字典 ─────────────────────────

pub fn upsert_known_apps(
    conn: &mut Connection,
    entries: &[(String, String, String)],
) -> AppResult<()> {
    if entries.is_empty() {
        return Ok(());
    }
    let now = now_ms();
    let tx = conn.unchecked_transaction()?;
    for (app_key, display_name, aliases) in entries {
        let key = app_key.trim().to_ascii_lowercase();
        let name = display_name.trim();
        if key.is_empty() || name.is_empty() {
            continue;
        }
        tx.execute(
            "INSERT INTO note_known_apps (app_key, display_name, aliases, last_seen_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(app_key) DO UPDATE SET
               display_name = excluded.display_name,
               aliases = CASE WHEN length(excluded.aliases) > 0 THEN excluded.aliases ELSE note_known_apps.aliases END,
               last_seen_at = excluded.last_seen_at",
            params![key, name, aliases.trim(), now],
        )?;
    }
    tx.commit()?;
    Ok(())
}

pub fn list_known_apps(conn: &Connection, limit: usize) -> AppResult<Vec<KnownAppEntry>> {
    let mut stmt = conn.prepare(
        "SELECT app_key, display_name, aliases, last_seen_at
         FROM note_known_apps
         ORDER BY last_seen_at DESC
         LIMIT ?1",
    )?;
    let rows = stmt
        .query_map([limit as i64], |r| {
            Ok(KnownAppEntry {
                app_key: r.get(0)?,
                display_name: r.get(1)?,
                aliases: r.get(2)?,
                last_seen_at: r.get(3)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::{notes as note_store, Db};

    #[test]
    fn sync_preserves_running_countdown_and_handles_app_after_leave() {
        let db = Db::open_in_memory().unwrap();
        let note = db
            .with(|c| {
                note_store::create(
                    c,
                    &note_store::NewNoteInput {
                        appearance: None,
                        title: Some("测试".into()),
                        body: Some("泡茶 @15min\n发周报 @微信".into()),
                        ..Default::default()
                    },
                )
            })
            .unwrap();

        let now = now_ms();
        let specs = vec![
            NoteTriggerSpec {
                token_key: "countdown:@15min#0".into(),
                raw_token: "@15min".into(),
                line_preview: "泡茶".into(),
                kind: "countdown".into(),
                fire_at_ms: Some(now + 900_000),
                duration_ms: Some(900_000),
                app_key: None,
                app_label: None,
            },
            NoteTriggerSpec {
                token_key: "app:@微信#0".into(),
                raw_token: "@微信".into(),
                line_preview: "发周报".into(),
                kind: "app".into(),
                fire_at_ms: None,
                duration_ms: None,
                app_key: Some("wechat".into()),
                app_label: Some("微信".into()),
            },
        ];

        // 空同步不应触发任何写事务
        let (empty_list, empty_mut) = db
            .with(|c| sync_for_note_tracked(c, &note.id, &[], None))
            .unwrap();
        assert!(empty_list.is_empty());
        assert!(!empty_mut);

        // 创建时前台正处于 wechat：应置 app_armed_after_leave = true
        let (list1, mut1) = db
            .with(|c| sync_for_note_tracked(c, &note.id, &specs, Some("wechat")))
            .unwrap();
        assert!(mut1);
        assert_eq!(list1.len(), 2);
        let app_t = list1.iter().find(|t| t.kind == "app").unwrap();
        assert!(app_t.app_armed_after_leave);
        let cd_t = list1.iter().find(|t| t.kind == "countdown").unwrap();
        let orig_fire = cd_t.fire_at_ms;

        // 完全相同的 specs 再次同步：应短路返回 mutated = false
        let (list_noop, mut_noop) = db
            .with(|c| sync_for_note_tracked(c, &note.id, &specs, None))
            .unwrap();
        assert!(!mut_noop);
        assert_eq!(list_noop.len(), 2);

        // 再次同步不同 fire_at_ms，原倒计时 fire_at_ms 必须保持不被覆盖
        let mut specs2 = specs.clone();
        specs2[0].fire_at_ms = Some(now + 1_200_000);
        specs2[0].line_preview = "泡绿茶".into();
        let (list2, mut2) = db
            .with(|c| sync_for_note_tracked(c, &note.id, &specs2, None))
            .unwrap();
        assert!(mut2);
        let cd_t2 = list2.iter().find(|t| t.kind == "countdown").unwrap();
        assert_eq!(cd_t2.fire_at_ms, orig_fire);
        assert_eq!(cd_t2.line_preview, "泡绿茶");

        // 仍在 wechat 中切焦点不误触发；先切去 code 再切回 wechat 才触发
        let fired0 = db
            .with(|c| on_foreground_app_changed(c, "wechat", now + 1000, 600_000))
            .unwrap();
        assert!(fired0.is_empty());
        let fired1 = db
            .with(|c| on_foreground_app_changed(c, "code", now + 2000, 600_000))
            .unwrap();
        assert!(fired1.is_empty());
        let fired2 = db
            .with(|c| on_foreground_app_changed(c, "wechat", now + 3000, 600_000))
            .unwrap();
        assert_eq!(fired2.len(), 1);
        assert_eq!(fired2[0].status, "fired");
    }
}
