//! 平台层共享的数据类型。这里不得出现任何平台句柄类型（HWND 等一律包成 u64）。

use std::path::PathBuf;

use image::RgbaImage;
use serde::{Deserialize, Serialize};

/// 不透明窗口句柄。Windows 上是 HWND，macOS 上是 进程号 << 32 | CGWindowID。
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct WindowHandle(pub u64);

#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct MonitorId(pub u64);

impl std::fmt::Display for MonitorId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.0)
    }
}

/// 选中的字在屏幕上的位置（物理像素）：整段的外框，以及第一个字、最后一个字各自的框
/// （问不到单个字时只有外框）
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct TextBounds {
    pub whole: PhysicalRect,
    pub first: Option<PhysicalRect>,
    pub last: Option<PhysicalRect>,
}

/// 物理像素矩形，原点是虚拟桌面左上角（主屏左上角）。副屏在主屏左/上方时坐标为负。
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PhysicalRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

impl PhysicalRect {
    pub const fn new(x: i32, y: i32, width: u32, height: u32) -> Self {
        Self {
            x,
            y,
            width,
            height,
        }
    }

    pub fn right(&self) -> i32 {
        self.x + self.width as i32
    }

    pub fn bottom(&self) -> i32 {
        self.y + self.height as i32
    }

    pub fn is_empty(&self) -> bool {
        self.width == 0 || self.height == 0
    }

    pub fn area(&self) -> u64 {
        u64::from(self.width) * u64::from(self.height)
    }

    pub fn contains_point(&self, x: i32, y: i32) -> bool {
        x >= self.x && x < self.right() && y >= self.y && y < self.bottom()
    }

