//! AI 对话、翻译、划词与邮箱验证码配置。

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// AI 对话（OpenAI 兼容接口 / Anthropic 接口）。密钥不在这里，在数据库 secrets 表（DPAPI 加密）。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AiSettings {
    pub providers: Vec<AiProvider>,
    /// 默认模型，格式 `服务商id/模型名`；空 = 第一个可用的
    pub default_model: String,
    /// 识别表格 / 公式（AI 看图）用的模型，格式同上；空 = 跟默认模型一样。看图认表格、公式不需要大模型，
    /// 单独选个快的，几秒就认完（大模型经中转常要十几二十秒）
    pub vision_model: String,
    pub system_prompt: String,
    pub temperature: f64,
    /// 0 = 用服务商的默认值
    pub max_tokens: u32,
    /// 思考深度：auto = 不指定（模型自己的默认）| low | medium | high | max
    pub thinking: String,
    /// 快捷提问。`{text}` 换成上下文文字（选中的字 / 识字结果）
    pub quick_prompts: Vec<QuickPrompt>,
    pub panel: AiPanelStyle,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AiProvider {
    pub id: String,
    pub name: String,
    /// openai = OpenAI 兼容（OpenAI / DeepSeek / 通义 / Kimi / 智谱 / Ollama …）| anthropic
    pub kind: String,
    pub base_url: String,
    /// 用户从"检测模型"结果里挑出来要用的模型
    pub models: Vec<String>,
    pub enabled: bool,
}

impl Default for AiProvider {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            kind: "openai".into(),
            base_url: String::new(),
            models: Vec::new(),
            enabled: true,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct QuickPrompt {
    pub id: String,
    pub label: String,
    pub prompt: String,
}

/// 对话面板外观。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AiPanelStyle {
    pub font_size: u32,
    /// 独立窗口 / 划词面板展开后的大小（逻辑像素）
    pub width: u32,
    pub height: u32,
    /// bubble = 聊天气泡 | plain = 文档式（不加气泡，适合长回答）
    pub layout: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Default for AiPanelStyle {
    fn default() -> Self {
        Self {
            font_size: 14,
            width: 520,
            height: 620,
            layout: "bubble".into(),
            extra: Map::new(),
        }
    }
}

/// 系统提示词和快捷提问的默认内容。它们存在设置里、用户可以改；没改过的会跟着界面语言换
/// （见 `AiSettings::follow_language`）。
fn ai_defaults(english: bool) -> (String, Vec<QuickPrompt>) {
    let prompt = |id: &str, label: &str, prompt: &str| QuickPrompt {
        id: id.into(),
        label: label.into(),
        prompt: prompt.into(),
    };
    if english {
        (
            "You are the assistant inside DATO OCR. Answer concisely and accurately, in English by default; if the user's content is in another language or they ask for one, follow that.".into(),
            vec![
                prompt("explain", "Explain", "Explain the following:\n\n{text}"),
                prompt("summary", "Summarize", "Summarize the key points of the following in a few sentences:\n\n{text}"),
                prompt("translate", "Translate", "Translate the following into English (if it is already in English, translate it into Chinese). Give only the translation:\n\n{text}"),
                prompt("polish", "Polish", "Polish the following text. Keep its meaning and language, and make it read more naturally:\n\n{text}"),
                prompt("reply", "Reply for me", "Someone sent me this message. Write a suitable reply for me:\n\n{text}"),
            ],
        )
    } else {
        (
            "你是 DATO OCR 里的助手。回答简洁、准确，默认用简体中文；用户给的内容是什么语言、要求用什么语言，就照做。".into(),
            vec![
                prompt("explain", "解释", "解释下面这段内容：\n\n{text}"),
                prompt("summary", "总结", "用几句话总结下面这段内容的要点：\n\n{text}"),
                prompt("translate", "翻译", "把下面这段内容翻译成中文（如果已经是中文就翻译成英文），只给译文：\n\n{text}"),
                prompt("polish", "润色", "润色下面这段文字，保持原意和语言，让它更通顺自然：\n\n{text}"),
                prompt("reply", "帮我回复", "这是别人发给我的消息，帮我写一条得体的回复：\n\n{text}"),
            ],
        )
    }
}

/// 没选预设时新建的服务商叫什么（和前端 settings.ai.customProvider 一致）
fn custom_provider_name(english: bool) -> &'static str {
    if english {
        "Custom service"
    } else {
        "自定义服务"
    }
}

