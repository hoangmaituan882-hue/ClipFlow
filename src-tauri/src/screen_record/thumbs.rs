//! 屏幕时间 420px 缩略图磁盘缓存 + `srthumb:` 异步自定义协议（零常驻内存）。
//!
//! 设计目标：
//! - **+0 MB 常驻内存**：缩略图全部缓存在 `<data_dir>/cache/sr_thumbs/<id>_r<rev>.webp`，Rust 进程不保留内存缓存；
//! - **峰值内存受控**：历史旧帧首次按需生成缩略图时，经 `DecodeLimiter` 最多并发解码 2 张原图，编码完立刻释放；
//! - **脱敏与重压强一致**：缓存键绑定数据库 `sr_frames.file_rev`，校验 `sr_apps.privacy_mode = 'capture'`，
//!   敏感涂黑或重压后旧版缩略图自动失效并立刻写入新版缩略图，绝不泄漏脱敏前像素；
//! - **零额外 I/O**：抓帧、脱敏、压缩时原图 `RgbaImage` 已在内存中，顺手直接写出 420px 缩略图。

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use image::RgbaImage;
use parking_lot::{Condvar, Mutex};
use rusqlite::OptionalExtension;
use tauri::http::{header, Request, Response, StatusCode};
use tauri::{Manager, Runtime, UriSchemeContext, UriSchemeResponder};

use crate::paths::AppPaths;
use crate::screen_record::{dedupe, storage_stats};
use crate::state::AppState;

pub const SCHEME: &str = "srthumb";

/// 历史旧帧首次懒生成缩略图时的最大并发解码数，控制峰值瞬时内存 < 40 MB。
const MAX_DECODE_CONCURRENCY: usize = 2;

struct DecodeLimiter {
    active: Mutex<usize>,
    cv: Condvar,
}

struct DecodePermit<'a>(&'a DecodeLimiter);

impl Drop for DecodePermit<'_> {
    fn drop(&mut self) {
        let mut active = self.0.active.lock();
        *active = active.saturating_sub(1);
        self.0.cv.notify_one();
    }
}

impl DecodeLimiter {
    fn acquire(&self) -> DecodePermit<'_> {
        let mut active = self.active.lock();
        while *active >= MAX_DECODE_CONCURRENCY {
            self.cv.wait(&mut active);
        }
        *active += 1;
        DecodePermit(self)
    }
}

fn decode_limiter() -> &'static DecodeLimiter {
    static LIMITER: OnceLock<DecodeLimiter> = OnceLock::new();
    LIMITER.get_or_init(|| DecodeLimiter {
        active: Mutex::new(0),
        cv: Condvar::new(),
    })
}

pub fn thumbs_dir(paths: &AppPaths) -> PathBuf {
    paths.root().join("cache").join("sr_thumbs")
}

pub fn thumb_file_path(paths: &AppPaths, frame_id: i64, file_rev: i64) -> PathBuf {
    thumb_file_path_for_tier(paths, frame_id, file_rev, false)
}

pub fn thumb_file_path_for_tier(
    paths: &AppPaths,
    frame_id: i64,
    file_rev: i64,
    hd: bool,
) -> PathBuf {
    let rev = file_rev.max(1);
    if hd {
        thumbs_dir(paths).join(format!("{frame_id}_r{rev}_w760.webp"))
    } else {
        thumbs_dir(paths).join(format!("{frame_id}_r{rev}.webp"))
    }
}

fn write_atomic_bytes(dst: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp_name = format!(
        ".tmp-{}-{}.webp",
        dst.file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("thumb"),
        uuid::Uuid::new_v4().simple()
    );
    let tmp_path = dst.with_file_name(tmp_name);
    let write_res = std::fs::write(&tmp_path, bytes);
    if let Err(err) = write_res {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(err);
    }
    if let Err(err) = std::fs::rename(&tmp_path, dst) {
        // Windows 下若并发线程刚好先写出了目标文件，直接清理临时文件并视为成功
        let _ = std::fs::remove_file(&tmp_path);
        if dst.is_file() {
            return Ok(());
        }
        return Err(err);
    }
    Ok(())
}