    pub fn intersect(&self, other: &PhysicalRect) -> Option<PhysicalRect> {
        let x = self.x.max(other.x);
        let y = self.y.max(other.y);
        let r = self.right().min(other.right());
        let b = self.bottom().min(other.bottom());
        (r > x && b > y).then(|| PhysicalRect::new(x, y, (r - x) as u32, (b - y) as u32))
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorInfo {
    pub id: MonitorId,
    pub name: String,
    pub bounds: PhysicalRect,
    /// 排除任务栏后的区域
    pub work_area: PhysicalRect,
    pub scale_factor: f64,
    pub is_primary: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowInfo {
    pub handle: WindowHandle,
    /// 用 DWM 扩展边框取的真实可见矩形，不含 Win10+ 那圈不可见阴影
    pub bounds: PhysicalRect,
    /// 0 = 最上层
    pub z_order: u32,
    pub title: String,
    pub app_name: String,
    pub process_id: u32,
    /// 子控件矩形（截图时随窗口一起快照，见 `capture::start`）
    #[serde(default)]
    pub children: Vec<PhysicalRect>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    /// 人类可读的应用名（文件描述，取不到时为可执行文件名）
    pub name: String,
    pub exe_path: Option<PathBuf>,
}

/// 系统免打扰探测快照（参考 Mystic-Stars/echo `dnd.rs`，使用 `SHQueryUserNotificationState`）。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemDndState {
    /// 前台全屏（视频、D3D 全屏游戏、全屏商店应用）
    pub fullscreen: bool,
    /// 演示模式（`QUNS_PRESENTATION_MODE`，如 PPT 全屏放映）
    pub presentation: bool,
    /// 系统安静时间 / 专注状态（`QUNS_QUIET_TIME`）
    pub focus_assist: bool,
}

/// 剪贴板一次变化时读到的全部格式。
#[derive(Clone, Debug, Default)]
pub struct ClipboardSnapshot {
    pub text: Option<String>,
    pub html: Option<String>,
    pub rtf: Option<String>,
    pub image: Option<RgbaImage>,
    /// 剪贴板里原样带着的 PNG 字节（如有），保留透明度用
    pub image_png: Option<Vec<u8>>,
    /// 原样的 JPEG 字节（手机照片），存原图比转 PNG 小得多
    pub image_jpeg: Option<Vec<u8>>,
    pub files: Vec<PathBuf>,
    /// 应用标记了"不要记录到剪贴板历史"（密码管理器常用）
    pub privacy_flagged: bool,
    /// 从别的苹果设备经通用剪贴板过来的（macOS）。`source` 这时是本机碰巧在前台的应用，不能当来源
    pub from_other_device: bool,
    pub source: Option<AppInfo>,
    /// 系统剪贴板序列号。自己写入后记下序列号，监听到同一号就跳过（忽略下一次变化）。
    pub sequence: u32,
}

impl ClipboardSnapshot {
    pub fn is_empty(&self) -> bool {
        self.text.is_none() && self.image.is_none() && self.files.is_empty()
    }
}

pub enum ClipboardPayload {
    Text {
        text: String,
        html: Option<String>,
        rtf: Option<String>,
    },
    Image {
        image: RgbaImage,
        /// 有透明通道的图额外写一份 PNG 格式
        png: Option<Vec<u8>>,
    },
    Files(Vec<PathBuf>),
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemVisuals {
    pub dark_mode: bool,
    pub transparency_enabled: bool,
    pub power_saver: bool,
    pub reduced_motion: bool,
    /// 系统窗口材质可用（Windows 上是 Mica，Win11 22H2+；macOS 上一直有）
    pub mica_supported: bool,
}

/// 长截图期间全局输入钩子上报的事件。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HookEvent {
    Wheel { delta: i32, x: i32, y: i32 },
    MouseMove { x: i32, y: i32 },
    Key(HookKey),
}

/// 录屏时的键盘和滚轮（见 `platform::start_record_input`）：按键显示、滚动箭头用
#[derive(Clone, Debug, PartialEq)]
pub enum RecordInput {
    /// 按下了一个键，显示用的写法（带修饰键）：⌘C、⇧A、⏎、Space……
    Key(String),
    /// 滚轮：往下滚为正（像素或行，只看方向）
    Scroll(f64),
}

/// 划词监听上报的事件（见 `platform::start_selection_watch`）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SelectionEvent {
    /// 刚选了文字：拖选或双击 / 三击。`anchor` 是按下点和松开点的包围盒，
    /// `end` 是松开点；`alt` / `ctrl` 表示选的时候按着这个键；
    /// `text` 是选中的字（系统肯告诉我们时才有，用来判断该不该弹按钮；None = 不知道）；
    /// `text_rect` 是选中的字在屏幕上的范围（同样问得到才有）
    Selected {
        anchor: PhysicalRect,
        end: (i32, i32),
        alt: bool,
        ctrl: bool,
        text: Option<String>,
        /// 选中的字在屏幕上占的范围（系统肯告诉我们时才有，"跟着文段"摆按钮用）
        text_rect: Option<TextBounds>,
    },
    /// 点了悬浮翻译按钮（这次点击已被吞掉，原程序的选区还在）
    ButtonClicked,
    /// 在别处按下鼠标 / 滚轮：该收起按钮了
    Dismiss,
    /// 鼠标在某处按下了（任何键）。翻译面板靠它判断"点了面板外面"：面板没拿到键盘焦点时等不到失焦
    PointerDown,
}

/// 窗口在哪、它所在那块屏的可用区域（都是逻辑像素，和 `set_bounds_logical` 同一套坐标）。
#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowPlacement {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub work_x: f64,
    pub work_y: f64,
    pub work_width: f64,
    pub work_height: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HookKey {
    Enter,
    Escape,
    Backspace,
}

/// 浮层的种类（见 `platform::build_floating`）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FloatingKind {
    /// 截图遮罩：盖住整块屏幕，包括菜单栏和程序坞
    Overlay,
    /// 面板、气泡、贴图、提示
    Panel,
}

/// 各功能的默认热键（global-hotkey 的写法）。每个平台一套，见 `platform::default_hotkeys`。
pub struct DefaultHotkeys {
    pub capture: &'static str,
    pub longshot: &'static str,
    pub ocr: &'static str,
    pub clipboard: &'static str,
    pub translate: &'static str,
    pub instant: &'static str,
    /// 输入翻译（屏幕中间弹一条输入框）
    pub input_translate: &'static str,
    /// 打开所有笔记管理窗
    pub notes_manager: &'static str,
    /// 快速新建边缘便签
    pub notes_new: &'static str,
    /// 切换显示 / 隐藏边缘便签牌组
    pub notes_toggle_deck: &'static str,
    /// 打开最近编辑过的便签
    pub notes_open_last: &'static str,
    /// 呼出灵动岛悬浮问答 / 速算 / 翻译胶囊
    pub island_ask: &'static str,
    /// 打开「屏幕时间」独立工作台窗口
    pub screen_time: &'static str,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Permission {
    ScreenCapture,
    Accessibility,
    FullDiskAccess,
}