impl Default for AiSettings {
    fn default() -> Self {
        let (system_prompt, quick_prompts) = ai_defaults(crate::i18n::english());
        Self {
            providers: Vec::new(),
            default_model: String::new(),
            vision_model: String::new(),
            system_prompt,
            temperature: 0.7,
            max_tokens: 0,
            thinking: "auto".into(),
            quick_prompts,
            panel: Default::default(),
            extra: Map::new(),
        }
    }
}

impl AiSettings {
    /// 界面语言变了：还是另一种语言的默认内容的（用户没改过），换成这种语言的默认内容。
    /// 不然英文界面下系统提示词还写着"默认用简体中文"，AI 就一直回中文。用户改过的一个字都不动。
    pub fn follow_language(&mut self, english: bool) {
        let (other_system, other_prompts) = ai_defaults(!english);
        let (system, prompts) = ai_defaults(english);
        if self.system_prompt == other_system {
            self.system_prompt = system;
        }
        for (theirs, ours) in other_prompts.iter().zip(&prompts) {
            if let Some(p) = self.quick_prompts.iter_mut().find(|p| p.id == theirs.id) {
                if p.label == theirs.label {
                    p.label = ours.label.clone();
                }
                if p.prompt == theirs.prompt {
                    p.prompt = ours.prompt.clone();
                }
            }
        }
        for provider in &mut self.providers {
            if provider.name == custom_provider_name(!english) {
                provider.name = custom_provider_name(english).into();
            }
        }
    }
}

/// AI 思考深度的几档，从浅到深。
pub const THINKING_LEVELS: [&str; 5] = ["auto", "low", "medium", "high", "max"];

/// 全部翻译源 id。内置免费源在前，自填密钥的在后。
pub const TRANSLATE_PROVIDERS: [&str; 13] = [
    "bing",
    "transmart",
    "youdao",
    "indextranslate",
    "google",
    "deepl",
    "openai",
    "baidu",
    "caiyun",
    "niutrans",
    "azure",
    "tencentcloud",
    "volcengine",
];

