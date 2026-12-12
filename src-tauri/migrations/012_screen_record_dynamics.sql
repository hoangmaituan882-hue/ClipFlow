-- 012_screen_record_dynamics.sql：ScreenMemo 底层动态分段规划、AI 归纳合并与 AI 助手持久化会话
-- 版权说明：分段规划、v2 归纳结构与语义合并机制适配自 ScreenMemoDesktop (AGPL-3.0, woijfwefw/ScreenMemoDesktop)。

-- 1. 动态时间窗分段与 AI 归纳结果（支持待归纳 / 已归纳 / 失败 / 跨段语义合并）
CREATE TABLE IF NOT EXISTS sr_segments (
  id                     INTEGER PRIMARY KEY AUTOINCREMENT,
  day_key                TEXT NOT NULL,
  start_ms               INTEGER NOT NULL,
  end_ms                 INTEGER NOT NULL,
  status                 TEXT NOT NULL DEFAULT 'pending', -- pending | completed | failed
  error                  TEXT,
  frame_count            INTEGER NOT NULL DEFAULT 0,
  samples_json           TEXT NOT NULL DEFAULT '[]',      -- 采样帧 ID 数组（时间升序）
  apps_json              TEXT NOT NULL DEFAULT '[]',      -- 应用占比数组
  titles_json            TEXT NOT NULL DEFAULT '[]',      -- 窗口标题聚合数组
  ai_provider            TEXT,
  ai_model               TEXT,
  output_text            TEXT,
  structured_json        TEXT,                            -- ScreenMemo v2 结构化 JSON
  categories_json        TEXT NOT NULL DEFAULT '[]',
  merged_flag            INTEGER NOT NULL DEFAULT 0,
  merge_attempted        INTEGER NOT NULL DEFAULT 0,
  merge_forced           INTEGER NOT NULL DEFAULT 0,
  merge_prev_id          INTEGER,
  merge_decision_reason  TEXT,
  merged_into_id         INTEGER,                         -- NULL = 根段；>0 = 已被并入该根段
  usage_json             TEXT,                            -- { requests, totalChars, elapsedMs }
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL,
  UNIQUE(start_ms, end_ms)
);

CREATE INDEX IF NOT EXISTS idx_sr_segments_day_start
  ON sr_segments(day_key, start_ms DESC);
CREATE INDEX IF NOT EXISTS idx_sr_segments_root_start
  ON sr_segments(merged_into_id, start_ms DESC);
CREATE INDEX IF NOT EXISTS idx_sr_segments_status
  ON sr_segments(status, day_key);

-- 2. AI 助手会话列表（基于本机屏幕记忆的多轮对话）
CREATE TABLE IF NOT EXISTS sr_ai_conversations (
  id              TEXT PRIMARY KEY,
  title           TEXT NOT NULL,
  scope_kind      TEXT NOT NULL DEFAULT 'day',            -- day | week | all
  scope_day_key   TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sr_ai_conv_updated
  ON sr_ai_conversations(updated_at DESC);

-- 3. AI 助手消息记录（含推理折叠、检索到的证据帧/动态片段与关联动态上下文）
CREATE TABLE IF NOT EXISTS sr_ai_messages (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  conv_id               TEXT NOT NULL REFERENCES sr_ai_conversations(id) ON DELETE CASCADE,
  role                  TEXT NOT NULL,                    -- user | assistant
  content               TEXT NOT NULL,
  reasoning             TEXT,
  evidence_json         TEXT NOT NULL DEFAULT '{}',       -- { frames: [...], segments: [...] }
  attached_segment_json TEXT,                             -- { id, dayKey, startMs, endMs, title }
  model_label           TEXT,
  created_at            INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sr_ai_msg_conv
  ON sr_ai_messages(conv_id, id ASC);
