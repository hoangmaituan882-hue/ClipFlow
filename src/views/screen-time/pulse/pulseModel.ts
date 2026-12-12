// 时脉（Pulse Timeline）纯前端数学引擎：
// - categories.json 多级分类与动态历史重归类
// - 拖选区无偏统计（严格排除 null 缺失读数，绝不把缺失当作 0）
// - 自适应时间标尺刻度（跨多日 → 小时 → 分钟 → 秒级）
// - 断档感知折线分段（null 与采集空档自然断开，不画坠零假线）

import type {
  PulseActivitySpan,
  PulseAppInfo,
  PulseCategoriesFile,
  PulseCategoryDef,
  PulseMediaSpan,
  PulseMetricPoint,
  PulseRangeSnapshot,
} from '@/lib/types';

export const PULSE_TRACK_IDS = [
  'foreground',
  'context',
  'afk',
  'cpu',
  'ram',
  'gpu',
  'vram',
  'network',
  'disk',
  'battery',
  'power',
  'audioIn',
  'audioOut',
  'media',
] as const;

export type PulseTrackId = (typeof PULSE_TRACK_IDS)[number];

export interface ResolvedCategory {
  id: string;
  name: string;
  color: string;
  rootId: string;
}

export interface AnalyzedContext {
  title: string;
  domain: string | null;
  durationMs: number;
}

export interface AnalyzedApp {
  appId: number;
  exeKey: string;
  displayName: string;
  iconRelPath: string | null;
  dominantColor: string | null;
  categoryId: string;
  categoryName: string;
  categoryColor: string;
  foregroundMs: number;
  activeMs: number;
  sharePct: number;
  contexts: AnalyzedContext[];
}

export interface CategoryTreeNode {
  id: string;
  name: string;
  color: string;
  activeMs: number;
  sharePct: number;
  appCount: number;
  children: CategoryTreeNode[];
  apps: AnalyzedApp[];
}

export interface MetricRangeStats {
  average: number | null;
  peak: number | null;
  min: number | null;
  totalMiB: number | null;
  coverageMs: number;
  sampleCount: number;
}

export interface AnalyzedMediaEntry {
  key: string;
  title: string;
  artist: string;
  album: string;
  appId: string;
  durationMs: number;
  firstStartMs: number;
  lastEndMs: number;
  playCount: number;
}

export interface PulseRangeAnalysis {
  startMs: number;
  endMs: number;
  spanMs: number;
  activeMs: number;
  foregroundMs: number;
  afkMs: number;
  appSwitches: number;
  apps: AnalyzedApp[];
  categoryTree: CategoryTreeNode[];
  metrics: {
    cpu: MetricRangeStats;
    mem: MetricRangeStats;
    gpu: MetricRangeStats;
    vram: MetricRangeStats;
    netRx: MetricRangeStats;
    netTx: MetricRangeStats;
    diskRead: MetricRangeStats;
    diskWrite: MetricRangeStats;
    audioOut: MetricRangeStats;
    audioIn: MetricRangeStats;
    battery: MetricRangeStats;
  };
  mediaEntries: AnalyzedMediaEntry[];
  mediaRaw: (PulseMediaSpan & { clippedMs: number })[];
}

export const UNCATEGORIZED_ID = 'uncategorized';
export const UNCATEGORIZED_COLOR = '#848b99';

export function overlapMs(aStart: number, aEnd: number, bStart: number, bEnd: number): number {
  const s = Math.max(aStart, bStart);
  const e = Math.min(aEnd, bEnd);
  return e > s ? e - s : 0;
}

function normExe(s: string | null | undefined): string {
  return (s ?? '').trim().toLowerCase().replace(/\.exe$/i, '');
}

export function buildCategoryLookup(doc: PulseCategoriesFile | null | undefined, isZh = true) {
  const map = new Map<string, PulseCategoryDef>();
  for (const c of doc?.categories ?? []) {
    if (c.id.trim()) map.set(c.id.trim(), c);
  }

  const resolveColor = (id: string): string => {
    const visited = new Set<string>();
    let cur: string | null | undefined = id;
    while (cur && !visited.has(cur)) {
      visited.add(cur);
      const def = map.get(cur);
      if (def?.color && def.color.trim()) return def.color.trim();
      cur = def?.parent_id ?? null;
    }
    return UNCATEGORIZED_COLOR;
  };

  const resolveRoot = (id: string): string => {
    const visited = new Set<string>();
    let cur = id;
    while (!visited.has(cur)) {
      visited.add(cur);
      const pid = map.get(cur)?.parent_id?.trim();
      if (!pid || !map.has(pid)) return cur;
      cur = pid;
    }
    return cur;
  };

  const get = (id: string): ResolvedCategory => {
    const def = map.get(id);
    if (!def) {
      return {
        id: UNCATEGORIZED_ID,
        name: isZh ? '未分类' : 'Uncategorized',
        color: UNCATEGORIZED_COLOR,
        rootId: UNCATEGORIZED_ID,
      };
    }
    return {
      id: def.id,
      name: def.name,
      color: resolveColor(def.id),
      rootId: resolveRoot(def.id),
    };
  };

  return { map, get, resolveColor, resolveRoot };
}

