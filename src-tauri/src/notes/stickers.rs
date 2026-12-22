//! 自定义照片贴纸资产库：SHA-256 内容哈希去重存储（≤ 512px 透明 PNG）、一键抠图、安全引用删除与多端同步读写。

use std::io::Cursor;
use std::path::{Path, PathBuf};

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use image::{imageops::FilterType, ImageFormat, RgbaImage};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;

use super::cutout::{self, CutoutStatus};
use crate::error::{AppError, AppResult};
use crate::state::state;

const STICKER_REL_DIR: &str = "notes/stickers";
const MAX_STICKER_SIDE: u32 = 512;
const MAX_SYNC_STICKER_BYTES: usize = 512 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomStickerAsset {
    pub asset_id: String,
    pub rel_path: String,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteStickerAssetBlob {
    pub asset_id: String,
    pub png_base64: String,
}

fn stickers_dir(app: &AppHandle) -> AppResult<PathBuf> {
    let dir = state(app).paths.root().join("notes").join("stickers");
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

pub fn valid_asset_id(asset_id: &str) -> bool {
    !asset_id.is_empty()
        && asset_id.len() <= 64
        && asset_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn asset_rel_path(asset_id: &str) -> String {
    format!("{STICKER_REL_DIR}/{asset_id}.png")
}

fn asset_abs_path(app: &AppHandle, asset_id: &str) -> AppResult<PathBuf> {
    if !valid_asset_id(asset_id) {
        return Err(AppError::msg("非法的贴纸资产标识"));
    }
    Ok(stickers_dir(app)?.join(format!("{asset_id}.png")))
}

fn encode_and_store_rgba(
    app: &AppHandle,
    rgba: RgbaImage,
    apply_cutout: bool,
) -> AppResult<CustomStickerAsset> {
    let processed = if apply_cutout {
        cutout::cutout_subject(Some(app), &rgba)
    } else {
        rgba
    };
    let resized = if processed.width() > MAX_STICKER_SIDE || processed.height() > MAX_STICKER_SIDE {
        image::DynamicImage::ImageRgba8(processed)
            .resize(MAX_STICKER_SIDE, MAX_STICKER_SIDE, FilterType::Lanczos3)
            .to_rgba8()
    } else {
        processed
    };
    let (width, height) = resized.dimensions();

    let mut png_bytes = Vec::new();
    image::DynamicImage::ImageRgba8(resized)
        .write_to(&mut Cursor::new(&mut png_bytes), ImageFormat::Png)?;

    let hash_hex: String = Sha256::digest(&png_bytes)
        .iter()
        .take(12)
        .map(|b| format!("{b:02x}"))
        .collect();
    let asset_id = format!("stk_{hash_hex}");
    let abs = asset_abs_path(app, &asset_id)?;
    if !abs.is_file() {
        std::fs::write(&abs, &png_bytes)?;
    }

    Ok(CustomStickerAsset {
        rel_path: asset_rel_path(&asset_id),
        asset_id,
        width,
        height,
    })
}

pub fn load_sync_blob_for_note(
    app: &AppHandle,
    appearance: Option<&serde_json::Value>,
) -> Option<NoteStickerAssetBlob> {
    let sticker = appearance?.get("sticker")?;
    if sticker.get("source")?.as_str()? != "asset" {
        return None;
    }
    let asset_id = sticker.get("assetId")?.as_str()?;
    let abs = asset_abs_path(app, asset_id).ok()?;
    let bytes = std::fs::read(&abs).ok()?;
    if bytes.is_empty() || bytes.len() > MAX_SYNC_STICKER_BYTES {
        return None;
    }
    Some(NoteStickerAssetBlob {
        asset_id: asset_id.to_string(),
        png_base64: B64.encode(bytes),
    })
}

pub fn store_sync_blob(app: &AppHandle, blob: &NoteStickerAssetBlob) {
    if !valid_asset_id(&blob.asset_id) {
        return;
    }
    let Ok(abs) = asset_abs_path(app, &blob.asset_id) else {
        return;
    };
    if abs.is_file() {
        return;
    }
    let Ok(bytes) = B64.decode(&blob.png_base64) else {
        return;
    };
    if bytes.len() < 8 || bytes.len() > MAX_SYNC_STICKER_BYTES || !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return;
    }
    let _ = std::fs::write(&abs, &bytes);
}

#[tauri::command]
pub async fn notes_sticker_list(app: AppHandle) -> AppResult<Vec<CustomStickerAsset>> {
    let dir = stickers_dir(&app)?;
    let mut entries: Vec<(std::time::SystemTime, CustomStickerAsset)> = Vec::new();
    for entry in std::fs::read_dir(dir)? {
        let Ok(entry) = entry else { continue };
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("png") {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        if !valid_asset_id(stem) {
            continue;
        }
        let modified = entry
            .metadata()
            .and_then(|m| m.modified())
            .unwrap_or(std::time::UNIX_EPOCH);
        let (width, height) = image::image_dimensions(&path).unwrap_or((128, 128));
        entries.push((
            modified,
            CustomStickerAsset {
                asset_id: stem.to_string(),
                rel_path: asset_rel_path(stem),
                width,
                height,
            },
        ));
    }
    entries.sort_by(|a, b| b.0.cmp(&a.0));
    Ok(entries.into_iter().map(|(_, item)| item).collect())
}

#[tauri::command]
pub async fn notes_sticker_import_file(
    app: AppHandle,
    apply_cutout: Option<bool>,
) -> AppResult<Option<CustomStickerAsset>> {
    let app_dlg = app.clone();
    let picked: Option<PathBuf> = tokio::task::spawn_blocking(move || {
        Ok::<Option<PathBuf>, AppError>(
            app_dlg
                .dialog()
                .file()
                .add_filter("Images", &["png", "jpg", "jpeg", "webp", "bmp"])
                .blocking_pick_file()
                .and_then(|f| f.into_path().ok()),
        )
    })
    .await
    .map_err(|e| AppError::msg(e.to_string()))??;

    let Some(path) = picked else {
        return Ok(None);
    };
    let do_cutout = apply_cutout.unwrap_or(false);
    let app_bg = app.clone();
    let asset = tokio::task::spawn_blocking(move || import_from_path(&app_bg, &path, do_cutout))
        .await
        .map_err(|e| AppError::msg(e.to_string()))??;
    Ok(Some(asset))
}

fn import_from_path(app: &AppHandle, path: &Path, apply_cutout: bool) -> AppResult<CustomStickerAsset> {
    let dyn_img = image::open(path)?;
    encode_and_store_rgba(app, dyn_img.into_rgba8(), apply_cutout)
}

#[tauri::command]
pub async fn notes_sticker_import_clipboard(
    app: AppHandle,
    apply_cutout: Option<bool>,
) -> AppResult<CustomStickerAsset> {
    let do_cutout = apply_cutout.unwrap_or(false);
    let app_bg = app.clone();
    tokio::task::spawn_blocking(move || {
        let latest = state(&app_bg)
            .db
            .with(|c| crate::storage::clipboard::latest_kind(c))?;
        let Some((id, kind)) = latest else {
            return Err(AppError::msg("剪贴板里没有图片"));
        };
        if kind != "image" {
            return Err(AppError::msg("剪贴板里没有图片"));
        }
        let crate::platform::ClipboardPayload::Image { image, .. } =
            crate::clipboard::payload_of(&app_bg, id, false)?
        else {
            return Err(AppError::msg("剪贴板里没有图片"));
        };
        encode_and_store_rgba(&app_bg, image, do_cutout)
    })
    .await
    .map_err(|e| AppError::msg(e.to_string()))?
}

#[tauri::command]
pub async fn notes_sticker_cutout(
    app: AppHandle,
    asset_id: String,
) -> AppResult<CustomStickerAsset> {
    let app_bg = app.clone();
    tokio::task::spawn_blocking(move || {
        let abs = asset_abs_path(&app_bg, &asset_id)?;
        let dyn_img = image::open(&abs)?;
        encode_and_store_rgba(&app_bg, dyn_img.into_rgba8(), true)
    })
    .await
    .map_err(|e| AppError::msg(e.to_string()))?
}

#[tauri::command]
pub async fn notes_sticker_delete(app: AppHandle, asset_id: String) -> AppResult<bool> {
    if !valid_asset_id(&asset_id) {
        return Ok(false);
    }
    let pattern = format!("%\"{asset_id}\"%");
    let in_use: bool = state(&app).db.with(|c| {
        let count: i64 = c.query_row(
            "SELECT COUNT(1) FROM notes WHERE appearance_json LIKE ?1",
            [pattern],
            |r| r.get(0),
        )?;
        Ok(count > 0)
    })?;
    if in_use {
        return Ok(false);
    }
    let abs = asset_abs_path(&app, &asset_id)?;
    if abs.is_file() {
        let _ = std::fs::remove_file(&abs);
        return Ok(true);
    }
    Ok(false)
}

#[tauri::command]
pub async fn notes_cutout_status(app: AppHandle) -> AppResult<CutoutStatus> {
    Ok(cutout::status(&app))
}

#[tauri::command]
pub async fn notes_cutout_download(app: AppHandle) -> AppResult<CutoutStatus> {
    cutout::download_model(&app).await
}
