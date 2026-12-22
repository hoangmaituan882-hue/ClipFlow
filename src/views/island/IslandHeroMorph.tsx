// 灵动岛「同元素零闪烁位移变形引擎」（Persistent Shared-Element Hero Morph Layer）：
//
// 根治音乐封面在「收起 → 悬停 → 展开 → 歌词展宽」中闪烁的四大根因：
// 1. 常驻单 DOM 节点：封面与频谱直接挂载于 .isl-clip 内，跨状态永不卸载重建 <img>；
// 2. 脱离祖先 opacity/blur 遮罩：不受 panelVariants 淡入延迟或模糊滤镜二次衰减；
// 3. 确定性几何锚点 + 同源弹簧：直接按目标精确坐标（与 OPEN_SPRING / CLOSE_SPRING 同步）驱动，
//    彻底避免 .isl-pill 宽高动态伸缩期间 Framer Motion FLIP 误测瞬时框造成的跳动重影；
// 4. 离屏预解码交叉淡入：切歌时先等 img.decode() 完成再淡入新封面，杜绝白帧/灰帧闪烁。
// 同时为专注进度环、日程倒计时环、天气图标、任务环、闭麦、防息屏与待机日历提供收起 ↔ 悬停同元素位移形变。

import { AnimatePresence, motion, type Transition } from 'framer-motion';
import {
  Activity,
  CalendarDays,
  Clock3,
  Coffee,
  GraduationCap,
  Hourglass,
  Keyboard,
  Mic,
  MicOff,
  Music2,
  Shield,
  Timer,
} from 'lucide-react';
import { memo, useEffect, useRef, useState } from 'react';

import type { IslandScreenTimePayload, IslandSystemSnapshot, MediaSnapshot, WeatherSnapshot } from '@/lib/types';

import { getLatestAudioLevel, subscribeAudioLevel } from './audioLevelStore';
import {
  equalizerHeights,
  eventCountdown,
  focusAccentColor,
  ISLAND_COLORS,
  resolveScreenTimeVisual,
  type FocusState,
  type IslandEvent,
  type IslandPanelId,
  type YearProgress,
} from './islandData';
import { LivingCoffeeGlyph, type CompactKind } from './IslandWidgets';
import { WeatherGlyph } from './WeatherGlyph';

/** 共享进度环 SVG（支持在 Hero Morph 中按矢量比例无损放大） */
export function HeroProgressRing({
  progress,
  color,
  size = 17,
  stroke = 2.2,
}: {
  progress: number;
  color: string;
  size?: number;
  stroke?: number;
}) {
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

/** 离屏预解码封面图：切歌或首次载入期间保留上一帧底图，待新图完全解码后平滑淡入，零白帧/灰框闪烁 */
export function SmoothArtImage({
  artUrl,
  iconSize = 18,
}: {
  artUrl: string | null;
  iconSize?: number;
}) {
  const [shown, setShown] = useState<string | null>(artUrl);
  const [prev, setPrev] = useState<string | null>(null);
  const [fadeKey, setFadeKey] = useState(0);

  useEffect(() => {
    if (!artUrl) {
      setPrev(null);
      setShown(null);
      return;
    }
    if (artUrl === shown) return;
    let cancelled = false;
    const probe = new Image();
    probe.decoding = 'sync';
    probe.src = artUrl;
    const commit = () => {
      if (cancelled) return;
      setPrev((old) => shown ?? old);
      setShown(artUrl);
      setFadeKey((k) => k + 1);
    };
    if (typeof probe.decode === 'function') {
      probe.decode().then(commit).catch(commit);
    } else if (probe.complete) {
      commit();
    } else {
      probe.onload = commit;
      probe.onerror = commit;
    }
    return () => {
      cancelled = true;
    };
  }, [artUrl, shown]);

  if (!shown && !prev) {
    return <Music2 size={Math.max(11, iconSize)} strokeWidth={2} />;
  }

  return (
    <span className="isl-art__stack">
      {prev && prev !== shown && (
        <img className="isl-art__img is-prev" src={prev} alt="" draggable={false} decoding="sync" />
      )}
      {shown && (
        <motion.img
          key={fadeKey}
          className="isl-art__img"
          src={shown}
          alt=""
          draggable={false}
          decoding="sync"
          initial={prev ? { opacity: 0 } : false}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.2, ease: 'easeOut' }}
          onAnimationComplete={() => {
            if (prev) setPrev(null);
          }}
        />
      )}
    </span>
  );
}