/// 用户自己添加的翻译（内置里没有的）。密钥不在这里，加密存在密钥表里。
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct CustomTranslator {
    /// `custom-` 开头的唯一标识，在 `providers` 的顺序表里用的也是它
    pub id: String,
    pub name: String,
    /// ai = OpenAI 兼容的模型接口 | deeplx = DeepLX 这类自建接口 | http = 自己描述的任意 HTTP 接口
    pub kind: String,
    /// ai：接口地址（到 /v1 为止）；deeplx、http：完整的请求地址
    pub url: String,
    /// ai：模型名
    pub model: String,
    /// ai：自己的翻译提示词（`{to}` `{from}` 换成语言名），空 = 用内置的
    pub prompt: String,
    /// http：请求头，一行一个 `名字: 值`
    pub headers: String,
    /// http：请求体模板（`{text}` `{from}` `{to}` `{key}`），空 = 发 GET
    pub body: String,
    /// http：译文在返回的 JSON 里的路径（`data.translations.0.text`），空 = 整个返回内容就是译文
    pub path: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderEntry {
    pub id: String,
    pub enabled: bool,
}

/// 目标语言胶囊固定提供的三门快捷语言（顺序可拖拽调整，首位即默认目标语言）。
pub const QUICK_TARGET_LANGS: [&str; 3] = ["zh", "en", "ja"];

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct TranslateSettings {
    /// auto = 中文 ↔ 英文自动；否则为目标语言代码
    pub target_language: String,
    /// 目标语言选择器形态：dropdown = 经典下拉列表（默认）| capsule = 中/英/日拖拽胶囊
    pub target_mode: String,
    /// 胶囊模式下的目标语言顺序（始终为 zh / en / ja 的排列，首位为默认翻译目标）
    pub quick_targets: Vec<String>,
    /// 全部翻译源及顺序。排在最前面的可用源就是默认源，失败时依次往后降级
    pub providers: Vec<ProviderEntry>,
    /// 翻译面板同时显示所有已启用源的结果；关掉只显示默认源
    pub show_all_providers: bool,
    /// 截图原位翻译用哪个翻译源：auto = 按上面的顺序；指定的源失败时照样按顺序降级
    pub region_provider: String,
    /// 截图原位翻译后在选区旁边并排显示原图对照（默认开；用户在翻译条上关掉后记住）
    pub region_compare: bool,
    pub custom_base_url: String,
    pub custom_model: String,
    /// 用户自己添加的翻译
    pub custom: Vec<CustomTranslator>,
    pub selection: SelectionTranslateSettings,
    /// 划词翻译面板的外观
    pub popup: PopupStyle,
    /// 朗读（翻译面板上的小喇叭）
    pub speech: SpeechSettings,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// 朗读：语速、音调、每种语言用哪个声音
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct SpeechSettings {
    /// 语速倍数：1 = 正常，0.5 ~ 2
    pub rate: f64,
    /// 音调倍数：1 = 正常，0.5 ~ 2
    pub pitch: f64,
    /// 语言代码（zh、en、ja……）→ 声音的标识；没设的语言用系统默认的声音
    pub voices: std::collections::BTreeMap<String, String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Default for SpeechSettings {
    fn default() -> Self {
        Self {
            rate: 1.0,
            pitch: 1.0,
            voices: Default::default(),
            extra: Map::new(),
        }
    }
}

/// 划词翻译面板外观。尺寸是逻辑像素；用户拖拽改了大小会写回这里。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct PopupStyle {
    pub width: u32,
    /// 0 = 自动（按同时显示的翻译源个数）
    pub height: u32,
    pub font_size: u32,
    pub opacity: f64,
    pub radius: u32,
    /// 面板顶部显示原文
    pub show_source: bool,
    /// 问 AI 时对话区怎么出来：drawer = 从面板底部往上弹出的抽屉 | side = 在右侧展开
    pub ai_layout: String,
    /// 抽屉的高度（逻辑像素）
    pub drawer_height: u32,
    /// 毛玻璃：窗口背后的内容模糊透出来（系统材质，圆角由系统决定）
    pub blur: bool,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Default for PopupStyle {
    fn default() -> Self {
        Self {
            width: 380,
            height: 0,
            font_size: 15,
            // 毛玻璃默认开着：色调要淡，背后的模糊才透得出来
            opacity: 0.45,
            radius: 24,
            show_source: false,
            ai_layout: "drawer".into(),
            drawer_height: 380,
            blur: true,
            extra: Map::new(),
        }
    }
}

impl TranslateSettings {
    /// 当前生效的默认目标语言：胶囊模式取首位语言，下拉模式取 `target_language`（可能为 `"auto"`）。
    pub fn effective_default_target(&self) -> &str {
        if self.target_mode == "capsule" {
            self.quick_targets.first().map(String::as_str).unwrap_or("zh")
        } else {
            self.target_language.as_str()
        }
    }
}

impl Default for TranslateSettings {
    fn default() -> Self {
        Self {
            target_language: "auto".into(),
            target_mode: "dropdown".into(),
            quick_targets: QUICK_TARGET_LANGS.iter().map(|s| (*s).into()).collect(),
            // 新安装默认打开并首选 B站 Index-Translate（免密钥、国内直连、35B 大模型质量出色），
            // 其余免费/自填密钥源按常用度排在后面，用户可按需一键启用
            providers: [
                "indextranslate",
                "youdao",
                "bing",
                "transmart",
                "google",
                "deepl",
                "openai",
            ]
                .iter()
                .map(|id| ProviderEntry {
                    id: (*id).into(),
                    enabled: *id == "indextranslate",
                })
                .collect(),
            show_all_providers: true,
            region_provider: "auto".into(),
            region_compare: true,
            custom_base_url: "https://api.openai.com/v1".into(),
            custom_model: "gpt-4o-mini".into(),
            custom: Vec::new(),
            selection: Default::default(),
            popup: Default::default(),
            speech: Default::default(),
            extra: Map::new(),
        }
    }
}

/// 邮箱验证码：用 IMAP 连邮箱，新邮件里认出验证码就自动复制（Windows、macOS 都一样）。
/// 密码（各家叫"授权码""应用专用密码"）不在这里，加密存在密钥表里，也不参与多端同步：每台设备各连各的。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct MailCodeSettings {
    pub enabled: bool,
    /// qq | 163 | gmail | icloud | proton | custom。预设的几家服务器地址是定死的（`otp::mail::endpoint`）
    pub provider: String,
    /// 邮箱地址，也是登录名
    pub address: String,
    /// 服务器地址，只有 custom 用
    pub host: String,
    /// 端口：custom 和 proton（Proton Mail Bridge 的本机端口可以改）用，0 = 默认
    pub port: u16,
    /// tls | starttls，只有 custom 用
    pub security: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Default for MailCodeSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            provider: "qq".into(),
            address: String::new(),
            host: String::new(),
            port: 0,
            security: "tls".into(),
            extra: Map::new(),
        }
    }
}

