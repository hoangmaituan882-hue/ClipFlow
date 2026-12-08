-- 边缘便签（Hold My Notes 复刻）
--
-- 每条便签带稳定 UUID（用于 .stickies 跨机无损导入导出），同时用自增整型主键 rowid_id
-- 对接 contentless FTS5 索引（中文 bigram + 英文/日文分词复用 storage/tokenize.rs）。

CREATE TABLE notes (
  rowid_id    INTEGER PRIMARY KEY AUTOINCREMENT,
  id          TEXT NOT NULL UNIQUE,
  title       TEXT NOT NULL DEFAULT '',
  body        TEXT NOT NULL DEFAULT '',
  color       TEXT NOT NULL DEFAULT 'green',    -- yellow|coral|green|blue|purple
  status      TEXT NOT NULL DEFAULT 'active',   -- active|archived
  sort_order  INTEGER NOT NULL DEFAULT 0,
  pinned      INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  archived_at INTEGER
);

CREATE INDEX idx_notes_status_order ON notes(status, sort_order ASC, updated_at DESC);
CREATE INDEX idx_notes_updated ON notes(updated_at DESC);

CREATE VIRTUAL TABLE notes_fts USING fts5(
  tokens,
  content = '',
  contentless_delete = 1,
  tokenize = 'unicode61 remove_diacritics 2'
);
