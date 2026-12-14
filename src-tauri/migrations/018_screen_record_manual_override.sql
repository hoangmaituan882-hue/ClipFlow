-- 阶段 4 (P2-06 / D4)：标记人工纠偏的会话，规则重算与自动合并绝不覆盖人工修改结果。
ALTER TABLE sr_sessions ADD COLUMN manual_override INTEGER NOT NULL DEFAULT 0;
