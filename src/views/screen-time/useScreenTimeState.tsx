import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { useEvent } from '@/lib/events';
import { screenRecord } from '@/lib/ipc';
import { useSettings } from '@/lib/settings';
import type {
  ScreenRecordLiveTick,
  SidebarSummary,
  SrAiSegmentRef,
  SrFrameItem,
  SrSessionItem,
} from '@/lib/types';

import { dayKeyOf, shiftDayKey, todayDayKey } from './format';
import {
  hasCompletedScreenTimeOnboarding,
  SCREEN_TIME_ONBOARDING_STORAGE_KEY,
} from './onboarding/screenTimeOnboardingModel';

export type ScreenTimeTab =
  | 'overview'
  | 'timeline'
  | 'apps'
  | 'moments'
  | 'favorites'
  | 'assistant'
  | 'rules'
  | 'storage'
  | 'settings';
export type ScreenTimePeriod = 'day' | 'week' | 'month';
export type TimelineSubView = 'frames' | 'calendar' | 'activities' | 'system';
export type MomentsSubView = 'events' | 'life';
export type AppsViewMode = 'list' | 'grid';
export type SettingsSubSection = 'recording' | 'ai';

const APPS_VIEW_MODE_KEY = 'clipflow.screenTime.appsViewMode.v1';
const TIMELINE_VIEW_KEY = 'clipflow.screenTime.timelineView.v1';
const MOMENTS_VIEW_KEY = 'clipflow.screenTime.momentsView.v1';
const SIDEBAR_OPEN_KEY = 'clipflow.screenTime.sidebarOpen.v1';

function loadAppsViewMode(): AppsViewMode {
  try {
    const raw = localStorage.getItem(APPS_VIEW_MODE_KEY);
    if (raw === 'list' || raw === 'grid') return raw;
  } catch {
    // ignore
  }
  return 'list';
}

function loadTimelineView(): TimelineSubView {
  try {
    const raw = localStorage.getItem(TIMELINE_VIEW_KEY);
    if (raw === 'frames' || raw === 'calendar' || raw === 'activities' || raw === 'system') return raw;
  } catch {
    // ignore
  }
  return 'frames';
}

function loadMomentsView(): MomentsSubView {
  try {
    const raw = localStorage.getItem(MOMENTS_VIEW_KEY);
    if (raw === 'events' || raw === 'life') return raw;
  } catch {
    // ignore
  }
  return 'events';
}

function loadSidebarOpen(fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(SIDEBAR_OPEN_KEY);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
  } catch {
    // ignore
  }
  return fallback;
}

interface ScreenTimeContextValue {
  tab: ScreenTimeTab;
  setTab: (tab: ScreenTimeTab) => void;
  /** 兼容新旧入口标识的统一路由（供独立窗口事件与子页跳转使用） */
  navigate: (target: string) => void;
  period: ScreenTimePeriod;
  setPeriod: (period: ScreenTimePeriod) => void;
  timelineView: TimelineSubView;
  setTimelineView: (view: TimelineSubView) => void;
  momentsView: MomentsSubView;
  setMomentsView: (view: MomentsSubView) => void;
  appsView: AppsViewMode;
  setAppsView: (view: AppsViewMode) => void;
  settingsSection: SettingsSubSection;
  setSettingsSection: (section: SettingsSubSection) => void;
  dayKey: string;
  setDayKey: (dayKey: string) => void;
  stepDate: (dir: -1 | 1) => void;
  jumpToday: () => void;
  sidebarOpen: boolean;
  setSidebarOpen: (open: boolean) => void;
  selectedProjectId: string | null;
  setSelectedProjectId: (id: string | null) => void;
  privacyBlur: boolean;
  togglePrivacyBlur: () => void;
  capturePaused: boolean;
  toggleCapturePaused: () => void;
  manualOpen: boolean;
  setManualOpen: (open: boolean) => void;
  manualDraftRange: { startMs: number; endMs: number } | null;
  openManualWithRange: (startMs: number, endMs: number) => void;
  editingManualSession: SrSessionItem | null;
  openManualEdit: (session: SrSessionItem) => void;
  projectModalOpen: boolean;
  setProjectModalOpen: (open: boolean) => void;
  pendingAskSegment: SrAiSegmentRef | null;
  setPendingAskSegment: (seg: SrAiSegmentRef | null) => void;
  askAboutSegment: (seg: SrAiSegmentRef) => void;
  pendingAskFrame: SrFrameItem | null;
  setPendingAskFrame: (frame: SrFrameItem | null) => void;
  askAboutFrame: (frame: SrFrameItem) => void;
  /** 从截图详情「在时间线中定位」传入的目标帧 ID */
  locatedFrameId: number | null;
  setLocatedFrameId: (id: number | null) => void;
  locateFrameInTimeline: (frame: SrFrameItem) => void;
  /** 首次使用屏幕时间与记忆的欢迎引导弹窗态 */
  onboardingOpen: boolean;
  completeOnboarding: () => void;
  replayOnboarding: () => void;
  sidebarSummary: SidebarSummary | undefined;
  liveTick: ScreenRecordLiveTick | undefined;
}

