//! 屏幕时间、灵动岛、键鼠统计、边缘便签、剪贴板与多端同步配置。

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::MailCodeSettings;

/// 上一次屏幕记忆存储维护的真实执行记录（供存储页头条与刻度卡底栏展示）。
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ScreenRecordMaintenanceRun {
    pub finished_at_ms: i64,
    pub compressed_count: usize,
    pub deleted_count: usize,
    pub bytes_freed: u64,
    pub failed_count: usize,
    pub compress_target_kb: u32,
}

/// 「屏幕时间与视觉回溯」设置（纯本地采集与隐私边界配置）。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ScreenRecordSettings {
    /// 屏幕时间界面模式：`"full"`（默认：现有完整工作台）| `"simple"`（独立简洁窗口，1:1 Screencap 风格）
    pub ui_mode: String,
    /// 是否开启后台屏幕时间统计
    pub enabled: bool,
    /// 是否开启视觉回溯抓帧（dHash 帧差去重 + 隐私守卫）
    pub capture_enabled: bool,
    /// 自定义视觉回溯图片保存目录（空字符串 = 默认 `<数据目录>/screen_record`）
    pub capture_dir: String,
    /// 全局最小截屏间隔（秒，1..=300，默认 5）
    pub capture_interval_secs: u32,
    /// 画面去重灵敏度（`"off"` | `"loose"` | `"balanced"` | `"strict"`，默认 `"balanced"`）
    pub dedupe_sensitivity: String,
    /// 是否限制每帧目标体积（关闭时按下方画质档位保存，开启后按单帧目标 KB 自动压缩）
    pub target_size_enabled: bool,
    /// 原图保存格式（`"webp"` | `"jpeg"` | `"png"`，默认 `"webp"`；无损档位生效）
    pub image_format: String,
    /// 截图画质档位：`"compact"`（省空间，默认，1920px 有损 WebP q78）| `"high"`（高清，原分辨率有损 WebP q85）| `"lossless"`（无损原图）
    pub image_quality_tier: String,
    /// 空闲多久后自动在后台执行本地 OCR 与敏感脱敏（秒，0 = 关闭，默认 120；鼠标或键盘一旦活动立即暂停并释放内存）
    pub idle_ocr_after_secs: u32,
    /// 打开窗口时若未在录制则自动开始录制
    pub auto_start_capture_on_open: bool,
    /// 全局每帧目标体积上限（KB，开启 target_size_enabled 时生效，默认 240）
    pub target_kb: u32,
    /// 帧库总空间配额（MB，100..=10000，默认 500）
    pub storage_quota_mb: u32,
    /// 帧保留天数（0 = 永久，默认 14）
    pub retention_days: u32,
    /// 历史截图压缩阈值（天，0 = 不压缩，默认 30；适配 ScreenMemo 存储维护）
    pub compress_after_days: u32,
    /// 历史压缩单张目标体积（KB，默认 240）
    pub compress_target_kb: u32,
    /// 历史截图过期清理天数（0 = 永不过期，默认 0）
    pub expire_after_days: u32,
    /// 维护时始终保留已收藏的截图（不压缩也不删除）
    pub keep_starred: bool,
    /// 每天自动执行历史压缩与过期清理
    pub auto_maintenance: bool,
    /// 最近一次存储维护执行结果
    pub last_maintenance: Option<ScreenRecordMaintenanceRun>,
    /// 键鼠无操作多少秒后判定为「离开电脑 (Away)」（30..=3600，默认 180）
    pub idle_away_secs: u32,
    /// 自动跳过浏览器无痕窗口与密码管理器
    pub skip_private_windows: bool,
    /// 落盘前自动局部涂黑敏感凭证（银行卡 / API Key / 密码）
    pub auto_redact_sensitive: bool,
    /// 防窥模糊开关（模糊应用名与截图缩略图）
    pub privacy_blur: bool,
    /// 与灵动岛联动显示实时心流 / 分心轻提
    pub island_sync: bool,
    /// 刷视频/娱乐分心达到多少分钟后触发灵动岛温和轻提（3..=60，默认 10）
    pub drift_nudge_mins: u32,
    /// 每日专注目标（分钟，默认 240 = 4h）
    pub daily_focus_goal_mins: u32,
    /// 每日分心预算上限（分钟，默认 45）
    pub daily_distract_budget_mins: u32,
    /// 遗留兼容字段（已由 `segment_duration_secs` 取代，保留以兼容旧配置反序列化，P3-03）
    pub event_window_mins: u32,
    /// AI 助手对话绑定的模型（`服务商id/模型名`，空 = 跟随全局默认 AI 模型）
    pub chat_model: String,
    /// 动态归纳与合并绑定的模型（`服务商id/模型名`，空 = 优先全局视觉模型，再跟随默认模型）
    pub moments_model: String,
    /// 遗留兼容字段（当前未接入生图管线，保留以兼容旧配置反序列化，P3-03）
    pub image_model: String,
    /// 动态分段时长（秒，默认 300 = 5 分钟；支持 300 / 900 / 1800）
    pub segment_duration_secs: u32,
    /// 单段代表帧采样间隔（秒，5..=120，默认 20）
    pub segment_sample_interval_secs: u32,
    /// 后台自动归纳新产生的待归纳时段
    pub auto_summarize: bool,
    /// 归纳后自动尝试与上一段语义合并
    pub merge_enabled: bool,
    /// 语义合并最大跨度（秒，默认 7200 = 2 小时）
    pub merge_max_span_secs: u32,
    /// 语义合并允许的最大时间间隔（秒，默认 600 = 10 分钟）
    pub merge_max_gap_secs: u32,
    /// 单次事件最多由多少段合并而来（默认 12）
    pub merge_max_events: u32,
    /// 追加到动态归纳系统提示词的个人偏好说明（可选）
    pub moments_prompt_addon: String,
    /// 屏幕时间首选 OCR 引擎：`auto` | `siliconflow` | `custom_vlm` | `paddle` | `rapid` | `system`
    pub ocr_primary_engine: String,
    /// 屏幕时间硅基流动 OCR 模型 ID（留空则跟随主设置 `settings.ocr.siliconflow_model`）
    pub ocr_siliconflow_model: String,
    /// 屏幕时间自定义视觉模型 OCR（`服务商id/模型名`，复用已连 AI 服务商，如本机 Ollama VL）
    pub ocr_custom_model: String,
    /// 后台云端大模型 OCR 升级策略：`background_slow`（默认：本地快扫+后台限速补全）| `smart_low_conf` | `manual` | `local_only`
    pub ocr_upgrade_mode: String,
    /// 抓帧 OCR 模式（方案 Y）：
    /// - `"deferred"`（默认）：抓帧时仅轻量去重落盘，0 后台 OCR 常驻内存；搜索或点「空闲补识」时按需识别+涂黑并立即释放引擎
    /// - `"realtime"`：抓帧同步执行本地 OCR 与敏感像素涂黑（旧实时模式）
    pub capture_ocr_mode: String,
    /// OCR 失败/离线/限流时是否自动按降级链回退
    pub ocr_auto_fallback: bool,
    /// OCR 有序后备降级链（默认 `["paddle", "rapid", "system"]`）
    pub ocr_fallback_chain: Vec<String>,
    /// 低于该可信度阈值（0.3..=0.95，默认 0.78）的帧优先排队升级
    pub ocr_confidence_threshold: f32,
    /// 后台云端 OCR 最小请求间隔（秒，3..=300，默认 10，保护互联网接口不触发限流）
    pub ocr_cloud_min_interval_secs: u32,
    /// 每日后台云端 OCR 帧数上限（0 = 不限制，默认 600）
    pub ocr_cloud_daily_cap: u32,
    /// 显式授权：允许将已完成本地脱敏的截帧发送至云端/视觉大模型 OCR（默认关闭，旧配置不自动推定授权）
    pub allow_cloud_ocr: bool,
    /// 显式授权：允许将屏幕动态时段发送至 AI 模型生成语义归纳（默认关闭）
    pub allow_ai_moments: bool,
    /// 显式授权：允许屏幕记忆 AI 助手将本机屏幕记忆上下文发送至 AI 模型（默认关闭）
    pub allow_ai_assistant: bool,
    /// 显式授权：允许 Life 日常手记调用 AI 模型润色当日活动（默认关闭，关闭时纯本地生成）
    pub allow_ai_life: bool,
    /// 健康提醒、周一报告弹窗与免打扰推迟配置（移植自 Echo 通知系统并适配灵动岛）
    #[serde(default)]
    pub notifications: ScreenTimeNotificationSettings,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Default for ScreenRecordSettings {
    fn default() -> Self {
        Self {
            ui_mode: "full".into(),
            enabled: true,
            capture_enabled: false,
            capture_dir: String::new(),
            capture_interval_secs: 5,
            dedupe_sensitivity: "balanced".into(),
            target_size_enabled: false,
            image_format: "webp".into(),
            image_quality_tier: "compact".into(),
            idle_ocr_after_secs: 120,
            auto_start_capture_on_open: false,
            target_kb: 240,
            storage_quota_mb: 500,
            retention_days: 14,
            compress_after_days: 30,
            compress_target_kb: 240,
            expire_after_days: 0,
            keep_starred: true,
            auto_maintenance: false,
            last_maintenance: None,
            idle_away_secs: 180,
            skip_private_windows: true,
            auto_redact_sensitive: true,
            privacy_blur: false,
            island_sync: true,
            drift_nudge_mins: 10,
            daily_focus_goal_mins: 240,
            daily_distract_budget_mins: 45,
            event_window_mins: 5,
            chat_model: String::new(),
            moments_model: String::new(),
            image_model: String::new(),
            segment_duration_secs: 300,
            segment_sample_interval_secs: 20,
            auto_summarize: false,
            merge_enabled: true,
            merge_max_span_secs: 7200,
            merge_max_gap_secs: 600,
            merge_max_events: 12,
            moments_prompt_addon: String::new(),
            ocr_primary_engine: "auto".into(),
            ocr_siliconflow_model: String::new(),
            ocr_custom_model: String::new(),
            ocr_upgrade_mode: "local_only".into(),
            capture_ocr_mode: "deferred".into(),
            ocr_auto_fallback: true,
            ocr_fallback_chain: vec!["paddle".into(), "rapid".into(), "system".into()],
            ocr_confidence_threshold: 0.78,
            ocr_cloud_min_interval_secs: 10,
            ocr_cloud_daily_cap: 600,
            allow_cloud_ocr: false,
            allow_ai_moments: false,
            allow_ai_assistant: false,
            allow_ai_life: false,
            notifications: ScreenTimeNotificationSettings::default(),
            extra: Map::new(),
        }
    }
}

