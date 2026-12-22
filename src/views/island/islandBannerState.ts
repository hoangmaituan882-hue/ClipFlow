/**
 * 灵动岛几何尺寸表、横幅排队 / 免打扰延后状态机与本地持久化工具。
 * 从 IslandView.tsx 抽离，便于纯函数单测并降低常驻主组件体积。
 */

import {
  MAX_CONCURRENT_TIMERS,
  type IslandPanelId,
  type IslandSizeDelta,
  type QuickFocusTimer,
} from './islandData';
import type { IslandBanner } from './IslandLive';
import type { WeatherCardSize } from './IslandWeatherPanel';

export interface IslandShape {
  w: number;
  h: number;
  r: number;
}

export interface QueuedBanner {
  banner: IslandBanner;
  chime?: boolean;
}

export interface DeferredBanner extends QueuedBanner {
  queuedAt: number;
}

export const COLLAPSED_SHAPE: IslandShape = { w: 228, h: 34, r: 12 };
export const FOCUS_MULTI_SHAPE: IslandShape = { w: 524, h: 232, r: 30 };
export const PEEK_SHAPE: IslandShape = { w: 308, h: 64, r: 24 };
export const VOICE_SHAPE: IslandShape = { w: 396, h: 56, r: 28 };

export const PANEL_SHAPES: Record<IslandPanelId, IslandShape> = {
  media: { w: 422, h: 204, r: 30 },
  calendar: { w: 424, h: 206, r: 30 },
  weather: { w: 458, h: 198, r: 30 },
  controls: { w: 440, h: 244, r: 30 },
  screentime: { w: 668, h: 368, r: 30 },
  bento: { w: 424, h: 184, r: 30 },
  shelf: { w: 440, h: 244, r: 30 },
  focus: { w: 436, h: 192, r: 30 },
  system: { w: 432, h: 200, r: 30 },
  year: { w: 420, h: 184, r: 30 },
  input: { w: 420, h: 184, r: 30 },
};

export const WEATHER_SHAPES: Record<WeatherCardSize, IslandShape> = {
  compact: { w: 458, h: 198, r: 30 },
  medium: { w: 428, h: 352, r: 30 },
  tall: { w: 396, h: 438, r: 30 },
};

const SIZE_STORAGE_KEY = 'clipflow-island-panel-sizes';
const POMO_COUNT_KEY = 'clipflow-island-pomo-today';
const QUICK_TIMERS_KEY = 'clipflow-island-quick-timers-v1';

