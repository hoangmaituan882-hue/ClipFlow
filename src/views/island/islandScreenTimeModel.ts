// 灵动岛「屏幕使用时间」纯前端视图模型：分类色板、周期导航、Y 轴刻度、悬停预览、单日/单周/分类下钻计算。

import type {
  IslandAppUsage,
  IslandBucket,
  IslandCategoryTotals,
  IslandScreenTimeCategory,
  IslandScreenTimeDashboard,
  IslandScreenTimeMode,
  IslandWeekBand,
} from '@/lib/types';

export const ST_CATEGORIES: readonly IslandScreenTimeCategory[] = [
  'productivity',
  'social',
  'browsing',
  'entertainment',
  'other',
] as const;

/** 与参考视频 1:1 对齐的 5 大语义分类色板（堆叠自底向上：效率 → 社交 → 浏览 → 娱乐 → 其他） */
export const ST_CATEGORY_COLORS: Record<IslandScreenTimeCategory, string> = {
  productivity: '#14d4c8',
  social: '#2589ff',
  browsing: '#d946ef',
  entertainment: '#f97316',
  other: '#98989f',
};

export function categoryMs(cats: IslandCategoryTotals, cat: IslandScreenTimeCategory): number {
  switch (cat) {
    case 'productivity':
      return cats.productivityMs;
    case 'social':
      return cats.socialMs;
    case 'browsing':
      return cats.browsingMs;
    case 'entertainment':
      return cats.entertainmentMs;
    case 'other':
      return cats.otherMs;
  }
}

export function normalizeCategory(raw: string): IslandScreenTimeCategory {
  if (raw === 'productivity' || raw === 'social' || raw === 'browsing' || raw === 'entertainment') {
    return raw;
  }
  return 'other';
}

export function emptyTotals(): IslandCategoryTotals {
  return {
    productivityMs: 0,
    socialMs: 0,
    browsingMs: 0,
    entertainmentMs: 0,
    otherMs: 0,
    totalMs: 0,
  };
}

export function addTotals(target: IslandCategoryTotals, src: IslandCategoryTotals): void {
  target.productivityMs += src.productivityMs;
  target.socialMs += src.socialMs;
  target.browsingMs += src.browsingMs;
  target.entertainmentMs += src.entertainmentMs;
  target.otherMs += src.otherMs;
  target.totalMs += src.totalMs;
}

