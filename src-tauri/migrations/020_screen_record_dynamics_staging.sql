-- 阶段 4 Round 2 (B3 / P1-10)：动态版本化重建隔离暂存表，重建期间主表 sr_segments 保持旧版完整可读，成功后再单事务原子切换
CREATE TABLE IF NOT EXISTS sr_segments_staging (
  id                     INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id               TEXT NOT NULL,
  day_key                TEXT NOT NULL,
  start_ms               INTEGER NOT NULL,
  end_ms                 INTEGER NOT NULL,
  status                 TEXT NOT NULL DEFAULT 'pending',
  error                  TEXT,
  frame_count            INTEGER NOT NULL DEFAULT 0,
  samples_json           TEXT NOT NULL DEFAULT '[]',
  apps_json              TEXT NOT NULL DEFAULT '[]',
  titles_json            TEXT NOT NULL DEFAULT '[]',
  ai_provider            TEXT,
  ai_model               TEXT,
  output_text            TEXT,
  structured_json        TEXT,
  categories_json        TEXT NOT NULL DEFAULT '[]',
  merged_flag            INTEGER NOT NULL DEFAULT 0,
  merge_attempted        INTEGER NOT NULL DEFAULT 0,
  merge_forced           INTEGER NOT NULL DEFAULT 0,
  merge_prev_id          INTEGER,
  merge_decision_reason  TEXT,
  merged_into_id         INTEGER,
  usage_json             TEXT,
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL,
  retry_count            INTEGER NOT NULL DEFAULT 0,
  next_retry_at          INTEGER NOT NULL DEFAULT 0,
  UNIQUE(batch_id, start_ms, end_ms)
);

CREATE INDEX IF NOT EXISTS idx_sr_segments_staging_batch
  ON sr_segments_staging(batch_id, start_ms ASC);
