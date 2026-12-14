// Dayflow 风格纯几何布局与数据处理算法（参考 JerryZLiu/Dayflow, MIT）：
// 1. Bruls–Huizing–van Wijk Squarified Treemap（外层分类 + 内层应用双级面积比例布局，输出 0–100% 响应式矩形）
// 2. 每日小时热力格 → 按时间轴真实起止定位的连续彩色片段（Dayflow Time distribution）
// 3. 叙事摘要量化词自动加粗切分（时间戳 / 时长 / 百分比 / 次数）

import type { ScreenStage, WeekHeatCell } from '@/lib/types';

export interface TreemapInput<T> {
  id: string;
  value: number;
  data: T;
}

export interface TreemapRect<T> {
  id: string;
  /** 百分比坐标 0–100 */
  x: number;
  y: number;
  w: number;
  h: number;
  value: number;
  data: T;
}

function worstAspectRatio(areas: number[], sideLen: number): number {
  if (areas.length === 0 || sideLen <= 0) return Number.POSITIVE_INFINITY;
  let sum = 0;
  let minA = Number.POSITIVE_INFINITY;
  let maxA = 0;
  for (const a of areas) {
    sum += a;
    if (a < minA) minA = a;
    if (a > maxA) maxA = a;
  }
  if (sum <= 0 || minA <= 0) return Number.POSITIVE_INFINITY;
  const s2 = sideLen * sideLen;
  const sum2 = sum * sum;
  return Math.max((s2 * maxA) / sum2, sum2 / (s2 * minA));
}

/**
 * 标准 Squarified Treemap 布局：保证所有子矩形面积严格按 value 比例分配并铺满 0..100 × 0..100 容器。
 */
export function squarifyLayout<T>(
  items: readonly TreemapInput<T>[],
  aspect = 1.35,
): TreemapRect<T>[] {
  const valid = items
    .filter((i) => Number.isFinite(i.value) && i.value > 0)
    .sort((a, b) => b.value - a.value);
  if (valid.length === 0) return [];

  const totalVal = valid.reduce((acc, it) => acc + it.value, 0);
  const boxW = 100 * Math.max(0.4, aspect);
  const boxH = 100;
  const totalArea = boxW * boxH;
  const scaled = valid.map((it) => ({
    ...it,
    area: (it.value / totalVal) * totalArea,
  }));

  const rects: TreemapRect<T>[] = [];
  let rx = 0;
  let ry = 0;
  let rw = boxW;
  let rh = boxH;

  let idx = 0;
  while (idx < scaled.length && rw > 1e-6 && rh > 1e-6) {
    const shortSide = Math.min(rw, rh);
    const row: typeof scaled = [scaled[idx]!];
    const rowAreas: number[] = [scaled[idx]!.area];
    let curWorst = worstAspectRatio(rowAreas, shortSide);
    idx += 1;

    while (idx < scaled.length) {
      const next = scaled[idx]!;
      const nextAreas = [...rowAreas, next.area];
      const nextWorst = worstAspectRatio(nextAreas, shortSide);
      if (nextWorst <= curWorst) {
        row.push(next);
        rowAreas.push(next.area);
        curWorst = nextWorst;
        idx += 1;
      } else {
        break;
      }
    }

    const rowSum = rowAreas.reduce((a, b) => a + b, 0);
    const horizontalCut = rw >= rh; // 沿较短边排布，剩余空间向宽边推进

    if (horizontalCut) {
      const colW = Math.min(rw, rowSum / rh);
      let cy = ry;
      for (const item of row) {
        const ch = colW > 1e-6 ? item.area / colW : 0;
        rects.push({
          id: item.id,
          x: (rx / boxW) * 100,
          y: (cy / boxH) * 100,
          w: (colW / boxW) * 100,
          h: (ch / boxH) * 100,
          value: item.value,
          data: item.data,
        });
        cy += ch;
      }
      rx += colW;
      rw = Math.max(0, rw - colW);
    } else {
      const rowH = Math.min(rh, rowSum / rw);
      let cx = rx;
      for (const item of row) {
        const cw = rowH > 1e-6 ? item.area / rowH : 0;
        rects.push({
          id: item.id,
          x: (cx / boxW) * 100,
          y: (ry / boxH) * 100,
          w: (cw / boxW) * 100,
          h: (rowH / boxH) * 100,
          value: item.value,
          data: item.data,
        });
        cx += cw;
      }
      ry += rowH;
      rh = Math.max(0, rh - rowH);
    }
  }

  return rects;
}

export interface DayHourRun {
  startHour: number;
  endHour: number;
  stage: ScreenStage;
  activeMs: number;
}

