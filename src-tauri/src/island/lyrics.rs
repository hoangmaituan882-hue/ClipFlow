//! 灵动岛实时歌词获取与 LRC 解析（免费公开源 LRCLIB）。
//!
//! 遵循 ClipFlow 离线与代理设置：离线模式下直接返回 None；同一首歌在内存缓存中最多缓存 64 首，避免重复请求。

use std::collections::HashMap;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::net::{self, Purpose};
use crate::state::state;

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LyricLine {
    pub time_ms: i64,
    pub text: String,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LyricsData {
    pub synced: Vec<LyricLine>,
    pub plain: Option<String>,
    pub instrumental: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LrcLibItem {
    synced_lyrics: Option<String>,
    plain_lyrics: Option<String>,
    #[serde(default)]
    instrumental: bool,
}

static CACHE: Mutex<Option<HashMap<String, Option<LyricsData>>>> = Mutex::new(None);

fn cache_get(key: &str) -> Option<Option<LyricsData>> {
    let guard = CACHE.lock();
    guard.as_ref().and_then(|m| m.get(key).cloned())
}

fn cache_put(key: String, val: Option<LyricsData>) {
    let mut guard = CACHE.lock();
    let map = guard.get_or_insert_with(HashMap::new);
    if map.len() >= 64 {
        map.clear();
    }
    map.insert(key, val);
}

/// 非阻塞估算歌词内存缓存占用的字节数（锁忙时返回 0）。
pub(crate) fn cache_memory_bytes() -> u64 {
    let Some(guard) = CACHE.try_lock() else {
        return 0;
    };
    let Some(map) = guard.as_ref() else {
        return 0;
    };
    let mut bytes = 0u64;
    for (k, v) in map {
        bytes = bytes.saturating_add(k.capacity() as u64);
        if let Some(data) = v {
            bytes = bytes.saturating_add(
                (data.synced.capacity() * std::mem::size_of::<LyricLine>()) as u64,
            );
            for line in &data.synced {
                bytes = bytes.saturating_add(line.text.capacity() as u64);
            }
            if let Some(plain) = &data.plain {
                bytes = bytes.saturating_add(plain.capacity() as u64);
            }
        }
    }
    bytes
}

/// 主动清空歌词内存缓存（禁用灵动岛或手动释放内存时调用）。
pub fn clear_cache() {
    if let Some(map) = CACHE.lock().as_mut() {
        map.clear();
        map.shrink_to_fit();
    }
}

/// 解析标准 LRC 文本，支持 `[mm:ss.xx]`、`[mm:ss.xxx]` 与同行多时间戳。
pub fn parse_lrc(raw: &str) -> Vec<LyricLine> {
    let mut out = Vec::new();
    for line in raw.lines() {
        let mut rest = line.trim();
        if rest.is_empty() {
            continue;
        }
        let mut stamps = Vec::new();
        while rest.starts_with('[') {
            let Some(end) = rest.find(']') else { break };
            let tag = &rest[1..end];
            if let Some(ms) = parse_stamp(tag) {
                stamps.push(ms);
                rest = &rest[end + 1..];
            } else {
                // 元信息标签如 [ar:...] / [ti:...]，整行跳过
                if stamps.is_empty() {
                    rest = "";
                }
                break;
            }
        }
        let text = rest.trim();
        if stamps.is_empty() || text.is_empty() {
            continue;
        }
        for ms in stamps {
            out.push(LyricLine {
                time_ms: ms,
                text: text.to_string(),
            });
        }
    }
    out.sort_by_key(|l| l.time_ms);
    out
}

fn parse_stamp(tag: &str) -> Option<i64> {
    let (m_str, sec_part) = tag.split_once(':')?;
    let mins: i64 = m_str.trim().parse().ok()?;
    let (s_str, frac_str) = match sec_part.split_once('.') {
        Some((s, f)) => (s, f),
        None => (sec_part, "0"),
    };
    let secs: i64 = s_str.trim().parse().ok()?;
    if !(0..60).contains(&secs) || mins < 0 {
        return None;
    }
    let f = frac_str.trim();
    let millis: i64 = match f.len() {
        0 => 0,
        1 => f.parse::<i64>().ok()? * 100,
        2 => f.parse::<i64>().ok()? * 10,
        _ => f.get(..3)?.parse::<i64>().ok()?,
    };
    Some(mins * 60_000 + secs * 1000 + millis)
}

fn from_item(item: LrcLibItem) -> Option<LyricsData> {
    let synced = item
        .synced_lyrics
        .as_deref()
        .map(parse_lrc)
        .unwrap_or_default();
    let plain = item
        .plain_lyrics
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if synced.is_empty() && plain.is_none() && !item.instrumental {
        return None;
    }
    Some(LyricsData {
        synced,
        plain,
        instrumental: item.instrumental,
    })
}

/// 按曲目名、歌手与时长从 LRCLIB 获取同步歌词（带内存缓存与搜索兜底）。
pub async fn fetch(
    app: &AppHandle,
    track: &str,
    artist: &str,
    album: &str,
    duration_ms: i64,
) -> Option<LyricsData> {
    let track = track.trim();
    if track.is_empty() {
        return None;
    }
    {
        let st = state(app);
        if st.settings.read().general.offline_mode {
            return None;
        }
    }
    let artist = artist.trim();
    let album = album.trim();
    let cache_key = format!("{}|{}|{}", track.to_lowercase(), artist.to_lowercase(), duration_ms / 2000);
    if let Some(hit) = cache_get(&cache_key) {
        return hit;
    }

    let client = net::client(app, Purpose::Update);
    let mut found: Option<LyricsData> = None;

    // 1. 精确匹配 /api/get（有歌手名时优先，命中率与同步精度最高）
    if !artist.is_empty() {
        let mut params: Vec<(&str, String)> = vec![
            ("track_name", track.to_string()),
            ("artist_name", artist.to_string()),
        ];
        if !album.is_empty() {
            params.push(("album_name", album.to_string()));
        }
        if duration_ms > 5_000 {
            params.push(("duration", (duration_ms / 1000).to_string()));
        }
        if let Ok(resp) = client
            .get("https://lrclib.net/api/get")
            .query(&params)
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(item) = resp.json::<LrcLibItem>().await {
                    found = from_item(item);
                }
            }
        }
    }

    // 2. 兜底搜索 /api/search（处理歌名带后缀如 "(Remastered)" 或浏览器视频标题）
    if found.is_none() {
        let q = if artist.is_empty() {
            track.to_string()
        } else {
            format!("{track} {artist}")
        };
        if let Ok(resp) = client
            .get("https://lrclib.net/api/search")
            .query(&[("q", q)])
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(items) = resp.json::<Vec<LrcLibItem>>().await {
                    // 优先挑带同步时间戳的条目
                    found = items
                        .into_iter()
                        .filter_map(from_item)
                        .max_by_key(|d| (!d.synced.is_empty(), d.synced.len()));
                }
            }
        }
    }

    cache_put(cache_key, found.clone());
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_synced_lrc_including_multi_timestamps_and_ignores_meta() {
        let sample = "\
[ti:Paper Sky]
[ar:Lumen Coast]
[00:12.34]we fold the summer light
[00:15.5][01:02.125]into paper birds tonight
[00:19.00]
";
        let lines = parse_lrc(sample);
        assert_eq!(lines.len(), 3);
        assert_eq!(lines[0].time_ms, 12_340);
        assert_eq!(lines[0].text, "we fold the summer light");
        assert_eq!(lines[1].time_ms, 15_500);
        assert_eq!(lines[2].time_ms, 62_125);
        assert_eq!(lines[2].text, "into paper birds tonight");
    }
}
