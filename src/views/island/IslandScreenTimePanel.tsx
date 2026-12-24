// 灵动岛「屏幕使用时间」面板：1:1 复刻 macOS Dynamic Island Screen Time 仪表盘
// 支持日 / 周 / 月三视图、周期切换、5 大分类堆叠柱图与图例联动高亮、虚线平均线、单日/单周零延迟下钻、
// 逐位数字滚动动效、解锁/切屏/最长专注三卡与右侧 Most Used（Apps / Types）丝滑排行。

import './island-screentime.css';

import { useQuery } from '@tanstack/react-query';
import type { TFunction } from 'i18next';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import {
  ArrowDownRight,
  ArrowLeftRight,
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Coffee,
  Compass,
  Crosshair,
  ExternalLink,
  Eye,
  Hammer,
  Hourglass,
  LayoutGrid,
  LockOpen,
  MessagesSquare,
  Play,
  PlaySquare,
  RotateCcw,
  Shield,
  X,
} from 'lucide-react';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useEvent } from '@/lib/events';
import { screenRecord } from '@/lib/ipc/screenRecord';
import { assetUrl } from '@/lib/platform';
import { useSettingsStore } from '@/lib/settings';
import type {
  IslandBucket,
  IslandScreenTimeCategory,
  IslandScreenTimeDashboard,
  IslandScreenTimeMode,
  IslandScreenTimePayload,
} from '@/lib/types';

import {
  buildBucketMap,
  categoryMs,
  computeYAxis,
  deriveHeroPreview,
  deriveScopeMetrics,
  formatDayEyebrow,
  formatHourRange,
  formatPeriodPill,
  formatShortFocusDay,
  formatStClock,
  formatStDuration,
  formatWeekdayLetter,
  groupBucketsByWeekBand,
  shiftAnchorDayKey,
  ST_CATEGORIES,
  ST_CATEGORY_COLORS,
  todayLocalDayKey,
  type DerivedScopeMetrics,
  type IslandChartSelection,
} from './islandScreenTimeModel';

const EMPTY_SELECTION: IslandChartSelection = {
  lockedBucketKey: null,
  lockedWeekBandId: null,
  hoveredBucketKey: null,
  hoveredCategory: null,
  lockedCategory: null,
};

const RELEVANT_CHANGE_SCOPES = new Set(['sessions', 'rules', 'apps', 'settings']);
const REFETCH_COALESCE_MS = 350;

/** 逐位数字微滚组件（纯合成层 transform + opacity；高频滑柱预览时 instant=true 零延迟原地刷新，杜绝数字上溯重影） */
const RollingValue = memo(function RollingValue({
  text,
  className,
  reduce,
  instant = false,
}: {
  text: string;
  className?: string;
  reduce: boolean;
  instant?: boolean;
}) {
  if (reduce || instant) {
    return <span className={`isl-st__roll ${className ?? ''}`}>{text}</span>;
  }
  const chars = [...text];
  return (
    <span className={`isl-st__roll ${className ?? ''}`} aria-label={text}>
      {chars.map((ch, idx) => {
        const slot = chars.length - 1 - idx;
        if (ch === ' ') {
          return (
            <span key={`sp-${slot}`} className="isl-st__roll-space" aria-hidden="true">
              {'\u00A0'}
            </span>
          );
        }
        return (
          <span key={`slot-${slot}`} className="isl-st__roll-cell" aria-hidden="true">
            <AnimatePresence mode="popLayout" initial={false}>
              <motion.span
                key={ch}
                className="isl-st__roll-ch"
                initial={{ opacity: 0, y: 5 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -5 }}
                transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
              >
                {ch}
              </motion.span>
            </AnimatePresence>
          </span>
        );
      })}
    </span>
  );
});

function CategoryIcon({ cat }: { cat: IslandScreenTimeCategory }) {
  switch (cat) {
    case 'productivity':
      return <Hammer size={11} strokeWidth={2.2} />;
    case 'social':
      return <MessagesSquare size={11} strokeWidth={2.2} />;
    case 'browsing':
      return <Compass size={11} strokeWidth={2.2} />;
    case 'entertainment':
      return <PlaySquare size={11} strokeWidth={2.2} />;
    case 'other':
      return <LayoutGrid size={11} strokeWidth={2.2} />;
  }
}

const AppRowIcon = memo(function AppRowIcon({
  iconRelPath,
  displayName,
  category,
}: {
  iconRelPath: string | null;
  displayName: string;
  category: IslandScreenTimeCategory;
}) {
  const src = assetUrl(iconRelPath);
  const [broken, setBroken] = useState<string | null>(null);
  const color = ST_CATEGORY_COLORS[category];
  if (src && broken !== src) {
    return (
      <img
        src={src}
        alt=""
        className="isl-st__app-ico"
        draggable={false}
        onError={() => setBroken(src)}
      />
    );
  }
  const ch = displayName.trim().match(/[A-Za-z0-9\u4e00-\u9fff]/)?.[0]?.toUpperCase() ?? '•';
  return (
    <span className="isl-st__app-fallback" style={{ background: `${color}28`, color }}>
      {ch}
    </span>
  );
});

