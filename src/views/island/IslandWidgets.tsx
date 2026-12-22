// 灵动岛四个小组件：日历 · 专注计时 · 年度进度 · 今日输入，以及收起态 / 悬停预览的那一行。
// 版式与配色逐帧对照参考视频：纯黑岛体、红色星期与月份、绿色日程条、今天红圈、悬停日期白圈。

import { AnimatePresence, motion } from 'framer-motion';
import { Activity, CalendarDays, Clock3, Crop, Keyboard, MicOff, Pause, Play, SkipForward, Sparkles, Timer } from 'lucide-react';
import { memo, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type {
  InputReport,
  InputStatsTick,
  IslandScreenTimePayload,
  IslandSystemSnapshot,
  MediaSnapshot,
  WeatherSnapshot,
  WeatherUnit,
} from '@/lib/types';

import {
  compactCount,
  eventCountdown,
  focusAccentColor,
  formatClock,
  formatMediaTime,
  formatPomodoroClock,
  heatColor,
  hourlyBars,
  ISLAND_COLORS,
  resolveScreenTimeVisual,
  screenTimeCaption,
  type ActivityKind,
  type FocusState,
  type IslandEvent,
  type RecordingState,
  type YearProgress,
} from './islandData';
import { EqualizerBars, MediaArt, type MediaAction } from './IslandLive';
import { formatStDuration } from './islandScreenTimeModel';
import { WeatherGlyph } from './WeatherGlyph';
import { findTodayIndex, formatTemp, formatTempRange, weatherConditionLabel } from './weatherUtils';

/* ───────────────────────── 图标 ───────────────────────── */

/** 参考视频左上角那枚日历图标：圆角日历 + 右下角实心小圆章。 */
export function CalendarGlyph({ color = ISLAND_COLORS.green }: { color?: string }) {
  return (
    <svg width="20" height="17" viewBox="0.25 0.55 20 17" fill="none" aria-hidden="true">
      <rect x="1" y="1.6" width="14.5" height="13" rx="3" stroke={color} strokeWidth="1.6" />
      <path d="M1.8 5.4h13" stroke={color} strokeWidth="1.6" />
      {[4.6, 7.6, 10.6].map((x) =>
        [8.2, 11.2].map((y) => <circle key={`${x}-${y}`} cx={x} cy={y} r="0.95" fill={color} />),
      )}
      <circle className="isl-liv-cal-dot" cx="15.6" cy="12.6" r="3.9" fill={color} stroke="#000" strokeWidth="1.4" />
    </svg>
  );
}

/** 带微动上升蒸汽的咖啡杯图标（开启「微动活图标」时蒸汽轻柔升腾，静态模式保持清爽几何线条） */
export function LivingCoffeeGlyph({ size = 16, color = 'currentColor' }: { size?: number; color?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path className="isl-liv-steam-1" d="M8.5 7.2c0-1.1.9-1.7.9-2.8" />
      <path className="isl-liv-steam-2" d="M13 7.2c0-1.1.9-1.7.9-2.8" />
      <path d="M5 10h11v5.2a4.8 4.8 0 0 1-4.8 4.8H9.8A4.8 4.8 0 0 1 5 15.2V10Z" />
      <path d="M16 11h1.7a2.8 2.8 0 0 1 0 5.6H16" />
    </svg>
  );
}

function ProgressRing({ progress, color, size = 17, stroke = 2.2 }: { progress: number; color: string; size?: number; stroke?: number }) {
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  return (
    <svg className="isl-liv-ring" width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true" style={{ transform: 'rotate(-90deg)' }}>
      <circle cx={size / 2} cy={size / 2} r={r} stroke="rgba(255,255,255,0.16)" strokeWidth={stroke} fill="none" />
      <circle
        className="isl-liv-ring__arc"
        cx={size / 2}
        cy={size / 2}
        r={r}
        stroke={color}
        strokeWidth={stroke}
        fill="none"
        strokeLinecap="round"
        strokeDasharray={c}
        strokeDashoffset={c * (1 - Math.max(0, Math.min(1, progress)))}
        style={{ transition: 'stroke-dashoffset 600ms cubic-bezier(0.22, 1, 0.36, 1)' }}
      />
    </svg>
  );
}

/* ───────────────────────── 收起态 / 悬停预览 ───────────────────────── */

export type CompactKind = ActivityKind | 'clock' | 'system' | 'year' | 'input';

export const CompactRow = memo(function CompactRow({
  kind,
  recording,
  media,
  artUrl,
  accentColor,
  lyricLine,
  focus,
  screenTime,
  upcoming,
  keepAwake,
  micMuted,
  taskProgress,
  weather,
  weatherUnit = 'c',
  weatherCompact = false,
  sysSnap,
  yp,
  inputTick,
  inputReport,
  heroManaged = false,
  now,
}: {
  kind: CompactKind;
  recording: RecordingState | null;
  media: MediaSnapshot | null;
  artUrl: string | null;
  accentColor?: string;
  lyricLine?: string | null;
  focus: FocusState | null;
  screenTime?: IslandScreenTimePayload | null;
  upcoming: IslandEvent | null;
  keepAwake?: boolean;
  micMuted?: boolean;
  taskProgress?: { label: string; pct: number } | null;
  weather?: WeatherSnapshot | null;
  weatherUnit?: WeatherUnit;
  weatherCompact?: boolean;
  sysSnap?: IslandSystemSnapshot | null;
  yp?: YearProgress;
  inputTick?: InputStatsTick | null;
  inputReport?: InputReport | null;
  heroManaged?: boolean;
  now: number;
}) {
  const { t } = useTranslation();
  if (kind === 'recording' && recording?.active) {
    return (
      <div className="isl-compact">
        <span className="isl-compact__rec-wrap">
          <i className="isl-rec-dot" aria-hidden="true" />
          <span className="isl-compact__rec-tag">REC</span>
        </span>
        <span className="isl-compact__label cn-numeric" style={{ color: '#ff453a' }}>
          {formatMediaTime(recording.elapsedMs)}
        </span>
      </div>
    );
  }
  if (kind === 'media' && media?.active) {
    const showLyric = Boolean(lyricLine && media.playing);
    const artSize = showLyric ? 22 : 20;
    return (
      <div
        className={`isl-compact${showLyric ? ' is-lyric-pill' : ''}`}
        style={accentColor ? ({ '--pill-accent': accentColor } as React.CSSProperties) : undefined}
      >
        {showLyric && <span className="isl-compact__lambient" aria-hidden="true" />}
        <span className="isl-compact__icon">
          {heroManaged ? (
            <span className="isl-art-slot" style={{ width: artSize, height: artSize }} aria-hidden="true" />
          ) : (
            <MediaArt artUrl={artUrl} size={artSize} radius={6} />
          )}
        </span>
        {showLyric && (
          <AnimatePresence mode="popLayout" initial={false}>
            <motion.span
              key={lyricLine}
              className="isl-compact__lyric"
              initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0, transition: { duration: 0.24, ease: [0.22, 1, 0.36, 1] } }}
              exit={{ opacity: 0, y: -4, transition: { duration: 0.14 } }}
            >
              {lyricLine}
            </motion.span>
          </AnimatePresence>
        )}
        {heroManaged ? (
          <span className="isl-eq-slot" style={{ width: 16, height: 14 }} aria-hidden="true" />
        ) : (
          <EqualizerBars playing={media.playing} count={4} compact color={accentColor} />
        )}
      </div>
    );
  }
  let icon: React.ReactNode;
  let label: string;
  let color: string;
  if (kind === 'task' && taskProgress) {
    color = '#38bdf8';
    icon = <ProgressRing progress={taskProgress.pct / 100} color={color} />;
    label = `${Math.round(taskProgress.pct)}%`;
  } else if (kind === 'focus' && focus) {
    color = focusAccentColor(focus);
    icon = <ProgressRing progress={focus.progress} color={color} />;
    label = formatPomodoroClock(focus.remainingMs, focus.mode === 'stopwatch');
  } else if (kind === 'screentime' && screenTime) {
    const stVis = resolveScreenTimeVisual(screenTime, now);
    color = stVis?.color ?? ISLAND_COLORS.orange;
    icon = <ProgressRing progress={stVis?.progress ?? 0.5} color={color} />;
    label =
      stVis?.compactLabel ??
      (screenTime.todayActiveMs > 0
        ? formatStDuration(screenTime.todayActiveMs)
        : `${Math.round(screenTime.todayFocusPct)}%`);
  } else if (kind === 'mic' && micMuted) {
    color = '#ff453a';
    icon = <MicOff size={15} strokeWidth={2.2} style={{ color }} />;
    label = t('island.micMutedShort');
  } else if (kind === 'awake' && keepAwake) {
    color = ISLAND_COLORS.orange;
    icon = <LivingCoffeeGlyph size={16} color={color} />;
    label = t('island.awakeShort');
  } else if (kind === 'calendar' && upcoming) {
    const cd = eventCountdown(upcoming, now);
    color = cd.color;
    icon = <ProgressRing progress={cd.progress} color={cd.color} />;
    label = cd.clockLabel;
  } else if (kind === 'system' && sysSnap) {
    const cpuPct = Math.max(0, Math.min(100, Math.round(sysSnap.cpuPct)));
    const memPct = Math.max(0, Math.min(100, Math.round(sysSnap.memPct)));
    const peak = Math.max(cpuPct, memPct);
    color = peak >= 85 ? '#ff453a' : peak >= 65 ? ISLAND_COLORS.orange : '#38bdf8';
    icon = <ProgressRing progress={Math.max(0.06, memPct / 100)} color={color} />;
    label = `CPU ${cpuPct}%`;
  } else if (kind === 'year' && yp) {
    color = '#af52de';
    icon = <ProgressRing progress={Math.max(0.05, Math.min(1, yp.pct / 100))} color={color} />;
    label = `${yp.pct.toFixed(1)}%`;
  } else if (kind === 'input') {
    const keys = inputTick?.todayKeystrokes ?? inputReport?.totalKeystrokes ?? 0;
    color = '#ff375f';
    icon = <Keyboard size={15} strokeWidth={2.2} style={{ color }} />;
    label = compactCount(keys);
  } else if ((kind === 'weather' || (kind === 'clock' && weatherCompact)) && weather && weather.temperature !== null) {
    color = weather.stale ? 'rgba(255,255,255,0.62)' : 'rgba(255,255,255,0.92)';
    icon = <WeatherGlyph code={weather.weatherCode} isDay={weather.isDay} size={17} dimmed={weather.stale} />;
    label = formatTemp(weather.temperature, weatherUnit);
  } else {
    color = 'rgba(255,255,255,0.86)';
    icon = <CalendarGlyph color="rgba(255,255,255,0.55)" />;
    label = formatClock(now);
  }
  return (
    <div className="isl-compact">
      <span className="isl-compact__icon">
        {heroManaged ? <span className="isl-hero-slot" style={{ width: 20, height: 20 }} aria-hidden="true" /> : icon}
      </span>
      <span className="isl-compact__label cn-numeric" style={{ color }}>
        {label}
      </span>
    </div>
  );
});