/// 划词翻译（规格 04 §8.2 的扩展）。快捷键 Ctrl+Alt+T 始终可用。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct SelectionTranslateSettings {
    /// 选中文字后在选区旁边显示一个小翻译按钮
    pub show_button: bool,
    /// bottomRight | topRight | bottomLeft | topLeft
    pub button_position: String,
    /// 按钮摆在哪儿：cursor = 松开鼠标的地方 | text = 选中那段字的角上（问不到文字范围时照旧跟鼠标）
    pub button_follow: String,
    /// 划词按钮的样子：liquid = 液态玻璃（通透）| frosted = 磨砂玻璃（更实，密集文字上更好认）|
    /// solid = 纯色（没有玻璃效果，弹出最快、最省资源）| custom = 自定义（液态玻璃的各项自己调，见 `glass`）
    pub button_style: String,
    /// 自定义玻璃的各项（样式选"自定义"时用）
    pub glass: GlassTuning,
    /// 纯色圆点的配色（样式选"纯色"时用）
    pub solid: SolidDot,
    /// 小圆点样式的颜色和白边（样式选"小圆点"时用）
    pub plain_dot: PlainDot,
    /// 选中的是系统语言的文字（中文系统里选中文）时不弹按钮
    pub skip_system_language: bool,
    /// 选中这些语言的文字时不弹按钮（语言代码：zh、en、ja……）
    pub skip_languages: Vec<String>,
    /// 划词按钮圆点的直径（逻辑像素）
    pub button_size: u32,
    /// none | alt | ctrl：按住它选文字，松开鼠标直接弹翻译面板
    pub modifier: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Default for SelectionTranslateSettings {
    fn default() -> Self {
        Self {
            show_button: true,
            button_position: "bottomRight".into(),
            button_follow: "cursor".into(),
            button_style: "liquid".into(),
            glass: GlassTuning::default(),
            solid: SolidDot::default(),
            plain_dot: PlainDot::default(),
            skip_system_language: false,
            skip_languages: Vec::new(),
            button_size: 28,
            modifier: "none".into(),
            extra: Map::new(),
        }
    }
}

/// 划词按钮的自定义玻璃：都是 0 ~ 100 的滑块，默认值就是"液态玻璃"的样子（页面 `liquidLens.ts` 换算成折射参数）
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct GlassTuning {
    /// 色差：边缘彩边有多明显（0 = 没有彩边）
    pub dispersion: u32,
    /// 模糊：透过玻璃看到的画面糊多少（0 = 清楚）
    pub blur: u32,
    /// 折射：边缘把画面压弯得多厉害
    pub refraction: u32,
    /// 放大：中间放大多少
    pub magnify: u32,
    /// 图标底下那团雾：越浓图标越清楚，玻璃越不通透
    pub veil: u32,
    /// 玻璃上那层淡色的浓淡
    pub tint: u32,
    /// 高光的强弱
    pub highlight: u32,
}

impl Default for GlassTuning {
    fn default() -> Self {
        Self {
            dispersion: 35,
            blur: 0,
            refraction: 48,
            magnify: 20,
            veil: 88,
            tint: 10,
            highlight: 70,
        }
    }
}

impl GlassTuning {
    pub(super) fn sanitize(&mut self) {
        for v in [
            &mut self.dispersion,
            &mut self.blur,
            &mut self.refraction,
            &mut self.magnify,
            &mut self.veil,
            &mut self.tint,
            &mut self.highlight,
        ] {
            *v = (*v).min(100);
        }
    }
}

/// 纯色划词圆点的配色。颜色是 #RRGGBB，空 = 跟着深浅色主题（浅色白底、深色深灰底，图标是强调色）
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct SolidDot {
    /// 圆点的底色
    pub background: String,
    /// 圆点里图标的颜色
    pub icon: String,
    /// 边框颜色
    pub border: String,
    /// 边框粗细（逻辑像素，0 ~ 4；0 = 没有边框）
    pub border_width: f64,
    /// 阴影浓淡（0 ~ 100；0 = 没有阴影）
    pub shadow: u32,
}

impl Default for SolidDot {
    fn default() -> Self {
        Self {
            background: String::new(),
            icon: String::new(),
            border: String::new(),
            border_width: 0.5,
            shadow: 50,
        }
    }
}

impl SolidDot {
    pub(super) fn sanitize(&mut self) {
        for c in [&mut self.background, &mut self.icon, &mut self.border] {
            let ok = c.len() == 7 && c.starts_with('#') && c[1..].chars().all(|ch| ch.is_ascii_hexdigit());
            if !ok {
                c.clear();
            }
        }
        self.border_width = if self.border_width.is_finite() { self.border_width.clamp(0.0, 4.0) } else { 0.5 };
        self.shadow = self.shadow.min(100);
    }
}

/// 小圆点的几档大小（逻辑像素）
pub const PLAIN_DOT_SIZES: [u32; 4] = [8, 10, 12, 14];

