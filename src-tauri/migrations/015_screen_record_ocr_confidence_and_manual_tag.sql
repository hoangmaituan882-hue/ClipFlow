-- 015_screen_record_ocr_confidence_and_manual_tag.sql：
-- 1. 截帧 OCR 引擎来源、可信度、降级标记与异步升级时间戳；
-- 2. 手动补充空白时段的离线活动标签（归类并入现有或新活动分类，来源保持 source = 'manual'）。

ALTER TABLE sr_frames ADD COLUMN ocr_engine TEXT NOT NULL DEFAULT 'system';
ALTER TABLE sr_frames ADD COLUMN ocr_confidence REAL;
ALTER TABLE sr_frames ADD COLUMN ocr_degraded INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sr_frames ADD COLUMN ocr_upgraded_at INTEGER;

ALTER TABLE sr_sessions ADD COLUMN manual_tag TEXT;
