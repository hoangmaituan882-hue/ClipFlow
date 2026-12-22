//! MCP 工具、资源与提示词：外部 AI 客户端（Claude Code / Cursor / Codex / Claude Desktop 等）可与 ClipFlow 协作的全部能力。
//!
//! 四大能力域（共 23 项工具 + 4 项静态资源 / 3 项资源模板 + 3 项预设提示词）：
//! - **剪贴板与分组（7）**：检索（支持关键词/类型/来源应用/时间区间/收藏/置顶）、读取全文或缩略图、写入剪贴板、管理分组（验证码 `otp` 永不暴露）
//! - **截图库与 OCR 识字（4）**：检索/读取 OCR 完整文本与原图、检索/查看截图库原图
//! - **边缘便签与笔记本（5）**：检索、读取全文、列举笔记本、新建便签、更新/追加便签内容与归档状态（完整同步至边缘牌组、文件夹镜像与云同步）
//! - **屏幕时间、视觉记忆与 Life 手记（7）**：需用户显式开启「允许 MCP 读取屏幕时间」；严格过滤已排除/仅计时应用（`privacy_mode = 'capture'`）及未完成本地脱敏的截帧

use std::path::Path;

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use rusqlite::params;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

use super::McpToolInfo;
use crate::error::{AppError, AppResult};
use crate::platform::ClipboardPayload;
use crate::state::state;
use crate::storage::clipboard::{self as repo, ClipItem, ClipQuery};
use crate::storage::notes::{self as note_repo, NewNoteInput, NoteItem, NoteQuery, UpdateNoteInput};
use crate::storage::ocr;
use crate::storage::screenshots::{self as shot_repo, ShotQuery};
use crate::{events, imaging};

pub const INSTRUCTIONS: &str = "ClipFlow (DATO OCR) is the user's local desktop memory hub on this PC. It manages: \
(1) Clipboard history & pinboards (text, links, images, files; verification codes / OTP are never exposed); \
(2) Screenshot library & OCR recognition history (full text and downscaled images); \
(3) Edge sticky notes & notebooks (Markdown notes, checklists, pinned desk notes); \
(4) Screen Time, visual recall frames, activity timelines, period reports, and plain-text Life Markdown journals \
(available when the user enables Screen Time MCP access; privacy-excluded apps and unredacted frames are strictly blocked). \
Prefer read-only search/list tools before fetching full items or images, and use update_note with append_body when adding content to an existing note.";

pub(super) const RESOURCE_COUNT: usize = 4;
pub(super) const PROMPT_COUNT: usize = 3;

/// 交给模型的图片最长边（再大只会浪费上下文 token）
const MAX_IMAGE_SIDE: u32 = 1568;
/// 单条文本返回上限
const MAX_TEXT_CHARS: usize = 100_000;

struct ToolMeta {
    name: &'static str,
    title: &'static str,
    category: &'static str,
    read_only: bool,
    requires_screen_memory: bool,
}

const TOOL_CATALOG: &[ToolMeta] = &[
    // ── 剪贴板与分组 ──
    ToolMeta { name: "search_clipboard", title: "Search clipboard history", category: "clipboard", read_only: true, requires_screen_memory: false },
    ToolMeta { name: "get_clipboard_item", title: "Read a clip in full", category: "clipboard", read_only: true, requires_screen_memory: false },
    ToolMeta { name: "add_to_clipboard", title: "Save text to clipboard", category: "clipboard", read_only: false, requires_screen_memory: false },
    ToolMeta { name: "list_pinboards", title: "List pinboards", category: "clipboard", read_only: true, requires_screen_memory: false },
    ToolMeta { name: "create_pinboard", title: "Create a pinboard", category: "clipboard", read_only: false, requires_screen_memory: false },
    ToolMeta { name: "add_to_pinboard", title: "Add clips to a pinboard", category: "clipboard", read_only: false, requires_screen_memory: false },
    ToolMeta { name: "remove_from_pinboard", title: "Remove clips from pinboard", category: "clipboard", read_only: false, requires_screen_memory: false },
    // ── 截图库与 OCR 识字 ──
    ToolMeta { name: "search_ocr_history", title: "Search OCR history", category: "ocr", read_only: true, requires_screen_memory: false },
    ToolMeta { name: "get_ocr_record", title: "Read full OCR record", category: "ocr", read_only: true, requires_screen_memory: false },
    ToolMeta { name: "search_screenshots", title: "Search screenshot library", category: "ocr", read_only: true, requires_screen_memory: false },
    ToolMeta { name: "get_screenshot", title: "Inspect a saved screenshot", category: "ocr", read_only: true, requires_screen_memory: false },
    // ── 边缘便签与笔记本 ──
    ToolMeta { name: "list_notes", title: "Search or list edge notes", category: "notes", read_only: true, requires_screen_memory: false },
    ToolMeta { name: "get_note", title: "Read a note in full", category: "notes", read_only: true, requires_screen_memory: false },
    ToolMeta { name: "list_note_folders", title: "List note folders", category: "notes", read_only: true, requires_screen_memory: false },
    ToolMeta { name: "create_note", title: "Create an edge note", category: "notes", read_only: false, requires_screen_memory: false },
    ToolMeta { name: "update_note", title: "Update or append a note", category: "notes", read_only: false, requires_screen_memory: false },
    // ── 屏幕时间、视觉记忆与 Life 手记 ──
    ToolMeta { name: "search_screen_memory", title: "Search Screen Time frames", category: "screen_memory", read_only: true, requires_screen_memory: true },
    ToolMeta { name: "get_screen_frame", title: "Inspect a Screen Time frame", category: "screen_memory", read_only: true, requires_screen_memory: true },
    ToolMeta { name: "get_screen_timeline", title: "Get Screen Time day timeline", category: "screen_memory", read_only: true, requires_screen_memory: true },
    ToolMeta { name: "get_daily_standup", title: "Generate Markdown standup", category: "screen_memory", read_only: true, requires_screen_memory: true },
    ToolMeta { name: "get_screen_report", title: "Get week/month/year report", category: "screen_memory", read_only: true, requires_screen_memory: true },
    ToolMeta { name: "read_life_journal", title: "Read Life Markdown journal", category: "screen_memory", read_only: true, requires_screen_memory: true },
    ToolMeta { name: "append_life_journal", title: "Append to Life journal", category: "screen_memory", read_only: false, requires_screen_memory: true },
];

pub fn tool_catalog(allow_write: bool, allow_screen_memory: bool) -> Vec<McpToolInfo> {
    TOOL_CATALOG
        .iter()
        .map(|m| McpToolInfo {
            name: m.name.to_string(),
            title: m.title.to_string(),
            category: m.category.to_string(),
            read_only: m.read_only,
            requires_screen_memory: m.requires_screen_memory,
            enabled: (m.read_only || allow_write)
                && (!m.requires_screen_memory || allow_screen_memory),
        })
        .collect()
}

fn types_enum() -> Value {
    json!(["text", "link", "image", "files", "color"])
}

fn ro_annotations() -> Value {
    json!({
        "readOnlyHint": true,
        "destructiveHint": false,
        "idempotentHint": true,
        "openWorldHint": false
    })
}

fn write_annotations(idempotent: bool) -> Value {
    json!({
        "readOnlyHint": false,
        "destructiveHint": false,
        "idempotentHint": idempotent,
        "openWorldHint": false
    })
}