/// 删除某帧除 `keep_rev` 外的所有旧版缩略图（含 420px 与 `_w760` 两档，防止脱敏或压缩后残留旧图文件）。
/// 当 `keep_rev <= 32` 时直接按文件名定点删除（O(rev) 次系统调用，避免每次懒加载 `_w760` 都全目录 `read_dir` 扫盘）。
fn remove_stale_revs(paths: &AppPaths, frame_id: i64, keep_rev: Option<i64>) {
    if let Some(keep) = keep_rev {
        let k = keep.max(1);
        if k <= 32 {
            for r in 1..k {
                for hd in [false, true] {
                    let p = thumb_file_path_for_tier(paths, frame_id, r, hd);
                    let _ = std::fs::remove_file(p);
                }
            }
            return;
        }
    }
    let dir = thumbs_dir(paths);
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return;
    };
    let prefix = format!("{frame_id}_r");
    let keep_std = keep_rev.map(|r| format!("{frame_id}_r{}.webp", r.max(1)));
    let keep_hd = keep_rev.map(|r| format!("{frame_id}_r{}_w760.webp", r.max(1)));
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if !name_str.starts_with(&prefix) || !name_str.ends_with(".webp") {
            continue;
        }
        if keep_std.as_deref() == Some(name_str) || keep_hd.as_deref() == Some(name_str) {
            continue;
        }
        let _ = std::fs::remove_file(entry.path());
    }
}

/// 趁 `RgbaImage` 已在内存中直接编码并写出 420px 缩略图，同时清理旧版本缩略图。
pub fn write_thumb_from_rgba(paths: &AppPaths, frame_id: i64, file_rev: i64, img: &RgbaImage) {
    let rev = file_rev.max(1);
    let Ok(bytes) = dedupe::encode_frame_thumbnail(img) else {
        return;
    };
    let dst = thumb_file_path(paths, frame_id, rev);
    if write_atomic_bytes(&dst, &bytes).is_ok() && rev > 1 {
        remove_stale_revs(paths, frame_id, Some(rev));
    }
}

/// 若当前版本缩略图尚未落盘，则借内存中已有图像顺手写出。
pub fn write_thumb_if_missing(paths: &AppPaths, frame_id: i64, file_rev: i64, img: &RgbaImage) {
    let rev = file_rev.max(1);
    let dst = thumb_file_path(paths, frame_id, rev);
    if !dst.is_file() {
        write_thumb_from_rgba(paths, frame_id, rev, img);
    }
}

/// 帧目录迁移时像素未变、仅 `file_rev` 递增：直接重命名已有缩略图（含 420px 与 `_w760`），避免重新解码。
pub fn rename_thumb_rev(paths: &AppPaths, frame_id: i64, old_rev: i64, new_rev: i64) {
    for hd in [false, true] {
        let src = thumb_file_path_for_tier(paths, frame_id, old_rev, hd);
        let dst = thumb_file_path_for_tier(paths, frame_id, new_rev, hd);
        if src == dst || !src.is_file() {
            continue;
        }
        if std::fs::rename(&src, &dst).is_err() {
            let _ = std::fs::remove_file(&src);
        }
    }
}

/// 删除单帧对应的全部版本缩略图。
pub fn remove_thumbs_for_frame(paths: &AppPaths, frame_id: i64) {
    remove_stale_revs(paths, frame_id, None);
}

/// 批量删除多帧对应的缩略图（如清空单个应用的截图时调用）。
pub fn remove_thumbs_for_frames(paths: &AppPaths, frame_ids: &[i64]) {
    if frame_ids.is_empty() {
        return;
    }
    let id_set: std::collections::HashSet<i64> = frame_ids.iter().copied().collect();
    let dir = thumbs_dir(paths);
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if let Some((id, _, _)) = parse_thumb_key(name_str) {
            if id_set.contains(&id) {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
}

/// 统计缩略图缓存目录当前占用的磁盘字节数。
pub fn thumbs_cache_bytes(paths: &AppPaths) -> u64 {
    let dir = thumbs_dir(paths);
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return 0;
    };
    let mut total = 0u64;
    for entry in entries.flatten() {
        if let Ok(meta) = entry.metadata() {
            if meta.is_file() {
                total = total.saturating_add(meta.len());
            }
        }
    }
    total
}

/// 清空全部缩略图缓存（不影响任何原图与 OCR 索引，后续浏览按需再生）。
pub fn clear_all_thumbs(paths: &AppPaths) -> (u64, usize) {
    let dir = thumbs_dir(paths);
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return (0, 0);
    };
    let mut freed = 0u64;
    let mut failed = 0usize;
    for entry in entries.flatten() {
        let p = entry.path();
        let sz = entry.metadata().map(|m| m.len()).unwrap_or(0);
        let res = if p.is_dir() {
            std::fs::remove_dir_all(&p)
        } else {
            std::fs::remove_file(&p)
        };
        if res.is_ok() {
            freed = freed.saturating_add(sz);
        } else {
            failed += 1;
        }
    }
    (freed, failed)
}

