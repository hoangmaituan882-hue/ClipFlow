// 全屏可视化截图时间线（时间轴 → 画面，参考 ScreenMemo 时间线交互与视觉层次）：
// - 顶部吸顶毛玻璃 24 小时应用色堆叠标尺（00–23）：点击平滑定位，滚动自动同步高亮当前视口所在小时
// - 筛选与统计条：全部 / 收藏 / 有备注 + 叠层应用图标下拉（默认全部应用混排）+ 记录时段 / 本机存储与今日占用 / 时段数与排序
// - 按小时分组的自适应缩略图网格：跨应用连续浏览、右键原生菜单、悬停标星、单帧备注行内可读预览、详情定位高亮回跳

import { keepPreviousData, useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  Bot,
  Camera,
  Check,
  ChevronDown,
  FileText,
  Layers,
  Star,
} from 'lucide-react';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { clipboard, screenRecord } from '@/lib/ipc';
import { assetUrl, srThumbUrl } from '@/lib/platform';
import { useSettings, useSettingsStore } from '@/lib/settings';
import type { SrFrameItem } from '@/lib/types';
import { Button } from '@/ui/controls';
import { type NativeItem, popupMenu } from '@/ui/nativeMenu';
import { notify } from '@/ui/overlays';

import { fallbackColorForName, formatBytes, formatClockWithSecs, todayDayKey } from '../format';
import { fmtSize } from '../storage/storageModel';
import { useScreenTime } from '../useScreenTimeState';
import { formatRecordSpan, type FrameHourGroup, groupFramesByHour } from './framesTimelineModel';

type FrameFilter = 'all' | 'starred' | 'noted';
const PAGE_SIZE = 240;
const CARD_MIN_WIDTH = 220;
const GRID_GAP = 12;

type VirtualRow =
  | { kind: 'header'; key: string; hour: number; group: FrameHourGroup; isFirst: boolean }
  | {
      kind: 'cards';
      key: string;
      hour: number;
      items: { frame: SrFrameItem; globalIndex: number }[];
      hasNotes: boolean;
    };

const FrameThumbCard = memo(function FrameThumbCard({
  frame,
  globalIndex,
  isStaleDay,
  isLocated,
  isZh,
  onOpen,
  onToggleStar,
  onContextMenu,
}: {
  frame: SrFrameItem;
  globalIndex: number;
  isStaleDay: boolean;
  isLocated: boolean;
  isZh: boolean;
  onOpen: (index: number) => void;
  onToggleStar: (frame: SrFrameItem, e: React.MouseEvent) => void;
  onContextMenu: (frame: SrFrameItem, index: number, e: React.MouseEvent) => void;
}) {
  const iconSrc = assetUrl(frame.appIcon);
  const thumbSrc = srThumbUrl(frame.id, frame.fileRev, frame.relPath);
  const starred = Boolean(frame.starred);
  const noteText = frame.note?.trim() ?? '';
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [loaded, setLoaded] = useState(false);

  // 虚拟列表上下滚动时，已命中浏览器缓存的缩略图在绘制前直接置为可见，避免反复淡入闪烁
  useLayoutEffect(() => {
    const el = imgRef.current;
    if (el && el.complete && el.naturalWidth > 0) {
      setLoaded(true);
    } else {
      setLoaded(false);
    }
  }, [thumbSrc]);

  return (
    <article
      data-ft-frame-id={frame.id}
      aria-disabled={isStaleDay}
      className={`st-ft-card${isLocated ? ' is-located' : ''}`}
      style={isStaleDay ? { opacity: 0.55, pointerEvents: 'none' } : undefined}
      onClick={() => onOpen(globalIndex)}
      onContextMenu={(e) => onContextMenu(frame, globalIndex, e)}
    >
      <div className="st-ft-card__thumb">
        {thumbSrc && (
          <img
            ref={imgRef}
            src={thumbSrc}
            alt=""
            decoding="async"
            data-loaded={loaded ? 'true' : 'false'}
            className="st-sensitive st-ft-thumb-img"
            onLoad={() => setLoaded(true)}
            onError={() => setLoaded(true)}
          />
        )}
        <button
          type="button"
          className={`st-ft-card__star${starred ? ' is-on' : ''}`}
          aria-label={starred ? (isZh ? '取消收藏' : 'Unstar') : isZh ? '收藏' : 'Star'}
          aria-pressed={starred}
          disabled={isStaleDay}
          onClick={(e) => {
            if (isStaleDay) return;
            onToggleStar(frame, e);
          }}
        >
          <Star size={12} fill={starred ? 'currentColor' : 'none'} />
        </button>
        {noteText && (
          <span className="st-ft-card__note-badge" title={noteText}>
            <FileText size={10} />
          </span>
        )}
      </div>

      <div className="st-ft-card__meta">
        <div className="st-ft-card__row1">
          <span
            className="st-ft-mini-ico"
            style={{
              background: iconSrc ? 'transparent' : frame.appColor || fallbackColorForName(frame.appName),
            }}
          >
            {iconSrc ? <img src={iconSrc} alt="" decoding="async" /> : frame.appName.slice(0, 1).toUpperCase()}
          </span>
          <span className="st-ft-card__app cn-truncate st-sensitive">{frame.appName}</span>
          <time className="st-ft-card__ts cn-numeric">{formatClockWithSecs(frame.tsMs)}</time>
        </div>
        <div className="st-ft-card__sub cn-truncate st-sensitive">
          {frame.subwindowName || frame.domain || frame.appName}
        </div>
        {noteText && (
          <div className="st-ft-card__note cn-truncate" title={noteText}>
            {noteText}
          </div>
        )}
      </div>
    </article>
  );
});