pub fn definitions() -> Value {
    json!([
        // ───────────────────── 剪贴板与分组 ─────────────────────
        {
            "name": "search_clipboard",
            "title": "Search clipboard history",
            "description": "Search the user's clipboard history (newest first). Omit query to list recent clips. Supports filtering by type, pinboard, source app, favorite/pinned state, and local time bounds. Verification codes (OTP) are never returned.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Keywords to search (Chinese and English both work). Omit to list recent clips." },
                    "type": { "type": "string", "enum": types_enum(), "description": "Filter by clip kind" },
                    "pinboard": { "type": "string", "description": "Only clips in the pinboard with this name" },
                    "source_app": { "type": "string", "description": "Only clips copied from this application name" },
                    "favorite_only": { "type": "boolean", "default": false, "description": "Only favorited clips" },
                    "pinned_only": { "type": "boolean", "default": false, "description": "Only pinned clips" },
                    "copied_after": { "type": "string", "description": "Local time lower bound (inclusive), e.g. 2026-12-20 or 2026-12-20T09:00" },
                    "copied_before": { "type": "string", "description": "Local time upper bound (exclusive), e.g. 2026-12-21 or 2026-12-20T18:00" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 50, "default": 20 }
                }
            },
            "annotations": ro_annotations()
        },
        {
            "name": "get_clipboard_item",
            "title": "Read a clip in full",
            "description": "Read one clip in full by id: complete text (up to 100k chars), the downscaled image itself, or file paths. Verification codes cannot be read.",
            "inputSchema": {
                "type": "object",
                "properties": { "id": { "type": "integer" } },
                "required": ["id"]
            },
            "annotations": ro_annotations()
        },
        {
            "name": "add_to_clipboard",
            "title": "Save text to clipboard",
            "description": "Save a piece of text into the clipboard history (e.g. a draft, snippet, or summary), optionally putting it onto the system clipboard for immediate pasting and/or filing it into a pinboard.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "text": { "type": "string" },
                    "copy": { "type": "boolean", "default": false, "description": "Also copy to the live system clipboard" },
                    "pinboard": { "type": "string", "description": "Also file into this pinboard (created if missing)" },
                    "title": { "type": "string", "description": "Optional card title shown in the clipboard panel" }
                },
                "required": ["text"]
            },
            "annotations": write_annotations(false)
        },
        {
            "name": "list_pinboards",
            "title": "List pinboards",
            "description": "List the user's clipboard pinboards (named groups of saved clips) with clip counts and colors.",
            "inputSchema": { "type": "object", "properties": {} },
            "annotations": ro_annotations()
        },
        {
            "name": "create_pinboard",
            "title": "Create a pinboard",
            "description": "Create a new clipboard pinboard.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "name": { "type": "string" },
                    "color": { "type": "string", "enum": ["red", "orange", "yellow", "green", "blue", "purple", "pink", "gray"] }
                },
                "required": ["name"]
            },
            "annotations": write_annotations(false)
        },
        {
            "name": "add_to_pinboard",
            "title": "Add clips to a pinboard",
            "description": "Move clipboard items (by id) into a pinboard. Creates the pinboard if missing. Clips in a pinboard are exempt from auto-cleanup.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "pinboard": { "type": "string" },
                    "ids": { "type": "array", "items": { "type": "integer" }, "minItems": 1 }
                },
                "required": ["pinboard", "ids"]
            },
            "annotations": write_annotations(true)
        },
        {
            "name": "remove_from_pinboard",
            "title": "Remove clips from pinboard",
            "description": "Remove clipboard items (by id) from their current pinboard. The items stay in clipboard history.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "ids": { "type": "array", "items": { "type": "integer" }, "minItems": 1 }
                },
                "required": ["ids"]
            },
            "annotations": write_annotations(true)
        },
        // ───────────────────── 截图库与 OCR 识字 ─────────────────────
        {
            "name": "search_ocr_history",
            "title": "Search OCR history",
            "description": "Search text recognized from screenshots via ClipFlow OCR (newest first). Omit query to list recent OCR results. Use get_ocr_record to read full text or inspect the original screenshot image.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Keywords to search inside recognized text" },
                    "offset": { "type": "integer", "minimum": 0, "default": 0 },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 30, "default": 10 }
                }
            },
            "annotations": ro_annotations()
        },
        {
            "name": "get_ocr_record",
            "title": "Read full OCR record",
            "description": "Read a single OCR record in full by id, including complete plain text, engine metadata, and optionally the downscaled source screenshot image.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "integer" },
                    "include_image": { "type": "boolean", "default": false, "description": "Also return the downscaled screenshot image if still on disk" }
                },
                "required": ["id"]
            },
            "annotations": ro_annotations()
        },
        {
            "name": "search_screenshots",
            "title": "Search screenshot library",
            "description": "Search ClipFlow's saved screenshot library (newest first) by OCR text, note, or source app. Omit query to list recent screenshots. Use get_screenshot to inspect an image directly.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Keywords matching screenshot OCR text, note, or source app" },
                    "favorite_only": { "type": "boolean", "default": false },
                    "kind": { "type": "string", "description": "Optional capture kind filter (e.g. region, window, fullscreen, longshot)" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 30, "default": 12 }
                }
            },
            "annotations": ro_annotations()
        },
        {
            "name": "get_screenshot",
            "title": "Inspect a saved screenshot",
            "description": "Read a saved screenshot by id from the screenshot library, returning metadata, full OCR text, note, and (by default) the downscaled JPEG image for visual inspection.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "integer" },
                    "include_image": { "type": "boolean", "default": true, "description": "Return the downscaled screenshot image (default true)" }
                },
                "required": ["id"]
            },
            "annotations": ro_annotations()
        },
        // ───────────────────── 边缘便签与笔记本 ─────────────────────
        {
            "name": "list_notes",
            "title": "Search or list edge notes",
            "description": "List or full-text search the user's ClipFlow Edge Notes (sticky notes & Markdown memos). Returns id, title, preview, folder, pinned state, color, status, revision, and updated_at.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "keyword": { "type": "string", "description": "Optional full-text keyword search over title and body" },
                    "status": { "type": "string", "enum": ["active", "archived", "all"], "default": "active" },
                    "folder": { "type": "string", "description": "Filter by notebook folder name or id (pass '__unfiled__' for unfiled notes)" },
                    "pinned_only": { "type": "boolean", "default": false },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 50, "default": 20 }
                }
            },
            "annotations": ro_annotations()
        },
        {
            "name": "get_note",
            "title": "Read a note in full",
            "description": "Read a ClipFlow Edge Note in full by id, including its complete Markdown body, checklist items, notebook folder, pinned state, and revision.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string", "description": "Note UUID returned by list_notes" }
                },
                "required": ["id"]
            },
            "annotations": ro_annotations()
        },
        {
            "name": "list_note_folders",
            "title": "List note folders",
            "description": "List all notebooks (folders) in ClipFlow Edge Notes with their id, name, color, and active note count.",
            "inputSchema": { "type": "object", "properties": {} },
            "annotations": ro_annotations()
        },
        {
            "name": "create_note",
            "title": "Create an edge note",
            "description": "Create a new Markdown sticky note in ClipFlow Edge Notes (immediately visible in the edge deck and synced). Supports Markdown headings, bullet lists, and '- [ ]' checklists.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": { "type": "string", "description": "Short note title" },
                    "body": { "type": "string", "description": "Markdown body (supports '- [ ] task' checklists)" },
                    "folder": { "type": "string", "description": "Optional notebook folder name or id (created if name does not exist)" },
                    "color": { "type": "string", "description": "Optional sticky paper color (green, yellow, blue, pink, purple, cream, or #RRGGBB)" },
                    "pinned": { "type": "boolean", "default": false, "description": "Pin the note to the top" }
                },
                "required": ["body"]
            },
            "annotations": write_annotations(false)
        },
        {
            "name": "update_note",
            "title": "Update or append a note",
            "description": "Update an existing ClipFlow Edge Note by id. Prefer append_body when adding notes/todos to avoid overwriting existing content. Also supports changing title, full body, pinned state, color, folder, or archiving/restoring.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string", "description": "Note UUID" },
                    "title": { "type": "string", "description": "New title" },
                    "body": { "type": "string", "description": "Replace the full Markdown body (mutually exclusive with append_body)" },
                    "append_body": { "type": "string", "description": "Append Markdown text to the end of the existing note safely" },
                    "pinned": { "type": "boolean" },
                    "color": { "type": "string" },
                    "status": { "type": "string", "enum": ["active", "archived"] },
                    "folder": { "type": "string", "description": "Move to notebook folder name or id; pass empty string '' to unfile" }
                },
                "required": ["id"]
            },
            "annotations": write_annotations(true)
        },
        // ───────────────────── 屏幕时间、视觉记忆与 Life 手记 ─────────────────────
        {
            "name": "search_screen_memory",
            "title": "Search Screen Time frames",
            "description": "Read-only search across Screen Time visual recall frames (window titles, domains, OCR text, notes). Supports multi-word relaxed matching and symbol fallback. Omit query to browse recent or starred frames. Privacy-excluded apps are never returned.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Optional Chinese/English keywords or code/error text. Omit to list recent/starred frames." },
                    "day_key": { "type": "string", "description": "Optional YYYY-MM-DD local calendar day filter" },
                    "app": { "type": "string", "description": "Optional application name filter (case-insensitive substring match)" },
                    "starred_only": { "type": "boolean", "default": false, "description": "Only starred/bookmarked frames" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 30, "default": 10 }
                }
            },
            "annotations": ro_annotations()
        },
        {
            "name": "get_screen_frame",
            "title": "Inspect a Screen Time frame",
            "description": "Read a single Screen Time capture frame by id: full OCR text, window title, domain, user note, and optionally the downscaled JPEG image. Strictly blocks privacy-excluded apps and frames that have not finished local redaction.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "integer", "description": "Frame id returned by search_screen_memory" },
                    "include_image": { "type": "boolean", "default": false, "description": "Also return the downscaled redacted JPEG frame image" }
                },
                "required": ["id"]
            },
            "annotations": ro_annotations()
        },
        {
            "name": "get_screen_timeline",
            "title": "Get Screen Time day timeline",
            "description": "Read-only summary of Screen Time flow/create/browse/distract/away totals, focus ratio, deep focus streak, top apps, projects, activity sessions, and summarized moments for a local day (privacy-excluded apps omitted).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "day_key": { "type": "string", "description": "Optional YYYY-MM-DD (defaults to today)" }
                }
            },
            "annotations": ro_annotations()
        },
        {
            "name": "get_daily_standup",
            "title": "Generate Markdown standup",
            "description": "Read-only structured Markdown daily standup report summarizing active duration, focus ratio, projects, top applications, key events, and drift observations.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "day_key": { "type": "string", "description": "Optional YYYY-MM-DD (defaults to today)" }
                }
            },
            "annotations": ro_annotations()
        },
        {
            "name": "get_screen_report",
            "title": "Get week/month/year report",
            "description": "Read-only aggregated Screen Time and keyboard/mouse activity report for a week, month, or year (totals, daily trend, top apps, busiest day, longest focus streak, input summary; privacy-excluded apps omitted).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "kind": { "type": "string", "enum": ["week", "month", "year"], "default": "week" },
                    "anchor_day_key": { "type": "string", "description": "Optional YYYY-MM-DD inside the target period (defaults to today)" }
                }
            },
            "annotations": ro_annotations()
        },
        {
            "name": "read_life_journal",
            "title": "Read Life Markdown journal",
            "description": "Read-only access to the user's local plain-text Life journal folder (daily/YYYY-MM-DD.md or Memory.md) maintained by ClipFlow Screen Time.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "rel_path": { "type": "string", "description": "Optional relative path like 'daily/2026-12-20.md' or 'Memory.md' (omit to list recent daily entries and files)" }
                }
            },
            "annotations": ro_annotations()
        },
        {
            "name": "append_life_journal",
            "title": "Append to Life journal",
            "description": "Append a Markdown note or milestone to 'Memory.md' or a daily journal ('daily/YYYY-MM-DD.md', defaulting to today). Requires both Screen Time MCP access and Allow Changes to be enabled.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "content": { "type": "string", "description": "Markdown text to append" },
                    "rel_path": { "type": "string", "description": "Target file ('Memory.md' or 'daily/YYYY-MM-DD.md'; defaults to today's daily journal)" },
                    "heading": { "type": "string", "description": "Optional short heading or tag prepended with local timestamp" }
                },
                "required": ["content"]
            },
            "annotations": write_annotations(false)
        }
    ])
}

