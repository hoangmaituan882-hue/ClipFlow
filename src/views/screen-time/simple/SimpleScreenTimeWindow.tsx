// 1:1 复刻 yahorbarkouski/screencap MainView.swift + DayPicker.swift：
// 独立简洁模式窗口（window label: `screen-time-simple`），零侧边栏、单顶栏（日期 / 搜索 / 四段胶囊）、
// 四视图（今日 · 时间轴 · 画布 · 主题）+ 右侧 400px Inspector + 全屏灯箱，与完整模式 100% 共用后端 SQLite。

import './simple.css';

import {
  keepPreviousData,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { getCurrentWindow } from '@tauri-apps/api/window';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Minus,
  Search,
  Square,
  X,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useEvent, useWindowEvent } from '@/lib/events';
import { screenRecord } from '@/lib/ipc';
import { isMac, loadDataDir, shortcutLabel } from '@/lib/platform';
import { useSettingsStore } from '@/lib/settings';
import type {
  ReportPeriodKind,
  SimpleMoment,
  SimpleMomentDetailPayload,
  SimpleSearchHit,
  SimpleThreadDetailPayload,
} from '@/lib/types';
import { type NativeItem, popupMenu } from '@/ui/nativeMenu';
import { notify } from '@/ui/host';

import { todayDayKey } from '../format';
import { MondayWeeklyReportDialog } from '../report/MondayWeeklyReportDialog';
import { lastWeekMondayKey } from '../report/reportFormat';
import { ScreenTimeReportModal } from '../report/ScreenTimeReportModal';
import { SimpleCanvasView } from './SimpleCanvasView';
import { SimpleDayView } from './SimpleDayView';
import { SimpleInspector, SimpleLightbox } from './SimpleInspector';
import {
  formatDayChip,
  type SimpleSection,
  shiftDayKey,
  ThreadMark,
} from './simpleTheme';
import {
  SimpleSearchView,
  SimpleThreadDetailView,
  SimpleThreadsView,
} from './SimpleThreadsView';
import { SimpleTimelineView } from './SimpleTimelineView';

const SECTIONS: SimpleSection[] = ['day', 'timeline', 'canvas', 'threads'];

function useIsDarkTheme(): boolean {
  const [dark, setDark] = useState(
    () => typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark',
  );
  useEffect(() => {
    const obs = new MutationObserver(() => {
      setDark(document.documentElement.dataset.theme === 'dark');
    });
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => obs.disconnect();
  }, []);
  return dark;
}

