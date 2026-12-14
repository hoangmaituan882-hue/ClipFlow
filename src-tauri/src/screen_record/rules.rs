//! 屏幕时间确定性分类规则引擎与窗口标题解析器。
//!
//! 版权致谢：
//! - 确定性规则优先级与标题归一化思路参考 Patina (https://github.com/Ceceliaee/patina, MIT)；
//! - 同应用按网址 / B站 / YouTube / 社媒内容细分创作与分心策略参考 Drifty (https://github.com/edgethink00/drifty, AGPL-3.0)。

use crate::storage::screen_record::{normalize_stage, SrProject, SrRule};

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ParsedTitle {
    pub subwindow_name: String,
    pub domain: Option<String>,
    pub file_path: Option<String>,
    pub git_repo: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ClassificationOutcome {
    pub stage: String,
    pub project_id: Option<String>,
    pub rule_id: Option<i64>,
    pub matched_rule_ids: Vec<i64>,
    pub is_video_learn: bool,
    pub is_browser: bool,
}

const BROWSER_EXES: &[&str] = &[
    "chrome.exe",
    "msedge.exe",
    "firefox.exe",
    "arc.exe",
    "brave.exe",
    "opera.exe",
    "vivaldi.exe",
    "zen.exe",
    "floorp.exe",
    "waterfox.exe",
    "safari",
];

const IDE_FLOW_EXES: &[&str] = &[
    "code.exe",
    "code - insiders.exe",
    "cursor.exe",
    "windsurf.exe",
    "zed.exe",
    "antigravity.exe",
    "idea64.exe",
    "rustrover64.exe",
    "webstorm64.exe",
    "pycharm64.exe",
    "goland64.exe",
    "clion64.exe",
    "rider64.exe",
    "devenv.exe",
    "sublime_text.exe",
    "nvim.exe",
    "windowsterminal.exe",
    "wt.exe",
    "wezterm-gui.exe",
    "alacritty.exe",
    "powershell.exe",
    "pwsh.exe",
    "cmd.exe",
    "git-bash.exe",
    "datagrip64.exe",
    "postman.exe",
    "apifox.exe",
];

const CREATE_EXES: &[&str] = &[
    "figma.exe",
    "notion.exe",
    "obsidian.exe",
    "typora.exe",
    "logseq.exe",
    "photoshop.exe",
    "illustrator.exe",
    "afterfx.exe",
    "premiere.exe",
    "blender.exe",
    "davinci resolve.exe",
    "winword.exe",
    "excel.exe",
    "powerpnt.exe",
    "wps.exe",
    "et.exe",
    "wpp.exe",
    "onenote.exe",
    "xmind.exe",
    "feishu.exe",
    "lark.exe",
    "slack.exe",
    "linear.exe",
    "chenocr.exe",
];

const DISTRACT_EXES: &[&str] = &[
    "steam.exe",
    "steamwebhelper.exe",
    "epicgameslauncher.exe",
    "bilibili.exe",
    "douyin.exe",
    "wegame.exe",
    "genshinimpact.exe",
    "starrail.exe",
    "valorant.exe",
    "leagueclientux.exe",
    "potplayermini64.exe",
    "vlc.exe",
    "iqiyi.exe",
    "qqlive.exe",
];

pub fn is_browser_exe(exe_key: &str) -> bool {
    let key = exe_key.trim().to_ascii_lowercase();
    BROWSER_EXES.iter().any(|b| *b == key)
}

pub fn infer_default_stage(exe_key: &str) -> &'static str {
    let key = exe_key.trim().to_ascii_lowercase();
    if IDE_FLOW_EXES.iter().any(|k| *k == key) {
        return "flow";
    }
    if CREATE_EXES.iter().any(|k| *k == key) {
        return "create";
    }
    if DISTRACT_EXES.iter().any(|k| *k == key) {
        return "distract";
    }
    "browse"
}

/// 从原始窗口标题提取干净子窗口名、常见浏览器域名、代码文件路径与 Git 仓库线索。
pub fn parse_window_title(exe_key: &str, raw_title: &str) -> ParsedTitle {
    let trimmed = raw_title.trim();
    if trimmed.is_empty() {
        return ParsedTitle::default();
    }

    let sub = strip_app_suffix(trimmed);
    let browser = is_browser_exe(exe_key);
    let domain = if browser {
        infer_domain_from_title(trimmed)
    } else {
        None
    };

    let (file_path, git_repo) = extract_code_context(exe_key, &sub);

    ParsedTitle {
        subwindow_name: sub,
        domain,
        file_path,
        git_repo,
    }
}

