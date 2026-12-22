// 灵动岛「常态循环缺口条（Notch Ticker）」纯数据引擎：
// 将并发运行的多条计时器 + 用户自由勾选/排序的常态槽位（时间 / 天气 / 屏幕时间 / 媒体 / 日程 / 系统 / 年度 / 输入）
// 归一化为统一的双端微槽列表，支持专注优先（有计时器时仅轮播计时器）或混排轮播、零空白占坑与按需 1Hz 刷新判定。

import type { TFunction } from 'i18next';

import type {
  InputReport,
  InputStatsTick,
  IslandScreenTimePayload,
  IslandSystemSnapshot,
  IslandTickerSlotId,
  IslandTickerTimersPriority,
  MediaSnapshot,
  WeatherSnapshot,
  WeatherUnit,
} from '@/lib/types';

import {
  compactCount,
  eventCountdown,
  extrapolatePositionMs,
  focusAccentColor,
  formatClock,
  formatPomodoroClock,
  ISLAND_COLORS,
  resolveScreenTimeVisual,
  screenTimeCaption,
  startOfDay,
  type FocusState,
  type FocusTimerIcon,
  type IslandEvent,
  type IslandPanelId,
  type YearProgress,
} from './islandData';
import { formatStDuration } from './islandScreenTimeModel';
import type { CompactKind } from './IslandWidgets';
import { formatTemp, weatherConditionLabel } from './weatherUtils';

export const ALL_TICKER_SLOTS: readonly IslandTickerSlotId[] = [
  'timers',
  'clock',
  'weather',
  'screentime',
  'media',
  'calendar',
  'system',
  'year',
  'input',
] as const;

export const DEFAULT_TICKER_ITEMS: readonly IslandTickerSlotId[] = [
  'timers',
  'clock',
  'weather',
  'screentime',
  'media',
  'calendar',
] as const;

export function isTickerSlotId(v: string): v is IslandTickerSlotId {
  return (ALL_TICKER_SLOTS as readonly string[]).includes(v);
}

/** 校验并去重用户配置的循环槽列表；至少保证有 1 项兜底（默认 clock）。 */
export function normalizeTickerItems(raw?: readonly string[] | null): IslandTickerSlotId[] {
  if (!raw || raw.length === 0) return [...DEFAULT_TICKER_ITEMS];
  const out: IslandTickerSlotId[] = [];
  for (const item of raw) {
    if (isTickerSlotId(item) && !out.includes(item)) out.push(item);
  }
  return out.length > 0 ? out : ['clock'];
}

export type TickerIconKind =
  | 'timer'
  | 'stopwatch'
  | 'break'
  | 'clock'
  | 'weather'
  | 'screentime'
  | 'media'
  | 'calendar'
  | 'system'
  | 'year'
  | 'input';

export interface NotchTickerSlot {
  /** 跨秒稳定唯一键（用于 AnimatePresence 精准触发垂直滚切） */
  key: string;
  kind: IslandTickerSlotId;
  /** 点击缺口时直接跳转的展开面板 */
  panelTarget: IslandPanelId;
  /** 悬停 Peek 时对应的微卡类型 */
  peekKind: CompactKind;
  /** 多计时器场景下标记对应的 FocusState.id */
  focusId?: string;
  /** 左侧主标题 */
  title: string;
  /** 右侧等宽主数值（空串时表示右侧用声波替代，如正在播放音乐） */
  value: string;
  /** 0..1 底部 2.5px 专属彩色进度条比例 */
  progress: number;
  /** 该条目专属语义色（用于左侧方徽底色/图标色与右下进度条填充色） */
  color: string;
  iconKind: TickerIconKind;
  timerIcon?: FocusTimerIcon;
  paused?: boolean;
  /** 仅当当前展示槽含秒级动态跳动时为 true，避免静态槽位空耗 1Hz 重渲染 */
  needsSecondTick: boolean;
  /** 可选富视觉元信息 */
  weatherCode?: number;
  weatherIsDay?: boolean;
  weatherStale?: boolean;
  artUrl?: string | null;
  mediaPlaying?: boolean;
  screenTimeScene?: IslandScreenTimePayload['scene'];
}