// ───────────────────── MCP Resources ─────────────────────

pub fn list_resources(app: &AppHandle) -> Value {
    let allow_sr = state(app).settings.read().mcp.allow_screen_memory;
    let mut items = vec![
        json!({
            "uri": "clipflow://clipboard/recent",
            "name": "Recent Clipboard History",
            "description": "Latest 15 clipboard entries (non-OTP) with previews, pinboards, and source apps.",
            "mimeType": "application/json"
        }),
        json!({
            "uri": "clipflow://notes/active",
            "name": "Active Edge Notes",
            "description": "Overview of active ClipFlow Edge Notes and notebooks.",
            "mimeType": "application/json"
        }),
    ];
    if allow_sr {
        items.push(json!({
            "uri": "clipflow://screen-time/today",
            "name": "Today's Screen Time Summary",
            "description": "Today's Screen Time overview, focus ratio, top apps, and projects (capture-only).",
            "mimeType": "application/json"
        }));
        items.push(json!({
            "uri": "clipflow://life/memory",
            "name": "Life Memory.md",
            "description": "User's long-term plain-text Memory.md maintained in the Life journal folder.",
            "mimeType": "text/markdown"
        }));
    }
    Value::Array(items)
}

pub fn list_resource_templates() -> Value {
    json!([
        {
            "uriTemplate": "clipflow://clipboard/{id}",
            "name": "Clipboard Item",
            "description": "Read a specific non-OTP clipboard item by numeric id.",
            "mimeType": "application/json"
        },
        {
            "uriTemplate": "clipflow://notes/{id}",
            "name": "Edge Note Markdown",
            "description": "Read a specific ClipFlow Edge Note by UUID.",
            "mimeType": "text/markdown"
        },
        {
            "uriTemplate": "clipflow://life/{rel_path}",
            "name": "Life Journal File",
            "description": "Read a file inside the Life journal folder (e.g. daily/2026-12-20.md or Memory.md).",
            "mimeType": "text/markdown"
        }
    ])
}

pub fn read_resource(app: &AppHandle, uri: &str) -> AppResult<Value> {
    let st = state(app);
    match uri {
        "clipflow://clipboard/recent" => {
            let q = ClipQuery {
                kinds: ["text", "link", "image", "files", "color"]
                    .map(String::from)
                    .to_vec(),
                limit: 15,
                ..Default::default()
            };
            let page = st.db.with_read(|c| repo::query(c, &q))?;
            let names = group_names(app)?;
            let items: Vec<Value> = page
                .items
                .iter()
                .filter(|i| i.kind != "otp")
                .map(|i| summary(i, &names))
                .collect();
            Ok(json!([{
                "uri": uri,
                "mimeType": "application/json",
                "text": serde_json::to_string_pretty(&json!({ "count": items.len(), "items": items })).unwrap_or_default()
            }]))
        }
        "clipflow://notes/active" => {
            let notes = st.db.with_read(|c| {
                note_repo::list(
                    c,
                    &NoteQuery {
                        status: Some("active".into()),
                        ..Default::default()
                    },
                )
            })?;
            let folders = st.db.with_read(|c| note_repo::list_folders(c))?;
            let items: Vec<Value> = notes
                .iter()
                .take(30)
                .map(|n| note_summary(n, &folders))
                .collect();
            Ok(json!([{
                "uri": uri,
                "mimeType": "application/json",
                "text": serde_json::to_string_pretty(&json!({ "count": items.len(), "notes": items })).unwrap_or_default()
            }]))
        }
        "clipflow://screen-time/today" => {
            require_screen_memory(app)?;
            let payload = build_timeline_payload(app, None)?;
            Ok(json!([{
                "uri": uri,
                "mimeType": "application/json",
                "text": serde_json::to_string_pretty(&payload).unwrap_or_default()
            }]))
        }
        "clipflow://life/memory" => {
            require_screen_memory(app)?;
            let file = crate::screen_record::life::read_life_file(app, "Memory.md")?;
            Ok(json!([{
                "uri": uri,
                "mimeType": "text/markdown",
                "text": file.content
            }]))
        }
        _ => {
            if let Some(id_str) = uri.strip_prefix("clipflow://clipboard/") {
                let id: i64 = id_str
                    .parse()
                    .map_err(|_| AppError::msg(format!("invalid clipboard id: {id_str}")))?;
                let detail = st.db.with_read(|c| repo::get_detail(c, id))?;
                if detail.item.kind == "otp" {
                    return Err(AppError::msg("this clip is not available"));
                }
                let names = group_names(app)?;
                let mut meta = summary(&detail.item, &names);
                if detail.item.kind == "files" {
                    meta["files"] = json!(detail.item.files);
                } else if detail.item.kind != "image" {
                    let full = detail.content_text.unwrap_or_default();
                    meta["text"] = json!(full.chars().take(MAX_TEXT_CHARS).collect::<String>());
                }
                return Ok(json!([{
                    "uri": uri,
                    "mimeType": "application/json",
                    "text": serde_json::to_string_pretty(&meta).unwrap_or_default()
                }]));
            }
            if let Some(note_id) = uri.strip_prefix("clipflow://notes/") {
                let note = st.db.with_read(|c| note_repo::get(c, note_id))?;
                let md = if note.title.trim().is_empty() {
                    note.body
                } else {
                    format!("# {}\n\n{}", note.title.trim(), note.body)
                };
                return Ok(json!([{
                    "uri": uri,
                    "mimeType": "text/markdown",
                    "text": md
                }]));
            }
            if let Some(rel) = uri.strip_prefix("clipflow://life/") {
                require_screen_memory(app)?;
                let file = crate::screen_record::life::read_life_file(app, rel)?;
                return Ok(json!([{
                    "uri": uri,
                    "mimeType": "text/markdown",
                    "text": file.content
                }]));
            }
            Err(AppError::msg(format!("unknown resource uri: {uri}")))
        }
    }
}

// ───────────────────── MCP Prompts ─────────────────────

