// 灵动岛小组件的纯数据计算（无副作用，便于单测）。
// 日程来自便签里的行内提醒：@15:30 定点时间 → 日程；@25min / 番茄倒计时 → 专注时段。

import type { TFunction } from 'i18next';

import type {
  InputTimelineBucket,
  IslandScreenTimePayload,
  LyricLine,
  MediaSnapshot,
  NoteItem,
  NoteTrigger,
} from '@/lib/types';
import { paperOf, type Pattern } from '@/views/notes/notePaper';
import { normalizeSticker } from '@/views/notes/noteStickers';
import { paletteOf } from '@/views/notes/noteTheme';

export type IslandWidgetId =
  | 'calendar'
  | 'weather'
  | 'controls'
  | 'screentime'
  | 'bento'
  | 'shelf'
  | 'focus'
  | 'system'
  | 'year'
  | 'input';
export type IslandPanelId = 'media' | IslandWidgetId;
export const ISLAND_WIDGETS: IslandWidgetId[] = [
  'calendar',
  'weather',
  'controls',
  'screentime',
  'bento',
  'shelf',
  'focus',
  'system',
  'year',
  'input',
];

export const ISLAND_COLORS = {
  green: '#30d158',
  mint: '#88e3c2',
  red: '#ff375f',
  orange: '#ff9f0a',
  blue: '#0a84ff',
  teal: '#40c8e0',
  yellow: '#ffd60a',
  gray: '#8e8e93',
} as const;

export interface IslandEvent {
  id: string;
  noteId: string;
  title: string;
  startMs: number;
  endMs: number | null;
  /** 定点日程创建/设定时刻，用于绘制单调递进的日程倒计时进度环 */
  armedAtMs?: number;
  kind: NoteTrigger['kind'];
  color: string;
  done: boolean;
}

const DAY_MS = 86_400_000;

export function startOfDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function sameDay(a: number, b: number): boolean {
  return startOfDay(a) === startOfDay(b);
}

function eventColor(kind: NoteTrigger['kind']): string {
  if (kind === 'pomodoro') return ISLAND_COLORS.orange;
  if (kind === 'countdown') return ISLAND_COLORS.blue;
  return ISLAND_COLORS.green;
}

/** 把提醒触发器转成有时间点的日程（软件触发器没有时间，跳过；已忽略的跳过）。 */
export function triggersToEvents(triggers: NoteTrigger[]): IslandEvent[] {
  const out: IslandEvent[] = [];
  for (const tr of triggers) {
    if (tr.kind === 'app' || tr.status === 'dismissed') continue;
    const done = tr.status === 'done';
    if (tr.kind === 'clock') {
      const at = tr.fireAtMs ?? tr.firedAtMs;
      if (at === null) continue;
      out.push({
        id: tr.id,
        noteId: tr.noteId,
        title: tr.linePreview.trim() || tr.rawToken,
        startMs: at,
        endMs: null,
        armedAtMs: tr.updatedAt > 0 ? tr.updatedAt : undefined,
        kind: tr.kind,
        color: eventColor(tr.kind),
        done,
      });
      continue;
    }
    // 倒计时 / 番茄：结束时刻已知（暂停中的按剩余时长推算到现在之后），开始 = 结束 - 总时长
    const dur = Math.max(60_000, tr.durationMs ?? 0);
    let end = tr.fireAtMs ?? tr.firedAtMs;
    if (tr.paused && tr.remainingMs !== null) end = Date.now() + tr.remainingMs;
    if (end === null) continue;
    out.push({
      id: tr.id,
      noteId: tr.noteId,
      title: tr.linePreview.trim() || tr.rawToken,
      startMs: end - dur,
      endMs: end,
      kind: tr.kind,
      color: eventColor(tr.kind),
      done,
    });
  }
  return out.sort((a, b) => a.startMs - b.startMs);
}

export function eventsOnDay(events: IslandEvent[], dayMs: number): IslandEvent[] {
  const s = startOfDay(dayMs);
  const e = s + DAY_MS;
  return events.filter((ev) => ev.startMs < e && (ev.endMs ?? ev.startMs) >= s);
}

/** 今天还没开始（或正在进行）的下一个日程。 */
export function nextEvent(events: IslandEvent[], now: number): IslandEvent | null {
  return (
    events.find(
      (ev) => !ev.done && sameDay(ev.startMs, now) && (ev.endMs ?? ev.startMs) >= now - 60_000,
    ) ?? null
  );
}

/** 「6m」「1h 30m」「2h」：距离某个时刻还有多久。 */
export function formatSpan(ms: number): string {
  const totalMin = Math.max(0, Math.round(ms / 60_000));
  if (totalMin < 60) return `${Math.max(1, totalMin)}m`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

/** 34px 伴随圆泡内超紧凑倒计时文案（≤4 字符）：45s / 18m / 1.5h / 2h。 */
export function formatOrbitCountdown(ms: number): string {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  if (totalSec === 0) return '0s';
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.ceil(totalSec / 60);
  if (totalMin < 60) return `${totalMin}m`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h < 10 && m >= 30) return `${h}.5h`;
  return `${h}h`;
}

export interface EventCountdown {
  remainingMs: number;
  /** 0..1 单调推进的完成度（0 = 刚设定/开始，1 = 已到点） */
  progress: number;
  /** 圆泡内超紧凑倒计时（45s / 18m / 2h） */
  shortLabel: string;
  /** 主胶囊/悬停卡内清晰倒计时（不足 1h 显示 MM:SS，满 1h 显示 1h 20m） */
  clockLabel: string;
  /** 随临近程度平滑提亮：常规日程色 → ≤10m 琥珀橙 → ≤2m 警戒红 */
  color: string;
}

/** 计算今日下一个日程的实时倒计时与单调圆环进度。 */
export function eventCountdown(ev: IslandEvent, now: number): EventCountdown {
  let remainingMs: number;
  let progress: number;
  if (ev.endMs !== null && ev.endMs > ev.startMs) {
    remainingMs = Math.max(0, ev.endMs - now);
    progress = Math.max(0, Math.min(1, (now - ev.startMs) / (ev.endMs - ev.startMs)));
  } else {
    const targetMs = ev.startMs;
    remainingMs = Math.max(0, targetMs - now);
    const dayStart = startOfDay(targetMs);
    const originMs =
      ev.armedAtMs && ev.armedAtMs > 0 && ev.armedAtMs < targetMs
        ? Math.max(dayStart, ev.armedAtMs)
        : dayStart;
    const spanMs = Math.max(60_000, targetMs - originMs);
    progress = Math.max(0, Math.min(1, 1 - remainingMs / spanMs));
  }
  const color =
    remainingMs <= 120_000
      ? '#ff453a'
      : remainingMs <= 600_000
        ? ISLAND_COLORS.orange
        : ev.color;
  const clockLabel = remainingMs < 3_600_000 ? formatPomodoroClock(remainingMs) : formatSpan(remainingMs);
  return {
    remainingMs,
    progress,
    shortLabel: formatOrbitCountdown(remainingMs),
    clockLabel,
    color,
  };
}