/// 截图框选用的一个界面元素（辅助功能树里的）：屏幕物理坐标的框和它的角色（AXCell、AXButton……）
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiElement {
    pub rect: PhysicalRect,
    pub role: String,
}

/// 朗读的选项（设置里的语速、音调、各语言的声音）
#[derive(Clone, Debug, Default)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub struct SpeakOptions {
    pub rate: f64,
    pub pitch: f64,
    /// 语言（zh、en、zh-TW……）→ 声音标识
    pub voices: std::collections::BTreeMap<String, String>,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
impl SpeakOptions {
    /// 某个语言标签（如 zh-CN）设置里选的声音：先找完整标签（繁体中文 zh-TW 单独设），再找语言部分
    pub fn voice_for(&self, tag: &str) -> Option<&str> {
        let base = tag.split('-').next().unwrap_or(tag);
        self.voices
            .get(tag)
            .or_else(|| (tag != "zh-TW").then(|| self.voices.get(base)).flatten())
            .map(String::as_str)
            .filter(|s| !s.is_empty())
    }
}

/// 系统里的一个朗读声音
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Voice {
    pub id: String,
    pub name: String,
    /// BCP-47 语言标签，如 zh-CN
    pub lang: String,
    /// 1 普通 / 2 增强 / 3 高品质
    pub quality: u8,
}

/// 录视频时要用的设备
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MediaKind {
    Microphone,
    Camera,
}

/// 麦克风 / 摄像头的授权状态
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub enum MediaAccess {
    Granted,
    Denied,
    /// 还没问过用户（第一次用时系统会弹框）
    NotDetermined,
    /// 这个平台不支持
    Unsupported,
}

/// 录视频时除了画面还录什么、画面怎么压
#[derive(Clone, Copy, Debug, Default)]
pub struct VideoOptions {
    pub system_audio: bool,
    pub microphone: bool,
    pub encoding: VideoEncoding,
}

/// 视频画面怎么压：录制和剪辑导出用同一套（导出不用系统"最高质量"预设，那个码率很高，剪一刀文件反而变大）
#[derive(Clone, Copy, Debug)]
pub struct VideoEncoding {
    /// H.265（HEVC）：同样清晰文件小三四成；老设备、部分网页和聊天软件放不了
    pub hevc: bool,
    /// 画质 10–100：决定码率，越低文件越小
    pub quality: u32,
    pub fps: u32,
}

impl Default for VideoEncoding {
    fn default() -> Self {
        Self {
            hevc: false,
            quality: 50,
            fps: 30,
        }
    }
}

impl VideoEncoding {
    /// 平均码率（bit/s）。屏幕内容大块不动、只录变了的帧，每像素每帧给得很少也清楚：
    /// 画质 50 ≈ 0.045 bit/像素/帧（1080p30 约 2.8 Mbps），100 ≈ 0.14；帧率超过 30 的部分只按四成算；
    /// H.265 再打六五折
    pub fn bitrate(&self, width: u32, height: u32) -> u32 {
        let q = f64::from(self.quality.clamp(10, 100)) / 100.0;
        let bpp = 0.012 + 0.13 * q * q;
        let fps = f64::from(self.fps.clamp(1, 30)) + f64::from(self.fps.saturating_sub(30)) * 0.4;
        let mut bits = f64::from(width) * f64::from(height) * fps * bpp;
        if self.hevc {
            bits *= 0.65;
        }
        bits.clamp(300_000.0, 40_000_000.0) as u32
    }
}

/// 录好的视频剪一下：只要 `[start_ms, end_ms)` 这一段，按 `speed` 倍速
#[derive(Clone, Copy, Debug)]
pub struct VideoEdit {
    pub start_ms: u64,
    pub end_ms: u64,
    pub speed: f64,
}

/// 要用户手动授予的系统权限。`None` = 这个平台没有这项权限、不用管。
#[derive(Clone, Copy, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Permissions {
    /// 屏幕录制：没有就截不到别的程序的窗口
    pub screen_capture: Option<bool>,
    /// 辅助功能：模拟粘贴 / 复制、全局拦截按键
    pub accessibility: Option<bool>,
    /// 完全磁盘访问：读「信息」里 iPhone 转发来的短信（短信验证码）
    pub full_disk_access: Option<bool>,
}