pub fn list_prompts() -> Value {
    json!([
        {
            "name": "daily_standup",
            "title": "Draft daily standup",
            "description": "Combine Screen Time standup metrics and active Edge Notes to draft a crisp standup update.",
            "arguments": [
                {
                    "name": "day_key",
                    "description": "Optional YYYY-MM-DD local date (defaults to today)",
                    "required": false
                }
            ]
        },
        {
            "name": "recover_work_context",
            "title": "Recover context on a topic",
            "description": "Search clipboard history, screenshots/OCR, Edge Notes, and Screen Time memory to recover everything seen or noted about a topic.",
            "arguments": [
                {
                    "name": "topic",
                    "description": "Keyword, project, bug, or URL to investigate",
                    "required": true
                }
            ]
        },
        {
            "name": "organize_clipboard",
            "title": "Organize recent clipboard into pinboards",
            "description": "Inspect recent ungrouped clipboard items and propose or apply pinboard organization.",
            "arguments": []
        }
    ])
}

pub fn get_prompt(app: &AppHandle, name: &str, args: &Value) -> AppResult<Value> {
    match name {
        "daily_standup" => {
            let day_key = str_arg(args, "day_key")
                .map(str::to_string)
                .unwrap_or_else(crate::storage::screen_record::today_day_key);
            let allow_sr = state(app).settings.read().mcp.allow_screen_memory;
            let standup_block = if allow_sr {
                state(app)
                    .db
                    .with_read(|c| {
                        crate::storage::screen_record::generate_markdown_standup_capture_only(
                            c, &day_key,
                        )
                    })
                    .unwrap_or_default()
            } else {
                "(Screen Time MCP access is disabled; use list_notes and search_clipboard instead.)"
                    .to_string()
            };
            Ok(json!({
                "description": format!("Draft a concise standup update for {day_key}"),
                "messages": [
                    {
                        "role": "user",
                        "content": {
                            "type": "text",
                            "text": format!(
                                "Using the local ClipFlow context below for {day_key}, draft a crisp standup update with sections: Highlights, Completed, In Progress, and Next / Blockers. You may also call list_notes to cross-check active todos.\n\n{standup_block}"
                            )
                        }
                    }
                ]
            }))
        }
        "recover_work_context" => {
            let topic = str_arg(args, "topic").unwrap_or("recent work");
            Ok(json!({
                "description": format!("Recover desktop context for '{topic}'"),
                "messages": [
                    {
                        "role": "user",
                        "content": {
                            "type": "text",
                            "text": format!(
                                "Help me recover everything on this PC related to \"{topic}\". \
Search across ClipFlow using search_clipboard, search_ocr_history, search_screenshots, list_notes, and (if enabled) search_screen_memory. \
Summarize key findings chronologically with exact citations (timestamps, apps, note titles, clip/frame ids), and inspect any relevant screenshot/frame image if helpful."
                            )
                        }
                    }
                ]
            }))
        }
        "organize_clipboard" => Ok(json!({
            "description": "Review recent clipboard items and group useful ones into pinboards",
            "messages": [
                {
                    "role": "user",
                    "content": {
                        "type": "text",
                        "text": "Call list_pinboards and search_clipboard (limit 30). Identify valuable ungrouped links, snippets, or references, and suggest how to organize them into existing or new pinboards (ask before modifying unless the user already requested automatic filing)."
                    }
                }
            ]
        })),
        _ => Err(AppError::msg(format!("unknown prompt: {name}"))),
    }
}

// ───────────────────── Helpers ─────────────────────

fn text(v: Value) -> Vec<Value> {
    vec![json!({ "type": "text", "text": serde_json::to_string_pretty(&v).unwrap_or_default() })]
}

fn str_arg<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn ids_arg(args: &Value) -> AppResult<Vec<i64>> {
    let ids: Vec<i64> = args
        .get("ids")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_i64).collect())
        .unwrap_or_default();
    if ids.is_empty() {
        return Err(AppError::msg("ids is required"));
    }
    Ok(ids)
}

fn time_str(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .map(|t| {
            t.with_timezone(&chrono::Local)
                .format("%Y-%m-%d %H:%M:%S")
                .to_string()
        })
        .unwrap_or_default()
}

fn day_key_from_ms(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .map(|t| t.with_timezone(&chrono::Local).format("%Y-%m-%d").to_string())
        .unwrap_or_default()
}

/// `2026-10-10`、`2026-10-10T09:00`、`2026-10-10 09:00:00` → 本地时间的毫秒
fn parse_time(s: &str) -> Option<i64> {
    use chrono::{NaiveDate, NaiveDateTime, TimeZone};
    let s = s.trim().replace('T', " ");
    let dt = NaiveDateTime::parse_from_str(&s, "%Y-%m-%d %H:%M:%S")
        .or_else(|_| NaiveDateTime::parse_from_str(&s, "%Y-%m-%d %H:%M"))
        .ok()
        .or_else(|| {
            NaiveDate::parse_from_str(&s, "%Y-%m-%d")
                .ok()?
                .and_hms_opt(0, 0, 0)
        })?;
    chrono::Local
        .from_local_datetime(&dt)
        .earliest()
        .map(|t| t.timestamp_millis())
}

fn encode_downscaled_jpeg(path: &Path) -> AppResult<Value> {
    let img = imaging::load(path)?;
    let (w, h) = img.dimensions();
    let scale = (MAX_IMAGE_SIDE as f64 / w.max(h).max(1) as f64).min(1.0);
    let small = if scale < 1.0 {
        image::imageops::thumbnail(
            &img,
            ((w as f64 * scale) as u32).max(1),
            ((h as f64 * scale) as u32).max(1),
        )
    } else {
        img
    };
    let jpeg = imaging::encode_jpeg(&small, 85)?;
    Ok(json!({
        "type": "image",
        "data": B64.encode(jpeg),
        "mimeType": "image/jpeg"
    }))
}

fn summary(item: &ClipItem, group_names: &[(i64, String)]) -> Value {
    let preview: String = item
        .preview
        .clone()
        .unwrap_or_default()
        .chars()
        .take(200)
        .collect();
    json!({
        "id": item.id,
        "type": item.kind,
        "preview": if item.kind == "files" { item.files.join("\n") } else { preview },
        "title": item.note,
        "source": item.source_app,
        "device": item.device_kind,
        "from_other_device": item.remote,
        "pinned": item.pinned,
        "favorite": item.favorite,
        "pinboard": item.group_id.and_then(|g| group_names.iter().find(|(id, _)| *id == g).map(|(_, n)| n.clone())),
        "size": match (item.width, item.height) { (Some(w), Some(h)) => Some(format!("{w}x{h}")), _ => None },
        "copied_at": time_str(item.last_used_at),
    })
}

fn note_summary(note: &NoteItem, folders: &[note_repo::NoteFolder]) -> Value {
    let folder_name = note
        .folder_id
        .as_deref()
        .and_then(|fid| folders.iter().find(|f| f.id == fid).map(|f| f.name.clone()));
    let preview: String = note.body.chars().take(240).collect();
    json!({
        "id": note.id,
        "title": note.title,
        "preview": preview,
        "folder": folder_name,
        "folder_id": note.folder_id,
        "pinned": note.pinned,
        "color": note.color,
        "status": note.status,
        "revision": note.revision,
        "updated_at": time_str(note.updated_at),
    })
}

fn group_names(app: &AppHandle) -> AppResult<Vec<(i64, String)>> {
    Ok(state(app)
        .db
        .with_read(|c| repo::list_groups(c))?
        .into_iter()
        .map(|g| (g.id, g.name))
        .collect())
}

/// 按名字找剪贴板分组（不分大小写），`create` 时没有就建一个
fn find_group(app: &AppHandle, name: &str, create: bool) -> AppResult<i64> {
    let db = &state(app).db;
    let groups = db.with_read(|c| repo::list_groups(c))?;
    if let Some(g) = groups.iter().find(|g| g.name.eq_ignore_ascii_case(name)) {
        return Ok(g.id);
    }
    if !create {
        return Err(AppError::msg(format!("no pinboard named \"{name}\"")));
    }
    db.with(|c| repo::create_group(c, name, None))
}

/// 按 ID 或名称查找笔记本，可选自动新建
fn resolve_note_folder(app: &AppHandle, query: &str, create: bool) -> AppResult<String> {
    let db = &state(app).db;
    let folders = db.with_read(|c| note_repo::list_folders(c))?;
    if let Some(f) = folders
        .iter()
        .find(|f| f.id == query || f.name.eq_ignore_ascii_case(query))
    {
        return Ok(f.id.clone());
    }
    if !create {
        return Err(AppError::msg(format!("no note folder named \"{query}\"")));
    }
    let created = db.with(|c| {
        note_repo::create_folder(
            c,
            &note_repo::NewFolderInput {
                name: query.to_string(),
                color: None,
            },
        )
    })?;
    let _ = app.emit(events::NOTES_CHANGED, &created.id);
    Ok(created.id)
}

