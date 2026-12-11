//! 灵动岛文件工作台后端：零额外依赖的纯 Rust ZIP 打包（UTF-8 文件名）、
//! 在资源管理器/访达中定位、以及把拖入的图片文件一键贴图或送进 OCR 识字。

use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use flate2::write::DeflateEncoder;
use flate2::Compression;
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;

use crate::error::{AppError, AppResult};
use crate::ocr;
use crate::pin;
use crate::platform::{self, ClipboardPayload};
use crate::wm;

const MAX_ZIP_FILES: usize = 512;
const MAX_ZIP_INPUT_BYTES: u64 = 256 * 1024 * 1024;

struct ZipEntryMeta {
    name_bytes: Vec<u8>,
    crc32: u32,
    compressed_size: u32,
    uncompressed_size: u32,
    method: u16,
    local_header_offset: u32,
}

fn collect_entries(
    src: &Path,
    rel_prefix: &str,
    out: &mut Vec<(String, PathBuf)>,
    used_names: &mut HashSet<String>,
    total_bytes: &mut u64,
) -> AppResult<()> {
    if out.len() >= MAX_ZIP_FILES {
        return Ok(());
    }
    let meta = match fs::metadata(src) {
        Ok(m) => m,
        Err(_) => return Ok(()),
    };
    let raw_name = src
        .file_name()
        .map(|s| s.to_string_lossy().replace('\\', "/"))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "file".to_string());

    if meta.is_file() {
        let size = meta.len();
        if total_bytes.saturating_add(size) > MAX_ZIP_INPUT_BYTES {
            return Err(AppError::msg("打包文件总大小超过 256 MB 上限"));
        }
        let base_name = if rel_prefix.is_empty() {
            raw_name
        } else {
            format!("{rel_prefix}/{raw_name}")
        };
        let unique = deduplicate_name(&base_name, used_names);
        used_names.insert(unique.clone());
        *total_bytes = total_bytes.saturating_add(size);
        out.push((unique, src.to_path_buf()));
        return Ok(());
    }

    if meta.is_dir() {
        let next_prefix = if rel_prefix.is_empty() {
            raw_name
        } else {
            format!("{rel_prefix}/{raw_name}")
        };
        let Ok(rd) = fs::read_dir(src) else {
            return Ok(());
        };
        for item in rd.flatten() {
            if out.len() >= MAX_ZIP_FILES {
                break;
            }
            collect_entries(&item.path(), &next_prefix, out, used_names, total_bytes)?;
        }
    }
    Ok(())
}

fn deduplicate_name(name: &str, used: &HashSet<String>) -> String {
    if !used.contains(name) {
        return name.to_string();
    }
    let (stem, ext) = match name.rfind('.') {
        Some(idx) if idx > name.rfind('/').map(|i| i + 1).unwrap_or(0) => (&name[..idx], &name[idx..]),
        _ => (name, ""),
    };
    for n in 2..=9999 {
        let cand = format!("{stem} ({n}){ext}");
        if !used.contains(&cand) {
            return cand;
        }
    }
    format!("{stem}_dup{ext}")
}

fn is_already_compressed(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    [".zip", ".7z", ".rar", ".gz", ".png", ".jpg", ".jpeg", ".webp", ".mp4", ".mp3", ".aac", ".pdf"]
        .iter()
        .any(|ext| lower.ends_with(ext))
}

