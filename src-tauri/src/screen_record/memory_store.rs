//! 本地可读可编辑的偏好记忆存储（`screen_record/Memory.md`）。
//!
//! 版权致谢：本地 Living Soul / `Memory.md` 原子持久化与体积上限保护思路移植自
//! Drifty (https://github.com/edgethink00/drifty, AGPL-3.0)。

use std::io::Write;
use std::path::PathBuf;

use crate::error::{AppError, AppResult};
use crate::paths::AppPaths;

const MAX_MEMORY_BYTES: usize = 32 * 1024;

const DEFAULT_MEMORY_MD: &str = "# ClipFlow 屏幕时间偏好记忆 (Memory.md)\n\n\
此文件纯本地保存，用于记录你的工作语境、项目别名与免误报备注，供 AI 助手问答参考；灵动岛「不算分心」纠偏会同步写入分类规则表并追加备注到此文件。\n\n\
## 核心工作项目\n\
- （例如：DATO-OCR —— VS Code / Terminal / Figma 中涉及剪贴板、便签、灵动岛均属核心开发）\n\n\
## 不算分心的例外\n\
- 在 Bilibili / YouTube 观看 Rust、Swift、TypeScript、人机交互设计教程属于「核心创作」\n";

pub fn memory_path(paths: &AppPaths) -> PathBuf {
    paths.root().join("screen_record").join("Memory.md")
}

pub fn read_memory(paths: &AppPaths) -> AppResult<String> {
    let file = memory_path(paths);
    if !file.exists() {
        return Ok(DEFAULT_MEMORY_MD.to_string());
    }
    let content = std::fs::read_to_string(&file)?;
    Ok(content)
}

/// 原子写入 `Memory.md`（临时文件 → sync_all → rename），限制上限 32 KB。
pub fn write_memory(paths: &AppPaths, content: &str) -> AppResult<String> {
    if content.len() > MAX_MEMORY_BYTES {
        return Err(AppError::msg("Memory.md 内容超过 32 KB 上限"));
    }
    let file = memory_path(paths);
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp_name = format!("Memory.md.tmp.{}", uuid::Uuid::new_v4().simple());
    let tmp = file.with_file_name(tmp_name);
    {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(content.as_bytes())?;
        f.sync_all()?;
    }
    if let Err(rename_err) = std::fs::rename(&tmp, &file) {
        // 禁止退回截断式 fs::copy 以免损坏原有 Memory.md，直接清理临时文件并上报错误（I12）
        let _ = std::fs::remove_file(&tmp);
        return Err(AppError::msg(format!(
            "保存 Memory.md 失败（文件可能被其他程序占用或磁盘空间不足）：{rename_err}"
        )));
    }
    Ok(content.to_string())
}

/// 当用户在灵动岛点击「不算分心」时，向 `Memory.md` 追加一条人类可读的偏好记录（防重复）。
pub fn append_not_drift_note(paths: &AppPaths, label: &str) -> AppResult<()> {
    let clean = label.trim();
    if clean.is_empty() {
        return Ok(());
    }
    let mut cur = read_memory(paths)?;
    let line = format!("- 「{clean}」已标记为不算分心（自动同步自灵动岛纠偏）");
    if cur.contains(&line) {
        return Ok(());
    }
    if !cur.ends_with('\n') {
        cur.push('\n');
    }
    cur.push_str(&line);
    cur.push('\n');
    if cur.len() <= MAX_MEMORY_BYTES {
        let _ = write_memory(paths, &cur);
    }
    Ok(())
}
