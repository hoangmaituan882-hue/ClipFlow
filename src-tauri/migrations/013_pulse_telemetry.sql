-- 013_pulse_telemetry.sql：时脉（Pulse Timeline）多轨硬件/音频/媒体遥测存储
-- 工程原则：每类采集均独立开关；未开启或传感器不可用时严格存 NULL，绝不写 0 污染统计均值。

CREATE TABLE IF NOT EXISTS sr_telemetry_samples (
  ts_ms             INTEGER PRIMARY KEY,
  period_ms         INTEGER NOT NULL DEFAULT 2000,
  cpu_pct           REAL,
  mem_used_mb       REAL,
  mem_total_mb      REAL,
  gpu_name          TEXT,
  gpu_pct           REAL,
  vram_used_mb      REAL,
  vram_total_mb     REAL,
  net_rx_mbps       REAL,
  net_tx_mbps       REAL,
  disk_read_mbps    REAL,
  disk_write_mbps   REAL,
  audio_out_pct     REAL,
  audio_in_pct      REAL,
  battery_pct       REAL,
  power_state       TEXT
);

CREATE TABLE IF NOT EXISTS sr_media_spans (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  start_ms          INTEGER NOT NULL,
  end_ms            INTEGER NOT NULL,
  title             TEXT NOT NULL,
  artist            TEXT NOT NULL DEFAULT '',
  album             TEXT NOT NULL DEFAULT '',
  app_id            TEXT NOT NULL DEFAULT '',
  playing           INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_sr_media_spans_time ON sr_media_spans(start_ms, end_ms);