/// 单个应用的每日使用额度提醒（移植自 Mystic-Stars/echo `AppLimitConfig`）。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct AppUsageLimit {
    pub exe_key: String,
    pub display_name: String,
    pub minutes_per_day: u32,
    pub enabled: bool,
}

impl Default for AppUsageLimit {
    fn default() -> Self {
        Self {
            exe_key: String::new(),
            display_name: String::new(),
            minutes_per_day: 60,
            enabled: true,
        }
    }
}

/// 屏幕时间 × 灵动岛健康提醒、周一报告提醒与免打扰配置（移植自 Mystic-Stars/echo 通知系统）。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct ScreenTimeNotificationSettings {
    /// 久坐提醒开关
    pub sedentary_enabled: bool,
    /// 连续活跃多少分钟触发久坐提醒（15..=240，默认 50）
    pub sedentary_minutes: u32,
    /// 离开多少分钟以上视为已休息并重置久坐/护眼计时（1..=60，默认 5）
    pub sedentary_break_minutes: u32,
    /// 护眼 20-20-20 提醒开关（默认关闭）
    pub eye_enabled: bool,
    /// 护眼提醒间隔（分钟，10..=120，默认 20）
    pub eye_interval_minutes: u32,
    /// 深夜提醒开关（默认开启）
    pub late_night_enabled: bool,
    /// 过了此时刻仍在使用时每晚提醒一次（`HH:MM`，默认 `"00:30"`）
    pub late_night_after: String,
    /// 按应用的每日使用额度（80% / 100% 各轻提一次）
    pub app_limits: Vec<AppUsageLimit>,
    /// 每周一打开屏幕时间时自动弹窗提示查看上周周报（默认开启）
    pub weekly_report_prompt: bool,
    /// 全屏游戏/视频或 PPT 演示时自动推迟提醒（默认开启）
    pub dnd_when_fullscreen: bool,
    /// 跟随系统安静时间 / 专注模式（默认开启）
    pub dnd_follow_focus_assist: bool,
    /// 免打扰期间被推迟的提醒最长保留分钟数，超时作废防轰炸（5..=240，默认 30）
    pub dnd_max_defer_minutes: u32,
    /// 自定义安静时段免打扰（默认关闭）
    pub dnd_quiet_hours: bool,
    /// 安静时段起点（`HH:MM`，默认 `"23:00"`）
    pub dnd_quiet_start: String,
    /// 安静时段终点（`HH:MM`，默认 `"07:00"`）
    pub dnd_quiet_end: String,
    /// 全屏/免打扰期间对灵动岛计时器与便签提醒也静音延后至退出全屏后补弹（默认开启）
    pub dnd_defer_timers: bool,
}