const BarColumn = memo(function BarColumn({
  bucket,
  mode,
  lang,
  maxMs,
  activeCategory,
  isDimmed,
  isLocked,
  bandId,
  onEnter,
  onLeave,
  onClick,
}: {
  bucket: IslandBucket;
  mode: IslandScreenTimeMode;
  lang: string;
  maxMs: number;
  activeCategory: IslandScreenTimeCategory | null;
  isDimmed: boolean;
  isLocked: boolean;
  bandId?: string;
  onEnter: (key: string) => void;
  onLeave: (key: string) => void;
  onClick: (key: string, bandId?: string) => void;
}) {
  const totalMs = bucket.cats.totalMs;
  const pct = maxMs > 0 && totalMs > 0 ? Math.min(100, (totalMs / maxMs) * 100) : 0;
  const segments = useMemo(
    () =>
      totalMs > 0
        ? ST_CATEGORIES.map((cat) => ({ cat, ms: categoryMs(bucket.cats, cat) })).filter((s) => s.ms > 0)
        : [],
    [bucket.cats, totalMs],
  );
  const ariaLabel = useMemo(
    () =>
      mode === 'day'
        ? `${formatHourRange(bucket.index, lang)} ${formatStDuration(totalMs)}`
        : `${bucket.key} ${formatStDuration(totalMs)}`,
    [bucket.index, bucket.key, lang, mode, totalMs],
  );

  return (
    <button
      type="button"
      className={`isl-st__bar-col${isDimmed ? ' is-dim' : ''}${isLocked ? ' is-locked' : ''}`}
      aria-label={ariaLabel}
      aria-pressed={isLocked}
      onMouseEnter={() => onEnter(bucket.key)}
      onMouseLeave={() => onLeave(bucket.key)}
      onFocus={() => onEnter(bucket.key)}
      onBlur={() => onLeave(bucket.key)}
      onClick={() => onClick(bucket.key, bandId)}
    >
      <div
        className={`isl-st__bar-wrap${totalMs > 0 ? ' has-data' : ''}`}
        style={{ height: `${pct}%` }}
      >
        {bucket.isCurrent && totalMs > 0 && <span className="isl-st__now-dot" aria-hidden="true" />}
        {totalMs > 0 && (
          <div className="isl-st__bar-stack">
            {segments.map((seg) => {
              const segPct = (seg.ms / totalMs) * 100;
              const segDim = activeCategory !== null && activeCategory !== seg.cat;
              return (
                <span
                  key={seg.cat}
                  className={`isl-st__seg-bar${segDim ? ' is-dim' : ''}`}
                  style={{
                    flexGrow: segPct,
                    background: ST_CATEGORY_COLORS[seg.cat],
                  }}
                />
              );
            })}
          </div>
        )}
      </div>
    </button>
  );
});

/** 底部三张核心指标卡（与柱条悬停解耦：滑过 24/31 根柱条时零重渲染） */
const StatsRow = memo(function StatsRow({
  scope,
  dashMode,
  lang,
  reduce,
  t,
}: {
  scope: DerivedScopeMetrics | null;
  dashMode: IslandScreenTimeMode;
  lang: string;
  reduce: boolean;
  t: TFunction;
}) {
  const focusDaySuffix = scope
    ? formatShortFocusDay(scope.longestFocusDayKey, scope.isSingleDayScope ? 'day' : dashMode, lang)
    : null;

  const focusSubText = scope?.longestFocusApp
    ? focusDaySuffix
      ? `${scope.longestFocusApp} · ${focusDaySuffix}`
      : scope.longestFocusApp
    : '—';

  const unlocksSubText = scope?.isSingleDayScope
    ? scope.firstActiveMs
      ? t('island.stFirstAt', { time: formatStClock(scope.firstActiveMs, lang) })
      : '—'
    : t('island.stTotalCount', { count: scope?.unlocksSubTotal ?? 0 });

  const unlocksDisplay = scope?.isSingleDayScope
    ? String(scope.unlocksMain)
    : t('island.stPerDay', { value: scope?.unlocksMain ?? 0 });
  const switchesDisplay = scope?.isSingleDayScope
    ? String(scope.switchesMain)
    : t('island.stPerDay', { value: scope?.switchesMain ?? 0 });
  const longestDisplay = scope && scope.longestFocusMs > 0 ? formatStDuration(scope.longestFocusMs) : '0m';

  return (
    <div className="isl-st__stats">
      <div className="isl-st__stat">
        <span className="isl-st__stat-k">
          <LockOpen size={10.5} strokeWidth={2.1} />
          <span>{t('island.stUnlocks')}</span>
        </span>
        <strong className="isl-st__stat-v">
          <RollingValue text={unlocksDisplay} reduce={reduce} />
        </strong>
        <span className="isl-st__stat-sub">{unlocksSubText}</span>
      </div>

      <div className="isl-st__stat">
        <span className="isl-st__stat-k">
          <ArrowLeftRight size={10.5} strokeWidth={2.1} />
          <span>{t('island.stSwitches')}</span>
        </span>
        <strong className="isl-st__stat-v">
          <RollingValue text={switchesDisplay} reduce={reduce} />
        </strong>
        <span className="isl-st__stat-sub">
          {t('island.stPerHour', { value: scope?.switchesPerHour ?? 0 })}
        </span>
      </div>

      <div className="isl-st__stat">
        <span className="isl-st__stat-k">
          <Crosshair size={10.5} strokeWidth={2.1} />
          <span>{t('island.stLongestFocus')}</span>
        </span>
        <strong className="isl-st__stat-v">
          <RollingValue text={longestDisplay} reduce={reduce} />
        </strong>
        <span className="isl-st__stat-sub" title={focusSubText}>
          {focusSubText}
        </span>
      </div>
    </div>
  );
});