/** 按 categories.json 规则优先匹配「域名/标题细粒度规则」，再匹配进程 exe 规则。 */
export function resolveSpanCategory(
  app: PulseAppInfo | undefined,
  title: string,
  domain: string | null,
  doc: PulseCategoriesFile | null | undefined,
  isZh = true,
): ResolvedCategory {
  const lookup = buildCategoryLookup(doc, isZh);
  const rules = doc?.rules ?? [];
  const exeNorm = normExe(app?.exeKey || app?.displayName);
  const domLower = (domain ?? '').trim().toLowerCase();
  const titleLower = (title ?? '').trim().toLowerCase();

  let exeFallbackCatId: string | null = null;

  for (const r of rules) {
    const rExe = normExe(r.exe);
    const rDom = (r.domain ?? '').trim().toLowerCase();
    const rTitle = (r.title_contains ?? '').trim().toLowerCase();
    const hasSpecific = Boolean(rDom || rTitle);

    if (rExe && rExe !== exeNorm) continue;
    if (rDom && (!domLower || (!domLower.includes(rDom) && !titleLower.includes(rDom)))) continue;
    if (rTitle && !titleLower.includes(rTitle)) continue;

    if (hasSpecific) {
      return lookup.get(r.category_id);
    }
    if (rExe && exeFallbackCatId === null) {
      exeFallbackCatId = r.category_id;
    }
  }

  if (exeFallbackCatId) {
    return lookup.get(exeFallbackCatId);
  }
  return lookup.get(UNCATEGORIZED_ID);
}

function computeMetricStats(
  samples: readonly PulseMetricPoint[],
  rangeStart: number,
  rangeEnd: number,
  getAvg: (p: PulseMetricPoint) => number | null,
  getMax: (p: PulseMetricPoint) => number | null,
  isRateMiBPerSec = false,
): MetricRangeStats {
  let weightedSum = 0;
  let coverageMs = 0;
  let peak = -Infinity;
  let minVal = Infinity;
  let sampleCount = 0;

  for (const pt of samples) {
    const avg = getAvg(pt);
    if (avg === null || !Number.isFinite(avg)) continue;
    const ov = overlapMs(pt.tsMs, pt.endMs, rangeStart, rangeEnd);
    if (ov <= 0) continue;
    const bucketLen = Math.max(1, pt.endMs - pt.tsMs);
    const ratio = ov / bucketLen;
    const effectiveMs = pt.sampleMs > 0 ? Math.min(ov, pt.sampleMs * ratio) : ov;
    if (effectiveMs <= 0) continue;

    weightedSum += avg * effectiveMs;
    coverageMs += effectiveMs;
    sampleCount += 1;
    const hi = getMax(pt);
    const hiVal = hi !== null && Number.isFinite(hi) ? Math.max(avg, hi) : avg;
    if (hiVal > peak) peak = hiVal;
    if (avg < minVal) minVal = avg;
  }

  if (coverageMs <= 0) {
    return {
      average: null,
      peak: null,
      min: null,
      totalMiB: null,
      coverageMs: 0,
      sampleCount: 0,
    };
  }

  return {
    average: weightedSum / coverageMs,
    peak: Number.isFinite(peak) ? peak : null,
    min: Number.isFinite(minVal) ? minVal : null,
    totalMiB: isRateMiBPerSec ? weightedSum / 1000 : null,
    coverageMs,
    sampleCount,
  };
}

