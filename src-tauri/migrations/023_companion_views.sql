-- 023_companion_views.sql：伴侣插件只读数据契约视图（v1）
-- 为外部伴侣插件（如 Day0）提供版本化只读 SQL 视图，隔离 ClipFlow 内部表结构演进。

CREATE VIEW IF NOT EXISTS v_companion_meta_v1 AS
SELECT
  1 AS contract_version,
  'clipflow-companion-v1' AS contract_name,
  23 AS min_migration_version;

CREATE VIEW IF NOT EXISTS v_companion_apps_v1 AS
SELECT
  id AS app_id,
  exe_key,
  COALESCE(NULLIF(TRIM(display_name), ''), exe_key) AS display_name,
  icon_rel_path,
  dominant_color,
  default_stage,
  privacy_mode,
  updated_at
FROM sr_apps;

CREATE VIEW IF NOT EXISTS v_companion_screen_sessions_v1 AS
SELECT
  s.id AS session_id,
  s.start_ms,
  s.end_ms,
  s.app_id,
  COALESCE(a.exe_key, '') AS exe_key,
  COALESCE(NULLIF(TRIM(a.display_name), ''), NULLIF(TRIM(a.exe_key), ''), '') AS display_name,
  a.icon_rel_path,
  a.dominant_color,
  COALESCE(t.raw_title, '') AS raw_title,
  COALESCE(t.subwindow_name, '') AS subwindow_name,
  t.domain,
  t.git_repo,
  COALESCE(s.stage, 'browse') AS stage,
  COALESCE(s.source, 'auto') AS source,
  s.manual_note,
  s.keystrokes,
  s.brief_glance
FROM sr_sessions s
LEFT JOIN sr_apps a ON a.id = s.app_id
LEFT JOIN sr_title_dict t ON t.id = s.title_id;
