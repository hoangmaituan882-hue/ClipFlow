//! 时脉（Pulse Timeline）应用分类规则引擎：`categories.json` 的读写、校验与原子保存。
//!
//! 特性：
//! - 规则保存在 `<data_dir>/categories.json`，纯文本 JSON，支持软件内可视化编辑、JSON 源码编辑及外部编辑器直接修改；
//! - 支持多级父子分类（`parent_id`）与规则匹配（`exe` / `title_contains` / `domain`）；
//! - 每次保存或修改后前端历史视图即刻动态重新归类，无需重写历史记录表。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;

use crate::error::{AppError, AppResult};
use crate::state::state;
use crate::storage::screen_record as repo;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct PulseCategoryDef {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct PulseCategoryRule {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exe: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub domain: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title_contains: Option<String>,
    pub category_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct PulseCategoriesFile {
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default)]
    pub categories: Vec<PulseCategoryDef>,
    #[serde(default)]
    pub rules: Vec<PulseCategoryRule>,
}

fn default_version() -> u32 {
    1
}

/// 返回给前端的完整文档快照（含本地文件路径与格式化源码）。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PulseCategoriesDocument {
    pub path: String,
    pub raw_json: String,
    pub data: PulseCategoriesFile,
}

pub fn categories_file_path(data_dir: &Path) -> PathBuf {
    data_dir.join("categories.json")
}