fn is_browser_profile_suffix(tail: &str) -> bool {
    let lower = tail.trim().to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "personal" | "work" | "guest" | "个人" | "工作" | "访客" | "inprivate"
    ) {
        return true;
    }
    lower.starts_with("profile ")
        || lower.starts_with("配置文件 ")
        || lower.starts_with("配置文件")
}

fn strip_app_suffix(title: &str) -> String {
    const BROWSER_SUFFIXES: &[&str] = &[
        " - Google Chrome",
        " - Microsoft\u{200b} Edge",
        " - Microsoft Edge",
        " — Mozilla Firefox",
        " - Mozilla Firefox",
        " - Arc",
        " - Brave",
        " - Chromium",
    ];
    const NON_BROWSER_SUFFIXES: &[&str] = &[
        " - Visual Studio Code",
        " - Cursor",
        " - Windsurf",
        " - Antigravity",
        " - Obsidian",
        " - Notion",
        " – Figma",
        " - Figma",
    ];
    let mut s = title.trim().to_string();
    let mut stripped_browser = false;

    for suf in BROWSER_SUFFIXES {
        if let Some(prefix) = s.strip_suffix(suf) {
            s = prefix.trim().to_string();
            stripped_browser = true;
            break;
        }
    }
    if !stripped_browser {
        // 兼容 "<标题> - Google Chrome - Personal" 顺序：先剥末尾 Profile，再剥浏览器名
        if let Some(pos) = s.rfind(" - ") {
            let tail = &s[pos + 3..];
            if is_browser_profile_suffix(tail) {
                let before = s[..pos].trim();
                for suf in BROWSER_SUFFIXES {
                    if let Some(prefix) = before.strip_suffix(suf) {
                        s = prefix.trim().to_string();
                        stripped_browser = true;
                        break;
                    }
                }
            }
        }
    }
    if stripped_browser {
        // 兼容 "<标题> - Personal - Microsoft Edge"：剥掉浏览器名后，再剥一层 Profile 后缀（P2-06）
        if let Some(pos) = s.rfind(" - ") {
            let tail = &s[pos + 3..];
            if is_browser_profile_suffix(tail) {
                s = s[..pos].trim().to_string();
            }
        }
        return s;
    }

    for suf in NON_BROWSER_SUFFIXES {
        if let Some(prefix) = s.strip_suffix(suf) {
            s = prefix.trim().to_string();
            break;
        }
    }
    s
}

/// 严格域名边界匹配：仅允许完全相等或子域名后缀（如 `api.x.com` 匹配 `x.com`，但 `box.com` 绝不匹配 `x.com`，P2-06）。
pub(crate) fn domain_matches(domain: &str, pattern: &str) -> bool {
    let d = domain
        .trim()
        .to_ascii_lowercase()
        .trim_start_matches("www.")
        .trim_end_matches('.')
        .to_string();
    let p = pattern
        .trim()
        .to_ascii_lowercase()
        .trim_start_matches("www.")
        .trim_start_matches('.')
        .trim_end_matches('.')
        .to_string();
    if d.is_empty() || p.is_empty() {
        return false;
    }
    d == p || (d.len() > p.len() && d.ends_with(&p) && d.as_bytes()[d.len() - p.len() - 1] == b'.')
}

/// 英文词边界匹配（P2-06）：
/// - 对纯 ASCII 关键词要求匹配边界前后不为 ASCII 字母/数字（避免 `hig` 命中 `highlight`、`css` 命中 `success`、`rust` 命中 `trust`）；
/// - 中文字符不算 ASCII 字母数字，因此 `"学习rust教程"` 仍可正常命中 `"rust"`；
/// - 含非 ASCII 字符（中文）的词走常规子串匹配。
pub(crate) fn contains_keyword_boundary(haystack_lower: &str, needle_lower: &str) -> bool {
    if needle_lower.is_empty() {
        return false;
    }
    if !needle_lower.is_ascii() {
        return haystack_lower.contains(needle_lower);
    }
    let h_bytes = haystack_lower.as_bytes();
    let n_len = needle_lower.len();
    let mut offset = 0usize;
    while let Some(rel) = haystack_lower[offset..].find(needle_lower) {
        let start = offset + rel;
        let end = start + n_len;
        let left_ok = start == 0 || !h_bytes[start - 1].is_ascii_alphanumeric();
        let right_ok = end == h_bytes.len() || !h_bytes[end].is_ascii_alphanumeric();
        if left_ok && right_ok {
            return true;
        }
        offset = start + 1;
        while offset < haystack_lower.len() && !haystack_lower.is_char_boundary(offset) {
            offset += 1;
        }
    }
    false
}