export interface BuildTickerSlotsInput {
  items: readonly IslandTickerSlotId[];
  timersPriority: IslandTickerTimersPriority;
  focusList: readonly FocusState[];
  now: number;
  lang: string;
  weather: WeatherSnapshot | null;
  weatherUnit: WeatherUnit;
  weatherEnabled: boolean;
  screenTime: IslandScreenTimePayload | null;
  screenTimeEnabled: boolean;
  media: MediaSnapshot | null;
  showMedia: boolean;
  artUrl: string | null;
  albumAccent: string;
  upcoming: IslandEvent | null;
  sysSnap: IslandSystemSnapshot | null;
  yp: YearProgress;
  tick: InputStatsTick | null;
  report: InputReport | null;
  t: TFunction;
}

function formatCompactDate(now: number, lang: string): string {
  const d = new Date(now);
  if (/^zh/i.test(lang)) {
    const wd = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()] ?? '';
    return `${d.getMonth() + 1}月${d.getDate()}日 ${wd}`;
  }
  if (/^ja/i.test(lang)) {
    const wd = ['日', '月', '火', '水', '木', '金', '土'][d.getDay()] ?? '';
    return `${d.getMonth() + 1}月${d.getDate()}日 (${wd})`;
  }
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
}

/** 按今日温区计算当前温度落点（0.12..0.95）和冷暖语义色 */
function weatherBarMeta(weather: WeatherSnapshot): { progress: number; color: string } {
  const temp = weather.temperature ?? 20;
  const today = weather.days?.[0];
  const lo = today?.lowC ?? temp - 5;
  const hi = today?.highC ?? temp + 5;
  const span = Math.max(2, hi - lo);
  const progress = Math.max(0.14, Math.min(0.95, (temp - lo) / span));
  const color =
    temp <= 6
      ? '#60a5fa'
      : temp <= 16
        ? '#38bdf8'
        : temp <= 26
          ? '#fbbf24'
          : '#ff7849';
  return { progress, color };
}

function buildTimerSlot(f: FocusState, t: TFunction): NotchTickerSlot {
  const color = focusAccentColor(f);
  const isStopwatch = f.mode === 'stopwatch';
  const title =
    f.label.trim() ||
    (f.mode === 'break'
      ? t('island.breakMode')
      : isStopwatch
        ? t('island.stopwatchMode')
        : t('island.focusMode'));
  // 进度条保留 4% 最小可见亮头，让刚启动的计时器立刻显现专属色条
  const barProgress = f.paused ? Math.max(0.06, f.progress) : Math.max(0.05, Math.min(1, f.progress));
  return {
    key: `timer:${f.id}`,
    kind: 'timers',
    panelTarget: 'focus',
    peekKind: 'focus',
    focusId: f.id,
    title,
    value: formatPomodoroClock(f.remainingMs, isStopwatch),
    progress: barProgress,
    color,
    iconKind: isStopwatch ? 'stopwatch' : f.mode === 'break' ? 'break' : 'timer',
    timerIcon: f.icon,
    paused: f.paused,
    needsSecondTick: !f.paused,
  };
}