/** 悬停态一体微卡片（Apple Dynamic Island 风格：封面/图标纵跨两行，消灭上下硬拼的 240px 空洞）。 */
export const PeekCard = memo(function PeekCard({
  kind,
  recording,
  media,
  artUrl,
  accentColor,
  focus,
  screenTime,
  upcoming,
  keepAwake,
  micMuted,
  taskProgress,
  weather,
  weatherUnit = 'c',
  weatherCompact = false,
  sysSnap,
  yp,
  inputTick,
  inputReport,
  heroManaged = false,
  now,
  lang,
  onMediaControl,
  onToggleFocus,
  onQuickCapture,
  onOpenAsk,
}: {
  kind: CompactKind;
  recording: RecordingState | null;
  media: MediaSnapshot | null;
  artUrl: string | null;
  accentColor?: string;
  focus: FocusState | null;
  screenTime?: IslandScreenTimePayload | null;
  upcoming: IslandEvent | null;
  keepAwake?: boolean;
  micMuted?: boolean;
  taskProgress?: { label: string; pct: number } | null;
  weather?: WeatherSnapshot | null;
  weatherUnit?: WeatherUnit;
  weatherCompact?: boolean;
  sysSnap?: IslandSystemSnapshot | null;
  yp?: YearProgress;
  inputTick?: InputStatsTick | null;
  inputReport?: InputReport | null;
  heroManaged?: boolean;
  now: number;
  lang: string;
  onMediaControl: (action: MediaAction) => void;
  onToggleFocus?: (f: FocusState) => void;
  onQuickCapture?: () => void;
  onOpenAsk: () => void;
}) {
  const { t } = useTranslation();
  const askButton = (
    <button
      type="button"
      className="isl-peek__act is-ask"
      title={t('island.askTitle')}
      aria-label={t('island.askTitle')}
      onClick={(e) => {
        e.stopPropagation();
        onOpenAsk();
      }}
    >
      <Sparkles size={12} strokeWidth={2.2} />
    </button>
  );

  if (kind === 'recording' && recording?.active) {
    return (
      <div className="isl-pcard">
        <span className="isl-pcard__badge is-rec">
          <i className="isl-rec-dot" />
        </span>
        <div className="isl-pcard__text">
          <span className="isl-pcard__title">{t('island.recordingLive')}</span>
          <span className="isl-pcard__sub cn-numeric">
            {formatMediaTime(recording.elapsedMs)} · {t('island.recordingFrames', { count: recording.frames })}
          </span>
        </div>
      </div>
    );
  }

  if (kind === 'task' && taskProgress) {
    return (
      <div className="isl-pcard">
        {heroManaged ? (
          <span className="isl-hero-slot" style={{ width: 38, height: 38 }} aria-hidden="true" />
        ) : (
          <span className="isl-pcard__badge is-task">
            <ProgressRing progress={taskProgress.pct / 100} color="#38bdf8" size={28} stroke={2.6} />
          </span>
        )}
        <div className="isl-pcard__text">
          <span className="isl-pcard__title">{taskProgress.label}</span>
          <span className="isl-pcard__sub cn-numeric">{Math.round(taskProgress.pct)}%</span>
        </div>
        {askButton}
      </div>
    );
  }

  if (kind === 'media' && media?.active) {
    return (
      <div
        className="isl-pcard isl-pcard--media"
        style={accentColor ? ({ '--peek-accent': accentColor } as React.CSSProperties) : undefined}
      >
        <span className="isl-pcard__aura" aria-hidden="true" />
        {heroManaged ? (
          <span className="isl-art-slot" style={{ width: 42, height: 42 }} aria-hidden="true" />
        ) : (
          <MediaArt artUrl={artUrl} size={42} radius={11} dimmed={!media.playing} />
        )}
        <div className="isl-pcard__text">
          <span className="isl-pcard__title">{media.title}</span>
          <span className="isl-pcard__sub">{media.artist || media.album || t('island.media')}</span>
        </div>
        <span className="isl-peek__actions">
          <button
            type="button"
            className="isl-peek__act is-lg"
            aria-label={media.playing ? t('island.pause') : t('island.play')}
            onClick={(e) => {
              e.stopPropagation();
              onMediaControl('toggle');
            }}
          >
            {media.playing ? <Pause size={13} fill="currentColor" strokeWidth={0} /> : <Play size={13} fill="currentColor" strokeWidth={0} style={{ marginLeft: 1 }} />}
          </button>
          {media.canNext && (
            <button
              type="button"
              className="isl-peek__act"
              aria-label={t('island.nextTrack')}
              onClick={(e) => {
                e.stopPropagation();
                onMediaControl('next');
              }}
            >
              <SkipForward size={12} fill="currentColor" strokeWidth={0} />
            </button>
          )}
          {askButton}
        </span>
      </div>
    );
  }

  if (kind === 'focus' && focus) {
    const fg = focusAccentColor(focus);
    const subLabel = focus.paused
      ? t('island.paused')
      : focus.mode === 'break'
        ? t('island.breakMode')
        : focus.mode === 'stopwatch'
          ? t('island.stopwatchMode')
          : focus.label || t('island.focusMode');
    return (
      <div className="isl-pcard">
        {heroManaged ? (
          <span className="isl-hero-slot" style={{ width: 38, height: 38 }} aria-hidden="true" />
        ) : (
          <span className="isl-pcard__badge is-focus" style={{ background: `color-mix(in srgb, ${fg} 18%, transparent)` }}>
            <ProgressRing progress={focus.progress} color={fg} size={30} stroke={2.6} />
            <span className="isl-pcard__ring-ico" style={{ color: fg }}>
              <Timer size={13} strokeWidth={2.3} />
            </span>
          </span>
        )}
        <div className="isl-pcard__text">
          <span className="isl-pcard__title cn-numeric" style={{ color: focus.paused ? 'rgba(255,255,255,0.64)' : fg }}>
            {formatPomodoroClock(focus.remainingMs, focus.mode === 'stopwatch')}
          </span>
          <span className="isl-pcard__sub">{subLabel}</span>
        </div>
        <span className="isl-peek__actions">
          {onToggleFocus && (
            <button
              type="button"
              className="isl-peek__act is-lg"
              aria-label={focus.paused ? t('island.resume') : t('island.pause')}
              onClick={(e) => {
                e.stopPropagation();
                onToggleFocus(focus);
              }}
            >
              {focus.paused ? <Play size={12} fill="currentColor" strokeWidth={0} /> : <Pause size={12} fill="currentColor" strokeWidth={0} />}
            </button>
          )}
          {askButton}
        </span>
      </div>
    );
  }

  if (kind === 'screentime' && screenTime) {
    const stVis = resolveScreenTimeVisual(screenTime, now);
    const hidden = screenTime.capturePaused || screenTime.privacyBlur || screenTime.scene === 'privacy' || screenTime.privacyShield;
    const showDuration = !hidden && ['call', 'rest', 'flow', 'create'].includes(screenTime.scene);
    return (
      <div className="isl-pcard">
        {heroManaged ? (
          <span className="isl-hero-slot" style={{ width: 38, height: 38 }} aria-hidden="true" />
        ) : (
          <span className="isl-pcard__badge is-focus">
            <ProgressRing progress={stVis?.progress ?? 0.5} color={stVis?.color ?? ISLAND_COLORS.orange} size={30} stroke={2.6} />
          </span>
        )}
        <div className="isl-pcard__text">
          <span className="isl-pcard__title">
            {hidden ? t('island.screentime') : screenTime.domain || screenTime.appName || t('island.screentime')}
          </span>
          <span className="isl-pcard__sub cn-numeric" style={{ color: stVis?.color ?? ISLAND_COLORS.orange }}>
            {showDuration && stVis?.compactLabel ? `${stVis.compactLabel} · ` : ''}
            {screenTimeCaption(screenTime, t)}
          </span>
        </div>
        {askButton}
      </div>
    );
  }

  if (kind === 'calendar' && upcoming) {
    const cd = eventCountdown(upcoming, now);
    return (
      <div className="isl-pcard">
        {heroManaged ? (
          <span className="isl-hero-slot" style={{ width: 38, height: 38 }} aria-hidden="true" />
        ) : (
          <span
            className="isl-pcard__badge is-focus"
            style={{ background: `color-mix(in srgb, ${cd.color} 18%, transparent)` }}
          >
            <ProgressRing progress={cd.progress} color={cd.color} size={30} stroke={2.6} />
            <span className="isl-pcard__ring-ico" style={{ color: cd.color }}>
              <Clock3 size={12} strokeWidth={2.3} />
            </span>
          </span>
        )}
        <div className="isl-pcard__text">
          <span className="isl-pcard__title">{upcoming.title}</span>
          <span className="isl-pcard__sub cn-numeric" style={{ color: cd.color }}>
            {cd.clockLabel} · {formatClock(upcoming.startMs)}
          </span>
        </div>
        {askButton}
      </div>
    );
  }

  if (kind === 'mic' && micMuted) {
    return (
      <div className="isl-pcard">
        {heroManaged ? (
          <span className="isl-hero-slot" style={{ width: 38, height: 38 }} aria-hidden="true" />
        ) : (
          <span className="isl-pcard__badge is-mic">
            <MicOff size={16} strokeWidth={2.2} />
          </span>
        )}
        <div className="isl-pcard__text">
          <span className="isl-pcard__title">{t('island.micMuted')}</span>
        </div>
        {askButton}
      </div>
    );
  }

  if (kind === 'awake' && keepAwake) {
    return (
      <div className="isl-pcard">
        {heroManaged ? (
          <span className="isl-hero-slot" style={{ width: 38, height: 38 }} aria-hidden="true" />
        ) : (
          <span className="isl-pcard__badge is-awake">
            <LivingCoffeeGlyph size={17} color="currentColor" />
          </span>
        )}
        <div className="isl-pcard__text">
          <span className="isl-pcard__title">{t('island.awakeOn')}</span>
          <span className="isl-pcard__sub">{t('island.awakeHint')}</span>
        </div>
        {askButton}
      </div>
    );
  }

  if (kind === 'system' && sysSnap) {
    const cpuPct = Math.max(0, Math.min(100, Math.round(sysSnap.cpuPct)));
    const memPct = Math.max(0, Math.min(100, Math.round(sysSnap.memPct)));
    const peak = Math.max(cpuPct, memPct);
    const color = peak >= 85 ? '#ff453a' : peak >= 65 ? ISLAND_COLORS.orange : '#38bdf8';
    return (
      <div className="isl-pcard">
        {heroManaged ? (
          <span className="isl-hero-slot" style={{ width: 38, height: 38 }} aria-hidden="true" />
        ) : (
          <span className="isl-pcard__badge is-focus" style={{ background: `color-mix(in srgb, ${color} 18%, transparent)` }}>
            <ProgressRing progress={Math.max(0.06, memPct / 100)} color={color} size={30} stroke={2.6} />
            <span className="isl-pcard__ring-ico" style={{ color }}>
              <Activity size={12} strokeWidth={2.3} />
            </span>
          </span>
        )}
        <div className="isl-pcard__text">
          <span className="isl-pcard__title cn-numeric">
            CPU {cpuPct}% · RAM {memPct}%
          </span>
          <span className="isl-pcard__sub cn-numeric">
            {sysSnap.batteryPct != null ? `${Math.round(sysSnap.batteryPct)}% · ${t('island.system')}` : t('island.system')}
          </span>
        </div>
        {askButton}
      </div>
    );
  }

  if (kind === 'year' && yp) {
    const daysLeft = Math.max(0, yp.totalDays - yp.dayOfYear);
    return (
      <div className="isl-pcard">
        {heroManaged ? (
          <span className="isl-hero-slot" style={{ width: 38, height: 38 }} aria-hidden="true" />
        ) : (
          <span className="isl-pcard__badge is-focus" style={{ background: 'rgba(175, 82, 222, 0.18)' }}>
            <ProgressRing progress={Math.max(0.05, Math.min(1, yp.pct / 100))} color="#af52de" size={30} stroke={2.6} />
            <span className="isl-pcard__ring-ico" style={{ color: '#af52de' }}>
              <CalendarDays size={12} strokeWidth={2.2} />
            </span>
          </span>
        )}
        <div className="isl-pcard__text">
          <span className="isl-pcard__title cn-numeric">
            {yp.year} · {yp.pct.toFixed(1)}%
          </span>
          <span className="isl-pcard__sub cn-numeric">
            W{yp.isoWeek} · {t('island.daysLeft', { count: daysLeft })}
          </span>
        </div>
        {askButton}
      </div>
    );
  }

  if (kind === 'input') {
    const keys = inputTick?.todayKeystrokes ?? inputReport?.totalKeystrokes ?? 0;
    const meters = inputTick?.todayMouseMeters ?? inputReport?.totalMouseMeters ?? 0;
    const dist = meters >= 1000 ? `${(meters / 1000).toFixed(2)} km` : `${Math.round(meters)} m`;
    return (
      <div className="isl-pcard">
        {heroManaged ? (
          <span className="isl-hero-slot" style={{ width: 38, height: 38 }} aria-hidden="true" />
        ) : (
          <span className="isl-pcard__badge" style={{ background: 'rgba(255, 55, 95, 0.18)', color: '#ff375f' }}>
            <Keyboard size={16} strokeWidth={2.2} />
          </span>
        )}
        <div className="isl-pcard__text">
          <span className="isl-pcard__title cn-numeric">
            {keys.toLocaleString()} {t('island.keys')}
          </span>
          <span className="isl-pcard__sub cn-numeric">
            {dist} · {t('island.mouse')}
          </span>
        </div>
        {askButton}
      </div>
    );
  }

  if ((kind === 'weather' || (kind === 'clock' && weatherCompact)) && weather && weather.temperature !== null) {
    const todayIdx = findTodayIndex(weather.days, now, weather.utcOffsetSecs);
    const todayDay = todayIdx >= 0 ? weather.days[todayIdx] : null;
    const range = todayDay ? formatTempRange(todayDay.lowC, todayDay.highC, weatherUnit) : '';
    const subParts = [weather.displayName, range].filter(Boolean).join(' · ');
    return (
      <div className="isl-pcard">
        {heroManaged ? (
          <span className="isl-hero-slot" style={{ width: 38, height: 38 }} aria-hidden="true" />
        ) : (
          <span className="isl-pcard__badge is-weather">
            <WeatherGlyph code={weather.weatherCode} isDay={weather.isDay} size={22} dimmed={weather.stale} />
          </span>
        )}
        <div className="isl-pcard__text">
          <span className="isl-pcard__title cn-numeric">
            {formatTemp(weather.temperature, weatherUnit)} · {weatherConditionLabel(weather.weatherCode, lang)}
          </span>
          <span className="isl-pcard__sub cn-numeric">
            {subParts || formatClock(now)}
          </span>
        </div>
        <span className="isl-peek__actions">
          {onQuickCapture && (
            <button
              type="button"
              className="isl-peek__act"
              title={t('island.actCapture')}
              aria-label={t('island.actCapture')}
              onClick={(e) => {
                e.stopPropagation();
                onQuickCapture();
              }}
            >
              <Crop size={12} strokeWidth={2.2} />
            </button>
          )}
          {askButton}
        </span>
      </div>
    );
  }

  const dateStr = new Intl.DateTimeFormat(lang, { month: 'short', day: 'numeric', weekday: 'short' }).format(now);
  return (
    <div className="isl-pcard">
      {heroManaged ? (
        <span className="isl-hero-slot" style={{ width: 38, height: 38 }} aria-hidden="true" />
      ) : (
        <span className="isl-pcard__badge is-idle">
          <CalendarGlyph color="rgba(255,255,255,0.72)" />
        </span>
      )}
      <div className="isl-pcard__text">
        <span className="isl-pcard__title cn-numeric">{formatClock(now)}</span>
        <span className="isl-pcard__sub">
          {dateStr} · {upcoming ? upcoming.title : t('island.todayFree')}
        </span>
      </div>
      <span className="isl-peek__actions">
        {onQuickCapture && (
          <button
            type="button"
            className="isl-peek__act"
            title={t('island.actCapture')}
            aria-label={t('island.actCapture')}
            onClick={(e) => {
              e.stopPropagation();
              onQuickCapture();
            }}
          >
            <Crop size={12} strokeWidth={2.2} />
          </button>
        )}
        {askButton}
      </span>
    </div>
  );
});