pub fn default_categories_file() -> PulseCategoriesFile {
    let cat = |id: &str, name: &str, parent: Option<&str>, color: Option<&str>| PulseCategoryDef {
        id: id.into(),
        name: name.into(),
        parent_id: parent.map(Into::into),
        color: color.map(Into::into),
    };
    let rule_exe = |exe: &str, cat_id: &str| PulseCategoryRule {
        exe: Some(exe.into()),
        domain: None,
        title_contains: None,
        category_id: cat_id.into(),
    };
    let rule_domain = |domain: &str, cat_id: &str| PulseCategoryRule {
        exe: None,
        domain: Some(domain.into()),
        title_contains: None,
        category_id: cat_id.into(),
    };

    PulseCategoriesFile {
        version: 1,
        categories: vec![
            cat("work", "工作", None, Some("#5b8def")),
            cat("development", "开发编程", Some("work"), Some("#4c7df0")),
            cat("design", "设计与创作", Some("work"), Some("#a678d6")),
            cat("office", "办公与笔记", Some("work"), Some("#58a4b0")),
            cat("communication", "沟通协作", Some("work"), Some("#7c83e8")),
            cat("ai", "AI 助手", Some("work"), Some("#9478e6")),
            cat("video_creation", "剪辑与录屏", Some("work"), Some("#c4759b")),
            cat("browsing", "网页浏览", None, Some("#46a6b8")),
            cat("entertainment", "娱乐休闲", None, Some("#dc8f52")),
            cat("music", "音乐音频", Some("entertainment"), Some("#cf729b")),
            cat("video", "影音视频", Some("entertainment"), Some("#d88c58")),
            cat("games", "游戏", Some("entertainment"), Some("#cf6868")),
            cat("utilities", "效率与系统", None, Some("#848b99")),
            cat("files", "文件与传输", Some("utilities"), Some("#7895a8")),
            cat("system", "系统工具", Some("utilities"), Some("#8d929e")),
        ],
        rules: vec![
            // 开发编程
            rule_exe("Code.exe", "development"),
            rule_exe("Cursor.exe", "development"),
            rule_exe("Windsurf.exe", "development"),
            rule_exe("Antigravity.exe", "development"),
            rule_exe("devenv.exe", "development"),
            rule_exe("rider64.exe", "development"),
            rule_exe("rustrover64.exe", "development"),
            rule_exe("idea64.exe", "development"),
            rule_exe("pycharm64.exe", "development"),
            rule_exe("webstorm64.exe", "development"),
            rule_exe("goland64.exe", "development"),
            rule_exe("clion64.exe", "development"),
            rule_exe("zed.exe", "development"),
            rule_exe("WindowsTerminal.exe", "development"),
            rule_exe("powershell.exe", "development"),
            rule_exe("pwsh.exe", "development"),
            rule_exe("cmd.exe", "development"),
            rule_exe("wezterm-gui.exe", "development"),
            rule_exe("GitHubDesktop.exe", "development"),
            rule_exe("Fork.exe", "development"),
            rule_exe("Postman.exe", "development"),
            rule_exe("Docker Desktop.exe", "development"),
            rule_exe("notepad++.exe", "development"),
            // 设计与创作
            rule_exe("Figma.exe", "design"),
            rule_exe("Photoshop.exe", "design"),
            rule_exe("Illustrator.exe", "design"),
            rule_exe("blender.exe", "design"),
            rule_exe("AffinityDesigner.exe", "design"),
            rule_exe("AffinityPhoto.exe", "design"),
            rule_exe("krita.exe", "design"),
            // 办公与笔记
            rule_exe("WINWORD.EXE", "office"),
            rule_exe("EXCEL.EXE", "office"),
            rule_exe("POWERPNT.EXE", "office"),
            rule_exe("wps.exe", "office"),
            rule_exe("Obsidian.exe", "office"),
            rule_exe("Notion.exe", "office"),
            rule_exe("Typora.exe", "office"),
            rule_exe("Logseq.exe", "office"),
            rule_exe("Acrobat.exe", "office"),
            // 沟通协作
            rule_exe("Feishu.exe", "communication"),
            rule_exe("Lark.exe", "communication"),
            rule_exe("DingTalk.exe", "communication"),
            rule_exe("WeChat.exe", "communication"),
            rule_exe("Weixin.exe", "communication"),
            rule_exe("QQ.exe", "communication"),
            rule_exe("TIM.exe", "communication"),
            rule_exe("Slack.exe", "communication"),
            rule_exe("Discord.exe", "communication"),
            rule_exe("Teams.exe", "communication"),
            rule_exe("ms-teams.exe", "communication"),
            rule_exe("Zoom.exe", "communication"),
            rule_exe("Telegram.exe", "communication"),
            // AI 助手
            rule_exe("ChatGPT.exe", "ai"),
            rule_exe("Claude.exe", "ai"),
            rule_exe("LM Studio.exe", "ai"),
            rule_domain("chatgpt.com", "ai"),
            rule_domain("claude.ai", "ai"),
            rule_domain("gemini.google.com", "ai"),
            rule_domain("github.com", "development"),
            // 剪辑与录屏
            rule_exe("JianyingPro.exe", "video_creation"),
            rule_exe("CapCut.exe", "video_creation"),
            rule_exe("Adobe Premiere Pro.exe", "video_creation"),
            rule_exe("AfterFX.exe", "video_creation"),
            rule_exe("Resolve.exe", "video_creation"),
            rule_exe("obs64.exe", "video_creation"),
            // 网页浏览
            rule_exe("chrome.exe", "browsing"),
            rule_exe("msedge.exe", "browsing"),
            rule_exe("firefox.exe", "browsing"),
            rule_exe("brave.exe", "browsing"),
            rule_exe("Arc.exe", "browsing"),
            rule_exe("zen.exe", "browsing"),
            rule_exe("tabbit.exe", "browsing"),
            // 音乐音频
            rule_exe("Spotify.exe", "music"),
            rule_exe("cloudmusic.exe", "music"),
            rule_exe("QQMusic.exe", "music"),
            rule_exe("foobar2000.exe", "music"),
            rule_exe("MusicBee.exe", "music"),
            // 影音视频
            rule_exe("vlc.exe", "video"),
            rule_exe("PotPlayerMini64.exe", "video"),
            rule_exe("PotPlayerMini.exe", "video"),
            rule_domain("bilibili.com", "video"),
            rule_domain("youtube.com", "video"),
            // 游戏
            rule_exe("steam.exe", "games"),
            rule_exe("steamwebhelper.exe", "games"),
            rule_exe("EpicGamesLauncher.exe", "games"),
            rule_exe("Battle.net.exe", "games"),
            // 文件与传输 / 系统工具
            rule_exe("explorer.exe", "files"),
            rule_exe("Everything.exe", "files"),
            rule_exe("Files.exe", "files"),
            rule_exe("7zFM.exe", "files"),
            rule_exe("qBittorrent.exe", "files"),
            rule_exe("BaiduNetdisk.exe", "files"),
            rule_exe("Taskmgr.exe", "system"),
            rule_exe("chenocr.exe", "system"),
        ],
    }
}