export function loadQuickTimers(now = Date.now()): QuickFocusTimer[] {
  try {
    const raw = window.localStorage.getItem(QUICK_TIMERS_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return (arr as QuickFocusTimer[])
      .filter((t) => {
        if (!t || typeof t !== 'object') return false;
        if (t.mode === 'stopwatch') return true;
        if (t.paused) return (t.remainingMs ?? 0) > 1000;
        return (t.endAtMs ?? 0) > now + 1000;
      })
      .slice(0, MAX_CONCURRENT_TIMERS);
  } catch {
    return [];
  }
}

export function saveQuickTimers(timers: readonly QuickFocusTimer[]) {
  try {
    const persisted = timers.filter((t) => !t.id?.startsWith('dev-demo-'));
    window.localStorage.setItem(QUICK_TIMERS_KEY, JSON.stringify(persisted));
  } catch {
    // ignore storage errors
  }
}

function todayKey(d = new Date()): string {
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

export function loadCompletedToday(now = new Date()): number {
  try {
    const raw = window.localStorage.getItem(POMO_COUNT_KEY);
    if (!raw) return 0;
    const p = JSON.parse(raw) as { day?: string; count?: number };
    return p.day === todayKey(now) && typeof p.count === 'number' ? p.count : 0;
  } catch {
    return 0;
  }
}

export function saveCompletedToday(count: number, now = new Date()) {
  try {
    window.localStorage.setItem(POMO_COUNT_KEY, JSON.stringify({ day: todayKey(now), count }));
  } catch {
    // ignore storage errors
  }
}

export function loadCustomSizes(): Record<string, IslandSizeDelta> {
  try {
    const raw = window.localStorage.getItem(SIZE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, IslandSizeDelta> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        v &&
        typeof v === 'object' &&
        typeof (v as IslandSizeDelta).dw === 'number' &&
        typeof (v as IslandSizeDelta).dh === 'number'
      ) {
        out[k] = { dw: (v as IslandSizeDelta).dw, dh: (v as IslandSizeDelta).dh };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function saveCustomSizes(sizes: Record<string, IslandSizeDelta>) {
  try {
    window.localStorage.setItem(SIZE_STORAGE_KEY, JSON.stringify(sizes));
  } catch {
    // ignore storage errors
  }
}

export function bannerShape(b: IslandBanner): IslandShape {
  switch (b.kind) {
    case 'volume':
      return { w: 288, h: 48, r: 22 };
    case 'device':
      return { w: 326, h: 74, r: 26 };
    case 'power':
      return { w: 316, h: 72, r: 26 };
    case 'reminder':
      return { w: 346, h: 64, r: 24 };
    case 'weatherAlert':
      return { w: 356, h: 64, r: 24 };
    case 'drift':
      return { w: 416, h: 72, r: 26 };
    case 'healthReminder': {
      const hasThreeActs = b.data.kind === 'sedentary' && b.data.canSnooze;
      return { w: hasThreeActs ? 472 : 436, h: 78, r: 26 };
    }
    case 'copy':
      return b.clip.type === 'otp' ? { w: 348, h: 68, r: 26 } : { w: 326, h: 58, r: 24 };
    case 'notice':
      return { w: b.data.message.length > 18 ? 344 : 296, h: 48, r: 22 };
  }
}

export function bannerDurationMs(b: IslandBanner): number {
  switch (b.kind) {
    case 'volume':
      return 1600;
    case 'device':
      return 3200;
    case 'power':
      return 3000;
    case 'reminder':
      return 5200;
    case 'weatherAlert':
      return 5600;
    case 'drift':
      return 8500;
    case 'healthReminder':
      return 9500;
    case 'copy':
      return b.clip.type === 'otp' ? 4200 : 2600;
    case 'notice':
      return b.data.kind === 'error' ? 3600 : 2600;
  }
}

export function bannerSignature(b: IslandBanner): string {
  switch (b.kind) {
    case 'healthReminder':
      return `h:${b.data.kind}:${b.data.title}`;
    case 'reminder':
      return `r:${b.title}`;
    case 'weatherAlert':
      return `w:${b.data.title}`;
    default:
      return b.kind;
  }
}

/**
 * 将横幅入队并按签名去重（同签名以最新替换至队尾），同时封顶为 `maxLen` 条防止堆积。
 */
export function enqueueBannerItem(
  queue: readonly QueuedBanner[],
  item: QueuedBanner,
  maxLen = 4,
): QueuedBanner[] {
  const nextSig = bannerSignature(item.banner);
  const next = queue.filter((q) => bannerSignature(q.banner) !== nextSig);
  next.push(item);
  while (next.length > maxLen) {
    next.shift();
  }
  return next;
}

/**
 * 免打扰期间暂存横幅，同签名去重并封顶（防止长时间全屏游戏/演示无限增长）。
 */
export function pushDeferredBanner(
  list: readonly DeferredBanner[],
  item: DeferredBanner,
  maxLen = 8,
): DeferredBanner[] {
  const nextSig = bannerSignature(item.banner);
  const next = list.filter((q) => bannerSignature(q.banner) !== nextSig);
  next.push(item);
  while (next.length > maxLen) {
    next.shift();
  }
  return next;
}

/**
 * 免打扰退出时筛选尚未超时的延后横幅，严格保持先进先出（FIFO）顺序。
 */
export function filterValidDeferredBanners(
  list: readonly DeferredBanner[],
  nowTs: number,
  maxDeferMs: number,
): QueuedBanner[] {
  return list
    .filter((item) => nowTs - item.queuedAt <= maxDeferMs)
    .map(({ banner, chime }) => ({ banner, chime }));
}
