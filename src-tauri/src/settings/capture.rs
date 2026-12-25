//! 截图、长截图、录屏与识字配置。

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// 录制视频（MP4）和 GIF。GIF 的帧率、录不录鼠标还在 `capture` 里（老设置），设置页一起放在"录制"下面。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct RecordSettings {
    /// 视频分辨率上限：original = 按屏幕的物理像素（最长边最多 3840）| 1080p | 720p（装进 1920×1080 / 1280×720）
    pub resolution: String,
    /// 视频画质 10–100：决定码率，越低文件越小（见 `platform::VideoEncoding::bitrate`）
    pub quality: u32,
    /// 视频编码器：h264（哪里都能放）| hevc（H.265，文件小三四成，老设备放不了）
    pub codec: String,
    /// 系统声音和麦克风各存一条音轨（后期好分开调）。关着时录完混成一条（大多数播放器只放第一条）
    pub separate_audio_tracks: bool,
    /// GIF 分辨率上限：original（最长边最多 1600）| 1080p | 720p | 480p
    pub gif_resolution: String,
    /// GIF 循环播放（关掉 = 放一遍停在最后一帧）
    pub gif_loop: bool,
    /// 视频帧率：15 / 24 / 30 / 60
    pub fps: u32,
    /// 录系统声音（电脑里正在放的声音）
    pub system_audio: bool,
    /// 录麦克风
    pub microphone: bool,
    /// 摄像头画面叠在角落里（圆形）
    pub camera: bool,
    /// 摄像头画面放在哪个角：top-left | top-right | bottom-left | bottom-right
    pub camera_position: String,
    /// 摄像头画面的直径占录制区域短边的比例：small | medium | large
    pub camera_size: String,
    /// 视频最长录多少秒
    pub max_seconds: u32,
    /// 录完先打开剪辑窗口（掐头去尾、改速度），再保存。GIF 和视频都管
    pub edit_before_save: bool,
    /// 录成什么：mp4 | gif | apng（截图工具条点「录制」后，录制栏最左边选）
    pub format: String,
    /// 鼠标轨迹的颜色 #rrggbb；空 = 不画轨迹
    pub trail_color: String,
    /// 点击时那一圈涟漪的颜色 #rrggbb；空 = 不画
    pub click_color: String,
    /// 指针底下垫一个高亮圆
    pub mouse_highlight: bool,
    /// 按着鼠标键时在指针旁标出是哪个键
    pub mouse_buttons: bool,
    /// 滚动时在指针旁画上下箭头
    pub mouse_scroll: bool,
    /// 录制时把按下的键显示在画面下面的角落
    pub keystrokes: bool,
    /// 动图（GIF / APNG）底下画进度条或播放时间：off | bar | time
    pub progress: String,
    /// 点开始后倒数几秒再录（0 = 马上录）
    pub countdown: u32,
    /// 摄像头画面左上角在选区里的位置（占选区宽高的比例）；None = 选区左下角
    pub camera_at: Option<[f64; 2]>,
    /// 摄像头画面的形状：circle | square | rounded
    pub camera_shape: String,
    /// 摄像头画面的大小（逻辑像素，正方形的边长 / 圆的直径）
    pub camera_px: u32,
    /// 效果的细节（鼠标轨迹多长、按键显示多大、高亮多大……）
    pub effects: RecordEffects,
    /// 录制时工具条自动藏起来，鼠标移到它那儿再出来
    pub auto_hide_toolbar: bool,
    /// 导出完成后提示一下
    pub notify_done: bool,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// 录制效果的细节（截图工具条「录制」→ 录制栏的「效果设置」）
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct RecordEffects {
    /// 鼠标轨迹留多久（毫秒）
    pub trail_ms: u32,
    /// 按键显示的高度（逻辑像素）
    pub keyboard_px: u32,
    /// 按键显示的底色 / 字色（#rrggbb 或 #rrggbbaa）
    pub keyboard_bg: String,
    pub keyboard_fg: String,
    /// 指针高亮圆的半径（逻辑像素）和颜色（#rrggbbaa）
    pub highlight_radius: u32,
    pub highlight_color: String,
    /// 进度条 / 播放时间的颜色
    pub progress_color: String,
}