fn infer_domain_from_title(title: &str) -> Option<String> {
    let lower = title.to_ascii_lowercase();

    // 1. 直接匹配标题里出现的显式域名（如 localhost:1420 / github.com / docs.rs）
    for token in lower.split(|c: char| c.is_whitespace() || matches!(c, '|' | '(' | ')' | '[' | ']' | '<' | '>' | '"' | '\'')) {
        let t = token
            .trim_start_matches("https://")
            .trim_start_matches("http://")
            .trim_end_matches(['/', ',', '.', ';', ':']);
        if t.starts_with("localhost") || t.starts_with("127.0.0.1") {
            return Some("localhost".into());
        }
        if let Some(host) = t.split('/').next() {
            let host = host.split(':').next().unwrap_or(host);
            if host.contains('.')
                && host.len() >= 4
                && host.len() <= 64
                && host
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
                && KNOWN_TLDS.iter().any(|tld| host.ends_with(tld))
            {
                return Some(host.trim_start_matches("www.").to_string());
            }
        }
    }

    // 2. 常见站点标题指纹映射（无需浏览器扩展也能精准归域）
    const SITE_MAP: &[(&[&str], &str)] = &[
        (&["bilibili", "哔哩哔哩", "_bilibili"], "bilibili.com"),
        (&["youtube", " - youtube"], "youtube.com"),
        (&["github", "pull request", "github.com"], "github.com"),
        (&["gitlab"], "gitlab.com"),
        (&["figma"], "figma.com"),
        (&["notion"], "notion.so"),
        (&["linear"], "linear.app"),
        (&["知乎", "zhihu"], "zhihu.com"),
        (&["微博", "weibo"], "weibo.com"),
        (&["抖音", "douyin"], "douyin.com"),
        (&["小红书", "xiaohongshu"], "xiaohongshu.com"),
        (&[" / x", "twitter"], "x.com"),
        (&["reddit"], "reddit.com"),
        (&["stack overflow", "stackoverflow"], "stackoverflow.com"),
        (&["mdn web docs", "mdn"], "developer.mozilla.org"),
        (&["apple developer", "human interface guidelines"], "developer.apple.com"),
        (&["docs.rs", "crates.io"], "docs.rs"),
        (&["chatgpt"], "chatgpt.com"),
        (&["claude"], "claude.ai"),
        (&["gemini"], "gemini.google.com"),
        (&["掘金", "juejin"], "juejin.cn"),
        (&["v2ex"], "v2ex.com"),
        (&["豆瓣", "douban"], "douban.com"),
        (&["twitch"], "twitch.tv"),
        (&["netflix"], "netflix.com"),
    ];

    for (patterns, dom) in SITE_MAP {
        if patterns.iter().any(|p| contains_keyword_boundary(&lower, p)) {
            return Some((*dom).to_string());
        }
    }
    None
}

const KNOWN_TLDS: &[&str] = &[
    ".com", ".cn", ".io", ".dev", ".app", ".org", ".net", ".rs", ".ai", ".so", ".tv", ".me", ".co",
];