export function formatClock(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function formatRange(ev: IslandEvent): string {
  return ev.endMs === null ? formatClock(ev.startMs) : `${formatClock(ev.startMs)}–${formatClock(ev.endMs)}`;
}

/** 计时数字 HH:MM:SS（不足一小时显示 MM:SS 前面补 00:）。 */
export function formatTimer(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/** 番茄钟大号表盘数字：小于 60 分钟显示 MM:SS（如 25:00），满 1 小时显示 H:MM:SS。 */
export function formatPomodoroClock(ms: number, countUp = false): string {
  const total = Math.max(0, countUp ? Math.floor(ms / 1000) : Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export type FocusTimerMode = 'focus' | 'break' | 'stopwatch';

export type FocusTimerIcon = 'timer' | 'flame' | 'book' | 'dumbbell' | 'stopwatch' | 'coffee' | 'note';

/** 多计时器专属语义色板（对标参考视频暗底高对比：靛紫 / 暖橙 / 翠绿 / 琥珀 / 玫红 / 薄荷） */
export const TIMER_PALETTE = [
  '#7c84ff',
  '#ff9f0a',
  '#4dc28a',
  '#f5b041',
  '#e0628c',
  '#88e3c2',
] as const;

export const MAX_CONCURRENT_TIMERS = 6;

export interface QuickFocusTimer {
  /** 唯一标识（多计时器并行时区分不同实例；缺省时回退为 'quick-default'） */
  id?: string;
  mode?: FocusTimerMode;
  totalMs: number;
  endAtMs: number;
  /** 正计时（秒表）起点时间戳 */
  startedAtMs?: number;
  /** 正计时已累计毫秒（暂停时保留） */
  elapsedMs?: number;
  paused: boolean;
  remainingMs: number;
  label: string;
  /** 自定义主题色（每条计时器独立拥有自己的颜色与进度条） */
  color?: string;
  /** 可选语义图标 */
  icon?: FocusTimerIcon;
}

export interface FocusState {
  id: string;
  source: 'note' | 'quick';
  mode: FocusTimerMode;
  trigger: NoteTrigger | null;
  label: string;
  /** 倒计时为剩余毫秒；正计时（stopwatch）为已流逝毫秒 */
  remainingMs: number;
  totalMs: number;
  progress: number;
  paused: boolean;
  /** 计时器专属主题色（未指定时回退到模式默认色） */
  color?: string;
  icon?: FocusTimerIcon;
}

/** 统一番茄钟与多计时器全链路语义色：暂停=中性灰；若计时器带有自定义颜色优先采用；否则专注=暖琥珀橙、休息=薄荷绿、正计时=冰空蓝。 */
export function focusAccentColor(focus: FocusState | null, modeOverride?: FocusTimerMode): string {
  if (focus?.paused) return ISLAND_COLORS.gray;
  if (focus?.color) return focus.color;
  const m = focus?.mode ?? modeOverride ?? 'focus';
  if (m === 'break') return ISLAND_COLORS.mint;
  if (m === 'stopwatch') return '#38bdf8';
  return ISLAND_COLORS.orange;
}

/** 为新建计时器挑选尚未被占用的语义色，保证并排循环时每条计时器颜色鲜明区分。 */
export function pickNextTimerColor(existing: readonly QuickFocusTimer[], mode: FocusTimerMode): string {
  if (mode === 'stopwatch') return '#4dc28a';
  if (mode === 'break') return '#88e3c2';
  const used = new Set(existing.map((t) => t.color).filter(Boolean));
  for (const c of TIMER_PALETTE) {
    if (!used.has(c)) return c;
  }
  return TIMER_PALETTE[existing.length % TIMER_PALETTE.length]!;
}

/** 把灵动岛内直接启动的快捷专注/休息/秒表计时器转为统一的 FocusState。 */
export function quickTimerToFocus(timer: QuickFocusTimer | null, now: number): FocusState | null {
  if (!timer) return null;
  const mode: FocusTimerMode = timer.mode ?? 'focus';
  const id = timer.id || `quick-${mode}`;
  if (mode === 'stopwatch') {
    const elapsedMs = timer.paused
      ? Math.max(0, timer.elapsedMs ?? 0)
      : Math.max(0, (timer.elapsedMs ?? 0) + (now - (timer.startedAtMs ?? now)));
    const minuteCycle = (elapsedMs % 60_000) / 60_000;
    return {
      id,
      source: 'quick',
      mode: 'stopwatch',
      trigger: null,
      label: timer.label,
      remainingMs: elapsedMs,
      totalMs: Math.max(60_000, elapsedMs),
      progress: minuteCycle,
      paused: timer.paused,
      color: timer.color,
      icon: timer.icon ?? 'stopwatch',
    };
  }
  const totalMs = Math.max(1_000, timer.totalMs);
  const remainingMs = timer.paused ? Math.max(0, timer.remainingMs) : Math.max(0, timer.endAtMs - now);
  return {
    id,
    source: 'quick',
    mode,
    trigger: null,
    label: timer.label,
    remainingMs,
    totalMs,
    progress: Math.max(0, Math.min(1, 1 - remainingMs / totalMs)),
    paused: timer.paused,
    color: timer.color,
    icon: timer.icon ?? (mode === 'break' ? 'coffee' : 'timer'),
  };
}

/** 汇总所有进行中（或暂停中）的倒计时 / 番茄 / 秒表列表（合并多条岛内快捷计时与便签触发器），按运行中优先、剩余最短排序。 */
export function activeFocusList(
  triggers: NoteTrigger[],
  now: number,
  quick: QuickFocusTimer | readonly QuickFocusTimer[] | null = null,
): FocusState[] {
  const list: FocusState[] = [];
  const quicks: readonly QuickFocusTimer[] = !quick ? [] : Array.isArray(quick) ? quick : [quick];
  for (let i = 0; i < quicks.length; i += 1) {
    const q = quicks[i]!;
    const st = quickTimerToFocus(q.id ? q : { ...q, id: `quick-${q.mode ?? 'focus'}-${i}` }, now);
    if (st) list.push(st);
  }
  for (const tr of triggers) {
    if (tr.kind !== 'countdown' && tr.kind !== 'pomodoro') continue;
    if (tr.status !== 'armed' && tr.status !== 'snoozed') continue;
    const totalMs = Math.max(1_000, tr.durationMs ?? 0);
    const remainingMs = tr.paused
      ? Math.max(0, tr.remainingMs ?? totalMs)
      : tr.fireAtMs === null
        ? null
        : Math.max(0, tr.fireAtMs - now);
    if (remainingMs === null) continue;
    list.push({
      id: `note-${tr.id}`,
      source: 'note',
      mode: 'focus',
      trigger: tr,
      label: tr.linePreview.trim(),
      remainingMs,
      totalMs,
      progress: Math.max(0, Math.min(1, 1 - remainingMs / totalMs)),
      paused: tr.paused,
      color: tr.kind === 'pomodoro' ? ISLAND_COLORS.orange : '#7c84ff',
      icon: 'note',
    });
  }
  list.sort((a, b) => {
    if (a.paused !== b.paused) return a.paused ? 1 : -1;
    // 秒表不按 0ms 抢占最快结束倒计时
    if ((a.mode === 'stopwatch') !== (b.mode === 'stopwatch')) {
      return a.mode === 'stopwatch' ? 1 : -1;
    }
    return a.remainingMs - b.remainingMs;
  });
  return list;
}

/** 正在进行（或暂停中）的倒计时 / 番茄，优先取进行中且最快结束的那个（合并便签触发器与岛内快捷计时）。 */
export function activeFocus(
  triggers: NoteTrigger[],
  now: number,
  quick: QuickFocusTimer | readonly QuickFocusTimer[] | null = null,
): FocusState | null {
  return activeFocusList(triggers, now, quick)[0] ?? null;
}

export interface YearProgress {
  year: number;
  isoWeek: number;
  dayOfYear: number;
  totalDays: number;
  pct: number;
}

export function isoWeek(ms: number): number {
  const d = new Date(ms);
  const target = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const dayNum = (target.getUTCDay() + 6) % 7;
  target.setUTCDate(target.getUTCDate() - dayNum + 3);
  const firstThursday = new Date(Date.UTC(target.getUTCFullYear(), 0, 4));
  const diff = target.getTime() - firstThursday.getTime();
  return 1 + Math.round((diff / DAY_MS - 3 + ((firstThursday.getUTCDay() + 6) % 7)) / 7);
}

export function yearProgress(now: number): YearProgress {
  const d = new Date(now);
  const year = d.getFullYear();
  const start = new Date(year, 0, 1).getTime();
  const end = new Date(year + 1, 0, 1).getTime();
  const totalDays = Math.round((end - start) / DAY_MS);
  const dayOfYear = Math.floor((startOfDay(now) - start) / DAY_MS) + 1;
  const pct = ((now - start) / (end - start)) * 100;
  return { year, isoWeek: isoWeek(now), dayOfYear, totalDays, pct: Math.round(pct * 10) / 10 };
}

/** 每月 1 号是第几列（移植自 Bloom Calendar.calendarOffset）。 */
export function calendarOffset(month: Date, mondayFirst: boolean): number {
  return (month.getDay() + (mondayFirst ? 6 : 0)) % 7;
}

/** 月历格子：前面补 null 占位，之后是 1..N 号的本地零点时间戳。 */
export function monthCells(year: number, monthIndex: number, mondayFirst: boolean): (number | null)[] {
  const first = new Date(year, monthIndex, 1);
  const days = new Date(year, monthIndex + 1, 0).getDate();
  const cells: (number | null)[] = Array.from({ length: calendarOffset(first, mondayFirst) }, () => null);
  for (let day = 1; day <= days; day += 1) cells.push(new Date(year, monthIndex, day).getTime());
  return cells;
}

/** 年度热力图格子颜色：一年从紫 → 蓝 → 绿 → 黄 → 橙 → 红渐变。 */
export function heatColor(dayIndex: number, totalDays: number): string {
  const t = Math.max(0, Math.min(1, dayIndex / Math.max(1, totalDays - 1)));
  const hue = Math.round(275 - t * 275);
  return `hsl(${hue} 82% 62%)`;
}

export interface HourBar {
  hour: number;
  keys: number;
  ratio: number;
}

/** 今日 24 小时按键柱：按最大值归一化，没有数据的小时为 0。 */
export function hourlyBars(timeline: InputTimelineBucket[]): HourBar[] {
  const byHour = new Map<number, number>();
  for (const b of timeline) {
    const h = Number.parseInt(b.id, 10);
    if (Number.isFinite(h) && h >= 0 && h < 24) byHour.set(h, b.keystrokes);
  }
  const max = Math.max(1, ...byHour.values());
  return Array.from({ length: 24 }, (_, hour) => {
    const keys = byHour.get(hour) ?? 0;
    return { hour, keys, ratio: keys / max };
  });
}

/** 从今日 24 小时时间轴提炼最近 7 个活跃小时的归一化高度（用于 Bento 小卡，无数据时返回柔和底线）。 */
export function recentInputBars(timeline: InputTimelineBucket[] | undefined, now: number, count = 7): number[] {
  if (!timeline || timeline.length === 0) {
    return Array.from({ length: count }, () => 0.14);
  }
  const bars = hourlyBars(timeline);
  const curHour = new Date(now).getHours();
  const endHour = Math.max(count - 1, curHour);
  const startHour = Math.max(0, endHour - count + 1);
  const slice = bars.slice(startHour, startHour + count);
  const peak = Math.max(...slice.map((b) => b.keys), 0);
  if (peak === 0) {
    // 若最近几小时无输入但当天早些时候有输入，取全天 7 段聚合
    const chunk = Math.ceil(24 / count);
    const agg = Array.from({ length: count }, (_, idx) => {
      let sum = 0;
      for (let h = idx * chunk; h < Math.min(24, (idx + 1) * chunk); h += 1) {
        sum += bars[h]?.keys ?? 0;
      }
      return sum;
    });
    const aggMax = Math.max(...agg, 0);
    if (aggMax === 0) return Array.from({ length: count }, () => 0.14);
    return agg.map((v) => (v > 0 ? Math.max(0.2, v / aggMax) : 0.12));
  }
  return slice.map((b) => (b.keys > 0 ? Math.max(0.2, b.keys / peak) : 0.12));
}

/** 12345 → 12.3k；不足一千原样显示。 */
export function compactCount(n: number): string {
  if (n < 1000) return String(n);
  if (n < 100_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return `${Math.round(n / 1000)}k`;
}

/* ───────────────────────── 正在播放与多活动排布 ───────────────────────── */

/** 根据播放器最后汇报的时间点外推当前播放进度（毫秒）。 */
export function extrapolatePositionMs(media: MediaSnapshot, now: number): number {
  const base = Math.max(0, media.positionMs);
  const elapsed = media.playing && media.updatedAtMs > 0 ? Math.max(0, now - media.updatedAtMs) : 0;
  const raw = base + elapsed;
  return media.durationMs > 0 ? Math.min(media.durationMs, raw) : raw;
}

/** 媒体时间格式：1:03 / 1:02:05（与参考图一致，分位不补前导零）。 */
export function formatMediaTime(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** 剩余时长：-2:17（无总时长时返回空串）。 */
export function formatMediaRemaining(posMs: number, durMs: number): string {
  if (durMs <= 0) return '';
  const rem = Math.max(0, durMs - posMs);
  return `-${formatMediaTime(rem)}`;
}

/** 把真实音频峰值（0..1）映射到 N 根声波柱的高度比例（0.16..1），中间高两边缓落。 */
export function equalizerHeights(peak: number, playing: boolean, phase: number, barCount = 6): number[] {
  if (!playing) return Array.from({ length: barCount }, () => 0.2);
  const p = Math.max(0, Math.min(1, peak));
  // 即使系统声音很轻，播放中也有轻微呼吸波动，不死板；声音大时直接随真实节拍起伏
  const energy = Math.min(1, Math.pow(p, 0.72) * 1.15 + 0.16);
  const mid = (barCount - 1) / 2;
  return Array.from({ length: barCount }, (_, i) => {
    const dist = Math.abs(i - mid) / Math.max(1, mid);
    const envelope = 1 - dist * 0.34;
    const wave = 0.62 + 0.38 * Math.sin(phase * 0.9 + i * 1.45 + (i % 2) * 0.7);
    return Math.max(0.18, Math.min(1, energy * envelope * wave));
  });
}

/** 把 Windows SMTC 的 AUMID / 进程名转成干净的播放器短名。 */
export function friendlyAppName(appId: string): string {
  const raw = appId.trim();
  if (!raw) return '';
  const low = raw.toLowerCase();
  if (low.includes('spotify')) return 'Spotify';
  if (low.includes('cloudmusic')) return '网易云音乐';
  if (low.includes('qqmusic')) return 'QQ音乐';
  if (low.includes('applemusic') || low.includes('itunes')) return 'Apple Music';
  if (low.includes('kugou')) return '酷狗音乐';
  if (low.includes('kuwo')) return '酷我音乐';
  if (low.includes('foobar')) return 'foobar2000';
  if (low.includes('potplayer')) return 'PotPlayer';
  if (low.includes('vlc')) return 'VLC';
  if (low.includes('msedge') || low.includes('edge')) return 'Edge';
  if (low.includes('chrome')) return 'Chrome';
  if (low.includes('firefox')) return 'Firefox';
  if (low.includes('bilibili')) return 'Bilibili';
  if (low.includes('yesplaymusic') || low.includes('lx-music')) return 'Music';
  const tail = raw.split('!').pop() ?? raw;
  return tail.replace(/\.exe$/i, '').split('.').pop() ?? '';
}

export interface RecordingState {
  active: boolean;
  elapsedMs: number;
  frames: number;
}

export type ActivityKind =
  | 'recording'
  | 'task'
  | 'media'
  | 'focus'
  | 'screentime'
  | 'calendar'
  | 'mic'
  | 'awake'
  | 'weather';

export interface ScreenTimeVisual {
  color: string;
  progress: number;
  orbitLabel: string;
  compactLabel: string;
  urgent: boolean;
}

export function screenTimeCaption(
  data: Pick<IslandScreenTimePayload, 'scene' | 'continuousMs' | 'todayFocusPct' | 'capturePaused' | 'privacyShield' | 'privacyBlur'>,
  t: TFunction,
) {
  if (data.capturePaused) return t('island.paused');
  if (data.privacyShield || data.scene === 'privacy') return t('island.screenPrivacy');
  if (data.privacyBlur) return t('island.screenBlur');
  switch (data.scene) {
    case 'distract':
    case 'browse': {
      const minutes = Math.floor(data.continuousMs / 60_000);
      return minutes > 0 ? t('island.screenBrowsed', { minutes }) : t('island.screenBrowsing');
    }
    case 'rest':
      return t('island.screenRest');
    case 'video_learn':
      return t('island.screenLearning');
    case 'call':
      return t('island.screenCall');
    default:
      return t('island.screenToday', { percent: Math.round(data.todayFocusPct) });
  }
}

/** 根据 8 场景实时状态计算灵动岛收起态 / 伴随圆泡满边框进度环视觉语义；静默期返回 null。 */
export function resolveScreenTimeVisual(
  st: IslandScreenTimePayload | null | undefined,
  now: number,
): ScreenTimeVisual | null {
  if (!st || st.capturePaused) return null;
  if (st.scene === 'rest' && st.restUntilMs > now) {
    const rem = Math.max(0, st.restUntilMs - now);
    const total = Math.max(rem, 15 * 60_000);
    return {
      color: ISLAND_COLORS.mint,
      progress: Math.max(0.05, Math.min(1, 1 - rem / total)),
      orbitLabel: formatOrbitCountdown(rem),
      compactLabel: formatOrbitCountdown(rem),
      urgent: true,
    };
  }
  if (st.scene === 'privacy' || st.privacyShield) {
    return {
      color: '#a1a1aa',
      progress: 1,
      orbitLabel: '',
      compactLabel: 'PRIV',
      urgent: true,
    };
  }
  if (st.scene === 'distract' && st.driftLevel >= 2) {
    const used = Math.max(0.08, Math.min(1, 1 - st.distractBudgetLeft));
    const span = formatOrbitCountdown(Math.max(60_000, st.continuousMs));
    return {
      color: '#ff6b4a',
      progress: used,
      orbitLabel: span,
      compactLabel: span,
      urgent: true,
    };
  }
  if (st.scene === 'call') {
    const span = formatOrbitCountdown(Math.max(60_000, st.continuousMs));
    return {
      color: '#30d158',
      progress: Math.max(0.1, Math.min(1, st.continuousMs / 3_600_000)),
      orbitLabel: span,
      compactLabel: span,
      urgent: true,
    };
  }
  if (st.scene === 'video_learn') {
    const pct = Math.max(0, Math.min(100, Math.round(st.todayFocusPct)));
    return {
      color: '#30d158',
      progress: Math.max(0.08, Math.min(1, st.focusProgress)),
      orbitLabel: `${pct}%`,
      compactLabel: `${pct}%`,
      urgent: false,
    };
  }
  if (
    (st.scene === 'flow' && st.continuousMs >= 5 * 60_000) ||
    (st.scene === 'create' && st.continuousMs >= 10 * 60_000)
  ) {
    const pct = Math.max(0, Math.min(100, Math.round(st.todayFocusPct)));
    return {
      color: st.scene === 'flow' ? ISLAND_COLORS.orange : '#38bdf8',
      progress: Math.max(0.08, Math.min(1, st.focusProgress)),
      orbitLabel: `${pct}%`,
      compactLabel: formatOrbitCountdown(st.continuousMs),
      urgent: false,
    };
  }
  return null;
}

export interface ActivityLayout {
  primary: ActivityKind | 'clock';
  leftBubble: ActivityKind | null;
  rightBubble: ActivityKind | null;
}

/**
 * 多活动同时在线时的主胶囊 + 左右小圆泡分配：
 * 优先级：正在录屏 > 后台任务进度 > 正在播放 > 进行中专注 > 屏幕时间紧急态（分心/休息/隐私/通话） > 闭麦提醒 > 今日下一个日程 > 防锁屏常亮 > 暂停中专注 > 屏幕时间心流/学习态 > 天气伴随圆泡。
 * 注意：
 * - 已暂停的浏览器视频 / 歌曲不占用收起态胶囊或伴随圆泡，避免暂停后灵动岛长期停留在静止音乐态；
 * - 天气仅在主胶囊已被其他活动占据时作为伴随圆泡弹出（空闲态主胶囊本身已显示天气，避免重复）。
 * 1 个活动占主胶囊；2 个时第 2 个放右侧小圆泡；3 个时第 2 个放左侧、第 3 个放右侧。
 */
export function selectActivities(opts: {
  recording?: RecordingState | null;
  taskActive?: boolean;
  media: MediaSnapshot | null;
  showMedia: boolean;
  focus: FocusState | null;
  upcoming: IslandEvent | null;
  micMuted?: boolean;
  keepAwake?: boolean;
  showWeather?: boolean;
  screenTime?: IslandScreenTimePayload | null;
  showScreenTime?: boolean;
  now?: number;
}): ActivityLayout {
  const activeMedia = opts.showMedia && opts.media?.active ? opts.media : null;
  const stVis = opts.showScreenTime
    ? resolveScreenTimeVisual(opts.screenTime, opts.now ?? Date.now())
    : null;
  const ordered: ActivityKind[] = [];
  const push = (k: ActivityKind) => {
    if (!ordered.includes(k)) ordered.push(k);
  };
  if (opts.recording?.active) push('recording');
  if (opts.taskActive) push('task');
  if (activeMedia?.playing) push('media');
  if (opts.focus && !opts.focus.paused) push('focus');
  if (stVis?.urgent) push('screentime');
  if (opts.micMuted) push('mic');
  if (opts.upcoming) push('calendar');
  if (opts.keepAwake) push('awake');
  if (opts.focus && opts.focus.paused) push('focus');
  if (stVis && !stVis.urgent) push('screentime');
  if (opts.showWeather && ordered.length >= 1) push('weather');

  if (ordered.length === 0) return { primary: 'clock', leftBubble: null, rightBubble: null };
  // 经典模式下取消计时器左右伴随小球（focus 仅可占主槽，不拆为左右圆泡；音乐/天气/日程/屏幕时间等圆泡保留）
  const bubbles = ordered.slice(1).filter((k) => k !== 'focus');
  if (bubbles.length === 0) return { primary: ordered[0]!, leftBubble: null, rightBubble: null };
  if (bubbles.length === 1) return { primary: ordered[0]!, leftBubble: null, rightBubble: bubbles[0]! };
  return { primary: ordered[0]!, leftBubble: bubbles[0]!, rightBubble: bubbles[1]! };
}

/** 网络吞吐速率格式化：0 B/s → 128 KB/s → 12.4 MB/s */
export function formatNetSpeed(bps: number): string {
  if (!Number.isFinite(bps) || bps < 1024) return `${Math.max(0, Math.round(bps))} B/s`;
  const kb = bps / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB/s`;
  const mb = kb / 1024;
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB/s`;
}

/** 系统运行时长：3h 24m / 2d 5h / 18m */
export function formatUptime(secs: number): string {
  const totalMin = Math.max(1, Math.floor(secs / 60));
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return `${mins}m`;
}

/** 内存用量：14.2 / 32 GB */
export function formatMemGb(usedMb: number, totalMb: number): string {
  const used = (usedMb / 1024).toFixed(1);
  const total = Math.round(totalMb / 1024);
  return `${used} / ${total} GB`;
}

/* ───────────────────────── 同步歌词查找 ───────────────────────── */

/** 根据当前播放毫秒数定位正在唱的那一行歌词索引（未到首句返回 0，无歌词返回 -1）。 */
export function activeLyricIndex(lines: LyricLine[], posMs: number): number {
  if (lines.length === 0) return -1;
  // 稍微提前 220ms 切换，人眼感觉更跟拍
  const target = posMs + 220;
  let lo = 0;
  let hi = lines.length - 1;
  let ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid]!.timeMs <= target) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

/* ───────────────────────── 便签待办提取与勾选回写 ───────────────────────── */

export interface IslandTodoItem {
  id: string;
  noteId: string;
  lineIndex: number;
  text: string;
  done: boolean;
  color: string;
  paperBg?: string;
  paperPattern?: Pattern;
  stickerSource?: 'builtin' | 'asset';
  stickerId?: string;
  timeHint: string | null;
}

const TODO_LINE_RE = /^(\s*(?:[-*+]\s+)?)\[([ xX✓✔])\]\s*(.*)$/;

/** 从活跃便签正文中提取可直接在灵动岛勾选的待办事项（未完成优先，最多 12 条）。 */
export function extractNoteTodos(items: NoteItem[]): IslandTodoItem[] {
  const out: IslandTodoItem[] = [];
  for (const note of items) {
    if (note.status !== 'active') continue;
    const pal = paletteOf(note.color);
    const paper = paperOf(note.appearance);
    const normSticker = normalizeSticker(note.appearance?.sticker);
    const stickerSource = normSticker?.source;
    const stickerId = normSticker?.assetId;
    const lines = note.body.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const m = TODO_LINE_RE.exec(lines[i]!);
      if (!m) continue;
      const done = m[2] !== ' ';
      const raw = (m[3] ?? '').trim();
      if (!raw) continue;
      const timeMatch = /@(\d{1,2}[:：点]\d{0,2}|\d+\s*(?:min|m|h|小时|分钟))/i.exec(raw);
      out.push({
        id: `${note.id}:${i}`,
        noteId: note.id,
        lineIndex: i,
        text: raw.replace(/@\S+\s*/g, '').trim() || raw,
        done,
        color: done ? ISLAND_COLORS.blue : ISLAND_COLORS.orange,
        paperBg: pal.bg,
        paperPattern: paper.pattern,
        stickerSource,
        stickerId,
        timeHint: timeMatch ? timeMatch[1]! : null,
      });
    }
  }
  return out.sort((a, b) => Number(a.done) - Number(b.done)).slice(0, 12);
}

/** 切换某条便签第 lineIndex 行的待办勾选状态（无副作用，返回新正文）。 */
export function toggleNoteTodoLine(body: string, lineIndex: number): string {
  const lines = body.split(/\r?\n/);
  const cur = lines[lineIndex];
  if (cur === undefined) return body;
  const m = TODO_LINE_RE.exec(cur);
  if (!m) return body;
  const nextMark = m[2] === ' ' ? 'x' : ' ';
  lines[lineIndex] = `${m[1]}[${nextMark}] ${m[3]}`;
  return lines.join('\n');
}

/* ───────────────────────── 离线即时速算 & 单位换算（安全递归下降解析器，无 eval） ───────────────────────── */

export interface QuickMathResult {
  expr: string;
  value: number;
  formatted: string;
  /** 复制到剪贴板的纯净文本（算式为数值，单位换算带目标单位） */
  copyText: string;
}

interface UnitDef {
  group: 'length' | 'weight' | 'data' | 'time';
  factor: number;
  label: string;
}

const UNIT_TABLE: Record<string, UnitDef> = {
  // 长度（基准：米）
  mm: { group: 'length', factor: 0.001, label: 'mm' },
  毫米: { group: 'length', factor: 0.001, label: 'mm' },
  cm: { group: 'length', factor: 0.01, label: 'cm' },
  厘米: { group: 'length', factor: 0.01, label: 'cm' },
  m: { group: 'length', factor: 1, label: 'm' },
  米: { group: 'length', factor: 1, label: 'm' },
  km: { group: 'length', factor: 1000, label: 'km' },
  公里: { group: 'length', factor: 1000, label: 'km' },
  千米: { group: 'length', factor: 1000, label: 'km' },
  in: { group: 'length', factor: 0.0254, label: 'in' },
  inch: { group: 'length', factor: 0.0254, label: 'in' },
  inches: { group: 'length', factor: 0.0254, label: 'in' },
  英寸: { group: 'length', factor: 0.0254, label: 'in' },
  ft: { group: 'length', factor: 0.3048, label: 'ft' },
  foot: { group: 'length', factor: 0.3048, label: 'ft' },
  feet: { group: 'length', factor: 0.3048, label: 'ft' },
  英尺: { group: 'length', factor: 0.3048, label: 'ft' },
  mi: { group: 'length', factor: 1609.344, label: 'mi' },
  mile: { group: 'length', factor: 1609.344, label: 'mi' },
  miles: { group: 'length', factor: 1609.344, label: 'mi' },
  英里: { group: 'length', factor: 1609.344, label: 'mi' },
  // 质量（基准：克）
  mg: { group: 'weight', factor: 0.001, label: 'mg' },
  g: { group: 'weight', factor: 1, label: 'g' },
  克: { group: 'weight', factor: 1, label: 'g' },
  kg: { group: 'weight', factor: 1000, label: 'kg' },
  千克: { group: 'weight', factor: 1000, label: 'kg' },
  公斤: { group: 'weight', factor: 1000, label: 'kg' },
  斤: { group: 'weight', factor: 500, label: '斤' },
  t: { group: 'weight', factor: 1_000_000, label: 't' },
  oz: { group: 'weight', factor: 28.349523125, label: 'oz' },
  盎司: { group: 'weight', factor: 28.349523125, label: 'oz' },
  lb: { group: 'weight', factor: 453.59237, label: 'lb' },
  lbs: { group: 'weight', factor: 453.59237, label: 'lb' },
  磅: { group: 'weight', factor: 453.59237, label: 'lb' },
  // 数据容量（基准：字节，1024 进制）
  b: { group: 'data', factor: 1, label: 'B' },
  byte: { group: 'data', factor: 1, label: 'B' },
  bytes: { group: 'data', factor: 1, label: 'B' },
  kb: { group: 'data', factor: 1024, label: 'KB' },
  mb: { group: 'data', factor: 1024 ** 2, label: 'MB' },
  gb: { group: 'data', factor: 1024 ** 3, label: 'GB' },
  tb: { group: 'data', factor: 1024 ** 4, label: 'TB' },
  pb: { group: 'data', factor: 1024 ** 5, label: 'PB' },
  // 时间（基准：秒）
  ms: { group: 'time', factor: 0.001, label: 'ms' },
  s: { group: 'time', factor: 1, label: 's' },
  sec: { group: 'time', factor: 1, label: 's' },
  秒: { group: 'time', factor: 1, label: 's' },
  min: { group: 'time', factor: 60, label: 'min' },
  mins: { group: 'time', factor: 60, label: 'min' },
  分钟: { group: 'time', factor: 60, label: 'min' },
  h: { group: 'time', factor: 3600, label: 'h' },
  hr: { group: 'time', factor: 3600, label: 'h' },
  hrs: { group: 'time', factor: 3600, label: 'h' },
  小时: { group: 'time', factor: 3600, label: 'h' },
  d: { group: 'time', factor: 86_400, label: 'd' },
  day: { group: 'time', factor: 86_400, label: 'd' },
  days: { group: 'time', factor: 86_400, label: 'd' },
  天: { group: 'time', factor: 86_400, label: 'd' },
  wk: { group: 'time', factor: 604_800, label: 'wk' },
  week: { group: 'time', factor: 604_800, label: 'wk' },
  周: { group: 'time', factor: 604_800, label: 'wk' },
};

function parseTempUnit(u: string): 'c' | 'f' | 'k' | null {
  switch (u) {
    case 'c':
    case '°c':
    case '℃':
    case '摄氏度':
      return 'c';
    case 'f':
    case '°f':
    case '℉':
    case '华氏度':
      return 'f';
    case 'k':
    case 'kelvin':
      return 'k';
    default:
      return null;
  }
}

function formatMathNumber(value: number, maxFrac = 6): { rounded: number; formatted: string } {
  const rounded = Math.abs(value - Math.round(value)) < 1e-9 ? Math.round(value) : Number(value.toPrecision(10));
  const formatted = Number.isInteger(rounded)
    ? rounded.toLocaleString('en-US')
    : rounded.toLocaleString('en-US', { maximumFractionDigits: maxFrac });
  return { rounded, formatted };
}

function evalUnitConversion(expr: string): QuickMathResult | null {
  const m = /^([+-]?\d[\d,]*(?:\.\d+)?)\s*([a-zA-Z°℃℉\u4e00-\u9fff]+)\s*(?:to|in|->|=>|转|换算成)\s*([a-zA-Z°℃℉\u4e00-\u9fff]+)$/i.exec(
    expr,
  );
  if (!m) return null;
  const num = Number.parseFloat(m[1]!.replace(/,/g, ''));
  if (!Number.isFinite(num)) return null;
  const fromKey = m[2]!.toLowerCase();
  const toKey = m[3]!.toLowerCase();

  // 温度换算
  const tFrom = parseTempUnit(fromKey);
  const tTo = parseTempUnit(toKey);
  if (tFrom && tTo) {
    const celsius = tFrom === 'c' ? num : tFrom === 'f' ? ((num - 32) * 5) / 9 : num - 273.15;
    const out = tTo === 'c' ? celsius : tTo === 'f' ? (celsius * 9) / 5 + 32 : celsius + 273.15;
    const label = tTo === 'c' ? '°C' : tTo === 'f' ? '°F' : 'K';
    const { rounded, formatted } = formatMathNumber(out, 2);
    return { expr, value: rounded, formatted: `${formatted} ${label}`, copyText: `${formatted} ${label}` };
  }

  // 线性换算（长度 / 质量 / 容量 / 时间）
  const uFrom = UNIT_TABLE[fromKey];
  const uTo = UNIT_TABLE[toKey];
  if (!uFrom || !uTo || uFrom.group !== uTo.group) return null;
  const out = (num * uFrom.factor) / uTo.factor;
  const { rounded, formatted } = formatMathNumber(out, 4);
  const text = `${formatted} ${uTo.label}`;
  return { expr, value: rounded, formatted: text, copyText: text };
}

const MATH_FUNCS: Record<string, (x: number) => number> = {
  sqrt: Math.sqrt,
  abs: Math.abs,
  round: Math.round,
  floor: Math.floor,
  ceil: Math.ceil,
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  log: Math.log10,
  ln: Math.log,
};

/**
 * 识别并计算离线即时数学、进制与单位换算：
 * - 四则、幂运算、括号与常见函数：`+ - * × / ÷ ^ %`、`sqrt(144)`、`pi`、`25% of 480`
 * - 进制速查：`0xff`、`0b101010`
 * - 常用单位换算：`100 km to mi`、`72 f to c`、`512 mb to gb`、`2.5 h 转 min`
 */
export function evalQuickMath(raw: string): QuickMathResult | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 96) return null;
  const expr = trimmed.replace(/[=＝]\s*$/, '').trim();
  if (!expr) return null;

  // 1) 单位换算
  const unitRes = evalUnitConversion(expr);
  if (unitRes) return unitRes;

  // 2) 十六进制 / 二进制字面量速转十进制
  if (/^0x[0-9a-f]+$/i.test(expr)) {
    const value = Number.parseInt(expr.slice(2), 16);
    if (!Number.isSafeInteger(value)) return null;
    const { rounded, formatted } = formatMathNumber(value);
    return { expr, value: rounded, formatted, copyText: String(rounded) };
  }
  if (/^0b[01]+$/i.test(expr)) {
    const value = Number.parseInt(expr.slice(2), 2);
    if (!Number.isSafeInteger(value)) return null;
    const { rounded, formatted } = formatMathNumber(value);
    return { expr, value: rounded, formatted, copyText: String(rounded) };
  }

  // 3) 百分比短语：25% of 480 → (25%)*(480)
  const expanded = expr.replace(/^([+-]?\d[\d,]*(?:\.\d+)?)\s*%\s*(?:of|的)\s*(.+)$/i, '($1%)*($2)');

  const hasFunc = /\b(?:sqrt|abs|round|floor|ceil|sin|cos|tan|log|ln)\s*\(/i.test(expanded);
  const hasConst = /(?:^|[^a-zA-Z])(?:pi|π)(?:$|[^a-zA-Z])/i.test(expanded);
  if (!/[+\-*/×÷^%]/.test(expanded) && !hasFunc && !hasConst) return null;

  const norm = expanded
    .replace(/([\d)])\s*[xX]\s*([\d(])/g, '$1*$2')
    .replace(/[×·]/g, '*')
    .replace(/[÷]/g, '/')
    .replace(/[（]/g, '(')
    .replace(/[）]/g, ')')
    .replace(/π/g, 'pi')
    .replace(/,/g, '')
    .toLowerCase();

  if (!/^[a-z0-9.\s+\-*/^()%]+$/.test(norm)) return null;

  let pos = 0;
  const skip = () => {
    while (pos < norm.length && norm[pos] === ' ') pos += 1;
  };
  const parseExpr = (): number => {
    let left = parseTerm();
    while (true) {
      skip();
      const ch = norm[pos];
      if (ch === '+') {
        pos += 1;
        left += parseTerm();
      } else if (ch === '-') {
        pos += 1;
        left -= parseTerm();
      } else {
        break;
      }
    }
    return left;
  };
  const parseTerm = (): number => {
    let left = parsePower();
    while (true) {
      skip();
      const ch = norm[pos];
      if (ch === '*') {
        pos += 1;
        left *= parsePower();
      } else if (ch === '/') {
        pos += 1;
        const right = parsePower();
        if (right === 0) return Number.NaN;
        left /= right;
      } else {
        break;
      }
    }
    return left;
  };
  const parsePower = (): number => {
    let base = parseUnary();
    skip();
    if (norm[pos] === '^') {
      pos += 1;
      const exp = parsePower();
      base = Math.pow(base, exp);
    }
    return base;
  };
  const parseUnary = (): number => {
    skip();
    if (norm[pos] === '+') {
      pos += 1;
      return parseUnary();
    }
    if (norm[pos] === '-') {
      pos += 1;
      return -parseUnary();
    }
    return parsePrimary();
  };
  const parsePrimary = (): number => {
    skip();
    let val: number;
    if (norm[pos] === '(') {
      pos += 1;
      val = parseExpr();
      skip();
      if (norm[pos] !== ')') return Number.NaN;
      pos += 1;
    } else if (norm[pos] !== undefined && norm[pos]! >= 'a' && norm[pos]! <= 'z') {
      const start = pos;
      while (pos < norm.length && norm[pos]! >= 'a' && norm[pos]! <= 'z') pos += 1;
      const ident = norm.slice(start, pos);
      skip();
      if (ident === 'pi') {
        val = Math.PI;
      } else if (ident === 'e') {
        val = Math.E;
      } else if (ident in MATH_FUNCS && norm[pos] === '(') {
        pos += 1;
        const arg = parseExpr();
        skip();
        if (norm[pos] !== ')') return Number.NaN;
        pos += 1;
        val = MATH_FUNCS[ident]!(arg);
      } else {
        return Number.NaN;
      }
    } else {
      const start = pos;
      let dots = 0;
      while (pos < norm.length && ((norm[pos]! >= '0' && norm[pos]! <= '9') || norm[pos] === '.')) {
        if (norm[pos] === '.') dots += 1;
        pos += 1;
      }
      if (pos === start || dots > 1) return Number.NaN;
      val = Number.parseFloat(norm.slice(start, pos));
    }
    skip();
    while (norm[pos] === '%') {
      pos += 1;
      val /= 100;
      skip();
    }
    return val;
  };

  const value = parseExpr();
  skip();
  if (pos !== norm.length || !Number.isFinite(value)) return null;
  const { rounded, formatted } = formatMathNumber(value);
  return { expr, value: rounded, formatted, copyText: String(rounded) };
}

/* ───────────────────────── 自适应尺寸与手动缩放边界 ───────────────────────── */

export type IslandSizeMode = 'auto' | 'compact' | 'standard' | 'large';

export interface IslandSizeDelta {
  dw: number;
  dh: number;
}

/** 按屏幕逻辑宽度和用户尺寸偏好计算全局缩放倍率（`auto` 自动适配 1366~4K 显示器）。 */
export function computeAdaptiveScale(sizeMode: IslandSizeMode | string | undefined, screenLogicalWidth: number): number {
  switch (sizeMode) {
    case 'compact':
      return 0.9;
    case 'standard':
      return 1.0;
    case 'large':
      return 1.14;
    default: {
      const sw = Number.isFinite(screenLogicalWidth) && screenLogicalWidth > 0 ? screenLogicalWidth : 1920;
      if (sw <= 1366) return 0.92;
      if (sw <= 1680) return 0.96;
      if (sw <= 2100) return 1.0;
      if (sw <= 2800) return 1.08;
      return 1.15;
    }
  }
}

/** 根据当前歌词文本的视觉字宽（汉字≈12.5px、拉丁≈6.8px）计算自适应歌词胶囊宽度，按 12px 步进平滑防抖。 */
export function adaptiveLyricPillWidth(text: string | null | undefined, scale = 1): number {
  const clean = (text ?? '').trim();
  if (!clean) return Math.round(308 * scale);
  let textPx = 0;
  for (const ch of clean) {
    const code = ch.codePointAt(0) ?? 0;
    textPx += code > 0x2e7f ? 12.6 : 6.8;
  }
  const raw = Math.round((textPx + 92) * scale);
  const stepped = Math.round(raw / 12) * 12;
  return Math.max(248, Math.min(Math.round(420 * Math.min(1.15, scale)), stepped));
}

/** 把用户手动拖拽的宽高偏移安全钳位在画布与可用边界内，接近默认值 ±8px 时磁吸归零。 */
export function clampPanelSize(
  baseW: number,
  baseH: number,
  delta: IslandSizeDelta | undefined,
  maxCanvasW = 840,
  maxCanvasH = 440,
): { w: number; h: number; dw: number; dh: number; isCustom: boolean } {
  const rawDw = delta?.dw ?? 0;
  const rawDh = delta?.dh ?? 0;
  const minW = Math.max(320, Math.round(baseW * 0.82));
  const maxW = Math.max(baseW, Math.min(820, maxCanvasW));
  const minH = Math.max(124, Math.round(baseH * 0.82));
  const maxH = Math.max(baseH, Math.min(440, maxCanvasH));

  const w = Math.round(Math.max(minW, Math.min(maxW, baseW + rawDw)));
  const h = Math.round(Math.max(minH, Math.min(maxH, baseH + rawDh)));
  const dw = Math.abs(w - baseW) <= 8 ? 0 : w - baseW;
  const dh = Math.abs(h - baseH) <= 8 ? 0 : h - baseH;
  return {
    w: baseW + dw,
    h: baseH + dh,
    dw,
    dh,
    isCustom: dw !== 0 || dh !== 0,
  };
}

export interface WheelContainerMetrics {
  axis: 'vertical' | 'horizontal' | 'both' | 'always';
  scrollHeight?: number;
  clientHeight?: number;
  scrollWidth?: number;
  clientWidth?: number;
  scrollableFlag?: boolean;
}

/**
 * 判定当前鼠标滚轮应交给内部容器滚动，还是透传给灵动岛切换面板：
 * - 当列表/视图内容未溢出（无需滚动，含分数 DPI 2px 误差容忍）时返回 false，直接允许滚轮切页；
 * - 当纵向列表溢出但用户触发横向滚轮（如触摸板双指横滑 / 侧倾滚轮）时也返回 false，顺手切页；
 * - 专用旋钮（如番茄钟滚轮刻度尺）始终返回 true 独占滚轮。
 */
export function shouldYieldWheel(
  metrics: WheelContainerMetrics,
  deltaX: number,
  deltaY: number,
): boolean {
  if (metrics.axis === 'always') return true;
  const absX = Math.abs(deltaX);
  const absY = Math.abs(deltaY);
  const isHorizontalGesture = absX > absY;
  const canScrollY =
    metrics.scrollableFlag !== undefined
      ? metrics.scrollableFlag
      : (metrics.scrollHeight ?? 0) > (metrics.clientHeight ?? 0) + 2;
  const canScrollX = (metrics.scrollWidth ?? 0) > (metrics.clientWidth ?? 0) + 2;

  if (metrics.axis === 'vertical') {
    return canScrollY && !isHorizontalGesture;
  }
  if (metrics.axis === 'horizontal') {
    return canScrollX;
  }
  return (canScrollY && !isHorizontalGesture) || (canScrollX && isHorizontalGesture);
}

const POMO_PREFS_KEY = 'clipflow-island-pomo-prefs';

export interface PomodoroPrefs {
  focusMin: number;
  breakMin: number;
  soundOn: boolean;
}

export function loadPomodoroPrefs(): PomodoroPrefs {
  try {
    const raw = window.localStorage.getItem(POMO_PREFS_KEY);
    if (raw) {
      const p = JSON.parse(raw) as Partial<PomodoroPrefs>;
      return {
        focusMin: typeof p.focusMin === 'number' && p.focusMin >= 1 && p.focusMin <= 90 ? Math.round(p.focusMin) : 25,
        breakMin: typeof p.breakMin === 'number' && p.breakMin >= 1 && p.breakMin <= 30 ? Math.round(p.breakMin) : 5,
        soundOn: typeof p.soundOn === 'boolean' ? p.soundOn : true,
      };
    }
  } catch {
    // ignore storage errors
  }
  return { focusMin: 25, breakMin: 5, soundOn: true };
}

export function savePomodoroPrefs(prefs: PomodoroPrefs) {
  try {
    window.localStorage.setItem(POMO_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage errors
  }
}

export interface StartQuickTimerOptions {
  label?: string;
  color?: string;
  icon?: FocusTimerIcon;
}