/** 生成当前时刻有效、非空的循环槽位队列。 */
export function buildTickerSlots(input: BuildTickerSlotsInput): NotchTickerSlot[] {
  const {
    items,
    timersPriority,
    focusList,
    now,
    lang,
    weather,
    weatherUnit,
    weatherEnabled,
    screenTime,
    screenTimeEnabled,
    media,
    showMedia,
    artUrl,
    albumAccent,
    upcoming,
    sysSnap,
    yp,
    tick,
    report,
    t,
  } = input;

  const timersEnabled = items.includes('timers');
  const runningTimers = focusList.filter((f) => !f.paused);
  const activeTimers = runningTimers.length > 0 ? runningTimers : focusList;

  // 专注优先：启用了 timers 槽且存在至少 1 个正在运行的计时器时，只轮播运行中的计时器（复刻参考视频纯净感）
  if (timersPriority === 'timers_only' && timersEnabled && runningTimers.length > 0) {
    return runningTimers.map((f) => buildTimerSlot(f, t));
  }

  const slots: NotchTickerSlot[] = [];
  for (const id of items) {
    switch (id) {
      case 'timers': {
        for (const f of activeTimers) {
          slots.push(buildTimerSlot(f, t));
        }
        break;
      }
      case 'clock': {
        const dayElapsed = Math.max(0, now - startOfDay(now));
        const dayProgress = Math.max(0.04, Math.min(1, dayElapsed / 86_400_000));
        slots.push({
          key: 'clock',
          kind: 'clock',
          panelTarget: 'calendar',
          peekKind: 'clock',
          title: formatCompactDate(now, lang),
          value: formatClock(now),
          progress: dayProgress,
          color: '#e5e5ea',
          iconKind: 'clock',
          needsSecondTick: false,
        });
        break;
      }
      case 'weather': {
        if (!weatherEnabled || !weather || weather.temperature === null) break;
        const bar = weatherBarMeta(weather);
        const cond = weatherConditionLabel(weather.weatherCode, lang);
        const title = weather.displayName ? `${weather.displayName} · ${cond}` : cond;
        slots.push({
          key: 'weather',
          kind: 'weather',
          panelTarget: 'weather',
          peekKind: 'weather',
          title,
          value: formatTemp(weather.temperature, weatherUnit),
          progress: bar.progress,
          color: bar.color,
          iconKind: 'weather',
          needsSecondTick: false,
          weatherCode: weather.weatherCode ?? 0,
          weatherIsDay: weather.isDay,
          weatherStale: weather.stale,
        });
        break;
      }
      case 'screentime': {
        if (!screenTimeEnabled || !screenTime) break;
        const vis = resolveScreenTimeVisual(screenTime, now);
        const hidden = screenTime.capturePaused || screenTime.privacyBlur || screenTime.privacyShield || screenTime.scene === 'privacy';
        const color = vis?.color ?? '#14d4c8';
        const progress = vis
          ? Math.max(0.06, Math.min(1, vis.progress))
          : Math.max(0.06, Math.min(1, (screenTime.todayFocusPct || 0) / 100));
        const value = hidden
          ? t('island.screenPrivacyShort')
          : screenTime.scene === 'rest' && screenTime.restUntilMs > now
            ? formatStDuration(screenTime.restUntilMs - now)
            : screenTime.todayActiveMs > 0
              ? formatStDuration(screenTime.todayActiveMs)
              : `${Math.round(screenTime.todayFocusPct)}%`;
        const title = hidden ? t('island.screentime') : screenTimeCaption(screenTime, t);
        slots.push({
          key: 'screentime',
          kind: 'screentime',
          panelTarget: 'screentime',
          peekKind: 'screentime',
          title,
          value,
          progress,
          color,
          iconKind: 'screentime',
          needsSecondTick: false,
          screenTimeScene: screenTime.scene,
        });
        break;
      }
      case 'media': {
        if (!showMedia || !media?.active || !media.playing) break;
        const pos = extrapolatePositionMs(media, now);
        const progress = media.durationMs > 0 ? Math.max(0.05, Math.min(1, pos / media.durationMs)) : 0.45;
        slots.push({
          key: 'media',
          kind: 'media',
          panelTarget: 'media',
          peekKind: 'media',
          title: media.title || media.artist || t('island.media'),
          value: '',
          progress,
          color: albumAccent || '#ff4560',
          iconKind: 'media',
          needsSecondTick: false,
          artUrl,
          mediaPlaying: media.playing,
        });
        break;
      }
      case 'calendar': {
        if (!upcoming) break;
        const cd = eventCountdown(upcoming, now);
        slots.push({
          key: `calendar:${upcoming.id}`,
          kind: 'calendar',
          panelTarget: 'calendar',
          peekKind: 'calendar',
          title: upcoming.title || t('island.calendar'),
          value: cd.clockLabel,
          progress: Math.max(0.06, Math.min(1, cd.progress)),
          color: cd.color,
          iconKind: 'calendar',
          needsSecondTick: cd.remainingMs < 3_600_000,
        });
        break;
      }
      case 'system': {
        if (!sysSnap) break;
        const memPct = Math.max(0, Math.min(100, Math.round(sysSnap.memPct)));
        const cpuPct = Math.max(0, Math.min(100, Math.round(sysSnap.cpuPct)));
        const peak = Math.max(memPct, cpuPct);
        const color = peak >= 85 ? '#ff453a' : peak >= 65 ? ISLAND_COLORS.orange : '#38bdf8';
        slots.push({
          key: 'system',
          kind: 'system',
          panelTarget: 'system',
          peekKind: 'system',
          title: `CPU ${cpuPct}%`,
          value: `${memPct}%`,
          progress: Math.max(0.06, memPct / 100),
          color,
          iconKind: 'system',
          needsSecondTick: false,
        });
        break;
      }
      case 'year': {
        slots.push({
          key: 'year',
          kind: 'year',
          panelTarget: 'year',
          peekKind: 'year',
          title: `${yp.year} · W${yp.isoWeek}`,
          value: `${yp.pct.toFixed(1)}%`,
          progress: Math.max(0.05, Math.min(1, yp.pct / 100)),
          color: '#af52de',
          iconKind: 'year',
          needsSecondTick: false,
        });
        break;
      }
      case 'input': {
        const keys = tick?.todayKeystrokes ?? report?.totalKeystrokes ?? 0;
        const goal = 8000;
        slots.push({
          key: 'input',
          kind: 'input',
          panelTarget: 'input',
          peekKind: 'input',
          title: t('island.input'),
          value: compactCount(keys),
          progress: Math.max(0.05, Math.min(1, keys / goal)),
          color: '#ff375f',
          iconKind: 'input',
          needsSecondTick: false,
        });
        break;
      }
    }
  }

  // 所有条件槽均未激活时，保底返回时间槽防止空胶囊
  if (slots.length === 0) {
    const dayElapsed = Math.max(0, now - startOfDay(now));
    slots.push({
      key: 'clock',
      kind: 'clock',
      panelTarget: 'calendar',
      peekKind: 'clock',
      title: formatCompactDate(now, lang),
      value: formatClock(now),
      progress: Math.max(0.04, Math.min(1, dayElapsed / 86_400_000)),
      color: '#e5e5ea',
      iconKind: 'clock',
      needsSecondTick: false,
    });
  }

  return slots;
}

/** 保持当前停留槽稳定，或在手动/自动切槽时循环步进。 */
export function resolveTickerSlot(
  slots: readonly NotchTickerSlot[],
  currentKey: string | null,
): { slot: NotchTickerSlot; index: number } {
  if (slots.length === 0) {
    throw new Error('resolveTickerSlot requires at least one slot');
  }
  const idx = currentKey ? slots.findIndex((s) => s.key === currentKey) : -1;
  const safeIdx = idx >= 0 ? idx : 0;
  return { slot: slots[safeIdx]!, index: safeIdx };
}

export function stepTickerKey(
  slots: readonly NotchTickerSlot[],
  currentKey: string | null,
  step: 1 | -1,
): string {
  if (slots.length <= 1) return slots[0]?.key ?? 'clock';
  const curIdx = currentKey ? slots.findIndex((s) => s.key === currentKey) : 0;
  const base = curIdx >= 0 ? curIdx : 0;
  const nextIdx = (base + step + slots.length) % slots.length;
  return slots[nextIdx]!.key;
}