/// 严格解析 URL 路径段：支持 `<id>_r<rev>`、`<id>_r<rev>_w760`（白名单仅允许默认 420px 与 760px 两档）、
/// `<id>` 及其 `.webp` 后缀，拒绝任意路径穿越或非白名单尺寸，防止缓存膨胀。
pub(crate) fn parse_thumb_key(raw: &str) -> Option<(i64, Option<i64>, bool)> {
    let trimmed = raw.trim_matches('/');
    let stem = trimmed.strip_suffix(".webp").unwrap_or(trimmed);
    if stem.is_empty() || stem.contains('/') || stem.contains('\\') || stem.contains("..") {
        return None;
    }
    let (base, hd) = if let Some(b) = stem.strip_suffix("_w760") {
        (b, true)
    } else {
        (stem, false)
    };
    if let Some((id_str, rev_str)) = base.split_once("_r") {
        let id: i64 = id_str.parse().ok()?;
        let rev: i64 = rev_str.parse().ok()?;
        if id > 0 && rev >= 1 {
            return Some((id, Some(rev), hd));
        }
        return None;
    }
    let id: i64 = base.parse().ok()?;
    (id > 0).then_some((id, None, hd))
}

fn respond(
    status: StatusCode,
    mime: &str,
    cache_control: &str,
    body: Vec<u8>,
) -> Response<Vec<u8>> {
    let mut response = Response::new(body);
    *response.status_mut() = status;
    let headers = response.headers_mut();
    if let Ok(v) = mime.parse() {
        headers.insert(header::CONTENT_TYPE, v);
    }
    if let Ok(v) = "*".parse() {
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, v);
    }
    if let Ok(v) = cache_control.parse() {
        headers.insert(header::CACHE_CONTROL, v);
    }
    response
}

