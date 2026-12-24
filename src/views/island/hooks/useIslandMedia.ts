// 灵动岛媒体领域控制器：媒体快照订阅、专辑封面主题色提取、按需 LRCLIB 歌词拉取与播控。

import { useCallback, useEffect, useState } from 'react';

import { useEvent } from '@/lib/events';
import { island } from '@/lib/ipc/workspace';
import type { LyricsData, MediaSnapshot } from '@/lib/types';

import { extractAlbumAccent } from '../albumColor';
import type { MediaAction } from '../IslandLive';

export interface UseIslandMediaOptions {
  showMedia: boolean;
  lyricPillOn: boolean;
}

export function useIslandMedia({ showMedia, lyricPillOn }: UseIslandMediaOptions) {
  const [media, setMedia] = useState<MediaSnapshot | null>(null);
  const [artUrl, setArtUrl] = useState<string | null>(null);
  const [albumAccent, setAlbumAccent] = useState('#ff4560');
  const [lyrics, setLyrics] = useState<LyricsData | null>(null);
  const [lyricsLoading, setLyricsLoading] = useState(false);
  const [lyricsOpen, setLyricsOpen] = useState(false);

  useEffect(() => {
    void island
      .mediaGet()
      .then((snap) => {
        if (snap) setMedia(snap);
      })
      .catch(() => undefined);
  }, []);

  useEvent('island-media', (snap) => setMedia(snap));

  // 仅曲目封面标识变化时拉一次封面并提取点缀色
  const artKey = showMedia && media?.active && media.hasArt ? media.artKey : '';
  useEffect(() => {
    if (!artKey) {
      setArtUrl(null);
      setAlbumAccent('#ff4560');
      return;
    }
    let cancelled = false;
    void island
      .mediaArt()
      .then((url) => {
        if (cancelled) return;
        setArtUrl(url);
        return extractAlbumAccent(url);
      })
      .then((accent) => {
        if (!cancelled && accent) setAlbumAccent(accent);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [artKey]);

  // 仅在启用收起态歌词胶囊（且正在播放）或手动展开歌词栏时按曲目拉取 LRCLIB 同步歌词
  const trackKey =
    showMedia && media?.active && media.title.trim()
      ? `${media.title}|${media.artist}|${media.album}|${Math.round(media.durationMs / 1000)}`
      : '';
  const wantLyrics = Boolean(trackKey && ((lyricPillOn && media?.playing) || lyricsOpen));
  useEffect(() => {
    if (!trackKey) {
      setLyrics(null);
      setLyricsLoading(false);
      setLyricsOpen(false);
      return;
    }
    if (!wantLyrics) return;
    let cancelled = false;
    setLyricsLoading(true);
    void island
      .lyricsGet(media?.title ?? '', media?.artist ?? '', media?.album ?? '', media?.durationMs ?? 0)
      .then((data) => {
        if (cancelled) return;
        setLyrics(data);
        setLyricsLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setLyrics(null);
        setLyricsLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trackKey, wantLyrics]);

  const handleMediaControl = useCallback((action: MediaAction, positionMs?: number) => {
    if (action === 'toggle') {
      setMedia((m) => (m ? { ...m, playing: !m.playing, updatedAtMs: Date.now() } : m));
    } else if (action === 'seek' && positionMs !== undefined) {
      setMedia((m) => (m ? { ...m, positionMs, updatedAtMs: Date.now() } : m));
    }
    void island.mediaControl(action, positionMs).catch(() => undefined);
  }, []);

  return {
    media,
    artUrl,
    albumAccent,
    lyrics,
    lyricsLoading,
    lyricsOpen,
    setLyricsOpen,
    handleMediaControl,
  };
}