/** 判断当前快照是否仍属于旧日占位数据（防止吞掉跨日定位或对旧日帧执行破坏性操作，B1 / P2-07）。 */
export function isStaleDayFramesSnapshot(
  snapshotDayKey: string | undefined,
  activeDayKey: string,
  isPlaceholderData: boolean,
): boolean {
  return !snapshotDayKey || snapshotDayKey !== activeDayKey || isPlaceholderData;
}

/** 占位期间拦截任何打开灯箱/标星/删除交互，B 日返回后立即恢复（B1 / P2-07）。 */
export function guardStaleFrameAction(isStale: boolean, action: () => void): boolean {
  if (isStale) return false;
  action();
  return true;
}

/** 自动翻页守卫：下一页发生查询失败时暂停自动拉取，避免绕过有限重试无限循环请求（B2 / P2-07）。 */
export function shouldAutoFetchNextFramesPage(opts: {
  isStaleDay: boolean;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  isFetchNextPageError: boolean;
}): boolean {
  return !opts.isStaleDay && opts.hasNextPage && !opts.isFetchingNextPage && !opts.isFetchNextPageError;
}

export interface FramesAutoPagingNextResult {
  isError?: boolean;
}

/**
 * 与当前分页查询键绑定的自动翻页暂停控制器（B2 / P2-07）。
 * 防止 12s 后台刷新或失效重置 TanStack Query 的 fetchDirection 后自动翻页死循环重启；
 * 仅在手动重试成功、查询上下文切换或定位任务取消时解除暂停。
 */
export function createFramesAutoPagingController(onChange?: (pausedContextKey: string | null) => void) {
  let currentContextKey = '';
  let pausedContextKey: string | null = null;
  let inFlightContextKey: string | null = null;

  const setPaused = (next: string | null) => {
    if (pausedContextKey !== next) {
      pausedContextKey = next;
      onChange?.(pausedContextKey);
    }
  };

  return {
    syncContext(contextKey: string): void {
      if (currentContextKey !== contextKey) {
        currentContextKey = contextKey;
        inFlightContextKey = null;
        setPaused(null);
      }
    },
    getPausedContextKey(): string | null {
      return pausedContextKey;
    },
    isPaused(contextKey: string, isFetchNextPageError = false): boolean {
      return pausedContextKey === contextKey || isFetchNextPageError;
    },
    clearPauseForCancelledTask(contextKey: string): void {
      if (pausedContextKey === contextKey) {
        setPaused(null);
      }
    },
    canAutoFetch(opts: {
      contextKey: string;
      isStaleDay: boolean;
      hasNextPage: boolean;
      isFetchingNextPage: boolean;
      isFetchNextPageError: boolean;
    }): boolean {
      return (
        inFlightContextKey !== opts.contextKey &&
        shouldAutoFetchNextFramesPage({
          isStaleDay: opts.isStaleDay,
          hasNextPage: opts.hasNextPage,
          isFetchingNextPage: opts.isFetchingNextPage,
          isFetchNextPageError: this.isPaused(opts.contextKey, opts.isFetchNextPageError),
        })
      );
    },
    async requestNextPage(
      contextKey: string,
      fetchFn: () => Promise<FramesAutoPagingNextResult | void>,
      opts: { manual: boolean },
    ): Promise<{ ran: boolean; ok: boolean }> {
      if (currentContextKey === '') {
        currentContextKey = contextKey;
      }
      if (currentContextKey !== contextKey) return { ran: false, ok: false };
      if (inFlightContextKey === contextKey) return { ran: false, ok: false };
      if (!opts.manual && pausedContextKey === contextKey) return { ran: false, ok: false };

      inFlightContextKey = contextKey;
      try {
        const res = await fetchFn();
        const failed = Boolean(res && res.isError);
        if (currentContextKey !== contextKey) return { ran: true, ok: !failed };
        if (failed) {
          setPaused(contextKey);
          return { ran: true, ok: false };
        }
        if (opts.manual && pausedContextKey === contextKey) {
          setPaused(null);
        }
        return { ran: true, ok: true };
      } catch {
        if (currentContextKey === contextKey) {
          setPaused(contextKey);
        }
        return { ran: true, ok: false };
      } finally {
        if (inFlightContextKey === contextKey) {
          inFlightContextKey = null;
        }
      }
    },
  };
}