fn changed(app: &AppHandle) {
    let _ = app.emit(
        events::CLIPBOARD_CHANGED,
        crate::clipboard::ClipChanged {
            id: 0,
            is_new: false,
        },
    );
}

fn notify_note_mutated(app: &AppHandle, note: &NoteItem, changed_fields: &[&str]) {
    crate::notes::record_last_worked_note(&note.id);
    crate::sync::on_note_changed(app, note);
    crate::notes::folder_sync::on_note_changed(app, note);
    let _ = app.emit(
        events::NOTES_PATCHED,
        json!({
            "noteId": note.id,
            "revision": note.revision,
            "changedFields": changed_fields,
            "sourceWindow": "mcp",
        }),
    );
    let _ = app.emit(events::NOTES_CHANGED, &note.id);
}

fn require_write(app: &AppHandle) -> AppResult<()> {
    if state(app).settings.read().mcp.allow_write {
        Ok(())
    } else {
        Err(AppError::msg(
            "The user only allows reading. Ask them to turn on \"Allow changes\" in ClipFlow Settings → AI tools (MCP).",
        ))
    }
}

fn require_screen_memory(app: &AppHandle) -> AppResult<()> {
    if state(app).settings.read().mcp.allow_screen_memory {
        Ok(())
    } else {
        Err(AppError::msg(
            "Screen Time & visual recall MCP access is turned off. Ask the user to enable \"Allow reading Screen Time & journal\" in ClipFlow Settings → AI tools (MCP).",
        ))
    }
}

/// 按应用显示名 / exe_key 查找允许采集（`privacy_mode = 'capture'`）的应用 ID
fn find_capture_app_id(app: &AppHandle, name_query: &str) -> AppResult<Option<i64>> {
    let needle = name_query.trim().to_ascii_lowercase();
    if needle.is_empty() {
        return Ok(None);
    }
    state(app).db.with_read(|c| {
        let mut stmt = c.prepare(
            "SELECT id, display_name, exe_key
             FROM sr_apps
             WHERE privacy_mode = 'capture'
             ORDER BY id ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })?;
        let mut partial: Option<i64> = None;
        for row in rows.flatten() {
            let (id, disp, exe) = row;
            let dl = disp.to_ascii_lowercase();
            let el = exe.to_ascii_lowercase();
            if dl == needle || el == needle {
                return Ok(Some(id));
            }
            if partial.is_none() && (dl.contains(&needle) || el.contains(&needle)) {
                partial = Some(id);
            }
        }
        Ok(partial)
    })
}

fn build_timeline_payload(app: &AppHandle, day_key: Option<&str>) -> AppResult<Value> {
    let st = state(app);
    let dk = day_key
        .map(str::to_string)
        .unwrap_or_else(crate::storage::screen_record::today_day_key);
    let overview = st
        .db
        .with_read(|c| crate::storage::screen_record::query_day_overview_capture_only(c, &dk))?;
    let moments: Vec<Value> = st.db.with_read(|c| {
        let (day_start, day_end) = crate::storage::screen_record::local_day_bounds(&dk)?;
        let mut stmt = c.prepare(
            "SELECT id, start_ms, end_ms, status, output_text, structured_json, apps_json
             FROM sr_segments
             WHERE start_ms < ?2 AND end_ms > ?1
               AND (merged_into_id IS NULL OR merged_into_id <= 0)
               AND status = 'done'
             ORDER BY start_ms DESC
             LIMIT 20",
        )?;
        let rows = stmt.query_map(params![day_start, day_end], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, Option<String>>(5)?,
                r.get::<_, String>(6)?,
            ))
        })?;
        let mut out = Vec::new();
        for row in rows.flatten() {
            let (id, start_ms, end_ms, output_text, structured_json, apps_json) = row;
            if !crate::screen_record::dynamics::segment_is_capture_clean(
                c, start_ms, end_ms, &apps_json,
            ) {
                continue;
            }
            let parsed_title = structured_json
                .as_deref()
                .and_then(|s| serde_json::from_str::<Value>(s).ok())
                .and_then(|v| {
                    v.get("title")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned)
                });
            let summary = output_text
                .unwrap_or_default()
                .chars()
                .take(280)
                .collect::<String>();
            if parsed_title.is_none() && summary.trim().is_empty() {
                continue;
            }
            out.push(json!({
                "id": id,
                "start": time_str(start_ms),
                "end": time_str(end_ms),
                "mins": ((end_ms - start_ms) / 60_000).max(0),
                "title": parsed_title,
                "summary": summary,
            }));
        }
        Ok(out)
    })?;

    // 保留有效活动会话（忽略短于 30 秒的碎片），按时间倒序最多 40 条
    let sessions: Vec<Value> = overview
        .sessions
        .iter()
        .rev()
        .filter(|s| s.stage != "away" && s.duration_ms >= 30_000)
        .take(40)
        .map(|s| {
            json!({
                "start": time_str(s.start_ms),
                "end": time_str(s.end_ms),
                "mins": (s.duration_ms as f64 / 60_000.0 * 10.0).round() / 10.0,
                "app": s.app_name,
                "title": if !s.subwindow_name.is_empty() { &s.subwindow_name } else { &s.raw_title },
                "domain": s.domain,
                "stage": s.stage,
                "project": s.project_name,
                "source": s.source,
                "manual_note": s.manual_note,
            })
        })
        .collect();

    Ok(json!({
        "day_key": overview.day_key,
        "active_mins": overview.totals.active_ms / 60_000,
        "flow_mins": overview.totals.flow_ms / 60_000,
        "create_mins": overview.totals.create_ms / 60_000,
        "browse_mins": overview.totals.browse_ms / 60_000,
        "distract_mins": overview.totals.distract_ms / 60_000,
        "away_mins": overview.totals.away_ms / 60_000,
        "focus_pct": overview.focus_pct.round(),
        "deep_streak_mins": overview.deep_streak_ms / 60_000,
        "switch_count": overview.switch_count,
        "prev_day_active_mins": overview.prev_day_active_ms / 60_000,
        "top_apps": overview.top_apps.iter().take(10).map(|a| json!({
            "app": a.display_name,
            "stage": a.stage,
            "mins": a.duration_ms / 60_000,
            "share_pct": a.share_pct.round(),
        })).collect::<Vec<_>>(),
        "projects": overview.projects.iter().take(8).map(|p| json!({
            "name": p.name,
            "mins": p.duration_ms / 60_000,
        })).collect::<Vec<_>>(),
        "moments": moments,
        "sessions": sessions,
    }))
}

// ───────────────────── Tool Dispatch ─────────────────────

