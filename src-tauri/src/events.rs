//! Rust → 前端事件名。前端对应的类型定义在 `src/lib/events.ts`。

pub const SETTINGS_CHANGED: &str = "settings-changed";
pub const VISUALS_CHANGED: &str = "visuals-changed";

pub const CAPTURE_SESSION_START: &str = "capture-session-start";
pub const CAPTURE_SESSION_END: &str = "capture-session-end";
/// 遮罩打开期间又按了截图类热键（F2/F3）：转发给遮罩，对当前选区执行对应动作
pub const CAPTURE_HOTKEY: &str = "capture-hotkey";

pub const LONGSHOT_PROGRESS: &str = "longshot-progress";
pub const LONGSHOT_LIVE: &str = "longshot-live";
pub const LONGSHOT_STATE: &str = "longshot-state";
pub const GIF_STATE: &str = "gif-state";
pub const GIF_PROGRESS: &str = "gif-progress";
/// 录制时按下了一个键（按键显示用），带显示的写法：⌘C、⏎……
pub const RECORD_KEY: &str = "record-key";
/// 录制准备开始 / 结束（所有遮罩都收：不压暗、穿透）
pub const RECORD_PREP: &str = "record-prep";
/// 录制准备时的鼠标（遮罩穿透了收不到）：位置、按着的键、滚轮，给鼠标效果预览用
pub const RECORD_PREP_POINTER: &str = "record-prep-pointer";
/// 剪辑窗口：有一段新录的要剪（负载是这段的 id）
pub const RECORD_EDIT: &str = "record-edit";

pub const CLIPBOARD_CHANGED: &str = "clipboard-changed";
pub const CLIPBOARD_PANEL_SHOW: &str = "clipboard-panel-show";
/// 大预览窗口要显示哪一条（剪贴板记录 ID）
pub const CLIP_PREVIEW: &str = "clip-preview";
/// 按住 Shift 的悬浮预览：看哪一条（null = 收起）
pub const CLIP_PEEK: &str = "clip-peek";
/// yabbistir 光标模式的侧边预览（{ id, showsHints } 或 null）
pub const CLIP_PEEK_YAB: &str = "clip-peek-yab";
/// 拖卡片时的影子：拖着的那几条（空数组 = 收起）
pub const CLIP_GHOST: &str = "clip-ghost";
/// 拖卡片时鼠标下面是不是输入框（影子缩小表示松手就贴在这儿）
pub const CLIP_GHOST_TARGET: &str = "clip-ghost-target";
/// 拖卡片时松开了鼠标（发给开始拖的那个窗口，带着松手时在不在那个窗口外面）。macOS 上鼠标拖出窗口、
/// 窗口设成鼠标穿透后，页面收不到移动和松开，靠 Rust 盯着鼠标告诉它
pub const CLIP_GHOST_RELEASED: &str = "clip-ghost-released";
/// 拖卡片时鼠标出了开始拖的那个窗口（面板该让开了）
pub const CLIP_GHOST_LEFT: &str = "clip-ghost-left";
/// 系统原生拖拽卡片开始了（macOS；截好了拖动图像，系统接管了拖动）
#[cfg(target_os = "macos")]
pub const CLIP_NATIVE_DRAG_BEGIN: &str = "clip-native-drag-begin";
/// 系统原生拖拽卡片结束（macOS）：{ accepted, inside }
#[cfg(target_os = "macos")]
pub const CLIP_NATIVE_DRAG_END: &str = "clip-native-drag-end";
/// 多端同步的状态变了（设备上下线、有人申请加入、网盘同步结果…）
pub const SYNC_CHANGED: &str = "sync-changed";
/// 检查更新 / 下载安装的状态变了
pub const UPDATE_STATUS: &str = "update-status";

pub const LIBRARY_CHANGED: &str = "library-changed";
/// 截图库批量/空闲本地识字进度
pub const LIBRARY_OCR_PROGRESS: &str = "library-ocr-progress";
pub const OCR_JOB: &str = "ocr-job";
pub const OCR_HISTORY_CHANGED: &str = "ocr-history-changed";
/// PaddleOCR 引擎下载进度
pub const OCR_ENGINE_DOWNLOAD: &str = "ocr-engine-download";
/// 本地公式识别模型的下载进度（`ocr::latex::DownloadStatus`）
pub const OCR_LATEX_DOWNLOAD: &str = "ocr-latex-download";