const ALL_SCREEN_RECORD_QUERY_KEYS: readonly (readonly string[])[] = [
  ['sr-sidebar'],
  ['sr-day'],
  ['sr-week'],
  ['sr-month'],
  ['sr-apps'],
  ['sr-app-detail'],
  ['sr-events'],
  ['sr-rules'],
  ['sr-projects'],
  ['sr-storage-overview'],
  ['sr-maint-preview'],
  ['sr-life-overview'],
  ['sr-pulse-range'],
  ['sr-pulse-config'],
  ['sr-pulse-categories'],
  ['sr-favorites'],
  ['sr-day-frames'],
];

/** 按后端变更范围返回主工作台即时失效的 TanStack Query key 集合（P2-01 / Item 3）：
 * - `frames` 仅即时失效轻量查询（`sr-day-frames` / `sr-favorites`），不再每帧触发含全库 `SUM(bytes)` 的 `sr-sidebar` / `sr-apps` / `sr-app-detail`；
 * - `storage` 补齐 `sr-apps`/`sr-app-detail`/`sr-dynamics-day`；`sessions` 补齐 `sr-day-gaps`。 */
export function queryKeysForScreenRecordChange(scope?: string | null): readonly (readonly string[])[] {
  switch (scope) {
    case 'frames':
      return [['sr-day-frames'], ['sr-favorites']];
    case 'sessions':
      return [
        ['sr-sidebar'],
        ['sr-day'],
        ['sr-day-gaps'],
        ['sr-week'],
        ['sr-month'],
        ['sr-apps'],
        ['sr-app-detail'],
        ['sr-pulse-range'],
      ];
    case 'apps':
      return [['sr-apps'], ['sr-app-detail'], ['sr-day'], ['sr-week'], ['sr-month'], ['sr-sidebar'], ['sr-day-frames'], ['sr-pulse-categories']];
    case 'rules':
      return [['sr-rules'], ['sr-day'], ['sr-week'], ['sr-month'], ['sr-apps'], ['sr-sidebar'], ['sr-pulse-categories']];
    case 'projects':
      return [['sr-projects'], ['sr-sidebar'], ['sr-day'], ['sr-week'], ['sr-month']];
    case 'events':
      return [['sr-events'], ['sr-day'], ['sr-dynamics-day']];
    case 'life':
      return [['sr-life-overview']];
    case 'storage':
      return [
        ['sr-storage-overview'],
        ['sr-maint-preview'],
        ['sr-sidebar'],
        ['sr-day-frames'],
        ['sr-favorites'],
        ['sr-apps'],
        ['sr-app-detail'],
        ['sr-dynamics-day'],
      ];
    case 'pulse':
      return [['sr-pulse-range'], ['sr-pulse-config'], ['sr-pulse-categories']];
    case 'settings':
      return [['sr-sidebar'], ['sr-live'], ['sr-pulse-config']];
    default:
      return [...ALL_SCREEN_RECORD_QUERY_KEYS, ['sr-day-gaps'], ['sr-dynamics-day']];
  }
}

