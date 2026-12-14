// Drifty 风格「日历」主页面（移植并适配自 Drifty edgethink00/drifty, AGPL-3.0）：
// - 视口铺满布局（your-day-rows.css + FlowChartScrollArea.tsx 自适应行高 + ResizeObserver），消除底部与凌晨大面积空白
// - 支持「紧凑 | 全天」时段范围切换（默认紧凑：仅展示活跃小时窗口 ±1h，周视图同步裁剪）与 100%–300% 缩放保位
// - 左侧二维小时×分钟矩阵（65% 宽） + 右侧比例锚定「活动记录」流（35% 宽）：
//   * 彻底移除左侧彩条，重构为苹果风柔和着色圆角卡片（应用图标 + 标题 + 折叠 +N 徽章 + 语义点 + 时段与子活动预览）
//   * 短切换自动折叠（weekCardBlocks + laneCardPlaces + laneShortRuns），点击卡片弹出 Portaled 活动详情浮卡
// - 右栏可折叠「» 明细」检查器（生产力圆环 + 类别堆叠条 + 2×2 核心指标格 + 应用/域名耗时榜）

import { useQueries, useQuery } from '@tanstack/react-query';
import {
  ArrowUpRight,
  ChevronsLeft,
  ChevronsRight,
  Copy,
  Pencil,
  Share2,
  X,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { useFluidPresence } from '@/lib/fluidSpring';
import { clipboard, screenRecord } from '@/lib/ipc';
import { useRecedeBackdrop } from '@/lib/motion';
import { assetUrl } from '@/lib/platform';
import type { DayOverview, ScreenStage, SrSessionItem } from '@/lib/types';
import { AnimatedValue, Select } from '@/ui/controls';
import { notify } from '@/ui/overlays';

import {
  fallbackColorForName,
  formatClock,
  formatDurationLong,
  shiftDayKey,
  stageColorVar,
  todayDayKey,
} from '../format';
import { formatManualCategoryLabel } from '../aiOcrModel';
import { ScreenTimeSegmented } from '../ScreenTimeSegmented';
import { useScreenTime } from '../useScreenTimeState';
import {
  buildAlignedActivityStrips,
  computeCalendarMetrics,
  computeVisibleHourRange,
  DRIFTY_FILTER_DOTS,
  DRIFTY_ZOOM_DEFAULT,
  DRIFTY_ZOOM_STEPS,
  layoutLaneCards,
  productivityGroupOf,
  sliceSessionsIntoHourRows,
  type DriftyCalendarMode,
  type DriftyColorMode,
  type DriftyHourScope,
  type DriftyMatrixBlock,
  type DriftyPlacedLaneCard,
  type ProductivityGroup,
} from './calendarModel';

const ZOOM_KEY = 'clipflow.driftyCalendar.zoom.v2';
const SCOPE_KEY = 'clipflow.driftyCalendar.scope.v1';

function loadZoom(): number {
  try {
    const raw = window.localStorage.getItem(ZOOM_KEY);
    const n = raw ? Number(raw) : DRIFTY_ZOOM_DEFAULT;
    return (DRIFTY_ZOOM_STEPS as readonly number[]).includes(n) ? n : DRIFTY_ZOOM_DEFAULT;
  } catch {
    return DRIFTY_ZOOM_DEFAULT;
  }
}

function loadHourScope(): DriftyHourScope {
  try {
    const raw = window.localStorage.getItem(SCOPE_KEY);
    return raw === 'full' ? 'full' : 'compact';
  } catch {
    return 'compact';
  }
}

/** 日/周历共用的会话过滤函数：同时应用项目筛选、搜索词与顶部三态滤镜（P2-10）。 */
export function filterCalendarSessions(
  sessions: readonly SrSessionItem[],
  opts: {
    selectedProjectId: string | null;
    searchQuery: string;
    activeGroups: ReadonlySet<ProductivityGroup>;
  },
): SrSessionItem[] {
  const q = opts.searchQuery.trim().toLowerCase();
  return sessions.filter((s) => {
    if (s.stage === 'away') return false;
    if (opts.selectedProjectId && s.projectId !== opts.selectedProjectId) return false;
    const grp = productivityGroupOf(s.stage);
    if (!opts.activeGroups.has(grp)) return false;
    if (!q) return true;
    return (
      s.appName.toLowerCase().includes(q) ||
      s.subwindowName.toLowerCase().includes(q) ||
      (s.domain ?? '').toLowerCase().includes(q) ||
      (s.manualNote ?? '').toLowerCase().includes(q)
    );
  });
}

/** 纯函数：基于 7 天稳定数据槽位计算周历切片，供组件 useMemo 与单测直接复用，杜绝悬停时因查询数组新引用重复计算 7 天（P3-02）。 */
export function computeWeekCalendarBlocks(
  weekDayData: ReadonlyArray<DayOverview | undefined>,
  filterOpts: {
    selectedProjectId: string | null;
    searchQuery: string;
    activeGroups: ReadonlySet<ProductivityGroup>;
  },
  colorMode: DriftyColorMode,
): DriftyMatrixBlock[][] {
  return weekDayData.map((q) => {
    if (!q) return [];
    const filt = filterCalendarSessions(q.sessions, filterOpts);
    return sliceSessionsIntoHourRows(filt, q.dayStartMs, colorMode);
  });
}

/** 纯函数：基于 7 天稳定数据槽位计算周历右侧明细指标，供生产 hook 与单测复用（B9 / P3-02）。 */
export function computeWeekInspectorMetrics(
  weekDayData: ReadonlyArray<DayOverview | undefined>,
  filterOpts: {
    selectedProjectId: string | null;
    searchQuery: string;
    activeGroups: ReadonlySet<ProductivityGroup>;
  },
  colorMode: DriftyColorMode,
) {
  const allWeekSessions: SrSessionItem[] = [];
  const allWeekStrips = [];
  for (const q of weekDayData) {
    if (!q) continue;
    const filt = filterCalendarSessions(q.sessions, filterOpts);
    allWeekSessions.push(...filt);
    allWeekStrips.push(...buildAlignedActivityStrips(filt, q.dayStartMs, colorMode));
  }
  return computeCalendarMetrics(undefined, allWeekSessions, allWeekStrips);
}

/** 生产级周历记忆化选择器：按 7 天独立 data 槽位缓存时间块与右侧明细，供 `useWeekCalendarDerived` 与单测共用，确保悬停重渲染两条路径均 0 重算（B9 / P3-02）。 */
export function createWeekCalendarSelector(hooks?: {
  onComputeBlocks?: () => void;
  onComputeMetrics?: () => void;
}) {
  let prevCalMode: DriftyCalendarMode | null = null;
  let prevSlots: readonly (DayOverview | undefined)[] | null = null;
  let prevFilterOpts: {
    selectedProjectId: string | null;
    searchQuery: string;
    activeGroups: ReadonlySet<ProductivityGroup>;
  } | null = null;
  let prevColorMode: DriftyColorMode | null = null;
  let cachedBlocks: DriftyMatrixBlock[][] = [];
  let cachedWeekMetrics: ReturnType<typeof computeCalendarMetrics> | null = null;

  return {
    select(opts: {
      calMode: DriftyCalendarMode;
      weekDayQueries: ReadonlyArray<{ data?: DayOverview }>;
      filterOpts: {
        selectedProjectId: string | null;
        searchQuery: string;
        activeGroups: ReadonlySet<ProductivityGroup>;
      };
      colorMode: DriftyColorMode;
      dayData: DayOverview | undefined;
      filteredSessions: SrSessionItem[];
      strips: ReturnType<typeof buildAlignedActivityStrips>;
    }) {
      const slots: readonly (DayOverview | undefined)[] = [
        opts.weekDayQueries[0]?.data,
        opts.weekDayQueries[1]?.data,
        opts.weekDayQueries[2]?.data,
        opts.weekDayQueries[3]?.data,
        opts.weekDayQueries[4]?.data,
        opts.weekDayQueries[5]?.data,
        opts.weekDayQueries[6]?.data,
      ];
      const sameWeekInputs =
        prevCalMode === opts.calMode &&
        prevFilterOpts === opts.filterOpts &&
        prevColorMode === opts.colorMode &&
        prevSlots !== null &&
        slots.every((d, i) => d === prevSlots![i]);

      if (opts.calMode !== 'week') {
        prevCalMode = opts.calMode;
        prevSlots = slots;
        prevFilterOpts = opts.filterOpts;
        prevColorMode = opts.colorMode;
        cachedBlocks = [];
        cachedWeekMetrics = null;
        return {
          weekDayBlocks: cachedBlocks,
          inspectorMetrics: computeCalendarMetrics(opts.dayData, opts.filteredSessions, opts.strips),
        };
      }

      if (!sameWeekInputs || cachedWeekMetrics === null) {
        hooks?.onComputeBlocks?.();
        cachedBlocks = computeWeekCalendarBlocks(slots, opts.filterOpts, opts.colorMode);
        hooks?.onComputeMetrics?.();
        cachedWeekMetrics = computeWeekInspectorMetrics(slots, opts.filterOpts, opts.colorMode);
        prevCalMode = opts.calMode;
        prevSlots = slots;
        prevFilterOpts = opts.filterOpts;
        prevColorMode = opts.colorMode;
      }

      return {
        weekDayBlocks: cachedBlocks,
        inspectorMetrics: cachedWeekMetrics,
      };
    },
  };
}

/** 生产 hook：共享 `createWeekCalendarSelector` 对 7 天独立 data 槽位的稳定记忆化，确保悬停重渲染 0 重算（B9 / P3-02）。 */
export function useWeekCalendarDerived(opts: {
  calMode: DriftyCalendarMode;
  weekDayQueries: ReadonlyArray<{ data?: DayOverview }>;
  filterOpts: {
    selectedProjectId: string | null;
    searchQuery: string;
    activeGroups: ReadonlySet<ProductivityGroup>;
  };
  colorMode: DriftyColorMode;
  dayData: DayOverview | undefined;
  filteredSessions: SrSessionItem[];
  strips: ReturnType<typeof buildAlignedActivityStrips>;
}) {
  const selectorRef = useRef(createWeekCalendarSelector());
  return selectorRef.current.select(opts);
}

export function DriftyCalendarPage({
  onSelectApp,
}: {
  onSelectApp?: (appId: number) => void;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const st = useScreenTime();

  const [calMode, setCalMode] = useState<DriftyCalendarMode>('day');
  const [colorMode, setColorMode] = useState<DriftyColorMode>('category');
  const [hourScope, setHourScope] = useState<DriftyHourScope>(loadHourScope);
  const [zoomPct, setZoomPct] = useState<number>(loadZoom);
  const [detailsOpen, setDetailsOpen] = useState<boolean>(true);
  const [activeGroups, setActiveGroups] = useState<Set<ProductivityGroup>>(
    () => new Set(['focus', 'neutral', 'distract']),
  );
  const [hoveredBlock, setHoveredBlock] = useState<{
    block: DriftyMatrixBlock;
    x: number;
    y: number;
  } | null>(null);
  const [hoveredCard, setHoveredCard] = useState<{
    card: DriftyPlacedLaneCard;
    x: number;
    y: number;
  } | null>(null);
  const [highlightSessionIds, setHighlightSessionIds] = useState<Set<number> | null>(null);
  const [selectedCard, setSelectedCard] = useState<{
    card: DriftyPlacedLaneCard;
    x: number;
    y: number;
  } | null>(null);
  const [shareOpen, setShareOpen] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; session: SrSessionItem } | null>(null);

  // 悬浮卡冷启动意图延迟 + 热窗口无延迟切滑（Emil Tooltip 节奏：防路过误闪、邻块瞬切）
  const [hoverTipReady, setHoverTipReady] = useState(false);
  const [hoverTipWarm, setHoverTipWarm] = useState(false);
  const hoverTimerRef = useRef<number | null>(null);
  const lastHoverShownAtRef = useRef<number>(0);

  const hasHoverTarget = Boolean(hoveredBlock || (hoveredCard && !selectedCard));
  useEffect(() => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    if (!hasHoverTarget) {
      if (hoverTipReady) lastHoverShownAtRef.current = performance.now();
      setHoverTipReady(false);
      setHoverTipWarm(false);
      return;
    }
    const isWarm = hoverTipReady || performance.now() - lastHoverShownAtRef.current < 320;
    if (isWarm) {
      setHoverTipWarm(true);
      setHoverTipReady(true);
      return;
    }
    setHoverTipWarm(false);
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = null;
      setHoverTipReady(true);
    }, 140);
    return () => {
      if (hoverTimerRef.current !== null) {
        window.clearTimeout(hoverTimerRef.current);
        hoverTimerRef.current = null;
      }
    };
  }, [hasHoverTarget, hoverTipReady]);

  // 可打断 CSS transition 浮层保活（替代一次性 keyframes）
  const cardPopPresence = useFluidPresence(Boolean(selectedCard), 130);
  const lastSelectedCardRef = useRef(selectedCard);
  if (selectedCard) lastSelectedCardRef.current = selectedCard;
  const shownSelectedCard = selectedCard ?? lastSelectedCardRef.current;

  const ctxMenuPresence = useFluidPresence(Boolean(ctxMenu), 120);
  const lastCtxMenuRef = useRef(ctxMenu);
  if (ctxMenu) lastCtxMenuRef.current = ctxMenu;
  const shownCtxMenu = ctxMenu ?? lastCtxMenuRef.current;

  const matrixScrollRef = useRef<HTMLDivElement | null>(null);
  const shareDialogRef = useRef<HTMLDivElement | null>(null);
  const [scrollViewportH, setScrollViewportH] = useState<number>(0);
  const positionedKeyRef = useRef<string | null>(null);
  const prevRowHeightRef = useRef<number>(0);
  const viewedOffsetHoursRef = useRef<number | null>(null);

  useRecedeBackdrop(shareOpen);

  // Esc 仅关闭当前最上层弹层，且在已有更上层对话框/菜单时先行让位（Important 6 / I13）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (document.querySelector('[data-radix-popper-content-wrapper]')) return;
      const dialogs = document.querySelectorAll('[role="dialog"]');
      const topDialog = dialogs.length > 0 ? dialogs[dialogs.length - 1] : null;
      if (ctxMenu) {
        if (topDialog) return;
        e.preventDefault();
        e.stopPropagation();
        setCtxMenu(null);
      } else if (shareOpen) {
        if (topDialog && topDialog !== shareDialogRef.current) return;
        e.preventDefault();
        e.stopPropagation();
        setShareOpen(false);
      } else if (selectedCard) {
        if (topDialog) return;
        e.preventDefault();
        e.stopPropagation();
        setSelectedCard(null);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [shareOpen, selectedCard, ctxMenu]);

  // 切换日期/模式时收起旧的卡片详情浮层
  useEffect(() => {
    setSelectedCard(null);
    setHoveredBlock(null);
    setHoveredCard(null);
    setHighlightSessionIds(null);
  }, [st.dayKey, calMode]);

  const handleZoomChange = (next: number) => {
    setZoomPct(next);
    try {
      window.localStorage.setItem(ZOOM_KEY, String(next));
    } catch {
      // ignore storage quota errors
    }
  };

  const handleScopeChange = (next: DriftyHourScope) => {
    setHourScope(next);
    positionedKeyRef.current = null;
    try {
      window.localStorage.setItem(SCOPE_KEY, next);
    } catch {
      // ignore storage quota errors
    }
  };

  // 日视图数据
  const { data: dayData } = useQuery({
    queryKey: ['sr-day', st.dayKey],
    queryFn: () => screenRecord.dayOverview(st.dayKey),
    refetchInterval: 20_000,
  });

  // 周视图 7 天数组（周一至周日）
  const weekDays = useMemo(() => {
    const [y, m, d] = st.dayKey.split('-').map(Number);
    const dt = new Date(y || 2026, (m || 1) - 1, d || 1);
    const mondayOffset = (dt.getDay() + 6) % 7;
    const monday = shiftDayKey(st.dayKey, -mondayOffset);
    return Array.from({ length: 7 }, (_, i) => shiftDayKey(monday, i));
  }, [st.dayKey]);

  const weekDayQueries = useQueries({
    queries: weekDays.map((dk) => ({
      queryKey: ['sr-day', dk],
      queryFn: () => screenRecord.dayOverview(dk),
      enabled: calMode === 'week',
      staleTime: 30_000,
    })),
  });

  // 搜索、项目筛选与顶部三态滤镜共同作用（日/周视图口径一致，P2-10）
  const filterOpts = useMemo(
    () => ({
      selectedProjectId: st.selectedProjectId,
      searchQuery: st.searchQuery,
      activeGroups,
    }),
    [st.selectedProjectId, st.searchQuery, activeGroups],
  );

  const filteredSessions = useMemo(
    () => filterCalendarSessions(dayData?.sessions ?? [], filterOpts),
    [dayData?.sessions, filterOpts],
  );

  const dayStartMs = dayData?.dayStartMs ?? 0;
  const blocks = useMemo(
    () => (dayStartMs > 0 ? sliceSessionsIntoHourRows(filteredSessions, dayStartMs, colorMode) : []),
    [filteredSessions, dayStartMs, colorMode],
  );
  const strips = useMemo(
    () => (dayStartMs > 0 ? buildAlignedActivityStrips(filteredSessions, dayStartMs, colorMode) : []),
    [filteredSessions, dayStartMs, colorMode],
  );

  // 今日实时时间
  const nowDate = new Date();
  const todayKey = todayDayKey();
  const isToday = st.dayKey === todayKey;
  const nowHour = isToday ? nowDate.getHours() : -1;
  const nowMinPct = isToday ? (nowDate.getMinutes() / 60) * 100 : 0;

  // 日视图可见小时窗口（紧凑模式自动裁剪空白凌晨/空闲时段）
  const visibleHours = useMemo(
    () => computeVisibleHourRange(blocks, hourScope, isToday, nowHour, 6),
    [blocks, hourScope, isToday, nowHour],
  );

  // 仅当 7 天的实际 data 引用发生变化时才触发周视图时间块与右侧明细重算，悬停重渲染 0 重算（B9 / P3-02）
  const { weekDayBlocks, inspectorMetrics } = useWeekCalendarDerived({
    calMode,
    weekDayQueries,
    filterOpts,
    colorMode,
    dayData,
    filteredSessions,
    strips,
  });

  const nowHoursVal = nowDate.getHours();
  const nowMinsVal = nowDate.getMinutes();

  const weekVisibleHours = useMemo(() => {
    if (calMode !== 'week') return visibleHours;
    const flat = weekDayBlocks.flat();
    const weekHasToday = weekDays.includes(todayKey);
    return computeVisibleHourRange(flat, hourScope, weekHasToday, nowHoursVal, 8);
  }, [calMode, weekDayBlocks, hourScope, weekDays, todayKey, visibleHours, nowHoursVal]);

  // 移植自 Drifty FlowChartScrollArea.tsx：量测滚动视口实际像素高度以自动铺满屏幕
  useLayoutEffect(() => {
    const el = matrixScrollRef.current;
    if (!el || calMode !== 'day') return;
    const measure = () => {
      const h = el.clientHeight || el.getBoundingClientRect().height;
      if (h > 0) setScrollViewportH(h);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [calMode]);

  const hourCount = visibleHours.hours.length;
  const rowHeight = useMemo(() => {
    const minRowPx = hourScope === 'compact' ? 40 : 22;
    const maxRowPx = hourScope === 'compact' ? 78 : 56;
    const avail = scrollViewportH > 0 ? Math.max(0, scrollViewportH - 6) : 520;
    const fitTotal = Math.max(minRowPx * hourCount, Math.min(maxRowPx * hourCount, avail));
    return Math.round(((fitTotal / hourCount) * zoomPct) / 100);
  }, [hourScope, hourCount, scrollViewportH, zoomPct]);

  const gridHeight = hourCount * rowHeight;

  // 移植自 Drifty FlowChartScrollArea.tsx：首次打开自动定位活跃起始时段，缩放时保持当前阅读位置不跳动
  useLayoutEffect(() => {
    const el = matrixScrollRef.current;
    if (!el || calMode !== 'day' || rowHeight <= 0) return;
    const posKey = `${st.dayKey}:${hourScope}:${visibleHours.startHour}:${blocks.length > 0 ? 1 : 0}`;
    if (positionedKeyRef.current === posKey) {
      if (prevRowHeightRef.current > 0 && prevRowHeightRef.current !== rowHeight) {
        const anchorHours =
          viewedOffsetHoursRef.current ?? el.scrollTop / prevRowHeightRef.current;
        el.scrollTop = Math.max(0, anchorHours * rowHeight);
      }
      prevRowHeightRef.current = rowHeight;
      return;
    }

    if (hourScope === 'compact') {
      el.scrollTop = 0;
      viewedOffsetHoursRef.current = 0;
    } else {
      const firstHour =
        blocks.length > 0
          ? Math.max(0, Math.min(...blocks.map((b) => b.hour)) - 0.5)
          : isToday && nowHour >= 0
            ? Math.max(0, nowHour - 3)
            : 8;
      let targetHours = Math.max(0, firstHour - visibleHours.startHour);
      if (isToday && nowHour >= 0) {
        const visibleSpanHours = (el.clientHeight || 520) / rowHeight;
        const nowRel = nowHour + nowMinsVal / 60 - visibleHours.startHour;
        targetHours = Math.max(targetHours, nowRel + 0.5 - visibleSpanHours);
      }
      viewedOffsetHoursRef.current = Math.max(0, targetHours);
      el.scrollTop = viewedOffsetHoursRef.current * rowHeight;
    }
    positionedKeyRef.current = posKey;
    prevRowHeightRef.current = rowHeight;
  }, [st.dayKey, calMode, hourScope, visibleHours.startHour, blocks, isToday, nowHour, nowMinsVal, rowHeight]);

  // 移植自 Drifty yourDayLaneNotes.tsx：比例锚定 + 借位 + 连续短卡合并布局
  const placedCards = useMemo(
    () => layoutLaneCards(strips, visibleHours, rowHeight),
    [strips, visibleHours, rowHeight],
  );

  const visibleBlocks = useMemo(
    () =>
      blocks.filter(
        (b) => b.hour >= visibleHours.startHour && b.hour <= visibleHours.endHour,
      ),
    [blocks, visibleHours.startHour, visibleHours.endHour],
  );

  const effectiveCanvasHeight = useMemo(() => {
    const lastCardBottom =
      placedCards.length > 0
        ? placedCards[placedCards.length - 1]!.top + placedCards[placedCards.length - 1]!.height + 8
        : 0;
    return Math.max(gridHeight, lastCardBottom);
  }, [gridHeight, placedCards]);

  const toggleGroupFilter = (grp: ProductivityGroup) => {
    setActiveGroups((prev) => {
      const next = new Set(prev);
      if (next.has(grp)) {
        if (next.size > 1) next.delete(grp);
      } else {
        next.add(grp);
      }
      return next;
    });
  };

  const classifyAndSaveRule = async (s: SrSessionItem, stage: ScreenStage) => {
    setCtxMenu(null);
    setSelectedCard(null);
    const kind = s.domain ? 'domain' : s.subwindowName ? 'title' : 'app';
    const pattern = (s.domain || s.subwindowName || s.exeKey).slice(0, 64);
    try {
      await screenRecord.reclassifySession(s.id, stage);
      if (pattern) {
        await screenRecord.createRule({
          matchKind: kind,
          pattern,
          targetStage: stage,
          priority: 25,
          origin: 'drifty_calendar',
        });
      }
      notify.success(
        isZh
          ? `已归类并保存规则 → ${t(`screenTime.stages.${stage}`)}`
          : `Classified & rule saved → ${stage}`,
      );
    } catch (err) {
      notify.error(err);
    }
  };

  const handleCopyShare = async () => {
    try {
      const md = await screenRecord.standupMd(st.dayKey);
      await clipboard.copyText(md);
      notify.success(isZh ? '已复制当日专注战报到剪贴板' : 'Copied focus report');
      setShareOpen(false);
    } catch (err) {
      notify.error(err);
    }
  };

  const dateCaption = useMemo(() => {
    const [y, m, d] = st.dayKey.split('-').map(Number);
    const dt = new Date(y || 2026, (m || 1) - 1, d || 1);
    if (calMode === 'week') {
      const [, m1, d1] = weekDays[0]!.split('-').map(Number);
      const [, m2, d2] = weekDays[6]!.split('-').map(Number);
      return isZh
        ? `自然周 · ${m1}月${d1}日 – ${m2}月${d2}日`
        : `Calendar week · ${m1}/${d1} – ${m2}/${d2}`;
    }
    return dt.toLocaleDateString(i18n.language, { month: 'short', day: 'numeric', weekday: 'short' });
  }, [st.dayKey, calMode, weekDays, i18n.language, isZh]);

  const calModeOptions = useMemo<{ value: DriftyCalendarMode; label: string }[]>(
    () => [
      { value: 'day', label: t('screenTime.periods.day') },
      { value: 'week', label: t('screenTime.periods.week') },
    ],
    [t],
  );

  const colorModeOptions = useMemo<{ value: DriftyColorMode; label: string }[]>(
    () => [
      { value: 'productivity', label: isZh ? '生产力' : 'Productivity' },
      { value: 'category', label: isZh ? '类别' : 'Category' },
    ],
    [isZh],
  );

  const scopeOptions = useMemo<{ value: DriftyHourScope; label: string }[]>(
    () => [
      { value: 'compact', label: isZh ? '紧凑' : 'Active' },
      { value: 'full', label: isZh ? '全天' : '24h' },
    ],
    [isZh],
  );

  const activeHighlightIds = useMemo(() => {
    if (highlightSessionIds) return highlightSessionIds;
    if (selectedCard) return new Set(selectedCard.card.sessionIds);
    return null;
  }, [highlightSessionIds, selectedCard]);

  const nowInsideVisible =
    isToday && nowHour >= visibleHours.startHour && nowHour <= visibleHours.endHour;

  return (
    <div
      className={`st-drifty${detailsOpen ? ' has-details' : ''}`}
      onClick={() => {
        setCtxMenu(null);
        setSelectedCard(null);
      }}
    >
      {/* 左侧主体区：顶栏 + 二维小时×分钟矩阵 + 对齐活动记录 */}
      <div className="st-drifty__main">
        {/* 顶行：专注了 X + 分享 | 日/周 + 日期步进 */}
        <header className="st-drifty__top">
          <div className="st-drifty__hero-row">
            <h2 className="st-drifty__hero cn-numeric">
              {isZh ? '专注了 ' : 'Focused '}
              <span>{formatDurationLong(inspectorMetrics.focusMs, i18n.language)}</span>
            </h2>
            <button
              type="button"
              className="st-pill-btn"
              style={{ height: 26, padding: '0 9px', fontSize: 11.5 }}
              onClick={() => setShareOpen(true)}
            >
              <Share2 size={12} />
              <span>{isZh ? '分享' : 'Share'}</span>
            </button>
          </div>

          <div className="st-drifty__nav-row">
            <ScreenTimeSegmented options={calModeOptions} value={calMode} onChange={setCalMode} />
            {calMode === 'week' && <span className="st-drifty__date cn-numeric">{dateCaption}</span>}
            {!detailsOpen && (
              <button
                type="button"
                className="st-pill-btn"
                style={{ height: 26, padding: '0 8px', fontSize: 11.5 }}
                onClick={() => setDetailsOpen(true)}
              >
                <ChevronsLeft size={13} />
                <span>{isZh ? '明细' : 'Details'}</span>
              </button>
            )}
          </div>
        </header>

        {/* 次行：三态颜色圆点筛选胶囊 + 铅笔改规则 | 紧凑/全天 + 生产力/类别 + 缩放 */}
        <div className="st-drifty__subbar">
          <div className="st-drifty__filters">
            {(['focus', 'neutral', 'distract'] as const).map((grp) => {
              const active = activeGroups.has(grp);
              const label =
                grp === 'focus'
                  ? isZh
                    ? '专注'
                    : 'Focus'
                  : grp === 'neutral'
                    ? isZh
                      ? '中性'
                      : 'Neutral'
                    : isZh
                      ? '分心'
                      : 'Distract';
              return (
                <button
                  key={grp}
                  type="button"
                  className={`st-drifty__filter-chip${active ? ' is-on' : ''}`}
                  onClick={() => toggleGroupFilter(grp)}
                >
                  <span className="st-drifty__dots" aria-hidden="true">
                    {DRIFTY_FILTER_DOTS[grp].map((c, idx) => (
                      <i key={idx} style={{ background: c }} />
                    ))}
                  </span>
                  <span>{label}</span>
                </button>
              );
            })}
            <button
              type="button"
              className="st-icon-btn"
              style={{ width: 25, height: 25 }}
              data-tip={isZh ? '编辑分类与规则' : 'Edit categories & rules'}
              onClick={() => st.setTab('rules')}
            >
              <Pencil size={12} />
            </button>
          </div>

          <div className="st-drifty__controls">
            <ScreenTimeSegmented
              options={scopeOptions}
              value={hourScope}
              onChange={handleScopeChange}
            />
            <ScreenTimeSegmented
              options={colorModeOptions}
              value={colorMode}
              onChange={setColorMode}
            />
            {calMode === 'day' && (
              <Select
                size="sm"
                className="cn-numeric"
                style={{ height: 27, minWidth: 68 }}
                value={String(zoomPct)}
                ariaLabel="Zoom"
                onChange={(v) => handleZoomChange(Number(v))}
                options={DRIFTY_ZOOM_STEPS.map((z) => ({ value: String(z), label: `${z}%` }))}
              />
            )}
          </div>
        </div>

        {/* 主视图舞台：日（二维小时×分钟矩阵 + 比例对齐无彩条活动卡） / 周（7 列纵向矩阵） */}
        {calMode === 'day' ? (
          <div className="st-drifty__board-wrap">
            {/* 列头：左侧 :00..:50 分钟刻度 | 右侧「活动记录」 */}
            <div className="st-drifty__colhead">
              <div className="st-drifty__min-axis cn-numeric">
                <span>:00</span>
                <span>:10</span>
                <span>:20</span>
                <span>:30</span>
                <span>:40</span>
                <span>:50</span>
              </div>
              <div className="st-drifty__log-head">
                <span>{isZh ? '活动记录' : 'Activity'}</span>
                {placedCards.length > 0 && (
                  <span className="st-drifty__log-count cn-numeric">{placedCards.length}</span>
                )}
              </div>
            </div>

            {/* 视口铺满滚动二维画布 */}
            <div
              ref={matrixScrollRef}
              className="st-drifty__scroll"
              onScroll={(e) => {
                if (rowHeight > 0) {
                  viewedOffsetHoursRef.current = e.currentTarget.scrollTop / rowHeight;
                }
                setHoveredBlock(null);
                setHoveredCard(null);
              }}
            >
              <div
                className="st-drifty__grid-body"
                style={{ height: effectiveCanvasHeight }}
              >
                {/* 左侧可见时刻列 */}
                <div className="st-drifty__hours-col cn-numeric">
                  {visibleHours.hours.map((h) => (
                    <div
                      key={h}
                      className={`st-drifty__hour-label${isToday && h === nowHour ? ' is-now' : ''}`}
                      style={{ height: rowHeight }}
                    >
                      {isZh ? `${h}时` : `${String(h).padStart(2, '0')}:00`}
                    </div>
                  ))}
                </div>

                {/* 中央二维莫兰迪色块画布 */}
                <div
                  className="st-drifty__canvas"
                  style={{ height: gridHeight }}
                  onMouseLeave={() => setHoveredBlock(null)}
                >
                  {/* 水平小时分隔底纹 */}
                  {visibleHours.hours.map((h, idx) => (
                    <div
                      key={h}
                      className="st-drifty__row-bg"
                      style={{ top: idx * rowHeight, height: rowHeight }}
                    />
                  ))}

                  {/* 5 条 10 分钟竖向淡参考线 */}
                  {[1, 2, 3, 4, 5].map((i) => (
                    <span
                      key={i}
                      className="st-drifty__col-guide"
                      style={{ left: `${(i / 6) * 100}%` }}
                    />
                  ))}

                  {/* 精准切片会话块 */}
                  {visibleBlocks.map((b) => {
                    const rowIdx = b.hour - visibleHours.startHour;
                    const dimmed =
                      activeHighlightIds !== null && !activeHighlightIds.has(b.sessionId);
                    const lit =
                      activeHighlightIds !== null && activeHighlightIds.has(b.sessionId);
                    return (
                      <div
                        key={b.id}
                        className={`st-drifty__block${dimmed ? ' is-dim' : ''}${lit ? ' is-lit' : ''}`}
                        style={{
                          top: rowIdx * rowHeight + 2,
                          height: Math.max(10, rowHeight - 4),
                          left: `${b.leftPct}%`,
                          width: `${b.widthPct}%`,
                          background: b.color,
                        }}
                        onMouseMove={(e) =>
                          setHoveredBlock({ block: b, x: e.clientX, y: e.clientY })
                        }
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedCard(null);
                          setHighlightSessionIds((cur) =>
                            cur?.has(b.sessionId) ? null : new Set([b.sessionId]),
                          );
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          setCtxMenu({ x: e.clientX, y: e.clientY, session: b.session });
                        }}
                      />
                    );
                  })}

                  {/* 今日当前分钟实时标记线 */}
                  {nowInsideVisible && (
                    <div
                      className="st-drifty__now-pin"
                      style={{
                        top: (nowHour - visibleHours.startHour) * rowHeight,
                        height: rowHeight,
                        left: `${nowMinPct}%`,
                      }}
                      aria-hidden="true"
                    />
                  )}
                </div>

                {/* 右侧全新无彩条比例锚定「活动记录」卡片流 */}
                <div
                  className="st-drifty__log-col"
                  style={{ height: effectiveCanvasHeight }}
                  onMouseLeave={() => {
                    setHoveredCard(null);
                    setHighlightSessionIds(null);
                  }}
                >
                  {placedCards.map((card) => {
                    const { strip } = card;
                    const iconSrc = assetUrl(strip.iconRelPath);
                    const isSelected = selectedCard?.card.id === card.id;
                    const isActive =
                      isSelected ||
                      (activeHighlightIds !== null &&
                        card.sessionIds.some((id) => activeHighlightIds.has(id)));
                    const textH = Math.max(18, card.height - card.contentOffset);
                    const isCompact = textH < 44;
                    const showMeta = textH >= 46;
                    const showSubChips = textH >= 80 && card.subItems.length > 1;
                    const titleClamp = textH >= 64 ? 2 : 1;

                    return (
                      <button
                        key={card.id}
                        type="button"
                        className={[
                          'st-drifty__card',
                          isCompact ? 'is-compact' : 'is-roomy',
                          card.borrowing ? 'is-borrowing' : '',
                          isActive ? 'is-active' : '',
                          isSelected ? 'is-selected' : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                        style={
                          {
                            top: card.top,
                            height: card.height,
                            paddingTop:
                              card.contentOffset > 0
                                ? (isCompact ? 3 : 6) + card.contentOffset
                                : undefined,
                            '--entry-tone': strip.color,
                          } as React.CSSProperties
                        }
                        onMouseEnter={(e) => {
                          setHighlightSessionIds(new Set(card.sessionIds));
                          setHoveredCard({ card, x: e.clientX, y: e.clientY });
                        }}
                        onMouseMove={(e) => {
                          setHoveredCard({ card, x: e.clientX, y: e.clientY });
                        }}
                        onMouseLeave={() => {
                          setHoveredCard(null);
                          setHighlightSessionIds(null);
                        }}
                        onClick={(e) => {
                          e.stopPropagation();
                          setCtxMenu(null);
                          setHoveredCard(null);
                          const rect = e.currentTarget.getBoundingClientRect();
                          setSelectedCard((cur) =>
                            cur?.card.id === card.id
                              ? null
                              : { card, x: rect.left, y: rect.top },
                          );
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          setSelectedCard(null);
                          setCtxMenu({ x: e.clientX, y: e.clientY, session: strip.primarySession });
                        }}
                      >
                        <div className="st-drifty__card-row">
                          <span
                            className="st-drifty__card-ico"
                            style={{
                              background: iconSrc
                                ? undefined
                                : strip.appColor || fallbackColorForName(strip.title),
                              color: iconSrc ? undefined : '#fff',
                            }}
                          >
                            {iconSrc ? (
                              <img src={iconSrc} alt="" decoding="async" />
                            ) : (
                              <span>{strip.title.slice(0, 1).toUpperCase()}</span>
                            )}
                          </span>

                          <span
                            className="st-drifty__card-title st-sensitive"
                            style={
                              titleClamp > 1
                                ? {
                                    display: '-webkit-box',
                                    WebkitLineClamp: titleClamp,
                                    WebkitBoxOrient: 'vertical',
                                    whiteSpace: 'normal',
                                  }
                                : undefined
                            }
                          >
                            {strip.title}
                          </span>

                          <span className="st-drifty__card-right">
                            {strip.primarySession.source === 'manual' && (
                              <span
                                className="st-manual-src-pill is-xs"
                                title={
                                  isZh
                                    ? `来源：手动补充（分类：${formatManualCategoryLabel(strip.primarySession.manualTag, strip.primarySession.stage, true)}）`
                                    : 'Source: Manual'
                                }
                              >
                                {isZh ? '手动' : 'Manual'}
                              </span>
                            )}
                            {card.foldedCount > 0 && (
                              <span className="st-drifty__card-more cn-numeric">
                                +{card.foldedCount}
                              </span>
                            )}
                            {!showMeta && (
                              <span
                                className="st-drifty__card-dot"
                                style={{ background: strip.color }}
                                aria-hidden="true"
                              />
                            )}
                            <span className="st-drifty__card-dur cn-numeric">
                              {formatDurationLong(card.totalDurationMs, i18n.language)}
                            </span>
                          </span>
                        </div>

                        {showMeta && (
                          <div className="st-drifty__card-meta cn-numeric">
                            <span
                              className="st-drifty__card-dot"
                              style={{ background: strip.color }}
                              aria-hidden="true"
                            />
                            <span className="st-drifty__card-cat">
                              {isZh ? strip.categoryLabelZh : strip.categoryLabelEn}
                            </span>
                            <span className="st-drifty__card-sep">·</span>
                            <span>
                              {formatClock(card.strips[0]!.startMs)}–
                              {formatClock(card.strips[card.strips.length - 1]!.endMs)}
                            </span>
                          </div>
                        )}

                        {showSubChips && (
                          <div className="st-drifty__card-chips">
                            {card.subItems.slice(1, 3).map((sub) => (
                              <span key={sub.key} className="st-drifty__card-chip">
                                <span className="cn-truncate st-sensitive">{sub.title}</span>
                                <span className="cn-numeric" style={{ opacity: 0.72 }}>
                                  {formatDurationLong(sub.durationMs, i18n.language)}
                                </span>
                              </span>
                            ))}
                          </div>
                        )}
                      </button>
                    );
                  })}

                  {placedCards.length === 0 && (
                    <div className="st-drifty__lane-empty">
                      {isZh ? '该时段暂无活动记录' : 'No recorded activities'}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        ) : (
          /* 周模式：带左侧时刻轴的 Mon–Sun 7 列铺满纵向矩阵（同样适配紧凑/全天裁剪） */
          <div className="st-drifty__week-wrap">
            <div className="st-drifty__week-head-row">
              <div className="st-drifty__week-gutter" />
              <div className="st-drifty__week-days">
                {weekDays.map((dk, idx) => {
                  const q = weekDayQueries[idx]?.data;
                  const [y, m, d] = dk.split('-').map(Number);
                  const dt = new Date(y || 2026, (m || 1) - 1, d || 1);
                  const wd = dt.toLocaleDateString(i18n.language, { weekday: 'short' });
                  const dayActiveMs = q?.totals.activeMs ?? 0;
                  const isSelectedDay = dk === st.dayKey;
                  const isDayToday = dk === todayKey;
                  return (
                    <button
                      key={dk}
                      type="button"
                      className={`st-drifty__wcol-head${isSelectedDay ? ' is-selected' : ''}${isDayToday ? ' is-today' : ''}`}
                      onClick={() => {
                        st.setDayKey(dk);
                        setCalMode('day');
                      }}
                    >
                      <span>{wd}</span>
                      <strong className="cn-numeric">{d}</strong>
                      <span className="st-drifty__wcol-dur cn-numeric">
                        {dayActiveMs > 0 ? formatDurationLong(dayActiveMs, i18n.language) : '—'}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="st-drifty__week-body">
              <div className="st-drifty__week-axis cn-numeric">
                {weekVisibleHours.hours.map((h) => (
                  <div key={h} className="st-drifty__week-axis-lbl">
                    {isZh ? `${h}时` : `${String(h).padStart(2, '0')}:00`}
                  </div>
                ))}
              </div>

              <div className="st-drifty__week-cols">
                {weekDays.map((dk, idx) => {
                  const dayBlocks = weekDayBlocks[idx] ?? [];
                  const isSelectedDay = dk === st.dayKey;
                  const isDayToday = dk === todayKey;
                  const spanMin = weekVisibleHours.hours.length * 60;
                  const startMinBase = weekVisibleHours.startHour * 60;
                  const nowMinAbs = nowDate.getHours() * 60 + nowDate.getMinutes();
                  const showNowLine =
                    isDayToday && nowMinAbs >= startMinBase && nowMinAbs <= startMinBase + spanMin;

                  return (
                    <div
                      key={dk}
                      className={`st-drifty__wcol-canvas${isSelectedDay ? ' is-selected' : ''}`}
                      onClick={() => {
                        st.setDayKey(dk);
                        setCalMode('day');
                      }}
                    >
                      {weekVisibleHours.hours.map((h, hIdx) => (
                        <span
                          key={h}
                          className="st-drifty__wrow-line"
                          style={{ top: `${(hIdx / weekVisibleHours.hours.length) * 100}%` }}
                        />
                      ))}

                      {dayBlocks.map((b) => {
                        const absStart = b.hour * 60 + b.startMin;
                        const absEnd = b.hour * 60 + b.endMin;
                        if (absEnd <= startMinBase || absStart >= startMinBase + spanMin) {
                          return null;
                        }
                        const clampedStart = Math.max(startMinBase, absStart);
                        const clampedEnd = Math.min(startMinBase + spanMin, absEnd);
                        const topPct = ((clampedStart - startMinBase) / spanMin) * 100;
                        const hPct = Math.max(0.9, ((clampedEnd - clampedStart) / spanMin) * 100);
                        return (
                          <span
                            key={b.id}
                            className="st-drifty__wblk"
                            style={{ top: `${topPct}%`, height: `${hPct}%`, background: b.color }}
                            onMouseMove={(e) =>
                              setHoveredBlock({ block: b, x: e.clientX, y: e.clientY })
                            }
                            onMouseLeave={() => setHoveredBlock(null)}
                          />
                        );
                      })}

                      {showNowLine && (
                        <span
                          className="st-drifty__wnow"
                          style={{ top: `${((nowMinAbs - startMinBase) / spanMin) * 100}%` }}
                          aria-hidden="true"
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* 右侧可折叠「» 明细」检查器面板（内部独立滚动，与左区齐底） */}
      {detailsOpen && (
        <aside className="st-drifty__details">
          <div className="st-drifty__details-head">
            <button
              type="button"
              className="st-drifty__collapse-btn"
              onClick={() => setDetailsOpen(false)}
            >
              <ChevronsRight size={14} />
              <span>{isZh ? '明细' : 'Details'}</span>
            </button>
          </div>

          <div className="st-drifty__details-body">
            {/* 1. 生产力圆环 */}
            <section className="st-drifty__sec">
              <div className="st-drifty__sec-head">
                <span>{isZh ? '生产力' : 'Productivity'}</span>
                <strong className="cn-numeric">
                  {formatDurationLong(inspectorMetrics.recordedMs, i18n.language)}
                </strong>
              </div>
              <div className="st-drifty__donut-row">
                <ProductivityDonut
                  focusMs={inspectorMetrics.focusMs}
                  neutralMs={inspectorMetrics.neutralMs}
                  distractMs={inspectorMetrics.distractMs}
                  focusPct={inspectorMetrics.focusPct}
                />
                <div className="st-drifty__donut-legend">
                  {inspectorMetrics.focusMs > 0 && (
                    <div className="st-drifty__leg-row">
                      <span className="st-legend-dot" style={{ background: '#3d7d5e' }} />
                      <span>{isZh ? '专注' : 'Focus'}</span>
                      <strong className="cn-numeric">
                        {formatDurationLong(inspectorMetrics.focusMs, i18n.language)}
                      </strong>
                    </div>
                  )}
                  {inspectorMetrics.distractMs > 0 && (
                    <div className="st-drifty__leg-row">
                      <span className="st-legend-dot" style={{ background: '#9c3d35' }} />
                      <span>{isZh ? '分心' : 'Distract'}</span>
                      <strong className="cn-numeric">
                        {formatDurationLong(inspectorMetrics.distractMs, i18n.language)}
                      </strong>
                    </div>
                  )}
                  {inspectorMetrics.neutralMs > 0 && (
                    <div className="st-drifty__leg-row">
                      <span className="st-legend-dot" style={{ background: '#8a8e94' }} />
                      <span>{isZh ? '中性' : 'Neutral'}</span>
                      <strong className="cn-numeric">
                        {formatDurationLong(inspectorMetrics.neutralMs, i18n.language)}
                      </strong>
                    </div>
                  )}
                  {inspectorMetrics.recordedMs === 0 && (
                    <span style={{ fontSize: 11.5, color: 'var(--st-ink-3)' }}>
                      {isZh ? '暂无记录' : 'No data'}
                    </span>
                  )}
                </div>
              </div>
            </section>

            {/* 2. 类别堆叠横条 + 细分列表 */}
            <section className="st-drifty__sec">
              <div className="st-drifty__sec-head">
                <span>{isZh ? '类别' : 'Categories'}</span>
                <strong className="cn-numeric">
                  {formatDurationLong(inspectorMetrics.recordedMs, i18n.language)}
                </strong>
              </div>
              <div className="st-today-bar__track" style={{ height: 11, borderRadius: 4 }}>
                {inspectorMetrics.categories.map((cat) => {
                  const pct =
                    inspectorMetrics.recordedMs > 0
                      ? (cat.durationMs / inspectorMetrics.recordedMs) * 100
                      : 0;
                  return pct > 0 ? (
                    <span
                      key={cat.key}
                      className="st-today-bar__seg"
                      style={{ width: `${pct}%`, background: cat.color, borderRadius: 0 }}
                    />
                  ) : null;
                })}
              </div>
              <div className="st-drifty__cat-list">
                {inspectorMetrics.categories.map((cat) => (
                  <div key={cat.key} className="st-drifty__leg-row">
                    <span className="st-legend-dot" style={{ background: cat.color }} />
                    <span className="cn-truncate">{isZh ? cat.labelZh : cat.labelEn}</span>
                    <strong className="cn-numeric">
                      {formatDurationLong(cat.durationMs, i18n.language)}
                    </strong>
                  </div>
                ))}
              </div>
            </section>

            {/* 3. 2×2 精简指标格 */}
            <section className="st-drifty__sec st-drifty__stat-grid">
              <div className="st-drifty__stat-cell">
                <span className="st-drifty__stat-k">{isZh ? '已记录' : 'Recorded'}</span>
                <strong className="st-drifty__stat-v cn-numeric">
                  <AnimatedValue value={formatDurationLong(inspectorMetrics.recordedMs, i18n.language)} />
                </strong>
                <span className="st-drifty__stat-s cn-numeric">
                  {inspectorMetrics.activeSpanHours > 0
                    ? isZh
                      ? `活跃 ${inspectorMetrics.activeSpanHours}小时`
                      : `Span ${inspectorMetrics.activeSpanHours}h`
                    : '—'}
                </span>
              </div>

              <div className="st-drifty__stat-cell">
                <span className="st-drifty__stat-k">{isZh ? '最长连续专注' : 'Longest Focus'}</span>
                <strong className="st-drifty__stat-v cn-numeric">
                  <AnimatedValue
                    value={
                      inspectorMetrics.longestFocusMs > 0
                        ? formatDurationLong(inspectorMetrics.longestFocusMs, i18n.language)
                        : '—'
                    }
                  />
                </strong>
                <span className="st-drifty__stat-s">
                  {inspectorMetrics.longestFocusMs > 0
                    ? isZh
                      ? '单次深度心流'
                      : 'Best focus streak'
                    : isZh
                      ? '未记录专注时间'
                      : 'No focus yet'}
                </span>
              </div>

              <div className="st-drifty__stat-cell">
                <span className="st-drifty__stat-k">{isZh ? '活动' : 'Activities'}</span>
                <strong className="st-drifty__stat-v cn-numeric">
                  <AnimatedValue value={String(inspectorMetrics.activityCount)} />
                </strong>
                <span className="st-drifty__stat-s cn-numeric">
                  {inspectorMetrics.avgActivityMs > 0
                    ? isZh
                      ? `平均 ${formatDurationLong(inspectorMetrics.avgActivityMs, i18n.language)}`
                      : `Avg ${formatDurationLong(inspectorMetrics.avgActivityMs, i18n.language)}`
                    : '—'}
                </span>
              </div>

              <div className="st-drifty__stat-cell">
                <span className="st-drifty__stat-k">{isZh ? '专注' : 'Focus'}</span>
                <strong className="st-drifty__stat-v cn-numeric">
                  <AnimatedValue value={`${inspectorMetrics.focusPct}%`} variant="pop" />
                </strong>
                <span className="st-drifty__stat-s">
                  {isZh ? '活跃时段平均分' : 'Active avg score'}
                </span>
              </div>
            </section>

            {/* 4. 应用与域名耗时榜 */}
            <section className="st-drifty__sec">
              <div className="st-drifty__sec-head">
                <span>{isZh ? '应用' : 'Apps'}</span>
                <strong className="cn-numeric">
                  {formatDurationLong(inspectorMetrics.recordedMs, i18n.language)}
                </strong>
              </div>
              <div className="st-drifty__app-list">
                {inspectorMetrics.apps.map((app) => {
                  const iconSrc = assetUrl(app.iconRelPath);
                  return (
                    <button
                      key={app.key}
                      type="button"
                      className="st-drifty__app-row"
                      onClick={() => {
                        if (app.appId !== null) onSelectApp?.(app.appId);
                      }}
                    >
                      <span
                        className="st-drifty__card-ico"
                        style={{
                          width: 18,
                          height: 18,
                          background: iconSrc
                            ? undefined
                            : app.fallbackColor || fallbackColorForName(app.label),
                          color: iconSrc ? undefined : '#fff',
                        }}
                      >
                        {iconSrc ? (
                          <img src={iconSrc} alt="" decoding="async" />
                        ) : (
                          <span>{app.label.slice(0, 1).toUpperCase()}</span>
                        )}
                      </span>
                      <span className="cn-truncate st-sensitive" style={{ flex: 1, textAlign: 'left' }}>
                        {app.label}
                      </span>
                      <strong className="cn-numeric" style={{ whiteSpace: 'nowrap' }}>
                        {formatDurationLong(app.durationMs, i18n.language)}
                      </strong>
                    </button>
                  );
                })}
              </div>
            </section>
          </div>
        </aside>
      )}

      {/* 悬浮矩阵块详情浮卡（Portal 到 body，冷启动 140ms 意图延迟 + 热窗口瞬切） */}
      {hoverTipReady &&
        hoveredBlock &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="st-drifty__tooltip"
            data-instant={hoverTipWarm ? 'true' : undefined}
            style={{
              left: Math.min(hoveredBlock.x + 14, window.innerWidth - 268),
              top: Math.max(12, hoveredBlock.y - 76),
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span className="st-legend-dot" style={{ background: hoveredBlock.block.color }} />
              <strong className="cn-truncate st-sensitive" style={{ fontSize: 12 }}>
                {hoveredBlock.block.session.domain || hoveredBlock.block.session.appName}
              </strong>
              <span className="cn-numeric" style={{ marginLeft: 'auto', fontSize: 11, color: 'var(--st-ink-3)' }}>
                {formatDurationLong(hoveredBlock.block.session.durationMs, i18n.language)}
              </span>
            </div>
            {hoveredBlock.block.session.subwindowName && (
              <div className="cn-truncate st-sensitive" style={{ fontSize: 11, color: 'var(--st-ink-2)' }}>
                {hoveredBlock.block.session.subwindowName}
              </div>
            )}
            <div className="cn-numeric" style={{ fontSize: 10.5, color: 'var(--st-ink-3)' }}>
              {formatClock(hoveredBlock.block.session.startMs)} –{' '}
              {formatClock(hoveredBlock.block.session.endMs)} ·{' '}
              {isZh ? hoveredBlock.block.categoryLabelZh : hoveredBlock.block.categoryLabelEn}
            </div>
          </div>,
          document.body,
        )}

      {/* 悬浮活动卡片摘要浮卡（含折叠短活动时自动展示细项） */}
      {hoverTipReady &&
        hoveredCard &&
        !selectedCard &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="st-drifty__tooltip"
            data-instant={hoverTipWarm ? 'true' : undefined}
            style={{
              left: Math.max(12, Math.min(hoveredCard.x - 270, window.innerWidth - 278)),
              top: Math.max(12, Math.min(hoveredCard.y - 24, window.innerHeight - 190)),
              width: 262,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span
                className="st-legend-dot"
                style={{ background: hoveredCard.card.strip.color }}
              />
              <strong className="cn-truncate st-sensitive" style={{ fontSize: 12 }}>
                {hoveredCard.card.strip.title}
              </strong>
              <span className="cn-numeric" style={{ marginLeft: 'auto', fontSize: 11, color: 'var(--st-ink-2)' }}>
                {formatDurationLong(hoveredCard.card.totalDurationMs, i18n.language)}
              </span>
            </div>
            <div className="cn-numeric" style={{ fontSize: 10.5, color: 'var(--st-ink-3)' }}>
              {formatClock(hoveredCard.card.strips[0]!.startMs)} –{' '}
              {formatClock(hoveredCard.card.strips[hoveredCard.card.strips.length - 1]!.endMs)} ·{' '}
              {isZh ? hoveredCard.card.strip.categoryLabelZh : hoveredCard.card.strip.categoryLabelEn}
            </div>
            {hoveredCard.card.subItems.length > 1 && (
              <div className="st-drifty__tip-subs">
                {hoveredCard.card.subItems.slice(0, 5).map((sub) => (
                  <div key={sub.key} className="st-drifty__tip-sub">
                    <span className="st-legend-dot" style={{ background: sub.color }} />
                    <span className="cn-truncate st-sensitive" style={{ flex: 1 }}>
                      {sub.title}
                    </span>
                    <span className="cn-numeric" style={{ color: 'var(--st-ink-3)' }}>
                      {formatDurationLong(sub.durationMs, i18n.language)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>,
          document.body,
        )}

      {/* 点击活动卡片弹出的详情浮卡（Portal 到 body，动态锚点原点 + 可打断 CSS transition） */}
      {cardPopPresence.mounted &&
        shownSelectedCard &&
        typeof document !== 'undefined' &&
        (() => {
          const popLeft = Math.max(14, Math.min(shownSelectedCard.x - 304, window.innerWidth - 314));
          const popTop = Math.max(14, Math.min(shownSelectedCard.y, window.innerHeight - 310));
          const originX = shownSelectedCard.x < popLeft + 146 ? 'left' : 'right';
          const originY = `${Math.max(12, Math.min(240, Math.round(shownSelectedCard.y - popTop + 16)))}px`;
          return createPortal(
            <div
              className="st-drifty__popover cn-glass-thick"
              data-state={cardPopPresence.state}
              style={{
                left: popLeft,
                top: popTop,
                transformOrigin: `${originX} ${originY}`,
              }}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="st-drifty__pop-head">
                <span
                  className="st-drifty__card-ico"
                  style={{
                    width: 22,
                    height: 22,
                    borderRadius: 6,
                    background: assetUrl(shownSelectedCard.card.strip.iconRelPath)
                      ? undefined
                      : shownSelectedCard.card.strip.appColor ||
                        fallbackColorForName(shownSelectedCard.card.strip.title),
                    color: '#fff',
                  }}
                >
                  {assetUrl(shownSelectedCard.card.strip.iconRelPath) ? (
                    <img src={assetUrl(shownSelectedCard.card.strip.iconRelPath)!} alt="" decoding="async" />
                  ) : (
                    <span>{shownSelectedCard.card.strip.title.slice(0, 1).toUpperCase()}</span>
                  )}
                </span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="cn-truncate st-sensitive" style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--st-ink)' }}>
                    {shownSelectedCard.card.strip.title}
                  </div>
                  <div className="cn-numeric" style={{ fontSize: 11, color: 'var(--st-ink-3)' }}>
                    {formatClock(shownSelectedCard.card.strips[0]!.startMs)} –{' '}
                    {formatClock(shownSelectedCard.card.strips[shownSelectedCard.card.strips.length - 1]!.endMs)} ·{' '}
                    {formatDurationLong(shownSelectedCard.card.totalDurationMs, i18n.language)}
                  </div>
                </div>
                <button
                  type="button"
                  className="st-icon-btn"
                  style={{ width: 22, height: 22 }}
                  aria-label={t('common.close')}
                  onClick={() => setSelectedCard(null)}
                >
                  <X size={13} />
                </button>
              </div>

              {shownSelectedCard.card.subItems.length > 1 && (
                <div className="st-drifty__pop-sec">
                  <div className="st-drifty__pop-label">
                    {isZh
                      ? `合并的活动明细 (${shownSelectedCard.card.subItems.length})`
                      : `Included activities (${shownSelectedCard.card.subItems.length})`}
                  </div>
                  <div className="st-drifty__pop-subs">
                    {shownSelectedCard.card.subItems.map((sub) => {
                      const subIcon = assetUrl(sub.iconRelPath);
                      return (
                        <div key={sub.key} className="st-drifty__pop-sub-row">
                          <span
                            className="st-drifty__card-ico"
                            style={{
                              width: 16,
                              height: 16,
                              borderRadius: 4,
                              background: subIcon
                                ? undefined
                                : sub.appColor || fallbackColorForName(sub.title),
                              color: '#fff',
                            }}
                          >
                            {subIcon ? (
                              <img src={subIcon} alt="" decoding="async" />
                            ) : (
                              <span>{sub.title.slice(0, 1).toUpperCase()}</span>
                            )}
                          </span>
                          <span className="cn-truncate st-sensitive" style={{ flex: 1 }}>
                            {sub.title}
                          </span>
                          <strong className="cn-numeric">
                            {formatDurationLong(sub.durationMs, i18n.language)}
                          </strong>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="st-drifty__pop-sec">
                <div className="st-drifty__pop-label">
                  {isZh ? '归类并保存规则' : 'Classify & save rule'}
                </div>
                <div className="st-drifty__pop-stages">
                  {(['flow', 'create', 'browse', 'distract'] as ScreenStage[]).map((sg) => {
                    const isCurrent = shownSelectedCard.card.strip.primarySession.stage === sg;
                    return (
                      <button
                        key={sg}
                        type="button"
                        className={`st-drifty__pop-stage${isCurrent ? ' is-cur' : ''}`}
                        onClick={() =>
                          void classifyAndSaveRule(shownSelectedCard.card.strip.primarySession, sg)
                        }
                      >
                        <span className="st-legend-dot" style={{ background: stageColorVar(sg) }} />
                        <span>{t(`screenTime.stages.${sg}`)}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {shownSelectedCard.card.strip.primarySession.source === 'manual' && (
                <div className="st-drifty__pop-foot" style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <span className="st-manual-src-pill">
                    {isZh ? '来源：手动' : 'Manual'}
                  </span>
                  <span style={{ fontSize: 11.5, color: 'var(--st-text-2)', flex: 1 }}>
                    {formatManualCategoryLabel(
                      shownSelectedCard.card.strip.primarySession.manualTag,
                      shownSelectedCard.card.strip.primarySession.stage,
                      isZh,
                    )}
                  </span>
                  <button
                    type="button"
                    className="st-pill-btn"
                    style={{ height: 26, fontSize: 11.5 }}
                    onClick={() => {
                      const target = shownSelectedCard.card.strip.primarySession;
                      setSelectedCard(null);
                      st.openManualEdit(target);
                    }}
                  >
                    {isZh ? '编辑' : 'Edit'}
                  </button>
                  <button
                    type="button"
                    className="st-pill-btn"
                    style={{ height: 26, fontSize: 11.5, color: 'var(--cn-danger, #ff3b30)' }}
                    onClick={async () => {
                      try {
                        await screenRecord.deleteManualSessions([shownSelectedCard.card.strip.primarySession.id]);
                        setSelectedCard(null);
                        notify.success(isZh ? '已删除该手动记录' : 'Manual entry deleted');
                      } catch (err) {
                        notify.error(err);
                      }
                    }}
                  >
                    {isZh ? '删除' : 'Delete'}
                  </button>
                </div>
              )}

              {onSelectApp && shownSelectedCard.card.strip.primarySession.appId !== null && (
                <div className="st-drifty__pop-foot">
                  <button
                    type="button"
                    className="st-pill-btn"
                    style={{ width: '100%', justifyContent: 'center', height: 28, fontSize: 11.5 }}
                    onClick={() => {
                      const appId = shownSelectedCard.card.strip.primarySession.appId;
                      setSelectedCard(null);
                      if (appId !== null) onSelectApp(appId);
                    }}
                  >
                    <span>{isZh ? '查看应用详情' : 'View App Details'}</span>
                    <ArrowUpRight size={13} />
                  </button>
                </div>
              )}
            </div>,
            document.body,
          );
        })()}

      {/* 右键「归类并建规则」菜单（Portal 到 body，动态翻转原点 + 可打断 CSS transition） */}
      {ctxMenuPresence.mounted &&
        shownCtxMenu &&
        typeof document !== 'undefined' &&
        (() => {
          const flipX = shownCtxMenu.x + 210 > window.innerWidth;
          const flipY = shownCtxMenu.y + 190 > window.innerHeight;
          const menuLeft = flipX ? Math.max(8, shownCtxMenu.x - 210) : shownCtxMenu.x;
          const menuTop = flipY ? Math.max(8, shownCtxMenu.y - 190) : shownCtxMenu.y;
          return createPortal(
            <div
              className="st-ctx-menu cn-glass-thick"
              data-state={ctxMenuPresence.state}
              style={{
                left: menuLeft,
                top: menuTop,
                transformOrigin: `${flipY ? 'bottom' : 'top'} ${flipX ? 'right' : 'left'}`,
              }}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="st-ctx-menu__title">
                {isZh ? '归类并建规则' : 'Classify & save rule'}
              </div>
              {(['flow', 'create', 'browse', 'distract'] as ScreenStage[]).map((sg) => (
                <button
                  key={sg}
                  type="button"
                  className="st-nav-item"
                  style={{ height: 28, fontSize: 12 }}
                  onClick={() => void classifyAndSaveRule(shownCtxMenu.session, sg)}
                >
                  <span className="st-legend-dot" style={{ background: stageColorVar(sg) }} />
                  <span>{t(`screenTime.stages.${sg}`)}</span>
                </button>
              ))}
              {shownCtxMenu.session.source === 'manual' && (
                <>
                  <button
                    type="button"
                    className="st-nav-item"
                    style={{ height: 28, fontSize: 12, marginTop: 4 }}
                    onClick={() => {
                      const target = shownCtxMenu.session;
                      setCtxMenu(null);
                      st.openManualEdit(target);
                    }}
                  >
                    <span>{isZh ? '编辑这条手动记录' : 'Edit manual entry'}</span>
                  </button>
                  <button
                    type="button"
                    className="st-nav-item"
                    style={{ height: 28, fontSize: 12, color: 'var(--cn-danger, #ff3b30)' }}
                    onClick={async () => {
                      try {
                        await screenRecord.deleteManualSessions([shownCtxMenu.session.id]);
                        setCtxMenu(null);
                        notify.success(isZh ? '已删除该手动记录' : 'Manual entry deleted');
                      } catch (err) {
                        notify.error(err);
                      }
                    }}
                  >
                    <span>{isZh ? '删除这条手动补充' : 'Delete manual entry'}</span>
                  </button>
                </>
              )}
            </div>,
            document.body,
          );
        })()}

      {/* 分享战报弹窗（Portal 到 body，避免被 .cn-recede-root 退场模糊） */}
      {shareOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <div className="st-modal-backdrop" onClick={() => setShareOpen(false)}>
            <div
              ref={shareDialogRef}
              className="st-modal"
              role="dialog"
              aria-modal="true"
              style={{ width: 410 }}
              onClick={(e) => e.stopPropagation()}
            >
              <div
                style={{
                  borderRadius: 14,
                  padding: 20,
                  background: 'linear-gradient(145deg, #1b1d24, #26312d)',
                  color: '#fff',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 12,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, opacity: 0.72 }}>
                  <span>ClipFlow · {isZh ? '日历专注战报' : 'Focus Calendar'}</span>
                  <span className="cn-numeric">{st.dayKey}</span>
                </div>
                <div className="cn-numeric" style={{ fontSize: 28, fontWeight: 800, letterSpacing: '-0.02em' }}>
                  {isZh ? '专注了 ' : 'Focused '}
                  {formatDurationLong(inspectorMetrics.focusMs, i18n.language)}
                </div>
                <div style={{ display: 'flex', gap: 16, fontSize: 12.5 }}>
                  <span>
                    {isZh ? '生产力 ' : 'Score '}
                    <strong className="cn-numeric">{inspectorMetrics.focusPct}%</strong>
                  </span>
                  <span>
                    {isZh ? '已记录 ' : 'Recorded '}
                    <strong className="cn-numeric">
                      {formatDurationLong(inspectorMetrics.recordedMs, i18n.language)}
                    </strong>
                  </span>
                </div>
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button type="button" className="st-pill-btn" onClick={() => setShareOpen(false)}>
                  {t('common.close')}
                </button>
                <button
                  type="button"
                  className="st-pill-btn st-pill-btn--primary"
                  onClick={() => void handleCopyShare()}
                >
                  <Copy size={13} />
                  <span>{isZh ? '复制 Markdown 日报' : 'Copy Report'}</span>
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}

function ProductivityDonut({
  focusMs,
  neutralMs,
  distractMs,
  focusPct,
}: {
  focusMs: number;
  neutralMs: number;
  distractMs: number;
  focusPct: number;
}) {
  const total = focusMs + neutralMs + distractMs;
  const r = 34;
  const c = 2 * Math.PI * r;
  const segments =
    total > 0
      ? [
          { ms: focusMs, color: '#3d7d5e' },
          { ms: distractMs, color: '#9c3d35' },
          { ms: neutralMs, color: '#8a8e94' },
        ].filter((s) => s.ms > 0)
      : [];

  let acc = 0;
  return (
    <svg width="86" height="86" viewBox="0 0 86 86" style={{ flex: 'none' }} aria-hidden="true">
      <circle cx="43" cy="43" r={r} fill="none" stroke="var(--st-hover)" strokeWidth="11" />
      <g transform="rotate(-90 43 43)">
        {segments.map((seg, idx) => {
          const frac = seg.ms / total;
          const len = frac * c;
          const gap = segments.length > 1 ? 1.5 : 0;
          const dashOffset = -acc * c;
          acc += frac;
          return (
            <circle
              key={idx}
              cx="43"
              cy="43"
              r={r}
              fill="none"
              stroke={seg.color}
              strokeWidth="11"
              strokeDasharray={`${Math.max(0, len - gap)} ${c}`}
              strokeDashoffset={dashOffset}
            />
          );
        })}
      </g>
      <text
        x="43"
        y="47"
        textAnchor="middle"
        fontSize="15"
        fontWeight="700"
        fill="var(--st-ink)"
        className="cn-numeric"
      >
        {focusPct}%
      </text>
    </svg>
  );
}
