-- 016_screen_record_stage3_indexes.sql：阶段 3 高频写入与维护查询索引优化（P2-01）
-- 不重写 SQLite 连接层，仅针对实测热点查询路径补充覆盖索引与按 end_ms 倒序定位索引：
-- 1) sr_sessions 按 end_ms 倒序定位（每秒 record_session_slice_with_merge）
-- 2) sr_companion_spans 按 end_ms 倒序定位（每 10 秒伴随音轨合并）
-- 3) sr_media_spans 按 end_ms 倒序定位（每 2 秒媒体轨合并）
-- 4) sr_frames 覆盖索引（ts_ms, id, bytes, compressed, starred），避免维护预览/键集分页与字节汇总触碰大字段 ocr_text/ocr_blocks_json

CREATE INDEX IF NOT EXISTS idx_sr_sessions_end_ms
  ON sr_sessions(end_ms DESC);

CREATE INDEX IF NOT EXISTS idx_sr_companion_end_ms
  ON sr_companion_spans(end_ms DESC);

CREATE INDEX IF NOT EXISTS idx_sr_media_spans_end_ms
  ON sr_media_spans(end_ms DESC);

CREATE INDEX IF NOT EXISTS idx_sr_frames_ts_maint_cover
  ON sr_frames(ts_ms, id, bytes, compressed, starred);
