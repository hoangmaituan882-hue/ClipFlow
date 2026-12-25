//! 灵动岛歌曲封面多源补全与图片规范化。
//!
//! 解决 Windows SMTC 中网易云音乐、QQ 音乐、本地播放器或网页播放器经常不推送封面（或延迟推送）的痛点：
//! 1. 先按图片魔数精准识别真实 MIME，并把超大封面（>160 KB）快速压缩到 ≤256px JPEG，降低 IPC 与内存开销；
//! 2. 当 SMTC 确实没有提供缩略图时，在尊重「离线模式」与代理设置的前提下，后台异步查 iTunes Search API
//!    （中文曲目优先 CN 商店，其余走全球商店）→ Deezer Search API 兜底，按歌名/歌手打分择优下载，
//!    内存缓存最近 64 首，绝不阻塞 SMTC 轮询线程。

use std::collections::HashMap;
use std::io::Cursor;
use std::time::Duration;

use base64::Engine as _;
use parking_lot::Mutex;
use serde::Deserialize;
use tauri::AppHandle;

use crate::net::{self, Purpose};
use crate::state::state;

static ART_CACHE: Mutex<Option<HashMap<String, Option<String>>>> = Mutex::new(None);
static IN_FLIGHT: Mutex<Option<HashMap<String, ()>>> = Mutex::new(None);

/// 按文件头魔数识别图片 MIME（比 WinRT 经常为空的 ContentType 可靠得多）。
pub fn detect_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        return Some("image/jpeg");
    }
    if bytes.len() >= 8 && bytes[..8] == [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A] {
        return Some("image/png");
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if bytes.len() >= 6 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.len() >= 2 && &bytes[..2] == b"BM" {
        return Some("image/bmp");
    }
    None
}

/// 把原始封面字节转为紧凑的 Data URL；若体积偏大（>160 KB），自动缩放到 256×256 JPEG。
pub fn encode_art_data_url(raw: &[u8], hint_mime: &str) -> Option<String> {
    if raw.is_empty() || raw.len() > 6_000_000 {
        return None;
    }
    let detected = detect_image_mime(raw);
    if raw.len() > 160_000 {
        if let Ok(img) = image::load_from_memory(raw) {
            let thumb = img.thumbnail(256, 256).to_rgb8();
            let mut out = Vec::with_capacity(24 * 1024);
            let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 86);
            if enc.encode_image(&thumb).is_ok() && !out.is_empty() {
                return Some(format!(
                    "data:image/jpeg;base64,{}",
                    base64::engine::general_purpose::STANDARD.encode(&out)
                ));
            }
        }
    }
    let mime = detected
        .map(str::to_string)
        .or_else(|| hint_mime.starts_with("image/").then(|| hint_mime.to_string()))
        .unwrap_or_else(|| "image/png".to_string());
    // 若是 BMP，转成 PNG 让所有浏览器视图与 Canvas 取色都稳定兼容
    if mime == "image/bmp" {
        if let Ok(img) = image::load_from_memory(raw) {
            let thumb = img.thumbnail(256, 256);
            let mut out = Cursor::new(Vec::with_capacity(24 * 1024));
            if thumb.write_to(&mut out, image::ImageFormat::Png).is_ok() {
                return Some(format!(
                    "data:image/png;base64,{}",
                    base64::engine::general_purpose::STANDARD.encode(out.into_inner())
                ));
            }
        }
    }
    Some(format!(
        "data:{mime};base64,{}",
        base64::engine::general_purpose::STANDARD.encode(raw)
    ))
}

fn cache_get(key: &str) -> Option<Option<String>> {
    ART_CACHE.lock().as_ref().and_then(|m| m.get(key).cloned())
}

fn cache_put(key: String, val: Option<String>) {
    let mut guard = ART_CACHE.lock();
    let map = guard.get_or_insert_with(HashMap::new);
    if map.len() >= 64 {
        map.clear();
    }
    map.insert(key, val);
}

/// 非阻塞估算封面 Data URL 内存缓存占用的字节数（锁忙时返回 0）。
pub(crate) fn cache_memory_bytes() -> u64 {
    let Some(guard) = ART_CACHE.try_lock() else {
        return 0;
    };
    let Some(map) = guard.as_ref() else {
        return 0;
    };
    let mut bytes = 0u64;
    for (k, v) in map {
        bytes = bytes.saturating_add(k.capacity() as u64);
        if let Some(val) = v {
            bytes = bytes.saturating_add(val.capacity() as u64);
        }
    }
    bytes
}

/// 主动清空封面 Data URL 内存缓存（禁用灵动岛或手动释放内存时调用）。
pub fn clear_cache() {
    if let Some(map) = ART_CACHE.lock().as_mut() {
        map.clear();
        map.shrink_to_fit();
    }
}

