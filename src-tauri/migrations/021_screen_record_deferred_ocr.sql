-- 方案 Y：延迟按需本地 OCR 与原子文件版本（列由 storage/mod.rs 幂等补齐，本脚本负责存量回填与索引创建）
--
-- 状态语义：
-- - 'pending'：延迟模式新抓帧，尚未完成本地 OCR 与敏感像素涂黑；严格禁止流向任何云端/AI/MCP/导出/压缩出口
-- - 'done'   ：已完成本地 OCR（以及开启自动脱敏时的敏感涂黑检查）
-- - 'failed' ：本地 OCR 或敏感涂黑失败，记录 ocr_error 防止批量补识死循环，仍禁止外发/导出
-- - 'legacy' ：迁移前存量且 redactions_json IS NULL 的历史帧（绝不误标为 pending，也不作为脱敏证明放行云端）

UPDATE sr_frames
SET ocr_status = 'done'
WHERE redactions_json IS NOT NULL
  AND ocr_status = 'legacy';

CREATE INDEX IF NOT EXISTS idx_sr_frames_ocr_status_ts
    ON sr_frames (ocr_status, ts_ms DESC, id DESC);