impl Default for ScreenTimeNotificationSettings {
    fn default() -> Self {
        Self {
            sedentary_enabled: true,
            sedentary_minutes: 50,
            sedentary_break_minutes: 5,
            eye_enabled: false,
            eye_interval_minutes: 20,
            late_night_enabled: true,
            late_night_after: "00:30".into(),
            app_limits: Vec::new(),
            weekly_report_prompt: true,
            dnd_when_fullscreen: true,
            dnd_follow_focus_assist: true,
            dnd_max_defer_minutes: 30,
            dnd_quiet_hours: false,
            dnd_quiet_start: "23:00".into(),
            dnd_quiet_end: "07:00".into(),
            dnd_defer_timers: true,
        }
    }
}

/// 灵动岛天气已保存的城市条目（支持中国大陆 9 位中国天气网区县编码与全球经纬度）。
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct WeatherCity {
    /// 完整层级地名（例如「余杭区 · 杭州市 · 浙江省 · 中国」或「Tokyo · Japan」）
    pub name: String,
    pub latitude: f64,
    pub longitude: f64,
    /// 中国天气网 9 位区县编号（如 `101210106`），非大陆地区留空
    pub location_id: String,
    /// 两位国家/地区代码（如 `CN`、`JP`、`US`）
    pub country_code: String,
    /// IANA 时区名（如 `Asia/Shanghai`）
    pub time_zone: String,
}