/** 对选定（或当前可见）时间段执行完整的多轨统计分析与分层分类汇总。 */
export function analyzePulseRange(
  snapshot: PulseRangeSnapshot | null | undefined,
  rangeStartMs: number,
  rangeEndMs: number,
  categoriesFile: PulseCategoriesFile | null | undefined,
  isZh = true,
): PulseRangeAnalysis {
  const startMs = Math.min(rangeStartMs, rangeEndMs);
  const endMs = Math.max(rangeStartMs, rangeEndMs);
  const spanMs = Math.max(0, endMs - startMs);

  const emptyStat: MetricRangeStats = {
    average: null,
    peak: null,
    min: null,
    totalMiB: null,
    coverageMs: 0,
    sampleCount: 0,
  };

  if (!snapshot || spanMs <= 0) {
    return {
      startMs,
      endMs,
      spanMs,
      activeMs: 0,
      foregroundMs: 0,
      afkMs: 0,
      appSwitches: 0,
      apps: [],
      categoryTree: [],
      metrics: {
        cpu: emptyStat,
        mem: emptyStat,
        gpu: emptyStat,
        vram: emptyStat,
        netRx: emptyStat,
        netTx: emptyStat,
        diskRead: emptyStat,
        diskWrite: emptyStat,
        audioOut: emptyStat,
        audioIn: emptyStat,
        battery: emptyStat,
      },
      mediaEntries: [],
      mediaRaw: [],
    };
  }

  const appById = new Map<number, PulseAppInfo>();
  for (const a of snapshot.apps) appById.set(a.id, a);

  const lookup = buildCategoryLookup(categoriesFile, isZh);
  let activeMs = 0;
  let afkMs = 0;
  let appSwitches = 0;
  let prevAppId: number | null = null;
  let prevEndMs = 0;

  interface AppAgg {
    info: PulseAppInfo;
    activeMs: number;
    categoryDurations: Map<string, number>;
    contextMap: Map<string, { title: string; domain: string | null; durationMs: number }>;
  }
  const appAggMap = new Map<number, AppAgg>();

  for (const span of snapshot.activities) {
    const ov = overlapMs(span.startMs, span.endMs, startMs, endMs);
    if (ov <= 0) continue;

    if (span.isAway || span.appId === null) {
      afkMs += ov;
      prevAppId = null;
      prevEndMs = span.endMs;
      continue;
    }

    if (prevAppId !== null && prevAppId !== span.appId && span.startMs - prevEndMs <= 10_000) {
      appSwitches += 1;
    }
    prevAppId = span.appId;
    prevEndMs = span.endMs;

    activeMs += ov;
    const info = appById.get(span.appId) ?? {
      id: span.appId,
      exeKey: `app-${span.appId}`,
      displayName: `App #${span.appId}`,
      iconRelPath: null,
      dominantColor: null,
    };
    let agg = appAggMap.get(info.id);
    if (!agg) {
      agg = {
        info,
        activeMs: 0,
        categoryDurations: new Map(),
        contextMap: new Map(),
      };
      appAggMap.set(info.id, agg);
    }
    agg.activeMs += ov;

    const cat = resolveSpanCategory(info, span.title, span.domain, categoriesFile, isZh);
    agg.categoryDurations.set(cat.id, (agg.categoryDurations.get(cat.id) ?? 0) + ov);

    const ctxLabel = (span.title || span.domain || '').trim();
    if (ctxLabel) {
      const ctxKey = `${ctxLabel}\u0000${span.domain ?? ''}`;
      const prev = agg.contextMap.get(ctxKey);
      if (prev) prev.durationMs += ov;
      else agg.contextMap.set(ctxKey, { title: ctxLabel, domain: span.domain, durationMs: ov });
    }
  }

  const totalDenom = Math.max(1, activeMs);
  const apps: AnalyzedApp[] = Array.from(appAggMap.values())
    .map((agg) => {
      // 取该应用在所选区间内占比最高的分类作为归属分类
      let bestCatId = UNCATEGORIZED_ID;
      let bestDur = -1;
      for (const [cid, dur] of agg.categoryDurations.entries()) {
        if (dur > bestDur) {
          bestDur = dur;
          bestCatId = cid;
        }
      }
      const resolved = lookup.get(bestCatId);
      const contexts = Array.from(agg.contextMap.values())
        .sort((a, b) => b.durationMs - a.durationMs)
        .slice(0, 8);
      return {
        appId: agg.info.id,
        exeKey: agg.info.exeKey,
        displayName: agg.info.displayName,
        iconRelPath: agg.info.iconRelPath,
        dominantColor: agg.info.dominantColor,
        categoryId: resolved.id,
        categoryName: resolved.name,
        categoryColor: resolved.color,
        foregroundMs: agg.activeMs,
        activeMs: agg.activeMs,
        sharePct: (agg.activeMs / totalDenom) * 100,
        contexts,
      };
    })
    .sort((a, b) => b.activeMs - a.activeMs);

  // 构建多级分类树（父分类自动汇总子分类时长与应用数）
  const nodeMap = new Map<string, CategoryTreeNode>();
  const ensureNode = (catId: string): CategoryTreeNode => {
    const existing = nodeMap.get(catId);
    if (existing) return existing;
    const rc = lookup.get(catId);
    const created: CategoryTreeNode = {
      id: rc.id,
      name: rc.name,
      color: rc.color,
      activeMs: 0,
      sharePct: 0,
      appCount: 0,
      children: [],
      apps: [],
    };
    nodeMap.set(catId, created);
    return created;
  };

  for (const app of apps) {
    const leaf = ensureNode(app.categoryId);
    leaf.apps.push(app);
    leaf.activeMs += app.activeMs;
    leaf.appCount += 1;
  }

  // 把子分类向上挂载到父分类
  const roots: CategoryTreeNode[] = [];
  const attached = new Set<string>();
  const allLeafIds = Array.from(nodeMap.keys());
  for (const id of allLeafIds) {
    let curId = id;
    const visited = new Set<string>([curId]);
    while (true) {
      const parentId = lookup.map.get(curId)?.parent_id?.trim();
      if (!parentId || !lookup.map.has(parentId) || visited.has(parentId)) {
        break;
      }
      visited.add(parentId);
      const child = ensureNode(curId);
      const parent = ensureNode(parentId);
      if (!attached.has(curId)) {
        parent.children.push(child);
        attached.add(curId);
      }
      curId = parentId;
    }
  }

  for (const [id, node] of nodeMap.entries()) {
    if (!attached.has(id)) roots.push(node);
  }

  const rollup = (node: CategoryTreeNode): { ms: number; apps: number } => {
    let ms = node.apps.reduce((s, a) => s + a.activeMs, 0);
    let cnt = node.apps.length;
    for (const ch of node.children) {
      const sub = rollup(ch);
      ms += sub.ms;
      cnt += sub.apps;
    }
    node.activeMs = ms;
    node.appCount = cnt;
    node.sharePct = (ms / totalDenom) * 100;
    node.children.sort((a, b) => b.activeMs - a.activeMs);
    node.apps.sort((a, b) => b.activeMs - a.activeMs);
    return { ms, apps: cnt };
  };

  for (const r of roots) rollup(r);
  roots.sort((a, b) => {
    if (a.id === UNCATEGORIZED_ID && b.id !== UNCATEGORIZED_ID) return 1;
    if (b.id === UNCATEGORIZED_ID && a.id !== UNCATEGORIZED_ID) return -1;
    return b.activeMs - a.activeMs;
  });

  // 性能统计（每个指标独立忽略 null，绝不把缺失算成 0）
  const s = snapshot.samples;
  const metrics = {
    cpu: computeMetricStats(s, startMs, endMs, (p) => p.cpuPct, (p) => p.cpuMax),
    mem: computeMetricStats(s, startMs, endMs, (p) => p.memUsedMb, (p) => p.memMaxMb),
    gpu: computeMetricStats(s, startMs, endMs, (p) => p.gpuPct, (p) => p.gpuMax),
    vram: computeMetricStats(s, startMs, endMs, (p) => p.vramUsedMb, (p) => p.vramMaxMb),
    netRx: computeMetricStats(s, startMs, endMs, (p) => p.netRxMbps, (p) => p.netRxMax, true),
    netTx: computeMetricStats(s, startMs, endMs, (p) => p.netTxMbps, (p) => p.netTxMax, true),
    diskRead: computeMetricStats(s, startMs, endMs, (p) => p.diskReadMbps, (p) => p.diskReadMax, true),
    diskWrite: computeMetricStats(s, startMs, endMs, (p) => p.diskWriteMbps, (p) => p.diskWriteMax, true),
    audioOut: computeMetricStats(s, startMs, endMs, (p) => p.audioOutPct, (p) => p.audioOutMax),
    audioIn: computeMetricStats(s, startMs, endMs, (p) => p.audioInPct, (p) => p.audioInMax),
    battery: computeMetricStats(s, startMs, endMs, (p) => p.batteryPct, (p) => p.batteryPct),
  };

  // 媒体记录汇总
  const mediaRaw: (PulseMediaSpan & { clippedMs: number })[] = [];
  const mediaMap = new Map<string, AnalyzedMediaEntry>();
  for (const m of snapshot.mediaSpans) {
    const ov = overlapMs(m.startMs, m.endMs, startMs, endMs);
    if (ov <= 0) continue;
    mediaRaw.push({ ...m, clippedMs: ov });
    const key = `${m.title}\u0000${m.artist}\u0000${m.appId}`;
    const existing = mediaMap.get(key);
    if (existing) {
      existing.durationMs += ov;
      existing.firstStartMs = Math.min(existing.firstStartMs, Math.max(m.startMs, startMs));
      existing.lastEndMs = Math.max(existing.lastEndMs, Math.min(m.endMs, endMs));
      existing.playCount += 1;
    } else {
      mediaMap.set(key, {
        key,
        title: m.title,
        artist: m.artist,
        album: m.album,
        appId: m.appId,
        durationMs: ov,
        firstStartMs: Math.max(m.startMs, startMs),
        lastEndMs: Math.min(m.endMs, endMs),
        playCount: 1,
      });
    }
  }
  const mediaEntries = Array.from(mediaMap.values()).sort((a, b) => b.durationMs - a.durationMs);

  return {
    startMs,
    endMs,
    spanMs,
    activeMs,
    foregroundMs: activeMs,
    afkMs,
    appSwitches,
    apps,
    categoryTree: roots,
    metrics,
    mediaEntries,
    mediaRaw,
  };
}