/** 兼容保留，内部透传给新的 PeekCard 或精简行 */
export const PeekLine = PeekCard;

/* ───────────────────────── 年度进度 ───────────────────────── */

export function YearPanel({ now, yp, lang }: { now: number; yp: YearProgress; lang: string }) {
  const { t } = useTranslation();
  const [showLeft, setShowLeft] = useState(false);
  const [hoverDay, setHoverDay] = useState<number | null>(null);
  const cell = 5.2;
  const step = 6.5;
  const jan1 = new Date(yp.year, 0, 1);
  const offset = (jan1.getDay() + 6) % 7; // 周一为第一行
  const todayIdx = yp.dayOfYear - 1;
  const monthFmt = new Intl.DateTimeFormat(lang, { month: lang.startsWith('en') ? 'short' : 'narrow' });
  const curMonth = new Date(now).getMonth();
  const months = Array.from({ length: 12 }, (_, m) => {
    const idx = Math.round((new Date(yp.year, m, 1).getTime() - jan1.getTime()) / 86_400_000);
    return { m, col: Math.floor((idx + offset) / 7), label: monthFmt.format(new Date(yp.year, m, 1)).toUpperCase() };
  });
  const cols = Math.ceil((yp.totalDays + offset) / 7);
  const rects = useMemo(() => {
    const out: { x: number; y: number; fill: string; today: boolean; dayIdx: number }[] = [];
    for (let i = 0; i < yp.totalDays; i += 1) {
      const pos = i + offset;
      out.push({
        x: Math.floor(pos / 7) * step,
        y: (pos % 7) * step,
        fill: i < todayIdx ? heatColor(i, yp.totalDays) : i === todayIdx ? '#fff' : 'rgba(255,255,255,0.1)',
        today: i === todayIdx,
        dayIdx: i,
      });
    }
    return out;
  }, [offset, todayIdx, yp.totalDays]);
  const w = cols * step;
  const shownDate =
    hoverDay !== null ? new Date(yp.year, 0, hoverDay + 1).getTime() : now;
  const dateLabel = new Intl.DateTimeFormat(lang, { month: 'short', day: 'numeric' }).format(shownDate);
  const daysLeft = Math.max(0, yp.totalDays - yp.dayOfYear);
  return (
    <div className="isl-year" onMouseLeave={() => setHoverDay(null)}>
      <div className="isl-year__stage">
        <div className="isl-year__months">
          {months.map((mo) => (
            <span key={mo.m} className={mo.m === curMonth ? 'is-current' : ''} style={{ left: `${(mo.col / cols) * 100}%` }}>
              {mo.label}
            </span>
          ))}
        </div>
        <svg className="isl-year__svg" viewBox={`0 0 ${w} ${7 * step}`} preserveAspectRatio="xMidYMid meet" aria-hidden="true">
          {rects.map((r) => (
            <rect
              key={r.dayIdx}
              x={r.x}
              y={r.y}
              width={cell}
              height={cell}
              rx="1.4"
              fill={r.fill}
              className={r.today ? 'isl-year__today' : undefined}
              onMouseEnter={() => setHoverDay(r.dayIdx)}
            />
          ))}
        </svg>
        <div className="isl-year__foot">
          <span className="isl-year__yr cn-numeric">
            {yp.year}
            <em>
              W{yp.isoWeek} · {t('island.dayOfYear', { day: hoverDay !== null ? hoverDay + 1 : yp.dayOfYear })}
            </em>
          </span>
          <button
            type="button"
            className="isl-year__pct"
            title={t('island.yearFlipHint')}
            onClick={(e) => {
              e.stopPropagation();
              setShowLeft((v) => !v);
            }}
          >
            <em>
              <b>+</b> {dateLabel}
            </em>
            <strong className="cn-numeric">
              {showLeft ? t('island.daysLeft', { count: daysLeft }) : `${yp.pct.toFixed(1)}%`}
            </strong>
          </button>
        </div>
      </div>
    </div>
  );
}