/// 屏幕顶部「灵动岛」设置（外形与动效移植自 Bloom，小组件数据全部来自本机已有功能）。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct IslandSettings {
    /// 是否启用灵动岛
    pub enabled: bool,
    pub toolbar_enabled: bool,
    /// 启用的小组件及顺序：calendar | weather | bento | shelf | focus | system | year | input
    pub widgets: Vec<String>,
    /// 前台全屏时自动隐藏
    pub hide_in_fullscreen: bool,
    /// 日历从周一开始
    pub monday_first: bool,
    /// 岛体外形：`attached`（贴着屏幕顶边，默认）| `floating`（离开顶边的悬浮胶囊）
    pub style: String,
    /// 尺寸模式：`auto`（按屏幕分辨率与内容自适应）| `compact` | `standard` | `large`
    pub size_mode: String,
    /// 液态毛玻璃材质（半透明深底 + 细高光描边）
    pub glass: bool,
    /// 播放音乐且匹配到同步歌词时，收起态显示细长歌词胶囊
    pub lyric_pill: bool,
    /// 显示系统里正在播放的音乐 / 视频
    pub show_media: bool,
    /// 音量调节、蓝牙设备连接时在岛上提示
    pub show_hud: bool,
    /// 拦截 Windows 系统自带的音量调节弹窗（交由灵动岛统一显示）
    pub hide_system_volume_osd: bool,
    /// 复制、截图、识字完成时在岛上弹出内容预览
    pub show_copy: bool,
    /// ClipFlow 的通知从岛上弹出，不再从右下角弹
    pub replace_toasts: bool,
    /// 收起态空闲时在胶囊内显示当前天气图标与温度
    pub weather_compact: bool,
    /// 未来 2 小时即将降水时在灵动岛弹出一次短临降雨/降雪提醒
    pub weather_rain_alerts: bool,
    /// 当前城市发布新气象预警时在灵动岛弹出分级预警横幅
    pub weather_warnings: bool,
    /// 天气温度单位：`c`（摄氏 °C，默认）| `f`（华氏 °F）
    pub weather_unit: String,
    /// 天气卡片展开尺寸：`compact`（横卡）| `medium`（中卡）| `tall`（纵卡）
    pub weather_card_size: String,
    /// 天气已保存城市（最多 10 个）
    pub weather_cities: Vec<WeatherCity>,
    /// 当前选中城市索引：-1 = 自动定位，0..N = `weather_cities` 对应项
    pub weather_selected: i32,
    /// 收起态模式：`ticker`（常态循环缺口条，默认，彻底取消左右小球）| `classic`（经典单槽，仅保留非计时器伴随圆泡）
    pub collapsed_mode: String,
    /// 常态循环缺口条启用的槽位及顺序：timers | clock | weather | screentime | media | calendar | system | year | input
    pub ticker_items: Vec<String>,
    /// 循环缺口条自动切换间隔（秒，0 表示仅手动滚轮切换，默认 5）
    pub ticker_interval_sec: u32,
    /// 有计时器运行时的循环策略：`timers_only`（专注优先，仅轮播运行中的计时器，默认）| `mix`（与常态槽混排轮播）
    pub ticker_timers_priority: String,
    /// 循环缺口条多槽位时在左侧方徽右上角显示计数圆章（历史兼容保留）
    pub ticker_show_count_badge: bool,
    /// 开启灵动岛开发者实验室（在主窗口灵动岛页显示「开发者」调试页）
    pub developer_mode: bool,
    /// 实验特性：微动活图标（天气/咖啡/系统/专注等图标的柔和无感微律动）
    pub living_icons: bool,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Default for IslandSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            toolbar_enabled: false,
            widgets: vec![
                "calendar".into(),
                "weather".into(),
                "controls".into(),
                "screentime".into(),
                "bento".into(),
                "shelf".into(),
                "focus".into(),
                "system".into(),
                "year".into(),
                "input".into(),
            ],
            hide_in_fullscreen: true,
            monday_first: true,
            style: "attached".into(),
            size_mode: "auto".into(),
            glass: false,
            lyric_pill: true,
            show_media: true,
            show_hud: true,
            hide_system_volume_osd: true,
            show_copy: true,
            replace_toasts: true,
            weather_compact: true,
            weather_rain_alerts: true,
            weather_warnings: true,
            weather_unit: "c".into(),
            weather_card_size: "compact".into(),
            weather_cities: Vec::new(),
            weather_selected: -1,
            collapsed_mode: "ticker".into(),
            ticker_items: vec![
                "timers".into(),
                "clock".into(),
                "weather".into(),
                "screentime".into(),
                "media".into(),
                "calendar".into(),
            ],
            ticker_interval_sec: 5,
            ticker_timers_priority: "timers_only".into(),
            ticker_show_count_badge: true,
            developer_mode: false,
            living_icons: false,
            extra: Map::new(),
        }
    }
}

