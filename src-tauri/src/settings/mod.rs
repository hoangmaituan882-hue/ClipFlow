//! 配置文件 `settings.json`（规格 07 §8）。
//!
//! - 人类可读，用户可手改；**不含任何密钥**（密钥在数据库 `secrets` 表，DPAPI 加密）
//! - 文件不存在或解析失败 → 用默认值并重写，不崩溃
//! - 缺字段用默认值补；未知字段原样保留（`extra`），向前兼容
//! - 写入走"临时文件 → fsync → 原子重命名"，防止断电写坏

use std::io::Write;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::error::AppResult;


mod capture;
mod service;
mod translate_ai;
mod workspace;
#[cfg(test)]
mod tests;

pub use capture::*;
pub(crate) use service::{merge_json_three_way, update_settings_with, with_settings_lock};
pub use translate_ai::*;
pub use workspace::*;

use capture::{
    fix_toolbar, migrate_recognize_group, migrate_record_action, DEFAULT_FILE_NAME,
};
#[cfg(test)]
use capture::{fix_order, owned};
use translate_ai::{migrate_translate_providers, sanitize_quick_targets};
use workspace::{sanitize_focus, sanitize_sr_notifications};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub version: u32,
    pub general: GeneralSettings,
    pub appearance: AppearanceSettings,
    pub hotkeys: HotkeySettings,
    pub capture: CaptureSettings,
    pub longshot: LongshotSettings,
    pub ocr: OcrSettings,
    pub translate: TranslateSettings,
    pub clipboard: ClipboardSettings,
    pub sync: SyncSettings,
    pub update: UpdateSettings,
    pub network: NetworkSettings,
    pub ai: AiSettings,
    pub mcp: McpSettings,
    pub record: RecordSettings,
    pub storage: StorageSettings,
    pub notes: NotesSettings,
    pub input_stats: InputStatsSettings,
    pub island: IslandSettings,
    pub screen_record: ScreenRecordSettings,
    pub focus: FocusSettings,
    pub plugins: PluginsSettings,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// 伴侣功能插件配置（每个插件一条偏好，持久化在 `settings.json`）。
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginsSettings {
    pub items: std::collections::BTreeMap<String, PluginPref>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginPref {
    /// 是否在 ClipFlow 主窗口左侧边栏展示快捷入口（默认 true）
    pub show_in_sidebar: bool,
    /// 是否随 ClipFlow 启动自动拉起（默认 false）
    pub auto_start: bool,
    /// 退出 ClipFlow 时是否一并关闭该伴侣插件（默认 false：允许独立常驻）
    pub stop_on_exit: bool,
    /// 「关联本机已有程序」时指向的外部可执行文件绝对路径（托管安装时为 None）
    pub linked_path: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Default for PluginPref {
    fn default() -> Self {
        Self {
            show_in_sidebar: true,
            auto_start: false,
            stop_on_exit: false,
            linked_path: None,
            extra: Map::new(),
        }
    }
}

/// 存储：定时自动清理（见 `cleanup`）。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct StorageSettings {
    /// 自动清理多少天以前的：0 = 不自动清理 | 7 | 15 | 30 | 90
    pub auto_clean_days: u32,
    /// 自动清理哪几类：clipboard | screenshots | ocr | logs
    pub auto_clean_targets: Vec<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Default for StorageSettings {
    fn default() -> Self {
        Self {
            auto_clean_days: 0,
            auto_clean_targets: vec!["clipboard".into(), "ocr".into(), "logs".into()],
            extra: Map::new(),
        }
    }
}

/// 给 AI 工具用的 MCP 服务（Claude、Cursor 之类接上后能搜剪贴板、整理分组、查识字记录）。只在本机。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct McpSettings {
    pub enabled: bool,
    pub port: u16,
    /// 允许 AI 往剪贴板里加内容、建分组、把内容放进分组（关掉就只能查）
    pub allow_write: bool,
    /// 允许外部 MCP 客户端读取屏幕时间、视觉回溯与 Life 本地手记（默认关闭，需显式授权）
    pub allow_screen_memory: bool,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Default for McpSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            port: 47390,
            allow_write: true,
            allow_screen_memory: false,
            extra: Map::new(),
        }
    }
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            version: 1,
            general: Default::default(),
            appearance: Default::default(),
            hotkeys: Default::default(),
            capture: Default::default(),
            longshot: Default::default(),
            ocr: Default::default(),
            translate: Default::default(),
            clipboard: Default::default(),
            sync: Default::default(),
            update: Default::default(),
            network: Default::default(),
            ai: Default::default(),
            mcp: Default::default(),
            record: Default::default(),
            storage: Default::default(),
            notes: Default::default(),
            input_stats: Default::default(),
            island: Default::default(),
            screen_record: Default::default(),
            focus: Default::default(),
            plugins: Default::default(),
            extra: Map::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct NetworkSettings {
    /// system = 跟随系统代理（含 HTTP_PROXY 等环境变量）| none = 直连 | custom = 用下面的地址
    pub proxy_mode: String,
    /// http://127.0.0.1:7890 或 socks5://127.0.0.1:7891；不写协议按 http
    pub proxy_url: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Default for NetworkSettings {
    fn default() -> Self {
        Self {
            proxy_mode: "system".into(),
            proxy_url: String::new(),
            extra: Map::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct GeneralSettings {
    pub language: String,
    pub auto_start: bool,
    pub close_to_tray: bool,
    /// 完全离线：禁用翻译等所有联网功能
    pub offline_mode: bool,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Default for GeneralSettings {
    fn default() -> Self {
        Self {
            language: "system".into(),
            auto_start: false,
            close_to_tray: true,
            offline_mode: false,
            extra: Map::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AppearanceSettings {
    /// system | light | dark
    pub theme: String,
    /// auto | on | off
    pub glass_effect: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Default for AppearanceSettings {
    fn default() -> Self {
        Self {
            theme: "system".into(),
            glass_effect: "auto".into(),
            extra: Map::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct HotkeySettings {
    pub capture: String,
    pub longshot: String,
    pub ocr: String,
    pub clipboard: String,
    pub translate: String,
    /// 瞬间截屏：按下即抓整个桌面（带鼠标指针）
    pub instant: String,
    /// 打开 AI 对话窗口（默认不设）
    pub ai: String,
    /// 把剪贴板里的图贴到屏幕上（默认不设）
    pub pin_clipboard: String,
    /// 输入翻译：弹出翻译面板，自己打字翻（默认不设）
    pub input_translate: String,
    /// 打开所有笔记管理窗
    pub notes_manager: String,
    /// 快速新建边缘便签
    pub notes_new: String,
    /// 切换显示 / 隐藏边缘便签牌组
    pub notes_toggle_deck: String,
    /// 打开最近编辑过的那条便签
    pub notes_open_last: String,
    /// 呼出灵动岛悬浮问答 / 速算 / 翻译胶囊
    pub island_ask: String,
    /// 打开「屏幕时间」独立工作台窗口
    pub screen_time: String,
    /// 呼出「主题现场唤回」快捷浮层（默认留空，由用户在主设置「快捷键」中自行绑定）
    pub screen_time_resume: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Default for HotkeySettings {
    fn default() -> Self {
        // 每个平台一套（Windows：F1 / F2 / F3；macOS：⌥1 / ⌥2 / ⌥3）
        let keys = crate::platform::default_hotkeys();
        Self {
            capture: keys.capture.into(),
            longshot: keys.longshot.into(),
            ocr: keys.ocr.into(),
            clipboard: keys.clipboard.into(),
            translate: keys.translate.into(),
            instant: keys.instant.into(),
            ai: String::new(),
            pin_clipboard: String::new(),
            input_translate: keys.input_translate.into(),
            notes_manager: keys.notes_manager.into(),
            notes_new: keys.notes_new.into(),
            notes_toggle_deck: keys.notes_toggle_deck.into(),
            notes_open_last: keys.notes_open_last.into(),
            island_ask: keys.island_ask.into(),
            screen_time: keys.screen_time.into(),
            screen_time_resume: String::new(),
            extra: Map::new(),
        }
    }
}

/// 解析 `settings.json` 文本并兼容旧版配置迁移：
/// 历史版本不存在 `screenRecord.captureOcrMode` 且默认承诺「落盘前本地敏感涂黑」，
/// 升级时若原配置已有 `screenRecord` 段落、缺失 `captureOcrMode` 且 `autoRedactSensitive` 未关闭，
/// 则保守延续 `"realtime"`，不悄悄弱化老用户的落盘前涂黑语义（P0-1）；全新安装仍默认 `"deferred"`。
pub(crate) fn parse_settings_str(text: &str) -> Result<Settings, serde_json::Error> {
    let raw: Value = serde_json::from_str(text)?;
    let legacy_preserve_realtime = raw
        .as_object()
        .and_then(|root| root.get("screenRecord"))
        .and_then(Value::as_object)
        .is_some_and(|sr| {
            !sr.contains_key("captureOcrMode")
                && sr
                    .get("autoRedactSensitive")
                    .and_then(Value::as_bool)
                    .unwrap_or(true)
        });
    let legacy_clear_global_target_size = raw
        .as_object()
        .and_then(|root| root.get("screenRecord"))
        .and_then(Value::as_object)
        .is_some_and(|sr| {
            !sr.contains_key("imageQualityTier")
                && sr
                    .get("targetSizeEnabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
        });
    let mut settings: Settings = serde_json::from_value(raw)?;
    if legacy_preserve_realtime {
        settings.screen_record.capture_ocr_mode = "realtime".into();
    }
    if legacy_clear_global_target_size {
        // 旧版全局固定体积上限已由 3 档画质（compact/high/lossless）取代，迁移时解除其对新画质档位的静默覆盖
        settings.screen_record.target_size_enabled = false;
    }
    Ok(settings)
}

impl Settings {
    /// 读配置。任何失败都退回默认值并尽量重写文件，绝不让应用起不来。
    pub fn load(path: &Path) -> Self {
        let parsed = std::fs::read_to_string(path).ok().and_then(|text| {
            match parse_settings_str(&text) {
                Ok(settings) => Some(settings),
                Err(err) => {
                    tracing::warn!("settings.json 解析失败，使用默认值：{err}");
                    // 保留一份坏文件供排查
                    let _ = std::fs::copy(path, path.with_extension("json.broken"));
                    None
                }
            }
        });
        let settings = parsed.unwrap_or_default().sanitized();
        if let Err(err) = settings.save(path) {
            tracing::warn!("写入 settings.json 失败：{err}");
        }
        settings
    }

    pub fn save(&self, path: &Path) -> AppResult<()> {
        let text = serde_json::to_string_pretty(self)?;
        let tmp = path.with_extension("json.tmp");
        {
            let mut file = std::fs::File::create(&tmp)?;
            file.write_all(text.as_bytes())?;
            file.sync_all()?;
        }
        std::fs::rename(&tmp, path)?;
        Ok(())
    }

    /// 把越界值拉回合法范围（用户手改配置时可能写出任何东西）。
    pub fn sanitized(mut self) -> Self {
        self.record.sanitize();
        let sp = &mut self.translate.speech;
        sp.rate = if sp.rate.is_finite() {
            sp.rate.clamp(0.5, 2.0)
        } else {
            1.0
        };
        sp.pitch = if sp.pitch.is_finite() {
            sp.pitch.clamp(0.5, 2.0)
        } else {
            1.0
        };
        // 输入翻译以前没有默认快捷键：没设过的给上默认的（只给一次，之后用户清掉了就不再补）
        let hk = &mut self.hotkeys;
        // （开发版一度给的是 Ctrl+Alt+Space，常被输入法占着注册不上，也换掉）
        hk.extra.remove("inputTranslateDefault");
        if hk.extra.insert("inputTranslateDefaultV2".into(), Value::Bool(true)).is_none()
            && (hk.input_translate.is_empty() || hk.input_translate == "Ctrl+Alt+Space")
        {
            hk.input_translate = crate::platform::default_hotkeys().input_translate.into();
        }
        // 边缘便签默认热键：老用户首次升级自动补全，之后用户手动清空就不再覆盖
        if hk.extra.insert("notesHotkeysDefaultV1".into(), Value::Bool(true)).is_none() {
            let defaults = crate::platform::default_hotkeys();
            if hk.notes_manager.is_empty() {
                hk.notes_manager = defaults.notes_manager.into();
            }
            if hk.notes_new.is_empty() {
                hk.notes_new = defaults.notes_new.into();
            }
        }
        if hk.extra.insert("notesHotkeysDefaultV2".into(), Value::Bool(true)).is_none() {
            let defaults = crate::platform::default_hotkeys();
            if hk.notes_toggle_deck.is_empty() {
                hk.notes_toggle_deck = defaults.notes_toggle_deck.into();
            }
        }
        if hk.extra.insert("notesHotkeysDefaultV3".into(), Value::Bool(true)).is_none() {
            let defaults = crate::platform::default_hotkeys();
            if hk.notes_open_last.is_empty() {
                hk.notes_open_last = defaults.notes_open_last.into();
            }
        }
        let n = &mut self.notes;
        if !matches!(n.dock_edge.as_str(), "right" | "left" | "bottom") {
            n.dock_edge = "right".into();
        }
        if !matches!(n.dock_style.as_str(), "dots" | "stack") {
            n.dock_style = "dots".into();
        }
        if !matches!(
            n.font_style.as_str(),
            "yozai" | "wenkai" | "clawd-mono" | "pinru" | "allseto" | "zhushi" | "sans" | "custom"
        ) {
            n.font_style = "yozai".into();
        }
        n.custom_font = n.custom_font.trim().chars().take(80).collect();
        n.font_size = n.font_size.clamp(13, 24);
        n.font_weight = n.font_weight.clamp(100, 800);
        n.default_color = crate::storage::notes::normalize_color(&n.default_color);
        let mut dedup_palette = Vec::new();
        for hex in &n.custom_palette {
            if let Some(norm) = crate::storage::notes::normalize_hex_color(hex) {
                if !dedup_palette.contains(&norm) && dedup_palette.len() < 6 {
                    dedup_palette.push(norm);
                }
            }
        }
        n.custom_palette = dedup_palette;
        n.notes_folder = n.notes_folder.trim().to_string();
        n.dock_y_ratio = if n.dock_y_ratio.is_finite() {
            n.dock_y_ratio.clamp(0.12, 0.88)
        } else {
            0.5
        };
        let c = &mut self.capture;
        // 品牌改名：还是旧默认值的跟着换成新名字，用户自己改过的不动
        if matches!(
            c.file_name_template.as_str(),
            "CHENOCR_{yyyy}{MM}{dd}_{HH}{mm}{ss}" | "DATO COR_{yyyy}{MM}{dd}_{HH}{mm}{ss}"
        ) {
            c.file_name_template = DEFAULT_FILE_NAME.into();
        }
        c.mask_opacity = c.mask_opacity.clamp(0.0, 0.9);
        c.gif_fps = c.gif_fps.clamp(5, 30);
        c.ocr_mask_opacity = c.ocr_mask_opacity.clamp(0.0, 0.9);
        if !matches!(c.instant_action.as_str(), "select" | "copy" | "save") {
            c.instant_action = "select".into();
        }
        if !matches!(c.record_handles.as_str(), "bar" | "halfBar" | "dot") {
            c.record_handles = "halfBar".into();
        }
        if !matches!(c.inplace_original.as_str(), "side" | "toggle") {
            c.inplace_original = "side".into();
        }
        // "区块"档去掉了（只是把小框丢掉，剩下的常是看不见的包装层，反而框错）：以前选了区块的按元素算
        if c.element_level != "element" {
            c.element_level = "element".into();
        }
        if !matches!(c.right_click.as_str(), "none" | "exit" | "cancelSelection") {
            c.right_click = "none".into();
        }
        // 识字框改成"四角"样式之前存下来的设置：还是以前那个白色实线圆角框的，换成新样式（只换一次，
        // 之后用户自己改回实线就不再动）
        if c.extra
            .insert("ocrFrameCorners".into(), Value::Bool(true))
            .is_none()
            && c.ocr_frame.style == "solid"
            && c.ocr_frame.radius == 12
            && c.ocr_frame.color.eq_ignore_ascii_case("#FFFFFF")
        {
            c.ocr_frame.style = "corners".into();
            c.ocr_frame.radius = 24;
        }
        c.frame.sanitize();
        c.ocr_frame.sanitize();
        migrate_recognize_group(c);
        migrate_record_action(c);
        fix_toolbar(c);
        if !matches!(c.toolbar_style.as_str(), "glass" | "frosted" | "flat") {
            c.toolbar_style = "flat".into();
        }
        c.snap_threshold = c.snap_threshold.min(32);
        c.jpg_quality = c.jpg_quality.clamp(40, 100);
        if !matches!(c.color_format.as_str(), "hex" | "rgb" | "hsl") {
            c.color_format = "hex".into();
        }
        let overlay_mode = c.overlay_memory_mode.trim().to_ascii_lowercase();
        if matches!(
            overlay_mode.as_str(),
            "idle_release" | "release_on_close" | "keep_alive"
        ) {
            c.overlay_memory_mode = overlay_mode;
        } else {
            c.overlay_memory_mode = "idle_release".into();
        }
        let l = &mut self.longshot;
        l.scroll_debounce_ms = l.scroll_debounce_ms.clamp(80, 600);
        l.max_height = l.max_height.clamp(2_000, 32_000);
        migrate_translate_providers(&mut self.translate);
        if !matches!(self.translate.target_mode.as_str(), "dropdown" | "capsule") {
            self.translate.target_mode = "dropdown".into();
        }
        sanitize_quick_targets(&mut self.translate.quick_targets);
        let sel = &mut self.translate.selection;
        if !matches!(
            sel.button_position.as_str(),
            "bottomRight" | "topRight" | "bottomLeft" | "topLeft"
        ) {
            sel.button_position = "bottomRight".into();
        }
        if !matches!(sel.button_follow.as_str(), "cursor" | "text") {
            sel.button_follow = "cursor".into();
        }
        sel.glass.sanitize();
        sel.solid.sanitize();
        {
            let c = &mut sel.plain_dot.color;
            let ok = c.len() == 7 && c.starts_with('#') && c[1..].chars().all(|ch| ch.is_ascii_hexdigit());
            if !ok {
                c.clear();
            }
            let size = &mut sel.plain_dot.size;
            *size = PLAIN_DOT_SIZES
                .into_iter()
                .min_by_key(|s| s.abs_diff(*size))
                .unwrap_or(10);
        }
        if !matches!(
            sel.button_style.as_str(),
            "liquid" | "frosted" | "solid" | "dot" | "custom"
        ) {
            sel.button_style = "liquid".into();
        }
        sel.button_size = sel.button_size.clamp(20, 48);
        let mail = &mut self.clipboard.mail_codes;
        if !matches!(
            mail.provider.as_str(),
            "qq" | "163" | "gmail" | "icloud" | "proton" | "custom"
        ) {
            mail.provider = "qq".into();
        }
        if !matches!(mail.security.as_str(), "tls" | "starttls") {
            mail.security = "tls".into();
        }
        mail.address = mail.address.trim().to_string();
        mail.host = mail.host.trim().to_string();
        if !matches!(sel.modifier.as_str(), "none" | "alt" | "ctrl") {
            sel.modifier = "none".into();
        }
        let pop = &mut self.translate.popup;
        pop.width = pop.width.clamp(320, 1000);
        if pop.height != 0 {
            pop.height = pop.height.clamp(200, 1200);
        }
        pop.font_size = pop.font_size.clamp(12, 22);
        pop.opacity = pop.opacity.clamp(0.3, 1.0);
        pop.radius = pop.radius.min(24);
        if !matches!(pop.ai_layout.as_str(), "drawer" | "side") {
            pop.ai_layout = "drawer".into();
        }
        pop.drawer_height = pop.drawer_height.clamp(200, 1000);
        let ai = &mut self.ai;
        for old in ["你是 CHENOCR 里的助手。", "你是 DATO COR 里的助手。"] {
            if let Some(rest) = ai.system_prompt.strip_prefix(old) {
                ai.system_prompt = format!("你是 DATO OCR 里的助手。{rest}");
            }
        }
        ai.temperature = ai.temperature.clamp(0.0, 2.0);
        ai.max_tokens = ai.max_tokens.min(200_000);
        if !THINKING_LEVELS.contains(&ai.thinking.as_str()) {
            ai.thinking = "auto".into();
        }
        ai.providers.retain(|p| !p.id.trim().is_empty());
        for p in &mut ai.providers {
            if !matches!(p.kind.as_str(), "openai" | "anthropic") {
                p.kind = "openai".into();
            }
            p.base_url = p.base_url.trim().trim_end_matches('/').to_string();
            p.models.retain(|m| !m.trim().is_empty());
            p.models.dedup();
        }
        let panel = &mut ai.panel;
        panel.font_size = panel.font_size.clamp(11, 22);
        panel.width = panel.width.clamp(360, 1400);
        panel.height = panel.height.clamp(360, 1400);
        if !matches!(panel.layout.as_str(), "bubble" | "plain") {
            panel.layout = "bubble".into();
        }
        let net = &mut self.network;
        if !matches!(net.proxy_mode.as_str(), "system" | "none" | "custom") {
            net.proxy_mode = "system".into();
        }
        net.proxy_url = net.proxy_url.trim().to_string();
        let cb = &mut self.clipboard;
        if !matches!(cb.panel_style.as_str(), "bottom" | "yabbistir" | "vertical") {
            cb.panel_style = "bottom".into();
        }
        cb.max_text_mb = cb.max_text_mb.clamp(1, 50);
        cb.max_image_mb = cb.max_image_mb.clamp(1, 200);
        for item in &mut cb.blacklist {
            *item = item.trim().to_lowercase();
        }
        cb.blacklist.retain(|s| !s.is_empty());
        let sy = &mut self.sync;
        sy.device_name = sy.device_name.trim().chars().take(40).collect();
        if sy.lan_port < 1024 {
            sy.lan_port = 47380;
        }
        sy.webdav_url = sy.webdav_url.trim().to_string();
        sy.webdav_user = sy.webdav_user.trim().to_string();
        sy.webdav_folder = sy
            .webdav_folder
            .trim()
            .trim_matches(['/', '\\'])
            .to_string();
        if sy.webdav_folder.is_empty() {
            sy.webdav_folder = "DATO-OCR".into();
        }
        sy.webdav_interval = sy.webdav_interval.clamp(5, 300);
        sy.max_image_mb = sy.max_image_mb.clamp(1, 50);
        if !matches!(self.update.channel.as_str(), "cn" | "global") {
            self.update.channel = "cn".into();
        }
        let inp = &mut self.input_stats;
        inp.mouse_dpi = inp.mouse_dpi.clamp(200, 12_000);
        inp.daily_key_goal = inp.daily_key_goal.clamp(500, 100_000);
        if !matches!(inp.retention_days, 0 | 30 | 90 | 180 | 365) {
            inp.retention_days = 0;
        }
        if !matches!(
            inp.keyboard_layout.as_str(),
            "tkl87" | "compact75" | "compact65" | "full104"
        ) {
            inp.keyboard_layout = "tkl87".into();
        }
        if !matches!(
            inp.keyboard_finish.as_str(),
            "silver" | "obsidian" | "frost" | "cobalt"
        ) {
            inp.keyboard_finish = "silver".into();
        }
        if !matches!(
            inp.mouse_shape.as_str(),
            "symmetrical" | "ergonomic" | "compact"
        ) {
            inp.mouse_shape = "symmetrical".into();
        }
        if !matches!(
            inp.mouse_finish.as_str(),
            "silver" | "obsidian" | "frost" | "cobalt"
        ) {
            inp.mouse_finish = "obsidian".into();
        }
        inp.selected_keyboard_id = inp.selected_keyboard_id.trim().to_string();
        inp.selected_mouse_id = inp.selected_mouse_id.trim().to_string();
        inp.custom_keyboard_name = inp.custom_keyboard_name.trim().chars().take(48).collect();
        inp.custom_mouse_name = inp.custom_mouse_name.trim().chars().take(48).collect();
        for item in &mut inp.excluded_apps {
            *item = item.trim().to_lowercase();
        }
        inp.excluded_apps.retain(|s| !s.is_empty());
        inp.excluded_apps.sort();
        inp.excluded_apps.dedup();
        let isl = &mut self.island;
        if isl
            .extra
            .insert("weatherWidgetSeeded".into(), Value::Bool(true))
            .is_none()
            && !isl.widgets.iter().any(|w| w == "weather")
        {
            let pos = isl
                .widgets
                .iter()
                .position(|w| w == "calendar")
                .map(|i| i + 1)
                .unwrap_or(0);
            isl.widgets.insert(pos, "weather".into());
        }
        if isl
            .extra
            .insert("controlsWidgetSeeded".into(), Value::Bool(true))
            .is_none()
            && !isl.widgets.iter().any(|w| w == "controls")
        {
            let pos = isl
                .widgets
                .iter()
                .position(|w| w == "weather")
                .or_else(|| isl.widgets.iter().position(|w| w == "calendar"))
                .map(|i| i + 1)
                .unwrap_or(0);
            isl.widgets.insert(pos, "controls".into());
        }
        if isl
            .extra
            .insert("screenTimeWidgetSeeded".into(), Value::Bool(true))
            .is_none()
            && !isl.widgets.iter().any(|w| w == "screentime")
        {
            let pos = isl
                .widgets
                .iter()
                .position(|w| w == "controls")
                .or_else(|| isl.widgets.iter().position(|w| w == "weather"))
                .map(|i| i + 1)
                .unwrap_or(0);
            isl.widgets.insert(pos, "screentime".into());
        }
        if !matches!(isl.weather_unit.as_str(), "c" | "f") {
            isl.weather_unit = "c".into();
        }
        if !matches!(
            isl.weather_card_size.as_str(),
            "compact" | "medium" | "tall"
        ) {
            isl.weather_card_size = "compact".into();
        }
        isl.weather_cities.retain(|c| {
            !c.name.trim().is_empty()
                && c.latitude.is_finite()
                && c.longitude.is_finite()
                && (-90.0..=90.0).contains(&c.latitude)
                && (-180.0..=180.0).contains(&c.longitude)
        });
        isl.weather_cities.truncate(10);
        if isl.weather_selected < -1
            || (isl.weather_selected >= 0
                && (isl.weather_selected as usize) >= isl.weather_cities.len())
        {
            isl.weather_selected = -1;
        }
        let sr = &mut self.screen_record;
        sr.capture_interval_secs = sr.capture_interval_secs.clamp(1, 300);
        let tier_norm = sr.image_quality_tier.trim().to_ascii_lowercase();
        if matches!(tier_norm.as_str(), "compact" | "high" | "lossless") {
            sr.image_quality_tier = tier_norm;
        } else {
            sr.image_quality_tier = "compact".into();
        }
        if sr.idle_ocr_after_secs != 0 {
            sr.idle_ocr_after_secs = sr.idle_ocr_after_secs.clamp(30, 3600);
        }
        sr.target_kb = sr.target_kb.min(2048);
        sr.storage_quota_mb = sr.storage_quota_mb.clamp(100, 10_000);
        if !matches!(sr.retention_days, 0 | 7 | 14 | 30 | 90) {
            sr.retention_days = 14;
        }
        sr.idle_away_secs = sr.idle_away_secs.clamp(30, 3600);
        if sr.drift_nudge_mins != 0 {
            sr.drift_nudge_mins = sr.drift_nudge_mins.clamp(3, 60);
        }
        sr.daily_focus_goal_mins = sr.daily_focus_goal_mins.clamp(30, 960);
        sr.daily_distract_budget_mins = sr.daily_distract_budget_mins.clamp(10, 360);
        if !matches!(sr.event_window_mins, 5 | 15 | 30) {
            sr.event_window_mins = 5;
        }
        sr.merge_max_span_secs = sr.merge_max_span_secs.clamp(600, 43_200);
        sr.merge_max_gap_secs = sr.merge_max_gap_secs.clamp(60, 7_200);
        sr.merge_max_events = sr.merge_max_events.clamp(1, 60);
        let upgrade_norm = sr.ocr_upgrade_mode.trim().to_ascii_lowercase();
        if matches!(
            upgrade_norm.as_str(),
            "local_only" | "manual" | "smart_low_conf" | "background_slow"
        ) {
            sr.ocr_upgrade_mode = upgrade_norm;
        } else {
            sr.ocr_upgrade_mode = "local_only".into();
        }
        let capture_ocr_norm = sr.capture_ocr_mode.trim().to_ascii_lowercase();
        if matches!(capture_ocr_norm.as_str(), "deferred" | "realtime") {
            sr.capture_ocr_mode = capture_ocr_norm;
        } else {
            sr.capture_ocr_mode = "deferred".into();
        }
        sanitize_sr_notifications(&mut sr.notifications);
        sanitize_focus(&mut self.focus);
        self
    }
}

#[cfg(test)]
mod overlay_mode_tests {
    use super::*;

    #[test]
    fn sanitized_normalizes_capture_overlay_memory_mode() {
        for valid in ["idle_release", "release_on_close", "keep_alive"] {
            let mut s = Settings::default();
            s.capture.overlay_memory_mode = valid.into();
            let s = s.sanitized();
            assert_eq!(s.capture.overlay_memory_mode, valid);
        }

        for invalid in ["", "unknown", "immediate", "KEEP-ALIVE"] {
            let mut s = Settings::default();
            s.capture.overlay_memory_mode = invalid.into();
            let s = s.sanitized();
            assert_eq!(s.capture.overlay_memory_mode, "idle_release");
        }
    }
}