/* ───────────────────────── 今日输入 ───────────────────────── */

function formatActive(secs: number): string {
  const m = Math.round(secs / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function InputPanel({ tick, report, now }: { tick: InputStatsTick | null; report: InputReport | null; now: number }) {
  const { t } = useTranslation();
  const bars = useMemo(() => hourlyBars(report?.timeline ?? []), [report]);
  const curHour = new Date(now).getHours();
  if (tick && !tick.enabled) {
    return (
      <div className="isl-input is-empty">
        <Keyboard size={22} strokeWidth={1.8} />
        <span>{t('island.inputOff')}</span>
      </div>
    );
  }
  const keys = tick?.todayKeystrokes ?? report?.totalKeystrokes ?? 0;
  const meters = tick?.todayMouseMeters ?? report?.totalMouseMeters ?? 0;
  const dist = meters >= 1000 ? `${(meters / 1000).toFixed(2)} km` : `${Math.round(meters)} m`;
  return (
    <div className="isl-input">
      <div className="isl-input__head">
        <span>
          <strong className="cn-numeric">{keys.toLocaleString()}</strong>
          <em>{t('island.keys')}</em>
        </span>
        <span className="is-right">
          <strong className="cn-numeric">{dist}</strong>
          <em>{t('island.mouse')}</em>
        </span>
      </div>
      <div className="isl-input__bars">
        {bars.map((b) => {
          const future = b.hour > curHour;
          const current = b.hour === curHour;
          const pct = future ? 8 : Math.max(12, Math.round(b.ratio * 100));
          return (
            <motion.span
              key={b.hour}
              className={`isl-input__bar${future ? ' is-future' : ''}${current ? ' is-current' : ''}`}
              initial={{ height: '8%' }}
              animate={{ height: `${pct}%` }}
              transition={{ type: 'spring', stiffness: 420, damping: 30, delay: Math.min(b.hour, 23) * 0.012 }}
              style={{ opacity: future ? 1 : 0.42 + b.ratio * 0.58 }}
            />
          );
        })}
      </div>
      <div className="isl-input__foot">
        <span>{report?.peakHour != null ? t('island.peak', { time: `${String(report.peakHour).padStart(2, '0')}:00` }) : t('island.noPeak')}</span>
        <span>{t('island.active', { time: formatActive(report?.totalActiveSecs ?? 0) })}</span>
      </div>
    </div>
  );
}