/// 输入统计与鼠标物理里程统计设置（纯本地聚合计数，绝不记录输入原文）。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct InputStatsSettings {
    /// 是否开启后台键鼠统计
    pub enabled: bool,
    /// 鼠标硬件 DPI（用于根据 Raw Input 硬件位移换算物理手腕移动距离）
    pub mouse_dpi: u32,
    /// 每日按键目标（用于 24h 节律卡片的周目标进度条）
    pub daily_key_goal: u32,
    /// 是否忽略长按按键时的系统自动连发（Auto-Repeat）
    pub ignore_auto_repeat: bool,
    /// 自动清理多少天之前的输入统计：0 = 永久保留 | 30 | 90 | 180 | 365
    pub retention_days: u32,
    /// 隐私排除名单（小写进程文件名或标识，如 1password.exe、bitwarden.exe），命中时完全跳过记录
    pub excluded_apps: Vec<String>,
    /// 是否启用自动外设识别与定制化适配
    pub auto_adapt_hardware: bool,
    /// 用户指定的主键盘指纹（空字符串则自动跟随当前活跃物理键盘）
    pub selected_keyboard_id: String,
    /// 用户指定的主鼠标指纹（空字符串则自动跟随当前活跃物理鼠标）
    pub selected_mouse_id: String,
    /// 自定义键盘显示名（留空则展示自动检测到的真实型号）
    pub custom_keyboard_name: String,
    /// 自定义鼠标显示名（留空则展示自动检测到的真实型号）
    pub custom_mouse_name: String,
    /// 键盘配列：`tkl87`（87 键）| `compact75`（75% 80/84 键）| `compact65`（65%）| `full104`（104 全尺寸）
    pub keyboard_layout: String,
    /// 键盘材质配色：`silver` | `obsidian` | `frost` | `cobalt`
    pub keyboard_finish: String,
    /// 鼠标模具轮廓：`symmetrical` | `ergonomic` | `compact`
    pub mouse_shape: String,
    /// 鼠标材质配色：`obsidian` | `frost` | `silver` | `cobalt`
    pub mouse_finish: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Default for InputStatsSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            mouse_dpi: 800,
            daily_key_goal: 8000,
            ignore_auto_repeat: true,
            retention_days: 0,
            excluded_apps: vec![
                "1password.exe".into(),
                "bitwarden.exe".into(),
                "keepass.exe".into(),
                "keepassxc.exe".into(),
                "enpass.exe".into(),
                "lastpass.exe".into(),
            ],
            auto_adapt_hardware: true,
            selected_keyboard_id: String::new(),
            selected_mouse_id: String::new(),
            custom_keyboard_name: String::new(),
            custom_mouse_name: String::new(),
            keyboard_layout: "tkl87".into(),
            keyboard_finish: "silver".into(),
            mouse_shape: "symmetrical".into(),
            mouse_finish: "obsidian".into(),
            extra: Map::new(),
        }
    }
}