export type HeroBadgeKind =
  | 'focus'
  | 'screentime'
  | 'calendar'
  | 'weather'
  | 'task'
  | 'mic'
  | 'awake'
  | 'clock'
  | 'system'
  | 'year'
  | 'input';

/** 判断某个紧凑/悬停主活动是否由常驻 HeroBadge 接管位移变形 */
export function resolveHeroBadgeKind({
  primary,
  focus,
  screenTime,
  upcoming,
  weather,
  weatherCompact,
  sysSnap,
  yp,
  taskActive,
  micMuted,
  keepAwake,
}: {
  primary: CompactKind;
  focus: FocusState | null;
  screenTime?: IslandScreenTimePayload | null;
  upcoming: IslandEvent | null;
  weather: WeatherSnapshot | null;
  weatherCompact: boolean;
  sysSnap?: IslandSystemSnapshot | null;
  yp?: YearProgress;
  taskActive: boolean;
  micMuted: boolean;
  keepAwake: boolean;
  now?: number;
}): HeroBadgeKind | null {
  if (primary === 'task' && taskActive) return 'task';
  if (primary === 'focus' && focus) return 'focus';
  if (primary === 'screentime' && screenTime) return 'screentime';
  if (primary === 'weather' && weather && weather.temperature !== null) return 'weather';
  if (primary === 'mic' && micMuted) return 'mic';
  if (primary === 'awake' && keepAwake) return 'awake';
  if (primary === 'calendar' && upcoming) return 'calendar';
  if (primary === 'system' && sysSnap) return 'system';
  if (primary === 'year' && yp) return 'year';
  if (primary === 'input') return 'input';
  if (primary === 'clock') {
    if (weatherCompact && weather && weather.temperature !== null) return 'weather';
    return 'clock';
  }
  return null;
}

const MORPH_OPEN: Transition = {
  type: 'spring',
  stiffness: 400,
  damping: 30,
};

const MORPH_CLOSE: Transition = {
  type: 'spring',
  stiffness: 500,
  damping: 40,
};

function hexAlpha(hex: string, alpha: number): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return `rgba(255, 255, 255, ${alpha})`;
  const n = parseInt(m[1]!, 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

function CalendarMiniGlyph({ color }: { color: string }) {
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

const EQ_BAR_INDICES = [0, 1, 2, 3, 4, 5] as const;

const HeroEqualizer = memo(function HeroEqualizer({
  playing,
  expanded,
  accentColor,
  navDir,
  eqTarget,
  morphTransition,
  reduce,
}: {
  playing: boolean;
  expanded: boolean;
  accentColor: string;
  navDir: number;
  eqTarget: { right: number; y: number; height: number; expanded: boolean };
  morphTransition: Transition;
  reduce: boolean;
}) {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const apply = (peak: number, phase: number, isPlaying: boolean) => {
      const el = containerRef.current;
      if (!el) return;
      const hs = equalizerHeights(peak, isPlaying, phase, 6);
      const bars = el.children;
      for (let i = 0; i < bars.length; i++) {
        (bars[i] as HTMLElement).style.transform = `scaleY(${(hs[i] ?? 0.22).toFixed(3)})`;
      }
    };
    if (!playing) {
      apply(0, 0, false);
      return;
    }
    const latest = getLatestAudioLevel();
    apply(latest.peak, latest.phase, true);
    return subscribeAudioLevel((frame) => {
      apply(frame.peak, frame.phase, true);
    });
  }, [playing]);

  const eqVariants = {
    initial: (dir?: number) => {
      const d = dir ?? navDir;
      return {
        x: -eqTarget.right + d * 16,
        y: eqTarget.y,
        height: eqTarget.height,
        scale: 0.82,
        opacity: 0,
      };
    },
    animate: {
      x: -eqTarget.right,
      y: eqTarget.y,
      height: eqTarget.height,
      scale: 1,
      opacity: 1,
      transition: {
        x: morphTransition,
        y: morphTransition,
        height: morphTransition,
        scale: reduce ? { duration: 0 } : { type: 'spring' as const, stiffness: 460, damping: 34 },
        opacity: { duration: 0.13, ease: 'easeOut' as const },
      },
    },
    exit: (dir?: number) => {
      const d = dir ?? navDir;
      return {
        x: -eqTarget.right + d * -12,
        scale: 0.78,
        opacity: 0,
        transition: { duration: 0.1, ease: [0.4, 0, 1, 1] as const },
      };
    },
  };

  return (
    <motion.div
      ref={containerRef}
      key="hero-media-eq"
      className={`isl-hero-eq isl-eq${expanded ? '' : ' is-compact'}${playing ? ' is-playing' : ''}`}
      style={{ '--eq-color': accentColor } as React.CSSProperties}
      custom={navDir}
      variants={eqVariants}
      initial="initial"
      animate="animate"
      exit="exit"
    >
      {EQ_BAR_INDICES.map((i) => {
        const outerBar = i === 0 || i === 5;
        const visible = expanded || !outerBar;
        return (
          <i
            key={i}
            className={visible ? undefined : 'is-folded'}
            style={{ transform: 'scaleY(0.220)' }}
          />
        );
      })}
    </motion.div>
  );
});