/** 独立设置窗按范围失效的查询键（确保主窗修改 Pulse 采集开关时设置窗 `sr-pulse-config` 同步刷新，杜绝配置回退，P2-01）。 */
export function queryKeysForSettingsWindowChange(scope?: string | null): readonly (readonly string[])[] {
  switch (scope) {
    case 'pulse':
      return [['sr-pulse-config']];
    case 'life':
    case 'events':
      return [];
    case 'settings':
      return [['sr-settings-live'], ['sr-settings-sidebar'], ['sr-ai-health'], ['sr-pulse-config']];
    case 'storage':
      return [['sr-settings-live'], ['sr-settings-sidebar'], ['sr-ai-health']];
    case 'frames':
      // 1 秒抓帧不刷新设置窗侧栏（避免触发全库 SUM(bytes)），仅更新实时状态
      return [['sr-settings-live']];
    case 'sessions':
    case 'apps':
    case 'rules':
    case 'projects':
      return [['sr-settings-live'], ['sr-settings-sidebar']];
    default:
      return [['sr-settings-live'], ['sr-settings-sidebar'], ['sr-ai-health'], ['sr-pulse-config']];
  }
}

export interface InvalidatorTimerApi {
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof globalThis.setTimeout>;
  clearTimeout: (id: ReturnType<typeof globalThis.setTimeout>) => void;
  now?: () => number;
}

/** 结合范围过滤与重聚合首尾限频（leading + trailing）的变更失效调度器（Item 3 / R4）：
 * - `frames` 即时失效轻量键，重聚合 `sr-apps`/`sr-app-detail` 最多每 `heavyMinIntervalMs` 触发一次；
 * - 受限期间若有新帧到来，仅登记一个尾部定时器在窗口结束时补刷，保证停帧后不会长期滞后；
 * - 其他范围已刷新 `sr-apps` 时自动取消重复尾部定时；组件卸载时调用 `dispose()` 清理定时器。 */
export function createScreenRecordInvalidator(
  invalidate: (queryKey: readonly string[]) => void,
  heavyMinIntervalMs = 15_000,
  timers: InvalidatorTimerApi = {
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (id) => globalThis.clearTimeout(id),
    now: () => Date.now(),
  },
) {
  let lastHeavyAppsRefreshMs = -Infinity;
  let trailingTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  let disposed = false;

  const cancelTrailing = () => {
    if (trailingTimer !== null) {
      timers.clearTimeout(trailingTimer);
      trailingTimer = null;
    }
  };

  const dispatch = (scope: string | null | undefined, nowMs: number = timers.now ? timers.now() : Date.now()) => {
    if (disposed) return;
    const keys = queryKeysForScreenRecordChange(scope);
    let refreshedApps = false;
    let refreshedAppDetail = false;
    for (const key of keys) {
      invalidate(key);
      if (key[0] === 'sr-apps') {
        refreshedApps = true;
      } else if (key[0] === 'sr-app-detail') {
        refreshedAppDetail = true;
      }
    }
    // 仅当两个重聚合键均已在本轮刷新时才取消尾部定时器，避免仅刷 sr-apps 的 rules 事件提前取消 sr-app-detail 尾刷（R4）
    if (refreshedApps && refreshedAppDetail) {
      cancelTrailing();
      lastHeavyAppsRefreshMs = nowMs;
      return;
    }
    if (scope === 'frames') {
      const elapsed = nowMs - lastHeavyAppsRefreshMs;
      if (elapsed >= heavyMinIntervalMs) {
        cancelTrailing();
        lastHeavyAppsRefreshMs = nowMs;
        invalidate(['sr-apps']);
        invalidate(['sr-app-detail']);
      } else if (trailingTimer === null) {
        const delay = Math.max(0, heavyMinIntervalMs - elapsed);
        trailingTimer = timers.setTimeout(() => {
          trailingTimer = null;
          if (disposed) return;
          lastHeavyAppsRefreshMs = timers.now ? timers.now() : Date.now();
          invalidate(['sr-apps']);
          invalidate(['sr-app-detail']);
        }, delay);
      }
    }
  };

  const dispose = () => {
    disposed = true;
    cancelTrailing();
  };

  return { dispatch, dispose };
}