/// 从 IDE / 终端标题提取当前文件与项目仓库名（例：`IslandView.tsx - DATO-OCR`）。
fn extract_code_context(exe_key: &str, sub: &str) -> (Option<String>, Option<String>) {
    let key = exe_key.to_ascii_lowercase();
    let is_dev = IDE_FLOW_EXES.iter().any(|k| *k == key);
    if !is_dev {
        return (None, None);
    }

    // 常见格式：`file.rs - RepoName` 或 `● file.tsx - ProjectName`
    let parts: Vec<&str> = sub.split(" - ").map(str::trim).filter(|p| !p.is_empty()).collect();
    if parts.len() >= 2 {
        let first = parts[0].trim_start_matches(['●', '•', '*']).trim();
        let file = if first.contains('.') && first.len() <= 120 {
            Some(first.to_string())
        } else {
            None
        };
        let repo = parts
            .last()
            .map(|r| r.trim_matches(['[', ']', '(', ')']).trim())
            .filter(|r| !r.is_empty() && r.len() <= 80 && !r.contains(':'))
            .map(str::to_string);
        return (file, repo);
    }

    // 终端标题带路径（如 `E:\123pan\AI xianmu\2030\jtieban\DATO-OCR`）
    if sub.contains('\\') || sub.contains('/') {
        let seg = sub
            .rsplit(['\\', '/'])
            .find(|s| !s.trim().is_empty())
            .map(|s| s.trim().to_string());
        return (Some(sub.to_string()), seg);
    }

    (None, None)
}

/// 同应用内容级智能分类（用户规则 > 浏览器内容级分期 > 应用默认分期；同步匹配跨应用项目树）。
pub fn classify(
    exe_key: &str,
    app_id: Option<i64>,
    app_default_stage: &str,
    raw_title: &str,
    parsed: &ParsedTitle,
    rules: &[SrRule],
    projects: &[SrProject],
) -> ClassificationOutcome {
    let lower_exe = exe_key.trim().to_ascii_lowercase();
    let lower_title = raw_title.to_ascii_lowercase();
    let lower_domain = parsed.domain.as_deref().unwrap_or("").to_ascii_lowercase();
    let lower_path = parsed.file_path.as_deref().unwrap_or("").to_ascii_lowercase();
    let is_browser = is_browser_exe(&lower_exe);

    let mut stage: Option<String> = None;
    let mut project_id: Option<String> = None;
    let mut matched_rule_id: Option<i64> = None;
    let mut matched_rule_ids: Vec<i64> = Vec::new();

    // 1. 优先命中用户确定性规则（按 priority ASC 已排序），按 D4 / P2-06 阶段与项目分别匹配互不截断
    for rule in rules {
        if !rule.enabled {
            continue;
        }
        if let Some(req_app) = rule.app_id {
            if app_id != Some(req_app) {
                continue;
            }
        }
        let pat = rule.pattern.trim().to_ascii_lowercase();
        if pat.is_empty() {
            continue;
        }
        let hit = match rule.match_kind.as_str() {
            "app" => lower_exe == pat || lower_exe.contains(&pat),
            "domain" => !lower_domain.is_empty() && domain_matches(&lower_domain, &pat),
            "path" => !lower_path.is_empty() && lower_path.contains(&pat),
            "title" => lower_title.contains(&pat),
            _ => {
                contains_keyword_boundary(&lower_title, &pat)
                    || (!lower_domain.is_empty() && domain_matches(&lower_domain, &pat))
                    || lower_exe == pat
                    || contains_keyword_boundary(&lower_exe, &pat)
            }
        };
        if hit {
            let mut applied = false;
            if stage.is_none() {
                if let Some(st) = &rule.target_stage {
                    stage = Some(normalize_stage(st).to_string());
                    applied = true;
                }
            }
            if project_id.is_none() {
                if let Some(pid) = &rule.target_project_id {
                    project_id = Some(pid.clone());
                    applied = true;
                }
            }
            if applied {
                if matched_rule_id.is_none() {
                    matched_rule_id = Some(rule.id);
                }
                if !matched_rule_ids.contains(&rule.id) {
                    matched_rule_ids.push(rule.id);
                }
            }
            if stage.is_some() && project_id.is_some() {
                break;
            }
        }
    }

    // 2. Drifty 内容级浏览器智能识别（解决「同一浏览器既看文档又刷视频」痛点）
    let mut is_video_learn = false;
    if stage.is_none() && is_browser {
        if let Some((inferred, video_learn)) = classify_browser_content(&lower_domain, &lower_title) {
            stage = Some(inferred.to_string());
            is_video_learn = video_learn;
        }
    }

    // 3. 回退到应用默认分期
    let final_stage = stage.unwrap_or_else(|| normalize_stage(app_default_stage).to_string());

    // 4. 跨应用项目自动归组（Git 仓库 / 目录关键词匹配，VS Code + Terminal + Figma + Browser 聚合）
    if project_id.is_none() {
        project_id = match_project(projects, parsed, &lower_title, &lower_domain);
    }

    ClassificationOutcome {
        stage: final_stage,
        project_id,
        rule_id: matched_rule_id,
        matched_rule_ids,
        is_video_learn,
        is_browser,
    }
}

