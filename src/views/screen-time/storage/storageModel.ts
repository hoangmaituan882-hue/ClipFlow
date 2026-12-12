// 存储页纯计算模型（算法与视觉规范适配自 ScreenMemoDesktop，AGPL-3.0）：
// - 体积格式化、最大余数法百分比（严格加总 100.0%）
// - 14 天门槛续航推算（insufficient / idle / plateau / days）
// - 存储刻度列构建（含不足 14 天虚线占位列、压缩/过期预测斜线分类）
// - 7×24 打卡矩阵分位着色 & 长路径智能首尾切分

import type {
  MaintenancePolicyInput,
  StorageDayStat,
  StorageHourCell,
} from '@/lib/types';

export const MIN_HISTORY_DAYS = 14;
export const DEFAULT_TARGET_KB = 240;

export function fmtSize(bytes: number): string {
  const b = Math.max(0, Number.isFinite(bytes) ? bytes : 0);
  if (b < 1024) return `${Math.round(b)} B`;
  const kb = b / 1024;
  if (kb < 1024) return `${kb < 100 ? kb.toFixed(1) : Math.round(kb)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb < 100 ? mb.toFixed(1) : mb.toFixed(1)} MB`;
  const gb = mb / 1024;
  if (gb < 1024) return `${gb < 100 ? gb.toFixed(2) : gb.toFixed(1)} GB`;
  const tb = gb / 1024;
  return `${tb.toFixed(2)} TB`;
}

export function fmtSizeParts(bytes: number): { num: string; unit: string } {
  const text = fmtSize(bytes);
  const idx = text.lastIndexOf(' ');
  if (idx < 0) return { num: text, unit: '' };
  return { num: text.slice(0, idx), unit: text.slice(idx + 1) };
}

export function fmtCount(n: number): string {
  return Math.max(0, Math.round(n)).toLocaleString();
}