const ScreenTimeContext = createContext<ScreenTimeContextValue | null>(null);

/** 跨午夜自动推进辅助（P2-10）：仅当用户当前停留在昨日“今天”时自动推进到新一天，浏览历史日保持不动。 */
export function resolveMidnightDayRollover(
  currentDayKey: string,
  prevTodayKey: string,
  nextTodayKey: string,
): string {
  if (prevTodayKey !== nextTodayKey && currentDayKey === prevTodayKey) {
    return nextTodayKey;
  }
  return currentDayKey;
}

export function ScreenTimeProvider({
  children,
  defaultSidebarOpen = true,
  active = true,
}: {
  children: ReactNode;
  defaultSidebarOpen?: boolean;
  /** 仅当屏幕时间工作台处于激活态（独立窗或主窗位于 screenTime 页）时才启用自动开始与高频轮询（P0-04） */
  active?: boolean;
}) {
  const qc = useQueryClient();
  const [tab, setTab] = useState<ScreenTimeTab>('overview');
  const [period, setPeriod] = useState<ScreenTimePeriod>('day');
  const [timelineView, setTimelineViewState] = useState<TimelineSubView>(loadTimelineView);
  const [momentsView, setMomentsViewState] = useState<MomentsSubView>(loadMomentsView);
  const [appsView, setAppsViewState] = useState<AppsViewMode>(loadAppsViewMode);
  const [settingsSection, setSettingsSection] = useState<SettingsSubSection>('recording');
  const [dayKey, setDayKey] = useState<string>(() => todayDayKey());
  const lastKnownTodayRef = useRef<string>(todayDayKey());

  // 跨午夜自动推进“今天”并刷新当日查询（定时轮询 + 窗口切回前台双兜底，P2-10）
  const checkMidnightRollover = useCallback(() => {
    const nextToday = todayDayKey();
    const prevToday = lastKnownTodayRef.current;
    if (nextToday === prevToday) return;
    lastKnownTodayRef.current = nextToday;
    setDayKey((cur) => resolveMidnightDayRollover(cur, prevToday, nextToday));
    void qc.invalidateQueries({ queryKey: ['sr-sidebar'] });
    void qc.invalidateQueries({ queryKey: ['sr-day'] });
    void qc.invalidateQueries({ queryKey: ['sr-live'] });
  }, [qc]);

  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(checkMidnightRollover, 30_000);
    return () => window.clearInterval(timer);
  }, [active, checkMidnightRollover]);

  const setTimelineView = useCallback((view: TimelineSubView) => {
    setTimelineViewState(view);
    try {
      localStorage.setItem(TIMELINE_VIEW_KEY, view);
    } catch {
      // ignore
    }
  }, []);

  const setMomentsView = useCallback((view: MomentsSubView) => {
    setMomentsViewState(view);
    try {
      localStorage.setItem(MOMENTS_VIEW_KEY, view);
    } catch {
      // ignore
    }
  }, []);

  const setAppsView = useCallback((view: AppsViewMode) => {
    setAppsViewState(view);
    try {
      localStorage.setItem(APPS_VIEW_MODE_KEY, view);
    } catch {
      // ignore
    }
  }, []);

  const navigate = useCallback((target: string) => {
    switch (target) {
      case 'overview':
      case 'apps':
      case 'favorites':
      case 'assistant':
      case 'rules':
      case 'storage':
        setTab(target);
        break;
      case 'timeline':
        setTab('timeline');
        break;
      case 'frames':
        setTimelineView('frames');
        setTab('timeline');
        break;
      case 'calendar':
        setTimelineView('calendar');
        setTab('timeline');
        break;
      case 'activities':
        setTimelineView('activities');
        setTab('timeline');
        break;
      case 'pulse':
      case 'system':
        setTimelineView('system');
        setTab('timeline');
        break;
      case 'moments':
      case 'events':
        setMomentsView('events');
        setTab('moments');
        break;
      case 'life':
        setMomentsView('life');
        setTab('moments');
        break;
      case 'settings':
        void screenRecord.openSettingsWindow('recording');
        break;
      case 'ai-settings':
        void screenRecord.openSettingsWindow('ai');
        break;
      case 'onboarding':
        setOnboardingOpen(true);
        break;
      default:
        break;
    }
  }, [setTimelineView, setMomentsView]);
  const [onboardingOpen, setOnboardingOpen] = useState<boolean>(
    () => !hasCompletedScreenTimeOnboarding(),
  );
  const completeOnboarding = useCallback(() => {
    try {
      localStorage.setItem(SCREEN_TIME_ONBOARDING_STORAGE_KEY, 'done');
    } catch {
      // ignore
    }
    setOnboardingOpen(false);
  }, []);
  const replayOnboarding = useCallback(() => {
    setOnboardingOpen(true);
  }, []);
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === SCREEN_TIME_ONBOARDING_STORAGE_KEY && e.newValue === 'done') {
        setOnboardingOpen(false);
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);
  const [sidebarOpen, setSidebarOpenState] = useState<boolean>(() => loadSidebarOpen(defaultSidebarOpen));
  const setSidebarOpen = useCallback((open: boolean) => {
    setSidebarOpenState(open);
    try {
      localStorage.setItem(SIDEBAR_OPEN_KEY, String(open));
    } catch {
      // ignore
    }
  }, []);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [manualOpen, setManualOpenState] = useState<boolean>(false);
  const [manualDraftRange, setManualDraftRange] = useState<{ startMs: number; endMs: number } | null>(null);
  const [editingManualSession, setEditingManualSession] = useState<SrSessionItem | null>(null);
  const [projectModalOpen, setProjectModalOpen] = useState<boolean>(false);
  const [pendingAskSegment, setPendingAskSegment] = useState<SrAiSegmentRef | null>(null);
  const [pendingAskFrame, setPendingAskFrame] = useState<SrFrameItem | null>(null);
  const [locatedFrameId, setLocatedFrameId] = useState<number | null>(null);

  const settings = useSettings();

  const askAboutSegment = useCallback((seg: SrAiSegmentRef) => {
    setPendingAskFrame(null);
    setPendingAskSegment(seg);
    setTab('assistant');
  }, []);

  const askAboutFrame = useCallback((frame: SrFrameItem) => {
    setPendingAskSegment(null);
    setPendingAskFrame(frame);
    setTab('assistant');
  }, []);

  const locateFrameInTimeline = useCallback(
    (frame: SrFrameItem) => {
      setDayKey(dayKeyOf(frame.tsMs));
      setTimelineView('frames');
      setTab('timeline');
      setLocatedFrameId(frame.id);
    },
    [setTimelineView],
  );

  useEvent('screen-time-locate-frame', ({ frameId, tsMs }) => {
    setDayKey(dayKeyOf(tsMs));
    setTimelineView('frames');
    setTab('timeline');
    setLocatedFrameId(frameId);
  });

  const setManualOpen = useCallback((open: boolean) => {
    setManualOpenState(open);
    if (!open) {
      setManualDraftRange(null);
      setEditingManualSession(null);
    }
  }, []);

  const openManualWithRange = useCallback((startMs: number, endMs: number) => {
    setEditingManualSession(null);
    setManualDraftRange({ startMs, endMs });
    setManualOpenState(true);
  }, []);

  const openManualEdit = useCallback((session: SrSessionItem) => {
    setManualDraftRange(null);
    setEditingManualSession(session);
    setManualOpenState(true);
  }, []);

  const sidebarQuery = useQuery({
    queryKey: ['sr-sidebar', dayKey],
    queryFn: () => screenRecord.sidebarSummary(dayKey),
    refetchInterval: active ? 30_000 : false,
    placeholderData: keepPreviousData,
  });

  const liveQuery = useQuery({
    queryKey: ['sr-live'],
    queryFn: () => screenRecord.liveTick(),
    enabled: active,
    refetchInterval: active ? 30_000 : false,
  });

  // 优先以实时 tick 为权威运行态，避免旧侧栏缓存遮盖刚刚切换的防窥/暂停状态（P0-04）
  const privacyBlur = liveQuery.data?.privacyBlur ?? sidebarQuery.data?.privacyBlur ?? Boolean(settings?.screenRecord?.privacyBlur);
  const capturePaused = liveQuery.data?.capturePaused ?? sidebarQuery.data?.capturePaused ?? !settings?.screenRecord?.captureEnabled;

  const lastSidebarTickInvalidateRef = useRef<number>(0);
  const lastDayTickInvalidateRef = useRef<number>(0);
  const lastTickSessionRevRef = useRef<number | null>(null);
  const lastTickSeqRef = useRef<number>(0);
  const invalidatorRef = useRef<ReturnType<typeof createScreenRecordInvalidator> | null>(null);
  // 在 effect 内成对创建与清理实例，确保 React 18 StrictMode 开发模式双挂载/清理重放后实例仍可用（R4）
  useEffect(() => {
    const inv = createScreenRecordInvalidator(
      (queryKey) => {
        void qc.invalidateQueries({ queryKey });
      },
      15_000,
    );
    invalidatorRef.current = inv;
    return () => {
      inv.dispose();
      if (invalidatorRef.current === inv) {
        invalidatorRef.current = null;
      }
    };
  }, [qc]);

  useEvent('screen-record-tick', (tick) => {
    if (!active || document.hidden) return;
    if (tick.seq != null && tick.seq < lastTickSeqRef.current) return;
    if (tick.seq != null) lastTickSeqRef.current = tick.seq;
    checkMidnightRollover();
    qc.setQueryData(['sr-live'], tick);
    if (dayKey === todayDayKey()) {
      const now = Date.now();
      const revChanged =
        tick.sessionRev != null &&
        lastTickSessionRevRef.current !== null &&
        tick.sessionRev !== lastTickSessionRevRef.current;
      if (tick.sessionRev != null) {
        lastTickSessionRevRef.current = tick.sessionRev;
      }
      // B2 解耦：常规同段心跳只更新轻量 sr-live，仅在真实会话切换（sessionRev 变更）或低频 60s 校对时才重拉重型 sr-day
      if (revChanged || now - lastDayTickInvalidateRef.current >= 60_000) {
        lastDayTickInvalidateRef.current = now;
        void qc.invalidateQueries({ queryKey: ['sr-day', dayKey] });
      }
      // 侧栏摘要含全库帧体积汇总，限频 >= 15s 刷新
      if (revChanged || now - lastSidebarTickInvalidateRef.current >= 15_000) {
        lastSidebarTickInvalidateRef.current = now;
        void qc.invalidateQueries({ queryKey: ['sr-sidebar', dayKey] });
      }
    }
  });

  useEvent('screen-record-changed', (scope) => {
    if (!active || document.hidden) return;
    invalidatorRef.current?.dispatch(scope);
  });

  // 便签定时提醒变更时实时刷新当日计划日程列；工作台未激活或窗口隐藏时仅标脏（refetchType: 'none'），
  // 零后台请求，且切回可见时立即拉取最新日程而非命中旧缓存
  useEvent('notes-triggers-changed', () => {
    void qc.invalidateQueries({
      queryKey: ['sr-day'],
      refetchType: active && !document.hidden ? 'active' : 'none',
    });
  });
  useEvent('notes-changed', () => {
    void qc.invalidateQueries({
      queryKey: ['sr-day'],
      refetchType: active && !document.hidden ? 'active' : 'none',
    });
  });

  useEffect(() => {
    const onVis = () => {
      if (!document.hidden) {
        checkMidnightRollover();
        void qc.invalidateQueries({ queryKey: ['sr-sidebar'] });
        void qc.invalidateQueries({ queryKey: ['sr-day', dayKey], refetchType: active ? 'active' : 'none' });
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [active, dayKey, qc, checkMidnightRollover]);

  const stepDate = useCallback(
    (dir: -1 | 1) => {
      setDayKey((cur) => {
        if (tab === 'overview' && period === 'week') return shiftDayKey(cur, dir * 7);
        if (tab === 'overview' && period === 'month') {
          const [y, m] = cur.split('-').map(Number);
          const dt = new Date(y || 2026, (m || 1) - 1 + dir, 1);
          return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-01`;
        }
        return shiftDayKey(cur, dir);
      });
    },
    [tab, period],
  );

  const jumpToday = useCallback(() => {
    setDayKey(todayDayKey());
  }, []);

  const togglePrivacyBlur = useCallback(() => {
    void screenRecord.setPrivacyBlur(!privacyBlur);
  }, [privacyBlur]);

  const toggleCapturePaused = useCallback(() => {
    void screenRecord.setPaused(!capturePaused);
  }, [capturePaused]);

  const contextValue = useMemo<ScreenTimeContextValue>(
    () => ({
      tab,
      setTab,
      navigate,
      period,
      setPeriod,
      timelineView,
      setTimelineView,
      momentsView,
      setMomentsView,
      appsView,
      setAppsView,
      settingsSection,
      setSettingsSection,
      dayKey,
      setDayKey,
      stepDate,
      jumpToday,
      sidebarOpen,
      setSidebarOpen,
      selectedProjectId,
      setSelectedProjectId,
      privacyBlur,
      togglePrivacyBlur,
      capturePaused,
      toggleCapturePaused,
      manualOpen,
      setManualOpen,
      manualDraftRange,
      openManualWithRange,
      editingManualSession,
      openManualEdit,
      projectModalOpen,
      setProjectModalOpen,
      pendingAskSegment,
      setPendingAskSegment,
      askAboutSegment,
      pendingAskFrame,
      setPendingAskFrame,
      askAboutFrame,
      locatedFrameId,
      setLocatedFrameId,
      locateFrameInTimeline,
      onboardingOpen,
      completeOnboarding,
      replayOnboarding,
      sidebarSummary: sidebarQuery.data,
      liveTick: liveQuery.data,
    }),
    [
      tab,
      navigate,
      period,
      timelineView,
      setTimelineView,
      momentsView,
      setMomentsView,
      appsView,
      setAppsView,
      settingsSection,
      dayKey,
      stepDate,
      jumpToday,
      sidebarOpen,
      setSidebarOpen,
      selectedProjectId,
      privacyBlur,
      togglePrivacyBlur,
      capturePaused,
      toggleCapturePaused,
      manualOpen,
      setManualOpen,
      manualDraftRange,
      openManualWithRange,
      editingManualSession,
      openManualEdit,
      projectModalOpen,
      pendingAskSegment,
      askAboutSegment,
      pendingAskFrame,
      askAboutFrame,
      locatedFrameId,
      locateFrameInTimeline,
      onboardingOpen,
      completeOnboarding,
      replayOnboarding,
      sidebarQuery.data,
      liveQuery.data,
    ],
  );

  return (
    <ScreenTimeContext.Provider value={contextValue}>
      {children}
    </ScreenTimeContext.Provider>
  );
}

export function useScreenTime(): ScreenTimeContextValue {
  const ctx = useContext(ScreenTimeContext);
  if (!ctx) {
    throw new Error('useScreenTime must be used inside ScreenTimeProvider');
  }
  return ctx;
}