fn serve_thumb_request(state: &AppState, path_str: &str) -> Response<Vec<u8>> {
    let Some((frame_id, requested_rev, hd)) = parse_thumb_key(path_str) else {
        return respond(StatusCode::BAD_REQUEST, "text/plain", "no-store", b"bad key".to_vec());
    };

    let row: Option<(String, i64, String)> = state
        .db
        .with(|c| {
            Ok(c.query_row(
                "SELECT f.rel_path, COALESCE(f.file_rev, 1), COALESCE(a.privacy_mode, 'ignore')
                 FROM sr_frames f
                 JOIN sr_apps a ON a.id = f.app_id
                 WHERE f.id = ?1",
                [frame_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?)
        })
        .unwrap_or(None);

    let Some((rel_path, db_rev, privacy_mode)) = row else {
        return respond(StatusCode::NOT_FOUND, "text/plain", "no-store", b"not found".to_vec());
    };
    if privacy_mode != "capture" {
        return respond(StatusCode::FORBIDDEN, "text/plain", "no-store", b"forbidden".to_vec());
    }

    let actual_rev = db_rev.max(1);
    let cache_header = if requested_rev == Some(actual_rev) {
        "public, max-age=31536000, immutable"
    } else {
        "no-store"
    };

    let cache_path = thumb_file_path_for_tier(&state.paths, frame_id, actual_rev, hd);
    if let Ok(bytes) = std::fs::read(&cache_path) {
        if !bytes.is_empty() {
            return respond(StatusCode::OK, "image/webp", cache_header, bytes);
        }
    }

    // 缓存未命中：获取有限并发解码槽，避免首次打开历史页面时同时解码几十张 2K/4K 原图撑爆内存
    let _permit = decode_limiter().acquire();
    if let Ok(bytes) = std::fs::read(&cache_path) {
        if !bytes.is_empty() {
            return respond(StatusCode::OK, "image/webp", cache_header, bytes);
        }
    }

    let cfg = state.screen_record_settings();
    let abs = storage_stats::resolve_frame_abs_path(&state.paths, &cfg, &rel_path);
    if !abs.is_file() {
        return respond(StatusCode::NOT_FOUND, "text/plain", "no-store", b"missing file".to_vec());
    }

    let Ok(dyn_img) = image::open(&abs) else {
        return respond(
            StatusCode::INTERNAL_SERVER_ERROR,
            "text/plain",
            "no-store",
            b"decode failed".to_vec(),
        );
    };
    let rgba = dyn_img.to_rgba8();
    let encoded = match if hd {
        dedupe::encode_frame_thumbnail_hd(&rgba)
    } else {
        dedupe::encode_frame_thumbnail(&rgba)
    } {
        Ok(b) => b,
        Err(_) => {
            return respond(
                StatusCode::INTERNAL_SERVER_ERROR,
                "text/plain",
                "no-store",
                b"encode failed".to_vec(),
            );
        }
    };
    drop(rgba);
    drop(dyn_img);

    // 落盘前复核数据库状态（闭合解码耗时窗口的 TOCTOU 竞态）：
    // 若该帧期间被删除、取消录屏权限或已完成敏感脱敏（file_rev 递增），绝不把过时/未脱敏缩略图写入磁盘或返回给前端
    let latest: Option<(i64, String)> = state
        .db
        .with(|c| {
            Ok(c.query_row(
                "SELECT COALESCE(f.file_rev, 1), COALESCE(a.privacy_mode, 'ignore')
                 FROM sr_frames f
                 JOIN sr_apps a ON a.id = f.app_id
                 WHERE f.id = ?1",
                [frame_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?)
        })
        .unwrap_or(None);
    let Some((latest_rev, latest_privacy)) = latest else {
        return respond(StatusCode::NOT_FOUND, "text/plain", "no-store", b"not found".to_vec());
    };
    if latest_privacy != "capture" {
        return respond(StatusCode::FORBIDDEN, "text/plain", "no-store", b"forbidden".to_vec());
    }
    let latest_rev = latest_rev.max(1);
    if latest_rev != actual_rev {
        let fresh_path = thumb_file_path_for_tier(&state.paths, frame_id, latest_rev, hd);
        if let Ok(fresh_bytes) = std::fs::read(&fresh_path) {
            if !fresh_bytes.is_empty() {
                return respond(StatusCode::OK, "image/webp", "no-store", fresh_bytes);
            }
        }
        return respond(StatusCode::CONFLICT, "text/plain", "no-store", b"stale rev".to_vec());
    }

    if write_atomic_bytes(&cache_path, &encoded).is_ok() && actual_rev > 1 {
        remove_stale_revs(&state.paths, frame_id, Some(actual_rev));
    }

    respond(StatusCode::OK, "image/webp", cache_header, encoded)
}

/// 缩略图协议常驻工作池线程数：避免高速滚动时为每个请求临时创建 OS 线程（消除数十 MB 瞬时线程栈抖动）。
const THUMB_WORKER_THREADS: usize = 4;
const THUMB_WORKER_STACK_BYTES: usize = 512 * 1024;

type ThumbTask = Box<dyn FnOnce() + Send + 'static>;

struct ThumbWorkerPool {
    queue: Mutex<VecDeque<ThumbTask>>,
    cv: Condvar,
}

impl ThumbWorkerPool {
    fn new(worker_count: usize) -> &'static Self {
        let pool: &'static Self = Box::leak(Box::new(Self {
            queue: Mutex::new(VecDeque::new()),
            cv: Condvar::new(),
        }));
        for idx in 0..worker_count {
            let builder = std::thread::Builder::new()
                .name(format!("sr-thumb-{idx}"))
                .stack_size(THUMB_WORKER_STACK_BYTES);
            let spawn_res = builder.spawn(move || loop {
                // 队列积压时按 LIFO 优先处理最新进入视口的缩略图，同时保证每个请求最终都响应不悬挂
                let task = {
                    let mut q = pool.queue.lock();
                    loop {
                        if let Some(t) = q.pop_back() {
                            break t;
                        }
                        pool.cv.wait(&mut q);
                    }
                };
                task();
            });
            if let Err(err) = spawn_res {
                tracing::warn!("创建缩略图工作线程 sr-thumb-{idx} 失败：{err}");
            }
        }
        pool
    }

    fn execute<F>(&self, task: F)
    where
        F: FnOnce() + Send + 'static,
    {
        let mut q = self.queue.lock();
        q.push_back(Box::new(task));
        self.cv.notify_one();
    }
}