/** 将某日按小时热力格归并成连续的彩色时间带（用于 Dayflow Time distribution）。 */
export function buildDayChronoRuns(
  cells: readonly WeekHeatCell[],
  minHour: number,
  maxHour: number,
): DayHourRun[] {
  const byHour = new Map<number, WeekHeatCell>();
  for (const c of cells) byHour.set(c.hour, c);

  const runs: DayHourRun[] = [];
  for (let h = minHour; h <= maxHour; h += 1) {
    const c = byHour.get(h);
    if (!c || c.activeMs < 60_000) continue;
    let stage: ScreenStage = 'browse';
    if (c.balance >= 0.35) stage = 'flow';
    else if (c.balance >= 0.05) stage = 'create';
    else if (c.balance <= -0.15) stage = 'distract';

    const prev = runs[runs.length - 1];
    if (prev && prev.stage === stage && prev.endHour === h) {
      prev.endHour = h + 1;
      prev.activeMs += c.activeMs;
    } else {
      runs.push({ startHour: h, endHour: h + 1, stage, activeMs: c.activeMs });
    }
  }
  return runs;
}

export interface MetricSpan {
  text: string;
  bold: boolean;
}

const METRIC_RE =
  /(\d{1,2}:\d{2}(?:\s?[AP]M)?|\d+(?:\.\d+)?%|\d+\s*(?:小时\s*\d+\s*分(?:钟)?|小时|分钟|秒|次|段|帧|hrs?\s*\d+\s*mins?|hrs?|mins?|times?))/gi;

/** Dayflow SUMMARY 量化词自动加粗（时间、时长、百分比、次数）。 */
export function tokenizeBoldMetrics(text: string): MetricSpan[] {
  if (!text) return [];
  const out: MetricSpan[] = [];
  let last = 0;
  for (const match of text.matchAll(METRIC_RE)) {
    const idx = match.index ?? 0;
    if (idx > last) {
      out.push({ text: text.slice(last, idx), bold: false });
    }
    out.push({ text: match[0], bold: true });
    last = idx + match[0].length;
  }
  if (last < text.length) {
    out.push({ text: text.slice(last), bold: false });
  }
  return out;
}

export interface ColumnBand {
  y: number;
  h: number;
}

/**
 * 桑基图保底高度归一化布局（water-filling）：
 * 保证每个节点达到 minH（若总空间足够）且全部节点 + 间隙严格贴合 usableH，彻底消除底部溢出裁切。
 */
export function allocateColumnHeights(
  weights: readonly number[],
  usableH: number,
  minH: number,
  gap: number,
): ColumnBand[] {
  const n = weights.length;
  if (n === 0) return [];
  const avail = Math.max(0, usableH - Math.max(0, n - 1) * gap);
  const heights = new Array<number>(n).fill(0);

  if (n * minH >= avail) {
    const each = avail / n;
    for (let i = 0; i < n; i += 1) heights[i] = each;
  } else {
    const safeW = weights.map((w) => (Number.isFinite(w) && w > 0 ? w : 0));
    const locked = new Array<boolean>(n).fill(false);
    let remAvail = avail;
    let remSum = safeW.reduce((acc, w) => acc + w, 0);

    let changed = true;
    while (changed) {
      changed = false;
      const freeCount = locked.reduce((acc, l) => acc + (l ? 0 : 1), 0);
      if (freeCount === 0) break;
      for (let i = 0; i < n; i += 1) {
        if (locked[i]) continue;
        const share = remSum > 0 ? (safeW[i]! / remSum) * remAvail : remAvail / freeCount;
        if (share < minH) {
          locked[i] = true;
          heights[i] = minH;
          remAvail -= minH;
          remSum -= safeW[i]!;
          changed = true;
        }
      }
    }

    const freeCount = locked.reduce((acc, l) => acc + (l ? 0 : 1), 0);
    for (let i = 0; i < n; i += 1) {
      if (locked[i]) continue;
      heights[i] = remSum > 0 ? (safeW[i]! / remSum) * remAvail : remAvail / Math.max(1, freeCount);
    }
  }

  let curY = 0;
  return heights.map((h) => {
    const band = { y: curY, h };
    curY += h + gap;
    return band;
  });
}

/** 按中英文视觉宽估算安全截断 SVG 标签并补省略号，避免英文单词半截切断。 */
export function truncateSvgLabel(text: string, maxUnits = 15): string {
  let units = 0;
  let cutIdx = text.length;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const w = code > 0x2e80 ? 1.75 : 1;
    if (units + w > maxUnits) {
      cutIdx = i;
      break;
    }
    units += w;
  }
  if (cutIdx >= text.length) return text;
  const trimmed = text.slice(0, Math.max(1, cutIdx - 1)).trimEnd();
  return `${trimmed}…`;
}
