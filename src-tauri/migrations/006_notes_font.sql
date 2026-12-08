-- 每条便签独立自定义字体（空字符串表示跟随全局默认字体设置）
ALTER TABLE notes ADD COLUMN font TEXT NOT NULL DEFAULT '';
