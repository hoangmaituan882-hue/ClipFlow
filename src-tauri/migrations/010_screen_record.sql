-- 010_screen_record.sql：屏幕时间 · 视觉回溯 · 规则引擎 · 动态事件 · 日历对照
-- 版权说明：窗口标题字典与活动存储结构参考 Patina (MIT) 与 ScreenMemoDesktop (AGPL-3.0)。

-- 1. 应用档案与单应用自定义截屏策略
CREATE TABLE IF NOT EXISTS sr_apps (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  exe_key           TEXT NOT NULL UNIQUE,           -- 归一化小写进程名或 UWP 标识
  display_name      TEXT NOT NULL,
  exe_path          TEXT,
  icon_rel_path     TEXT,                           -- 缓存 PNG 相对路径（app-icons/...）
  dominant_color    TEXT,                           -- 主色调 #RRGGBB
  default_stage     TEXT NOT NULL DEFAULT 'browse', -- flow | create | browse | distract
  privacy_mode      TEXT NOT NULL DEFAULT 'capture',-- capture | track_only | ignore
  custom_enabled    INTEGER NOT NULL DEFAULT 0,     -- 1 = 启用单应用自定义设置
  custom_interval_s INTEGER,                        -- NULL = 跟随全局
  custom_target_kb  INTEGER,                        -- NULL = 跟随全局; 0 = 不限制
  updated_at        INTEGER NOT NULL
);

-- 2. 项目树（跨应用 Git 仓库 / 目录自动归组）
CREATE TABLE IF NOT EXISTS sr_projects (
  id                TEXT PRIMARY KEY,
  group_name        TEXT NOT NULL DEFAULT '默认',
  name              TEXT NOT NULL,
  color             TEXT NOT NULL DEFAULT '#5856d6',
  repo_patterns     TEXT NOT NULL DEFAULT '[]',     -- JSON 数组：仓库名/路径关键词
  sort_order        INTEGER NOT NULL DEFAULT 0,
  archived          INTEGER NOT NULL DEFAULT 0,
  created_at        INTEGER NOT NULL
);

-- 3. 窗口标题归一化字典（Patina 标题字典去重设计，压低 80%+ DB 体积）
CREATE TABLE IF NOT EXISTS sr_title_dict (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id            INTEGER NOT NULL REFERENCES sr_apps(id) ON DELETE CASCADE,
  raw_title         TEXT NOT NULL,
  subwindow_name    TEXT NOT NULL,
  domain            TEXT,                           -- 浏览器域名（可空）
  file_path         TEXT,                           -- 代码文件/工程路径（可空）
  git_repo          TEXT,                           -- 自动提取的 Git 仓库名（可空）
  UNIQUE(app_id, raw_title)
);
CREATE INDEX IF NOT EXISTS idx_sr_title_app ON sr_title_dict(app_id);
CREATE INDEX IF NOT EXISTS idx_sr_title_domain ON sr_title_dict(domain) WHERE domain IS NOT NULL;

-- 4. 同应用内容级规则引擎（含周命中数与来源审计）
CREATE TABLE IF NOT EXISTS sr_rules (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  match_kind        TEXT NOT NULL,                  -- app | domain | title | path | keyword
  pattern           TEXT NOT NULL,
  app_id            INTEGER REFERENCES sr_apps(id) ON DELETE SET NULL,
  target_stage      TEXT,                           -- flow | create | browse | distract | NULL
  target_project_id TEXT REFERENCES sr_projects(id) ON DELETE SET NULL,
  priority          INTEGER NOT NULL DEFAULT 100,
  hits_total        INTEGER NOT NULL DEFAULT 0,
  hits_week         INTEGER NOT NULL DEFAULT 0,
  enabled           INTEGER NOT NULL DEFAULT 1,
  origin            TEXT NOT NULL DEFAULT 'user',   -- user | island_not_drift | ai_approved | miller
  created_at        INTEGER NOT NULL
);

-- 5. 前台活动片段（含手动离线补录与显式 Away 段）
CREATE TABLE IF NOT EXISTS sr_sessions (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  start_ms          INTEGER NOT NULL,
  end_ms            INTEGER NOT NULL,
  app_id            INTEGER REFERENCES sr_apps(id) ON DELETE SET NULL,
  title_id          INTEGER REFERENCES sr_title_dict(id) ON DELETE SET NULL,
  stage             TEXT NOT NULL,                  -- flow | create | browse | distract | away
  project_id        TEXT REFERENCES sr_projects(id) ON DELETE SET NULL,
  rule_id           INTEGER REFERENCES sr_rules(id) ON DELETE SET NULL,
  source            TEXT NOT NULL DEFAULT 'auto',   -- auto | manual | away
  manual_note       TEXT,
  keystrokes        INTEGER NOT NULL DEFAULT 0,
  brief_glance      INTEGER NOT NULL DEFAULT 0,     -- 1 = <45s 短暂切屏
  device_id         TEXT NOT NULL DEFAULT 'local'
);
CREATE INDEX IF NOT EXISTS idx_sr_sessions_time ON sr_sessions(start_ms, end_ms);
CREATE INDEX IF NOT EXISTS idx_sr_sessions_app ON sr_sessions(app_id, start_ms);
CREATE INDEX IF NOT EXISTS idx_sr_sessions_proj ON sr_sessions(project_id, start_ms);