export const IslandHeroMorph = memo(function IslandHeroMorph({
  mode,
  active,
  navDir,
  reduce,
  resizing,
  showingOverlay,
  primary,
  showLyricPill,
  lyricsOpen,
  media,
  mediaActive,
  artUrl,
  accentColor,
  focus,
  screenTime,
  upcoming,
  weather,
  weatherCompact,
  sysSnap,
  yp,
  taskProgress,
  micMuted,
  keepAwake,
  now,
}: {
  mode: 'collapsed' | 'peek' | 'expanded';
  active: IslandPanelId;
  navDir: number;
  reduce: boolean;
  resizing: boolean;
  showingOverlay: boolean;
  primary: CompactKind;
  showLyricPill: boolean;
  lyricsOpen: boolean;
  media: MediaSnapshot | null;
  mediaActive: boolean;
  artUrl: string | null;
  accentColor: string;
  focus: FocusState | null;
  screenTime?: IslandScreenTimePayload | null;
  upcoming: IslandEvent | null;
  weather: WeatherSnapshot | null;
  weatherCompact: boolean;
  sysSnap?: IslandSystemSnapshot | null;
  yp?: YearProgress;
  taskProgress: { label: string; pct: number } | null;
  micMuted: boolean;
  keepAwake: boolean;
  now: number;
}) {
  const isClosing = mode === 'collapsed';
  const morphTransition: Transition = reduce || resizing ? { duration: 0 } : isClosing ? MORPH_CLOSE : MORPH_OPEN;

  // ── 1. 音乐专辑封面常驻形变（收起 20 / 歌词 22 ↔ 悬停 42 ↔ 展开 54 / 歌词展宽 50） ──
  const mediaInCompactOrPeek = !showingOverlay && mode !== 'expanded' && primary === 'media' && Boolean(media?.active);
  const mediaInExpanded = !showingOverlay && mode === 'expanded' && active === 'media' && mediaActive && Boolean(media?.active);
  const showMediaArt = mediaInCompactOrPeek || mediaInExpanded;

  const artTarget = mediaInExpanded
    ? {
        x: 20,
        y: 44,
        size: lyricsOpen ? 50 : 54,
        radius: 12,
        dimmed: !media?.playing,
      }
    : mode === 'peek'
      ? {
          x: 12,
          y: 11,
          size: 42,
          radius: 11,
          dimmed: !media?.playing,
        }
      : showLyricPill
        ? {
            x: 8,
            y: 6,
            size: 22,
            radius: 6,
            dimmed: false,
          }
        : {
            x: 14,
            y: 7,
            size: 20,
            radius: 6,
            dimmed: false,
          };

  // ── 2. 音乐实时频谱常驻形变（收起右侧 4 柱 ↔ 展开 MediaPanel 右上 6 柱） ──
  const showEqCompact = !showingOverlay && mode === 'collapsed' && primary === 'media' && Boolean(media?.active);
  const showEqExpanded = mediaInExpanded && !lyricsOpen;
  const showEq = showEqCompact || showEqExpanded;
  const eqTarget = showEqExpanded
    ? { right: 20, y: 63, height: 16, expanded: true }
    : { right: showLyricPill ? 13 : 15, y: 10, height: 14, expanded: false };

  // ── 3. 非媒体主活动徽章常驻形变（收起 20×20 裸图标 ↔ 悬停 38×38 圆角浅底徽章） ──
  const badgeKind =
    !showingOverlay && mode !== 'expanded'
      ? resolveHeroBadgeKind({
          primary,
          focus,
          screenTime,
          upcoming,
          weather,
          weatherCompact,
          sysSnap,
          yp,
          taskActive: taskProgress !== null,
          micMuted,
          keepAwake,
          now,
        })
      : null;
  const badgeInPeek = mode === 'peek';

  const focusColor = focusAccentColor(focus);
  const stVis = badgeKind === 'screentime' ? resolveScreenTimeVisual(screenTime, now) : null;
  const calCd = badgeKind === 'calendar' && upcoming ? eventCountdown(upcoming, now) : null;
  const sysMemPct = sysSnap ? Math.max(0, Math.min(100, Math.round(sysSnap.memPct))) : 0;
  const sysPeak = sysSnap ? Math.max(Math.round(sysSnap.cpuPct), sysMemPct) : 0;
  const sysColor = sysPeak >= 85 ? '#ff453a' : sysPeak >= 65 ? ISLAND_COLORS.orange : '#38bdf8';

  const badgeSurface = (() => {
    const baseHex =
      badgeKind === 'focus'
        ? focusColor
        : badgeKind === 'screentime'
          ? (stVis?.color ?? '#818cf8')
          : badgeKind === 'calendar'
            ? (calCd?.color ?? ISLAND_COLORS.green)
            : badgeKind === 'system'
              ? sysColor
              : badgeKind === 'year'
                ? '#af52de'
                : badgeKind === 'input'
                  ? '#ff375f'
                  : badgeKind === 'weather' || badgeKind === 'task'
                    ? '#38bdf8'
                    : badgeKind === 'mic'
                      ? '#ff453a'
                      : badgeKind === 'awake'
                        ? '#ff9f0a'
                        : '#ffffff';
    const alpha = !badgeInPeek ? 0 : badgeKind === 'clock' ? 0.08 : badgeKind === 'weather' ? 0.14 : 0.18;
    return {
      bg: hexAlpha(baseHex, alpha),
      ring: badgeInPeek ? 'inset 0 0 0 0.5px rgba(255, 255, 255, 0.14)' : 'inset 0 0 0 0.5px rgba(255, 255, 255, 0)',
    };
  })();

  const artVariants = {
    initial: (dir?: number) => {
      const d = dir ?? navDir;
      return reduce
        ? {
            x: artTarget.x,
            y: artTarget.y,
            width: artTarget.size,
            height: artTarget.size,
            borderRadius: artTarget.radius,
            opacity: 0,
          }
        : {
            x: artTarget.x + d * 18,
            y: artTarget.y + (d === 0 ? -3 : 0),
            width: artTarget.size,
            height: artTarget.size,
            borderRadius: artTarget.radius,
            scale: d === 0 ? 0.92 : 0.98,
            opacity: 0,
          };
    },
    animate: {
      x: artTarget.x,
      y: artTarget.y,
      width: artTarget.size,
      height: artTarget.size,
      borderRadius: artTarget.radius,
      scale: artTarget.dimmed ? 0.92 : 1,
      opacity: artTarget.dimmed ? 0.78 : 1,
      transition: {
        x: morphTransition,
        y: morphTransition,
        width: morphTransition,
        height: morphTransition,
        borderRadius: morphTransition,
        scale: reduce ? { duration: 0 } : { type: 'spring' as const, stiffness: 460, damping: 34 },
        opacity: { duration: 0.14, ease: 'easeOut' as const },
      },
    },
    exit: (dir?: number) => {
      const d = dir ?? navDir;
      return reduce
        ? { opacity: 0, transition: { duration: 0.09 } }
        : {
            x: artTarget.x + d * -14,
            scale: 0.94,
            opacity: 0,
            transition: { duration: 0.11, ease: [0.4, 0, 1, 1] as const },
          };
    },
  };

  return (
    <div className="isl-hero-layer" aria-hidden="true">
      {/* 1. 常驻零闪烁音乐封面 */}
      <AnimatePresence initial={false} custom={navDir}>
        {showMediaArt && (
          <motion.div
            key="hero-media-art"
            className="isl-hero-art"
            custom={navDir}
            variants={artVariants}
            initial="initial"
            animate="animate"
            exit="exit"
          >
            <SmoothArtImage artUrl={artUrl} iconSize={Math.round(artTarget.size * 0.44)} />
          </motion.div>
        )}
      </AnimatePresence>

      {/* 2. 常驻声波频谱（直连 audioLevelStore 写 DOM transform，0Hz React 重渲染） */}
      <AnimatePresence initial={false} custom={navDir}>
        {showEq && (
          <HeroEqualizer
            key="hero-media-eq"
            playing={Boolean(media?.playing)}
            expanded={eqTarget.expanded}
            accentColor={accentColor}
            navDir={navDir}
            eqTarget={eqTarget}
            morphTransition={morphTransition}
            reduce={reduce}
          />
        )}
      </AnimatePresence>

      {/* 3. 非媒体活动徽章常驻形变（收起态 20px 图标 ↔ 悬停态 38px 浅底圆角徽章） */}
      <AnimatePresence initial={false}>
        {badgeKind && (
          <motion.div
            key={`hero-badge-${badgeKind}`}
            className="isl-hero-badge"
            initial={{
              x: badgeInPeek ? 12 : 14,
              y: badgeInPeek ? 13 : 7,
              width: badgeInPeek ? 38 : 20,
              height: badgeInPeek ? 38 : 20,
              borderRadius: badgeInPeek ? 11 : 10,
              backgroundColor: badgeSurface.bg,
              boxShadow: badgeSurface.ring,
              opacity: 0,
              scale: 0.88,
            }}
            animate={{
              x: badgeInPeek ? 12 : 14,
              y: badgeInPeek ? 13 : 7,
              width: badgeInPeek ? 38 : 20,
              height: badgeInPeek ? 38 : 20,
              borderRadius: badgeInPeek ? 11 : 10,
              backgroundColor: badgeSurface.bg,
              boxShadow: badgeSurface.ring,
              opacity: 1,
              scale: 1,
            }}
            exit={{
              opacity: 0,
              scale: 0.86,
              transition: { duration: 0.1, ease: [0.4, 0, 1, 1] },
            }}
            transition={{
              x: morphTransition,
              y: morphTransition,
              width: morphTransition,
              height: morphTransition,
              borderRadius: morphTransition,
              backgroundColor: { duration: 0.18, ease: 'easeOut' },
              boxShadow: { duration: 0.18, ease: 'easeOut' },
              scale: morphTransition,
              opacity: { duration: 0.12, ease: 'easeOut' },
            }}
          >
            {badgeKind === 'focus' && focus && (
              <motion.span
                className="isl-hero-badge__inner"
                animate={{ scale: badgeInPeek ? 1 : 0.58 }}
                transition={morphTransition}
              >
                <HeroProgressRing progress={focus.progress} color={focusColor} size={30} stroke={2.8} />
                <motion.span
                  className="isl-pcard__ring-ico"
                  style={{ color: focusColor }}
                  animate={{ opacity: badgeInPeek ? 1 : 0, scale: badgeInPeek ? 1 : 0.55 }}
                  transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
                >
                  <Timer size={13} strokeWidth={2.3} className="isl-liv-timer" />
                </motion.span>
              </motion.span>
            )}

            {badgeKind === 'screentime' && screenTime && (
              <motion.span
                className="isl-hero-badge__inner"
                animate={{ scale: badgeInPeek ? 1 : 0.58 }}
                transition={morphTransition}
              >
                <HeroProgressRing
                  progress={stVis?.progress ?? Math.max(0.08, Math.min(1, (screenTime.todayFocusPct || 0) / 100))}
                  color={stVis?.color ?? '#14d4c8'}
                  size={30}
                  stroke={2.8}
                />
                <motion.span
                  className="isl-pcard__ring-ico"
                  style={{ color: stVis?.color ?? '#14d4c8' }}
                  animate={{ opacity: badgeInPeek ? 1 : 0, scale: badgeInPeek ? 1 : 0.55 }}
                  transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
                >
                  {screenTime?.scene === 'rest' ? (
                    <Coffee size={12} strokeWidth={2.3} />
                  ) : screenTime?.scene === 'privacy' || screenTime?.privacyShield ? (
                    <Shield size={12} strokeWidth={2.3} />
                  ) : screenTime?.scene === 'video_learn' ? (
                    <GraduationCap size={12} strokeWidth={2.3} />
                  ) : screenTime?.scene === 'call' ? (
                    <Mic size={12} strokeWidth={2.3} />
                  ) : (
                    <Hourglass size={12} strokeWidth={2.3} className="isl-liv-hourglass" />
                  )}
                </motion.span>
              </motion.span>
            )}

            {badgeKind === 'calendar' && calCd && (
              <motion.span
                className="isl-hero-badge__inner"
                animate={{ scale: badgeInPeek ? 1 : 0.58 }}
                transition={morphTransition}
              >
                <HeroProgressRing progress={calCd.progress} color={calCd.color} size={30} stroke={2.8} />
                <motion.span
                  className="isl-pcard__ring-ico"
                  style={{ color: calCd.color }}
                  animate={{ opacity: badgeInPeek ? 1 : 0, scale: badgeInPeek ? 1 : 0.55 }}
                  transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
                >
                  <Clock3 size={12} strokeWidth={2.3} />
                </motion.span>
              </motion.span>
            )}

            {badgeKind === 'task' && taskProgress && (
              <motion.span
                className="isl-hero-badge__inner"
                animate={{ scale: badgeInPeek ? 1 : 0.62 }}
                transition={morphTransition}
              >
                <HeroProgressRing progress={taskProgress.pct / 100} color="#38bdf8" size={28} stroke={2.8} />
              </motion.span>
            )}

            {badgeKind === 'weather' && weather && (
              <motion.span
                className="isl-hero-badge__inner"
                animate={{ scale: badgeInPeek ? 1 : 0.78 }}
                transition={morphTransition}
              >
                <WeatherGlyph code={weather.weatherCode} isDay={weather.isDay} size={22} dimmed={weather.stale} />
              </motion.span>
            )}

            {badgeKind === 'mic' && (
              <motion.span
                className="isl-hero-badge__inner"
                style={{ color: badgeInPeek ? '#ff6961' : '#ff453a' }}
                animate={{ scale: badgeInPeek ? 1.06 : 0.94 }}
                transition={morphTransition}
              >
                <MicOff size={15} strokeWidth={2.2} />
              </motion.span>
            )}

            {badgeKind === 'awake' && (
              <motion.span
                className="isl-hero-badge__inner"
                style={{ color: badgeInPeek ? '#ffb340' : ISLAND_COLORS.orange }}
                animate={{ scale: badgeInPeek ? 1.06 : 0.94 }}
                transition={morphTransition}
              >
                <LivingCoffeeGlyph size={16} color="currentColor" />
              </motion.span>
            )}

            {badgeKind === 'system' && sysSnap && (
              <motion.span
                className="isl-hero-badge__inner"
                animate={{ scale: badgeInPeek ? 1 : 0.58 }}
                transition={morphTransition}
              >
                <HeroProgressRing progress={Math.max(0.06, sysMemPct / 100)} color={sysColor} size={30} stroke={2.8} />
                <motion.span
                  className="isl-pcard__ring-ico"
                  style={{ color: sysColor }}
                  animate={{ opacity: badgeInPeek ? 1 : 0, scale: badgeInPeek ? 1 : 0.55 }}
                  transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
                >
                  <Activity size={12} strokeWidth={2.3} className="isl-liv-pulse" />
                </motion.span>
              </motion.span>
            )}

            {badgeKind === 'year' && yp && (
              <motion.span
                className="isl-hero-badge__inner"
                animate={{ scale: badgeInPeek ? 1 : 0.58 }}
                transition={morphTransition}
              >
                <HeroProgressRing
                  progress={Math.max(0.05, Math.min(1, yp.pct / 100))}
                  color="#af52de"
                  size={30}
                  stroke={2.8}
                />
                <motion.span
                  className="isl-pcard__ring-ico"
                  style={{ color: '#af52de' }}
                  animate={{ opacity: badgeInPeek ? 1 : 0, scale: badgeInPeek ? 1 : 0.55 }}
                  transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
                >
                  <CalendarDays size={12} strokeWidth={2.2} />
                </motion.span>
              </motion.span>
            )}

            {badgeKind === 'input' && (
              <motion.span
                className="isl-hero-badge__inner"
                style={{ color: '#ff375f' }}
                animate={{ scale: badgeInPeek ? 1.06 : 0.94 }}
                transition={morphTransition}
              >
                <Keyboard size={15} strokeWidth={2.2} />
              </motion.span>
            )}

            {badgeKind === 'clock' && (
              <motion.span
                className="isl-hero-badge__inner"
                animate={{ scale: badgeInPeek ? 1.05 : 0.96 }}
                transition={morphTransition}
              >
                <CalendarMiniGlyph color={badgeInPeek ? 'rgba(255,255,255,0.78)' : 'rgba(255,255,255,0.55)'} />
              </motion.span>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
});