/// 系统短信应用里收到的一条消息（macOS：iPhone 转发到「信息」的短信 / iMessage）。
#[derive(Clone, Debug)]
pub struct SmsMessage {
    pub text: String,
    /// 发件人（号码或邮箱），可能没有
    pub sender: Option<String>,
    /// 收到的时间（Unix 毫秒）
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub at_ms: i64,
    /// 短信应用本身，用作剪贴板历史里的来源图标
    pub app_path: Option<std::path::PathBuf>,
}

/// 识别出来的一个二维码 / 条码。位置是物理像素，相对输入图像。
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScannedCode {
    /// 码的种类：QR、EAN-13、Code 128…
    pub kind: String,
    pub text: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// 键盘记录模块的鼠标按键枚举。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MouseButton {
    Left,
    Right,
    Middle,
}

/// 输入统计模块收到的原始硬件遥测事件（完全不包含输入明文或文本序列，仅键码与合并后的相对硬件位移）。
#[derive(Clone, Debug, PartialEq)]
pub enum RawTelemetryEvent {
    KeyDown {
        key_code: &'static str,
        is_modifier: bool,
    },
    KeyUp {
        key_code: &'static str,
    },
    /// 采集线程 40ms 合并后的鼠标传感器欧氏位移总计数（完整保留曲线轨迹精度，同时将 8000Hz 鼠标跨线程锁开销降低 160 倍）
    MouseDistance {
        counts: f64,
    },
    MouseClick {
        button: MouseButton,
    },
    MouseScroll {
        ticks: i32,
    },
    ForegroundApp {
        app_id: String,
        app_name: String,
        exe_path: Option<PathBuf>,
    },
}

/// 自动识别到的本机物理键鼠设备摘要（供「输入统计」设置与 3D 硬件可视化工作室适配）。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedInputDevice {
    /// 稳定物理设备指纹（如 `usb:35bb:d00b` / `ble:d30277079082`）
    pub id: String,
    /// `"keyboard"` | `"mouse"`
    pub kind: String,
    /// 友好产品型号名（如 `HECATE G5M Pro` / `IQUNIX Q101 BT3`）
    pub name: String,
    /// 品牌名（如 `Edifier HECATE` / `IQUNIX` / `Logitech G`）
    pub brand: String,
    /// 连接方式：`"wireless_24g"` | `"bluetooth"` | `"wired"`
    pub connection: String,
    pub vid: Option<String>,
    pub pid: Option<String>,
    /// 本次运行中是否已检测到真实来自该物理设备的输入事件
    pub is_active: bool,
    /// 推荐键盘配列：`"tkl87"` | `"compact75"` | `"compact65"` | `"full104"`
    pub suggested_layout: Option<String>,
    /// 推荐鼠标模具：`"symmetrical"` | `"ergonomic"` | `"compact"`
    pub suggested_shape: Option<String>,
    /// 推荐机身材质配色：`"silver"` | `"obsidian"` | `"frost"` | `"cobalt"`
    pub suggested_finish: String,
    /// 硬件规格徽章（如 `PAW3395 · 65g · Q-Click 热插拔微动`）
    pub spec_badge: String,
    /// 推荐默认 DPI（仅鼠标）
    pub suggested_dpi: Option<u32>,
    /// 物理键数或按键数
    pub key_or_button_count: Option<u32>,
}

/// 本机已连接键鼠硬件快照与实时测得的鼠标回报率。
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputHardwareSnapshot {
    pub keyboards: Vec<DetectedInputDevice>,
    pub mice: Vec<DetectedInputDevice>,
    /// 实时测得的鼠标回报率（Hz，无样本时为 0）
    pub measured_mouse_hz: u32,
    pub active_keyboard_id: Option<String>,
    pub active_mouse_id: Option<String>,
}