/* ───────────────────────── 断档感知折线分段（缺失不坠零） ───────────────────────── */

export interface SeriesPoint {
  t: number;
  v: number;
}

/** 将遥测点拆分为连续线段，遇到 null 或时间跨度超过 maxGapMs 时主动断开，绝不画到 0。 */
export function buildContinuousSegments(
  points: readonly PulseMetricPoint[],
  getter: (pt: PulseMetricPoint) => number | null,
  maxGapMs: number,
): SeriesPoint[][] {
  const segments: SeriesPoint[][] = [];
  let cur: SeriesPoint[] = [];
  let lastEndMs = -Infinity;

  for (const pt of points) {
    const val = getter(pt);
    if (val === null || !Number.isFinite(val)) {
      if (cur.length > 0) {
        segments.push(cur);
        cur = [];
      }
      continue;
    }
    if (cur.length > 0 && pt.tsMs - lastEndMs > maxGapMs) {
      segments.push(cur);
      cur = [];
    }
    const midT = (pt.tsMs + pt.endMs) * 0.5;
    cur.push({ t: midT, v: val });
    lastEndMs = pt.endMs;
  }

  if (cur.length > 0) {
    segments.push(cur);
  }
  return segments;
}

/* ───────────────────────── 自适应时间标尺（跨日 → 小时 → 分钟 → 秒） ───────────────────────── */

