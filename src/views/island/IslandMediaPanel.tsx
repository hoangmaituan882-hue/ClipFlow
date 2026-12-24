// 灵动岛展开态媒体播放卡片（按需懒加载，收起态/微卡不解析此模块）。
// 封面、歌名/歌手、实时音频声波、可拖拽进度条、播控与同页展宽实时歌词栏。

import './styles/panel-media.css';

import { AnimatePresence, motion } from 'framer-motion';
import { Layers, MonitorSpeaker, Volume1, Volume2, VolumeX } from 'lucide-react';
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { LyricsData, MediaSnapshot } from '@/lib/types';

import {
  activeLyricIndex,
  extrapolatePositionMs,
  formatMediaRemaining,
  formatMediaTime,
  friendlyAppName,
} from './islandData';
import { EqualizerBars, MediaArt, type MediaAction } from './IslandLive';

/** 参考图 1 的圆润双三角快退 / 快进 / 暂停 / 播放字形 */
function TransportPrevIcon() {
  return (
    <svg width="26" height="18" viewBox="0 0 26 18" fill="currentColor" aria-hidden="true">
      <path d="M12.2 2.4c.8-.5 1.8.1 1.8 1v11.2c0 .9-1 1.5-1.8 1L2.6 10c-.7-.4-.7-1.5 0-1.9l9.6-5.7Z" />
      <path d="M23.2 2.4c.8-.5 1.8.1 1.8 1v11.2c0 .9-1 1.5-1.8 1L13.6 10c-.7-.4-.7-1.5 0-1.9l9.6-5.7Z" />
    </svg>
  );
}

function TransportNextIcon() {
  return (
    <svg width="26" height="18" viewBox="0 0 26 18" fill="currentColor" aria-hidden="true">
      <path d="M13.8 2.4c-.8-.5-1.8.1-1.8 1v11.2c0 .9 1 1.5 1.8 1L23.4 10c.7-.4.7-1.5 0-1.9l-9.6-5.7Z" />
      <path d="M2.8 2.4c-.8-.5-1.8.1-1.8 1v11.2c0 .9 1 1.5 1.8 1L12.4 10c.7-.4.7-1.5 0-1.9L2.8 2.4Z" />
    </svg>
  );
}

function TransportPlayPauseIcon({ playing }: { playing: boolean }) {
  if (playing) {
    return (
      <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <rect x="4.5" y="3" width="5.5" height="18" rx="2.2" />
        <rect x="14" y="3" width="5.5" height="18" rx="2.2" />
      </svg>
    );
  }
  return (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M7 4.2c0-1.2 1.3-1.9 2.3-1.3l12.2 7.8c.9.6.9 2 0 2.6L9.3 21.1C8.3 21.7 7 21 7 19.8V4.2Z" />
    </svg>
  );
}

function LyricBubbleIcon({ active }: { active: boolean }) {
  return (
    <svg width="17" height="15" viewBox="0 0 18 16" aria-hidden="true">
      <path
        d="M4 .8h10a3.2 3.2 0 0 1 3.2 3.2v4.6a3.2 3.2 0 0 1-3.2 3.2H8.4L4.6 15l.5-3.2H4A3.2 3.2 0 0 1 .8 8.6V4A3.2 3.2 0 0 1 4 .8z"
        fill={active ? '#fff' : 'none'}
        stroke={active ? '#fff' : 'currentColor'}
        strokeWidth="1.4"
      />
      <circle cx="6.5" cy="5.8" r="1.25" fill={active ? '#000' : 'currentColor'} />
      <circle cx="11.5" cy="5.8" r="1.25" fill={active ? '#000' : 'currentColor'} />
    </svg>
  );
}