/// Drifty 风格的 URL / 视频标题 / 社媒内容级细分。
fn classify_browser_content(domain: &str, lower_title: &str) -> Option<(&'static str, bool)> {
    const VIDEO_SITES: &[&str] = &["bilibili.com", "youtube.com", "twitch.tv", "douyin.com", "netflix.com"];
    const LEARN_KEYWORDS: &[&str] = &[
        "rust", "swift", "typescript", "react", "tauri", "css", "webgl", "shader", "sql",
        "sqlite", "linux", "docker", "kubernetes", "algorithm", "tutorial", "course", "lecture",
        "wwdc", "hig", "design system", "figma", "architecture", "源码", "教程", "实战", "原理",
        "架构", "设计解析", "人机交互", "算法", "前端", "后端", "编译", "开发", "教学", "精讲",
    ];
    const DEV_DOMAINS: &[&str] = &[
        "github.com", "gitlab.com", "docs.rs", "developer.mozilla.org", "developer.apple.com",
        "stackoverflow.com", "localhost", "crates.io", "npmjs.com", "tauri.app",
    ];
    const CREATE_DOMAINS: &[&str] = &[
        "figma.com", "notion.so", "linear.app", "chatgpt.com", "claude.ai", "gemini.google.com",
    ];
    const SOCIAL_DISTRACT_DOMAINS: &[&str] = &[
        "weibo.com", "douyin.com", "x.com", "reddit.com", "xiaohongshu.com", "douban.com",
    ];

    if VIDEO_SITES.iter().any(|v| domain_matches(domain, v)) {
        if LEARN_KEYWORDS
            .iter()
            .any(|kw| contains_keyword_boundary(lower_title, kw))
        {
            return Some(("create", true));
        }
        return Some(("distract", false));
    }
    if DEV_DOMAINS.iter().any(|d| domain_matches(domain, d)) {
        return Some(("flow", false));
    }
    if CREATE_DOMAINS.iter().any(|d| domain_matches(domain, d)) {
        return Some(("create", false));
    }
    if SOCIAL_DISTRACT_DOMAINS
        .iter()
        .any(|d| domain_matches(domain, d))
    {
        if LEARN_KEYWORDS
            .iter()
            .any(|kw| contains_keyword_boundary(lower_title, kw))
        {
            return Some(("browse", false));
        }
        return Some(("distract", false));
    }
    None
}