export interface TimeTick {
  ms: number;
  label: string;
  isDayBoundary: boolean;
}

const TICK_STEPS_MS = [
  1_000,
  2_000,
  5_000,
  10_000,
  15_000,
  30_000,
  60_000,
  2 * 60_000,
  5 * 60_000,
  10 * 60_000,
  15 * 60_000,
  30 * 60_000,
  3_600_000,
  2 * 3_600_000,
  3 * 3_600_000,
  6 * 3_600_000,
  12 * 3_600_000,
  86_400_000,
  2 * 86_400_000,
];

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function computeTimeTicks(startMs: number, endMs: number, widthPx: number, isZh = true): TimeTick[] {
  const span = endMs - startMs;
  if (span <= 0 || widthPx <= 40) return [];
  const targetCount = Math.max(3, Math.floor(widthPx / 88));
  const rawStep = span / targetCount;
  const step = TICK_STEPS_MS.find((s) => s >= rawStep) ?? 86_400_000;

  // 对齐本地时区整点/整日刻度
  const tzOffsetMs = new Date(startMs).getTimezoneOffset() * 60_000;
  const firstLocal = Math.ceil((startMs - tzOffsetMs) / step) * step;
  const first = firstLocal + tzOffsetMs;

  const ticks: TimeTick[] = [];
  const multiDay = span > 26 * 3_600_000;
  const showSeconds = step < 60_000;

  for (let t = first; t <= endMs; t += step) {
    const d = new Date(t);
    const isDayBoundary = d.getHours() === 0 && d.getMinutes() === 0 && d.getSeconds() === 0;
    let label: string;
    if (isDayBoundary || step >= 86_400_000) {
      label = isZh ? `${d.getMonth() + 1}月${d.getDate()}日` : `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}`;
    } else if (showSeconds) {
      label = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
    } else if (multiDay) {
      label = `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:00`;
    } else {
      label = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    }
    ticks.push({ ms: t, label, isDayBoundary });
    if (ticks.length > 60) break;
  }
  return ticks;
}

