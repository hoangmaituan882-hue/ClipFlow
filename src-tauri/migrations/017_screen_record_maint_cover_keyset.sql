-- 017_screen_record_maint_cover_keyset.sql：确保已应用旧版 016 的数据库重建 sr_frames 覆盖索引，
-- 将 id 置于 ts_ms 之后以原生支持 (ts_ms, id) 键集分页（Item 4 / Evidence #3）

DROP INDEX IF EXISTS idx_sr_frames_ts_maint_cover;

CREATE INDEX idx_sr_frames_ts_maint_cover
  ON sr_frames(ts_ms, id, bytes, compressed, starred);