/// 边缘常驻便签设置（复刻 Hold My Notes + 多边吸附 / Markdown 待办 / 自定义字体与色板 / 云同步）。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct NotesSettings {
    /// 是否启用边缘常驻便签牌组
    pub enabled: bool,
    /// 吸附屏幕边缘：`right`（右侧，默认）| `left`（左侧）| `bottom`（底部）
    pub dock_edge: String,
    /// 边缘静息样式：`dots`（药丸彩条，默认）| `stack`（叠层便签栈）
    pub dock_style: String,
    /// 便签正文字体：yozai | wenkai | clawd-mono | pinru | allseto | zhushi | sans | custom
    pub font_style: String,
    /// `font_style == "custom"` 时使用的自定义字体家族名
    pub custom_font: String,
    /// 便签正文字号（13..=24，默认 17）
    pub font_size: u32,
    /// 便签正文字重（100..=800，默认 400；Clawd Mono 支持 100–800 连续可变字重，杨任东竹石体支持 200–800 七档实字重）
    pub font_weight: u32,
    /// 新建便签默认颜色：yellow | coral | green | blue | purple | #RRGGBB
    pub default_color: String,
    pub default_appearance: Option<serde_json::Value>,
    pub default_note_font: String,
    /// 用户自定义色板（最多 6 个 `#RRGGBB` 柔和色块）
    pub custom_palette: Vec<String>,
    /// 打开便签时默认以 Markdown 渲染视图展示（随时可切回编辑）
    pub markdown_preview: bool,
    /// 启用云同步（随 WebDAV 网盘 / 局域网同步自动端到端加密同步便签）
    pub cloud_sync: bool,
    /// 自定义便签同步文件夹路径（非空时自动输出带 YAML Frontmatter 的 `.md` 文件并实时双向同步，兼容 Obsidian）
    pub notes_folder: String,
    /// 前台全屏视频/游戏时自动隐藏边缘药丸
    pub hide_in_fullscreen: bool,
    /// 截图时自动隐藏边缘药丸（WDA_EXCLUDEFROMCAPTURE）
    pub exclude_from_capture: bool,
    /// 静息药丸沿吸附边缘的位置比例（0.12..=0.88；左右边为纵坐标，底边为横坐标）
    pub dock_y_ratio: f64,
    /// 便签定时/倒计时/软件提醒到期时播放轻柔木质提示音
    pub reminder_sound: bool,
    /// 便签录完语音后自动调用云端/本地 ASR 接口转为文字附注
    pub voice_auto_transcribe: bool,
    /// 自定义语音转录接口地址（留空自动复用硅基流动 / OpenAI 兼容服务商）
    pub voice_asr_base_url: String,
    /// 自定义语音转录模型名（留空默认 `FunAudioLLM/SenseVoiceSmall` 或 `whisper-1`）
    pub voice_asr_model: String,
    /// 所有笔记与主窗口便签页的浏览布局：`shelf`（书架画布，默认）| `classic`（原版左右双栏回退）
    pub manager_layout: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Default for NotesSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            dock_edge: "right".into(),
            dock_style: "dots".into(),
            font_style: "yozai".into(),
            custom_font: String::new(),
            font_size: 17,
            font_weight: 400,
            default_color: "green".into(),
            default_appearance: None,
            default_note_font: String::new(),
            custom_palette: Vec::new(),
            markdown_preview: false,
            cloud_sync: true,
            notes_folder: String::new(),
            hide_in_fullscreen: true,
            exclude_from_capture: true,
            dock_y_ratio: 0.5,
            reminder_sound: true,
            voice_auto_transcribe: true,
            voice_asr_base_url: String::new(),
            voice_asr_model: String::new(),
            manager_layout: "shelf".into(),
            extra: Map::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ClipboardSettings {
    pub enabled: bool,
    /// bottom | yabbistir | vertical
    pub panel_style: String,
    /// 面板带玻璃（macOS 26 起是液态玻璃；关掉是不透明的纯色底，给配置低的电脑用）
    pub panel_blur: bool,
    /// 底部样式贴边：直角、紧贴屏幕底部（不贴边是四周留空的悬浮圆角卡片）
    pub panel_docked: bool,
    /// 底部样式贴着屏幕最底下、盖在程序坞上面（macOS；关掉是停在程序坞上方）
    pub panel_over_dock: bool,
    /// 面板弹出 / 收起的动画
    pub panel_animation: bool,
    /// 剪贴板面板内存策略：`idle_5m`（默认，空闲 5 分钟后自动释放）| `release_on_close`（关闭后立即释放）| `keep_alive`（始终常驻）
    pub panel_memory_mode: String,
    /// 按住 Shift 的悬浮预览多大：small | medium | large
    pub peek_size: String,
    /// 卡片条滚轮的手感：smooth = 带惯性、跟手的新手感 | classic = 原来那种
    pub scroll_feel: String,
    /// 面板里点一下就粘贴（默认要双击，单击只是选中）
    pub single_click_paste: bool,
    pub max_text_mb: u32,
    pub max_image_mb: u32,
    /// 尊重应用的"不要记录"标记（密码管理器）。默认关闭 = 全量记录（铁律 6）
    pub respect_privacy_flag: bool,
    pub use_blacklist: bool,
    /// 黑名单：可执行文件名（小写），如 `keepass.exe`
    pub blacklist: Vec<String>,
    /// 0 = 永久保留
    pub retention_days: u32,
    /// 0 = 不限条数
    pub retention_max_items: u32,
    /// 读「信息」里 iPhone 转发来的短信，认出验证码自动复制（macOS，要完全磁盘访问权限）
    pub sms_codes: bool,
    /// 剪贴板里的验证码打码显示（鼠标放到眼睛图标上才显示）
    pub otp_mask: bool,
    /// 验证码在剪贴板历史里留多久（秒），0 = 不删。置顶、收藏的不删
    pub otp_expire_secs: u32,
    /// 连邮箱读新邮件里的验证码（见 `otp::mail`）
    pub mail_codes: MailCodeSettings,
    /// 智能推荐交给 AI 模型挑（会把当前窗口认出的文字和最近剪贴板的摘要发给设置里的 AI 服务商）。
    /// 关掉 = 只在本机按词打分
    pub smart_ai: bool,
    /// 智能推荐用哪个模型（"服务商 id/模型"），空 = 跟「AI 对话」的默认模型。挑个快的小模型推荐会快很多
    pub smart_model: String,
    /// 智能推荐水珠的颜色：warm | ocean | pearl | mint | violet（面板光晕跟着它），默认海蓝
    pub orb_color: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// 多端同步（规格 09）。账号密码、同步密码不在这里（在数据库 `secrets` 表）。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct SyncSettings {
    /// 本机在其他设备上显示的名字；空 = 计算机名
    pub device_name: String,
    /// 局域网同步：本机开一个服务，其他设备输入本机的设备码、本机同意后加入
    pub lan_enabled: bool,
    pub lan_port: u16,
    /// 允许手机浏览器 / 快捷指令连接（不用装 App）
    pub web_enabled: bool,
    /// WebDAV 网盘同步（坚果云，或者用 Alist 等挂成 WebDAV 的 115 之类）
    pub webdav_enabled: bool,
    pub webdav_url: String,
    pub webdav_user: String,
    /// 网盘上放同步数据的文件夹
    pub webdav_folder: String,
    /// 多久查一次网盘（秒）。坚果云免费账号半小时限 600 次请求，别太勤
    pub webdav_interval: u32,
    /// 图片也同步
    pub send_images: bool,
    /// 单张图片上限（MB），超过的不同步
    pub max_image_mb: u32,
    /// 收到其他设备刚复制的内容，直接放进本机剪贴板（Ctrl+V 就能粘）
    pub auto_write: bool,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Default for SyncSettings {
    fn default() -> Self {
        Self {
            device_name: String::new(),
            lan_enabled: false,
            lan_port: 47380,
            web_enabled: true,
            webdav_enabled: false,
            webdav_url: "https://dav.jianguoyun.com/dav/".into(),
            webdav_user: String::new(),
            webdav_folder: "DATO-OCR".into(),
            webdav_interval: 15,
            send_images: true,
            max_image_mb: 10,
            auto_write: true,
            extra: Map::new(),
        }
    }
}

impl Default for ClipboardSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            panel_style: "bottom".into(),
            // macOS 默认带玻璃；Windows 照旧默认不带
            panel_blur: cfg!(target_os = "macos"),
            panel_docked: false,
            panel_over_dock: false,
            panel_animation: true,
            panel_memory_mode: "idle_5m".into(),
            peek_size: "medium".into(),
            scroll_feel: "smooth".into(),
            single_click_paste: false,
            max_text_mb: 5,
            max_image_mb: 30,
            respect_privacy_flag: false,
            use_blacklist: false,
            blacklist: Vec::new(),
            retention_days: 0,
            retention_max_items: 0,
            sms_codes: false,
            otp_mask: true,
            otp_expire_secs: 60,
            mail_codes: MailCodeSettings::default(),
            smart_ai: false,
            smart_model: String::new(),
            orb_color: "ocean".into(),
            extra: Map::new(),
        }
    }
}

