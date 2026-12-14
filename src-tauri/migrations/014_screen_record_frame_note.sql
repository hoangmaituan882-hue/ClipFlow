-- 1. 单帧个人备注，支持全屏截图时间线按「有备注」筛选与详情页随手记录
ALTER TABLE sr_frames ADD COLUMN note TEXT NOT NULL DEFAULT '';

-- 2. 重建 sr_frames_fts 补齐 contentless_delete = 1（修复更新备注 / 删除单帧时 FTS5 无法删旧行的问题）
DROP TABLE IF EXISTS sr_frames_fts;
CREATE VIRTUAL TABLE sr_frames_fts USING fts5(
  tokens,
  content = '',
  contentless_delete = 1,
  tokenize = 'unicode61 remove_diacritics 2'
);