export function FramesTimelinePage({
  onOpenLightbox,
  onAskHour,
}: {
  onOpenLightbox: (frames: SrFrameItem[], index: number) => void;
  onAskHour?: (dayKey: string, hour: number) => void;
}) {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const st = useScreenTime();
  const qc = useQueryClient();
  const settings = useSettings();
  const updateSettings = useSettingsStore((s) => s.update);

  const [filter, setFilter] = useState<FrameFilter>('all');
  const [selectedAppId, setSelectedAppId] = useState<number | null>(null);
  const [newestFirst, setNewestFirst] = useState(true);
  const [appMenuOpen, setAppMenuOpen] = useState(false);
  const [activeHour, setActiveHour] = useState<number | null>(null);
  const [pendingJumpHour, setPendingJumpHour] = useState<number | null>(null);
  const [highlightedFrameId, setHighlightedFrameId] = useState<number | null>(null);
  const [pausedContextKey, setPausedContextKey] = useState<string | null>(null);
  const appMenuRef = useRef<HTMLDivElement | null>(null);
  const groupsWrapRef = useRef<HTMLDivElement | null>(null);
  const autoPagingCtrlRef = useRef<ReturnType<typeof createFramesAutoPagingController> | null>(null);
  if (!autoPagingCtrlRef.current) {
    autoPagingCtrlRef.current = createFramesAutoPagingController((nextPaused) => {
      setPausedContextKey(nextPaused);
    });
  }
  const queryContextKey = `${st.dayKey}|${selectedAppId ?? ''}|${filter}|${newestFirst ? 1 : 0}`;
  const hadLocatingTaskRef = useRef(false);

  // 查询上下文切换时重置持久暂停态（B2 / P2-07）
  useEffect(() => {
    autoPagingCtrlRef.current?.syncContext(queryContextKey);
  }, [queryContextKey]);

  // 定位任务取消或完成时解除与当前查询键绑定的暂停态（B2 / P2-07）
  useEffect(() => {
    const hasTask = st.locatedFrameId !== null || pendingJumpHour !== null;
    if (hadLocatingTaskRef.current && !hasTask) {
      autoPagingCtrlRef.current?.clearPauseForCancelledTask(queryContextKey);
    }
    hadLocatingTaskRef.current = hasTask;
  }, [st.locatedFrameId, pendingJumpHour, queryContextKey]);

  // 切日期时复位应用筛选与跳转目标
  useEffect(() => {
    setSelectedAppId(null);
    setActiveHour(null);
    setPendingJumpHour(null);
  }, [st.dayKey]);

  // 点击外部或按 Escape 关闭应用筛选下拉菜单
  useEffect(() => {
    if (!appMenuOpen) return undefined;
    const onDown = (e: MouseEvent) => {
      if (appMenuRef.current && !appMenuRef.current.contains(e.target as Node)) {
        setAppMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setAppMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [appMenuOpen]);

  const {
    data: pagedData,
    isLoading,
    isPlaceholderData,
    hasNextPage,
    isFetchingNextPage,
    isFetchNextPageError,
    fetchNextPage,
  } = useInfiniteQuery({
    queryKey: ['sr-day-frames', st.dayKey, selectedAppId, filter, newestFirst],
    initialPageParam: 0,
    maxPages: 4,
    queryFn: ({ pageParam }) =>
      screenRecord.dayFrames({
        dayKey: st.dayKey,
        appId: selectedAppId,
        filter,
        newestFirst,
        limit: PAGE_SIZE,
        offset: pageParam,
      }),
    getNextPageParam: (lastPage, _allPages, lastPageParam) => {
      if (!lastPage.hasMore || lastPage.frames.length === 0) return undefined;
      return lastPageParam + lastPage.frames.length;
    },
    placeholderData: keepPreviousData,
    refetchInterval: (query) => {
      if (st.dayKey !== todayDayKey()) return false;
      if (typeof document !== 'undefined' && document.hidden) return false;
      const data = query.state.data;
      if (data && (data.pages.length > 1 || data.pageParams[0] !== 0)) return false;
      return 12_000;
    },
    refetchIntervalInBackground: false,
  });

  const snapshot = pagedData?.pages[0];
  const isStaleDay = isStaleDayFramesSnapshot(snapshot?.dayKey, st.dayKey, isPlaceholderData);
  const isNextPagePaused = pausedContextKey === queryContextKey || isFetchNextPageError;

  const allFrames = useMemo(() => {
    if (!pagedData?.pages.length) return [] as SrFrameItem[];
    const seen = new Set<number>();
    const merged: SrFrameItem[] = [];
    for (const page of pagedData.pages) {
      for (const f of page.frames) {
        if (!seen.has(f.id)) {
          seen.add(f.id);
          merged.push(f);
        }
      }
    }
    return merged;
  }, [pagedData]);

  const matchedCount = snapshot?.matchedCount ?? snapshot?.totalCount ?? allFrames.length;
  const lastPageIdx = (pagedData?.pages.length ?? 0) - 1;
  const loadedOffsetEnd =
    lastPageIdx >= 0
      ? ((pagedData?.pageParams[lastPageIdx] as number | undefined) ?? 0) +
        (pagedData?.pages[lastPageIdx]?.frames.length ?? 0)
      : 0;
  const remainingCount = Math.max(0, matchedCount - Math.max(allFrames.length, loadedOffsetEnd));
  const hourGroups = useMemo(() => groupFramesByHour(allFrames), [allFrames]);

  // 响应式列数与虚拟滚动容器测量（避免首屏挂载 240 张大图与 240 个 ContextMenu）
  const [gridWidth, setGridWidth] = useState(960);
  const [scrollMargin, setScrollMargin] = useState(0);
  const [scrollEl, setScrollEl] = useState<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const wrap = groupsWrapRef.current;
    if (!wrap) return undefined;
    const scroller = wrap.closest('.st-scroll') as HTMLElement | null;
    setScrollEl((prev) => (prev === scroller ? prev : scroller));
    const measure = () => {
      const w = wrap.clientWidth;
      if (w > 0) setGridWidth((prev) => (Math.abs(prev - w) > 2 ? w : prev));
      const nextTop = scroller
        ? Math.max(
            0,
            Math.round(wrap.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop),
          )
        : wrap.offsetTop;
      setScrollMargin((prev) => (Math.abs(prev - nextTop) > 2 ? nextTop : prev));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(measure);
    ro.observe(wrap);
    if (scroller) ro.observe(scroller);
    return () => ro.disconnect();
  }, [hourGroups.length]);

  const cols = useMemo(
    () => Math.max(1, Math.floor((gridWidth + GRID_GAP) / (CARD_MIN_WIDTH + GRID_GAP))),
    [gridWidth],
  );
  const cardWidth = useMemo(() => (gridWidth - (cols - 1) * GRID_GAP) / cols, [gridWidth, cols]);
  const thumbHeight = Math.round(cardWidth * (10 / 16));

  const virtualRows = useMemo<VirtualRow[]>(() => {
    const out: VirtualRow[] = [];
    hourGroups.forEach((grp, gIdx) => {
      out.push({
        kind: 'header',
        key: `h-${grp.hour}`,
        hour: grp.hour,
        group: grp,
        isFirst: gIdx === 0,
      });
      for (let i = 0; i < grp.items.length; i += cols) {
        const slice = grp.items.slice(i, i + cols);
        const hasNotes = slice.some((x) => Boolean(x.frame.note?.trim()));
        out.push({
          kind: 'cards',
          key: `r-${grp.hour}-${slice[0]!.frame.id}`,
          hour: grp.hour,
          items: slice,
          hasNotes,
        });
      }
    });
    return out;
  }, [hourGroups, cols]);

  const hourRowIndexMap = useMemo(() => {
    const map = new Map<number, number>();
    virtualRows.forEach((row, idx) => {
      if (row.kind === 'header' && !map.has(row.hour)) {
        map.set(row.hour, idx);
      }
    });
    return map;
  }, [virtualRows]);

  const rowVirtualizer = useVirtualizer({
    count: virtualRows.length,
    getScrollElement: () => scrollEl,
    estimateSize: (index) => {
      const row = virtualRows[index];
      if (!row) return 220;
      if (row.kind === 'header') return row.isFirst ? 38 : 52;
      return thumbHeight + (row.hasNotes ? 86 : 62) + GRID_GAP;
    },
    overscan: 3,
    scrollMargin,
  });

  // 容器宽度变化时重新计算行高，保证 16:10 卡片比例严丝合缝
  useEffect(() => {
    rowVirtualizer.measure();
  }, [cols, thumbHeight, rowVirtualizer]);

  const virtualItems = rowVirtualizer.getVirtualItems();
  const topVisibleHour = virtualItems.length > 0 ? (virtualRows[virtualItems[0]!.index]?.hour ?? null) : null;
  useEffect(() => {
    if (topVisibleHour !== null) {
      setActiveHour((prev) => (prev === topVisibleHour ? prev : topVisibleHour));
    }
  }, [topVisibleHour]);

  // 高亮自动消退独立于定位目标清理，避免清空 locatedFrameId 时意外取消定时器（P2-07）
  useEffect(() => {
    if (highlightedFrameId === null) return undefined;
    const targetId = highlightedFrameId;
    const timer = window.setTimeout(() => {
      setHighlightedFrameId((cur) => (cur === targetId ? null : cur));
    }, 2400);
    return () => window.clearTimeout(timer);
  }, [highlightedFrameId]);

  // 响应从截图详情弹窗触发的「在时间线中定位」（严格等待目标日真实数据到达，绝不在旧日占位数据时吞掉定位，P2-07）
  useEffect(() => {
    const targetId = st.locatedFrameId;
    if (!targetId || isStaleDay) return;

    const idx = allFrames.findIndex((f) => f.id === targetId);
    if (idx < 0) {
      if (filter !== 'all' || selectedAppId !== null) {
        setFilter('all');
        setSelectedAppId(null);
      } else if (
        autoPagingCtrlRef.current?.canAutoFetch({
          contextKey: queryContextKey,
          isStaleDay,
          hasNextPage: Boolean(hasNextPage),
          isFetchingNextPage,
          isFetchNextPageError: isNextPagePaused,
        })
      ) {
        void autoPagingCtrlRef.current.requestNextPage(queryContextKey, () => fetchNextPage(), { manual: false });
      } else if (!hasNextPage) {
        st.setLocatedFrameId(null);
      }
      return;
    }

    const frame = allFrames[idx]!;
    setActiveHour(new Date(frame.tsMs).getHours());
    setHighlightedFrameId(targetId);
    st.setLocatedFrameId(null);

    const rowIdx = virtualRows.findIndex(
      (row) => row.kind === 'cards' && row.items.some((it) => it.frame.id === targetId),
    );
    if (rowIdx >= 0) {
      requestAnimationFrame(() => {
        rowVirtualizer.scrollToIndex(rowIdx, { align: 'center', behavior: 'smooth' });
      });
    }
  }, [
    st,
    queryContextKey,
    isStaleDay,
    allFrames,
    virtualRows,
    rowVirtualizer,
    filter,
    selectedAppId,
    hasNextPage,
    isFetchingNextPage,
    isNextPagePaused,
    fetchNextPage,
  ]);

  // 响应顶部 24h 标尺点击跳转：若目标小时位于未加载页则自动翻页直至出现或到达末页；下一页出错时持久暂停并等待手动重试（B2 / P2-07）
  useEffect(() => {
    if (pendingJumpHour === null || isStaleDay) return;
    const rowIdx = hourRowIndexMap.get(pendingJumpHour);
    if (rowIdx !== undefined) {
      setPendingJumpHour(null);
      requestAnimationFrame(() => {
        rowVirtualizer.scrollToIndex(rowIdx, { align: 'start', behavior: 'smooth' });
      });
      return;
    }
    if (
      autoPagingCtrlRef.current?.canAutoFetch({
        contextKey: queryContextKey,
        isStaleDay,
        hasNextPage: Boolean(hasNextPage),
        isFetchingNextPage,
        isFetchNextPageError: isNextPagePaused,
      })
    ) {
      void autoPagingCtrlRef.current.requestNextPage(queryContextKey, () => fetchNextPage(), { manual: false });
    } else if (!hasNextPage) {
      setPendingJumpHour(null);
    }
  }, [
    pendingJumpHour,
    queryContextKey,
    isStaleDay,
    hourRowIndexMap,
    rowVirtualizer,
    hasNextPage,
    isFetchingNextPage,
    isNextPagePaused,
    fetchNextPage,
  ]);

  const peakHourCount = useMemo(() => {
    let max = 1;
    for (const h of snapshot?.hours ?? []) {
      if (h.count > max) max = h.count;
    }
    return max;
  }, [snapshot?.hours]);

  const activeNowHour = st.dayKey === todayDayKey() ? new Date().getHours() : null;
  const selectedApp = useMemo(
    () => (selectedAppId !== null ? (snapshot?.apps ?? []).find((a) => a.appId === selectedAppId) ?? null : null),
    [selectedAppId, snapshot?.apps],
  );

  const jumpToHour = (hour: number) => {
    setActiveHour(hour);
    const rowIdx = hourRowIndexMap.get(hour);
    if (rowIdx !== undefined) {
      rowVirtualizer.scrollToIndex(rowIdx, { align: 'start', behavior: 'smooth' });
      return;
    }
    if (hasNextPage) {
      setPendingJumpHour(hour);
    }
  };

  const toggleStar = useCallback(
    async (frame: SrFrameItem) => {
      if (isStaleDay) return;
      const next = !frame.starred;
      try {
        await screenRecord.toggleFrameStar(frame.id, next);
        void qc.invalidateQueries({ queryKey: ['sr-day-frames'] });
        void qc.invalidateQueries({ queryKey: ['sr-favorites'] });
        void qc.invalidateQueries({ queryKey: ['sr-storage-overview'] });
      } catch (err) {
        notify.error(err);
      }
    },
    [isStaleDay, qc],
  );

  const handleToggleStar = useCallback(
    (frame: SrFrameItem, e: React.MouseEvent) => {
      e.stopPropagation();
      void toggleStar(frame);
    },
    [toggleStar],
  );

  const deleteFrame = useCallback(
    async (frame: SrFrameItem) => {
      if (isStaleDay) return;
      try {
        await screenRecord.deleteFrame(frame.id);
        void qc.invalidateQueries({ queryKey: ['sr-day-frames'] });
        void qc.invalidateQueries({ queryKey: ['sr-day'] });
        void qc.invalidateQueries({ queryKey: ['sr-app-detail'] });
        void qc.invalidateQueries({ queryKey: ['sr-favorites'] });
        void qc.invalidateQueries({ queryKey: ['sr-storage-overview'] });
      } catch (err) {
        notify.error(err);
      }
    },
    [isStaleDay, qc],
  );

  const allFramesRef = useRef(allFrames);
  allFramesRef.current = allFrames;

  const handleOpenCard = useCallback(
    (globalIndex: number) => {
      guardStaleFrameAction(isStaleDay, () => onOpenLightbox(allFramesRef.current, globalIndex));
    },
    [isStaleDay, onOpenLightbox],
  );

  const handleCardContextMenu = useCallback(
    (frame: SrFrameItem, globalIndex: number, e: React.MouseEvent) => {
      e.preventDefault();
      if (isStaleDay) return;
      const items: NativeItem[] = [
        {
          label: isZh ? '查看详情' : 'Open Detail',
          onSelect: () => onOpenLightbox(allFramesRef.current, globalIndex),
        },
        {
          label: isZh ? '复制原图' : 'Copy Image',
          onSelect: () => {
            void screenRecord
              .copyFrameImage(frame.id)
              .then(() => notify.success(isZh ? '已复制原图' : 'Image copied'))
              .catch(notify.error);
          },
        },
      ];
      if (frame.ocrText.trim()) {
        items.push({
          label: isZh ? '复制识别文字' : 'Copy Recognized Text',
          onSelect: () => {
            void clipboard
              .copyText(frame.ocrText.trim())
              .then(() => notify.success(isZh ? '已复制识别文字' : 'Text copied'))
              .catch(notify.error);
          },
        });
      }
      items.push(
        {
          label: isZh ? '高精度重新识别文字' : 'Re-OCR with Primary Model',
          onSelect: () => {
            void screenRecord
              .reocrFrame({ frameId: frame.id })
              .then((res) => {
                void qc.invalidateQueries({ queryKey: ['sr-day-frames'] });
                notify.success(
                  isZh
                    ? `${res.engineLabel} 重新识别完成 · ${res.elapsedMs}ms`
                    : `Re-OCR done via ${res.engineLabel} (${res.elapsedMs}ms)`,
                );
              })
              .catch(notify.error);
          },
        },
        {
          label: isZh ? '打开所在文件夹' : 'Show in Folder',
          onSelect: () => void screenRecord.revealFrameInFolder(frame.id).catch(notify.error),
        },
        {
          label: frame.starred ? (isZh ? '取消收藏' : 'Unstar') : isZh ? '收藏' : 'Star',
          onSelect: () => void toggleStar(frame),
        },
        {
          label: isZh ? '问 AI' : 'Ask AI',
          onSelect: () => st.askAboutFrame(frame),
        },
        { separator: true },
        {
          label: isZh ? '删除这张截图' : 'Delete Screenshot',
          danger: true,
          onSelect: () => void deleteFrame(frame),
        },
      );
      void popupMenu(items);
    },
    [deleteFrame, isStaleDay, isZh, onOpenLightbox, qc, st, toggleStar],
  );

  const handleEnableCapture = async () => {
    try {
      await updateSettings((d) => {
        d.screenRecord.enabled = true;
        d.screenRecord.captureEnabled = true;
      });
      await screenRecord.setPaused(false);
      notify.success(isZh ? '已开始录制屏幕截图' : 'Screen capture started');
    } catch (err) {
      notify.error(err);
    }
  };

  const recordSpan = formatRecordSpan(snapshot?.firstTsMs ?? null, snapshot?.lastTsMs ?? null, isZh);
  const captureEnabled = Boolean(settings?.screenRecord?.enabled && settings?.screenRecord?.captureEnabled);
  const apps = snapshot?.apps ?? [];
  const totalStorageBytes = st.sidebarSummary?.frameBytes ?? 0;
  const activeSlotCount = useMemo(
    () => (snapshot?.hours ?? []).filter((h) => h.count > 0).length,
    [snapshot?.hours],
  );

  return (
    <div className="st-ft-page">
      {/* 顶部吸顶 24 小时应用色堆叠标尺（00–23） */}
      <section className="st-ft-ruler" aria-label={isZh ? '24 小时截图分布标尺' : '24-hour frame ruler'}>
        <div className="st-ft-ruler__grid">
          {(snapshot?.hours ?? Array.from({ length: 24 }, (_, h) => ({ hour: h, count: 0, segments: [] }))).map(
            (bucket) => {
              const hasFrames = bucket.count > 0;
              const isActive = activeHour === bucket.hour;
              const isNow = activeNowHour === bucket.hour;
              const barPct = hasFrames ? Math.max(16, Math.round((bucket.count / peakHourCount) * 100)) : 0;
              return (
                <button
                  key={bucket.hour}
                  type="button"
                  disabled={!hasFrames}
                  className={`st-ft-hour-col${hasFrames ? ' has-data' : ''}${isActive ? ' is-active' : ''}${isNow ? ' is-now' : ''}`}
                  title={
                    hasFrames
                      ? `${String(bucket.hour).padStart(2, '0')}:00 · ${bucket.count} ${isZh ? '帧' : 'frames'}`
                      : `${String(bucket.hour).padStart(2, '0')}:00`
                  }
                  onClick={() => jumpToHour(bucket.hour)}
                >
                  <span className="st-ft-hour-col__bars" aria-hidden="true">
                    {hasFrames && (
                      <span className="st-ft-hour-col__stack" style={{ height: `${barPct}%` }}>
                        {bucket.segments.slice(0, 4).map((seg) => (
                          <span
                            key={seg.appId}
                            className="st-ft-hour-col__seg"
                            style={{
                              flexGrow: seg.count,
                              background: seg.color || fallbackColorForName(seg.appName),
                            }}
                          />
                        ))}
                      </span>
                    )}
                    {isNow && <span className="st-ft-hour-col__now-dot" />}
                  </span>
                  <span className="st-ft-hour-col__tick cn-numeric">
                    {String(bucket.hour).padStart(2, '0')}
                  </span>
                </button>
              );
            },
          )}
        </div>
      </section>

      {/* 过滤、应用下拉与统计行 */}
      <div className="st-ft-bar">
        <div className="st-ft-bar__left">
          <div className="st-ft-pills" role="tablist" aria-label={isZh ? '画面筛选' : 'Filter frames'}>
            {(
              [
                { id: 'all' as const, label: isZh ? '全部' : 'All', count: snapshot?.totalCount ?? 0 },
                { id: 'starred' as const, label: isZh ? '收藏' : 'Starred', count: snapshot?.starredCount ?? 0 },
                { id: 'noted' as const, label: isZh ? '有备注' : 'Noted', count: snapshot?.notedCount ?? 0 },
              ]
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={filter === tab.id}
                className={`st-ft-pill${filter === tab.id ? ' is-on' : ''}`}
                onClick={() => setFilter(tab.id)}
              >
                <span>{tab.label}</span>
                <span className="st-ft-pill__cnt cn-numeric">{tab.count}</span>
              </button>
            ))}
          </div>

          {/* 叠层图标应用下拉筛选 */}
          <div className="st-ft-app-picker" ref={appMenuRef}>
            <button
              type="button"
              className={`st-ft-app-btn${selectedApp ? ' is-filtered' : ''}`}
              aria-expanded={appMenuOpen}
              onClick={() => setAppMenuOpen((v) => !v)}
            >
              {selectedApp ? (
                <>
                  <span
                    className="st-ft-mini-ico"
                    style={{
                      background: assetUrl(selectedApp.iconRelPath)
                        ? 'transparent'
                        : selectedApp.dominantColor || fallbackColorForName(selectedApp.displayName),
                    }}
                  >
                    {assetUrl(selectedApp.iconRelPath) ? (
                      <img src={assetUrl(selectedApp.iconRelPath)!} alt="" decoding="async" />
                    ) : (
                      selectedApp.displayName.slice(0, 1).toUpperCase()
                    )}
                  </span>
                  <span className="cn-truncate st-sensitive" style={{ maxWidth: 120 }}>
                    {selectedApp.displayName}
                  </span>
                  <span className="st-ft-app-btn__cnt cn-numeric">{selectedApp.frameCount}</span>
                </>
              ) : (
                <>
                  {apps.length > 0 ? (
                    <span className="st-ft-ico-stack" aria-hidden="true">
                      {apps.slice(0, 3).map((a) => {
                        const src = assetUrl(a.iconRelPath);
                        return (
                          <span
                            key={a.appId}
                            className="st-ft-mini-ico"
                            style={{
                              background: src
                                ? 'transparent'
                                : a.dominantColor || fallbackColorForName(a.displayName),
                            }}
                          >
                            {src ? <img src={src} alt="" decoding="async" /> : a.displayName.slice(0, 1).toUpperCase()}
                          </span>
                        );
                      })}
                    </span>
                  ) : (
                    <Layers size={13} />
                  )}
                  <span>{isZh ? '全部应用' : 'All apps'}</span>
                  <span className="st-ft-app-btn__cnt cn-numeric">{apps.length}</span>
                </>
              )}
              <ChevronDown size={13} className="st-ft-app-btn__chev" />
            </button>

            {appMenuOpen && (
              <div className="st-ft-app-menu" role="menu">
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={selectedAppId === null}
                  className={`st-ft-app-opt${selectedAppId === null ? ' is-on' : ''}`}
                  onClick={() => {
                    setSelectedAppId(null);
                    setAppMenuOpen(false);
                  }}
                >
                  <Layers size={14} style={{ opacity: 0.72 }} />
                  <span className="st-ft-app-opt__name">{isZh ? '全部应用' : 'All apps'}</span>
                  <span className="st-ft-app-opt__cnt cn-numeric">{snapshot?.totalCount ?? 0}</span>
                  {selectedAppId === null && <Check size={13} className="st-ft-app-opt__chk" />}
                </button>
                {apps.length > 0 && <div className="st-ft-app-menu__sep" />}
                {apps.map((a) => {
                  const src = assetUrl(a.iconRelPath);
                  const active = selectedAppId === a.appId;
                  return (
                    <button
                      key={a.appId}
                      type="button"
                      role="menuitemradio"
                      aria-checked={active}
                      className={`st-ft-app-opt${active ? ' is-on' : ''}`}
                      onClick={() => {
                        setSelectedAppId(a.appId);
                        setAppMenuOpen(false);
                      }}
                    >
                      <span
                        className="st-ft-mini-ico"
                        style={{
                          background: src ? 'transparent' : a.dominantColor || fallbackColorForName(a.displayName),
                        }}
                      >
                        {src ? <img src={src} alt="" decoding="async" /> : a.displayName.slice(0, 1).toUpperCase()}
                      </span>
                      <span className="st-ft-app-opt__name cn-truncate st-sensitive">{a.displayName}</span>
                      <span className="st-ft-app-opt__cnt cn-numeric">{a.frameCount}</span>
                      {active && <Check size={13} className="st-ft-app-opt__chk" />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        <div className="st-ft-bar__right cn-numeric">
          {recordSpan && (
            <span className="st-ft-meta">
              {isZh ? '记录时段 ' : ''}
              <strong>{recordSpan}</strong>
            </span>
          )}
          {(totalStorageBytes > 0 || (snapshot?.totalBytes ?? 0) > 0) && (
            <span className="st-ft-meta">
              {totalStorageBytes > 0 && (
                <>
                  {isZh ? '本机存储 ' : 'Storage '}
                  <strong>{fmtSize(totalStorageBytes)}</strong>
                  {(snapshot?.totalBytes ?? 0) > 0 && ' · '}
                </>
              )}
              {(snapshot?.totalBytes ?? 0) > 0 && (
                <>
                  {isZh ? '当日 +' : '+'}
                  <strong>{formatBytes(snapshot!.totalBytes)}</strong>
                </>
              )}
            </span>
          )}
          {activeSlotCount > 0 && (
            <span className="st-ft-meta">
              {isZh ? `${activeSlotCount} 个时段` : `${activeSlotCount} hrs`}
            </span>
          )}
          <button
            type="button"
            className="st-ft-sort-btn"
            onClick={() => setNewestFirst((v) => !v)}
            title={isZh ? '切换时间顺序' : 'Toggle sort order'}
          >
            {newestFirst ? <ArrowDownWideNarrow size={13} /> : <ArrowUpNarrowWide size={13} />}
            <span>{newestFirst ? (isZh ? '最新在前' : 'Newest first') : isZh ? '最早在前' : 'Oldest first'}</span>
          </button>
        </div>
      </div>

      {/* 按小时分组的全应用自适应截图网格 */}
      {isLoading && !snapshot ? (
        <div className="st-card st-empty">
          <span className="st-empty__sub">{isZh ? '正在读取当日截图…' : 'Loading frames…'}</span>
        </div>
      ) : hourGroups.length === 0 ? (
        <div className="st-card st-empty">
          <Camera size={24} style={{ color: 'var(--st-ink-3)' }} />
          <h3 className="st-empty__title">
            {filter !== 'all' || selectedAppId !== null
              ? isZh
                ? '当前筛选条件下没有截图'
                : 'No screenshots match this filter'
              : isZh
                ? '这一天还没有保存截图'
                : 'No screenshots recorded on this day'}
          </h3>
          <p className="st-empty__sub">
            {filter !== 'all' || selectedAppId !== null
              ? isZh
                ? '切换上方筛选标签或恢复「全部应用」查看全天记录。'
                : 'Switch filter tabs or select All apps to view all screenshots.'
              : captureEnabled
                ? isZh
                  ? '后台会自动按间隔保存有变化的屏幕画面，稍后即可在此按时间回看。'
                  : 'Changed screens are saved automatically in the background.'
                : isZh
                  ? '开启自动截图后，全天所有应用的画面都会按小时汇聚到这里，支持全局翻阅与文字检索。'
                  : 'Turn on automatic capture to browse screenshots across all apps here.'}
          </p>
          {filter !== 'all' || selectedAppId !== null ? (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                setFilter('all');
                setSelectedAppId(null);
              }}
            >
              {isZh ? '恢复全部显示' : 'Clear filters'}
            </Button>
          ) : !captureEnabled ? (
            <Button variant="primary" size="sm" onClick={() => void handleEnableCapture()}>
              {isZh ? '开始录制' : 'Start recording'}
            </Button>
          ) : null}
        </div>
      ) : (
        <div className="st-ft-groups" ref={groupsWrapRef}>
          <div
            style={{
              position: 'relative',
              width: '100%',
              height: rowVirtualizer.getTotalSize(),
            }}
          >
            {virtualItems.map((vRow) => {
              const row = virtualRows[vRow.index];
              if (!row) return null;
              const offsetY = vRow.start - rowVirtualizer.options.scrollMargin;

              if (row.kind === 'header') {
                const grp = row.group;
                return (
                  <div
                    key={row.key}
                    data-index={vRow.index}
                    ref={rowVirtualizer.measureElement}
                    id={`st-ft-hour-${grp.hour}`}
                    data-hour={grp.hour}
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      transform: `translateY(${offsetY}px)`,
                      paddingTop: row.isFirst ? 0 : 14,
                      paddingBottom: 10,
                    }}
                  >
                    <header className="st-ft-hhead">
                      <strong className="st-ft-hhead__range cn-numeric">{grp.label}</strong>
                      <span className="st-ft-hhead__cnt cn-numeric">
                        {grp.items.length} {isZh ? '帧' : 'frames'}
                      </span>
                      <div className="st-ft-hhead__apps" aria-hidden="true">
                        {grp.apps.slice(0, 6).map((a) => {
                          const src = assetUrl(a.appIcon);
                          return (
                            <span
                              key={a.appId}
                              className="st-ft-mini-ico"
                              title={`${a.appName} (${a.count})`}
                              style={{
                                background: src ? 'transparent' : a.appColor || fallbackColorForName(a.appName),
                              }}
                            >
                              {src ? <img src={src} alt="" decoding="async" /> : a.appName.slice(0, 1).toUpperCase()}
                            </span>
                          );
                        })}
                        {grp.apps.length > 6 && (
                          <span className="st-ft-hhead__more cn-numeric">+{grp.apps.length - 6}</span>
                        )}
                      </div>

                      {onAskHour && (
                        <button
                          type="button"
                          className="st-ft-ask-btn"
                          onClick={() => onAskHour(st.dayKey, grp.hour)}
                        >
                          <Bot size={12} />
                          <span>{isZh ? '问 AI' : 'Ask AI'}</span>
                        </button>
                      )}
                    </header>
                  </div>
                );
              }

              return (
                <div
                  key={row.key}
                  data-index={vRow.index}
                  ref={rowVirtualizer.measureElement}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${offsetY}px)`,
                    paddingBottom: GRID_GAP,
                  }}
                >
                  <div
                    className="st-ft-grid"
                    style={{
                      gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
                    }}
                  >
                    {row.items.map(({ frame, globalIndex }) => (
                      <FrameThumbCard
                        key={frame.id}
                        frame={frame}
                        globalIndex={globalIndex}
                        isStaleDay={isStaleDay}
                        isLocated={highlightedFrameId === frame.id}
                        isZh={isZh}
                        onOpen={handleOpenCard}
                        onToggleStar={handleToggleStar}
                        onContextMenu={handleCardContextMenu}
                      />
                    ))}
                  </div>
                </div>
              );
            })}
          </div>

          {hasNextPage && (
            <div className="st-ft-more-wrap">
              {isNextPagePaused ? (
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <span style={{ fontSize: 12, color: 'var(--st-distract)' }}>
                    {isZh ? '下一页截图加载失败，已暂停自动翻页' : 'Failed to load next page; auto-paging paused'}
                  </span>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={isFetchingNextPage}
                    onClick={() =>
                      void autoPagingCtrlRef.current?.requestNextPage(queryContextKey, () => fetchNextPage(), {
                        manual: true,
                      })
                    }
                  >
                    {isZh ? '重试加载下一页' : 'Retry next page'}
                  </Button>
                  {(st.locatedFrameId !== null || pendingJumpHour !== null) && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        st.setLocatedFrameId(null);
                        setPendingJumpHour(null);
                        autoPagingCtrlRef.current?.clearPauseForCancelledTask(queryContextKey);
                      }}
                    >
                      {isZh ? '取消定位' : 'Cancel locate'}
                    </Button>
                  )}
                </div>
              ) : (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={isFetchingNextPage}
                  onClick={() =>
                    void autoPagingCtrlRef.current?.requestNextPage(queryContextKey, () => fetchNextPage(), {
                      manual: true,
                    })
                  }
                >
                  {isFetchingNextPage
                    ? isZh
                      ? '正在加载更多帧…'
                      : 'Loading more frames…'
                    : isZh
                      ? `加载更多（已显示 ${allFrames.length} / ${matchedCount} 帧，剩余 ${remainingCount} 帧）`
                      : `Load more (${allFrames.length} / ${matchedCount} shown, ${remainingCount} remaining)`}
                </Button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