fn sanitize_hhmm(raw: &str, fallback: &str) -> String {
    let trimmed = raw.trim();
    if let Some((h, m)) = trimmed.split_once(':') {
        if let (Ok(hh), Ok(mm)) = (h.parse::<u32>(), m.parse::<u32>()) {
            if hh < 24 && mm < 60 {
                return format!("{hh:02}:{mm:02}");
            }
        }
    }
    fallback.to_string()
}

pub(super) fn sanitize_sr_notifications(n: &mut ScreenTimeNotificationSettings) {
    n.sedentary_minutes = n.sedentary_minutes.clamp(15, 240);
    n.sedentary_break_minutes = n.sedentary_break_minutes.clamp(1, 60);
    n.eye_interval_minutes = n.eye_interval_minutes.clamp(10, 120);
    n.dnd_max_defer_minutes = n.dnd_max_defer_minutes.clamp(5, 240);
    n.late_night_after = sanitize_hhmm(&n.late_night_after, "00:30");
    n.dnd_quiet_start = sanitize_hhmm(&n.dnd_quiet_start, "23:00");
    n.dnd_quiet_end = sanitize_hhmm(&n.dnd_quiet_end, "07:00");
    n.app_limits.retain(|l| !l.exe_key.trim().is_empty());
    for l in &mut n.app_limits {
        l.exe_key = l.exe_key.trim().to_ascii_lowercase();
        l.display_name = l.display_name.trim().to_string();
        l.minutes_per_day = l.minutes_per_day.clamp(5, 720);
    }
    n.app_limits.truncate(32);
}