pub fn call(app: &AppHandle, name: &str, args: &Value) -> AppResult<Vec<Value>> {
    let st = state(app);
    match name {
        // ── 剪贴板与分组 ──
        "search_clipboard" => {
            let limit = args
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(20)
                .clamp(1, 50) as u32;
            let group_id = match str_arg(args, "pinboard") {
                Some(n) => Some(find_group(app, n, false)?),
                None => None,
            };
            let since = match str_arg(args, "copied_after") {
                Some(raw) => Some(
                    parse_time(raw)
                        .ok_or_else(|| AppError::msg(format!("invalid copied_after time: {raw}")))?,
                ),
                None => None,
            };
            let until = match str_arg(args, "copied_before") {
                Some(raw) => Some(
                    parse_time(raw).ok_or_else(|| {
                        AppError::msg(format!("invalid copied_before time: {raw}"))
                    })?,
                ),
                None => None,
            };
            let kinds = match str_arg(args, "type") {
                Some(t) => vec![t.to_string()],
                None => ["text", "link", "image", "files", "color"]
                    .map(String::from)
                    .to_vec(),
            };
            let q = ClipQuery {
                keyword: str_arg(args, "query").map(String::from),
                kinds,
                group_id,
                app: str_arg(args, "source_app").map(String::from),
                favorite_only: args
                    .get("favorite_only")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                pinned_only: args
                    .get("pinned_only")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                since,
                until,
                limit,
                ..Default::default()
            };
            let page = st.db.with_read(|c| repo::query(c, &q))?;
            let names = group_names(app)?;
            let items: Vec<Value> = page
                .items
                .iter()
                .filter(|i| i.kind != "otp")
                .map(|i| summary(i, &names))
                .collect();
            Ok(text(json!({
                "count": items.len(),
                "has_more": page.next_cursor.is_some(),
                "items": items
            })))
        }
        "get_clipboard_item" => {
            let id = args
                .get("id")
                .and_then(Value::as_i64)
                .ok_or_else(|| AppError::msg("id is required"))?;
            let detail = st.db.with_read(|c| repo::get_detail(c, id))?;
            if detail.item.kind == "otp" {
                return Err(AppError::msg("this clip is not available"));
            }
            let names = group_names(app)?;
            let mut meta = summary(&detail.item, &names);
            match detail.item.kind.as_str() {
                "image" => {
                    let rel = detail
                        .item
                        .file_path
                        .clone()
                        .ok_or_else(|| AppError::msg("image file is missing"))?;
                    let img_block = encode_downscaled_jpeg(&st.paths.abs(&rel))?;
                    let mut out = text(meta);
                    out.push(img_block);
                    Ok(out)
                }
                "files" => {
                    meta["files"] = json!(detail.item.files);
                    Ok(text(meta))
                }
                _ => {
                    let full = detail.content_text.unwrap_or_default();
                    let truncated = full.chars().count() > MAX_TEXT_CHARS;
                    meta["text"] = json!(full.chars().take(MAX_TEXT_CHARS).collect::<String>());
                    meta["truncated"] = json!(truncated || detail.item.truncated);
                    meta.as_object_mut().map(|m| m.remove("preview"));
                    Ok(text(meta))
                }
            }
        }
        "add_to_clipboard" => {
            require_write(app)?;
            let body = args
                .get("text")
                .and_then(Value::as_str)
                .filter(|t| !t.trim().is_empty())
                .ok_or_else(|| AppError::msg("text is required"))?;
            let id = crate::clipboard::store_external_text(app, body, "AI")?;
            if let Some(board) = str_arg(args, "pinboard") {
                let g = find_group(app, board, true)?;
                st.db.with(|c| repo::set_group(c, &[id], Some(g)))?;
            }
            if let Some(title) = str_arg(args, "title") {
                st.db.with(|c| repo::set_note(c, id, Some(title)))?;
            }
            let copied = args.get("copy").and_then(Value::as_bool).unwrap_or(false);
            if copied {
                let payload = ClipboardPayload::Text {
                    text: body.to_string(),
                    html: None,
                    rtf: None,
                };
                crate::clipboard::write_own(app, &payload, Some(id))?;
            }
            crate::sync::on_local(app, id);
            changed(app);
            Ok(text(json!({ "id": id, "on_system_clipboard": copied })))
        }
        "list_pinboards" => {
            let groups = st.db.with_read(|c| repo::list_groups(c))?;
            let list: Vec<Value> = groups
                .iter()
                .map(|g| json!({ "name": g.name, "clips": g.count, "color": g.color }))
                .collect();
            Ok(text(json!({ "pinboards": list })))
        }
        "create_pinboard" => {
            require_write(app)?;
            let name = str_arg(args, "name").ok_or_else(|| AppError::msg("name is required"))?;
            let color = str_arg(args, "color").map(|c| match c {
                "red" => "#ff3b30",
                "orange" => "#ff9500",
                "yellow" => "#f7c600",
                "green" => "#34c759",
                "blue" => "#007aff",
                "purple" => "#af52de",
                "pink" => "#ff2d55",
                _ => "#8e8e93",
            });
            let id = st.db.with(|c| repo::create_group(c, name, color))?;
            changed(app);
            Ok(text(json!({ "created": name, "id": id })))
        }
        "add_to_pinboard" => {
            require_write(app)?;
            let name =
                str_arg(args, "pinboard").ok_or_else(|| AppError::msg("pinboard is required"))?;
            let ids = ids_arg(args)?;
            let g = find_group(app, name, true)?;
            st.db.with(|c| repo::set_group(c, &ids, Some(g)))?;
            changed(app);
            Ok(text(json!({ "pinboard": name, "added": ids })))
        }
        "remove_from_pinboard" => {
            require_write(app)?;
            let ids = ids_arg(args)?;
            st.db.with(|c| repo::set_group(c, &ids, None))?;
            changed(app);
            Ok(text(json!({ "removed": ids })))
        }

        // ── 截图库与 OCR 识字 ──
        "search_ocr_history" => {
            let limit = args
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(10)
                .clamp(1, 30) as u32;
            let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as u32;
            let page = st.db.with_read(|c| {
                ocr::query(
                    c,
                    &ocr::OcrQuery {
                        keyword: str_arg(args, "query").map(String::from),
                        offset,
                        limit,
                    },
                )
            })?;
            let mut out = Vec::with_capacity(page.items.len());
            for s in page.items {
                let rec = st.db.with_read(|c| ocr::get(c, s.id))?;
                let has_image = rec
                    .image_path
                    .as_deref()
                    .is_some_and(|rel| st.paths.abs(rel).is_file());
                out.push(json!({
                    "id": s.id,
                    "recognized_at": time_str(s.created_at),
                    "engine": s.engine,
                    "char_count": s.char_count,
                    "has_image": has_image,
                    "text": rec.plain_text.chars().take(4000).collect::<String>(),
                }));
            }
            Ok(text(json!({
                "count": out.len(),
                "total": page.total,
                "results": out
            })))
        }
        "get_ocr_record" => {
            let id = args
                .get("id")
                .and_then(Value::as_i64)
                .ok_or_else(|| AppError::msg("id is required"))?;
            let include_image = args
                .get("include_image")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let rec = st.db.with_read(|c| ocr::get(c, id))?;
            let truncated = rec.plain_text.chars().count() > MAX_TEXT_CHARS;
            let meta = json!({
                "id": rec.id,
                "screenshot_id": rec.screenshot_id,
                "recognized_at": time_str(rec.created_at),
                "engine": rec.engine,
                "lang": rec.lang,
                "size": match (rec.width, rec.height) { (Some(w), Some(h)) => Some(format!("{w}x{h}")), _ => None },
                "text": rec.plain_text.chars().take(MAX_TEXT_CHARS).collect::<String>(),
                "truncated": truncated,
            });
            let mut out = text(meta);
            if include_image {
                if let Some(rel) = rec.image_path.as_deref() {
                    let abs = st.paths.abs(rel);
                    if abs.is_file() {
                        out.push(encode_downscaled_jpeg(&abs)?);
                    }
                }
            }
            Ok(out)
        }
        "search_screenshots" => {
            let limit = args
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(12)
                .clamp(1, 30) as u32;
            let q = ShotQuery {
                keyword: str_arg(args, "query").map(String::from),
                favorite_only: args
                    .get("favorite_only")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                kind: str_arg(args, "kind").map(String::from),
                cursor: None,
                limit,
            };
            let page = st.db.with_read(|c| shot_repo::query(c, &q))?;
            let items: Vec<Value> = page
                .items
                .into_iter()
                .map(|s| {
                    json!({
                        "id": s.id,
                        "captured_at": time_str(s.created_at),
                        "kind": s.kind,
                        "size": format!("{}x{}", s.width, s.height),
                        "source_app": s.source_app,
                        "favorite": s.favorite,
                        "has_annotations": s.has_annotations,
                        "note": s.note,
                        "ocr_preview": s.ocr_text.unwrap_or_default().chars().take(400).collect::<String>(),
                    })
                })
                .collect();
            Ok(text(json!({
                "count": items.len(),
                "total": page.total,
                "screenshots": items
            })))
        }
        "get_screenshot" => {
            let id = args
                .get("id")
                .and_then(Value::as_i64)
                .ok_or_else(|| AppError::msg("id is required"))?;
            let include_image = args
                .get("include_image")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let shot = st.db.with_read(|c| shot_repo::get(c, id))?;
            let meta = json!({
                "id": shot.id,
                "captured_at": time_str(shot.created_at),
                "kind": shot.kind,
                "size": format!("{}x{}", shot.width, shot.height),
                "source_app": shot.source_app,
                "favorite": shot.favorite,
                "has_annotations": shot.has_annotations,
                "note": shot.note,
                "ocr_text": shot.ocr_text.unwrap_or_default().chars().take(MAX_TEXT_CHARS).collect::<String>(),
            });
            let mut out = text(meta);
            if include_image {
                let abs = st.paths.abs(&shot.file_path);
                if abs.is_file() {
                    out.push(encode_downscaled_jpeg(&abs)?);
                }
            }
            Ok(out)
        }

        // ── 边缘便签与笔记本 ──
        "list_notes" => {
            let status = str_arg(args, "status").unwrap_or("active").to_string();
            let pinned_only = args
                .get("pinned_only")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let limit = args
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(20)
                .clamp(1, 50) as usize;
            let folder_id = match str_arg(args, "folder") {
                Some("__unfiled__") => Some("__unfiled__".to_string()),
                Some(f) => Some(resolve_note_folder(app, f, false)?),
                None => None,
            };
            let q = NoteQuery {
                status: Some(status),
                keyword: str_arg(args, "keyword").map(String::from),
                folder_id,
            };
            let notes = st.db.with_read(|c| note_repo::list(c, &q))?;
            let folders = st.db.with_read(|c| note_repo::list_folders(c))?;
            let items: Vec<Value> = notes
                .iter()
                .filter(|n| !pinned_only || n.pinned)
                .take(limit)
                .map(|n| note_summary(n, &folders))
                .collect();
            Ok(text(json!({ "count": items.len(), "notes": items })))
        }
        "get_note" => {
            let id = str_arg(args, "id").ok_or_else(|| AppError::msg("id is required"))?;
            let note = st.db.with_read(|c| note_repo::get(c, id))?;
            let folders = st.db.with_read(|c| note_repo::list_folders(c))?;
            let folder_name = note
                .folder_id
                .as_deref()
                .and_then(|fid| folders.iter().find(|f| f.id == fid).map(|f| f.name.clone()));
            let truncated = note.body.chars().count() > MAX_TEXT_CHARS;
            Ok(text(json!({
                "id": note.id,
                "title": note.title,
                "body": note.body.chars().take(MAX_TEXT_CHARS).collect::<String>(),
                "truncated": truncated,
                "folder": folder_name,
                "folder_id": note.folder_id,
                "pinned": note.pinned,
                "color": note.color,
                "status": note.status,
                "revision": note.revision,
                "created_at": time_str(note.created_at),
                "updated_at": time_str(note.updated_at),
            })))
        }
        "list_note_folders" => {
            let folders = st.db.with_read(|c| note_repo::list_folders(c))?;
            let active_notes = st.db.with_read(|c| {
                note_repo::list(
                    c,
                    &NoteQuery {
                        status: Some("active".into()),
                        ..Default::default()
                    },
                )
            })?;
            let unfiled_count = active_notes.iter().filter(|n| n.folder_id.is_none()).count();
            let list: Vec<Value> = folders
                .iter()
                .map(|f| {
                    let count = active_notes
                        .iter()
                        .filter(|n| n.folder_id.as_deref() == Some(f.id.as_str()))
                        .count();
                    json!({
                        "id": f.id,
                        "name": f.name,
                        "color": f.color,
                        "active_notes": count,
                    })
                })
                .collect();
            Ok(text(json!({
                "folders": list,
                "unfiled_active_notes": unfiled_count
            })))
        }
        "create_note" => {
            require_write(app)?;
            let body = args
                .get("body")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let title = str_arg(args, "title").map(String::from);
            if title.is_none() && body.trim().is_empty() {
                return Err(AppError::msg("title or body is required"));
            }
            let folder_id = match str_arg(args, "folder") {
                Some(f) => Some(resolve_note_folder(app, f, true)?),
                None => None,
            };
            let defaults = st.settings.read().notes.clone();
            let mut input = NewNoteInput {
                title,
                body: Some(body),
                color: str_arg(args, "color")
                    .map(String::from)
                    .or(Some(defaults.default_color)),
                font: Some(defaults.default_note_font),
                folder_id,
                appearance: defaults.default_appearance,
                insert_top: Some(true),
            };
            // 确保默认外观不为空时的空标题也能安全创建
            if input.title.is_none() {
                input.title = Some(String::new());
            }
            let mut note = st.db.with(|c| note_repo::create(c, &input))?;
            if args.get("pinned").and_then(Value::as_bool).unwrap_or(false) {
                let (updated, _) = st.db.with(|c| {
                    note_repo::update_checked(
                        c,
                        &UpdateNoteInput {
                            id: note.id.clone(),
                            pinned: Some(true),
                            ..Default::default()
                        },
                    )
                })?;
                note = updated;
            }
            crate::sync::on_note_changed(app, &note);
            crate::notes::folder_sync::on_note_changed(app, &note);
            let _ = app.emit(events::NOTES_CHANGED, &note.id);
            Ok(text(json!({
                "id": note.id,
                "title": note.title,
                "pinned": note.pinned,
                "folder_id": note.folder_id,
                "revision": note.revision,
                "created_at": time_str(note.created_at),
            })))
        }
        "update_note" => {
            require_write(app)?;
            let id = str_arg(args, "id").ok_or_else(|| AppError::msg("id is required"))?;
            let existing = st.db.with_read(|c| note_repo::get(c, id))?;

            let replace_body = args.get("body").and_then(Value::as_str);
            let append_body = args
                .get("append_body")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty());
            if replace_body.is_some() && append_body.is_some() {
                return Err(AppError::msg(
                    "specify either body or append_body, not both",
                ));
            }
            let next_body = if let Some(b) = replace_body {
                Some(b.to_string())
            } else if let Some(extra) = append_body {
                let merged = if existing.body.trim().is_empty() {
                    extra.to_string()
                } else {
                    format!("{}\n\n{}", existing.body.trim_end(), extra.trim_start())
                };
                Some(merged)
            } else {
                None
            };

            let title = args.get("title").and_then(Value::as_str).map(String::from);
            let color = str_arg(args, "color").map(String::from);
            let pinned = args.get("pinned").and_then(Value::as_bool);
            let status = str_arg(args, "status");
            let folder_arg = args.get("folder").and_then(Value::as_str);

            let mut changed_fields: Vec<&str> = Vec::new();
            let mut note = existing.clone();

            if title.is_some() || next_body.is_some() || color.is_some() || pinned.is_some() {
                if title.is_some() {
                    changed_fields.push("title");
                }
                if next_body.is_some() {
                    changed_fields.push("body");
                }
                if color.is_some() {
                    changed_fields.push("color");
                }
                if pinned.is_some() {
                    changed_fields.push("pinned");
                }
                let update_input = UpdateNoteInput {
                    expected_revision: Some(existing.revision),
                    id: id.to_string(),
                    title,
                    body: next_body,
                    color,
                    pinned,
                    ..Default::default()
                };
                let (updated, _) = st.db.with(|c| note_repo::update_checked(c, &update_input))?;
                note = updated;
                if let Some(p) = pinned {
                    crate::notes::set_editor_pinned(app, id, p);
                }
            }

            if let Some(st_val) = status {
                st.db
                    .with(|c| note_repo::set_status(c, &[id.to_string()], st_val))?;
                changed_fields.push("status");
                note = st.db.with_read(|c| note_repo::get(c, id))?;
            }

            if let Some(raw_folder) = folder_arg {
                let target_fid = if raw_folder.trim().is_empty() {
                    None
                } else {
                    Some(resolve_note_folder(app, raw_folder.trim(), true)?)
                };
                st.db.with(|c| {
                    note_repo::move_to_folder(c, &[id.to_string()], target_fid.as_deref())
                })?;
                changed_fields.push("folder");
                note = st.db.with_read(|c| note_repo::get(c, id))?;
            }

            if !changed_fields.is_empty() {
                notify_note_mutated(app, &note, &changed_fields);
            }
            Ok(text(json!({
                "id": note.id,
                "title": note.title,
                "status": note.status,
                "pinned": note.pinned,
                "folder_id": note.folder_id,
                "revision": note.revision,
                "updated_at": time_str(note.updated_at),
            })))
        }

        // ── 屏幕时间、视觉记忆与 Life 手记 ──
        "search_screen_memory" => {
            require_screen_memory(app)?;
            let query = str_arg(args, "query").unwrap_or("");
            let day_key = str_arg(args, "day_key");
            let starred_only = args
                .get("starred_only")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let limit = args
                .get("limit")
                .and_then(Value::as_i64)
                .unwrap_or(10)
                .clamp(1, 30);
            let app_id = match str_arg(args, "app") {
                Some(app_name) => match find_capture_app_id(app, app_name)? {
                    Some(id) => Some(id),
                    None => return Ok(text(json!({ "count": 0, "frames": [] }))),
                },
                None => None,
            };
            let frames = st.db.with_read(|c| {
                crate::storage::screen_record::search_frames_fts_capture_only(
                    c,
                    query,
                    app_id,
                    day_key,
                    starred_only,
                    limit,
                )
            })?;
            let items: Vec<Value> = frames
                .into_iter()
                .map(|f| {
                    json!({
                        "id": f.id,
                        "day_key": day_key_from_ms(f.ts_ms),
                        "captured_at": time_str(f.ts_ms),
                        "app": f.app_name,
                        "subwindow": f.subwindow_name,
                        "domain": f.domain,
                        "starred": f.starred,
                        "note": if f.note.is_empty() { None } else { Some(f.note) },
                        "ocr_status": f.ocr_status,
                        "ocr_preview": f.ocr_text.chars().take(600).collect::<String>(),
                    })
                })
                .collect();
            Ok(text(json!({ "count": items.len(), "frames": items })))
        }
        "get_screen_frame" => {
            require_screen_memory(app)?;
            let id = args
                .get("id")
                .and_then(Value::as_i64)
                .ok_or_else(|| AppError::msg("id is required"))?;
            let include_image = args
                .get("include_image")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            // 强制经由 assert_frame_export_ready 校验：拒绝已排除应用与尚未完成本地脱敏的截帧
            let frame = st
                .db
                .with_read(|c| crate::storage::screen_record::assert_frame_export_ready(c, id))?;
            let meta = json!({
                "id": frame.id,
                "day_key": day_key_from_ms(frame.ts_ms),
                "captured_at": time_str(frame.ts_ms),
                "app": frame.app_name,
                "subwindow": frame.subwindow_name,
                "domain": frame.domain,
                "starred": frame.starred,
                "note": frame.note,
                "size": format!("{}x{}", frame.width, frame.height),
                "ocr_status": frame.ocr_status,
                "ocr_text": frame.ocr_text.chars().take(MAX_TEXT_CHARS).collect::<String>(),
            });
            let mut out = text(meta);
            if include_image {
                let abs = st.paths.abs(&frame.rel_path);
                if abs.is_file() {
                    out.push(encode_downscaled_jpeg(&abs)?);
                }
            }
            Ok(out)
        }
        "get_screen_timeline" => {
            require_screen_memory(app)?;
            let payload = build_timeline_payload(app, str_arg(args, "day_key"))?;
            Ok(text(payload))
        }
        "get_daily_standup" => {
            require_screen_memory(app)?;
            let day_key = str_arg(args, "day_key");
            let dk = day_key
                .map(str::to_string)
                .unwrap_or_else(crate::storage::screen_record::today_day_key);
            let md = st.db.with_read(|c| {
                crate::storage::screen_record::generate_markdown_standup_capture_only(c, &dk)
            })?;
            Ok(vec![json!({ "type": "text", "text": md })])
        }
        "get_screen_report" => {
            require_screen_memory(app)?;
            let kind = str_arg(args, "kind").unwrap_or("week");
            let anchor = str_arg(args, "anchor_day_key");
            let dpi = st.settings.read().input_stats.mouse_dpi;
            let report = st.db.with_read(|c| {
                crate::screen_record::report::query_period_report_capture_only_conn(
                    c, kind, anchor, dpi,
                )
            })?;
            Ok(text(json!({
                "kind": report.kind,
                "title": report.title,
                "start_day_key": report.start_day_key,
                "end_day_key": report.end_day_key,
                "has_data": report.has_data,
                "total_mins": report.total_secs / 60,
                "prev_total_mins": report.prev_total_secs / 60,
                "delta_mins": report.delta_secs / 60,
                "daily_avg_mins": report.daily_avg_secs / 60,
                "active_days": report.active_days,
                "total_days": report.total_days,
                "avg_first_use": report.avg_first_use_hhmm,
                "summary": report.summary_line,
                "busiest_day": report.busiest_day.map(|d| json!({ "day_key": d.day_key, "mins": d.secs / 60 })),
                "longest_focus": report.longest_focus.map(|f| json!({
                    "app": f.app_name,
                    "day_key": f.day_key,
                    "mins": f.secs / 60,
                    "stage": f.stage,
                })),
                "top_apps": report.ranking.iter().take(10).map(|a| json!({
                    "app": a.display_name,
                    "mins": a.secs / 60,
                    "share_pct": a.share_pct.round(),
                    "stage": a.stage,
                })).collect::<Vec<_>>(),
                "daily": report.daily.iter().map(|d| json!({
                    "day_key": d.day_key,
                    "mins": d.secs / 60,
                })).collect::<Vec<_>>(),
                "input": {
                    "keys": report.input.keys,
                    "total_clicks": report.input.total_clicks,
                    "scroll_ticks": report.input.scroll_ticks,
                    "mouse_meters": (report.input.mouse_mm as f64 / 1000.0 * 10.0).round() / 10.0,
                },
            })))
        }
        "read_life_journal" => {
            require_screen_memory(app)?;
            if let Some(rel) = str_arg(args, "rel_path") {
                let file = crate::screen_record::life::read_life_file(app, rel)?;
                Ok(text(json!({
                    "rel_path": file.rel_path,
                    "written_by": file.written_by,
                    "content": file.content,
                })))
            } else {
                let ov = crate::screen_record::life::query_life_overview_capture_only(app, 14)?;
                Ok(text(json!({
                    "folder_path": ov.folder_path,
                    "days_written": ov.days_written,
                    "files": ov.files.iter().take(15).map(|f| json!({
                        "rel_path": f.rel_path,
                        "kind": f.kind,
                        "bytes": f.bytes,
                    })).collect::<Vec<_>>(),
                    "recent_days": ov.days.iter().take(7).map(|d| json!({
                        "day_key": d.day_key,
                        "summary": d.summary,
                        "recorded_mins": d.recorded_ms / 60_000,
                        "has_md_file": d.has_md_file,
                    })).collect::<Vec<_>>(),
                })))
            }
        }
        "append_life_journal" => {
            require_screen_memory(app)?;
            require_write(app)?;
            let body = args
                .get("content")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| AppError::msg("content is required"))?;
            let rel_path = str_arg(args, "rel_path")
                .map(str::to_string)
                .unwrap_or_else(|| {
                    format!(
                        "daily/{}.md",
                        crate::storage::screen_record::today_day_key()
                    )
                });
            let existing = crate::screen_record::life::read_life_file(app, &rel_path)
                .map(|f| f.content)
                .unwrap_or_default();
            let ts = chrono::Local::now().format("%H:%M").to_string();
            let entry = match str_arg(args, "heading") {
                Some(h) => format!("### {ts} · {h}\n\n{body}"),
                None => format!("### {ts}\n\n{body}"),
            };
            let merged = if existing.trim().is_empty() {
                format!("{entry}\n")
            } else {
                format!("{}\n\n{entry}\n", existing.trim_end())
            };
            let written = crate::screen_record::life::write_life_file(app, &rel_path, &merged)?;
            Ok(text(json!({
                "rel_path": written.rel_path,
                "bytes": written.content.len(),
                "appended": true,
            })))
        }
        _ => Err(AppError::msg(format!("unknown tool {name}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_times() {
        assert!(parse_time("2026-10-10").is_some());
        assert!(parse_time("2026-10-10T09:30").is_some());
        assert!(parse_time("2026-10-10 09:30:15").is_some());
        assert_eq!(parse_time("yesterday"), None);
        assert!(parse_time("2026-10-10T09:00").unwrap() > parse_time("2026-10-10").unwrap());
    }

    #[test]
    fn every_tool_has_valid_schema_and_matches_catalog() {
        let defs = definitions();
        let defs = defs.as_array().unwrap();
        assert_eq!(defs.len(), TOOL_CATALOG.len());
        assert_eq!(defs.len(), 23);

        for (def, meta) in defs.iter().zip(TOOL_CATALOG.iter()) {
            assert_eq!(def["name"].as_str(), Some(meta.name));
            assert_eq!(def["title"].as_str(), Some(meta.title));
            assert!(def["description"].as_str().is_some_and(|s| !s.is_empty()));
            assert_eq!(def["inputSchema"]["type"], "object");
            assert_eq!(
                def["annotations"]["readOnlyHint"].as_bool(),
                Some(meta.read_only),
                "readOnlyHint mismatch on {}",
                meta.name
            );
            assert_eq!(
                def["annotations"]["openWorldHint"].as_bool(),
                Some(false),
                "openWorldHint should be false on {}",
                meta.name
            );
        }
    }

    #[test]
    fn catalog_permission_matrix_gates_write_and_screen_memory() {
        let ro_no_sr = tool_catalog(false, false);
        assert!(ro_no_sr.iter().all(|t| !t.enabled || (t.read_only && !t.requires_screen_memory)));
        assert_eq!(ro_no_sr.iter().filter(|t| t.enabled).count(), 10);

        let rw_no_sr = tool_catalog(true, false);
        assert!(rw_no_sr.iter().all(|t| t.enabled == !t.requires_screen_memory));
        assert_eq!(rw_no_sr.iter().filter(|t| t.enabled).count(), 16);

        let ro_with_sr = tool_catalog(false, true);
        assert!(ro_with_sr.iter().all(|t| t.enabled == t.read_only));
        assert_eq!(ro_with_sr.iter().filter(|t| t.enabled).count(), 16);

        let all = tool_catalog(true, true);
        assert!(all.iter().all(|t| t.enabled));
        assert_eq!(all.len(), 23);
    }

    #[test]
    fn resources_and_prompts_have_valid_shapes() {
        let templates = list_resource_templates();
        assert_eq!(templates.as_array().unwrap().len(), 3);
        for t in templates.as_array().unwrap() {
            assert!(t["uriTemplate"].as_str().unwrap().starts_with("clipflow://"));
        }
        let prompts = list_prompts();
        assert_eq!(prompts.as_array().unwrap().len(), PROMPT_COUNT);
        for p in prompts.as_array().unwrap() {
            assert!(p["name"].is_string());
            assert!(p["description"].is_string());
        }
    }
}