impl Default for RecordEffects {
    fn default() -> Self {
        Self {
            trail_ms: 500,
            keyboard_px: 44,
            keyboard_bg: "#000000cc".into(),
            keyboard_fg: "#ffffff".into(),
            highlight_radius: 40,
            highlight_color: "#ffff0080".into(),
            progress_color: "#1677ff".into(),
        }
    }
}

/// `#rrggbb` / `#rrggbbaa` → RGBA；写错了用 `fallback`
pub fn parse_color(s: &str, fallback: [u8; 4]) -> [u8; 4] {
    let h = s.trim().trim_start_matches('#');
    let byte = |i: usize| u8::from_str_radix(h.get(i..i + 2)?, 16).ok();
    match h.len() {
        6 => match (byte(0), byte(2), byte(4)) {
            (Some(r), Some(g), Some(b)) => [r, g, b, 255],
            _ => fallback,
        },
        8 => match (byte(0), byte(2), byte(4), byte(6)) {
            (Some(r), Some(g), Some(b), Some(a)) => [r, g, b, a],
            _ => fallback,
        },
        _ => fallback,
    }
}

impl Default for RecordSettings {
    fn default() -> Self {
        Self {
            resolution: "1080p".into(),
            quality: 50,
            codec: "h264".into(),
            separate_audio_tracks: false,
            gif_resolution: "720p".into(),
            gif_loop: true,
            fps: 30,
            system_audio: false,
            microphone: false,
            camera: false,
            camera_position: "bottom-right".into(),
            camera_size: "medium".into(),
            max_seconds: 300,
            edit_before_save: false,
            format: "mp4".into(),
            trail_color: String::new(),
            click_color: "#ff3b30".into(),
            mouse_highlight: false,
            mouse_buttons: false,
            mouse_scroll: false,
            keystrokes: false,
            progress: "off".into(),
            countdown: 0,
            camera_at: None,
            camera_shape: "circle".into(),
            camera_px: 150,
            effects: RecordEffects::default(),
            auto_hide_toolbar: false,
            notify_done: true,
            extra: Map::new(),
        }
    }
}

impl RecordSettings {
    pub(super) fn sanitize(&mut self) {
        if !matches!(self.resolution.as_str(), "original" | "1080p" | "720p") {
            self.resolution = "1080p".into();
        }
        self.quality = self.quality.clamp(10, 100);
        if !matches!(self.codec.as_str(), "h264" | "hevc") {
            self.codec = "h264".into();
        }
        if !matches!(
            self.gif_resolution.as_str(),
            "original" | "1080p" | "720p" | "480p"
        ) {
            self.gif_resolution = "720p".into();
        }
        if !matches!(self.fps, 15 | 24 | 30 | 60) {
            self.fps = 30;
        }
        if !matches!(
            self.camera_position.as_str(),
            "top-left" | "top-right" | "bottom-left" | "bottom-right"
        ) {
            self.camera_position = "bottom-right".into();
        }
        if !matches!(self.camera_size.as_str(), "small" | "medium" | "large") {
            self.camera_size = "medium".into();
        }
        self.max_seconds = self.max_seconds.clamp(10, 3600);
        if !matches!(self.format.as_str(), "mp4" | "gif" | "apng") {
            self.format = "mp4".into();
        }
        if !matches!(self.progress.as_str(), "off" | "bar" | "time") {
            self.progress = "off".into();
        }
        if !matches!(self.camera_shape.as_str(), "circle" | "square" | "rounded") {
            self.camera_shape = "circle".into();
        }
        self.countdown = self.countdown.min(10);
        self.camera_px = self.camera_px.clamp(60, 480);
        self.camera_at = self
            .camera_at
            .map(|[x, y]| [x.clamp(0.0, 1.0), y.clamp(0.0, 1.0)]);
        let e = &mut self.effects;
        e.trail_ms = e.trail_ms.clamp(100, 3000);
        e.keyboard_px = e.keyboard_px.clamp(20, 120);
        e.highlight_radius = e.highlight_radius.clamp(10, 120);
    }
}

pub(super) const DEFAULT_FILE_NAME: &str = "DATO OCR_{yyyy}{MM}{dd}_{HH}{mm}{ss}";

