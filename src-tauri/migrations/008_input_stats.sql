-- 008: 键盘记录与鼠标里程聚合统计（架构级隐私：只存聚合计数，绝不记录击键顺序与输入文本）

CREATE TABLE IF NOT EXISTS input_hourly_stats (
    day          TEXT    NOT NULL, -- 本地日期 YYYY-MM-DD
    hour         INTEGER NOT NULL, -- 0..23
    app_id       TEXT    NOT NULL, -- 小写进程/应用标识（如 code.exe）
    app_name     TEXT    NOT NULL DEFAULT '',
    app_icon     TEXT,
    keystrokes   INTEGER NOT NULL DEFAULT 0,
    mouse_counts REAL    NOT NULL DEFAULT 0, -- 原始传感器计数欧氏距离（按 DPI 换算真实手腕物理距离）
    left_clicks  INTEGER NOT NULL DEFAULT 0,
    right_clicks INTEGER NOT NULL DEFAULT 0,
    middle_clicks INTEGER NOT NULL DEFAULT 0,
    scroll_ticks INTEGER NOT NULL DEFAULT 0,
    active_secs  INTEGER NOT NULL DEFAULT 0, -- 活跃 10 秒槽累计时长
    PRIMARY KEY (day, hour, app_id)
);

CREATE INDEX IF NOT EXISTS idx_input_hourly_day ON input_hourly_stats(day);
CREATE INDEX IF NOT EXISTS idx_input_hourly_app ON input_hourly_stats(app_id, day);

CREATE TABLE IF NOT EXISTS input_key_hourly (
    day      TEXT    NOT NULL,
    hour     INTEGER NOT NULL,
    app_id   TEXT    NOT NULL,
    key_code TEXT    NOT NULL, -- 物理扫描码规范键名（如 KeyA / Space / ControlLeft）
    count    INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, hour, app_id, key_code)
);

CREATE INDEX IF NOT EXISTS idx_input_key_day ON input_key_hourly(day);
CREATE INDEX IF NOT EXISTS idx_input_key_app_day ON input_key_hourly(app_id, day);

CREATE TABLE IF NOT EXISTS input_combo_daily (
    day    TEXT    NOT NULL,
    app_id TEXT    NOT NULL,
    combo  TEXT    NOT NULL, -- 规范快捷键名（如 Ctrl+C / Alt+Tab）
    count  INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, app_id, combo)
);

CREATE INDEX IF NOT EXISTS idx_input_combo_day ON input_combo_daily(day);

-- 按键按下到松开的按压时长分布（20ms 步进，0..580ms，共 30 桶；用于 Tap vs Hold 节奏分布图）
CREATE TABLE IF NOT EXISTS input_dwell_daily (
    day       TEXT    NOT NULL,
    bucket_ms INTEGER NOT NULL,
    count     INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, bucket_ms)
);

CREATE INDEX IF NOT EXISTS idx_input_dwell_day ON input_dwell_daily(day);