export function shiftIsoDay(day: string, deltaDays: number): string {
  const [y, m, d] = day.split('-').map(Number);
  const dt = new Date(y || 2026, (m || 1) - 1, (d || 1) + deltaDays);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

export function daysBetween(a: string, b: string): number {
  const [ya, ma, da] = a.split('-').map(Number);
  const [yb, mb, db] = b.split('-').map(Number);
  const ta = Date.UTC(ya || 2026, (ma || 1) - 1, da || 1);
  const tb = Date.UTC(yb || 2026, (mb || 1) - 1, db || 1);
  return Math.round((tb - ta) / 86_400_000);
}

/** 从最早有记录那天到今天一共跨越的自然日天数（与 ScreenMemo 定义一致）。 */
export function countRecordedDays(days: readonly StorageDayStat[], today: string): number {
  const first = days[0]?.day;
  if (!first) return 0;
  return Math.max(1, daysBetween(first, today) + 1);
}

export interface DailyRate {
  windowDays: number;
  framesPerDay: number;
  bytesPerDay: number;
}

/** 排除尚未结束的今天，取最近最多 30 个完整自然日的平均日增帧数与体积。 */
export function recentDailyRate(days: readonly StorageDayStat[], today: string): DailyRate | null {
  const first = days[0]?.day;
  if (!first) return null;
  const fullSpan = Math.max(0, daysBetween(first, today));
  if (fullSpan === 0) {
    const t = days.find((d) => d.day === today);
    if (!t || t.count === 0) return null;
    return { windowDays: 1, framesPerDay: t.count, bytesPerDay: t.bytes };
  }
  const windowDays = Math.min(30, fullSpan);
  const from = shiftIsoDay(today, -windowDays);
  let frames = 0;
  let bytes = 0;
  for (const d of days) {
    if (d.day >= from && d.day < today) {
      frames += d.count;
      bytes += d.bytes;
    }
  }
  return {
    windowDays,
    framesPerDay: frames / windowDays,
    bytesPerDay: bytes / windowDays,
  };
}

export type RunwayEstimate =
  | { kind: 'insufficient'; recordedDays: number }
  | { kind: 'idle'; windowDays: number }
  | { kind: 'plateau'; ceilingBytes: number }
  | { kind: 'days'; days: number; capped: boolean };

export function projectRunway(opts: {
  recordedDays: number;
  freeBytes: number;
  rate: DailyRate | null;
  policy: MaintenancePolicyInput;
}): RunwayEstimate {
  const { recordedDays, freeBytes, rate, policy } = opts;
  if (recordedDays < MIN_HISTORY_DAYS || !rate) {
    return { kind: 'insufficient', recordedDays };
  }
  if (rate.framesPerDay <= 0 || rate.bytesPerDay <= 0) {
    return { kind: 'idle', windowDays: rate.windowDays };
  }
  const rawPerDay = rate.bytesPerDay;
  const compressedPerDay = Math.min(rawPerDay, rate.framesPerDay * policy.compressTargetKb * 1024);

  if (policy.expireAfterDays > 0) {
    const rawDays =
      policy.compressAfterDays > 0
        ? Math.min(policy.compressAfterDays, policy.expireAfterDays)
        : policy.expireAfterDays;
    const cmpDays = Math.max(0, policy.expireAfterDays - rawDays);
    const ceilingBytes = Math.round(rawDays * rawPerDay + cmpDays * compressedPerDay);
    if (ceilingBytes < freeBytes * 0.85) {
      return { kind: 'plateau', ceilingBytes };
    }
  }

  const effectiveDaily =
    policy.compressAfterDays > 0 ? compressedPerDay : rawPerDay;
  const days = Math.max(1, Math.floor(freeBytes / Math.max(1, effectiveDaily)));
  const maxDays = 365 * 5;
  return {
    kind: 'days',
    days: Math.min(days, maxDays),
    capped: days > maxDays,
  };
}

/** 最大余数法百分比（单位：0.1%，加总严格等于 1000 即 100.0%）。 */
export function largestRemainderTenths(values: readonly number[]): number[] {
  const total = values.reduce((a, b) => a + Math.max(0, b), 0);
  if (total <= 0) return values.map(() => 0);
  const raw = values.map((v) => (Math.max(0, v) / total) * 1000);
  const floors = raw.map((x) => Math.floor(x));
  let rem = 1000 - floors.reduce((a, b) => a + b, 0);
  const order = raw
    .map((x, i) => ({ i, frac: x - floors[i]! }))
    .sort((a, b) => b.frac - a.frac);
  for (let k = 0; k < rem && k < order.length; k += 1) {
    floors[order[k]!.i]! += 1;
  }
  return floors;
}

export type RulerRange = '30' | '90' | 'all';

export interface RulerCol {
  day: string;
  today: boolean;
  future: boolean;
  count: number;
  bytes: number;
  rawCount: number;
  rawBytes: number;
  compressedCount: number;
  compressedBytes: number;
  starredCount: number;
  willCompress: boolean;
  willExpire: boolean;
}

export function buildRulerColumns(
  days: readonly StorageDayStat[],
  today: string,
  range: RulerRange,
  policy: MaintenancePolicyInput,
): RulerCol[] {
  const byDay = new Map<string, StorageDayStat>();
  for (const d of days) byDay.set(d.day, d);

  const firstDay = days[0]?.day ?? today;
  let start = firstDay;
  if (range === '30') {
    const c = shiftIsoDay(today, -29);
    start = c > firstDay ? c : firstDay;
  } else if (range === '90') {
    const c = shiftIsoDay(today, -89);
    start = c > firstDay ? c : firstDay;
  }

  const span = Math.max(1, daysBetween(start, today) + 1);
  const compressCutoff =
    policy.compressAfterDays > 0 ? shiftIsoDay(today, -policy.compressAfterDays) : null;
  const expireCutoff =
    policy.expireAfterDays > 0 ? shiftIsoDay(today, -policy.expireAfterDays) : null;

  const cols: RulerCol[] = [];
  for (let i = 0; i < span; i += 1) {
    const dk = shiftIsoDay(start, i);
    const stat = byDay.get(dk);
    const rawCount = stat?.rawCount ?? 0;
    const count = stat?.count ?? 0;
    const willExpire = Boolean(expireCutoff && dk < expireCutoff && count > 0);
    const willCompress = Boolean(
      !willExpire && compressCutoff && dk < compressCutoff && rawCount > 0,
    );
    cols.push({
      day: dk,
      today: dk === today,
      future: false,
      count,
      bytes: stat?.bytes ?? 0,
      rawCount,
      rawBytes: stat?.rawBytes ?? 0,
      compressedCount: stat?.compressedCount ?? 0,
      compressedBytes: stat?.compressedBytes ?? 0,
      starredCount: stat?.starredCount ?? 0,
      willCompress,
      willExpire,
    });
  }

  // 不足 14 天时在右侧绘出虚线未来占位柱（复刻 ScreenMemo 视觉节奏）
  if (range === 'all' && cols.length < MIN_HISTORY_DAYS) {
    const pad = MIN_HISTORY_DAYS - cols.length;
    for (let i = 1; i <= pad; i += 1) {
      cols.push({
        day: shiftIsoDay(today, i),
        today: false,
        future: true,
        count: 0,
        bytes: 0,
        rawCount: 0,
        rawBytes: 0,
        compressedCount: 0,
        compressedBytes: 0,
        starredCount: 0,
        willCompress: false,
        willExpire: false,
      });
    }
  }

  return cols;
}

export function splitDisplayPath(path: string): { head: string; tail: string } {
  const clean = path.trim();
  if (!clean) return { head: '', tail: '' };
  const sep = clean.includes('\\') ? '\\' : '/';
  const parts = clean.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 2) return { head: '', tail: clean };
  const tail = `${sep}${parts.slice(-2).join(sep)}`;
  const head = clean.slice(0, Math.max(0, clean.length - tail.length));
  return { head, tail };
}