fn default_overlay_memory_mode() -> String {
    "idle_release".to_string()
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct CaptureSettings {
    /// 普通截图的屏幕压暗（0 = 不压暗）
    pub mask_opacity: f64,
    /// 截图识字（F3）的屏幕压暗，默认不压暗：要看清字
    pub ocr_mask_opacity: f64,
    /// 截图识字：框好就直接出识字结果，不用再按 Enter
    pub ocr_instant: bool,
    /// 瞬间截屏之后：select = 照常框选 | copy = 直接复制整屏 | save = 直接保存整屏
    pub instant_action: String,
    /// 瞬间截屏把鼠标指针也画进去
    pub instant_cursor: bool,
    /// GIF 录制的帧率（默认 10：GIF 帧率高了文件涨得快，屏幕操作 10 帧足够顺）
    pub gif_fps: u32,
    /// GIF 录制把鼠标指针也录进去
    pub gif_cursor: bool,
    /// 普通截图的选区框样式
    pub frame: FrameStyle,
    /// 截图识字（F3）的选区框样式，默认白色圆角
    pub ocr_frame: FrameStyle,
    pub show_magnifier: bool,
    /// hex | rgb | hsl
    pub color_format: String,
    pub detect_windows: bool,
    pub detect_child_windows: bool,
    /// 窗口里的元素框到多细：block = 只框大块（表格、面板、工具栏）| element = 连单元格、按钮都框
    pub element_level: String,
    /// 截图时自动找出画面里的二维码 / 条码，码中间放个小图标，鼠标移上去看内容
    pub auto_scan_codes: bool,
    /// 识别出的表格 / 公式盖在原处之后，原图怎么看：side = 直接摆在选区左边（放不下就右边）| toggle = 上方小条上点按钮切换
    pub inplace_original: String,
    /// 录屏（录制准备）时选区框的拖柄，和截图的分开设：bar | halfBar（默认，不挡要录的画面）| dot
    pub record_handles: String,
    pub snap_threshold: u32,
    /// none（默认，右键什么都不做）| exit | cancelSelection
    pub right_click: String,
    /// 截图工具条三组按钮各自从左到右的顺序（设置里拖动图标调整）：绘制工具
    pub toolbar_tools: Vec<String>,
    /// 识字、翻译、问 AI、长截图、GIF 那一组
    pub toolbar_actions: Vec<String>,
    /// 最右边那一组
    pub toolbar_order: Vec<String>,
    /// 工具条上隐藏的按钮（设置里点图标切换；完成、取消不能藏）
    pub toolbar_hidden: Vec<String>,
    /// 按钮组：几个按钮合成工具条上的一个，点一下弹出二级工具条。组在上面的顺序里写作 `group:组名`，
    /// 组里的按钮不再单独出现在顺序里。默认有一个「识别」组：二维码、表格、公式
    pub toolbar_groups: Vec<ToolbarGroup>,
    /// 截图工具条的样子：glass = 半透明的玻璃条（默认）| frosted = 磨砂玻璃（像剪贴板面板，模糊底下的画面）
    /// | flat = 扁平（不透明、不模糊，低配机器用）
    pub toolbar_style: String,
    /// copy | copyAndSave
    pub finish_action: String,
    pub save_to_library: bool,
    /// None = 图片\DATO OCR
    pub save_directory: Option<String>,
    pub file_name_template: String,
    /// png | jpg
    pub image_format: String,
    pub jpg_quality: u8,
    /// 截图遮罩内存策略：idle_release = 闲置 45 秒释放（Windows 默认，零常驻 WebView2）
    /// | release_on_close = 截图结束即释放 | keep_alive = 始终预热常驻主屏遮罩
    #[serde(default = "default_overlay_memory_mode")]
    pub overlay_memory_mode: String,
    /// 截图库空闲自动本地识字（默认开启，复用系统空闲检测与本地 OCR 引擎）
    #[serde(default = "default_true")]
    pub library_auto_ocr: bool,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Default for CaptureSettings {
    fn default() -> Self {
        Self {
            mask_opacity: 0.4,
            ocr_mask_opacity: 0.2,
            ocr_instant: true,
            instant_action: "select".into(),
            instant_cursor: true,
            gif_fps: 10,
            gif_cursor: true,
            frame: FrameStyle::default(),
            ocr_frame: FrameStyle {
                color: "#FFFFFF".into(),
                width: 3.0,
                style: "corners".into(),
                radius: 24,
                ..FrameStyle::default()
            },
            show_magnifier: true,
            color_format: "hex".into(),
            detect_windows: true,
            detect_child_windows: true,
            element_level: "element".into(),
            auto_scan_codes: true,
            inplace_original: "side".into(),
            record_handles: "halfBar".into(),
            snap_threshold: 8,
            right_click: "none".into(),
            toolbar_tools: owned(&TOOLBAR_TOOLS),
            toolbar_actions: owned(&DEFAULT_ACTIONS),
            toolbar_groups: default_groups(),
            toolbar_order: owned(&TOOLBAR_ORDER),
            toolbar_hidden: Vec::new(),
            toolbar_style: "flat".into(),
            finish_action: "copy".into(),
            save_to_library: true,
            save_directory: None,
            file_name_template: DEFAULT_FILE_NAME.into(),
            image_format: "png".into(),
            jpg_quality: 92,
            overlay_memory_mode: default_overlay_memory_mode(),
            library_auto_ocr: true,
            extra: Map::new(),
        }
    }
}

/// 截图工具条三组按钮的默认顺序：绘制工具、识字翻译那一组、最右边那一组。
pub const TOOLBAR_TOOLS: [&str; 12] = [
    "rect",
    "ellipse",
    "arrow",
    "pen",
    "highlight",
    "counter",
    "mosaic",
    "text",
    "measure",
    "watermark",
    "template",
    "eraser",
];
pub const TOOLBAR_ACTIONS: [&str; 8] = [
    "ocr",
    "translate",
    "qr",
    "table",
    "formula",
    "ai",
    "longshot",
    "record",
];
pub const TOOLBAR_ORDER: [&str; 5] = ["undo", "save", "pin", "cancel", "done"];
/// 新装时中间那一组的顺序（二维码、表格、公式在「识别」组里）
const DEFAULT_ACTIONS: [&str; 6] = [
    "ocr",
    "translate",
    "group:recognize",
    "ai",
    "longshot",
    "record",
];
/// 顺序里按钮组的写法：`group:组名`
pub const GROUP_PREFIX: &str = "group:";

/// 工具条上的一个按钮组
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ToolbarGroup {
    pub id: String,
    /// 用户起的名字；空 = 按组名用内置的叫法（recognize → 识别）
    pub name: String,
    pub items: Vec<String>,
}

fn default_groups() -> Vec<ToolbarGroup> {
    vec![ToolbarGroup {
        id: "recognize".into(),
        name: String::new(),
        items: owned(&["qr", "table", "formula"]),
    }]
}

/// 按钮组理顺：组名不重复、组里只放绘制工具或中间那组的按钮（同一类）、一个按钮只在一个组里，
/// 空组去掉。然后两组顺序里：组里的按钮拿掉，组按 `group:组名` 出现，缺的补上。
pub(super) fn fix_toolbar(c: &mut CaptureSettings) {
    let mut taken: Vec<String> = Vec::new();
    let mut ids: Vec<String> = Vec::new();
    c.toolbar_groups.retain_mut(|g| {
        g.id = g.id.trim().to_string();
        if g.id.is_empty() || g.id.contains(':') || ids.contains(&g.id) {
            return false;
        }
        let tools = g
            .items
            .first()
            .is_some_and(|i| TOOLBAR_TOOLS.contains(&i.as_str()));
        let category: &[&str] = if tools {
            &TOOLBAR_TOOLS
        } else {
            &TOOLBAR_ACTIONS
        };
        g.items.retain(|i| {
            let ok = category.contains(&i.as_str()) && !taken.contains(i);
            if ok {
                taken.push(i.clone());
            }
            ok
        });
        if g.items.is_empty() {
            return false;
        }
        ids.push(g.id.clone());
        true
    });
    // 完整的顺序：按内置顺序走，碰到组里的按钮就换成那个组（组排在它第一个按钮原来的位置）
    let canonical = |all: &[&str]| {
        let mut out: Vec<String> = Vec::new();
        for id in all {
            let item = match c
                .toolbar_groups
                .iter()
                .find(|g| g.items.iter().any(|i| i == id))
            {
                Some(g) => format!("{GROUP_PREFIX}{}", g.id),
                None => (*id).to_string(),
            };
            if !out.contains(&item) {
                out.push(item);
            }
        }
        out
    };
    let tools = canonical(&TOOLBAR_TOOLS);
    let actions = canonical(&TOOLBAR_ACTIONS);
    let tool_refs: Vec<&str> = tools.iter().map(String::as_str).collect();
    let action_refs: Vec<&str> = actions.iter().map(String::as_str).collect();
    fix_order(&mut c.toolbar_tools, &tool_refs);
    fix_order(&mut c.toolbar_actions, &action_refs);
    fix_order(&mut c.toolbar_order, &TOOLBAR_ORDER);
    c.toolbar_hidden.retain(|id| {
        (tools.contains(id)
            || actions.contains(id)
            || taken.contains(id)
            || TOOLBAR_ORDER.contains(&id.as_str()))
            && id != "done"
            && id != "cancel"
    });
    c.toolbar_hidden.dedup();
}

/// 一次性：二维码、表格、公式合成「识别」组，放在原来二维码的位置
pub(super) fn migrate_recognize_group(c: &mut CaptureSettings) {
    if c.extra
        .insert("toolbarGroupsV1".into(), Value::Bool(true))
        .is_some()
        || !c.toolbar_groups.is_empty()
    {
        return;
    }
    let items = ["qr", "table", "formula"];
    let pos = c
        .toolbar_actions
        .iter()
        .position(|i| items.contains(&i.as_str()))
        .unwrap_or(c.toolbar_actions.len());
    c.toolbar_actions.retain(|i| !items.contains(&i.as_str()));
    c.toolbar_actions.insert(
        pos.min(c.toolbar_actions.len()),
        format!("{GROUP_PREFIX}recognize"),
    );
    c.toolbar_groups = default_groups();
}

/// 老版本工具条上「录制 GIF」「录制视频」是两个按钮，现在合成一个「录制」（格式在录制栏里选）：
/// 顺序里、按钮组里第一个出现的换成「录制」，另一个去掉；两个都藏起来了才藏「录制」
pub(super) fn migrate_record_action(c: &mut CaptureSettings) {
    let old = |id: &String| id == "gif" || id == "video";
    let mut placed = false;
    let mut swap = |list: &mut Vec<String>| {
        let mut out = Vec::with_capacity(list.len());
        for id in list.drain(..) {
            if old(&id) {
                if !placed {
                    placed = true;
                    out.push("record".into());
                }
            } else {
                out.push(id);
            }
        }
        *list = out;
    };
    swap(&mut c.toolbar_actions);
    swap(&mut c.toolbar_order);
    for g in &mut c.toolbar_groups {
        swap(&mut g.items);
    }
    let both_hidden = ["gif", "video"]
        .iter()
        .all(|id| c.toolbar_hidden.iter().any(|h| h == id));
    c.toolbar_hidden.retain(|h| !old(h));
    if both_hidden && !c.toolbar_hidden.iter().any(|h| h == "record") {
        c.toolbar_hidden.push("record".into());
    }
}

pub(super) fn owned(ids: &[&str]) -> Vec<String> {
    ids.iter().map(|s| (*s).into()).collect()
}

/// 顺序里每个按钮正好出现一次：不认识的、重复的去掉，缺的（新版本加的按钮）插到默认顺序里排在它
/// 后面、用户这边也有的那个按钮前面，后面没有就放最后。用户自己排过的顺序保留，不因为加了新按钮就整个恢复默认。
pub(super) fn fix_order(order: &mut Vec<String>, all: &[&str]) {
    let mut kept: Vec<String> = Vec::with_capacity(all.len());
    for id in order.iter() {
        if all.contains(&id.as_str()) && !kept.contains(id) {
            kept.push(id.clone());
        }
    }
    for (i, id) in all.iter().enumerate().rev() {
        if kept.iter().any(|k| k == id) {
            continue;
        }
        let before = all[i + 1..]
            .iter()
            .find_map(|next| kept.iter().position(|k| k == next));
        kept.insert(before.unwrap_or(kept.len()), (*id).to_string());
    }
    *order = kept;
}

/// 截图选区框的样式。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct FrameStyle {
    /// `accent` = 跟随系统主题色，否则为 #RRGGBB
    pub color: String,
    /// 线宽（逻辑像素）
    pub width: f64,
    /// solid | dashed | dotted | corners（只画四个角）
    pub style: String,
    /// 圆角（逻辑像素）。只影响框的样子，截下来的图仍是矩形
    pub radius: u32,
    /// 四条边中间的拖柄：bar = 小圆条 | halfBar = 半圆条（只露出框外的那一半，不挡选区里的内容）
    /// | dot = 小圆点（四个角一直是圆点，半圆条时也只露出框外的部分）
    pub handles: String,
}

impl Default for FrameStyle {
    fn default() -> Self {
        Self {
            color: "accent".into(),
            width: 3.0,
            style: "solid".into(),
            radius: 0,
            handles: "bar".into(),
        }
    }
}

impl FrameStyle {
    pub(super) fn sanitize(&mut self) {
        self.width = self.width.clamp(1.0, 6.0);
        self.radius = self.radius.min(32);
        if !matches!(
            self.style.as_str(),
            "solid" | "dashed" | "dotted" | "corners"
        ) {
            self.style = "solid".into();
        }
        if !matches!(self.handles.as_str(), "bar" | "halfBar" | "dot") {
            self.handles = "bar".into();
        }
        let hex = self.color.strip_prefix('#').unwrap_or("");
        let valid_hex = hex.len() == 6 && hex.chars().all(|c| c.is_ascii_hexdigit());
        if self.color != "accent" && !valid_hex {
            self.color = "accent".into();
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LongshotSettings {
    pub scroll_debounce_ms: u64,
    pub max_height: u32,
    pub detect_fixed_header: bool,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Default for LongshotSettings {
    fn default() -> Self {
        Self {
            scroll_debounce_ms: 160,
            max_height: 32_000,
            detect_fixed_header: true,
            extra: Map::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct OcrSettings {
    /// rapid | paddle | siliconflow | system
    pub engine: String,
    /// 硅基流动 OCR 模型 ID（如 deepseek-ai/DeepSeek-OCR、PaddlePaddle/PaddleOCR-VL-1.5）
    pub siliconflow_model: String,
    /// 硅基流动 OpenAI 兼容接口地址
    pub siliconflow_base_url: String,
    /// 0 = 永不回收
    pub idle_timeout_minutes: u32,
    pub keep_line_breaks: bool,
    /// 识别完自动把文字复制到剪贴板
    pub auto_copy: bool,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Default for OcrSettings {
    fn default() -> Self {
        Self {
            engine: "rapid".into(),
            siliconflow_model: "deepseek-ai/DeepSeek-OCR".into(),
            siliconflow_base_url: "https://api.siliconflow.cn/v1".into(),
            idle_timeout_minutes: 5,
            keep_line_breaks: false,
            auto_copy: true,
            extra: Map::new(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlay_memory_mode_default_and_camel_case_roundtrip() {
        let def = CaptureSettings::default();
        assert_eq!(def.overlay_memory_mode, "idle_release");

        let from_empty: CaptureSettings = serde_json::from_str("{}").unwrap();
        assert_eq!(from_empty.overlay_memory_mode, "idle_release");

        let serialized = serde_json::to_value(&from_empty).unwrap();
        assert_eq!(serialized["overlayMemoryMode"], "idle_release");

        let parsed: CaptureSettings =
            serde_json::from_str(r#"{"overlayMemoryMode":"release_on_close"}"#).unwrap();
        assert_eq!(parsed.overlay_memory_mode, "release_on_close");

        let back = serde_json::to_value(&parsed).unwrap();
        assert_eq!(back["overlayMemoryMode"], "release_on_close");
        assert_eq!(back["libraryAutoOcr"], true);

        let disabled: CaptureSettings =
            serde_json::from_str(r#"{"libraryAutoOcr":false}"#).unwrap();
        assert!(!disabled.library_auto_ocr);
        assert_eq!(
            serde_json::to_value(&disabled).unwrap()["libraryAutoOcr"],
            false
        );
    }
}