/** 紧凑时长：0m / 46m / 3h 14m / 21h（与参考视频一致） */
export function formatStDuration(ms: number): string {
  const mins = Math.max(0, Math.floor(ms / 60_000));
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

export function formatStClock(tsMs: number, lang: string): string {
  const d = new Date(tsMs);
  if (/^(zh|ja)/i.test(lang)) {
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
  return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
}

export function formatHourRange(hour: number, lang: string): string {
  const next = (hour + 1) % 24;
  if (/^(zh|ja)/i.test(lang)) {
    return `${String(hour).padStart(2, '0')}:00 – ${String(next).padStart(2, '0')}:00`;
  }
  const fmt = (h: number) => {
    if (h === 0) return '12 AM';
    if (h < 12) return `${h} AM`;
    if (h === 12) return '12 PM';
    return `${h - 12} PM`;
  };
  return `${fmt(hour)} – ${fmt(next)}`;
}

export function parseLocalDayKey(dayKey: string): Date {
  const [y, m, d] = dayKey.split('-').map(Number);
  return new Date(y || 2026, (m || 1) - 1, d || 1);
}

export function toLocalDayKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function todayLocalDayKey(now = Date.now()): string {
  return toLocalDayKey(new Date(now));
}

export function shiftAnchorDayKey(
  anchorDayKey: string,
  mode: IslandScreenTimeMode,
  delta: -1 | 1,
  todayKey: string,
): string {
  const d = parseLocalDayKey(anchorDayKey);
  if (mode === 'day') {
    d.setDate(d.getDate() + delta);
  } else if (mode === 'week') {
    d.setDate(d.getDate() + delta * 7);
  } else {
    d.setDate(1);
    d.setMonth(d.getMonth() + delta);
  }
  const next = toLocalDayKey(d);
  if (delta > 0 && next > todayKey) return todayKey;
  return next;
}

export function formatPeriodPill(
  dash: IslandScreenTimeDashboard,
  lang: string,
  labels: { today: string; yesterday: string; thisWeek: string; lastWeek: string },
): string {
  const isZh = lang.toLowerCase().startsWith('zh');
  const isJa = lang.toLowerCase().startsWith('ja');
  if (dash.mode === 'day') {
    if (dash.anchorDayKey === dash.todayDayKey) return labels.today;
    const yest = shiftAnchorDayKey(dash.todayDayKey, 'day', -1, dash.todayDayKey);
    if (dash.anchorDayKey === yest) return labels.yesterday;
    const d = parseLocalDayKey(dash.anchorDayKey);
    if (isZh || isJa) return `${d.getMonth() + 1}月${d.getDate()}日`;
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  }
  if (dash.mode === 'week') {
    if (dash.todayDayKey >= dash.startDayKey && dash.todayDayKey <= dash.endDayKey) {
      return labels.thisWeek;
    }
    const prevEnd = shiftAnchorDayKey(dash.todayDayKey, 'week', -1, dash.todayDayKey);
    if (prevEnd >= dash.startDayKey && prevEnd <= dash.endDayKey) {
      return labels.lastWeek;
    }
    const s = parseLocalDayKey(dash.startDayKey);
    const e = parseLocalDayKey(dash.endDayKey);
    if (isZh || isJa) {
      return s.getMonth() === e.getMonth()
        ? `${s.getMonth() + 1}月${s.getDate()}–${e.getDate()}日`
        : `${s.getMonth() + 1}/${s.getDate()}–${e.getMonth() + 1}/${e.getDate()}`;
    }
    return s.getMonth() === e.getMonth()
      ? `${s.getDate()}–${e.getDate()} ${s.toLocaleDateString('en-US', { month: 'short' })}`
      : `${s.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} – ${e.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`;
  }
  const d = parseLocalDayKey(dash.startDayKey);
  if (isZh || isJa) {
    const todayYear = parseLocalDayKey(dash.todayDayKey).getFullYear();
    return d.getFullYear() === todayYear ? `${d.getMonth() + 1}月` : `${d.getFullYear()}年${d.getMonth() + 1}月`;
  }
  const todayYear = parseLocalDayKey(dash.todayDayKey).getFullYear();
  return d.getFullYear() === todayYear
    ? d.toLocaleDateString('en-US', { month: 'long' })
    : d.toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
}

export function formatDayEyebrow(
  dayKey: string,
  todayKey: string,
  lang: string,
  labels: { today: string; yesterday: string },
): string {
  if (dayKey === todayKey) return labels.today;
  const yest = shiftAnchorDayKey(todayKey, 'day', -1, todayKey);
  if (dayKey === yest) return labels.yesterday;
  const d = parseLocalDayKey(dayKey);
  if (/^(zh|ja)/i.test(lang)) {
    const wd = d.toLocaleDateString(lang, { weekday: 'short' });
    return `${d.getMonth() + 1}月${d.getDate()}日 · ${wd}`;
  }
  const wd = d.toLocaleDateString('en-US', { weekday: 'short' });
  const mon = d.toLocaleDateString('en-US', { month: 'short' });
  return `${wd}, ${d.getDate()} ${mon}`.toUpperCase();
}

export function formatShortFocusDay(dayKey: string | null, mode: IslandScreenTimeMode, lang: string): string | null {
  if (!dayKey || mode === 'day') return null;
  const d = parseLocalDayKey(dayKey);
  if (mode === 'week') {
    return d.toLocaleDateString(lang, { weekday: 'short' });
  }
  if (/^(zh|ja)/i.test(lang)) {
    return `${d.getMonth() + 1}月${d.getDate()}日`;
  }
  return `${d.getDate()} ${d.toLocaleDateString('en-US', { month: 'short' })}`;
}

export function formatWeekdayLetter(weekdaySun0: number, lang: string): string {
  if (lang.toLowerCase().startsWith('zh')) {
    return ['日', '一', '二', '三', '四', '五', '六'][weekdaySun0] ?? '';
  }
  if (lang.toLowerCase().startsWith('ja')) {
    return ['日', '月', '火', '水', '木', '金', '土'][weekdaySun0] ?? '';
  }
  return ['S', 'M', 'T', 'W', 'T', 'F', 'S'][weekdaySun0] ?? '';
}

export function computeYAxis(
  mode: IslandScreenTimeMode,
  buckets: IslandBucket[],
): { maxMs: number; topLabel: string; midLabel: string } {
  if (mode === 'day') {
    return { maxMs: 3_600_000, topLabel: '60m', midLabel: '30m' };
  }
  let peak = 0;
  for (const b of buckets) {
    if (b.cats.totalMs > peak) peak = b.cats.totalMs;
  }
  const peakHours = peak / 3_600_000;
  // 向上对齐到整偶数小时（最小 2h，最大 24h），保证半刻度始终为整数小时（如 8h / 4h、14h / 7h）
  const ceilEven = Math.min(24, Math.max(2, Math.ceil(Math.max(peakHours, 0.5) / 2) * 2));
  return {
    maxMs: ceilEven * 3_600_000,
    topLabel: `${ceilEven}h`,
    midLabel: `${ceilEven / 2}h`,
  };
}

export interface IslandChartSelection {
  /** Day 视图锁定单小时（"0".."23"），或 Week 视图锁定单日（"YYYY-MM-DD"） */
  lockedBucketKey: string | null;
  /** Month 视图锁定周区间（如 "6–12"） */
  lockedWeekBandId: string | null;
  /** 悬停中的柱条 key（仅预览顶部指标，不锁定右侧与底卡） */
  hoveredBucketKey: string | null;
  /** 悬停中的分类图例 */
  hoveredCategory: IslandScreenTimeCategory | null;
  /** 点击锁定的分类图例 */
  lockedCategory: IslandScreenTimeCategory | null;
}

export interface DerivedAppRow {
  key: string;
  appId: number;
  exeKey: string;
  displayName: string;
  iconRelPath: string | null;
  dominantColor: string | null;
  category: IslandScreenTimeCategory;
  durationMs: number;
}

export interface DerivedTypeRow {
  category: IslandScreenTimeCategory;
  durationMs: number;
}

export interface DerivedHeroPreview {
  /** 顶部大数字 */
  heroMs: number;
  /** 顶部主数字右侧内联总计（仅 Week / Month 日均视图） */
  heroTotalMs: number | null;
  /** 顶部眉标文案类型与辅助信息 */
  heroContext:
    | { kind: 'day'; dayKey: string; isLiveDot: boolean }
    | { kind: 'hour'; hour: number }
    | { kind: 'periodAvg' }
    | { kind: 'weekBandAvg'; band: IslandWeekBand };
}

export interface DerivedScopeMetrics {
  /** 当前统计范围是否为单日（用于决定底卡显示"总数 + 首次时间"还是"日均 + 总计"） */
  isSingleDayScope: boolean;
  /** 是否有已锁定的子范围（显示右上角 × Clear） */
  hasLockedSlice: boolean;
  /** 当前生效的分类筛选（悬停优先于锁定） */
  activeCategory: IslandScreenTimeCategory | null;
  /** 未悬停单柱时的默认顶部 Hero 指标 */
  baseHero: DerivedHeroPreview;
  /** 虚线平均线高度对应的毫秒值（仅 Week / Month） */
  avgLineMs: number | null;
  /** 顶部右侧环比胶囊（仅未锁定且非悬停预览时展示） */
  deltaPct: number | null;
  /** 底部三卡统计 */
  unlocksMain: number;
  unlocksSubTotal: number | null;
  firstActiveMs: number | null;
  switchesMain: number;
  switchesPerHour: number;
  longestFocusMs: number;
  longestFocusApp: string | null;
  longestFocusDayKey: string | null;
  /** 右侧 Most Used 列表 */
  appRows: DerivedAppRow[];
  typeRows: DerivedTypeRow[];
  /** Month 视图当前激活的周区间边界 */
  activeWeekBand: IslandWeekBand | null;
}

export interface DerivedDashboardMetrics extends Omit<DerivedScopeMetrics, 'baseHero'>, DerivedHeroPreview {}

export function buildBucketMap(buckets: readonly IslandBucket[]): Map<string, IslandBucket> {
  const map = new Map<string, IslandBucket>();
  for (const b of buckets) {
    map.set(b.key, b);
  }
  return map;
}

export function groupBucketsByWeekBand(
  dash: IslandScreenTimeDashboard,
): Array<{ band: IslandWeekBand; buckets: IslandBucket[] }> {
  if (dash.mode !== 'month' || dash.weekBands.length === 0) return [];
  return dash.weekBands.map((band) => ({
    band,
    buckets: dash.buckets.filter((b) => b.index >= band.startDay && b.index <= band.endDay),
  }));
}

function mergeAppsFromBuckets(buckets: IslandBucket[]): IslandAppUsage[] {
  const map = new Map<string, IslandAppUsage>();
  for (const b of buckets) {
    for (const a of b.apps) {
      const key = a.appId ? `id:${a.appId}` : a.exeKey ? `exe:${a.exeKey.toLowerCase()}` : `name:${a.displayName}`;
      const existing = map.get(key);
      if (!existing) {
        map.set(key, {
          ...a,
          byCategory: { ...a.byCategory },
        });
      } else {
        addTotals(existing.byCategory, a.byCategory);
        existing.durationMs = existing.byCategory.totalMs;
        if (!existing.iconRelPath && a.iconRelPath) existing.iconRelPath = a.iconRelPath;
        // 重算主分类
        let bestCat: IslandScreenTimeCategory = 'other';
        let bestMs = -1;
        for (const c of ST_CATEGORIES) {
          const v = categoryMs(existing.byCategory, c);
          if (v > bestMs) {
            bestMs = v;
            bestCat = c;
          }
        }
        existing.category = bestCat;
      }
    }
  }
  return [...map.values()].sort((a, b) => b.durationMs - a.durationMs);
}

/**
 * 仅在锁定切片或分类筛选变化时计算底部三卡、右侧排行与平均线；
 * 柱条悬停预览不会触发此函数重算，确保滑过 24/31 根柱条时零列表重排开销。
 */
export function deriveScopeMetrics(
  dash: IslandScreenTimeDashboard,
  input: {
    lockedBucketKey: string | null;
    lockedWeekBandId: string | null;
    activeCategory: IslandScreenTimeCategory | null;
    hasLockedCategory?: boolean;
  },
  bucketMap?: ReadonlyMap<string, IslandBucket>,
): DerivedScopeMetrics {
  const { activeCategory } = input;
  const lockedBand =
    dash.mode === 'month' && input.lockedWeekBandId
      ? dash.weekBands.find((w) => w.id === input.lockedWeekBandId) ?? null
      : null;
  const lockedBucket =
    input.lockedBucketKey && !lockedBand
      ? (bucketMap ? bucketMap.get(input.lockedBucketKey) : dash.buckets.find((b) => b.key === input.lockedBucketKey)) ??
        null
      : null;

  // 1. 确定「右侧排行 + 底部三卡」的统计切片（仅受锁定项与分类影响，悬停柱条不抖动底卡与排行）
  let scopeTotals: IslandCategoryTotals = dash.totals;
  let scopeApps: IslandAppUsage[] = dash.apps;
  let scopeActiveDays = dash.activeDays;
  let scopeUnlocks = dash.unlocks;
  let scopeFirstActiveMs = dash.firstActiveMs;
  let scopeSwitches = dash.switches;
  let scopeLongestMs = dash.longestFocusMs;
  let scopeLongestApp = dash.longestFocusApp;
  let scopeLongestDayKey = dash.longestFocusDayKey;
  let isSingleDayScope = dash.mode === 'day';

  if (lockedBand) {
    const slice = dash.buckets.filter(
      (b) => b.index >= lockedBand.startDay && b.index <= lockedBand.endDay,
    );
    const tot = emptyTotals();
    let activeD = 0;
    let unlocks = 0;
    let switches = 0;
    let bestMs = 0;
    let bestApp: string | null = null;
    let bestDay: string | null = null;
    for (const b of slice) {
      addTotals(tot, b.cats);
      if (b.cats.totalMs > 0) activeD += 1;
      unlocks += b.unlocks;
      switches += b.switches;
      if (b.longestFocusMs > bestMs) {
        bestMs = b.longestFocusMs;
        bestApp = b.longestFocusApp;
        bestDay = b.key;
      }
    }
    scopeTotals = tot;
    scopeApps = mergeAppsFromBuckets(slice);
    scopeActiveDays = activeD;
    scopeUnlocks = unlocks;
    scopeFirstActiveMs = null;
    scopeSwitches = switches;
    scopeLongestMs = bestMs;
    scopeLongestApp = bestApp;
    scopeLongestDayKey = bestDay;
    isSingleDayScope = false;
  } else if (lockedBucket) {
    scopeTotals = lockedBucket.cats;
    scopeApps = lockedBucket.apps;
    scopeActiveDays = lockedBucket.cats.totalMs > 0 ? 1 : 0;
    if (dash.mode === 'week') {
      scopeUnlocks = lockedBucket.unlocks;
      scopeFirstActiveMs = lockedBucket.firstActiveMs;
      scopeSwitches = lockedBucket.switches;
      scopeLongestMs = lockedBucket.longestFocusMs;
      scopeLongestApp = lockedBucket.longestFocusApp;
      scopeLongestDayKey = lockedBucket.key;
      isSingleDayScope = true;
    } else if (dash.mode === 'day') {
      scopeSwitches = lockedBucket.switches;
      isSingleDayScope = true;
    }
  }

  // 2. 默认（非悬停）Hero 指标
  let baseHero: DerivedHeroPreview;
  if (lockedBand) {
    const sliceTotal = activeCategory ? categoryMs(scopeTotals, activeCategory) : scopeTotals.totalMs;
    baseHero = {
      heroContext: { kind: 'weekBandAvg', band: lockedBand },
      heroMs: scopeActiveDays > 0 ? Math.round(sliceTotal / scopeActiveDays) : 0,
      heroTotalMs: sliceTotal,
    };
  } else if (lockedBucket) {
    baseHero = {
      heroContext:
        dash.mode === 'day'
          ? { kind: 'hour', hour: lockedBucket.index }
          : { kind: 'day', dayKey: lockedBucket.key, isLiveDot: false },
      heroMs: activeCategory ? categoryMs(lockedBucket.cats, activeCategory) : lockedBucket.cats.totalMs,
      heroTotalMs: null,
    };
  } else if (dash.mode === 'day') {
    baseHero = {
      heroContext: {
        kind: 'day',
        dayKey: dash.anchorDayKey,
        isLiveDot: dash.anchorDayKey === dash.todayDayKey,
      },
      heroMs: activeCategory ? categoryMs(dash.totals, activeCategory) : dash.totals.totalMs,
      heroTotalMs: null,
    };
  } else {
    const periodTotal = activeCategory ? categoryMs(dash.totals, activeCategory) : dash.totals.totalMs;
    baseHero = {
      heroContext: { kind: 'periodAvg' },
      heroMs: dash.activeDays > 0 ? Math.round(periodTotal / dash.activeDays) : 0,
      heroTotalMs: periodTotal,
    };
  }

  // 3. 虚线平均线（Week / Month 视图：仅 Month 锁定整周时跟随该周均值；Week 锁定单日时保持整周均值对照）
  let avgLineMs: number | null = null;
  if (dash.mode !== 'day') {
    const avgTotals = lockedBand ? scopeTotals : dash.totals;
    const baseTotal = activeCategory ? categoryMs(avgTotals, activeCategory) : avgTotals.totalMs;
    const denom = lockedBand ? scopeActiveDays : dash.activeDays;
    const avg = denom > 0 ? Math.round(baseTotal / denom) : 0;
    if (avg > 0) avgLineMs = avg;
  }

  // 4. 底部三卡派生值
  const activeHours = scopeTotals.totalMs / 3_600_000;
  const switchesPerHour = activeHours >= 0.05 ? Math.round(scopeSwitches / activeHours) : 0;
  const unlocksMain = isSingleDayScope
    ? scopeUnlocks
    : scopeActiveDays > 0
      ? Math.round(scopeUnlocks / scopeActiveDays)
      : 0;
  const unlocksSubTotal = isSingleDayScope ? null : scopeUnlocks;
  const switchesMain = isSingleDayScope
    ? scopeSwitches
    : scopeActiveDays > 0
      ? Math.round(scopeSwitches / scopeActiveDays)
      : 0;

  // 5. 右侧 Most Used（Apps & Types）
  const appRows: DerivedAppRow[] = scopeApps
    .map((a) => {
      const dur = activeCategory ? categoryMs(a.byCategory, activeCategory) : a.durationMs;
      return {
        key: a.appId ? `id:${a.appId}` : a.exeKey || a.displayName,
        appId: a.appId,
        exeKey: a.exeKey,
        displayName: a.displayName,
        iconRelPath: a.iconRelPath,
        dominantColor: a.dominantColor,
        category: activeCategory ?? normalizeCategory(a.category),
        durationMs: dur,
      };
    })
    .filter((a) => a.durationMs > 0 || (!activeCategory && a.durationMs >= 0))
    .sort((a, b) => b.durationMs - a.durationMs);

  const typeRows: DerivedTypeRow[] = ST_CATEGORIES.map((category) => ({
    category,
    durationMs: categoryMs(scopeTotals, category),
  }))
    .filter((row) => (activeCategory ? row.category === activeCategory : row.durationMs > 0))
    .sort((a, b) => b.durationMs - a.durationMs);

  const hasLockedSlice = Boolean(lockedBand || lockedBucket || input.hasLockedCategory);

  return {
    isSingleDayScope,
    hasLockedSlice,
    activeCategory,
    baseHero,
    avgLineMs,
    deltaPct: !hasLockedSlice && !activeCategory ? dash.deltaPct : null,
    unlocksMain,
    unlocksSubTotal,
    firstActiveMs: isSingleDayScope ? scopeFirstActiveMs : null,
    switchesMain,
    switchesPerHour,
    longestFocusMs: scopeLongestMs,
    longestFocusApp: scopeLongestApp,
    longestFocusDayKey: scopeLongestDayKey,
    appRows,
    typeRows,
    activeWeekBand: lockedBand,
  };
}

/** O(1) 柱条悬停预览派生：仅覆盖顶部 Hero 数值与眉标，不触碰底卡与右侧排行 */
export function deriveHeroPreview(
  dash: IslandScreenTimeDashboard,
  scope: DerivedScopeMetrics,
  hoveredBucketKey: string | null,
  bucketMap?: ReadonlyMap<string, IslandBucket>,
): DerivedHeroPreview {
  if (!hoveredBucketKey) return scope.baseHero;
  const hoveredBucket =
    (bucketMap ? bucketMap.get(hoveredBucketKey) : dash.buckets.find((b) => b.key === hoveredBucketKey)) ?? null;
  if (!hoveredBucket) return scope.baseHero;
  return {
    heroContext:
      dash.mode === 'day'
        ? { kind: 'hour', hour: hoveredBucket.index }
        : { kind: 'day', dayKey: hoveredBucket.key, isLiveDot: false },
    heroMs: scope.activeCategory
      ? categoryMs(hoveredBucket.cats, scope.activeCategory)
      : hoveredBucket.cats.totalMs,
    heroTotalMs: null,
  };
}

/** 从原始后端快照 + 当前交互状态零延迟派生全部图表/指标/排行视图 */
export function deriveDashboardMetrics(
  dash: IslandScreenTimeDashboard,
  sel: IslandChartSelection,
): DerivedDashboardMetrics {
  const scope = deriveScopeMetrics(dash, {
    lockedBucketKey: sel.lockedBucketKey,
    lockedWeekBandId: sel.lockedWeekBandId,
    activeCategory: sel.hoveredCategory ?? sel.lockedCategory,
    hasLockedCategory: Boolean(sel.lockedCategory),
  });
  const hero = deriveHeroPreview(dash, scope, sel.hoveredBucketKey);
  const { baseHero: _base, ...rest } = scope;
  return { ...rest, ...hero };
}
