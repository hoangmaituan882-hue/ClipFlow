-- 011_screen_record_storage.sql：视觉回溯帧压缩标记与收藏保留标记（适配 ScreenMemo 存储维护策略）
ALTER TABLE sr_frames ADD COLUMN compressed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sr_frames ADD COLUMN starred INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_sr_frames_maint ON sr_frames(compressed, starred, ts_ms);