fn has_cjk(s: &str) -> bool {
    s.chars().any(|c| ('\u{4E00}'..='\u{9FFF}').contains(&c))
}

/// 清理播放器标题常见杂质（如 `【官方MV】`、` - Single`、`(Live)` 等），提高在线匹配命中率。
pub fn clean_query_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut depth_sq = 0usize;
    let mut depth_cn = 0usize;
    for ch in raw.chars() {
        match ch {
            '[' => depth_sq += 1,
            ']' if depth_sq > 0 => depth_sq -= 1,
            '【' => depth_cn += 1,
            '】' if depth_cn > 0 => depth_cn -= 1,
            _ if depth_sq == 0 && depth_cn == 0 => out.push(ch),
            _ => {}
        }
    }
    let trimmed = out
        .trim()
        .trim_end_matches(" - Single")
        .trim_end_matches(" - EP")
        .trim();
    trimmed.to_string()
}

/// 把 iTunes 返回的 `100x100bb.jpg` 升级为清晰的 `300x300bb.jpg`。
pub fn upgrade_itunes_art_url(url: &str) -> String {
    url.replace("100x100bb", "300x300bb")
        .replace("60x60bb", "300x300bb")
}

#[derive(Deserialize)]
struct ItunesResponse {
    #[serde(default)]
    results: Vec<ItunesItem>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ItunesItem {
    track_name: Option<String>,
    artist_name: Option<String>,
    collection_name: Option<String>,
    artwork_url100: Option<String>,
}

fn pick_best_itunes_art(items: &[ItunesItem], title: &str, artist: &str, album: &str) -> Option<String> {
    let t_low = title.to_lowercase();
    let a_low = artist.to_lowercase();
    let al_low = album.to_lowercase();

    let mut best: Option<(i32, &str)> = None;
    for item in items {
        let Some(url) = item.artwork_url100.as_deref() else {
            continue;
        };
        if url.is_empty() {
            continue;
        }
        let mut score = 1;
        if let Some(tn) = item.track_name.as_deref() {
            let tn_low = tn.to_lowercase();
            if tn_low == t_low {
                score += 6;
            } else if !t_low.is_empty() && (tn_low.contains(&t_low) || t_low.contains(&tn_low)) {
                score += 3;
            }
        }
        if !a_low.is_empty() {
            if let Some(an) = item.artist_name.as_deref() {
                let an_low = an.to_lowercase();
                if an_low == a_low {
                    score += 5;
                } else if an_low.contains(&a_low) || a_low.contains(&an_low) {
                    score += 3;
                }
            }
        }
        if !al_low.is_empty() {
            if let Some(cn) = item.collection_name.as_deref() {
                let cn_low = cn.to_lowercase();
                if cn_low.contains(&al_low) || al_low.contains(&cn_low) {
                    score += 2;
                }
            }
        }
        if best.is_none_or(|(bs, _)| score > bs) {
            best = Some((score, url));
        }
    }
    best.map(|(_, u)| upgrade_itunes_art_url(u))
}

#[derive(Deserialize)]
struct DeezerResponse {
    #[serde(default)]
    data: Vec<DeezerItem>,
}

#[derive(Deserialize)]
struct DeezerItem {
    title: Option<String>,
    artist: Option<DeezerArtist>,
    album: Option<DeezerAlbum>,
}

#[derive(Deserialize)]
struct DeezerArtist {
    name: Option<String>,
}

#[derive(Deserialize)]
struct DeezerAlbum {
    cover_medium: Option<String>,
    cover_big: Option<String>,
}

async fn search_itunes(
    client: &reqwest::Client,
    term: &str,
    country: &str,
    title: &str,
    artist: &str,
    album: &str,
) -> Option<String> {
    let resp = client
        .get("https://itunes.apple.com/search")
        .query(&[
            ("term", term),
            ("entity", "song"),
            ("limit", "6"),
            ("country", country),
        ])
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let parsed: ItunesResponse = resp.json().await.ok()?;
    pick_best_itunes_art(&parsed.results, title, artist, album)
}

async fn search_deezer(
    client: &reqwest::Client,
    term: &str,
    title: &str,
    artist: &str,
) -> Option<String> {
    let resp = client
        .get("https://api.deezer.com/search")
        .query(&[("q", term), ("limit", "5")])
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let parsed: DeezerResponse = resp.json().await.ok()?;
    let t_low = title.to_lowercase();
    let a_low = artist.to_lowercase();
    let mut best: Option<(i32, &str)> = None;
    for item in &parsed.data {
        let Some(url) = item
            .album
            .as_ref()
            .and_then(|al| al.cover_medium.as_deref().or(al.cover_big.as_deref()))
        else {
            continue;
        };
        let mut score = 1;
        if let Some(tn) = item.title.as_deref() {
            let tn_low = tn.to_lowercase();
            if tn_low == t_low {
                score += 5;
            } else if !t_low.is_empty() && (tn_low.contains(&t_low) || t_low.contains(&tn_low)) {
                score += 2;
            }
        }
        if !a_low.is_empty() {
            if let Some(an) = item.artist.as_ref().and_then(|a| a.name.as_deref()) {
                let an_low = an.to_lowercase();
                if an_low.contains(&a_low) || a_low.contains(&an_low) {
                    score += 3;
                }
            }
        }
        if best.is_none_or(|(bs, _)| score > bs) {
            best = Some((score, url));
        }
    }
    best.map(|(_, u)| u.to_string())
}

async fn download_art(client: &reqwest::Client, url: &str) -> Option<String> {
    let resp = client
        .get(url)
        .timeout(Duration::from_secs(6))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let hint = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let bytes = resp.bytes().await.ok()?;
    if bytes.is_empty() || bytes.len() > 2_000_000 {
        return None;
    }
    encode_art_data_url(&bytes, &hint)
}

/// 仅当非离线且灵动岛启用了媒体显示时，才允许向外部封面服务发请求（B1）。
#[inline]
pub(crate) fn can_dispatch_online_artwork(
    offline_mode: bool,
    island_enabled: bool,
    island_show_media: bool,
) -> bool {
    !offline_mode && super::live::should_fetch_media_artwork(island_enabled, island_show_media)
}

#[inline]
fn live_artwork_allowed(app: &AppHandle) -> bool {
    let st = state(app);
    let s = st.settings.read();
    can_dispatch_online_artwork(s.general.offline_mode, s.island.enabled, s.island.show_media)
}

/// 可注入测试的在线封面派发门禁：实时复核授权并按需执行远程拉取回调（B1）。
pub(crate) fn dispatch_fallback_with_guard<A, F>(authorize: A, on_dispatch: F) -> bool
where
    A: Fn() -> bool,
    F: FnOnce(),
{
    if !authorize() {
        return false;
    }
    on_dispatch();
    true
}

/// 异步触发在线封面补全：缓存命中直接回填，否则后台查询 iTunes → Deezer 并写回当前曲目。
pub fn fetch_fallback_async(
    app: &AppHandle,
    art_key: String,
    title: String,
    artist: String,
    album: String,
) {
    if !live_artwork_allowed(app) {
        return;
    }
    let clean_title = clean_query_text(&title);
    let clean_artist = clean_query_text(&artist);
    if clean_title.is_empty() {
        return;
    }
    let cache_key = format!(
        "{}|{}|{}",
        clean_title.to_lowercase(),
        clean_artist.to_lowercase(),
        album.trim().to_lowercase()
    );
    if let Some(cached) = cache_get(&cache_key) {
        if let Some(data_url) = cached {
            super::live::apply_fallback_art(app, &art_key, data_url);
        }
        return;
    }
    if !live_artwork_allowed(app) {
        return;
    }
    {
        let mut guard = IN_FLIGHT.lock();
        let set = guard.get_or_insert_with(HashMap::new);
        if set.contains_key(&cache_key) {
            return;
        }
        set.insert(cache_key.clone(), ());
    }

    let app_handle = app.clone();
    let mut spawned = false;
    let _ = dispatch_fallback_with_guard(
        || live_artwork_allowed(app),
        || {
            spawned = true;
            let app_handle = app_handle.clone();
            let cache_key = cache_key.clone();
            let art_key = art_key.clone();
            let clean_title = clean_title.clone();
            let clean_artist = clean_artist.clone();
            let album = album.clone();
            tauri::async_runtime::spawn(async move {
                let result = if !live_artwork_allowed(&app_handle) {
                    None
                } else {
                    async {
                        let client = net::client(&app_handle, Purpose::Update);
                        let term = if clean_artist.is_empty() {
                            clean_title.clone()
                        } else {
                            format!("{clean_title} {clean_artist}")
                        };
                        let primary_country = if has_cjk(&term) { "CN" } else { "US" };
                        let secondary_country = if primary_country == "CN" { "HK" } else { "JP" };

                        if !live_artwork_allowed(&app_handle) {
                            return None;
                        }
                        let mut url = search_itunes(&client, &term, primary_country, &clean_title, &clean_artist, &album).await;
                        if url.is_none() && live_artwork_allowed(&app_handle) {
                            url = search_itunes(&client, &term, secondary_country, &clean_title, &clean_artist, &album).await;
                        }
                        if url.is_none() && !clean_artist.is_empty() && live_artwork_allowed(&app_handle) {
                            url = search_itunes(&client, &clean_title, primary_country, &clean_title, &clean_artist, &album).await;
                        }
                        if url.is_none() && live_artwork_allowed(&app_handle) {
                            url = search_deezer(&client, &term, &clean_title, &clean_artist).await;
                        }
                        let art_url = url?;
                        if !live_artwork_allowed(&app_handle) {
                            return None;
                        }
                        download_art(&client, &art_url).await
                    }
                    .await
                };

                if result.is_some() || live_artwork_allowed(&app_handle) {
                    cache_put(cache_key.clone(), result.clone());
                }
                if let Some(map) = IN_FLIGHT.lock().as_mut() {
                    map.remove(&cache_key);
                }
                if let Some(data_url) = result {
                    super::live::apply_fallback_art(&app_handle, &art_key, data_url);
                }
            });
        },
    );
    if !spawned {
        if let Some(map) = IN_FLIGHT.lock().as_mut() {
            map.remove(&cache_key);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_magic_bytes_and_cleans_track_queries() {
        assert_eq!(detect_image_mime(&[0xFF, 0xD8, 0xFF, 0xE0]), Some("image/jpeg"));
        assert_eq!(
            detect_image_mime(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00]),
            Some("image/png")
        );
        assert_eq!(
            detect_image_mime(b"RIFF\x12\x00\x00\x00WEBP"),
            Some("image/webp")
        );
        assert_eq!(detect_image_mime(&[1, 2, 3]), None);

        assert_eq!(clean_query_text("兰亭序 【官方MV】 - Single"), "兰亭序");
        assert_eq!(clean_query_text("Blinding Lights [Official Audio]"), "Blinding Lights");
        assert_eq!(
            upgrade_itunes_art_url("https://is1.mzstatic.com/image/thumb/100x100bb.jpg"),
            "https://is1.mzstatic.com/image/thumb/300x300bb.jpg"
        );
    }

    #[test]
    fn scores_matching_itunes_artwork_over_unrelated_first_hit() {
        let items = vec![
            ItunesItem {
                track_name: Some("Random Remix".into()),
                artist_name: Some("Other".into()),
                collection_name: None,
                artwork_url100: Some("https://cdn/wrong/100x100bb.jpg".into()),
            },
            ItunesItem {
                track_name: Some("兰亭序".into()),
                artist_name: Some("周杰伦".into()),
                collection_name: Some("魔杰座".into()),
                artwork_url100: Some("https://cdn/jay/100x100bb.jpg".into()),
            },
        ];
        assert_eq!(
            pick_best_itunes_art(&items, "兰亭序", "周杰伦", "魔杰座").as_deref(),
            Some("https://cdn/jay/300x300bb.jpg")
        );
    }

    #[test]
    fn online_artwork_dispatch_blocks_when_island_disabled_or_revoked_midflight() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        let http_dispatches = AtomicUsize::new(0);
        let island_enabled = AtomicBool::new(false);
        let island_show_media = AtomicBool::new(true);
        let offline = AtomicBool::new(false);

        let authorize = || {
            can_dispatch_online_artwork(
                offline.load(Ordering::SeqCst),
                island_enabled.load(Ordering::SeqCst),
                island_show_media.load(Ordering::SeqCst),
            )
        };

        // 1. 灵动岛关闭（仅开 Pulse 本地媒体轨）：0 次外网派发（B1）
        assert!(!dispatch_fallback_with_guard(authorize, || {
            http_dispatches.fetch_add(1, Ordering::SeqCst);
        }));
        assert_eq!(http_dispatches.load(Ordering::SeqCst), 0);

        // 2. 灵动岛开启但关闭媒体显示：0 次外网派发
        island_enabled.store(true, Ordering::SeqCst);
        island_show_media.store(false, Ordering::SeqCst);
        assert!(!dispatch_fallback_with_guard(authorize, || {
            http_dispatches.fetch_add(1, Ordering::SeqCst);
        }));
        assert_eq!(http_dispatches.load(Ordering::SeqCst), 0);

        // 3. 开启媒体显示但离线模式：0 次外网派发
        island_show_media.store(true, Ordering::SeqCst);
        offline.store(true, Ordering::SeqCst);
        assert!(!dispatch_fallback_with_guard(authorize, || {
            http_dispatches.fetch_add(1, Ordering::SeqCst);
        }));
        assert_eq!(http_dispatches.load(Ordering::SeqCst), 0);

        // 4. 在线且双开时允许派发；随后中途关岛立即阻止下一阶段派发
        offline.store(false, Ordering::SeqCst);
        assert!(dispatch_fallback_with_guard(authorize, || {
            http_dispatches.fetch_add(1, Ordering::SeqCst);
        }));
        assert_eq!(http_dispatches.load(Ordering::SeqCst), 1);

        island_enabled.store(false, Ordering::SeqCst);
        assert!(!dispatch_fallback_with_guard(authorize, || {
            http_dispatches.fetch_add(1, Ordering::SeqCst);
        }));
        assert_eq!(http_dispatches.load(Ordering::SeqCst), 1);
    }
}