export interface PunchMatrix {
  grid: { count: number; bytes: number; shade: number }[][];
  hourTotals: { count: number; bytes: number }[];
  maxHourCount: number;
}

export function buildPunchcard(hours: readonly StorageHourCell[]): PunchMatrix {
  const grid = Array.from({ length: 7 }, () =>
    Array.from({ length: 24 }, () => ({ count: 0, bytes: 0, shade: 0 })),
  );
  const hourTotals = Array.from({ length: 24 }, () => ({ count: 0, bytes: 0 }));

  const nonZero: number[] = [];
  for (const h of hours) {
    if (h.weekday < 0 || h.weekday >= 7 || h.hour < 0 || h.hour >= 24) continue;
    const cell = grid[h.weekday]![h.hour]!;
    cell.count += h.count;
    cell.bytes += h.bytes;
    hourTotals[h.hour]!.count += h.count;
    hourTotals[h.hour]!.bytes += h.bytes;
  }

  for (let w = 0; w < 7; w += 1) {
    for (let hr = 0; hr < 24; hr += 1) {
      const c = grid[w]![hr]!.count;
      if (c > 0) nonZero.push(c);
    }
  }
  nonZero.sort((a, b) => a - b);
  const maxVal = nonZero[nonZero.length - 1] ?? 1;

  for (let w = 0; w < 7; w += 1) {
    for (let hr = 0; hr < 24; hr += 1) {
      const cell = grid[w]![hr]!;
      if (cell.count <= 0) {
        cell.shade = 0;
      } else {
        const ratio = Math.log1p(cell.count) / Math.log1p(maxVal);
        cell.shade = Math.min(5, Math.max(1, Math.ceil(ratio * 5)));
      }
    }
  }

  const maxHourCount = Math.max(1, ...hourTotals.map((x) => x.count));
  return { grid, hourTotals, maxHourCount };
}