/// 系统自带 OCR 的一行结果（物理像素，相对输入图像）。
#[derive(Clone, Debug)]
pub struct SysOcrLine {
    pub text: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// 屏幕时间采集：前台活动窗口与键鼠空闲时间快照（跨平台抽象，不含原生句柄类型）。
#[derive(Clone, Debug, Default)]
pub struct ActiveWindowSample {
    pub hwnd: u64,
    /// 归一化小写可执行文件名（如 `code.exe`、`chrome.exe`）
    pub exe_key: String,
    /// 人类可读应用名（PE FileDescription 或可执行名）
    pub display_name: String,
    pub exe_path: Option<PathBuf>,
    /// 截断清洗后的单行窗口标题（<= 512 chars）
    pub title: String,
    /// 系统最后一次键鼠输入距今的毫秒数
    pub idle_ms: u32,
    /// 锁屏 / UAC / 任务栏 / 桌面空壳等非有效活动面
    pub is_locked_or_inactive: bool,
    /// 当前窗口是否属于 ClipFlow 自身进程
    pub is_own_process: bool,
}

/// 正在发声的后台应用（用于屏幕时间「伴随轨」：音乐 / 语音会议，绝不重复计入前台时长）。
#[derive(Clone, Debug)]
pub struct ActiveAudioApp {
    pub exe_key: String,
    pub display_name: String,
    pub is_call_like: bool,
}

/// 单个操作系统进程的内存统计（字节）。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ProcessMemoryBytes {
    /// 进程常驻工作集（Working Set）
    pub working_set_bytes: u64,
    /// 进程私有提交量（Private Usage / Commit）
    pub private_bytes: u64,
    /// 进程私有工作集（Windows Task Manager「内存」1:1 口径；macOS 对应 `ri_phys_footprint`）
    pub private_working_set_bytes: Option<u64>,
}

impl ProcessMemoryBytes {
    /// 优先返回与系统任务管理器一致的私有工作集字节数，旧系统不支持时回退常驻工作集。
    pub fn display_bytes(self) -> u64 {
        self.private_working_set_bytes
            .unwrap_or(self.working_set_bytes)
    }
}

/// 归属当前进程作业对象（Job Object）的活跃子进程条目。
#[derive(Clone, Debug)]
pub struct JobChildProcess {
    pub pid: u32,
    pub exe_name: String,
}

/// WebView2 扩展进程条目（用于精确归因 Browser / GPU / Utility / Renderer 进程）。
#[derive(Clone, Debug)]
pub struct WebviewProcessEntry {
    pub pid: u32,
    /// browser | renderer | gpu | utility | plugin | ppapi | other
    pub kind: String,
    /// 仅 renderer 进程携带：关联的主框架 FrameId 列表
    pub main_frame_ids: Vec<u32>,
}

/// WebView 窗口与底层浏览器进程的只读盘点结果。
#[derive(Clone, Debug, Default)]
pub struct WebviewInventory {
    /// 每个当前存活窗口的 `(label, main_frame_id, is_low_memory)`
    pub windows: Vec<(String, Option<u32>, bool)>,
    /// 所有探测到的 WebView2 进程列表
    pub processes: Vec<WebviewProcessEntry>,
    /// 当前平台/运行时是否支持进程级细分归因
    pub process_attribution_supported: bool,
}