pub const TOAST: &str = "toast";
/// 本程序要截图了：开着毛玻璃的面板换成实心底（true）/ 换回来（false），见 `wm::GlassSnapshot`
pub const GLASS_SNAPSHOT: &str = "glass-snapshot";
pub const NAVIGATE: &str = "navigate";
pub const TRANSLATE_REQUEST: &str = "translate-request";
/// 鼠标在翻译面板外面按下了
pub const TRANSLATE_OUTSIDE: &str = "translate-outside";
/// 设置页的面板预览被收起了（面板上点了关闭）：设置页把"预览"开关拨回去
pub const TRANSLATE_PREVIEW_CLOSED: &str = "translate-preview-closed";
/// 划词悬浮按钮要显示了（payload：第几次显示，前端用来重放出场动画）
pub const SELECTION_BUTTON_SHOW: &str = "selection-button-show";
/// AI 窗口换上新的上下文（payload：AiContext）
pub const AI_CONTEXT: &str = "ai-context";
pub const EDITOR_OPEN: &str = "editor-open";
/// 边缘便签数据有增删改/排序/归档变化，通知牌组、编辑窗与管理页同步刷新
pub const NOTES_CHANGED: &str = "notes-changed";
pub const NOTES_PATCHED: &str = "notes-patched";
pub const NOTES_STACK_CHANGED: &str = "notes-stack-changed";
pub const NOTES_COLLECTOR_CHANGED: &str = "notes-collector-changed";
pub const NOTES_CUTOUT_DOWNLOAD: &str = "notes-cutout-download";
pub const SCREEN_TIME_LOCATE_FRAME: &str = "screen-time-locate-frame";
/// 光标进出边缘牌组有效命中区（Rust 侧感知，绕开 WebView2 切换穿透时丢失 mouseenter/leave 的问题）
pub const NOTES_DECK_HOVER: &str = "notes-deck-hover";
/// 要求「所有笔记」管理窗选中某条便签
pub const NOTES_SELECT: &str = "notes-select";
/// 拖拽桌面贴纸贴近/甩向右边缘时，通知牌组展示磁吸接收槽
pub const NOTES_DECK_DOCK_HOVER: &str = "notes-deck-dock-hover";
/// 便签收回边缘牌组瞬间，通知药丸做一次轻柔收入脉动
pub const NOTES_DECK_PULSE: &str = "notes-deck-pulse";
/// 贴纸编辑窗的物理运动阶段（morph-prep / morph-in / pop-in / tear-off / dragging / dock-hover / dock-leave / settle / morph-out / focus-pulse）
pub const NOTES_EDITOR_MOTION: &str = "notes-editor-motion";
/// 便签触发器列表发生变化（增删改/暂停/继续/推迟/完成/到期），同步牌组与编辑窗活字状态
pub const NOTES_TRIGGERS_CHANGED: &str = "notes-triggers-changed";
/// 单条定时/倒计时/番茄/软件触发器到期或命中，路由至贴片本体轻叩或边缘牌组轻弹滑出
pub const NOTES_TRIGGER_FIRED: &str = "notes-trigger-fired";
/// 键盘记录与鼠标里程实时心跳（每 2 秒节流广播今日按键总数与鼠标物理距离）
pub const INPUT_STATS_TICK: &str = "input-stats-tick";
/// 光标进出灵动岛当前画出来的区域（Rust 侧轮询判定，绕开 WebView2 在裁剪区变化时丢失 mouseenter/leave）
pub const ISLAND_HOVER: &str = "island-hover";
/// 从原生静息药丸唤醒灵动岛 WebView2 后的目标意图（hover | expand | ask | drag）
pub const ISLAND_WAKE: &str = "island-wake";
pub const ISLAND_APPS_CHANGED: &str = "island-apps-changed";
/// 系统里正在播放的媒体变了（歌名、播放状态、播放器推送了新进度）
pub const ISLAND_MEDIA: &str = "island-media";
/// 默认播放设备的实时音量峰值（只在灵动岛要画声波时推，约 25 帧/秒）
pub const ISLAND_AUDIO_LEVEL: &str = "island-audio-level";
/// 系统音量 / 静音变了
pub const ISLAND_VOLUME: &str = "island-volume";
/// 蓝牙设备连上 / 断开
pub const ISLAND_DEVICE: &str = "island-device";
/// 电源接入 / 拔出 / 低电量状态变化（笔记本）
pub const ISLAND_POWER: &str = "island-power";
/// 系统状态监控快照（仅在用户展开「系统状态」小组件时按 1Hz 推送）
pub const ISLAND_SYSTEM: &str = "island-system";
/// ClipFlow 的通知改从灵动岛弹出
pub const ISLAND_NOTICE: &str = "island-notice";
/// 全局热键切换灵动岛悬浮 AI 问答 / 速算 / 翻译胶囊
pub const ISLAND_ASK_TOGGLE: &str = "island-ask-toggle";
/// 灵动岛天气数据刷新完成（仅开启收起态天气或手动刷新时广播）
pub const ISLAND_WEATHER: &str = "island-weather";
/// 灵动岛天气主动提醒（2 小时短临降水 / 分级气象预警，单次去重）
pub const ISLAND_WEATHER_ALERT: &str = "island-weather-alert";
/// Wi-Fi 扫描完成或连接状态变化（命令中心事件驱动刷新）
pub const ISLAND_WIFI_CHANGED: &str = "island-wifi-changed";
/// 按应用分轨混音实时电平峰值（仅用户打开混音子页时 ~12Hz 推送，平时 0 唤醒）
pub const ISLAND_MIXER_PEAKS: &str = "island-mixer-peaks";
/// 屏幕时间实时心跳（应用/分期跃迁或节流刷新）
pub const SCREEN_RECORD_TICK: &str = "screen-record-tick";
/// 屏幕时间数据变更（补录 / 改规则 / 改项目 / 删帧），触发工作台查询刷新
pub const SCREEN_RECORD_CHANGED: &str = "screen-record-changed";
/// 屏幕时间 → 灵动岛场景联动事件（8 大实时场景跃迁）
pub const SCREEN_RECORD_ISLAND: &str = "screen-record-island";
/// 屏幕时间健康提醒 → 灵动岛弹窗横幅（久坐 / 护眼 20-20-20 / 深夜 / 应用额度 / 周报）
pub const ISLAND_HEALTH_REMINDER: &str = "island-health-reminder";
/// 灵动岛免打扰状态变化（全屏 / 演示模式 / 安静时段，供前端同步推迟计时器与提醒横幅）
pub const ISLAND_DND_CHANGED: &str = "island-dnd-changed";
/// 屏幕时间动态 AI 归纳实时流式进度（段状态 / 流式正文 / 批处理进度）
pub const SCREEN_RECORD_DYNAMICS_PROGRESS: &str = "screen-record-dynamics-progress";
/// 屏幕时间延迟按需本地 OCR 补识进度
pub const SCREEN_RECORD_LOCAL_OCR_PROGRESS: &str = "screen-record-local-ocr-progress";
/// 屏幕时间历史原图一键转省空间（有损 WebP）进度
pub const SCREEN_RECORD_RECOMPRESS_PROGRESS: &str = "screen-record-recompress-progress";
/// 伴侣功能插件的安装、关联或运行状态发生变化
pub const PLUGINS_CHANGED: &str = "plugins-changed";
/// 伴侣功能插件从 GitHub 下载、校验与解压安装的实时进度
pub const PLUGINS_DOWNLOAD_PROGRESS: &str = "plugins-download-progress";
/// 数据目录迁移进度（preparing | database | files | verifying | restarting | error）
pub const DATA_MIGRATION_PROGRESS: &str = "data-migration-progress";
/// 专注计时器实时状态快照变化（开始 / 暂停 / 恢复 / 自动暂停 / 分心 / 超时 / 结束）
pub const FOCUS_TIMER_STATE: &str = "focus-timer-state";
/// 专注会话完整落盘结算（通知历史与复盘列表刷新）
pub const FOCUS_SESSION_SAVED: &str = "focus-session-saved";
/// 专注分类或规则变更
pub const FOCUS_CATEGORIES_CHANGED: &str = "focus-categories-changed";
