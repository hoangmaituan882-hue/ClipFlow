-- 阶段 4 (P1-10 / D5)：动态分段持久化失败重试次数与指数退避时间戳
ALTER TABLE sr_segments ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sr_segments ADD COLUMN next_retry_at INTEGER NOT NULL DEFAULT 0;