/// "小圆点"样式：一颗实心的小点，没有图标。颜色是 #RRGGBB，空 = 强调色
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct PlainDot {
    pub color: String,
    /// 外面一圈白边（压在深色、彩色内容上也认得出）
    pub border: bool,
    /// 点的直径（逻辑像素）：8 / 10 / 12 / 14 四档
    pub size: u32,
}

impl Default for PlainDot {
    fn default() -> Self {
        Self {
            color: String::new(),
            border: true,
            size: 10,
        }
    }
}

/// 规范化胶囊目标语言列表：仅保留 zh / en / ja，去重并补齐缺失项，确保始终是三者的排列。
pub(super) fn sanitize_quick_targets(raw: &mut Vec<String>) {
    let mut out = Vec::with_capacity(QUICK_TARGET_LANGS.len());
    for item in raw.iter() {
        let code = item.trim();
        if QUICK_TARGET_LANGS.contains(&code) && !out.iter().any(|x: &String| x == code) {
            out.push(code.to_string());
        }
    }
    for &lang in &QUICK_TARGET_LANGS {
        if !out.iter().any(|x| x == lang) {
            out.push(lang.to_string());
        }
    }
    *raw = out;
}

/// 旧版用 `freeProviders`（启用的免费源）+ `customKind`（一个自填源）两个字段，
/// 新版合并成一个带顺序和开关的 `providers` 列表。顺手补齐缺的源、去掉不认识的。
pub(super) fn migrate_translate_providers(tr: &mut TranslateSettings) {
    let old_free = tr.extra.remove("freeProviders");
    let old_custom = tr.extra.remove("customKind");
    tr.extra.remove("provider");
    if old_free.is_some() || old_custom.is_some() {
        let mut list = Vec::new();
        if let Some(custom) = old_custom.as_ref().and_then(Value::as_str) {
            if matches!(custom, "deepl" | "openai") {
                // 旧版里自填源总是优先
                list.push(ProviderEntry {
                    id: custom.into(),
                    enabled: true,
                });
            }
        }
        let free: Vec<String> = old_free
            .and_then(|v| serde_json::from_value(v).ok())
            .unwrap_or_default();
        for id in free {
            // 早期默认源 microsoft（Edge 翻译接口）已下线，换成必应网页版
            let id = if id == "microsoft" { "bing".into() } else { id };
            list.push(ProviderEntry { id, enabled: true });
        }
        tr.providers = list;
    }
    // 自己添加的：标识、类型不对的丢掉，名字空的补一个
    let mut custom_ids: Vec<String> = Vec::new();
    tr.custom.retain_mut(|c| {
        c.id = c.id.trim().to_string();
        let ok = c.id.starts_with("custom-")
            && !custom_ids.contains(&c.id)
            && matches!(c.kind.as_str(), "ai" | "deeplx" | "http");
        if ok {
            if c.name.trim().is_empty() {
                c.name = c.kind.to_uppercase();
            }
            custom_ids.push(c.id.clone());
        }
        ok
    });
    let mut seen: Vec<String> = Vec::new();
    tr.providers.retain(|p| {
        let known = TRANSLATE_PROVIDERS.contains(&p.id.as_str()) || custom_ids.contains(&p.id);
        let keep = known && !seen.contains(&p.id);
        seen.push(p.id.clone());
        keep
    });
    // 刚添加的自定义翻译：排到最后，直接打开
    for id in &custom_ids {
        if !tr.providers.iter().any(|p| &p.id == id) {
            tr.providers.push(ProviderEntry {
                id: id.clone(),
                enabled: true,
            });
        }
    }
    for id in TRANSLATE_PROVIDERS {
        if tr.providers.iter().any(|p| p.id == id) {
            continue;
        }
        if id == "youdao" {
            // 后来加的免费源：老用户也直接打开，排在腾讯翻译后面（没有就排最后）
            let at = tr
                .providers
                .iter()
                .position(|p| p.id == "transmart")
                .map_or(tr.providers.len(), |i| i + 1);
            tr.providers.insert(
                at,
                ProviderEntry {
                    id: id.into(),
                    enabled: true,
                },
            );
            continue;
        }
        if id == "indextranslate" {
            // 后来加的免费大模型翻译源：老用户也直接打开，排在有道翻译后面（没有就排最后）
            let at = tr
                .providers
                .iter()
                .position(|p| p.id == "youdao")
                .map_or(tr.providers.len(), |i| i + 1);
            tr.providers.insert(
                at,
                ProviderEntry {
                    id: id.into(),
                    enabled: true,
                },
            );
            continue;
        }
        tr.providers.push(ProviderEntry {
            id: id.into(),
            enabled: false,
        });
    }
}