/* ───────────────────────── 格式化工具 ───────────────────────── */

export function fmtPulseDuration(ms: number, isZh = true): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec === 0) return isZh ? '0秒' : '0s';
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (days > 0) {
    return isZh ? `${days}天 ${hours}小时` : `${days}d ${hours}h`;
  }
  if (hours > 0) {
    return isZh
      ? mins > 0
        ? `${hours}小时 ${mins}分`
        : `${hours}小时`
      : mins > 0
        ? `${hours}h ${mins}m`
        : `${hours}h`;
  }
  if (mins > 0) {
    return isZh
      ? secs > 0
        ? `${mins}分 ${secs}秒`
        : `${mins}分`
      : secs > 0
        ? `${mins}m ${secs}s`
        : `${mins}m`;
  }
  return isZh ? `${secs}秒` : `${secs}s`;
}

export function fmtGiBFromMiB(mib: number | null): string {
  if (mib === null || !Number.isFinite(mib)) return '—';
  if (mib >= 1024) return `${(mib / 1024).toFixed(2)} GiB`;
  if (mib >= 10) return `${mib.toFixed(0)} MiB`;
  return `${mib.toFixed(1)} MiB`;
}

export function fmtRateMiB(mbps: number | null): string {
  if (mbps === null || !Number.isFinite(mbps)) return '—';
  if (mbps >= 100) return `${mbps.toFixed(0)} MiB/s`;
  if (mbps >= 1) return `${mbps.toFixed(2)} MiB/s`;
  return `${(mbps * 1024).toFixed(0)} KiB/s`;
}

export function fmtPct(pct: number | null, digits = 1): string {
  if (pct === null || !Number.isFinite(pct)) return '—';
  return `${pct.toFixed(digits)}%`;
}

export function fmtClockPrecise(ms: number, withSeconds = true): string {
  const d = new Date(ms);
  const base = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return withSeconds ? `${base}:${pad2(d.getSeconds())}` : base;
}

export function fmtRangeHeader(startMs: number, endMs: number, isZh = true): string {
  const a = new Date(startMs);
  const b = new Date(endMs);
  const sameDay =
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate();
  const showSec = endMs - startMs < 2 * 3_600_000;
  const dayA = isZh ? `${a.getMonth() + 1}月${a.getDate()}日` : `${pad2(a.getMonth() + 1)}/${pad2(a.getDate())}`;
  const dayB = isZh ? `${b.getMonth() + 1}月${b.getDate()}日` : `${pad2(b.getMonth() + 1)}/${pad2(b.getDate())}`;
  if (sameDay) {
    return `${dayA} ${fmtClockPrecise(startMs, showSec)} — ${fmtClockPrecise(endMs, showSec)}`;
  }
  return `${dayA} ${fmtClockPrecise(startMs, false)} — ${dayB} ${fmtClockPrecise(endMs, false)}`;
}

export function utcOffsetLabel(): string {
  const mins = -new Date().getTimezoneOffset();
  const sign = mins >= 0 ? '+' : '-';
  const abs = Math.abs(mins);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return `UTC${sign}${pad2(h)}:${pad2(m)}`;
}

/** 合并相邻同应用的活动区间（供前台轨道整洁渲染）。 */
export function mergeContiguousAppSpans(spans: readonly PulseActivitySpan[], maxGapMs = 3_000): PulseActivitySpan[] {
  const out: PulseActivitySpan[] = [];
  for (const s of spans) {
    if (s.isAway || s.appId === null) continue;
    const prev = out[out.length - 1];
    if (prev && prev.appId === s.appId && s.startMs <= prev.endMs + maxGapMs) {
      prev.endMs = Math.max(prev.endMs, s.endMs);
    } else {
      out.push({ ...s });
    }
  }
  return out;
}

/** 在指定时间区间内动态计算速率曲线的合理 Y 轴上限（避免小流量贴地看不清）。 */
export function computeAdaptiveMax(values: (number | null)[], floorMax: number): number {
  let max = 0;
  for (const v of values) {
    if (v !== null && Number.isFinite(v) && v > max) max = v;
  }
  if (max <= floorMax) return floorMax;
  const niceSteps = [1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024, 2048, 4096];
  return niceSteps.find((s) => s >= max * 1.15) ?? Math.ceil(max * 1.15);
}