fn write_zip_file(entries: &[(String, PathBuf)], dest: &Path) -> AppResult<()> {
    let file = File::create(dest).map_err(|e| AppError::msg(format!("无法创建压缩包：{e}")))?;
    let mut w = BufWriter::new(file);
    let mut offset: u32 = 0;
    let mut metas: Vec<ZipEntryMeta> = Vec::with_capacity(entries.len());

    // DOS 默认时间（2026-01-01 00:00:00）
    let dos_time: u16 = 0;
    let dos_date: u16 = ((2026 - 1980) << 9) | (1 << 5) | 1;
    // Bit 11 = UTF-8 文件名，Windows 资源管理器与 macOS 访达均原生识别中文文件名
    let flags: u16 = 0x0800;

    for (entry_name, src_path) in entries {
        let data = fs::read(src_path).map_err(|e| AppError::msg(format!("读取文件失败：{e}")))?;
        let uncompressed_size = u32::try_from(data.len()).map_err(|_| AppError::msg("单个文件超过 4GB"))?;
        let mut hasher = crc32fast::Hasher::new();
        hasher.update(&data);
        let crc32 = hasher.finalize();

        let (method, payload): (u16, Vec<u8>) = if data.len() < 128 || is_already_compressed(entry_name) {
            (0, data)
        } else {
            let mut enc = DeflateEncoder::new(Vec::new(), Compression::fast());
            enc.write_all(&data)
                .map_err(|e| AppError::msg(format!("压缩失败：{e}")))?;
            let deflated = enc
                .finish()
                .map_err(|e| AppError::msg(format!("完成压缩失败：{e}")))?;
            if deflated.len() < data.len() {
                (8, deflated)
            } else {
                (0, data)
            }
        };

        let compressed_size = u32::try_from(payload.len()).map_err(|_| AppError::msg("压缩数据超限"))?;
        let name_bytes = entry_name.as_bytes().to_vec();
        let name_len = u16::try_from(name_bytes.len()).map_err(|_| AppError::msg("文件名过长"))?;

        let local_header_offset = offset;
        let write_err = |e: std::io::Error| AppError::msg(format!("写入压缩包失败：{e}"));

        // Local File Header (30 bytes + filename)
        w.write_all(&0x0403_4b50u32.to_le_bytes()).map_err(write_err)?;
        w.write_all(&20u16.to_le_bytes()).map_err(write_err)?;
        w.write_all(&flags.to_le_bytes()).map_err(write_err)?;
        w.write_all(&method.to_le_bytes()).map_err(write_err)?;
        w.write_all(&dos_time.to_le_bytes()).map_err(write_err)?;
        w.write_all(&dos_date.to_le_bytes()).map_err(write_err)?;
        w.write_all(&crc32.to_le_bytes()).map_err(write_err)?;
        w.write_all(&compressed_size.to_le_bytes()).map_err(write_err)?;
        w.write_all(&uncompressed_size.to_le_bytes()).map_err(write_err)?;
        w.write_all(&name_len.to_le_bytes()).map_err(write_err)?;
        w.write_all(&0u16.to_le_bytes()).map_err(write_err)?;
        w.write_all(&name_bytes).map_err(write_err)?;
        w.write_all(&payload).map_err(write_err)?;

        offset = offset
            .checked_add(30)
            .and_then(|v| v.checked_add(u32::from(name_len)))
            .and_then(|v| v.checked_add(compressed_size))
            .ok_or_else(|| AppError::msg("压缩包体积超限"))?;

        metas.push(ZipEntryMeta {
            name_bytes,
            crc32,
            compressed_size,
            uncompressed_size,
            method,
            local_header_offset,
        });
    }

    let cd_offset = offset;
    let mut cd_size: u32 = 0;
    let write_err = |e: std::io::Error| AppError::msg(format!("写入压缩包目录失败：{e}"));

    for m in &metas {
        let name_len = m.name_bytes.len() as u16;
        // Central Directory Header (46 bytes + filename)
        w.write_all(&0x0201_4b50u32.to_le_bytes()).map_err(write_err)?;
        w.write_all(&20u16.to_le_bytes()).map_err(write_err)?; // version made by
        w.write_all(&20u16.to_le_bytes()).map_err(write_err)?; // version needed
        w.write_all(&flags.to_le_bytes()).map_err(write_err)?;
        w.write_all(&m.method.to_le_bytes()).map_err(write_err)?;
        w.write_all(&dos_time.to_le_bytes()).map_err(write_err)?;
        w.write_all(&dos_date.to_le_bytes()).map_err(write_err)?;
        w.write_all(&m.crc32.to_le_bytes()).map_err(write_err)?;
        w.write_all(&m.compressed_size.to_le_bytes()).map_err(write_err)?;
        w.write_all(&m.uncompressed_size.to_le_bytes()).map_err(write_err)?;
        w.write_all(&name_len.to_le_bytes()).map_err(write_err)?;
        w.write_all(&0u16.to_le_bytes()).map_err(write_err)?; // extra len
        w.write_all(&0u16.to_le_bytes()).map_err(write_err)?; // comment len
        w.write_all(&0u16.to_le_bytes()).map_err(write_err)?; // disk number
        w.write_all(&0u16.to_le_bytes()).map_err(write_err)?; // internal attrs
        w.write_all(&0u32.to_le_bytes()).map_err(write_err)?; // external attrs
        w.write_all(&m.local_header_offset.to_le_bytes()).map_err(write_err)?;
        w.write_all(&m.name_bytes).map_err(write_err)?;

        cd_size = cd_size
            .checked_add(46)
            .and_then(|v| v.checked_add(u32::from(name_len)))
            .ok_or_else(|| AppError::msg("压缩包目录体积超限"))?;
    }

    let entry_count = u16::try_from(metas.len()).map_err(|_| AppError::msg("文件数量超过 ZIP 上限"))?;
    // End of Central Directory Record (22 bytes)
    w.write_all(&0x0605_4b50u32.to_le_bytes()).map_err(write_err)?;
    w.write_all(&0u16.to_le_bytes()).map_err(write_err)?;
    w.write_all(&0u16.to_le_bytes()).map_err(write_err)?;
    w.write_all(&entry_count.to_le_bytes()).map_err(write_err)?;
    w.write_all(&entry_count.to_le_bytes()).map_err(write_err)?;
    w.write_all(&cd_size.to_le_bytes()).map_err(write_err)?;
    w.write_all(&cd_offset.to_le_bytes()).map_err(write_err)?;
    w.write_all(&0u16.to_le_bytes()).map_err(write_err)?;
    w.flush().map_err(write_err)?;
    Ok(())
}

