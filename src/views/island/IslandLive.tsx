// 灵动岛的实时活动与临时提示胶囊：
// - EqualizerBars / MediaArt：实时音频声波与封面基础组件
// - OrbitBubble / OrbitGooPair：多活动同时在线时的左右悬浮小圆泡与液体融球桥接
// - BannerContent（Volume / Device / Power / Copy / Notice / Reminder 等）：临时提示胶囊

import { motion } from 'framer-motion';
import {
  AlertCircle,
  AlertTriangle,
  BellRing,
  Bluetooth,
  Check,
  CheckCircle2,
  ClipboardCheck,
  Clock3,
  CloudRain,
  Coffee,
  Copy,
  Eye,
  FileText,
  Folder,
  Gamepad2,
  GraduationCap,
  Headphones,
  Hourglass,
  Info,
  KeyRound,
  Keyboard,
  Laptop,
  Link2,
  Mic,
  MicOff,
  Moon,
  Mouse,
  Pause,
  Pin,
  RotateCcw,
  Shield,
  Smartphone,
  Sparkles,
  Speaker,
  Timer,
  Volume1,
  Volume2,
  VolumeX,
  Zap,
} from 'lucide-react';
import { memo, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { screenRecord } from '@/lib/ipc/screenRecord';
import { assetUrl } from '@/lib/platform';
import type {
  ClipDetail,
  IslandDeviceKind,
  IslandDevicePayload,
  IslandHealthReminderPayload,
  IslandNoticePayload,
  IslandPowerPayload,
  IslandScreenTimePayload,
  IslandVolumePayload,
  MediaSnapshot,
  NoteTrigger,
  ScreenTimeUiMode,
  WeatherAlertPayload,
  WeatherSnapshot,
  WeatherUnit,
} from '@/lib/types';

import { getLatestAudioLevel, subscribeAudioLevel } from './audioLevelStore';

import {
  equalizerHeights,
  eventCountdown,
  focusAccentColor,
  formatOrbitCountdown,
  ISLAND_COLORS,
  resolveScreenTimeVisual,
  screenTimeCaption,
  type ActivityKind,
  type FocusState,
  type IslandEvent,
} from './islandData';
import { SmoothArtImage } from './IslandHeroMorph';
import { WeatherGlyph } from './WeatherGlyph';
import { formatTemp, formatTempFigure, weatherHeroTheme } from './weatherUtils';

export type MediaAction = 'toggle' | 'next' | 'prev' | 'seek';

export type IslandBanner =
  | { kind: 'volume'; data: IslandVolumePayload; key: number }
  | { kind: 'device'; data: IslandDevicePayload; key: number }
  | { kind: 'power'; data: IslandPowerPayload; key: number }
  | { kind: 'reminder'; title: string; trigger: NoteTrigger | null; key: number }
  | { kind: 'weatherAlert'; data: WeatherAlertPayload; key: number }
  | { kind: 'drift'; data: IslandScreenTimePayload; key: number }
  | { kind: 'healthReminder'; data: IslandHealthReminderPayload; key: number }
  | { kind: 'copy'; clip: ClipDetail; key: number }
  | { kind: 'notice'; data: IslandNoticePayload; key: number };

/* ───────────────────────── 声波与封面 ───────────────────────── */

export const EqualizerBars = memo(function EqualizerBars({
  peak,
  playing,
  phase,
  count = 6,
  compact = false,
  color,
}: {
  peak?: number;
  playing: boolean;
  phase?: number;
  count?: number;
  compact?: boolean;
  color?: string;
}) {
  const containerRef = useRef<HTMLSpanElement>(null);
  const manualMode = peak !== undefined;

  useEffect(() => {
    if (manualMode) return;
    const apply = (p: number, ph: number, isPlaying: boolean) => {
      const el = containerRef.current;
      if (!el) return;
      const hs = equalizerHeights(p, isPlaying, ph, count);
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
  }, [manualMode, playing, count]);

  const initialHeights = equalizerHeights(manualMode ? peak : 0, manualMode ? playing : false, phase ?? 0, count);
  return (
    <span
      ref={containerRef}
      className={`isl-eq${compact ? ' is-compact' : ''}${playing ? ' is-playing' : ''}`}
      style={color ? ({ '--eq-color': color } as React.CSSProperties) : undefined}
      aria-hidden="true"
    >
      {initialHeights.map((h, i) => (
        <i key={i} style={{ transform: `scaleY(${h.toFixed(3)})` }} />
      ))}
    </span>
  );
});

export function MediaArt({
  artUrl,
  size = 52,
  radius = 12,
  round = false,
  dimmed = false,
}: {
  artUrl: string | null;
  size?: number;
  radius?: number;
  round?: boolean;
  dimmed?: boolean;
  hero?: boolean;
}) {
  const r = round ? '50%' : `${radius}px`;
  return (
    <span className={`isl-art${dimmed ? ' is-paused' : ''}`} style={{ width: size, height: size, borderRadius: r }}>
      <SmoothArtImage artUrl={artUrl} iconSize={Math.max(12, Math.round(size * 0.44))} />
    </span>
  );
}

/* ───────────────────────── 左右伴随小圆泡 & 液体融球桥接 ───────────────────────── */

export const ORBIT_BUBBLE_SIZE = 34;

/**
 * 伴随圆泡退场语义：
 * - merge：收起态下活动自然完成/暂停/切换 → 液体融球吸回 34px 岛体
 * - swallow：悬停灵动岛展开为 peek → 圆泡原地轻柔微缩并被扩大的岛体顺势吞没
 * - vanish：点击圆泡或展开大面板 → 极速静默原地消散，零边缘分心
 */
export type OrbitExitMode = 'merge' | 'swallow' | 'vanish';

export interface OrbitMotionCtx {
  exitMode: OrbitExitMode;
  enterDelay: number;
}

/** 与 IslandView OPEN_SPRING (400/30) / CLOSE_SPRING (520/42) 对齐的匹配弹簧 */
const ORBIT_SPLIT_SPRING = { type: 'spring' as const, stiffness: 400, damping: 30, mass: 1 };
const ORBIT_MERGE_SPRING = { type: 'spring' as const, stiffness: 460, damping: 38, mass: 1 };
const ORBIT_SWALLOW_SPRING = { type: 'spring' as const, stiffness: 420, damping: 34, mass: 1 };

function orbitPullOffset(side: 'left' | 'right', floating: boolean): number {
  const dist = floating ? 34 : 38;
  return side === 'left' ? dist : -dist;
}

/** 充当整个 34px 伴随圆泡外边框的环形进度条（边缘贴合圆球轮廓，零冗余内边距）。 */
function OrbitBorderRing({ progress, color }: { progress: number; color: string }) {
  const size = ORBIT_BUBBLE_SIZE;
  const stroke = 2.6;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const clamped = Math.max(0, Math.min(1, progress));
  return (
    <svg
      className="isl-bubble__border-svg"
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      style={{ transform: 'rotate(-90deg)' }}
      aria-hidden="true"
    >
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        stroke="rgba(255,255,255,0.14)"
        strokeWidth={stroke}
        fill="none"
      />
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        stroke={color}
        strokeWidth={stroke}
        fill="none"
        strokeLinecap="round"
        strokeDasharray={c}
        strokeDashoffset={c * (1 - clamped)}
        style={{ transition: 'stroke-dashoffset 560ms cubic-bezier(0.22, 1, 0.36, 1), stroke 260ms ease' }}
      />
    </svg>
  );
}

/**
 * 融球液体轮廓桥接层（位于独立居中的 .isl-orbits 容器内，与 .isl-pill 解耦）：
 * - 仅在收起态分裂（入场）与收起态纯合并（exitMode === 'merge'）时渲染液桥；
 * - 悬停吞没（swallow）与点击展开（vanish）时立即退出，绝不在变高的胶囊边缘露出生硬的黑块。
 */
export const OrbitGooPair = memo(function OrbitGooPair({
  side,
  floating,
  glass = false,
  motionCtx,
}: {
  side: 'left' | 'right';
  floating: boolean;
  glass?: boolean;
  motionCtx: OrbitMotionCtx;
}) {
  const pullX = orbitPullOffset(side, floating);
  const peak = glass ? 0.86 : 1;
  // 分裂入场结束（opacity 归 0）后卸掉 SVG 高斯模糊滤镜，静止态零 GPU 合成层常驻；退场合并时立刻恢复
  const [filterIdle, setFilterIdle] = useState(false);

  const pairVariants = {
    initial: (ctx?: OrbitMotionCtx) => {
      const c = ctx ?? motionCtx;
      return { opacity: c.enterDelay > 0 ? 0 : peak };
    },
    animate: (ctx?: OrbitMotionCtx) => {
      const c = ctx ?? motionCtx;
      return {
        opacity: [peak, peak, 0],
        transition: { duration: 0.44, delay: c.enterDelay, times: [0, 0.72, 1], ease: 'easeOut' as const },
      };
    },
    exit: (ctx?: OrbitMotionCtx) => {
      const c = ctx ?? motionCtx;
      return c.exitMode === 'merge'
        ? {
            opacity: [peak, peak, 0],
            transition: { duration: 0.28, times: [0, 0.82, 1], ease: 'easeIn' as const },
          }
        : {
            opacity: 0,
            transition: { duration: 0.04 },
          };
    },
  };

  const orbVariants = {
    initial: { x: pullX, scale: 0.72 },
    animate: (ctx?: OrbitMotionCtx) => {
      const c = ctx ?? motionCtx;
      return {
        x: 0,
        scale: 1,
        transition: { ...ORBIT_SPLIT_SPRING, delay: c.enterDelay },
      };
    },
    exit: (ctx?: OrbitMotionCtx) => {
      const c = ctx ?? motionCtx;
      return c.exitMode === 'merge'
        ? { x: pullX, scale: 0.72, transition: ORBIT_MERGE_SPRING }
        : { opacity: 0, transition: { duration: 0.04 } };
    },
  };

  return (
    <motion.div
      className={`isl-goo__pair isl-goo__pair--${side}${floating ? ' is-floating' : ''}${glass ? ' is-glass' : ''}${filterIdle ? ' is-idle' : ''}`}
      custom={motionCtx}
      variants={pairVariants}
      initial="initial"
      animate="animate"
      exit="exit"
      onAnimationStart={() => setFilterIdle(false)}
      onAnimationComplete={(def) => {
        if (def === 'animate') setFilterIdle(true);
      }}
    >
      <span className={`isl-goo__cap isl-goo__cap--${side}${floating ? ' is-floating' : ''}`} />
      <motion.span
        className={`isl-goo__orb isl-goo__orb--${side}${floating ? ' is-floating' : ''}`}
        custom={motionCtx}
        variants={orbVariants}
      />
    </motion.div>
  );
});

export const OrbitBubble = memo(function OrbitBubble({
  side,
  kind,
  floating,
  glass = false,
  reduce = false,
  motionCtx,
  media,
  artUrl,
  accentColor,
  focus,
  screenTime,
  upcoming,
  weather,
  weatherUnit = 'c',
  now,
  taskPct,
  onSelect,
  onHover,
}: {
  side: 'left' | 'right';
  kind: ActivityKind;
  floating: boolean;
  glass?: boolean;
  reduce?: boolean;
  motionCtx: OrbitMotionCtx;
  media: MediaSnapshot | null;
  artUrl: string | null;
  accentColor: string;
  focus: FocusState | null;
  screenTime?: IslandScreenTimePayload | null;
  upcoming: IslandEvent | null;
  weather: WeatherSnapshot | null;
  weatherUnit?: WeatherUnit;
  now: number;
  taskPct?: number;
  onSelect: (kind: ActivityKind) => void;
  onHover?: () => void;
}) {
  const { t } = useTranslation();
  const pullX = orbitPullOffset(side, floating);
  const inwardDir = side === 'left' ? 1 : -1;
  const hasProgressRing =
    kind === 'focus' || kind === 'calendar' || kind === 'task' || kind === 'screentime';
  const focusColor = focusAccentColor(focus);
  const stVis = kind === 'screentime' ? resolveScreenTimeVisual(screenTime, now) : null;
  const calCd = kind === 'calendar' && upcoming ? eventCountdown(upcoming, now) : null;
  const weatherTint =
    kind === 'weather' && weather ? weatherHeroTheme(weather.weatherCode, weather.isDay).bg : undefined;

  const titleText =
    kind === 'calendar' && upcoming && calCd
      ? `${upcoming.title} · ${calCd.clockLabel}`
      : kind === 'screentime' && screenTime && stVis
        ? `${
            screenTime.privacyBlur || screenTime.scene === 'privacy' || screenTime.privacyShield
              ? t('island.screentime')
              : screenTime.appName || t('island.screentime')
          } · ${stVis.compactLabel}`
        : kind === 'weather' && weather && weather.temperature !== null
        ? `${weather.displayName} ${formatTemp(weather.temperature, weatherUnit)}`
        : kind === 'focus' && focus
          ? `${focus.label || t('island.focus')} · ${formatOrbitCountdown(focus.remainingMs)}`
          : kind === 'task'
            ? `${t('island.task')} ${Math.round(taskPct ?? 0)}%`
            : t(`island.${kind}`);

  const buttonVariants = {
    initial: (ctx?: OrbitMotionCtx) => {
      const c = ctx ?? motionCtx;
      return reduce
        ? { opacity: 0 }
        : { x: pullX, scale: 0.72, opacity: c.enterDelay > 0 ? 0 : 1 };
    },
    animate: (ctx?: OrbitMotionCtx) => {
      const c = ctx ?? motionCtx;
      return reduce
        ? { opacity: 1, transition: { duration: 0.14 } }
        : {
            x: 0,
            scale: 1,
            opacity: 1,
            transition: {
              x: { ...ORBIT_SPLIT_SPRING, delay: c.enterDelay },
              scale: { ...ORBIT_SPLIT_SPRING, delay: c.enterDelay },
              opacity: { duration: 0.08, delay: c.enterDelay },
            },
          };
    },
    exit: (ctx?: OrbitMotionCtx) => {
      const c = ctx ?? motionCtx;
      if (reduce) return { opacity: 0, transition: { duration: 0.1 } };
      if (c.exitMode === 'vanish') {
        // 点击圆泡 / 展开大面板：原地静默 85ms 淡出，零向外甩动与边缘分心
        return {
          x: inwardDir * 6,
          scale: 0.88,
          opacity: 0,
          transition: { duration: 0.085, ease: [0.22, 1, 0.36, 1] as const },
        };
      }
      if (c.exitMode === 'swallow') {
        // 悬停 peek：岛体原地向外扩过圆泡位置，圆泡顺势轻柔微缩被胶囊平稳吞没
        return {
          x: inwardDir * 14,
          scale: 0.82,
          opacity: 0,
          transition: {
            x: ORBIT_SWALLOW_SPRING,
            scale: ORBIT_SWALLOW_SPRING,
            opacity: { duration: 0.13, ease: [0.32, 0, 0.67, 0] as const },
          },
        };
      }
      // 纯状态合并（merge）：沿液桥平滑吸回 34px 岛体
      return {
        x: pullX,
        scale: 0.72,
        opacity: [1, 1, 0],
        transition: {
          x: ORBIT_MERGE_SPRING,
          scale: ORBIT_MERGE_SPRING,
          opacity: { duration: 0.26, times: [0, 0.78, 1] },
        },
      };
    },
  };

  const faceVariants = {
    initial: reduce ? { opacity: 1, scale: 1 } : { opacity: 0, scale: 0.82 },
    animate: (ctx?: OrbitMotionCtx) => {
      const c = ctx ?? motionCtx;
      return reduce
        ? { opacity: 1, scale: 1 }
        : {
            opacity: 1,
            scale: 1,
            transition: { duration: 0.18, delay: c.enterDelay + 0.05, ease: [0.22, 1, 0.36, 1] as const },
          };
    },
    exit: (ctx?: OrbitMotionCtx) => {
      const c = ctx ?? motionCtx;
      return reduce
        ? { opacity: 0 }
        : c.exitMode === 'vanish'
          ? { opacity: 0, transition: { duration: 0.06 } }
          : { opacity: 0, scale: 0.84, transition: { duration: 0.08, ease: [0.4, 0, 1, 1] as const } };
    },
  };

  return (
    <motion.button
      type="button"
      className={[
        'isl-bubble',
        `isl-bubble--${side}`,
        floating ? 'is-floating' : '',
        glass ? 'is-glass' : '',
        hasProgressRing ? 'has-ring' : '',
        kind === 'weather' ? 'is-weather' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      style={weatherTint ? ({ '--orb-tint': weatherTint } as React.CSSProperties) : undefined}
      aria-label={titleText}
      title={titleText}
      custom={motionCtx}
      variants={buttonVariants}
      initial="initial"
      animate="animate"
      exit="exit"
      whileHover={
        reduce ? undefined : { scale: 1.04, transition: { type: 'spring', stiffness: 520, damping: 34 } }
      }
      whileTap={
        reduce ? undefined : { scale: 0.95, transition: { type: 'spring', stiffness: 560, damping: 34 } }
      }
      onMouseEnter={onHover}
      onClick={(e) => {
        e.stopPropagation();
        onSelect(kind);
      }}
    >
      <motion.span className="isl-bubble__face" custom={motionCtx} variants={faceVariants}>
        {kind === 'focus' && (
          <>
            <OrbitBorderRing progress={focus ? focus.progress : 0} color={focusColor} />
            <span className="isl-bubble__metric" style={{ color: focus?.paused ? 'rgba(255,255,255,0.62)' : focusColor }}>
              {focus?.paused ? (
                <Pause size={11} fill="currentColor" strokeWidth={0} />
              ) : (
                <>
                  <Timer size={8} strokeWidth={2.4} className="isl-bubble__mini-ico" />
                  <span className="isl-bubble__val cn-numeric">
                    {formatOrbitCountdown(focus ? focus.remainingMs : 0)}
                  </span>
                </>
              )}
            </span>
          </>
        )}

        {kind === 'screentime' && stVis && (
          <>
            <OrbitBorderRing progress={stVis.progress} color={stVis.color} />
            <span className="isl-bubble__metric" style={{ color: stVis.color }}>
              {screenTime?.scene === 'privacy' || screenTime?.privacyShield ? (
                <Shield size={13} strokeWidth={2.3} />
              ) : screenTime?.scene === 'rest' ? (
                <>
                  <Coffee size={8} strokeWidth={2.4} className="isl-bubble__mini-ico" />
                  <span className="isl-bubble__val cn-numeric">{stVis.orbitLabel}</span>
                </>
              ) : screenTime?.scene === 'video_learn' ? (
                <>
                  <GraduationCap size={8} strokeWidth={2.4} className="isl-bubble__mini-ico" />
                  <span className="isl-bubble__val cn-numeric">{stVis.orbitLabel}</span>
                </>
              ) : screenTime?.scene === 'call' ? (
                <>
                  <Mic size={8} strokeWidth={2.4} className="isl-bubble__mini-ico" />
                  <span className="isl-bubble__val cn-numeric">{stVis.orbitLabel}</span>
                </>
              ) : (
                <>
                  <Hourglass size={8} strokeWidth={2.4} className="isl-bubble__mini-ico" />
                  <span className="isl-bubble__val cn-numeric">{stVis.orbitLabel}</span>
                </>
              )}
            </span>
          </>
        )}

        {kind === 'calendar' && (
          <>
            <OrbitBorderRing progress={calCd ? calCd.progress : 0} color={calCd ? calCd.color : ISLAND_COLORS.green} />
            <span className="isl-bubble__metric" style={{ color: calCd ? calCd.color : ISLAND_COLORS.green }}>
              <Clock3 size={8} strokeWidth={2.4} className="isl-bubble__mini-ico" />
              <span className="isl-bubble__val cn-numeric">{calCd ? calCd.shortLabel : '0m'}</span>
            </span>
          </>
        )}

        {kind === 'task' && (
          <>
            <OrbitBorderRing progress={(taskPct ?? 0) / 100} color="#38bdf8" />
            <span className="isl-bubble__val is-solo cn-numeric" style={{ color: '#bae6fd' }}>
              {Math.round(taskPct ?? 0)}%
            </span>
          </>
        )}

        {kind === 'weather' && weather && weather.temperature !== null && (
          <span className="isl-bubble__weather">
            <WeatherGlyph
              code={weather.weatherCode}
              isDay={weather.isDay}
              size={13}
              variant="color"
              dimmed={weather.stale}
            />
            <span className="isl-bubble__wtemp cn-numeric">
              {formatTempFigure(weather.temperature, weatherUnit)}°
            </span>
          </span>
        )}

        {kind === 'recording' && <i className="isl-rec-dot is-lg" aria-hidden="true" />}

        {kind === 'media' &&
          (artUrl ? (
            <MediaArt artUrl={artUrl} size={26} round />
          ) : (
            <EqualizerBars
              playing={Boolean(media?.playing)}
              count={3}
              compact
              color={accentColor}
            />
          ))}

        {kind === 'mic' && <MicOff size={15} strokeWidth={2.2} style={{ color: '#ff453a' }} />}
        {kind === 'awake' && <Coffee size={15} strokeWidth={2.2} style={{ color: ISLAND_COLORS.orange }} />}
      </motion.span>
    </motion.button>
  );
});

/* ───────────────────────── 临时提示胶囊（音量 / 设备 / 复制 / 通知） ───────────────────────── */

function DeviceIcon({ kind }: { kind: IslandDeviceKind }) {
  const props = { size: 22, strokeWidth: 1.9 };
  switch (kind) {
    case 'headphones':
      return <Headphones {...props} />;
    case 'speaker':
      return <Speaker {...props} />;
    case 'keyboard':
      return <Keyboard {...props} />;
    case 'mouse':
      return <Mouse {...props} />;
    case 'gamepad':
      return <Gamepad2 {...props} />;
    case 'phone':
      return <Smartphone {...props} />;
    case 'computer':
      return <Laptop {...props} />;
    default:
      return <Bluetooth {...props} />;
  }
}

function BatteryRing({ level }: { level: number }) {
  const size = 38;
  const stroke = 3.2;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const clamped = Math.max(0, Math.min(100, level));
  const color = clamped <= 10 ? '#ff453a' : clamped <= 20 ? ISLAND_COLORS.orange : ISLAND_COLORS.green;
  return (
    <span className="isl-bat">
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} style={{ transform: 'rotate(-90deg)' }} aria-hidden="true">
        <circle cx={size / 2} cy={size / 2} r={r} stroke="rgba(255,255,255,0.16)" strokeWidth={stroke} fill="none" />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          stroke={color}
          strokeWidth={stroke}
          fill="none"
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={c * (1 - clamped / 100)}
        />
      </svg>
      <strong className="cn-numeric" style={{ color }}>
        {clamped}
      </strong>
    </span>
  );
}

export const BannerContent = memo(function BannerContent({
  banner,
  screenTimeUiMode = 'full',
  onPinClip,
  onOpenClip,
  onReminderAction,
  onDismissBanner,
}: {
  banner: IslandBanner;
  screenTimeUiMode?: ScreenTimeUiMode;
  onPinClip: (id: number) => void;
  onOpenClip: (id: number) => void;
  onReminderAction: (trigger: NoteTrigger | null, action: 'done' | 'snooze') => void;
  onDismissBanner?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');

  if (banner.kind === 'volume') {
    const pct = Math.round(Math.max(0, Math.min(1, banner.data.level)) * 100);
    const muted = banner.data.muted || pct === 0;
    const Icon = muted ? VolumeX : pct < 48 ? Volume1 : Volume2;
    return (
      <div className={`isl-vol${muted ? ' is-muted' : ''}`}>
        <span className="isl-vol__icon">
          <Icon size={18} strokeWidth={2.1} />
        </span>
        <div className="isl-vol__bar">
          <span className="isl-vol__fill" style={{ width: `${muted ? 0 : pct}%` }} />
        </div>
        <span className="isl-vol__pct cn-numeric">{muted ? t('island.muted') : `${pct}%`}</span>
      </div>
    );
  }

  if (banner.kind === 'power') {
    const { charging, batteryPct, lowBattery } = banner.data;
    const title = charging
      ? batteryPct >= 99
        ? t('island.fullyCharged')
        : t('island.charging')
      : lowBattery
        ? t('island.lowBattery')
        : t('island.onBattery');
    return (
      <div className={`isl-dev isl-power${charging ? ' is-charging' : lowBattery ? ' is-low' : ' is-disconnected'}`}>
        <span className="isl-dev__glow" aria-hidden="true" />
        <span className="isl-dev__icon">
          <Zap size={21} strokeWidth={2.1} fill={charging ? 'currentColor' : 'none'} />
        </span>
        <div className="isl-dev__text">
          <span className="isl-dev__status">{charging ? t('island.acPower') : t('island.sysBattery')}</span>
          <span className="isl-dev__name">{title}</span>
        </div>
        <BatteryRing level={batteryPct} />
      </div>
    );
  }

  if (banner.kind === 'reminder') {
    return (
      <div className="isl-rem">
        <span className="isl-rem__icon">
          <BellRing size={17} strokeWidth={2.2} />
        </span>
        <div className="isl-rem__text">
          <span className="isl-rem__sub">{t('island.reminderDue')}</span>
          <span className="isl-rem__title">{banner.title || t('island.focusDone')}</span>
        </div>
        <div className="isl-rem__acts">
          {banner.trigger && (
            <button
              type="button"
              className="isl-rem__btn"
              onClick={(e) => {
                e.stopPropagation();
                onReminderAction(banner.trigger, 'snooze');
              }}
            >
              +5m
            </button>
          )}
          <button
            type="button"
            className="isl-rem__btn is-done"
            aria-label={t('island.markDone')}
            onClick={(e) => {
              e.stopPropagation();
              onReminderAction(banner.trigger, 'done');
            }}
          >
            <Check size={13} strokeWidth={2.8} />
          </button>
        </div>
      </div>
    );
  }

  if (banner.kind === 'healthReminder') {
    const h = banner.data;
    const tone =
      h.kind === 'eye'
        ? '#30d158'
        : h.kind === 'late_night'
          ? '#a78bfa'
          : h.kind === 'app_limit'
            ? '#ff9f0a'
            : h.kind === 'weekly'
              ? '#f27a3e'
              : '#ff8a4c';
    const Icon =
      h.kind === 'eye'
        ? Eye
        : h.kind === 'late_night'
          ? Moon
          : h.kind === 'app_limit'
            ? Hourglass
            : h.kind === 'weekly'
              ? Sparkles
              : Coffee;
    const btnBase: React.CSSProperties = {
      height: 25,
      padding: '0 9px',
      borderRadius: 999,
      border: 'none',
      fontSize: 11,
      fontWeight: 600,
      cursor: 'pointer',
      display: 'inline-flex',
      alignItems: 'center',
      gap: 4,
      whiteSpace: 'nowrap',
    };
    return (
      <div
        style={{
          position: 'relative',
          width: '100%',
          height: '100%',
          padding: '0 14px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          color: '#fff',
          overflow: 'hidden',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <span
          aria-hidden="true"
          style={{
            position: 'absolute',
            inset: 0,
            background: `radial-gradient(circle at 22px 50%, ${tone}2b 0%, transparent 52%)`,
            pointerEvents: 'none',
          }}
        />
        <span
          style={{
            width: 34,
            height: 34,
            borderRadius: 11,
            flex: 'none',
            display: 'grid',
            placeItems: 'center',
            background: `${tone}24`,
            color: tone,
            position: 'relative',
          }}
        >
          <Icon size={17} strokeWidth={2.1} />
        </span>
        <div style={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: 2, position: 'relative' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <strong className="cn-truncate" style={{ fontSize: 12.5, fontWeight: 650, color: '#fff' }}>
              {h.title}
            </strong>
            {h.deferred && (
              <span
                style={{
                  fontSize: 9.5,
                  fontWeight: 600,
                  padding: '1px 6px',
                  borderRadius: 999,
                  background: 'rgba(255,255,255,0.12)',
                  color: 'rgba(255,255,255,0.72)',
                  flex: 'none',
                }}
              >
                {isZh ? '全屏已暂缓' : 'Deferred'}
              </span>
            )}
          </div>
          <span
            style={{
              fontSize: 11,
              color: 'rgba(255,255,255,0.76)',
              lineHeight: 1.32,
              display: '-webkit-box',
              WebkitLineClamp: 2,
              WebkitBoxOrient: 'vertical',
              overflow: 'hidden',
            }}
            title={h.body}
          >
            {h.body}
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 5, flex: 'none', position: 'relative' }}>
          {h.kind === 'sedentary' && (
            <button
              type="button"
              style={{ ...btnBase, background: `${tone}28`, color: tone }}
              onClick={() => {
                if (!h.preview) {
                  void screenRecord.islandRest(15).catch(() => undefined);
                }
                onDismissBanner?.();
              }}
            >
              <Coffee size={10.5} />
              <span>{isZh ? '歇 15m' : '15m'}</span>
            </button>
          )}
          {h.canSnooze && (
            <button
              type="button"
              style={{ ...btnBase, background: 'rgba(255,255,255,0.13)', color: 'rgba(255,255,255,0.9)' }}
              onClick={() => {
                if (!h.preview) {
                  void screenRecord.reminderSnooze(h.kind, h.snoozeMinutes || 10).catch(() => undefined);
                }
                onDismissBanner?.();
              }}
            >
              <span>{isZh ? '稍后' : 'Later'}</span>
            </button>
          )}
          <button
            type="button"
            style={{ ...btnBase, background: tone, color: '#141210' }}
            onClick={() => {
              if (!h.preview) {
                if (h.kind === 'weekly') {
                  void (
                    screenTimeUiMode === 'simple'
                      ? screenRecord.openSimpleWindow('report')
                      : screenRecord.openWindow('report')
                  ).catch(() => undefined);
                } else if (h.kind === 'app_limit') {
                  void (
                    screenTimeUiMode === 'simple'
                      ? screenRecord.openSimpleWindow('day')
                      : screenRecord.openWindow('overview')
                  ).catch(() => undefined);
                }
              }
              onDismissBanner?.();
            }}
          >
            <span>{h.button || (isZh ? '好的' : 'OK')}</span>
          </button>
        </div>
      </div>
    );
  }

  if (banner.kind === 'drift') {
    const d = banner.data;
    const hidden = d.capturePaused || d.privacyBlur || d.scene === 'privacy' || d.privacyShield;
    const kind = d.domain ? 'domain' : 'title';
    const pattern = (d.domain || d.subwindowName || d.exeKey).slice(0, 64);
    const btnBase: React.CSSProperties = {
      height: 24,
      padding: '0 8px',
      borderRadius: 999,
      border: 'none',
      fontSize: 11,
      fontWeight: 600,
      cursor: 'pointer',
      display: 'inline-flex',
      alignItems: 'center',
      gap: 4,
      whiteSpace: 'nowrap',
    };
    return (
      <div
        style={{
          width: '100%',
          height: '100%',
          padding: '0 14px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          color: '#fff',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
          <span style={{ fontSize: 10.5, fontWeight: 600, color: '#ff7a61' }}>
            {screenTimeCaption(d, t)}
          </span>
          <strong className="cn-truncate" style={{ fontSize: 12.5, maxWidth: 148 }}>
            {hidden ? t('island.screentime') : d.domain || d.appName}
          </strong>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 5, flex: 'none' }}>
          <button
            type="button"
            style={{ ...btnBase, background: 'rgba(255,107,74,0.2)', color: '#ff7a61' }}
            onClick={() => {
              void screenRecord.focusLastFlow().catch(() => undefined);
              onDismissBanner?.();
            }}
          >
            <RotateCcw size={10} />
            <span>
              {!hidden && d.returnAppName ? d.returnAppName.slice(0, 8) : isZh ? '切回' : 'Back'}
            </span>
          </button>
          <button
            type="button"
            style={{ ...btnBase, background: 'rgba(255,255,255,0.14)', color: '#fff' }}
            onClick={() => {
              void screenRecord.islandRest(15).catch(() => undefined);
              onDismissBanner?.();
            }}
          >
            <Coffee size={10} />
            <span>15m</span>
          </button>
          <button
            type="button"
            style={{ ...btnBase, background: 'rgba(255,255,255,0.14)', color: '#fff' }}
            onClick={() => {
              if (pattern) {
                void screenRecord
                  .islandNotDrift(kind, pattern, d.subwindowName || d.appName || pattern)
                  .catch(() => undefined);
              }
              onDismissBanner?.();
            }}
          >
            <Sparkles size={10} />
            <span>{isZh ? '不算' : 'OK'}</span>
          </button>
        </div>
      </div>
    );
  }

  if (banner.kind === 'weatherAlert') {
    const { kind, level, title, body, city } = banner.data;
    const toneColor =
      level === 'red'
        ? '#ff453a'
        : level === 'orange'
          ? '#ff9f0a'
          : level === 'yellow'
            ? '#ffd60a'
            : '#38bdf8';
    return (
      <div className="isl-walert" style={{ '--wa-color': toneColor } as React.CSSProperties}>
        <span className="isl-walert__glow" aria-hidden="true" />
        <span className="isl-walert__ico">
          {kind === 'warning' ? <AlertTriangle size={17} strokeWidth={2.2} /> : <CloudRain size={17} strokeWidth={2.2} />}
        </span>
        <div className="isl-walert__text">
          <div className="isl-walert__top">
            <strong className="isl-walert__title">{title}</strong>
            {city && <span className="isl-walert__city">{city}</span>}
          </div>
          {body && body !== title && <span className="isl-walert__body">{body}</span>}
        </div>
      </div>
    );
  }

  if (banner.kind === 'device') {
    const { name, kind, connected, battery } = banner.data;
    return (
      <div className={`isl-dev${connected ? ' is-connected' : ' is-disconnected'}`}>
        <span className="isl-dev__glow" aria-hidden="true" />
        <span className="isl-dev__icon">
          <DeviceIcon kind={kind} />
        </span>
        <div className="isl-dev__text">
          <span className="isl-dev__status">{connected ? t('island.connected') : t('island.disconnected')}</span>
          <span className="isl-dev__name">{name}</span>
        </div>
        {connected && battery !== null ? (
          <BatteryRing level={battery} />
        ) : (
          <span className={`isl-dev__dot${connected ? ' is-on' : ''}`} aria-hidden="true" />
        )}
      </div>
    );
  }

  if (banner.kind === 'copy') {
    const { clip } = banner;
    const rawText = (clip.preview ?? clip.contentText ?? '').replace(/\s+/g, ' ').trim();
    // 验证码专属超大等宽数字胶囊：一眼抄清，点一下直接复制 / 粘贴
    if (clip.type === 'otp') {
      const digits = rawText.replace(/\s+/g, '');
      const spaced = digits.length === 6 ? `${digits.slice(0, 3)} ${digits.slice(3)}` : digits;
      return (
        <div
          className="isl-otp-banner"
          onClick={(e) => {
            e.stopPropagation();
            onOpenClip(clip.id);
          }}
        >
          <span className="isl-otp-banner__glow" aria-hidden="true" />
          <span className="isl-otp-banner__icon">
            <KeyRound size={17} strokeWidth={2.2} />
          </span>
          <div className="isl-otp-banner__text">
            <span className="isl-otp-banner__sub">
              {t('island.otpReady')}
              {clip.sourceApp ? ` · ${clip.sourceApp}` : ''}
            </span>
            <strong className="isl-otp-banner__code cn-numeric">{spaced}</strong>
          </div>
          <button
            type="button"
            className="isl-otp-banner__btn"
            onClick={(e) => {
              e.stopPropagation();
              onOpenClip(clip.id);
            }}
          >
            <Copy size={12} strokeWidth={2.3} />
            <span>{t('island.pasteNow')}</span>
          </button>
        </div>
      );
    }

    const imgSrc = clip.type === 'image' ? assetUrl(clip.thumbPath ?? clip.filePath) : null;
    const isColor = clip.type === 'color';
    const sub = clip.sourceApp ? `${t('island.copied')} · ${clip.sourceApp}` : t('island.copied');
    const preview =
      clip.type === 'image'
        ? clip.width && clip.height
          ? `${t('island.copiedImage')} · ${clip.width}×${clip.height}`
          : t('island.copiedImage')
        : clip.type === 'files'
          ? t('island.copiedFiles', { count: clip.files.length || 1 })
          : rawText || t('island.copied');

    return (
      <div
        className="isl-copy"
        onClick={(e) => {
          e.stopPropagation();
          onOpenClip(clip.id);
        }}
      >
        {imgSrc ? (
          <span className="isl-copy__thumb">
            <img src={imgSrc} alt="" draggable={false} />
          </span>
        ) : isColor ? (
          <span className="isl-copy__swatch" style={{ background: rawText || '#fff' }} />
        ) : (
          <span className="isl-copy__glyph">
            {clip.type === 'link' ? (
              <Link2 size={16} strokeWidth={2} />
            ) : clip.type === 'files' ? (
              <Folder size={16} strokeWidth={2} />
            ) : clip.type === 'text' ? (
              <FileText size={16} strokeWidth={2} />
            ) : (
              <ClipboardCheck size={16} strokeWidth={2} />
            )}
          </span>
        )}
        <div className="isl-copy__text">
          <span className="isl-copy__sub">{sub}</span>
          <span className="isl-copy__main">{preview}</span>
        </div>
        {clip.type === 'image' ? (
          <button
            type="button"
            className="isl-copy__pin"
            title={t('island.pinToScreen')}
            aria-label={t('island.pinToScreen')}
            onClick={(e) => {
              e.stopPropagation();
              onPinClip(clip.id);
            }}
          >
            <Pin size={14} strokeWidth={2.2} />
          </button>
        ) : (
          <span className="isl-copy__ok" aria-hidden="true">
            <Check size={15} strokeWidth={2.6} />
          </span>
        )}
      </div>
    );
  }

  const { kind, message } = banner.data;
  const Icon = kind === 'error' ? AlertCircle : kind === 'success' ? CheckCircle2 : Info;
  return (
    <div className={`isl-notice is-${kind}`} title={message}>
      <span className="isl-notice__icon">
        <Icon size={17} strokeWidth={2.2} />
      </span>
      <span className="isl-notice__msg">{message}</span>
    </div>
  );
});