/// 供原生灵动岛胶囊直接渲染的专注计时槽位（0 WebView2、受控 1Hz 刷新）
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NativeIslandFocusSlot {
    pub label: String,
    pub running: bool,
    pub paused: bool,
    pub distracted: bool,
    pub overtime: bool,
    pub is_countdown: bool,
    /// 当前运行段锚点之前已累计的有效专注毫秒数（暂停时即为总专注毫秒数）
    pub base_focus_ms: i64,
    /// 当前运行段开始的 Epoch 毫秒时间戳（未运行时为 0）
    pub running_since_ms: i64,
    /// 倒计时目标毫秒数（正计时为 0）
    pub target_ms: i64,
    /// 分类强调色 0x00RRGGBB
    pub color_rgb: u32,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl NativeIslandFocusSlot {
    /// 计算指定 Epoch 毫秒时刻下的有效累计专注毫秒数。
    pub fn elapsed_ms(&self, now_ms: i64) -> i64 {
        let delta = if self.running && !self.paused && self.running_since_ms > 0 {
            now_ms.saturating_sub(self.running_since_ms).max(0)
        } else {
            0
        };
        self.base_focus_ms.saturating_add(delta).max(0)
    }

    /// 返回 `(显示时长文本, 倒计时进度 0..=1, 是否处于超时态)`。
    pub fn format_display(&self, now_ms: i64) -> (String, Option<f32>, bool) {
        let elapsed = self.elapsed_ms(now_ms);
        if self.is_countdown && self.target_ms > 0 {
            if elapsed <= self.target_ms {
                let rem_secs =
                    (self.target_ms.saturating_sub(elapsed).saturating_add(999) / 1000) as u64;
                let prog = (elapsed as f32 / self.target_ms as f32).clamp(0.02, 1.0);
                (format_focus_hms(rem_secs), Some(prog), self.overtime)
            } else {
                let over_secs = (elapsed.saturating_sub(self.target_ms) / 1000) as u64;
                (format!("+{}", format_focus_hms(over_secs)), Some(1.0), true)
            }
        } else {
            (format_focus_hms((elapsed / 1000) as u64), None, self.overtime)
        }
    }

    /// 语义状态点 RGB：暂停灰 / 分心琥珀 / 超时绿 / 分类强调色。
    pub fn dot_rgb(&self, overtime: bool) -> (u8, u8, u8) {
        if self.paused {
            (0x8E, 0x8E, 0x93)
        } else if self.distracted {
            (0xFF, 0x95, 0x00)
        } else if overtime {
            (0x34, 0xC7, 0x59)
        } else if self.color_rgb != 0 {
            (
                ((self.color_rgb >> 16) & 0xFF) as u8,
                ((self.color_rgb >> 8) & 0xFF) as u8,
                (self.color_rgb & 0xFF) as u8,
            )
        } else {
            (0x38, 0xBD, 0xF8)
        }
    }

    /// 距下一次整秒显示跳变的毫秒数（带 25ms 边界余量，避免早醒重绘同一秒）。
    pub fn ms_until_next_second(&self, now_ms: i64) -> u32 {
        let elapsed = self.elapsed_ms(now_ms);
        let step_ms = if self.is_countdown && self.target_ms > 0 && elapsed < self.target_ms {
            let rem = (self.target_ms - elapsed) % 1000;
            if rem == 0 { 1000 } else { rem as u32 }
        } else {
            let base = if self.is_countdown && self.target_ms > 0 {
                elapsed - self.target_ms
            } else {
                elapsed
            };
            1000 - (base.max(0) % 1000) as u32
        };
        step_ms.clamp(50, 1000) + 25
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn format_focus_hms(total_secs: u64) -> String {
    let (h, m, s) = (total_secs / 3600, (total_secs % 3600) / 60, total_secs % 60);
    if h > 0 {
        format!("{h}:{m:02}:{s:02}")
    } else {
        format!("{m:02}:{s:02}")
    }
}

#[cfg(test)]
mod tests {
    use super::{NativeIslandFocusSlot, PhysicalRect};

    #[test]
    fn rect_intersection_handles_negative_coords() {
        let a = PhysicalRect::new(-1920, 0, 1920, 1080);
        let b = PhysicalRect::new(-100, 100, 300, 300);
        assert_eq!(
            a.intersect(&b),
            Some(PhysicalRect::new(-100, 100, 100, 300))
        );
        assert_eq!(a.intersect(&PhysicalRect::new(0, 0, 10, 10)), None);
        assert!(a.contains_point(-1, 1079));
        assert!(!a.contains_point(0, 0));
    }

    #[test]
    fn focus_slot_formats_stopwatch_countdown_overtime_and_colors() {
        let mut s = NativeIslandFocusSlot {
            label: "编码".into(),
            running: true,
            paused: false,
            distracted: false,
            overtime: false,
            is_countdown: true,
            base_focus_ms: 5_000,
            running_since_ms: 100_000,
            target_ms: 60_000,
            color_rgb: 0x0A84FF,
        };
        assert_eq!(s.format_display(100_000).0, "00:55");
        assert_eq!(s.format_display(155_000).0, "00:00");
        assert_eq!(s.format_display(160_000), ("+00:05".into(), Some(1.0), true));
        assert_eq!(s.ms_until_next_second(100_025), 1000);
        assert_eq!(s.dot_rgb(false), (0x0A, 0x84, 0xFF));
        assert_eq!(s.dot_rgb(true), (0x34, 0xC7, 0x59));
        s.distracted = true;
        assert_eq!(s.dot_rgb(true), (0xFF, 0x95, 0x00));
        s.paused = true;
        assert_eq!(s.dot_rgb(true), (0x8E, 0x8E, 0x93));
        assert_eq!(s.elapsed_ms(199_999), 5_000);
        s.is_countdown = false;
        s.paused = false;
        s.base_focus_ms = 3_661_000;
        s.running = false;
        assert_eq!(s.format_display(999_999), ("1:01:01".into(), None, false));
    }
}