fn thumb_worker_pool() -> &'static ThumbWorkerPool {
    static POOL: OnceLock<&'static ThumbWorkerPool> = OnceLock::new();
    POOL.get_or_init(|| ThumbWorkerPool::new(THUMB_WORKER_THREADS))
}

pub fn handle<R: Runtime>(
    ctx: UriSchemeContext<'_, R>,
    request: Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    let app = ctx.app_handle().clone();
    let path_str = request.uri().path().to_string();
    thumb_worker_pool().execute(move || {
        let state = app.state::<AppState>();
        let response = serve_thumb_request(&state, &path_str);
        responder.respond(response);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    #[test]
    fn parse_thumb_key_validates_strictly() {
        assert_eq!(parse_thumb_key("/42_r3"), Some((42, Some(3), false)));
        assert_eq!(parse_thumb_key("/42_r3.webp"), Some((42, Some(3), false)));
        assert_eq!(parse_thumb_key("/42_r3_w760"), Some((42, Some(3), true)));
        assert_eq!(parse_thumb_key("/42_r3_w760.webp"), Some((42, Some(3), true)));
        assert_eq!(parse_thumb_key("/99"), Some((99, None, false)));
        assert_eq!(parse_thumb_key("/42_r3_w999"), None);
        assert_eq!(parse_thumb_key("/../etc/passwd"), None);
        assert_eq!(parse_thumb_key("/0_r1"), None);
        assert_eq!(parse_thumb_key("/42_r0"), None);
        assert_eq!(parse_thumb_key("/abc_r1"), None);
    }

    #[test]
    fn write_replace_and_clear_thumbs_on_disk() {
        let tmp = std::env::temp_dir().join(format!(
            "clipflow-srthumb-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let paths = AppPaths::for_test(tmp.clone());
        let img = RgbaImage::from_pixel(800, 600, Rgba([80, 120, 200, 255]));

        write_thumb_from_rgba(&paths, 7, 1, &img);
        let r1 = thumb_file_path(&paths, 7, 1);
        assert!(r1.is_file());
        assert!(thumbs_cache_bytes(&paths) > 0);

        // 模拟脱敏/压缩后升级到 rev 2：旧 r1 必须被自动清理
        write_thumb_from_rgba(&paths, 7, 2, &img);
        let r2 = thumb_file_path(&paths, 7, 2);
        assert!(r2.is_file());
        assert!(!r1.exists(), "stale rev 1 thumb must be removed on rev 2 write");

        rename_thumb_rev(&paths, 7, 2, 3);
        let r3 = thumb_file_path(&paths, 7, 3);
        assert!(r3.is_file());
        assert!(!r2.exists());

        remove_thumbs_for_frame(&paths, 7);
        assert!(!r3.exists());
        assert_eq!(thumbs_cache_bytes(&paths), 0);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn thumb_worker_pool_completes_burst_without_dropping_tasks() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        let total = 32usize;
        let done = Arc::new(AtomicUsize::new(0));
        let pair = Arc::new((Mutex::new(false), Condvar::new()));

        for _ in 0..total {
            let done_c = Arc::clone(&done);
            let pair_c = Arc::clone(&pair);
            thumb_worker_pool().execute(move || {
                if done_c.fetch_add(1, Ordering::AcqRel) + 1 == total {
                    let mut finished = pair_c.0.lock();
                    *finished = true;
                    pair_c.1.notify_all();
                }
            });
        }

        let mut finished = pair.0.lock();
        if !*finished {
            let _ = pair
                .1
                .wait_for(&mut finished, std::time::Duration::from_secs(3));
        }
        assert_eq!(done.load(Ordering::Acquire), total);
    }
}