export const MediaPanel = memo(function MediaPanel({
  media,
  artUrl,
  accentColor,
  lyrics,
  lyricsLoading,
  lyricsOpen,
  onToggleLyrics,
  volume,
  muted,
  onSetVolume,
  now,
  canCycle,
  heroManaged = false,
  onControl,
  onCycleWidget,
  onInteractingChange,
}: {
  media: MediaSnapshot | null;
  artUrl: string | null;
  accentColor: string;
  lyrics: LyricsData | null;
  lyricsLoading: boolean;
  lyricsOpen: boolean;
  onToggleLyrics: () => void;
  volume?: number;
  muted?: boolean;
  onSetVolume?: (level: number | null, muted: boolean | null) => void;
  now: number;
  canCycle: boolean;
  heroManaged?: boolean;
  onControl: (action: MediaAction, positionMs?: number) => void;
  onCycleWidget: () => void;
  onInteractingChange: (active: boolean) => void;
}) {
  const { t } = useTranslation();
  const trackRef = useRef<HTMLDivElement>(null);
  const volTrackRef = useRef<HTMLDivElement>(null);
  const lyrViewportRef = useRef<HTMLDivElement>(null);
  const lyrListRef = useRef<HTMLOListElement>(null);
  const [scrubMs, setScrubMs] = useState<number | null>(null);
  const [hoverSeek, setHoverSeek] = useState<{ ms: number; pct: number } | null>(null);
  const [volOpen, setVolOpen] = useState(false);
  const [dragVol, setDragVol] = useState<number | null>(null);
  const [lyrViewportH, setLyrViewportH] = useState(136);
  const [lyrShift, setLyrShift] = useState(16);
  // Apple Music 风格滚轮浏览歌词：滚动时短暂脱离当前行，3.2s 后柔滑回到正在唱的那一句
  const [lyricPeekOffset, setLyricPeekOffset] = useState(0);
  const peekResetRef = useRef<number | null>(null);

  useEffect(() => {
    setLyricPeekOffset(0);
  }, [media?.artKey, lyricsOpen]);

  useEffect(() => {
    if (!lyricsOpen) return;
    const el = lyrViewportRef.current;
    if (!el) return;
    const measure = () => {
      if (el.clientHeight > 0) setLyrViewportH(el.clientHeight);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [lyricsOpen]);

  useEffect(
    () => () => {
      if (peekResetRef.current !== null) window.clearTimeout(peekResetRef.current);
    },
    [],
  );

  const livePos = media?.active ? extrapolatePositionMs(media, now) : 0;
  const shownPos = scrubMs ?? livePos;
  const synced = lyrics?.synced ?? [];
  const activeIdx = activeLyricIndex(synced, shownPos);
  const clampedIdx =
    synced.length > 0 ? Math.max(0, Math.min(synced.length - 1, (activeIdx >= 0 ? activeIdx : 0) + lyricPeekOffset)) : -1;

  // 按实际渲染出的 2 行折行歌词高度精准居中，告别单行 ... 截断
  useLayoutEffect(() => {
    if (!lyricsOpen || clampedIdx < 0) return;
    const list = lyrListRef.current;
    const targetLi = list?.children[clampedIdx] as HTMLElement | undefined;
    if (!targetLi) {
      setLyrShift(Math.max(16, Math.round(lyrViewportH * 0.42) - clampedIdx * 28));
      return;
    }
    const center = targetLi.offsetTop + targetLi.offsetHeight / 2;
    setLyrShift(Math.round(lyrViewportH * 0.44 - center));
  }, [lyricsOpen, clampedIdx, lyrViewportH, synced.length]);

  if (!media || !media.active) {
    return (
      <div className="isl-media is-empty">
        <MediaArt artUrl={null} size={46} radius={12} />
        <div className="isl-media__empty-text">
          <div className="isl-media__title">{t('island.noMedia')}</div>
          <div className="isl-media__artist">{t('island.noMediaHint')}</div>
        </div>
      </div>
    );
  }

  const hasDuration = media.durationMs > 0;
  const pct = hasDuration ? Math.max(0, Math.min(1, shownPos / media.durationMs)) : 0;
  const appName = friendlyAppName(media.appId);
  const shownVol = dragVol ?? volume ?? 0.5;
  const volMuted = dragVol === null && Boolean(muted);
  const volPct = Math.round(Math.max(0, Math.min(1, shownVol)) * 100);
  const VolIcon = volMuted || volPct === 0 ? VolumeX : volPct < 48 ? Volume1 : Volume2;

  const handleLyricsWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (synced.length <= 1 || Math.abs(e.deltaY) < 4) return;
    e.stopPropagation();
    const step = e.deltaY > 0 ? 1 : -1;
    const base = activeIdx >= 0 ? activeIdx : 0;
    setLyricPeekOffset((prev) => {
      const next = prev + step;
      return Math.max(-base, Math.min(synced.length - 1 - base, next));
    });
    if (peekResetRef.current !== null) window.clearTimeout(peekResetRef.current);
    peekResetRef.current = window.setTimeout(() => {
      peekResetRef.current = null;
      setLyricPeekOffset(0);
    }, 3200);
  };

  const msFromPointer = (clientX: number): number => {
    const el = trackRef.current;
    if (!el || !hasDuration) return 0;
    const rect = el.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    return Math.round(ratio * media.durationMs);
  };

  const handleTrackDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (!hasDuration) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    onInteractingChange(true);
    setScrubMs(msFromPointer(e.clientX));
  };

  const handleTrackMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!hasDuration) return;
    const el = trackRef.current;
    if (el) {
      const rect = el.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
      const ms = Math.round(ratio * media.durationMs);
      setHoverSeek({ ms, pct: ratio * 100 });
      if (scrubMs !== null) setScrubMs(ms);
    }
  };

  const handleTrackUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (scrubMs === null) return;
    e.stopPropagation();
    const target = msFromPointer(e.clientX);
    setScrubMs(null);
    onInteractingChange(false);
    onControl('seek', target);
  };

  const volFromPointer = (clientX: number): number => {
    const el = volTrackRef.current;
    if (!el) return shownVol;
    const rect = el.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
  };

  return (
    <div
      className={`isl-media${lyricsOpen ? ' is-lyrics' : ''}`}
      style={{ '--media-accent': accentColor } as React.CSSProperties}
    >
      <span className="isl-media__aura" aria-hidden="true" />

      <div className="isl-media__main">
        <div className="isl-media__top">
          {heroManaged ? (
            <span
              className="isl-art-slot"
              style={{ width: lyricsOpen ? 50 : 54, height: lyricsOpen ? 50 : 54 }}
              aria-hidden="true"
            />
          ) : (
            <MediaArt artUrl={artUrl} size={lyricsOpen ? 50 : 54} radius={12} dimmed={!media.playing} />
          )}
          <div className="isl-media__meta">
            <div className="isl-media__title-row">
              <span className="isl-media__title">{media.title}</span>
              {!lyricsOpen && appName && <span className="isl-media__badge">{appName}</span>}
            </div>
            <div className="isl-media__artist">{media.artist || media.album || appName || t('island.media')}</div>
          </div>
          {!lyricsOpen &&
            (heroManaged ? (
              <span className="isl-eq-slot" style={{ width: 28, height: 16 }} aria-hidden="true" />
            ) : (
              <EqualizerBars playing={media.playing} count={6} color={accentColor} />
            ))}
        </div>

        <div className="isl-media__progress">
          <span className="isl-media__time cn-numeric">{formatMediaTime(shownPos)}</span>
          <div
            ref={trackRef}
            className={`isl-media__track${scrubMs !== null ? ' is-scrubbing' : ''}${hasDuration ? '' : ' is-live'}`}
            role="slider"
            aria-label={t('island.seek')}
            aria-valuemin={0}
            aria-valuemax={media.durationMs}
            aria-valuenow={shownPos}
            onPointerDown={handleTrackDown}
            onPointerMove={handleTrackMove}
            onPointerUp={handleTrackUp}
            onPointerLeave={() => setHoverSeek(null)}
            onPointerCancel={() => {
              setScrubMs(null);
              setHoverSeek(null);
              onInteractingChange(false);
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {hasDuration && hoverSeek && (
              <span className="isl-media__seek-tip cn-numeric" style={{ left: `${hoverSeek.pct}%` }}>
                {formatMediaTime(scrubMs ?? hoverSeek.ms)}
              </span>
            )}
            <div className="isl-media__track-bg">
              <span className="isl-media__track-fill" style={{ width: `${(hasDuration ? pct : 1) * 100}%` }} />
            </div>
          </div>
          <span className="isl-media__time is-end cn-numeric">
            {hasDuration ? formatMediaRemaining(shownPos, media.durationMs) : 'LIVE'}
          </span>
        </div>

        <div className="isl-media__controls">
          <button
            type="button"
            className={`isl-media__btn is-sub${lyricsOpen ? ' is-lit' : ''}`}
            title={t('island.lyrics')}
            aria-label={t('island.lyrics')}
            aria-pressed={lyricsOpen}
            onClick={(e) => {
              e.stopPropagation();
              onToggleLyrics();
            }}
          >
            <LyricBubbleIcon active={lyricsOpen} />
          </button>

          <button
            type="button"
            className="isl-media__btn"
            disabled={!media.canPrev}
            aria-label={t('island.prevTrack')}
            onClick={(e) => {
              e.stopPropagation();
              onControl('prev');
            }}
          >
            <TransportPrevIcon />
          </button>

          <button
            type="button"
            className="isl-media__btn is-primary"
            aria-label={media.playing ? t('island.pause') : t('island.play')}
            onClick={(e) => {
              e.stopPropagation();
              onControl('toggle');
            }}
          >
            <AnimatePresence mode="popLayout" initial={false}>
              <motion.span
                key={media.playing ? 'pause' : 'play'}
                className="isl-media__play-swap"
                initial={{ opacity: 0, scale: 0.65 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.65 }}
                transition={{ type: 'spring', stiffness: 540, damping: 30 }}
              >
                <TransportPlayPauseIcon playing={media.playing} />
              </motion.span>
            </AnimatePresence>
          </button>

          <button
            type="button"
            className="isl-media__btn"
            disabled={!media.canNext}
            aria-label={t('island.nextTrack')}
            onClick={(e) => {
              e.stopPropagation();
              onControl('next');
            }}
          >
            <TransportNextIcon />
          </button>

          {onSetVolume ? (
            <button
              type="button"
              className={`isl-media__btn is-sub${volOpen ? ' is-lit' : ''}`}
              title={t('island.sysVolume')}
              aria-label={t('island.sysVolume')}
              aria-pressed={volOpen}
              onClick={(e) => {
                e.stopPropagation();
                setVolOpen((v) => !v);
              }}
            >
              <VolIcon size={16} strokeWidth={2} />
            </button>
          ) : lyricsOpen ? (
            <button
              type="button"
              className="isl-media__btn is-sub"
              disabled={!canCycle}
              title={t('island.switchWidget')}
              aria-label={t('island.switchWidget')}
              onClick={(e) => {
                e.stopPropagation();
                onCycleWidget();
              }}
            >
              <Layers size={15} strokeWidth={2} />
            </button>
          ) : (
            <span className="isl-media__device-dot" title={appName || t('island.media')} aria-hidden="true">
              <MonitorSpeaker size={16} strokeWidth={1.9} />
            </span>
          )}
        </div>

        <AnimatePresence>
          {volOpen && onSetVolume && (
            <motion.div
              className="isl-media__vol-pop"
              initial={{ opacity: 0, y: 6, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 6, scale: 0.96 }}
              transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                className="isl-sys__mute"
                aria-label={volMuted ? t('island.unmute') : t('island.muted')}
                onClick={() => onSetVolume(null, !volMuted)}
              >
                <VolIcon size={14} strokeWidth={2.2} />
              </button>
              <div
                ref={volTrackRef}
                className="isl-sys__vtrack"
                role="slider"
                aria-label={t('island.sysVolume')}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={volMuted ? 0 : volPct}
                onPointerDown={(e) => {
                  e.stopPropagation();
                  e.currentTarget.setPointerCapture(e.pointerId);
                  onInteractingChange(true);
                  const v = volFromPointer(e.clientX);
                  setDragVol(v);
                  onSetVolume(v, null);
                }}
                onPointerMove={(e) => {
                  if (dragVol === null) return;
                  const v = volFromPointer(e.clientX);
                  setDragVol(v);
                  onSetVolume(v, null);
                }}
                onPointerUp={(e) => {
                  if (dragVol === null) return;
                  e.stopPropagation();
                  const v = volFromPointer(e.clientX);
                  setDragVol(null);
                  onInteractingChange(false);
                  onSetVolume(v, null);
                }}
                onPointerCancel={() => {
                  setDragVol(null);
                  onInteractingChange(false);
                }}
              >
                <div className="isl-sys__vbg">
                  <span className="isl-sys__vfill" style={{ width: `${volMuted ? 0 : volPct}%` }} />
                </div>
              </div>
              <span className="isl-sys__vpct cn-numeric">{volMuted ? t('island.muted') : `${volPct}%`}</span>
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* 同页向右展宽的实时歌词栏（上下渐隐遮罩 + 当前行纯白放大 + 点击任意句直接跳转） */}
      <AnimatePresence initial={false}>
        {lyricsOpen && (
          <motion.div
            key="lyrics-pane"
            className="isl-lyr"
            initial={{ opacity: 0, x: 16 }}
            animate={{
              opacity: 1,
              x: 0,
              transition: { duration: 0.24, delay: 0.04, ease: [0.22, 1, 0.36, 1] },
            }}
            exit={{ opacity: 0, x: 12, transition: { duration: 0.11, ease: [0.4, 0, 1, 1] } }}
            onClick={(e) => e.stopPropagation()}
          >
            <span className="isl-lyr__divider" aria-hidden="true" />
            <div
              ref={lyrViewportRef}
              className={`isl-lyr__viewport${lyricPeekOffset !== 0 ? ' is-peeking' : ''}`}
              data-scrollable={synced.length > 1 ? 'true' : 'false'}
              onWheel={handleLyricsWheel}
            >
              {lyricsLoading ? (
                <div className="isl-lyr__state">{t('island.lyricsLoading')}</div>
              ) : synced.length > 0 ? (
                <ol ref={lyrListRef} className="isl-lyr__list" style={{ transform: `translateY(${lyrShift}px)` }}>
                  {synced.map((line, i) => (
                    <li
                      key={`${line.timeMs}-${i}`}
                      className={i === activeIdx ? 'is-on' : lyricPeekOffset !== 0 && i === clampedIdx ? 'is-peek' : ''}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          setLyricPeekOffset(0);
                          onControl('seek', line.timeMs);
                        }}
                        title={formatMediaTime(line.timeMs)}
                      >
                        {line.text}
                      </button>
                    </li>
                  ))}
                </ol>
              ) : lyrics?.instrumental ? (
                <div className="isl-lyr__state">{t('island.lyricsInstrumental')}</div>
              ) : lyrics?.plain ? (
                <div className="isl-lyr__plain">{lyrics.plain}</div>
              ) : (
                <div className="isl-lyr__state">{t('island.lyricsEmpty')}</div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
});