pub fn validate_categories(file: &PulseCategoriesFile) -> AppResult<()> {
    let mut ids = HashSet::new();
    let mut parent_map: HashMap<&str, &str> = HashMap::new();
    for cat in &file.categories {
        let id = cat.id.trim();
        if id.is_empty() {
            return Err(AppError::msg("分类 id 不能为空"));
        }
        if cat.name.trim().is_empty() {
            return Err(AppError::msg(format!("分类 `{id}` 的名称不能为空")));
        }
        if !ids.insert(id) {
            return Err(AppError::msg(format!("存在重复的分类 id：`{id}`")));
        }
        if let Some(pid) = cat.parent_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            parent_map.insert(id, pid);
        }
    }
    for (id, pid) in &parent_map {
        if !ids.contains(pid) {
            return Err(AppError::msg(format!(
                "分类 `{id}` 引用了不存在的父分类 `{pid}`"
            )));
        }
        let mut cursor = *pid;
        let mut seen = HashSet::from([*id]);
        while let Some(&next) = parent_map.get(cursor) {
            if !seen.insert(next) {
                return Err(AppError::msg(format!("分类 `{id}` 存在循环父子引用")));
            }
            cursor = next;
        }
    }
    for (idx, rule) in file.rules.iter().enumerate() {
        let cid = rule.category_id.trim();
        if !ids.contains(cid) {
            return Err(AppError::msg(format!(
                "第 {} 条规则引用了不存在的分类 `{cid}`",
                idx + 1
            )));
        }
        let has_cond = rule
            .exe
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty())
            || rule
                .domain
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty())
            || rule
                .title_contains
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty());
        if !has_cond {
            return Err(AppError::msg(format!(
                "第 {} 条规则至少需要设置 exe、domain 或 title_contains 之一",
                idx + 1
            )));
        }
    }
    Ok(())
}

#[allow(dead_code)]
pub fn load_or_init_from_dir(data_dir: &Path) -> AppResult<PulseCategoriesDocument> {
    let path = categories_file_path(data_dir);
    if !path.exists() {
        let def = default_categories_file();
        let raw = serde_json::to_string_pretty(&def)
            .map_err(|e| AppError::msg(format!("序列化默认 categories.json 失败：{e}")))?;
        write_atomic(&path, raw.as_bytes())?;
        return Ok(PulseCategoriesDocument {
            path: path.to_string_lossy().into_owned(),
            raw_json: raw,
            data: def,
        });
    }
    let raw_json = std::fs::read_to_string(&path)
        .map_err(|e| AppError::msg(format!("读取 categories.json 失败：{e}")))?;
    let parsed: PulseCategoriesFile = serde_json::from_str(&raw_json)
        .map_err(|e| AppError::msg(format!("解析 categories.json 失败：{e}")))?;
    validate_categories(&parsed)?;
    Ok(PulseCategoriesDocument {
        path: path.to_string_lossy().into_owned(),
        raw_json,
        data: parsed,
    })
}