fn match_project(
    projects: &[SrProject],
    parsed: &ParsedTitle,
    lower_title: &str,
    lower_domain: &str,
) -> Option<String> {
    let repo = parsed.git_repo.as_deref().unwrap_or("").to_ascii_lowercase();
    let path = parsed.file_path.as_deref().unwrap_or("").to_ascii_lowercase();

    for proj in projects {
        if proj.archived {
            continue;
        }
        for pat in &proj.repo_patterns {
            let p = pat.trim().to_ascii_lowercase();
            if p.is_empty() {
                continue;
            }
            if contains_keyword_boundary(&repo, &p)
                || contains_keyword_boundary(&path, &p)
                || contains_keyword_boundary(lower_title, &p)
                || domain_matches(lower_domain, &p)
            {
                return Some(proj.id.clone());
            }
        }
        let pname = proj.name.trim().to_ascii_lowercase();
        if pname.len() >= 3 && (repo == pname || contains_keyword_boundary(lower_title, &pname)) {
            return Some(proj.id.clone());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bilibili_tutorial_is_exempt_from_distraction() {
        let title = "Rust Tauri v2 源码架构实战教程 _bilibili - Google Chrome";
        let parsed = parse_window_title("chrome.exe", title);
        assert_eq!(parsed.domain.as_deref(), Some("bilibili.com"));
        let res = classify("chrome.exe", Some(1), "browse", title, &parsed, &[], &[]);
        assert_eq!(res.stage, "create");
        assert!(res.is_video_learn);
    }

    #[test]
    fn bilibili_entertainment_is_classified_as_distract() {
        let title = "周末美食探店 Vlog 搞笑合集_哔哩哔哩_bilibili - Google Chrome";
        let parsed = parse_window_title("chrome.exe", title);
        assert_eq!(parsed.domain.as_deref(), Some("bilibili.com"));
        let res = classify("chrome.exe", Some(1), "browse", title, &parsed, &[], &[]);
        assert_eq!(res.stage, "distract");
        assert!(!res.is_video_learn);
    }

    #[test]
    fn user_rule_overrides_builtin_distraction() {
        let title = "X / Design Inspiration - Google Chrome";
        let parsed = parse_window_title("chrome.exe", title);
        let rule = SrRule {
            id: 7,
            match_kind: "title".into(),
            pattern: "design inspiration".into(),
            app_id: None,
            target_stage: Some("create".into()),
            target_project_id: None,
            priority: 10,
            hits_total: 0,
            hits_week: 0,
            enabled: true,
            origin: "island_not_drift".into(),
            created_at: 0,
        };
        let res = classify("chrome.exe", Some(1), "browse", title, &parsed, &[rule], &[]);
        assert_eq!(res.stage, "create");
        assert_eq!(res.rule_id, Some(7));
    }

    #[test]
    fn ide_title_extracts_file_and_repo() {
        let title = "IslandView.tsx - DATO-OCR - Visual Studio Code";
        let parsed = parse_window_title("code.exe", title);
        assert_eq!(parsed.file_path.as_deref(), Some("IslandView.tsx"));
        assert_eq!(parsed.git_repo.as_deref(), Some("DATO-OCR"));
    }

    #[test]
    fn stage4_rules_domain_word_boundary_profile_and_independent_stage_project() {
        // 1. 域名边界：x.com 不命中 box.com / netflix.com（P2-06）
        assert!(domain_matches("x.com", "x.com"));
        assert!(domain_matches("api.x.com", "x.com"));
        assert!(!domain_matches("box.com", "x.com"));
        assert!(!domain_matches("netflix.com", "x.com"));

        // 2. 英文词边界：hig 不命中 highlight，css 不命中 success，rust 不命中 trust，但中文包裹可命中（P2-06）
        assert!(!contains_keyword_boundary("youtube highlight reel", "hig"));
        assert!(!contains_keyword_boundary("startup success story", "css"));
        assert!(!contains_keyword_boundary("building trust in teams", "rust"));
        assert!(contains_keyword_boundary("学习rust教程", "rust"));
        assert!(contains_keyword_boundary("apple hig design", "hig"));

        // 3. 浏览器 Profile 后缀剥离（P2-06）
        let p1 = parse_window_title("msedge.exe", "GitHub Dashboard - Personal - Microsoft Edge");
        assert_eq!(p1.subwindow_name, "GitHub Dashboard");
        let p2 = parse_window_title("chrome.exe", "API Docs - Google Chrome - Work");
        assert_eq!(p2.subwindow_name, "API Docs");

        // 4. D4：阶段规则与项目规则独立匹配，首条仅设项目的规则绝不截断后续阶段规则
        let rules = vec![
            SrRule {
                id: 11,
                match_kind: "title".into(),
                pattern: "sprint board".into(),
                app_id: None,
                target_stage: None,
                target_project_id: Some("proj-apollo".into()),
                priority: 10,
                hits_total: 0,
                hits_week: 0,
                enabled: true,
                origin: "user".into(),
                created_at: 0,
            },
            SrRule {
                id: 12,
                match_kind: "domain".into(),
                pattern: "linear.app".into(),
                app_id: None,
                target_stage: Some("flow".into()),
                target_project_id: None,
                priority: 20,
                hits_total: 0,
                hits_week: 0,
                enabled: true,
                origin: "user".into(),
                created_at: 0,
            },
        ];
        let title = "Sprint Board - Linear (linear.app) - Google Chrome";
        let parsed = parse_window_title("chrome.exe", title);
        assert_eq!(parsed.domain.as_deref(), Some("linear.app"));
        let out = classify("chrome.exe", Some(1), "browse", title, &parsed, &rules, &[]);
        assert_eq!(out.project_id.as_deref(), Some("proj-apollo"));
        assert_eq!(out.stage, "flow");
        assert_eq!(out.matched_rule_ids, vec![11, 12]);
    }
}