fn cleanup_old_zips(dir: &Path) {
    let Ok(rd) = fs::read_dir(dir) else {
        return;
    };
    let now = SystemTime::now();
    for entry in rd.flatten() {
        let Ok(meta) = entry.metadata() else { continue };
        let Ok(modified) = meta.modified() else { continue };
        if now.duration_since(modified).unwrap_or_default() > Duration::from_secs(24 * 3600) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

/// 把多个本地文件/目录打包为 ZIP 并直接写入系统剪贴板（CF_HDROP），返回生成的 ZIP 路径。
pub fn zip_files_to_clipboard(paths: &[PathBuf]) -> AppResult<String> {
    let mut entries = Vec::new();
    let mut used = HashSet::new();
    let mut total_bytes = 0u64;
    for p in paths {
        collect_entries(p, "", &mut entries, &mut used, &mut total_bytes)?;
    }
    if entries.is_empty() {
        return Err(AppError::msg("没有找到可打包的有效文件"));
    }

    let dir = std::env::temp_dir().join("clipflow-island-zips");
    let _ = fs::create_dir_all(&dir);
    cleanup_old_zips(&dir);

    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let zip_path = dir.join(format!("ClipFlow_{ts}.zip"));
    write_zip_file(&entries, &zip_path)?;
    platform::clipboard_write(&ClipboardPayload::Files(vec![zip_path.clone()]))?;
    Ok(zip_path.to_string_lossy().into_owned())
}

pub fn reveal_file(app: &AppHandle, path: &Path) -> AppResult<()> {
    if !path.exists() {
        return Err(AppError::msg("文件不存在或已被移动"));
    }
    app.opener()
        .reveal_item_in_dir(path)
        .map_err(|e| AppError::msg(e.to_string()))
}

fn load_rgba_image(path: &Path) -> AppResult<image::RgbaImage> {
    if !path.exists() {
        return Err(AppError::msg("图片文件不存在"));
    }
    let dyn_img = image::open(path).map_err(|_| AppError::msg("暂不支持的图片格式（支持 PNG / JPG / BMP）"))?;
    Ok(dyn_img.to_rgba8())
}

pub fn pin_image_file(app: &AppHandle, path: &Path) -> AppResult<()> {
    let img = load_rgba_image(path)?;
    let monitor = wm::monitor_under_cursor().ok_or_else(|| AppError::msg("没有可用显示器"))?;
    let wa = monitor.work_area;
    let x = wa.x + (wa.width as i32 - img.width() as i32).max(0) / 2;
    let y = wa.y + (wa.height as i32 - img.height() as i32).max(0) / 2;
    pin::create(app, Arc::new(img), (x, y), monitor.scale_factor, None)?;
    Ok(())
}

pub fn ocr_image_file(app: &AppHandle, path: &Path, translate: bool) -> AppResult<()> {
    let img = load_rgba_image(path)?;
    ocr::open_job(app, img, None, translate)
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::read::DeflateDecoder;
    use std::io::Read;

    #[test]
    fn writes_valid_utf8_pkzip_archive() {
        let dir = std::env::temp_dir().join(format!(
            "clipflow_zip_test_{}",
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let f1 = dir.join("会议纪要.txt");
        let f2 = dir.join("tiny.txt");
        let body1 = "ClipFlow 灵动岛文件工作台测试内容 —— ".repeat(40);
        let body2 = "ok";
        fs::write(&f1, &body1).unwrap();
        fs::write(&f2, body2).unwrap();

        let out_zip = dir.join("bundle.zip");
        let mut entries = Vec::new();
        let mut used = HashSet::new();
        let mut total = 0;
        collect_entries(&f1, "", &mut entries, &mut used, &mut total).unwrap();
        collect_entries(&f2, "", &mut entries, &mut used, &mut total).unwrap();
        write_zip_file(&entries, &out_zip).unwrap();

        let bytes = fs::read(&out_zip).unwrap();
        assert_eq!(&bytes[0..4], b"PK\x03\x04");
        // Verify EOCD signature at tail
        assert_eq!(&bytes[bytes.len() - 22..bytes.len() - 18], b"PK\x05\x06");
        // Verify first entry uses UTF-8 flag (0x0800) and DEFLATE (method 8)
        let flags = u16::from_le_bytes([bytes[6], bytes[7]]);
        let method = u16::from_le_bytes([bytes[8], bytes[9]]);
        assert_eq!(flags & 0x0800, 0x0800);
        assert_eq!(method, 8);
        let comp_size = u32::from_le_bytes([bytes[18], bytes[19], bytes[20], bytes[21]]) as usize;
        let name_len = u16::from_le_bytes([bytes[26], bytes[27]]) as usize;
        assert_eq!(std::str::from_utf8(&bytes[30..30 + name_len]).unwrap(), "会议纪要.txt");
        let comp_slice = &bytes[30 + name_len..30 + name_len + comp_size];
        let mut dec = DeflateDecoder::new(comp_slice);
        let mut decoded = String::new();
        dec.read_to_string(&mut decoded).unwrap();
        assert_eq!(decoded, body1);

        let _ = fs::remove_dir_all(&dir);
    }
}
