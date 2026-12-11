-- 边缘便签时间与上下文触发器（定点时间 / 倒计时 / 番茄钟 / 下次打开某软件提醒）
CREATE TABLE IF NOT EXISTS note_triggers (
    id                    TEXT PRIMARY KEY,
    note_id               TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
    token_key             TEXT NOT NULL,
    raw_token             TEXT NOT NULL,
    line_preview          TEXT NOT NULL DEFAULT '',
    kind                  TEXT NOT NULL,
    fire_at_ms            INTEGER,
    duration_ms           INTEGER,
    remaining_ms          INTEGER,
    paused                INTEGER NOT NULL DEFAULT 0,
    app_key               TEXT,
    app_label             TEXT,
    app_armed_after_leave INTEGER NOT NULL DEFAULT 0,
    status                TEXT NOT NULL DEFAULT 'armed',
    fired_at_ms           INTEGER,
    updated_at            INTEGER NOT NULL,
    UNIQUE(note_id, token_key)
);

CREATE INDEX IF NOT EXISTS idx_note_triggers_note ON note_triggers(note_id);
CREATE INDEX IF NOT EXISTS idx_note_triggers_status_fire ON note_triggers(status, fire_at_ms);
CREATE INDEX IF NOT EXISTS idx_note_triggers_app ON note_triggers(kind, status, app_key);

-- 已记忆的运行窗口应用（按需快照一次即持久化，支持中英文缩写，无需后台轮询扫描）
CREATE TABLE IF NOT EXISTS note_known_apps (
    app_key      TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    aliases      TEXT NOT NULL DEFAULT '',
    last_seen_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_note_known_apps_seen ON note_known_apps(last_seen_at DESC);
