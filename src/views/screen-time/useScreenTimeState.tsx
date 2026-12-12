import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';

import { useEvent } from '@/lib/events';
import { screenRecord } from '@/lib/ipc';
import type { ScreenRecordLiveTick, SidebarSummary, SrAiSegmentRef, SrFrameItem } from '@/lib/types';

import { shiftDayKey, todayDayKey } from './format';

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
export type TimelineSubView = 'calendar' | 'activities' | 'system';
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
    if (raw === 'calendar' || raw === 'activities' || raw === 'system') return raw;
  } catch {
    // ignore
  }
  return 'calendar';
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
  searchQuery: string;
  setSearchQuery: (q: string) => void;
  privacyBlur: boolean;
  togglePrivacyBlur: () => void;
  capturePaused: boolean;
  toggleCapturePaused: () => void;
  manualOpen: boolean;
  setManualOpen: (open: boolean) => void;
  manualDraftRange: { startMs: number; endMs: number } | null;
  openManualWithRange: (startMs: number, endMs: number) => void;
  projectModalOpen: boolean;
  setProjectModalOpen: (open: boolean) => void;
  pendingAskSegment: SrAiSegmentRef | null;
  setPendingAskSegment: (seg: SrAiSegmentRef | null) => void;
  askAboutSegment: (seg: SrAiSegmentRef) => void;
  pendingAskFrame: SrFrameItem | null;
  setPendingAskFrame: (frame: SrFrameItem | null) => void;
  askAboutFrame: (frame: SrFrameItem) => void;
  sidebarSummary: SidebarSummary | undefined;
  liveTick: ScreenRecordLiveTick | undefined;
}

const ScreenTimeContext = createContext<ScreenTimeContextValue | null>(null);

export function ScreenTimeProvider({
  children,
  defaultSidebarOpen = true,
}: {
  children: ReactNode;
  defaultSidebarOpen?: boolean;
}) {
  const qc = useQueryClient();
  const [tab, setTab] = useState<ScreenTimeTab>('overview');
  const [period, setPeriod] = useState<ScreenTimePeriod>('day');
  const [timelineView, setTimelineViewState] = useState<TimelineSubView>(loadTimelineView);
  const [momentsView, setMomentsViewState] = useState<MomentsSubView>(loadMomentsView);
  const [appsView, setAppsViewState] = useState<AppsViewMode>(loadAppsViewMode);
  const [settingsSection, setSettingsSection] = useState<SettingsSubSection>('recording');
  const [dayKey, setDayKey] = useState<string>(() => todayDayKey());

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
        setMomentsView('events');
        setTab('moments');
        break;
      case 'life':
        setMomentsView('life');
        setTab('moments');
        break;
      case 'settings':
        setSettingsSection('recording');
        setTab('settings');
        break;
      case 'ai-settings':
        setSettingsSection('ai');
        setTab('settings');
        break;
      default:
        break;
    }
  }, [setTimelineView, setMomentsView]);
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
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [manualOpen, setManualOpenState] = useState<boolean>(false);
  const [manualDraftRange, setManualDraftRange] = useState<{ startMs: number; endMs: number } | null>(null);
  const [projectModalOpen, setProjectModalOpen] = useState<boolean>(false);
  const [pendingAskSegment, setPendingAskSegment] = useState<SrAiSegmentRef | null>(null);
  const [pendingAskFrame, setPendingAskFrame] = useState<SrFrameItem | null>(null);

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

  const setManualOpen = useCallback((open: boolean) => {
    setManualOpenState(open);
    if (!open) setManualDraftRange(null);
  }, []);

  const openManualWithRange = useCallback((startMs: number, endMs: number) => {
    setManualDraftRange({ startMs, endMs });
    setManualOpenState(true);
  }, []);

  const sidebarQuery = useQuery({
    queryKey: ['sr-sidebar', dayKey],
    queryFn: () => screenRecord.sidebarSummary(dayKey),
    refetchInterval: 15_000,
    placeholderData: keepPreviousData,
  });

  const liveQuery = useQuery({
    queryKey: ['sr-live'],
    queryFn: () => screenRecord.liveTick(),
    refetchInterval: 10_000,
  });

  const privacyBlur = sidebarQuery.data?.privacyBlur ?? liveQuery.data?.privacyBlur ?? false;
  const capturePaused = sidebarQuery.data?.capturePaused ?? liveQuery.data?.capturePaused ?? false;

  useEvent('screen-record-tick', (tick) => {
    if (document.hidden) return;
    qc.setQueryData(['sr-live'], tick);
    if (dayKey === todayDayKey()) {
      void qc.invalidateQueries({ queryKey: ['sr-sidebar', dayKey] });
      void qc.invalidateQueries({ queryKey: ['sr-day', dayKey] });
    }
  });

  useEvent('screen-record-changed', () => {
    void qc.invalidateQueries({ queryKey: ['sr-sidebar'] });
    void qc.invalidateQueries({ queryKey: ['sr-day'] });
    void qc.invalidateQueries({ queryKey: ['sr-week'] });
    void qc.invalidateQueries({ queryKey: ['sr-month'] });
    void qc.invalidateQueries({ queryKey: ['sr-apps'] });
    void qc.invalidateQueries({ queryKey: ['sr-app-detail'] });
    void qc.invalidateQueries({ queryKey: ['sr-events'] });
    void qc.invalidateQueries({ queryKey: ['sr-rules'] });
    void qc.invalidateQueries({ queryKey: ['sr-projects'] });
    void qc.invalidateQueries({ queryKey: ['sr-storage-overview'] });
    void qc.invalidateQueries({ queryKey: ['sr-maint-preview'] });
    void qc.invalidateQueries({ queryKey: ['sr-life-overview'] });
    void qc.invalidateQueries({ queryKey: ['sr-pulse-range'] });
    void qc.invalidateQueries({ queryKey: ['sr-pulse-config'] });
    void qc.invalidateQueries({ queryKey: ['sr-pulse-categories'] });
    void qc.invalidateQueries({ queryKey: ['sr-favorites'] });
  });

  // 便签定时提醒变更时实时刷新当日计划日程列
  useEvent('notes-triggers-changed', () => {
    void qc.invalidateQueries({ queryKey: ['sr-day'] });
  });
  useEvent('notes-changed', () => {
    void qc.invalidateQueries({ queryKey: ['sr-day'] });
  });

  useEffect(() => {
    const onVis = () => {
      if (!document.hidden) {
        void qc.invalidateQueries({ queryKey: ['sr-sidebar'] });
        void qc.invalidateQueries({ queryKey: ['sr-day', dayKey] });
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [dayKey, qc]);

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

  return (
    <ScreenTimeContext.Provider
      value={{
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
        searchQuery,
        setSearchQuery,
        privacyBlur,
        togglePrivacyBlur,
        capturePaused,
        toggleCapturePaused,
        manualOpen,
        setManualOpen,
        manualDraftRange,
        openManualWithRange,
        projectModalOpen,
        setProjectModalOpen,
        pendingAskSegment,
        setPendingAskSegment,
        askAboutSegment,
        pendingAskFrame,
        setPendingAskFrame,
        askAboutFrame,
        sidebarSummary: sidebarQuery.data,
        liveTick: liveQuery.data,
      }}
    >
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