pub fn save_raw_to_dir(data_dir: &Path, raw_json: &str) -> AppResult<PulseCategoriesDocument> {
    let parsed: PulseCategoriesFile = serde_json::from_str(raw_json)
        .map_err(|e| AppError::msg(format!("JSON 语法错误：{e}")))?;
    validate_categories(&parsed)?;
    let formatted = serde_json::to_string_pretty(&parsed)
        .map_err(|e| AppError::msg(format!("格式化 categories.json 失败：{e}")))?;
    let path = categories_file_path(data_dir);
    write_atomic(&path, formatted.as_bytes())?;
    Ok(PulseCategoriesDocument {
        path: path.to_string_lossy().into_owned(),
        raw_json: formatted,
        data: parsed,
    })
}

fn write_atomic(path: &Path, bytes: &[u8]) -> AppResult<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, bytes)?;
    if let Err(err) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(path);
        std::fs::rename(&tmp, path).map_err(|_| err)?;
    }
    Ok(())
}

/// 统一分类单一真源投影（冲突 5 收口）：
/// 直接从屏幕时间主库 `sr_rules`（按优先级）+ `sr_apps.default_stage` 投影出系统多轨分类表，
/// 与总览 / 日历 / 明细 / 应用共享完全一致的 4 档分期（深度 / 工作 / 浏览 / 娱乐），消除两套分类规则并存。
pub fn build_unified_categories_from_db(conn: &Connection) -> AppResult<PulseCategoriesFile> {
    let categories = vec![
        PulseCategoryDef {
            id: "flow".into(),
            name: "深度".into(),
            parent_id: None,
            color: Some("#2563eb".into()),
        },
        PulseCategoryDef {
            id: "create".into(),
            name: "工作".into(),
            parent_id: None,
            color: Some("#30d158".into()),
        },
        PulseCategoryDef {
            id: "browse".into(),
            name: "浏览".into(),
            parent_id: None,
            color: Some("#0a84ff".into()),
        },
        PulseCategoryDef {
            id: "distract".into(),
            name: "娱乐".into(),
            parent_id: None,
            color: Some("#ff9f0a".into()),
        },
    ];

    let apps: Vec<(i64, String, String)> = {
        let mut stmt = conn.prepare("SELECT id, exe_key, default_stage FROM sr_apps")?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    let rules_db = repo::list_rules(conn)?;
    let app_exe_by_id: HashMap<i64, String> = apps
        .iter()
        .map(|(id, exe, _)| (*id, exe.clone()))
        .collect();

    let mut rules: Vec<PulseCategoryRule> = Vec::new();
    for r in &rules_db {
        if !r.enabled {
            continue;
        }
        let Some(stage) = r.target_stage.as_deref() else {
            continue;
        };
        if !matches!(stage, "flow" | "create" | "browse" | "distract") {
            continue;
        }
        let pat = r.pattern.trim();
        if pat.is_empty() {
            continue;
        }
        let scoped_exe = r.app_id.and_then(|aid| app_exe_by_id.get(&aid).cloned());
        match r.match_kind.as_str() {
            "domain" => rules.push(PulseCategoryRule {
                exe: scoped_exe,
                domain: Some(pat.to_string()),
                title_contains: None,
                category_id: stage.to_string(),
            }),
            "title" | "keyword" | "path" => rules.push(PulseCategoryRule {
                exe: scoped_exe,
                domain: None,
                title_contains: Some(pat.to_string()),
                category_id: stage.to_string(),
            }),
            "app" => rules.push(PulseCategoryRule {
                exe: Some(pat.to_string()),
                domain: None,
                title_contains: None,
                category_id: stage.to_string(),
            }),
            _ => {}
        }
    }

    for (_, exe_key, default_stage) in &apps {
        let stage = match default_stage.as_str() {
            "flow" | "create" | "browse" | "distract" => default_stage.as_str(),
            _ => "browse",
        };
        rules.push(PulseCategoryRule {
            exe: Some(exe_key.clone()),
            domain: None,
            title_contains: None,
            category_id: stage.to_string(),
        });
    }

    Ok(PulseCategoriesFile {
        version: 1,
        categories,
        rules,
    })
}

pub fn get_categories(app: &AppHandle) -> AppResult<PulseCategoriesDocument> {
    let st = state(app);
    let data = st.db.with(|c| build_unified_categories_from_db(c))?;
    let raw_json = serde_json::to_string_pretty(&data)
        .map_err(|e| AppError::msg(format!("序列化统一分类规则失败：{e}")))?;
    Ok(PulseCategoriesDocument {
        path: categories_file_path(st.paths.root())
            .to_string_lossy()
            .into_owned(),
        raw_json,
        data,
    })
}

pub fn save_categories(app: &AppHandle, raw_json: &str) -> AppResult<PulseCategoriesDocument> {
    let st = state(app);
    save_raw_to_dir(st.paths.root(), raw_json)
}

pub fn reset_categories(app: &AppHandle) -> AppResult<PulseCategoriesDocument> {
    let def = default_categories_file();
    let raw = serde_json::to_string_pretty(&def)
        .map_err(|e| AppError::msg(format!("序列化默认分类失败：{e}")))?;
    save_categories(app, &raw)
}

pub fn open_categories_file(app: &AppHandle) -> AppResult<()> {
    let doc = get_categories(app)?;
    app.opener()
        .reveal_item_in_dir(Path::new(&doc.path))
        .map_err(|e| AppError::msg(format!("打开 categories.json 所在目录失败：{e}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_categories_pass_validation() {
        let def = default_categories_file();
        assert!(validate_categories(&def).is_ok());
        assert!(!def.categories.is_empty());
        assert!(!def.rules.is_empty());
    }

    #[test]
    fn rejects_cyclic_parent_categories() {
        let bad = PulseCategoriesFile {
            version: 1,
            categories: vec![
                PulseCategoryDef {
                    id: "a".into(),
                    name: "A".into(),
                    parent_id: Some("b".into()),
                    color: None,
                },
                PulseCategoryDef {
                    id: "b".into(),
                    name: "B".into(),
                    parent_id: Some("a".into()),
                    color: None,
                },
            ],
            rules: vec![],
        };
        assert!(validate_categories(&bad).is_err());
    }

    #[test]
    fn rejects_rule_referencing_unknown_category() {
        let bad = PulseCategoriesFile {
            version: 1,
            categories: vec![PulseCategoryDef {
                id: "work".into(),
                name: "Work".into(),
                parent_id: None,
                color: None,
            }],
            rules: vec![PulseCategoryRule {
                exe: Some("code.exe".into()),
                domain: None,
                title_contains: None,
                category_id: "missing".into(),
            }],
        };
        assert!(validate_categories(&bad).is_err());
    }

    #[test]
    fn unified_categories_project_from_main_screen_time_rules_and_apps() {
        let db = crate::storage::Db::open_in_memory().unwrap();
        let file = db
            .with(|c| {
                let app = repo::upsert_app(
                    c,
                    &repo::UpsertAppParams {
                        exe_key: "code.exe",
                        display_name: "VS Code",
                        exe_path: None,
                        icon_rel_path: None,
                        dominant_color: None,
                        default_stage: "flow",
                    },
                )?;
                repo::create_rule(
                    c,
                    &repo::UpsertRuleInput {
                        match_kind: "domain".into(),
                        pattern: "bilibili.com".into(),
                        app_id: None,
                        target_stage: Some("distract".into()),
                        target_project_id: None,
                        priority: Some(80),
                        origin: Some("manual".into()),
                    },
                )?;
                let _ = app;
                build_unified_categories_from_db(c)
            })
            .unwrap();
        assert!(validate_categories(&file).is_ok());
        assert_eq!(file.categories.len(), 4);
        assert!(file
            .rules
            .iter()
            .any(|r| r.domain.as_deref() == Some("bilibili.com") && r.category_id == "distract"));
        assert!(file
            .rules
            .iter()
            .any(|r| r.exe.as_deref() == Some("code.exe") && r.category_id == "flow"));
    }
}
