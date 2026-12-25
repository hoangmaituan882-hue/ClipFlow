-- 026_focus_timer.sql：专注计时器 · 分类与规则 · 原子分段 · 轻量活动切片

-- 1. 专注分类（支持两级：大类 + 子类）
CREATE TABLE IF NOT EXISTS focus_categories (
  id                    TEXT PRIMARY KEY,
  parent_id             TEXT REFERENCES focus_categories(id) ON DELETE CASCADE,
  name                  TEXT NOT NULL,
  icon                  TEXT NOT NULL DEFAULT 'timer',
  color                 TEXT NOT NULL DEFAULT '#5856d6',
  archetype             TEXT NOT NULL DEFAULT 'study',     -- study | work | game | custom
  default_mode          TEXT NOT NULL DEFAULT 'countdown', -- countdown | stopwatch
  default_duration_ms   INTEGER NOT NULL DEFAULT 1500000,
  auto_pause_static_ms  INTEGER NOT NULL DEFAULT 300000,
  audio_keeps_alive     INTEGER NOT NULL DEFAULT 1,
  fullscreen_policy     TEXT NOT NULL DEFAULT 'auto',      -- auto | always_on_top | hide
  sort_order            INTEGER NOT NULL DEFAULT 0,
  builtin               INTEGER NOT NULL DEFAULT 0,
  archived              INTEGER NOT NULL DEFAULT 0,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_focus_categories_parent
  ON focus_categories(parent_id, sort_order);

-- 2. 分类专属分心/对齐规则
CREATE TABLE IF NOT EXISTS focus_category_rules (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  category_id  TEXT NOT NULL REFERENCES focus_categories(id) ON DELETE CASCADE,
  match_kind   TEXT NOT NULL,                              -- app | domain | title | keyword
  pattern      TEXT NOT NULL,
  verdict      TEXT NOT NULL,                              -- aligned | neutral | distract
  priority     INTEGER NOT NULL DEFAULT 100,
  enabled      INTEGER NOT NULL DEFAULT 1,
  builtin      INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_focus_category_rules_lookup
  ON focus_category_rules(category_id, enabled, priority);

-- 3. 专注会话主表
CREATE TABLE IF NOT EXISTS focus_sessions (
  id                         TEXT PRIMARY KEY,
  category_id                TEXT REFERENCES focus_categories(id) ON DELETE SET NULL,
  subcategory_id             TEXT REFERENCES focus_categories(id) ON DELETE SET NULL,
  category_name_snapshot     TEXT,
  subcategory_name_snapshot  TEXT,
  category_color_snapshot    TEXT,
  task_title                 TEXT NOT NULL,
  mode                       TEXT NOT NULL,                -- countdown | stopwatch
  target_ms                  INTEGER,
  status                     TEXT NOT NULL,                -- running | paused | auto_paused | completed | abandoned
  started_at_ms              INTEGER NOT NULL,
  ended_at_ms                INTEGER,
  last_heartbeat_ms          INTEGER NOT NULL,
  auto_pause_static_ms       INTEGER NOT NULL DEFAULT 300000,
  audio_keeps_alive          INTEGER NOT NULL DEFAULT 1,
  auto_pause_count           INTEGER NOT NULL DEFAULT 0,
  auto_complete_at_zero      INTEGER NOT NULL DEFAULT 0,
  override_rules_json        TEXT NOT NULL DEFAULT '[]',
  cached_summary_json        TEXT,
  created_at                 INTEGER NOT NULL,
  updated_at                 INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_focus_sessions_status
  ON focus_sessions(status);
CREATE INDEX IF NOT EXISTS idx_focus_sessions_started
  ON focus_sessions(started_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_focus_sessions_cat_started
  ON focus_sessions(category_id, started_at_ms DESC);

-- 4. 原子状态分段（运行 / 手动暂停 / 自动暂停，支持撤销与重分类）
CREATE TABLE IF NOT EXISTS focus_spans (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id       TEXT NOT NULL REFERENCES focus_sessions(id) ON DELETE CASCADE,
  kind             TEXT NOT NULL,                          -- running | manual_pause | auto_pause
  reason           TEXT,
  start_ms         INTEGER NOT NULL,
  end_ms           INTEGER,
  triggered_at_ms  INTEGER,
  undo_token       TEXT,
  reverted         INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_focus_spans_session_start
  ON focus_spans(session_id, start_ms ASC);
CREATE INDEX IF NOT EXISTS idx_focus_spans_undo_token
  ON focus_spans(undo_token);

-- 5. 专注期间轻量前台活动切片
CREATE TABLE IF NOT EXISTS focus_activity_slices (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id      TEXT NOT NULL REFERENCES focus_sessions(id) ON DELETE CASCADE,
  start_ms        INTEGER NOT NULL,
  end_ms          INTEGER NOT NULL,
  app_id          INTEGER,
  title_id        INTEGER,
  exe_key         TEXT NOT NULL,
  display_name    TEXT NOT NULL,
  subwindow_name  TEXT NOT NULL DEFAULT '',
  domain          TEXT,
  is_private      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_focus_activity_slices_session_start
  ON focus_activity_slices(session_id, start_ms ASC);