/// 专注计时器配置（展示形态、全屏策略、静态自动暂停与悬浮窗位置记忆）。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct FocusSettings {
    /// `"auto"` | `"floating"` | `"island"` | `"none"`（默认 `"auto"`）
    pub display_mode: String,
    /// `"auto"` | `"always_on_top"` | `"hide"`（默认 `"auto"`）
    pub fullscreen_policy: String,
    pub click_through_in_fullscreen: bool,
    /// 默认静态画面自动暂停阈值（秒，0 = 关闭，非零钳制在 60..=1800，默认 300）
    pub default_static_pause_secs: u32,
    pub sound_enabled: bool,
    pub widget_x: Option<f64>,
    pub widget_y: Option<f64>,
    pub widget_monitor: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Default for FocusSettings {
    fn default() -> Self {
        Self {
            display_mode: "auto".into(),
            fullscreen_policy: "auto".into(),
            click_through_in_fullscreen: true,
            default_static_pause_secs: 300,
            sound_enabled: true,
            widget_x: None,
            widget_y: None,
            widget_monitor: None,
            extra: Map::new(),
        }
    }
}

pub(super) fn sanitize_focus(f: &mut FocusSettings) {
    if !matches!(f.display_mode.as_str(), "auto" | "floating" | "island" | "none") {
        f.display_mode = "auto".into();
    }
    if !matches!(f.fullscreen_policy.as_str(), "auto" | "always_on_top" | "hide") {
        f.fullscreen_policy = "auto".into();
    }
    if f.default_static_pause_secs != 0 {
        f.default_static_pause_secs = f.default_static_pause_secs.clamp(60, 1800);
    }
    if f.widget_x.is_some_and(|v| !v.is_finite()) {
        f.widget_x = None;
    }
    if f.widget_y.is_some_and(|v| !v.is_finite()) {
        f.widget_y = None;
    }
    if let Some(ref mut m) = f.widget_monitor {
        let trimmed = m.trim().to_string();
        if trimmed.is_empty() {
            f.widget_monitor = None;
        } else {
            *m = trimmed;
        }
    }
}

/// 检查更新。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct UpdateSettings {
    /// 自动检查更新（启动后一次，之后每 6 小时）
    pub auto_check: bool,
    /// cn = 国内（Gitee）| global = 国外（GitHub）；连不上会自动试另一个
    pub channel: String,
    /// 用户点了"不显示更新提示"的版本：这个版本不再提示，有更新的再提示
    pub skipped_version: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Default for UpdateSettings {
    fn default() -> Self {
        Self {
            auto_check: true,
            channel: "cn".into(),
            skipped_version: String::new(),
            extra: Map::new(),
        }
    }
}