-- 6. 伴随轨（后台音乐 / 通话 / 伴随开启窗口，绝不重复计入前台）
CREATE TABLE IF NOT EXISTS sr_companion_spans (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  start_ms          INTEGER NOT NULL,
  end_ms            INTEGER NOT NULL,
  kind              TEXT NOT NULL,                  -- music | call | alongside
  label             TEXT NOT NULL,
  app_id            INTEGER REFERENCES sr_apps(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_sr_companion_time ON sr_companion_spans(start_ms, end_ms);

-- 7. 视觉回溯帧库（含 256-bit dHash、OCR 原文与局部涂黑坐标）
CREATE TABLE IF NOT EXISTS sr_frames (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  ts_ms             INTEGER NOT NULL,
  session_id        INTEGER REFERENCES sr_sessions(id) ON DELETE SET NULL,
  app_id            INTEGER NOT NULL REFERENCES sr_apps(id) ON DELETE CASCADE,
  title_id          INTEGER REFERENCES sr_title_dict(id) ON DELETE SET NULL,
  rel_path          TEXT NOT NULL UNIQUE,           -- screen_record/YYYY-MM-DD/<uuid>.jpg
  width             INTEGER NOT NULL,
  height            INTEGER NOT NULL,
  bytes             INTEGER NOT NULL,
  dhash_hex         TEXT NOT NULL,                  -- 64 hex chars (256-bit dHash)
  ocr_text          TEXT NOT NULL DEFAULT '',
  ocr_blocks_json   TEXT,
  redactions_json   TEXT,
  kpm               INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_sr_frames_ts ON sr_frames(ts_ms DESC);
CREATE INDEX IF NOT EXISTS idx_sr_frames_app_ts ON sr_frames(app_id, ts_ms DESC);

-- 8. 帧全文索引（沿用 storage::fts_upsert + tokenize::index_tokens）
CREATE VIRTUAL TABLE IF NOT EXISTS sr_frames_fts USING fts5(
  tokens,
  content='',
  tokenize='unicode61 remove_diacritics 0'
);

-- 9. AI 动态事件卡片（支持 5/15/30 分钟窗补全与重建）
CREATE TABLE IF NOT EXISTS sr_events (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  day_key           TEXT NOT NULL,
  window_mins       INTEGER NOT NULL DEFAULT 5,
  start_ms          INTEGER NOT NULL,
  end_ms            INTEGER NOT NULL,
  app_id            INTEGER REFERENCES sr_apps(id) ON DELETE SET NULL,
  project_id        TEXT REFERENCES sr_projects(id) ON DELETE SET NULL,
  stage             TEXT NOT NULL,
  category          TEXT NOT NULL,
  merged_count      INTEGER NOT NULL DEFAULT 1,
  title             TEXT NOT NULL,
  summary_md        TEXT NOT NULL,
  milestone         TEXT,
  focus_pct         INTEGER NOT NULL DEFAULT 80,
  distract_pct      INTEGER NOT NULL DEFAULT 5,
  sensitive_note    TEXT,
  notes_json        TEXT NOT NULL DEFAULT '[]',
  entities_json     TEXT NOT NULL DEFAULT '[]',
  steps_json        TEXT NOT NULL DEFAULT '[]',
  call_quote        TEXT,
  frame_ids_json    TEXT NOT NULL DEFAULT '[]',
  model_id          TEXT NOT NULL DEFAULT 'local',
  created_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sr_events_day ON sr_events(day_key, start_ms);

-- 10. 日历日程缓存（Chronoid 计划对照 & 垂直日历列）
CREATE TABLE IF NOT EXISTS sr_calendar_events (
  id                TEXT PRIMARY KEY,
  calendar_name     TEXT NOT NULL,
  title             TEXT NOT NULL,
  start_ms          INTEGER NOT NULL,
  end_ms            INTEGER NOT NULL,
  color             TEXT,
  synced_at         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sr_cal_time ON sr_calendar_events(start_ms, end_ms);