function SimpleDayPicker({
  dayKey,
  activeDays,
  isZh,
  onSelect,
  onClose,
}: {
  dayKey: string;
  activeDays: string[];
  isZh: boolean;
  onSelect: (dk: string) => void;
  onClose: () => void;
}) {
  const [year, month] = dayKey.split('-').map(Number);
  const [viewYear, setViewYear] = useState(year || new Date().getFullYear());
  const [viewMonth, setViewMonth] = useState((month || new Date().getMonth() + 1) - 1);
  const today = todayDayKey();
  const activeSet = useMemo(() => new Set(activeDays), [activeDays]);

  const firstDay = new Date(viewYear, viewMonth, 1);
  const startOffset = (firstDay.getDay() + 6) % 7; // 周一起始
  const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();

  const cells: (string | null)[] = [];
  for (let i = 0; i < startOffset; i++) cells.push(null);
  for (let d = 1; d <= daysInMonth; d++) {
    cells.push(
      `${viewYear}-${String(viewMonth + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
    );
  }

  const stepMonth = (delta: number) => {
    const next = new Date(viewYear, viewMonth + delta, 1);
    setViewYear(next.getFullYear());
    setViewMonth(next.getMonth());
  };

  const monthTitle = new Date(viewYear, viewMonth, 1).toLocaleDateString(
    isZh ? 'zh-CN' : 'en-US',
    { year: 'numeric', month: 'long' },
  );
  const weekdays = isZh
    ? ['一', '二', '三', '四', '五', '六', '日']
    : ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];

  return (
    <div
      className="sc-daypicker"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="sc-daypicker__head">
        <button type="button" className="sc-round-btn" onClick={() => stepMonth(-1)}>
          <ChevronLeft size={13} strokeWidth={2} />
        </button>
        <span className="sc-daypicker__month">{monthTitle}</span>
        <button type="button" className="sc-round-btn" onClick={() => stepMonth(1)}>
          <ChevronRight size={13} strokeWidth={2} />
        </button>
      </div>
      <div className="sc-daypicker__grid">
        {weekdays.map((w) => (
          <span key={w} className="sc-daypicker__wd">
            {w}
          </span>
        ))}
        {cells.map((dk, idx) => {
          if (!dk) return <span key={`e-${idx}`} />;
          const isFuture = dk > today;
          const isSelected = dk === dayKey;
          const hasData = activeSet.has(dk);
          const dayNum = Number(dk.slice(8));
          return (
            <button
              key={dk}
              type="button"
              className="sc-daypicker__cell sc-mono"
              disabled={isFuture}
              data-selected={isSelected ? 'true' : 'false'}
              onClick={() => {
                onSelect(dk);
                onClose();
              }}
            >
              <span>{dayNum}</span>
              {hasData && <span className="sc-daypicker__dot" />}
            </button>
          );
        })}
      </div>
      {dayKey !== today && (
        <div className="sc-daypicker__foot">
          <button
            type="button"
            className="sc-pill"
            style={{ height: 25, fontSize: 12 }}
            onClick={() => {
              onSelect(today);
              onClose();
            }}
          >
            {isZh ? '回到今天' : 'Today'}
          </button>
        </div>
      )}
    </div>
  );
}

export default function SimpleScreenTimeWindow() {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const isDark = useIsDarkTheme();
  const qc = useQueryClient();
  const updateSettings = useSettingsStore((s) => s.update);

  const [section, setSection] = useState<SimpleSection>('day');
  const [dayKey, setDayKey] = useState<string>(() => todayDayKey());
  const [openThreadKey, setOpenThreadKey] = useState<string | null>(null);
  const [threadsScopeDays, setThreadsScopeDays] = useState<number>(7);
  const [threadDetailDays, setThreadDetailDays] = useState<number>(0);
  const [selectedMoment, setSelectedMoment] = useState<{
    dayKey: string;
    id: number;
    snapshot?: SimpleMoment;
  } | null>(null);
  const [selectedFrameId, setSelectedFrameId] = useState<number | null>(null);
  const [reportModal, setReportModal] = useState<{
    open: boolean;
    kind: ReportPeriodKind;
    anchorDayKey: string | null;
  }>({ open: false, kind: 'week', anchorDayKey: null });
  const [expandedFrameId, setExpandedFrameId] = useState<number | null>(null);
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [pickingDay, setPickingDay] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const [titleScrolledAway, setTitleScrolledAway] = useState(false);
  const [polishingDayKey, setPolishingDayKey] = useState<string | null>(null);
  const [headlineFeedback, setHeadlineFeedback] = useState<{
    kind: 'success' | 'error';
    text: string;
  } | null>(null);
  const headlineFeedbackTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const currentDayKeyRef = useRef(dayKey);
  currentDayKeyRef.current = dayKey;

  useEffect(() => {
    if (headlineFeedbackTimerRef.current !== null) {
      window.clearTimeout(headlineFeedbackTimerRef.current);
      headlineFeedbackTimerRef.current = null;
    }
    setHeadlineFeedback(null);
  }, [dayKey]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (headlineFeedbackTimerRef.current !== null) {
        window.clearTimeout(headlineFeedbackTimerRef.current);
        headlineFeedbackTimerRef.current = null;
      }
    };
  }, []);

  const [dataDirReady, setDataDirReady] = useState(false);
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    void loadDataDir().then(() => setDataDirReady(true)).catch(() => {});
  }, []);

  useEffect(() => {
    const cur = getCurrentWindow();
    let unlisten: (() => void) | undefined;
    let alive = true;
    const sync = () => {
      cur
        .isMaximized()
        .then((m) => {
          if (!alive) return;
          setMaximized(m);
          document.documentElement.dataset.maximized = m ? 'true' : 'false';
        })
        .catch(() => undefined);
    };
    sync();
    cur
      .onResized(sync)
      .then((fn) => {
        if (alive) {
          unlisten = fn;
        } else {
          fn();
        }
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setDebouncedQuery('');
      return;
    }
    const timer = window.setTimeout(() => setDebouncedQuery(trimmed), 140);
    return () => window.clearTimeout(timer);
  }, [query]);

  const searchRef = useRef<HTMLInputElement | null>(null);
  const mainScrollRef = useRef<HTMLDivElement | null>(null);
  const segWrapRef = useRef<HTMLDivElement | null>(null);
  const segBtnRefs = useRef<Record<SimpleSection, HTMLButtonElement | null>>({
    day: null,
    timeline: null,
    canvas: null,
    threads: null,
  });
  const [segThumb, setSegThumb] = useState<{ left: number; width: number; instant: boolean } | null>(
    null,
  );
  const nextSegInstantRef = useRef(true);
  const [lastInspectorDetail, setLastInspectorDetail] = useState<SimpleMomentDetailPayload | null>(
    null,
  );

  const today = todayDayKey();
  const isToday = dayKey >= today;

  // 仅接收发往本窗口的 navigate 事件，避免劫持主窗口或完整模式的导航广播
  useWindowEvent('navigate', (target) => {
    if (target === 'report') {
      setReportModal({ open: true, kind: 'week', anchorDayKey: lastWeekMondayKey() });
      return;
    }
    if (target === 'day' || target === 'timeline' || target === 'canvas' || target === 'threads') {
      nextSegInstantRef.current = true;
      setSelectedMoment(null);
      setSelectedFrameId(null);
      setExpandedFrameId(null);
      setSection(target);
      setOpenThreadKey(null);
      setQuery('');
      setTitleScrolledAway(false);
      setScrolled(false);
      if (mainScrollRef.current) mainScrollRef.current.scrollTop = 0;
    }
  });

  const liveTickQuery = useQuery({
    queryKey: ['sr-simple-live-tick'],
    queryFn: () => screenRecord.liveTick(),
    staleTime: 10_000,
  });

  // 实时同步录制/暂停心跳（窗口不可见时跳过，避免后台隐藏态持续触发全窗重渲染）
  useEvent('screen-record-tick', (tick) => {
    if (document.hidden) return;
    qc.setQueryData(['sr-simple-live-tick'], tick);
  });

  // 订阅后台截帧/会话/设置变更事件：带 6s 节流 + 尾部兜底定时器，避免吞掉短时间内紧随其后的动态归纳或会话变更
  const lastLiveRefreshRef = useRef<number>(0);
  const trailingRefreshTimerRef = useRef<number | null>(null);
  const trailingScopeRef = useRef<string | null>(null);
  const invalidateAll = useCallback(() => {
    void qc.invalidateQueries({ queryKey: ['sr-simple-day'] });
    void qc.invalidateQueries({ queryKey: ['sr-simple-canvas'] });
    void qc.invalidateQueries({ queryKey: ['sr-simple-threads'] });
    void qc.invalidateQueries({ queryKey: ['sr-simple-thread-detail'] });
    void qc.invalidateQueries({ queryKey: ['sr-simple-moment-detail'] });
    void qc.invalidateQueries({ queryKey: ['sr-simple-search'] });
  }, [qc]);

  const flushLiveRefresh = useCallback(
    (scope: string | null) => {
      lastLiveRefreshRef.current = Date.now();
      if (isToday || scope === null || scope === 'sessions') {
        void qc.invalidateQueries({ queryKey: ['sr-simple-day', dayKey] });
        if (section === 'canvas') {
          void qc.invalidateQueries({ queryKey: ['sr-simple-canvas', dayKey] });
        }
        if (selectedMoment && (selectedMoment.dayKey === dayKey || scope === null || scope === 'sessions')) {
          void qc.invalidateQueries({
            queryKey: ['sr-simple-moment-detail', selectedMoment.dayKey, selectedMoment.id],
          });
        }
      }
      if (section === 'threads') {
        void qc.invalidateQueries({ queryKey: ['sr-simple-threads'] });
        if (openThreadKey) {
          void qc.invalidateQueries({ queryKey: ['sr-simple-thread-detail'] });
        }
      }
      if (debouncedQuery.length > 0 && (scope === 'frames' || scope === null)) {
        void qc.invalidateQueries({ queryKey: ['sr-simple-search', debouncedQuery] });
      }
    },
    [dayKey, debouncedQuery, isToday, openThreadKey, qc, section, selectedMoment],
  );
  const flushLiveRefreshRef = useRef(flushLiveRefresh);
  flushLiveRefreshRef.current = flushLiveRefresh;

  useEffect(() => {
    return () => {
      if (trailingRefreshTimerRef.current !== null) {
        window.clearTimeout(trailingRefreshTimerRef.current);
        trailingRefreshTimerRef.current = null;
      }
    };
  }, []);

  useEvent('screen-record-changed', (scope) => {
    if (scope === 'settings') {
      void qc.invalidateQueries({ queryKey: ['sr-simple-live-tick'] });
      return;
    }
    if (document.visibilityState !== 'visible') return;
    const now = Date.now();
    const elapsed = now - lastLiveRefreshRef.current;
    if (elapsed < 6_000) {
      if (scope === null || trailingScopeRef.current !== null) {
        trailingScopeRef.current = scope === null ? null : (trailingScopeRef.current ?? scope);
      }
      if (trailingRefreshTimerRef.current === null) {
        trailingRefreshTimerRef.current = window.setTimeout(() => {
          trailingRefreshTimerRef.current = null;
          const pendingScope = trailingScopeRef.current;
          trailingScopeRef.current = null;
          if (document.visibilityState === 'visible') {
            flushLiveRefreshRef.current(pendingScope);
          }
        }, 6_000 - elapsed);
      }
      return;
    }
    if (trailingRefreshTimerRef.current !== null) {
      window.clearTimeout(trailingRefreshTimerRef.current);
      trailingRefreshTimerRef.current = null;
      trailingScopeRef.current = null;
    }
    flushLiveRefresh(scope);
  });

  // 后台本地 OCR 补识完成时自动刷新当前搜索结果，刚补识出的画面即刻出现
  useEvent('screen-record-local-ocr-progress', (st) => {
    if (!st.running && st.succeeded > 0 && debouncedQuery.length > 0) {
      void qc.invalidateQueries({ queryKey: ['sr-simple-search', debouncedQuery] });
    }
  });

  // 切回独立简洁窗口时轻刷今日与录制状态（4s 节流防高频切窗抖动）
  useEffect(() => {
    const onFocus = () => {
      void qc.invalidateQueries({ queryKey: ['sr-simple-live-tick'] });
      const now = Date.now();
      if (now - lastLiveRefreshRef.current < 4_000) return;
      lastLiveRefreshRef.current = now;
      if (isToday) {
        void qc.invalidateQueries({ queryKey: ['sr-simple-day', dayKey] });
        if (section === 'canvas') {
          void qc.invalidateQueries({ queryKey: ['sr-simple-canvas', dayKey] });
        }
      }
      if (section === 'threads') {
        void qc.invalidateQueries({ queryKey: ['sr-simple-threads'] });
      }
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [dayKey, isToday, qc, section]);

  const dayQuery = useQuery({
    queryKey: ['sr-simple-day', dayKey],
    queryFn: () => screenRecord.simpleDay(dayKey),
    enabled: section === 'day' || section === 'timeline' || pickingDay,
    placeholderData: keepPreviousData,
  });

  const canvasQuery = useQuery({
    queryKey: ['sr-simple-canvas', dayKey],
    queryFn: () => screenRecord.simpleCanvas(dayKey),
    enabled: section === 'canvas',
    placeholderData: keepPreviousData,
  });

  const threadsQuery = useQuery({
    queryKey: ['sr-simple-threads', dayKey, threadsScopeDays],
    queryFn: () => screenRecord.simpleThreads(dayKey, threadsScopeDays),
    // 主题详情打开期间也保持活跃，使合并/重命名后「合并到…」菜单实时刷新且从今日页钻入也能列出全部历史主题
    enabled: section === 'threads',
    placeholderData: keepPreviousData,
  });

  const threadDetailQuery = useInfiniteQuery({
    queryKey: ['sr-simple-thread-detail', openThreadKey, dayKey, threadDetailDays],
    queryFn: ({ pageParam }) =>
      screenRecord.simpleThreadDetail(openThreadKey!, dayKey, threadDetailDays, pageParam, 14),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) =>
      lastPage.hasMore ? (lastPage.nextBeforeDayKey ?? undefined) : undefined,
    enabled: section === 'threads' && Boolean(openThreadKey),
    placeholderData: keepPreviousData,
  });

  const mergedThreadDetail = useMemo<SimpleThreadDetailPayload | null>(() => {
    const pages = threadDetailQuery.data?.pages;
    if (!pages || pages.length === 0) return null;
    const first = pages[0]!;
    if (pages.length === 1) return first;
    const seenDays = new Set<string>();
    const mergedDays: SimpleThreadDetailPayload['days'] = [];
    for (const p of pages) {
      for (const d of p.days) {
        if (!seenDays.has(d.dayKey)) {
          seenDays.add(d.dayKey);
          mergedDays.push(d);
        }
      }
    }
    const last = pages[pages.length - 1]!;
    return {
      ...first,
      days: mergedDays,
      hasMore: last.hasMore,
      nextBeforeDayKey: last.nextBeforeDayKey,
    };
  }, [threadDetailQuery.data]);

  const momentDetailQuery = useQuery({
    queryKey: ['sr-simple-moment-detail', selectedMoment?.dayKey, selectedMoment?.id],
    queryFn: () => screenRecord.simpleMomentDetail(selectedMoment!.dayKey, selectedMoment!.id),
    enabled: Boolean(selectedMoment),
  });

  const inThreadDetail = section === 'threads' && Boolean(openThreadKey);

  const searchQuery = useQuery({
    queryKey: ['sr-simple-search', debouncedQuery],
    queryFn: () => screenRecord.simpleSearch(debouncedQuery, null, 48),
    enabled: debouncedQuery.length > 0 && section !== 'canvas' && !inThreadDetail,
    placeholderData: debouncedQuery.length > 0 ? keepPreviousData : undefined,
  });

  const handleLoadMoreThreadDays = useCallback(() => {
    if (
      !threadDetailQuery.isPlaceholderData &&
      threadDetailQuery.hasNextPage &&
      !threadDetailQuery.isFetchingNextPage
    ) {
      void threadDetailQuery.fetchNextPage();
    }
  }, [threadDetailQuery]);

  const availableMergeThreads = useMemo(() => {
    const map = new Map<string, string>();
    for (const tile of threadsQuery.data?.tiles ?? []) {
      map.set(tile.key, tile.name);
    }
    for (const t of dayQuery.data?.threads ?? []) {
      if (!map.has(t.key)) map.set(t.key, t.name);
    }
    return Array.from(map.entries()).map(([key, name]) => ({ key, name }));
  }, [dayQuery.data?.threads, threadsQuery.data?.tiles]);

  const selectDay = useCallback(
    (dk: string) => {
      if (dk > today) return;
      setDayKey(dk);
      setSelectedMoment(null);
      setSelectedFrameId(null);
      setExpandedFrameId(null);
      setTitleScrolledAway(false);
      setScrolled(false);
      if (mainScrollRef.current) mainScrollRef.current.scrollTop = 0;
    },
    [today],
  );

  const showSection = useCallback((next: SimpleSection, viaKeyboard = false) => {
    nextSegInstantRef.current = viaKeyboard;
    setSelectedMoment(null);
    setSelectedFrameId(null);
    setExpandedFrameId(null);
    setSection(next);
    setOpenThreadKey(null);
    setQuery('');
    setTitleScrolledAway(false);
    setScrolled(false);
    if (mainScrollRef.current) mainScrollRef.current.scrollTop = 0;
  }, []);

  const shiftDay = useCallback(
    (delta: number) => {
      const next = shiftDayKey(dayKey, delta);
      selectDay(next);
    },
    [dayKey, selectDay],
  );

  const handleOpenMoment = useCallback(
    (dk: string, moment: SimpleMoment, frameId?: number | null) => {
      const cur = selectedMoment;
      // 再次点击当前已选中的卡片（含通过合并子会话搜索命中的情况）时平滑收起详情栏；
      // 若传入了明确扫帧目标且与当前帧不同，则直接切换到该帧而不误关详情栏
      const sameMoment =
        Boolean(cur) &&
        cur!.dayKey === dk &&
        (cur!.id === moment.id || moment.sessionIds.includes(cur!.id));
      if (sameMoment) {
        if (frameId != null && frameId !== selectedFrameId) {
          setSelectedFrameId(frameId);
          return;
        }
        setSelectedMoment(null);
        setSelectedFrameId(null);
        setExpandedFrameId(null);
        return;
      }
      setSelectedMoment({ dayKey: dk, id: moment.id, snapshot: moment });
      setSelectedFrameId(frameId ?? moment.cover?.id ?? null);
    },
    [selectedFrameId, selectedMoment],
  );

  const handleOpenThread = useCallback((tk: string) => {
    setSection('threads');
    setOpenThreadKey(tk);
    setThreadDetailDays(0);
    setQuery('');
    setSelectedMoment(null);
    setSelectedFrameId(null);
    setExpandedFrameId(null);
    setTitleScrolledAway(false);
    setScrolled(false);
    if (mainScrollRef.current) mainScrollRef.current.scrollTop = 0;
  }, []);

  const handleOpenSearchHit = useCallback((hit: SimpleSearchHit) => {
    setDayKey(hit.dayKey);
    setQuery('');
    setSection('day');
    setExpandedFrameId(null);
    setTitleScrolledAway(false);
    setScrolled(false);
    if (mainScrollRef.current) mainScrollRef.current.scrollTop = 0;
    if (hit.momentId !== null) {
      setSelectedMoment({ dayKey: hit.dayKey, id: hit.momentId });
      setSelectedFrameId(hit.frame.id);
    } else {
      setSelectedMoment(null);
      setSelectedFrameId(null);
    }
  }, []);

  const handlePolishHeadline = useCallback(
    (targetDayKey: string) => {
      if (polishingDayKey !== null) return;
      if (headlineFeedbackTimerRef.current !== null) {
        window.clearTimeout(headlineFeedbackTimerRef.current);
        headlineFeedbackTimerRef.current = null;
      }
      setHeadlineFeedback(null);
      setPolishingDayKey(targetDayKey);
      void screenRecord
        .simplePolishHeadline(targetDayKey)
        .then(() => {
          invalidateAll();
          if (!mountedRef.current) return;
          notify.success(isZh ? '已用 AI 润色今日大标题' : 'Headline polished');
          if (currentDayKeyRef.current !== targetDayKey) return;
          const msg = isZh ? '已用 AI 润色' : 'Polished with AI';
          setHeadlineFeedback({ kind: 'success', text: msg });
          headlineFeedbackTimerRef.current = window.setTimeout(() => {
            if (mountedRef.current) setHeadlineFeedback(null);
          }, 2800);
        })
        .catch((err) => {
          if (!mountedRef.current) return;
          const raw = err instanceof Error ? err.message : String(err);
          const text =
            raw.replace(/^Error:\s*/i, '').trim() ||
            (isZh ? 'AI 润色失败' : 'Failed to polish headline');
          notify.error(text);
          if (currentDayKeyRef.current !== targetDayKey) return;
          setHeadlineFeedback({ kind: 'error', text });
          headlineFeedbackTimerRef.current = window.setTimeout(() => {
            if (mountedRef.current) setHeadlineFeedback(null);
          }, 6500);
        })
        .finally(() => {
          if (mountedRef.current) setPolishingDayKey(null);
        });
    },
    [invalidateAll, isZh, polishingDayKey],
  );

  const trackingEnabled = liveTickQuery.data?.trackingEnabled ?? true;
  const capturePaused = liveTickQuery.data?.capturePaused ?? false;

  const handleTogglePause = useCallback(() => {
    if (!trackingEnabled) {
      void screenRecord.openSettingsWindow().catch(notify.error);
      return;
    }
    const nextPaused = !capturePaused;
    void screenRecord
      .setPaused(nextPaused)
      .then(() => {
        void qc.invalidateQueries({ queryKey: ['sr-simple-live-tick'] });
        notify.success(
          nextPaused
            ? isZh
              ? '已暂停屏幕记录'
              : 'Screen capture paused'
            : isZh
              ? '已恢复屏幕记录'
              : 'Screen capture resumed',
        );
      })
      .catch(notify.error);
  }, [capturePaused, isZh, qc, trackingEnabled]);

  const handleTitlebarContextMenu = async (e: React.MouseEvent) => {
    e.preventDefault();
    const items: NativeItem[] = [
      {
        label: !trackingEnabled
          ? isZh
            ? '开启屏幕时间录制…'
            : 'Enable Screen Time…'
          : capturePaused
            ? isZh
              ? '恢复录制'
              : 'Resume Capture'
            : isZh
              ? '暂停录制'
              : 'Pause Capture',
        onSelect: handleTogglePause,
      },
      {
        label: `${isZh ? '主题现场唤回面板…' : 'Resume Palette…'}  ${shortcutLabel('Ctrl+Shift+R')}`,
        onSelect: () => void screenRecord.toggleResumeWindow().catch(notify.error),
      },
      {
        label: isZh ? '切换到完整工作台模式' : 'Switch to Full Workspace Mode',
        onSelect: () => {
          void updateSettings((d) => {
            d.screenRecord.uiMode = 'full';
          })
            .then(() => screenRecord.openWindow('overview'))
            .then(() => getCurrentWindow().close())
            .catch(notify.error);
        },
      },
      {
        label: isZh ? '查看周报 / 月报…' : 'Weekly / Monthly Report…',
        onSelect: () => setReportModal({ open: true, kind: 'week', anchorDayKey: null }),
      },
      {
        label: isZh ? '屏幕时间设置…' : 'Screen Time Settings…',
        onSelect: () => void screenRecord.openSettingsWindow().catch(notify.error),
      },
    ];
    await popupMenu(items);
  };

  const sectionLabel = (s: SimpleSection) => {
    if (isZh) {
      switch (s) {
        case 'day':
          return '今日';
        case 'timeline':
          return '时间轴';
        case 'canvas':
          return '画布';
        case 'threads':
          return '主题';
      }
    }
    switch (s) {
      case 'day':
        return 'Day';
      case 'timeline':
        return 'Timeline';
      case 'canvas':
        return 'Canvas';
      case 'threads':
        return 'Threads';
    }
  };

  const showSearchResults = query.trim().length > 0 && section !== 'canvas' && !inThreadDetail;
  const inThreadsOverview = section === 'threads' && !openThreadKey;
  // 点击即刻启动展开动效（零等待异步 IPC），若详情查询尚未返回则先以卡片快照乐观渲染
  const optimisticDetail = useMemo<SimpleMomentDetailPayload | null>(() => {
    const snap = selectedMoment?.snapshot;
    if (!snap) return null;
    return {
      moment: snap,
      frames: snap.cover ? [snap.cover] : [],
      places: [],
      availableThreads: [],
    };
  }, [selectedMoment]);
  const detailMatchesSelection = Boolean(
    momentDetailQuery.data &&
      selectedMoment &&
      (momentDetailQuery.data.moment.id === selectedMoment.id ||
        momentDetailQuery.data.moment.sessionIds.includes(selectedMoment.id)),
  );
  const liveInspectorDetail = detailMatchesSelection
    ? momentDetailQuery.data!
    : optimisticDetail ?? null;
  // 拆分时刻切换新 ID 时保留上一份详情过渡，避免右侧抽屉先滑关再猛弹
  const keepOpenWhileTransitioning = Boolean(
    selectedMoment && momentDetailQuery.isPending && lastInspectorDetail,
  );
  const activeMomentId = liveInspectorDetail?.moment.id ?? selectedMoment?.id ?? null;
  const showInspector =
    !showSearchResults &&
    section !== 'canvas' &&
    !inThreadsOverview &&
    Boolean(selectedMoment) &&
    (Boolean(liveInspectorDetail) || keepOpenWhileTransitioning);

  // 无快照的时刻（来自搜索或画布）加载失败时主动清选择并提示，防止隐形卡死状态
  useEffect(() => {
    if (selectedMoment && !optimisticDetail && momentDetailQuery.isError) {
      setSelectedMoment(null);
      setSelectedFrameId(null);
      setExpandedFrameId(null);
      notify.error(momentDetailQuery.error);
    }
  }, [momentDetailQuery.error, momentDetailQuery.isError, optimisticDetail, selectedMoment]);

  // 关闭 Inspector 时仅保留 340ms（覆盖 300ms 右滑收起动画）后释放详情对象，避免常驻大帧列表
  useEffect(() => {
    if (liveInspectorDetail) {
      setLastInspectorDetail(liveInspectorDetail);
      return;
    }
    if (!showInspector) {
      const id = window.setTimeout(() => setLastInspectorDetail(null), 340);
      return () => window.clearTimeout(id);
    }
  }, [showInspector, liveInspectorDetail]);

  // 1:1 对齐 MainView.swift 快捷键（Ctrl+1..4 切页、Ctrl+[/] 切日、Ctrl+F 聚焦搜索、Space 放大、Esc 逐层退出）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      const mod = e.ctrlKey || e.metaKey;
      const lowerKey = e.key.toLowerCase();
      const active = document.activeElement as HTMLElement | null;
      const inInput = Boolean(
        active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable),
      );

      if (mod && e.shiftKey && lowerKey === 'r') {
        e.preventDefault();
        void screenRecord.toggleResumeWindow().catch(notify.error);
        return;
      }
      if (mod && lowerKey === 'f') {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
        return;
      }
      if (mod && e.key === '1') {
        e.preventDefault();
        showSection('day', true);
        return;
      }
      if (mod && e.key === '2') {
        e.preventDefault();
        showSection('timeline', true);
        return;
      }
      if (mod && e.key === '3') {
        e.preventDefault();
        showSection('canvas', true);
        return;
      }
      if (mod && e.key === '4') {
        e.preventDefault();
        showSection('threads', true);
        return;
      }
      if (mod && lowerKey === 'd' && section !== 'threads' && !showSearchResults) {
        e.preventDefault();
        setPickingDay((v) => !v);
        return;
      }
      if (mod && e.key === '[' && section !== 'threads' && !showSearchResults) {
        e.preventDefault();
        shiftDay(-1);
        return;
      }
      if (mod && e.key === ']' && section !== 'threads' && !showSearchResults) {
        e.preventDefault();
        shiftDay(1);
        return;
      }
      if (
        e.key === ' ' &&
        !inInput &&
        !active?.closest('button, a') &&
        showInspector &&
        expandedFrameId === null
      ) {
        const detail = liveInspectorDetail;
        const fid =
          selectedFrameId ??
          detail?.frames[Math.floor((detail?.frames.length ?? 0) / 2)]?.id ??
          detail?.moment.cover?.id;
        if (fid) {
          e.preventDefault();
          setExpandedFrameId(fid);
        }
        return;
      }
      if (e.key === 'Escape') {
        if (document.querySelector('[role="dialog"]')) return;
        if (pickingDay) {
          setPickingDay(false);
        } else if (expandedFrameId !== null) {
          setExpandedFrameId(null);
        } else if (showInspector && selectedMoment) {
          setSelectedMoment(null);
          setSelectedFrameId(null);
        } else if (query.length > 0) {
          setQuery('');
          searchRef.current?.blur();
        } else if (selectedMoment) {
          setSelectedMoment(null);
          setSelectedFrameId(null);
        } else if (openThreadKey) {
          setOpenThreadKey(null);
          setTitleScrolledAway(false);
          setScrolled(false);
          if (mainScrollRef.current) mainScrollRef.current.scrollTop = 0;
        } else if (inInput) {
          active?.blur();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    expandedFrameId,
    liveInspectorDetail,
    openThreadKey,
    pickingDay,
    query.length,
    section,
    selectedFrameId,
    selectedMoment,
    shiftDay,
    showInspector,
    showSearchResults,
    showSection,
  ]);

  // 测量顶栏四段胶囊活跃项坐标，驱动物理平滑滑块（键盘切换保持 0ms 即时响应）
  useLayoutEffect(() => {
    const measure = (instant: boolean) => {
      const btn = segBtnRefs.current[section];
      if (!btn) return;
      setSegThumb({ left: btn.offsetLeft, width: btn.offsetWidth, instant });
    };
    measure(nextSegInstantRef.current);
    nextSegInstantRef.current = false;

    const wrap = segWrapRef.current;
    if (!wrap || typeof ResizeObserver === 'undefined') return;
    const obs = new ResizeObserver(() => measure(true));
    obs.observe(wrap);
    return () => obs.disconnect();
  }, [section, isZh]);

  const inspectorDetail = liveInspectorDetail ?? lastInspectorDetail;
  const win = getCurrentWindow();

  return (
    <div
      className="sc-win"
      data-assets-ready={dataDirReady ? 'true' : 'false'}
      data-maximized={maximized ? 'true' : 'false'}
      onClick={() => {
        if (pickingDay) setPickingDay(false);
      }}
    >
      {/* 1:1 唯一统一顶栏（左日期 / 中搜索 / 右四段胶囊 + 极简窗控） */}
      <header
        className="sc-topbar"
        data-tauri-drag-region
        onContextMenu={(e) => void handleTitlebarContextMenu(e)}
      >
        <div className="sc-topbar__left" data-tauri-drag-region>
          {showSearchResults ? null : section === 'threads' && openThreadKey ? (
            <>
              <button
                type="button"
                className="sc-round-btn"
                title={isZh ? '返回全部主题' : 'All threads'}
                onClick={() => {
                  setOpenThreadKey(null);
                  setQuery('');
                  setSelectedMoment(null);
                  setTitleScrolledAway(false);
                  setScrolled(false);
                  if (mainScrollRef.current) mainScrollRef.current.scrollTop = 0;
                }}
              >
                <ChevronLeft size={14} strokeWidth={2} />
              </button>
              {titleScrolledAway && mergedThreadDetail && (
                <div className="sc-nav-thread">
                  <ThreadMark
                    iconRelPath={mergedThreadDetail.iconRelPath}
                    colorIndex={mergedThreadDetail.colorIndex}
                    name={mergedThreadDetail.name}
                    size={18}
                    isDark={isDark}
                  />
                  <span className="sc-nav-thread__name">{mergedThreadDetail.name}</span>
                </div>
              )}
            </>
          ) : section !== 'threads' ? (
            <>
              <button
                type="button"
                className="sc-round-btn"
                title={`${isZh ? '前一天' : 'Previous day'}  ${shortcutLabel('Ctrl+[')}`}
                onClick={() => shiftDay(-1)}
              >
                <ChevronLeft size={14} strokeWidth={2} />
              </button>
              <button
                type="button"
                className="sc-day-trigger"
                data-open={pickingDay ? 'true' : 'false'}
                onClick={(e) => {
                  e.stopPropagation();
                  setPickingDay((v) => !v);
                }}
              >
                <span>{formatDayChip(dayKey, isZh)}</span>
                <ChevronDown size={11} strokeWidth={2.2} style={{ color: 'var(--sc-ink5)' }} />
              </button>
              <button
                type="button"
                className="sc-round-btn"
                disabled={isToday}
                title={`${isZh ? '后一天' : 'Next day'}  ${shortcutLabel('Ctrl+]')}`}
                onClick={() => shiftDay(1)}
              >
                <ChevronRight size={14} strokeWidth={2} />
              </button>
            </>
          ) : null}
        </div>

        <div className="sc-topbar__center" data-tauri-drag-region>
          <div className="sc-search">
            <Search size={13} strokeWidth={2} className="sc-search__icon" />
            <input
              ref={searchRef}
              type="text"
              className="sc-search__input"
              value={query}
              placeholder={
                section === 'canvas'
                  ? isZh
                    ? '在今天画布中查找'
                    : 'Find on this day'
                  : inThreadDetail
                    ? isZh
                      ? '在此主题中筛选'
                      : 'Filter in this thread'
                    : isZh
                      ? '搜索你看过的一切'
                      : 'Search everything you have seen'
              }
              onChange={(e) => {
                setQuery(e.target.value);
                setExpandedFrameId(null);
              }}
            />
            {query.length === 0 ? (
              <span className="sc-search__kbd sc-mono">{shortcutLabel('Ctrl+F')}</span>
            ) : (
              <>
                {section === 'canvas' && (
                  <button
                    type="button"
                    className="sc-search__action"
                    onClick={() => setSection('day')}
                  >
                    {isZh ? '全部日期' : 'All days'}
                  </button>
                )}
                {inThreadDetail && (
                  <button
                    type="button"
                    className="sc-search__action"
                    onClick={() => setOpenThreadKey(null)}
                  >
                    {isZh ? '全部记录' : 'All history'}
                  </button>
                )}
                <button
                  type="button"
                  className="sc-search__clear"
                  onClick={() => setQuery('')}
                >
                  <XCircle size={14} strokeWidth={1.8} />
                </button>
              </>
            )}
          </div>
        </div>

        <div className="sc-topbar__right" data-tauri-drag-region>
          <div ref={segWrapRef} className="sc-seg" role="tablist">
            {segThumb && (
              <span
                aria-hidden="true"
                className="sc-seg__thumb"
                data-instant={segThumb.instant ? 'true' : 'false'}
                style={{
                  transform: `translateX(${segThumb.left}px)`,
                  width: segThumb.width,
                  opacity: showSearchResults ? 0 : 1,
                }}
              />
            )}
            {SECTIONS.map((s) => (
              <button
                key={s}
                ref={(el) => {
                  segBtnRefs.current[s] = el;
                }}
                type="button"
                role="tab"
                aria-selected={section === s && !showSearchResults}
                className="sc-seg__btn"
                data-active={section === s && !showSearchResults ? 'true' : 'false'}
                onClick={() => showSection(s, false)}
              >
                {sectionLabel(s)}
              </button>
            ))}
          </div>

          {!isMac && (
            <div className="sc-win-ctrls">
              <button
                type="button"
                className="sc-win-ctrl"
                aria-label="Minimize"
                onClick={() => void win.minimize()}
              >
                <Minus size={13} strokeWidth={1.8} />
              </button>
              <button
                type="button"
                className="sc-win-ctrl"
                aria-label="Maximize"
                onClick={() => void win.toggleMaximize()}
              >
                <Square size={10} strokeWidth={1.8} />
              </button>
              <button
                type="button"
                className="sc-win-ctrl sc-win-ctrl--close"
                aria-label="Close"
                onClick={() => void win.close()}
              >
                <X size={13} strokeWidth={1.8} />
              </button>
            </div>
          )}
        </div>
      </header>

      {pickingDay && (
        <SimpleDayPicker
          dayKey={dayKey}
          activeDays={dayQuery.data?.activeDaysInMonth ?? []}
          isZh={isZh}
          onSelect={selectDay}
          onClose={() => setPickingDay(false)}
        />
      )}

      {/* 主体：主视图 + 1px hairline + 400px Inspector */}
      <div className="sc-body">
        <div
          ref={mainScrollRef}
          className="sc-main"
          data-inspector-open={showInspector ? 'true' : 'false'}
          style={section === 'canvas' && !showSearchResults ? { overflow: 'hidden' } : undefined}
          onClick={(e) => {
            if (!showInspector) return;
            const target = e.target as HTMLElement | null;
            // 点击左侧空白区域（非交互按钮/卡片/轨道）平滑收起详情栏
            if (target && !target.closest('button, a, input, .sc-strip__track-wrap, .sc-thread-sec__head, .sc-tl__col-head')) {
              setSelectedMoment(null);
              setSelectedFrameId(null);
            }
          }}
          onScroll={(e) => {
            const top = e.currentTarget.scrollTop;
            setScrolled(top > 70);
            setTitleScrolledAway(top > 80);
          }}
        >
          {showSearchResults ? (
            searchQuery.data && (
              <SimpleSearchView
                data={searchQuery.data}
                currentQuery={query.trim()}
                isZh={isZh}
                onOpenHit={handleOpenSearchHit}
                onRefreshSearch={() => {
                  if (debouncedQuery.length > 0) {
                    void qc.invalidateQueries({ queryKey: ['sr-simple-search', debouncedQuery] });
                  }
                }}
              />
            )
          ) : section === 'day' ? (
            dayQuery.data && (
              <SimpleDayView
                data={dayQuery.data}
                isDark={isDark}
                isZh={isZh}
                selectedMomentId={activeMomentId}
                scrolled={scrolled}
                polishingHeadline={polishingDayKey === dayQuery.data.dayKey}
                headlineFeedback={headlineFeedback}
                trackingEnabled={trackingEnabled}
                capturePaused={capturePaused}
                onTogglePause={handleTogglePause}
                onSelectMoment={(m, fid) => handleOpenMoment(dayQuery.data.dayKey, m, fid)}
                onOpenThread={handleOpenThread}
                onSelectDay={selectDay}
                onPolishHeadline={() => handlePolishHeadline(dayQuery.data.dayKey)}
              />
            )
          ) : section === 'timeline' ? (
            dayQuery.data && (
              <SimpleTimelineView
                data={dayQuery.data}
                isDark={isDark}
                isZh={isZh}
                selectedMomentId={activeMomentId}
                onSelectMoment={(m, fid) => handleOpenMoment(dayQuery.data.dayKey, m, fid)}
                onOpenThread={handleOpenThread}
              />
            )
          ) : section === 'canvas' ? (
            canvasQuery.data && (
              <SimpleCanvasView
                data={canvasQuery.data}
                query={query}
                isDark={isDark}
                isZh={isZh}
                onSelectDay={selectDay}
                onOpenMoment={(mid, fid) => {
                  const targetDk = canvasQuery.data.dayKey;
                  setDayKey(targetDk);
                  setSection('day');
                  setSelectedMoment({ dayKey: targetDk, id: mid });
                  setSelectedFrameId(fid ?? null);
                }}
              />
            )
          ) : openThreadKey ? (
            mergedThreadDetail && (
              <SimpleThreadDetailView
                key={openThreadKey}
                data={mergedThreadDetail}
                scopeDays={threadDetailDays}
                filterQuery={query}
                allThreads={availableMergeThreads}
                hasMore={!threadDetailQuery.isPlaceholderData && Boolean(threadDetailQuery.hasNextPage)}
                loadingMore={threadDetailQuery.isFetchingNextPage}
                isDark={isDark}
                isZh={isZh}
                selectedMomentId={activeMomentId}
                onChangeScopeDays={(d) => {
                  setThreadDetailDays(d);
                  setTitleScrolledAway(false);
                  setScrolled(false);
                  if (mainScrollRef.current) mainScrollRef.current.scrollTop = 0;
                }}
                onLoadMore={handleLoadMoreThreadDays}
                onSelectMoment={handleOpenMoment}
                onSearchGlobal={() => setOpenThreadKey(null)}
                onMergedTo={handleOpenThread}
                onMutated={invalidateAll}
              />
            )
          ) : (
            threadsQuery.data && (
              <SimpleThreadsView
                data={threadsQuery.data}
                dayKey={dayKey}
                scopeDays={threadsScopeDays}
                isDark={isDark}
                isZh={isZh}
                onChangeScopeDays={(d) => {
                  setThreadsScopeDays(d);
                  if (mainScrollRef.current) mainScrollRef.current.scrollTop = 0;
                }}
                onOpenThread={handleOpenThread}
                onMutated={invalidateAll}
              />
            )
          )}
        </div>

        <div
          className="sc-inspector-shell"
          data-open={showInspector ? 'true' : 'false'}
          aria-hidden={!showInspector}
        >
          <div className="sc-inspector-sep" />
          {inspectorDetail && (
            <SimpleInspector
              detail={inspectorDetail}
              selectedFrameId={selectedFrameId}
              open={showInspector}
              lightboxOpen={expandedFrameId !== null}
              isDark={isDark}
              isZh={isZh}
              onSelectFrame={(fid) => setSelectedFrameId(fid)}
              onExpandFrame={(fid) => setExpandedFrameId(fid)}
              onClose={() => {
                setSelectedMoment(null);
                setSelectedFrameId(null);
                setExpandedFrameId(null);
              }}
              onOpenThread={handleOpenThread}
              onMutated={invalidateAll}
              onSplit={(newId, frameId) => {
                setSelectedMoment((cur) => (cur ? { dayKey: cur.dayKey, id: newId } : null));
                setSelectedFrameId(frameId);
                invalidateAll();
              }}
              onDeleted={() => {
                setSelectedMoment(null);
                setSelectedFrameId(null);
                setExpandedFrameId(null);
                invalidateAll();
              }}
            />
          )}
        </div>

        {expandedFrameId !== null && liveInspectorDetail && (
          <SimpleLightbox
            detail={liveInspectorDetail}
            expandedFrameId={expandedFrameId}
            isDark={isDark}
            onSelectFrame={(fid) => {
              setSelectedFrameId(fid);
              setExpandedFrameId(fid);
            }}
            onClose={() => setExpandedFrameId(null)}
          />
        )}
      </div>
      <ScreenTimeReportModal
        open={reportModal.open}
        initialKind={reportModal.kind}
        initialAnchorDayKey={reportModal.anchorDayKey}
        onClose={() => setReportModal((cur) => ({ ...cur, open: false }))}
      />
      <MondayWeeklyReportDialog
        onOpenReport={(weekMonday) =>
          setReportModal({ open: true, kind: 'week', anchorDayKey: weekMonday })
        }
      />
    </div>
  );
}