/** 右侧 MOST USED 卡（与柱条悬停解耦：滑过柱条零重渲染、零 FLIP 布局测算；进度条纯合成层 scaleX） */
const MostUsedCard = memo(function MostUsedCard({
  scope,
  mostTab,
  onTabChange,
  reduce,
  onCatEnter,
  onCatLeave,
  onCatToggle,
  t,
}: {
  scope: DerivedScopeMetrics | null;
  mostTab: 'apps' | 'types';
  onTabChange: (tab: 'apps' | 'types') => void;
  reduce: boolean;
  onCatEnter: (cat: IslandScreenTimeCategory) => void;
  onCatLeave: (cat: IslandScreenTimeCategory) => void;
  onCatToggle: (cat: IslandScreenTimeCategory) => void;
  t: TFunction;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const [listFadeBottom, setListFadeBottom] = useState(false);

  const updateListFade = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    const more = el.scrollHeight - el.clientHeight - el.scrollTop > 6;
    setListFadeBottom((prev) => (prev === more ? prev : more));
  }, []);

  const rowCount = mostTab === 'apps' ? (scope?.appRows.length ?? 0) : (scope?.typeRows.length ?? 0);
  useLayoutEffect(() => {
    updateListFade();
  }, [rowCount, mostTab, updateListFade]);

  const maxRowMs = useMemo(() => {
    if (!scope) return 1;
    const list = mostTab === 'apps' ? scope.appRows : scope.typeRows;
    return Math.max(1, list[0]?.durationMs ?? 1);
  }, [scope, mostTab]);

  return (
    <aside className="isl-st__card isl-st__most">
      <div className="isl-st__most-head">
        <span className="isl-st__most-kicker">{t('island.stMostUsed')}</span>
        <div className="isl-st__seg isl-st__seg--sm" role="tablist" aria-label={t('island.stMostUsed')}>
          {(['apps', 'types'] as const).map((tab) => {
            const active = mostTab === tab;
            return (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={active}
                className={`isl-st__seg-btn${active ? ' is-active' : ''}`}
                onClick={() => onTabChange(tab)}
              >
                {active && (
                  <motion.span
                    layoutId="isl-st-most-pill"
                    className="isl-st__seg-bg"
                    transition={reduce ? { duration: 0 } : { type: 'spring', stiffness: 540, damping: 38 }}
                  />
                )}
                <span className="isl-st__seg-txt">{t(`island.stMost.${tab}`)}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div
        ref={listRef}
        className={`isl-st__list${listFadeBottom ? ' has-fade-bottom' : ''}`}
        onScroll={updateListFade}
      >
        {mostTab === 'apps' ? (
          scope && scope.appRows.length > 0 ? (
            <AnimatePresence initial={false} mode="popLayout">
              {scope.appRows.map((row) => {
                const ratio = Math.min(1, Math.max(0.025, row.durationMs / maxRowMs));
                const color = ST_CATEGORY_COLORS[row.category];
                return (
                  <motion.div
                    key={row.key}
                    layout={reduce ? false : 'position'}
                    initial={reduce ? { opacity: 0 } : { opacity: 0, y: 4 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={reduce ? { opacity: 0 } : { opacity: 0, scale: 0.98 }}
                    transition={{
                      layout: { type: 'spring', stiffness: 460, damping: 38 },
                      opacity: { duration: 0.14 },
                    }}
                    className="isl-st__row"
                    title={`${row.displayName} · ${formatStDuration(row.durationMs)}`}
                  >
                    <AppRowIcon
                      iconRelPath={row.iconRelPath}
                      displayName={row.displayName}
                      category={row.category}
                    />
                    <div className="isl-st__row-body">
                      <div className="isl-st__row-top">
                        <span className="isl-st__row-name">{row.displayName}</span>
                        <span className="isl-st__row-time">{formatStDuration(row.durationMs)}</span>
                      </div>
                      <div className="isl-st__track">
                        <div
                          className="isl-st__fill"
                          style={{ transform: `scaleX(${ratio})`, background: color }}
                        />
                      </div>
                    </div>
                  </motion.div>
                );
              })}
            </AnimatePresence>
          ) : (
            <div className="isl-st__empty">
              <Hourglass size={18} strokeWidth={1.6} />
              <span>{t('island.stNoActivity')}</span>
            </div>
          )
        ) : scope && scope.typeRows.length > 0 ? (
          <AnimatePresence initial={false} mode="popLayout">
            {scope.typeRows.map((row) => {
              const ratio = Math.min(1, Math.max(0.025, row.durationMs / maxRowMs));
              const color = ST_CATEGORY_COLORS[row.category];
              return (
                <motion.button
                  key={row.category}
                  type="button"
                  layout={reduce ? false : 'position'}
                  initial={reduce ? { opacity: 0 } : { opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={reduce ? { opacity: 0 } : { opacity: 0, scale: 0.98 }}
                  transition={{
                    layout: { type: 'spring', stiffness: 460, damping: 38 },
                    opacity: { duration: 0.14 },
                  }}
                  className="isl-st__row isl-st__row--interactive"
                  onMouseEnter={() => onCatEnter(row.category)}
                  onMouseLeave={() => onCatLeave(row.category)}
                  onClick={() => onCatToggle(row.category)}
                >
                  <span className="isl-st__type-ico" style={{ background: color }} aria-hidden="true">
                    <CategoryIcon cat={row.category} />
                  </span>
                  <div className="isl-st__row-body">
                    <div className="isl-st__row-top">
                      <span className="isl-st__row-name">{t(`island.stCat.${row.category}`)}</span>
                      <span className="isl-st__row-time">{formatStDuration(row.durationMs)}</span>
                    </div>
                    <div className="isl-st__track">
                      <div
                        className="isl-st__fill"
                        style={{ transform: `scaleX(${ratio})`, background: color }}
                      />
                    </div>
                  </div>
                </motion.button>
              );
            })}
          </AnimatePresence>
        ) : (
          <div className="isl-st__empty">
            <Hourglass size={18} strokeWidth={1.6} />
            <span>{t('island.stNoActivity')}</span>
          </div>
        )}
      </div>
    </aside>
  );
});

export const IslandScreenTimePanel = memo(function IslandScreenTimePanel({
  data,
  restRemainMin = 0,
  mondayFirst = true,
  toolbar = false,
  onBack,
  onActionDone,
}: {
  data: IslandScreenTimePayload | null;
  restRemainMin?: number;
  mondayFirst?: boolean;
  toolbar?: boolean;
  onBack?: () => void;
  onActionDone?: () => void;
}) {
  const { i18n, t } = useTranslation();
  const reduce = useReducedMotion() ?? false;
  const lang = i18n.language || 'zh-CN';
  const uiMode = useSettingsStore((s) => s.settings?.screenRecord?.uiMode ?? 'full');

  const [mode, setMode] = useState<IslandScreenTimeMode>('day');
  const [anchorDayKey, setAnchorDayKey] = useState<string>(() => todayLocalDayKey());
  const [mostTab, setMostTab] = useState<'apps' | 'types'>('apps');
  const [sel, setSel] = useState<IslandChartSelection>(EMPTY_SELECTION);
  const coalesceTimerRef = useRef<number | null>(null);

  const { data: dash, refetch } = useQuery<IslandScreenTimeDashboard>({
    queryKey: ['island-screentime-dashboard', mode, anchorDayKey, mondayFirst],
    queryFn: () => screenRecord.islandDashboard(mode, anchorDayKey, mondayFirst),
    placeholderData: (prev) => prev,
    staleTime: 15_000,
    // 历史周期（canGoNext = true）不会随实时采集变化，跳过 30s 后台轮询
    refetchInterval: (query) => (query.state.data?.canGoNext ? false : 30_000),
  });

  // 仅响应真正影响屏幕时间聚合的 scope（忽略高频 frames 截帧与 events 动态归纳），并短合并突发事件
  useEvent('screen-record-changed', (scope) => {
    if (scope !== null && !RELEVANT_CHANGE_SCOPES.has(scope)) return;
    if (coalesceTimerRef.current !== null) return;
    coalesceTimerRef.current = window.setTimeout(() => {
      coalesceTimerRef.current = null;
      void refetch();
    }, REFETCH_COALESCE_MS);
  });

  useEffect(
    () => () => {
      if (coalesceTimerRef.current !== null) {
        window.clearTimeout(coalesceTimerRef.current);
        coalesceTimerRef.current = null;
      }
    },
    [],
  );

  const switchMode = useCallback((next: IslandScreenTimeMode) => {
    setMode(next);
    setSel(EMPTY_SELECTION);
  }, []);

  const stepPeriod = useCallback(
    (delta: -1 | 1) => {
      const todayKey = dash?.todayDayKey ?? todayLocalDayKey();
      setAnchorDayKey((prev) => shiftAnchorDayKey(prev, mode, delta, todayKey));
      setSel(EMPTY_SELECTION);
    },
    [dash?.todayDayKey, mode],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && (sel.lockedBucketKey || sel.lockedWeekBandId || sel.lockedCategory)) {
        setSel(EMPTY_SELECTION);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [sel.lockedBucketKey, sel.lockedCategory, sel.lockedWeekBandId]);

  const bucketMap = useMemo(() => (dash ? buildBucketMap(dash.buckets) : undefined), [dash]);
  const monthBandGroups = useMemo(() => (dash ? groupBucketsByWeekBand(dash) : []), [dash]);
  const activeCategory = sel.hoveredCategory ?? sel.lockedCategory;
  const hasLockedCategory = Boolean(sel.lockedCategory);

  const scopeMetrics = useMemo(
    () =>
      dash
        ? deriveScopeMetrics(
            dash,
            {
              lockedBucketKey: sel.lockedBucketKey,
              lockedWeekBandId: sel.lockedWeekBandId,
              activeCategory,
              hasLockedCategory,
            },
            bucketMap,
          )
        : null,
    [dash, sel.lockedBucketKey, sel.lockedWeekBandId, activeCategory, hasLockedCategory, bucketMap],
  );

  const hero = useMemo(
    () => (dash && scopeMetrics ? deriveHeroPreview(dash, scopeMetrics, sel.hoveredBucketKey, bucketMap) : null),
    [dash, scopeMetrics, sel.hoveredBucketKey, bucketMap],
  );

  const yAxis = useMemo(
    () => (dash ? computeYAxis(dash.mode, dash.buckets) : { maxMs: 3_600_000, topLabel: '60m', midLabel: '30m' }),
    [dash],
  );

  const handleBarEnter = useCallback((key: string) => {
    setSel((prev) => (prev.hoveredBucketKey === key ? prev : { ...prev, hoveredBucketKey: key }));
  }, []);

  const handleBarLeave = useCallback((key: string) => {
    setSel((prev) => (prev.hoveredBucketKey === key ? { ...prev, hoveredBucketKey: null } : prev));
  }, []);

  const handleBarClick = useCallback((key: string, bandId?: string) => {
    if (bandId !== undefined) {
      setSel((prev) => ({
        ...prev,
        lockedBucketKey: null,
        lockedWeekBandId: prev.lockedWeekBandId === bandId ? null : bandId,
      }));
      return;
    }
    setSel((prev) => ({
      ...prev,
      lockedWeekBandId: null,
      lockedBucketKey: prev.lockedBucketKey === key ? null : key,
    }));
  }, []);

  const handlePlotLeave = useCallback(() => {
    setSel((prev) => (prev.hoveredBucketKey ? { ...prev, hoveredBucketKey: null } : prev));
  }, []);

  const handleCatEnter = useCallback((cat: IslandScreenTimeCategory) => {
    setSel((prev) => (prev.hoveredCategory === cat ? prev : { ...prev, hoveredCategory: cat }));
  }, []);

  const handleCatLeave = useCallback((cat: IslandScreenTimeCategory) => {
    setSel((prev) => (prev.hoveredCategory === cat ? { ...prev, hoveredCategory: null } : prev));
  }, []);

  const handleCatToggle = useCallback((cat: IslandScreenTimeCategory) => {
    setSel((prev) => ({
      ...prev,
      lockedCategory: prev.lockedCategory === cat ? null : cat,
    }));
  }, []);

  const openWorkbench = useCallback(() => {
    if (uiMode === 'simple') {
      void screenRecord.openSimpleWindow('day').catch(() => undefined);
    } else {
      void screenRecord.openWindow('overview').catch(() => undefined);
    }
  }, [uiMode]);

  const scene = data?.capturePaused ? 'paused' : data?.privacyShield ? 'privacy' : data?.scene ?? 'flow';
  const isPrivacyBlurred = Boolean(data?.privacyBlur);

  const periodPillText = useMemo(
    () =>
      dash
        ? formatPeriodPill(dash, lang, {
            today: t('island.stToday'),
            yesterday: t('island.stYesterday'),
            thisWeek: t('island.stThisWeek'),
            lastWeek: t('island.stLastWeek'),
          })
        : t('island.stToday'),
    [dash, lang, t],
  );

  const eyebrowText = useMemo(() => {
    if (!dash || !hero) return t('island.stToday');
    let base: string;
    switch (hero.heroContext.kind) {
      case 'hour':
        base = formatHourRange(hero.heroContext.hour, lang);
        break;
      case 'day':
        base = formatDayEyebrow(hero.heroContext.dayKey, dash.todayDayKey, lang, {
          today: t('island.stToday'),
          yesterday: t('island.stYesterday'),
        });
        break;
      case 'weekBandAvg': {
        const b = hero.heroContext.band;
        const d = new Date(`${b.startDayKey}T00:00:00`);
        const mon = /^(zh|ja)/i.test(lang)
          ? `${d.getMonth() + 1}月`
          : d.toLocaleDateString('en-US', { month: 'short' }).toUpperCase();
        base = /^(zh|ja)/i.test(lang)
          ? `${mon}${b.id}日 · ${t('island.stDailyAvgShort')}`
          : `${b.id} ${mon} · ${t('island.stDailyAvgShort')}`;
        break;
      }
      case 'periodAvg':
        base = t('island.stDailyAvg');
        break;
    }
    if (activeCategory) {
      return `${base} · ${t(`island.stCat.${activeCategory}`)}`;
    }
    return base;
  }, [activeCategory, dash, hero, lang, t]);

  const avgLinePct =
    scopeMetrics?.avgLineMs && yAxis.maxMs > 0
      ? Math.min(96, Math.max(4, (scopeMetrics.avgLineMs / yAxis.maxMs) * 100))
      : null;

  // 若 avg 胶囊紧贴某个 Y 轴刻度，柔隐该刻度避免文字重叠
  const hideTopTick = avgLinePct !== null && avgLinePct >= 86;
  const hideMidTick = avgLinePct !== null && Math.abs(avgLinePct - 50) <= 13;
  const hideBotTick = avgLinePct !== null && avgLinePct <= 13;

  const isDayAxisZh = /^(zh|ja)/i.test(lang);
  const dayTicks = isDayAxisZh ? ['0时', '6时', '12时', '18时'] : ['12a', '6a', '12p', '6p'];
  const activeDayHourKey = sel.hoveredBucketKey ?? sel.lockedBucketKey;
  const activeDayHour = dash?.mode === 'day' && activeDayHourKey !== null ? Number(activeDayHourKey) : null;

  const heroDisplay = formatStDuration(hero?.heroMs ?? 0);
  const effectiveDashMode = dash?.mode ?? mode;
  const isScrubbing = sel.hoveredBucketKey !== null;

  return (
    <div
      className={`isl-st${toolbar ? ' isl-st--toolbar' : ''}`}
      onClick={(e) => e.stopPropagation()}
    >
      {/* 顶栏：返回 + 沙漏徽标 + 标题 + 实时快捷胶囊 | 周期导航 + 日/周/月分段器 */}
      <header className="isl-st__head">
        <div className="isl-st__head-left">
          {!toolbar && onBack && (
            <button
              type="button"
              className="isl-st__back"
              aria-label={t('common.close')}
              onClick={onBack}
            >
              <ChevronLeft size={14} strokeWidth={2.2} />
            </button>
          )}
          {!toolbar && (
            <>
              <span className="isl-st__badge-ico" aria-hidden="true">
                <Hourglass size={12} strokeWidth={2.2} />
              </span>
              <h2 className="isl-st__title">{t('island.screentime')}</h2>
            </>
          )}

          {scene === 'rest' && (
            <button
              type="button"
              className="isl-st__status-pill is-rest"
              onClick={() => void screenRecord.islandEndRest().then(() => onActionDone?.()).catch(() => undefined)}
            >
              <Coffee size={10} />
              <span className="cn-numeric">
                {restRemainMin > 0 ? formatStDuration(restRemainMin * 60_000) : t('island.screenRest')}
              </span>
            </button>
          )}
          {scene === 'distract' && (
            <button
              type="button"
              className="isl-st__status-pill is-distract"
              onClick={() => void screenRecord.focusLastFlow().then(() => onActionDone?.()).catch(() => undefined)}
            >
              <RotateCcw size={10} />
              <span>{t('island.stReturnFocus')}</span>
            </button>
          )}
          {scene === 'paused' && (
            <button
              type="button"
              className="isl-st__status-pill is-paused"
              onClick={() => void screenRecord.setPaused(false).then(() => onActionDone?.()).catch(() => undefined)}
            >
              <Play size={10} />
              <span>{t('island.paused')}</span>
            </button>
          )}

          <button
            type="button"
            className="isl-st__open-btn"
            title={t('island.stOpenWorkbench')}
            aria-label={t('island.stOpenWorkbench')}
            onClick={openWorkbench}
          >
            <ExternalLink size={11.5} strokeWidth={2} />
          </button>
        </div>

        <div className="isl-st__head-right">
          <div className="isl-st__nav">
            <button
              type="button"
              className="isl-st__nav-btn"
              aria-label={t('island.stPrevPeriod')}
              onClick={() => stepPeriod(-1)}
            >
              <ChevronLeft size={12} strokeWidth={2.2} />
            </button>
            <span className="isl-st__nav-label cn-numeric">
              <AnimatePresence mode="popLayout" initial={false}>
                <motion.span
                  key={periodPillText}
                  className="isl-st__nav-label-inner"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.14 }}
                >
                  {periodPillText}
                </motion.span>
              </AnimatePresence>
            </span>
            <button
              type="button"
              className="isl-st__nav-btn"
              aria-label={t('island.stNextPeriod')}
              disabled={!dash?.canGoNext}
              onClick={() => stepPeriod(1)}
            >
              <ChevronRight size={12} strokeWidth={2.2} />
            </button>
          </div>

          <div className="isl-st__seg" role="tablist" aria-label={t('island.screentime')}>
            {(['day', 'week', 'month'] as const).map((m) => {
              const active = mode === m;
              return (
                <button
                  key={m}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={`isl-st__seg-btn${active ? ' is-active' : ''}`}
                  onClick={() => switchMode(m)}
                >
                  {active && (
                    <motion.span
                      layoutId="isl-st-range-pill"
                      className="isl-st__seg-bg"
                      transition={reduce ? { duration: 0 } : { type: 'spring', stiffness: 540, damping: 38 }}
                    />
                  )}
                  <span className="isl-st__seg-txt">{t(`island.stRange.${m}`)}</span>
                </button>
              );
            })}
          </div>
        </div>
      </header>

      {/* 防窥模糊开启时显示安全遮罩 */}
      {isPrivacyBlurred ? (
        <div className="isl-st__privacy">
          <Shield size={22} />
          <span>{t('island.screenPrivacy')}</span>
          <button
            type="button"
            className="isl-st__privacy-btn"
            onClick={() => void screenRecord.setPrivacyBlur(false).then(() => onActionDone?.()).catch(() => undefined)}
          >
            <Eye size={12} />
            <span>{t('island.stShowStats')}</span>
          </button>
        </div>
      ) : (
        <div className="isl-st__grid">
          {/* 左列：主堆叠柱图卡 + 底部三指标卡 */}
          <div className="isl-st__left">
            <section className="isl-st__card isl-st__chart-card">
              <div className="isl-st__chart-head">
                <div className="isl-st__hero-col">
                  <span className="isl-st__eyebrow">
                    {hero?.heroContext.kind === 'day' && hero.heroContext.isLiveDot && (
                      <i
                        className="isl-st__live-dot"
                        style={
                          activeCategory
                            ? {
                                background: ST_CATEGORY_COLORS[activeCategory],
                                color: ST_CATEGORY_COLORS[activeCategory],
                              }
                            : undefined
                        }
                        aria-hidden="true"
                      />
                    )}
                    {isScrubbing || reduce ? (
                      <span>{eyebrowText}</span>
                    ) : (
                      <AnimatePresence mode="popLayout" initial={false}>
                        <motion.span
                          key={eyebrowText}
                          initial={{ opacity: 0 }}
                          animate={{ opacity: 1 }}
                          exit={{ opacity: 0 }}
                          transition={{ duration: 0.14 }}
                        >
                          {eyebrowText}
                        </motion.span>
                      </AnimatePresence>
                    )}
                  </span>
                  <div className="isl-st__hero-row">
                    <strong className="isl-st__hero-val">
                      <RollingValue text={heroDisplay} reduce={reduce} instant={isScrubbing} />
                    </strong>
                    {hero?.heroTotalMs !== null && hero?.heroTotalMs !== undefined && (
                      <span className="isl-st__hero-sub">
                        {t('island.stTotalInline', { time: formatStDuration(hero.heroTotalMs) })}
                      </span>
                    )}
                  </div>
                </div>

                {scopeMetrics?.hasLockedSlice ? (
                  <button
                    type="button"
                    className="isl-st__clear-btn"
                    onClick={() => setSel(EMPTY_SELECTION)}
                  >
                    <X size={10.5} strokeWidth={2.4} />
                    <span>{t('island.stClear')}</span>
                  </button>
                ) : scopeMetrics?.deltaPct !== null && scopeMetrics?.deltaPct !== undefined ? (
                  <span className="isl-st__delta-pill">
                    {scopeMetrics.deltaPct <= 0 ? (
                      <ArrowDownRight size={11} strokeWidth={2.2} />
                    ) : (
                      <ArrowUpRight size={11} strokeWidth={2.2} />
                    )}
                    <span>
                      {t(mode === 'week' ? 'island.stVsPrevWeek' : 'island.stVsPrevMonth', {
                        pct: Math.abs(scopeMetrics.deltaPct),
                      })}
                    </span>
                  </span>
                ) : null}
              </div>

              {/* 2×2 精确像素对齐网格：Row 1 = 柱图区 + Y 轴（同高 0px 偏差）；Row 2 = X 轴 */}
              <div className="isl-st__plot-wrap">
                <div className="isl-st__plot" onMouseLeave={handlePlotLeave}>
                  <span className="isl-st__gridline isl-st__gridline--top" aria-hidden="true" />
                  <span className="isl-st__gridline isl-st__gridline--mid" aria-hidden="true" />
                  <span className="isl-st__gridline isl-st__gridline--bot" aria-hidden="true" />

                  {avgLinePct !== null && (
                    <span
                      className="isl-st__avg-track"
                      style={{ transform: `translate3d(0, ${-avgLinePct}%, 0)` }}
                      aria-hidden="true"
                    >
                      <span className="isl-st__avg-line" />
                    </span>
                  )}

                  {dash && dash.mode === 'month' ? (
                    <div className="isl-st__bars isl-st__bars--month">
                      {monthBandGroups.map(({ band, buckets: bandBuckets }) => {
                        const isBandSelected = sel.lockedWeekBandId === band.id;
                        const isBandDim = sel.lockedWeekBandId !== null && !isBandSelected;
                        return (
                          <div
                            key={band.id}
                            className={`isl-st__band${isBandSelected ? ' is-selected' : ''}${isBandDim ? ' is-dim' : ''}`}
                            style={{ flex: bandBuckets.length || 1 }}
                          >
                            {bandBuckets.map((b) => {
                              const barDim =
                                sel.hoveredBucketKey !== null && sel.hoveredBucketKey !== b.key;
                              return (
                                <BarColumn
                                  key={b.key}
                                  bucket={b}
                                  mode="month"
                                  lang={lang}
                                  maxMs={yAxis.maxMs}
                                  activeCategory={activeCategory}
                                  isDimmed={barDim}
                                  isLocked={isBandSelected}
                                  bandId={band.id}
                                  onEnter={handleBarEnter}
                                  onLeave={handleBarLeave}
                                  onClick={handleBarClick}
                                />
                              );
                            })}
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className={`isl-st__bars isl-st__bars--${effectiveDashMode}`}>
                      {(dash?.buckets ?? []).map((b) => {
                        const isLocked = sel.lockedBucketKey === b.key;
                        const activeKey = sel.hoveredBucketKey ?? sel.lockedBucketKey;
                        const isDimmed = activeKey !== null && activeKey !== b.key;
                        return (
                          <BarColumn
                            key={b.key}
                            bucket={b}
                            mode={effectiveDashMode}
                            lang={lang}
                            maxMs={yAxis.maxMs}
                            activeCategory={activeCategory}
                            isDimmed={isDimmed}
                            isLocked={isLocked}
                            onEnter={handleBarEnter}
                            onLeave={handleBarLeave}
                            onClick={handleBarClick}
                          />
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Row 1 Col 2：与柱图区严格等高的右侧 Y 轴刻度与悬浮 avg 胶囊 */}
                <div className="isl-st__yaxis" aria-hidden="true">
                  <span className={`isl-st__ytick isl-st__ytick--top${hideTopTick ? ' is-hidden' : ''}`}>
                    {yAxis.topLabel}
                  </span>
                  <span className={`isl-st__ytick isl-st__ytick--mid${hideMidTick ? ' is-hidden' : ''}`}>
                    {yAxis.midLabel}
                  </span>
                  <span className={`isl-st__ytick isl-st__ytick--bot${hideBotTick ? ' is-hidden' : ''}`}>0</span>
                  {avgLinePct !== null && (
                    <span
                      className="isl-st__avg-badge-track"
                      style={{ transform: `translate3d(0, ${-avgLinePct}%, 0)` }}
                    >
                      <span className="isl-st__avg-badge">{t('island.stAvgTag')}</span>
                    </span>
                  )}
                </div>

                {/* Row 2 Col 1：X 轴标签 */}
                {dash?.mode === 'month' ? (
                  <div className="isl-st__xaxis isl-st__xaxis--month">
                    {dash.weekBands.map((band) => {
                      const span = band.endDay - band.startDay + 1;
                      const active = sel.lockedWeekBandId === band.id;
                      const dimmed = sel.lockedWeekBandId !== null && !active;
                      return (
                        <button
                          key={band.id}
                          type="button"
                          className={`isl-st__xtick-band${band.isCurrent ? ' is-current' : ''}${active ? ' is-active' : ''}${dimmed ? ' is-dim' : ''}`}
                          style={{ flex: span }}
                          onClick={() => handleBarClick(band.startDayKey, band.id)}
                        >
                          {band.id}
                        </button>
                      );
                    })}
                  </div>
                ) : dash?.mode === 'week' ? (
                  <div className="isl-st__xaxis isl-st__xaxis--week">
                    {dash.buckets.map((b) => {
                      const active = sel.hoveredBucketKey === b.key || sel.lockedBucketKey === b.key;
                      return (
                        <button
                          key={b.key}
                          type="button"
                          className={`isl-st__xtick-col${b.isCurrent ? ' is-current' : ''}${active ? ' is-active' : ''}`}
                          onClick={() => handleBarClick(b.key)}
                        >
                          {formatWeekdayLetter(b.weekday, lang)}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <div className="isl-st__xaxis isl-st__xaxis--day">
                    {dayTicks.map((lbl, idx) => {
                      const hourStart = idx * 6;
                      const isTickActive =
                        activeDayHour !== null && activeDayHour >= hourStart && activeDayHour < hourStart + 6;
                      return (
                        <span
                          key={lbl}
                          className={`isl-st__xtick-abs${isTickActive ? ' is-active' : ''}`}
                          style={{ left: `${idx * 25}%` }}
                        >
                          {lbl}
                        </span>
                      );
                    })}
                  </div>
                )}
                <span aria-hidden="true" />
              </div>

              {/* 五大分类交互图例（悬停高亮无多余底框，点击锁定筛选） */}
              <div className="isl-st__legend">
                {ST_CATEGORIES.map((cat) => {
                  const active = activeCategory === cat;
                  const locked = sel.lockedCategory === cat;
                  const dimmed = activeCategory !== null && !active;
                  return (
                    <button
                      key={cat}
                      type="button"
                      className={`isl-st__leg-btn${active ? ' is-active' : ''}${locked ? ' is-locked' : ''}${dimmed ? ' is-dim' : ''}`}
                      aria-pressed={locked}
                      onMouseEnter={() => handleCatEnter(cat)}
                      onMouseLeave={() => handleCatLeave(cat)}
                      onClick={() => handleCatToggle(cat)}
                    >
                      <span
                        className="isl-st__leg-dot"
                        style={{
                          background: ST_CATEGORY_COLORS[cat],
                          boxShadow: active ? `0 0 8px ${ST_CATEGORY_COLORS[cat]}88` : undefined,
                        }}
                        aria-hidden="true"
                      />
                      <span>{t(`island.stCat.${cat}`)}</span>
                    </button>
                  );
                })}
              </div>
            </section>

            <StatsRow
              scope={scopeMetrics}
              dashMode={effectiveDashMode}
              lang={lang}
              reduce={reduce}
              t={t}
            />
          </div>

          <MostUsedCard
            scope={scopeMetrics}
            mostTab={mostTab}
            onTabChange={setMostTab}
            reduce={reduce}
            onCatEnter={handleCatEnter}
            onCatLeave={handleCatLeave}
            onCatToggle={handleCatToggle}
            t={t}
          />
        </div>
      )}
    </div>
  );
});
