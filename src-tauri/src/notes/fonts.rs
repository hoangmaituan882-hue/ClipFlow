//! 离线内置便签手写字体按需读盘协议（`appfont:`）。
//!
//! 12 份中文字体总计 ~53 MiB，若放在 `public/fonts/` 会被 Tauri 全部内嵌进可执行文件映像
//! （导致 `.exe` 膨胀至 76+ MB 且主进程冷启动常驻映射）。改为随安装包放入外部 `resources/fonts/`
//! 目录，按需经 `appfont:` 协议从磁盘读取，Rust 侧 +0 MB 常驻内存，前端由 WebView2 自身缓存。

use std::path::PathBuf;

use tauri::http::{header, Request, Response, StatusCode};
use tauri::{Manager, Runtime, UriSchemeContext, UriSchemeResponder};

use crate::paths;
use crate::state::AppState;

pub const SCHEME: &str = "appfont";

/// 校验请求字体文件名：仅允许单层安全 ASCII 文件名且后缀为 `.woff2`，彻底杜绝路径穿越。
pub(crate) fn sanitize_font_filename(raw: &str) -> Option<&str> {
    let trimmed = raw.trim_start_matches('/');
    if trimmed.is_empty()
        || trimmed.len() > 128
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || !trimmed.ends_with(".woff2")
    {
        return None;
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return None;
    }
    Some(trimmed)
}

fn resolve_font_path(state: &AppState, filename: &str) -> Option<PathBuf> {
    if let Some(dir) = state.paths.resource("fonts") {
        let p = dir.join(filename);
        if p.is_file() {
            return Some(p);
        }
    }
    if let Some(dir) = paths::portable_dir() {
        let p = dir.join("fonts").join(filename);
        if p.is_file() {
            return Some(p);
        }
    }
    if let Some(exe_dir) = std::env::current_exe()
        .ok()
        .and_then(|e| e.parent().map(PathBuf::from))
    {
        let p = exe_dir.join("fonts").join(filename);
        if p.is_file() {
            return Some(p);
        }
    }
    let dev_p = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("resources")
        .join("fonts")
        .join(filename);
    dev_p.is_file().then_some(dev_p)
}

fn respond(status: StatusCode, mime: &str, body: Vec<u8>) -> Response<Vec<u8>> {
    let mut response = Response::new(body);
    *response.status_mut() = status;
    let headers = response.headers_mut();
    if let Ok(v) = mime.parse() {
        headers.insert(header::CONTENT_TYPE, v);
    }
    if let Ok(v) = "*".parse() {
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, v);
    }
    if status == StatusCode::OK {
        if let Ok(v) = "public, max-age=31536000, immutable".parse() {
            headers.insert(header::CACHE_CONTROL, v);
        }
    }
    response
}

pub fn handle<R: Runtime>(
    ctx: UriSchemeContext<'_, R>,
    request: Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    let app = ctx.app_handle().clone();
    let raw = request.uri().path().to_string();
    std::thread::spawn(move || {
        let Some(filename) = sanitize_font_filename(&raw) else {
            responder.respond(respond(StatusCode::BAD_REQUEST, "text/plain", b"invalid font".to_vec()));
            return;
        };
        let state = app.state::<AppState>();
        let Some(path) = resolve_font_path(&state, filename) else {
            responder.respond(respond(StatusCode::NOT_FOUND, "text/plain", b"not found".to_vec()));
            return;
        };
        match std::fs::read(&path) {
            Ok(bytes) => responder.respond(respond(StatusCode::OK, "font/woff2", bytes)),
            Err(_) => responder.respond(respond(
                StatusCode::INTERNAL_SERVER_ERROR,
                "text/plain",
                b"read failed".to_vec(),
            )),
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_font_filenames_strictly() {
        assert_eq!(sanitize_font_filename("/Yozai-Regular.woff2"), Some("Yozai-Regular.woff2"));
        assert_eq!(sanitize_font_filename("ClawdMono-VF.woff2"), Some("ClawdMono-VF.woff2"));
        assert_eq!(sanitize_font_filename("/../secret.woff2"), None);
        assert_eq!(sanitize_font_filename("/sub/Yozai.woff2"), None);
        assert_eq!(sanitize_font_filename("/Yozai.ttf"), None);
        assert_eq!(sanitize_font_filename(""), None);
    }
}
