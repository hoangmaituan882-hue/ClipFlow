import './privacy.css';
import './screen-time.css';

import { useQueryClient } from '@tanstack/react-query';
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';

import { useWindowEvent } from '@/lib/events';
import { useFluidPresence } from '@/lib/fluidSpring';
import { screenRecord } from '@/lib/ipc';
import type { ReportPeriodKind, SrFrameItem } from '@/lib/types';
import { consumePendingScreenTimeAction } from '@/ui/GlobalSearchModal';

import { OverviewDay } from './overview/OverviewDay';
import { MondayWeeklyReportDialog } from './report/MondayWeeklyReportDialog';
import { lastWeekMondayKey } from './report/reportFormat';
import { ScreenTimeToolbar } from './ScreenTimeToolbar';
import { useScreenTime } from './useScreenTimeState';

// 仅首屏 OverviewDay 同步打入，其余子页与重型弹窗/灯箱按需懒加载，显著降低屏幕时间冷启动 JS 解析体积
const OverviewWeek = lazy(() => import('./overview/OverviewWeek').then((m) => ({ default: m.OverviewWeek })));
const OverviewMonth = lazy(() => import('./overview/OverviewMonth').then((m) => ({ default: m.OverviewMonth })));
const FramesTimelinePage = lazy(() =>
  import('./timeline/FramesTimelinePage').then((m) => ({ default: m.FramesTimelinePage })),
);
const DriftyCalendarPage = lazy(() =>
  import('./calendar/DriftyCalendarPage').then((m) => ({ default: m.DriftyCalendarPage })),
);
const ActivitiesWorkspace = lazy(() =>
  import('./activities/ActivitiesWorkspace').then((m) => ({ default: m.ActivitiesWorkspace })),
);
const PulseTimelinePage = lazy(() =>
  import('./pulse/PulseTimelinePage').then((m) => ({ default: m.PulseTimelinePage })),
);
const AppsWallTab = lazy(() => import('./subpages/QuickSubpages').then((m) => ({ default: m.AppsWallTab })));
const AppDetailView = lazy(() => import('./apps/AppDetailView').then((m) => ({ default: m.AppDetailView })));
const MomentsWorkspace = lazy(() => import('./moments/MomentsWorkspace').then((m) => ({ default: m.MomentsWorkspace })));
const LifeWorkspace = lazy(() => import('./life/LifeWorkspace').then((m) => ({ default: m.LifeWorkspace })));
const FavoritesWorkspace = lazy(() =>
  import('./favorites/FavoritesWorkspace').then((m) => ({ default: m.FavoritesWorkspace })),
);
const AiAssistantWorkspace = lazy(() =>
  import('./assistant/AiAssistantWorkspace').then((m) => ({ default: m.AiAssistantWorkspace })),
);
const RulesMemoryWorkspace = lazy(() =>
  import('./rules/RulesMemoryWorkspace').then((m) => ({ default: m.RulesMemoryWorkspace })),
);
const StorageWorkspace = lazy(() => import('./storage/StorageWorkspace').then((m) => ({ default: m.StorageWorkspace })));
const ScreenTimeModals = lazy(() => import('./ScreenTimeModals').then((m) => ({ default: m.ScreenTimeModals })));
const SearchRecallModal = lazy(() =>
  import('./modals/SearchRecallModal').then((m) => ({ default: m.SearchRecallModal })),
);
const FrameLightbox = lazy(() => import('./lightbox/FrameLightbox').then((m) => ({ default: m.FrameLightbox })));
const ScreenTimeOnboarding = lazy(() =>
  import('./onboarding/ScreenTimeOnboarding').then((m) => ({ default: m.ScreenTimeOnboarding })),
);
const ScreenTimeReportModal = lazy(() =>
  import('./report/ScreenTimeReportModal').then((m) => ({ default: m.ScreenTimeReportModal })),
);

type DocWithVT = Document & {
  startViewTransition?: (cb: () => void) => { finished: Promise<void> };
};

export function ScreenTimeStage({
  forceShowSidebarBtn = false,
  onExpandSidebar,
}: {
  forceShowSidebarBtn?: boolean;
  onExpandSidebar?: () => void;
}) {
  const st = useScreenTime();
  const qc = useQueryClient();
  const [selectedAppId, setSelectedAppId] = useState<number | null>(null);
  const lightboxSessionRef = useRef(0);
  const [lightbox, setLightbox] = useState<{ frames: SrFrameItem[]; index: number; sessionKey: number } | null>(null);
  const lightboxPresence = useFluidPresence(Boolean(lightbox), 160);
  const lastLightboxRef = useRef<{ frames: SrFrameItem[]; index: number; sessionKey: number } | null>(null);
  if (lightbox) {
    lastLightboxRef.current = lightbox;
  } else if (!lightboxPresence.mounted) {
    lastLightboxRef.current = null;
  }
  const shownLightbox = lightbox ?? lastLightboxRef.current;
  const [recall, setRecall] = useState<{ open: boolean; mode: 'search' | 'ask'; query: string; instant: boolean }>({
    open: false,
    mode: 'search',
    query: '',
    instant: false,
  });
  const [recallMounted, setRecallMounted] = useState(false);
  const [modalsMounted, setModalsMounted] = useState(false);
  const [onboardingMounted, setOnboardingMounted] = useState(() => st.onboardingOpen);
  const [reportModal, setReportModal] = useState<{
    open: boolean;
    kind: ReportPeriodKind;
    anchorDayKey: string | null;
  }>({ open: false, kind: 'week', anchorDayKey: null });
  const [reportMounted, setReportMounted] = useState(false);
  const [scrolled, setScrolled] = useState(false);

  const openReport = useCallback((kind: ReportPeriodKind = 'week', anchorDayKey?: string | null) => {
    setReportMounted(true);
    setReportModal({ open: true, kind, anchorDayKey: anchorDayKey ?? null });
  }, []);

  useWindowEvent('navigate', (target) => {
    if (target === 'report') {
      openReport('week', lastWeekMondayKey());
    }
  });

  useEffect(() => {
    if (st.onboardingOpen && !onboardingMounted) setOnboardingMounted(true);
  }, [st.onboardingOpen, onboardingMounted]);

  useEffect(() => {
    if (recall.open && !recallMounted) setRecallMounted(true);
  }, [recall.open, recallMounted]);

  useEffect(() => {
    if ((st.manualOpen || st.projectModalOpen) && !modalsMounted) setModalsMounted(true);
  }, [st.manualOpen, st.projectModalOpen, modalsMounted]);
  const [windowInactive, setWindowInactive] = useState(() =>
    typeof document !== 'undefined' ? !document.hasFocus() : false,
  );
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onFocus = () => setWindowInactive(false);
    const onBlur = () => setWindowInactive(true);
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
    };
  }, []);

  // 切换主视图/子视图时重置滚动显影态
  useEffect(() => {
    setScrolled(false);
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0;
    }
  }, [st.tab, st.period, st.timelineView, st.momentsView, st.settingsSection, selectedAppId]);

  // 切出「应用」页签时复位推入态
  useEffect(() => {
    if (st.tab !== 'apps' && selectedAppId !== null) {
      setSelectedAppId(null);
    }
  }, [st.tab, selectedAppId]);

  // 屏幕时间不再保留局部快捷键（全局统一由 Ctrl/⌘+K 呼出跨全软件搜索面板）

  // 遵循 modern-web-guidance same-document-transitions：优先原生 View Transition，优雅降级
  const navigateAppDetail = useCallback(
    (appId: number | null) => {
      const reduced =
        document.documentElement.dataset.reducedMotion === 'true' ||
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const doc = document as DocWithVT;
      const apply = () => {
        if (appId !== null && st.tab !== 'apps') {
          st.setTab('apps');
        }
        setSelectedAppId(appId);
      };
      if (!reduced && typeof doc.startViewTransition === 'function') {
        doc.startViewTransition(() => {
          flushSync(apply);
        });
      } else {
        apply();
      }
    },
    [st],
  );

  const openLightbox = useCallback((frames: SrFrameItem[], index: number) => {
    if (frames.length === 0) return;
    lightboxSessionRef.current += 1;
    setLightbox({
      frames,
      index: Math.max(0, Math.min(frames.length - 1, index)),
      sessionKey: lightboxSessionRef.current,
    });
  }, []);

  const openRecall = useCallback((mode: 'search' | 'ask', query?: string, instant = false) => {
    setRecall({ open: true, mode, query: query ?? '', instant });
  }, []);

  // 响应全局 Ctrl+K 搜索面板发来的「打开截帧灯箱 / 定位时间轴 / 问记忆」直达请求
  useEffect(() => {
    const consume = () => {
      const act = consumePendingScreenTimeAction();
      if (!act) return;
      if (act.kind === 'ask') {
        openRecall('ask', act.query, false);
      } else if (act.kind === 'frame') {
        openLightbox(act.frames, act.index);
      } else if (act.kind === 'locate') {
        st.locateFrameInTimeline(act.frame);
      }
    };
    consume();
    window.addEventListener('clipflow:st-action', consume);
    return () => window.removeEventListener('clipflow:st-action', consume);
  }, [openLightbox, openRecall, st]);

  const isSystemTimeline = st.tab === 'timeline' && st.timelineView === 'system';

  return (
    <div
      className="st-stage"
      data-privacy-blur={st.privacyBlur ? 'true' : 'false'}
      data-scrolled={scrolled ? 'true' : 'false'}
      data-window-inactive={windowInactive ? 'true' : 'false'}
    >
      <ScreenTimeToolbar
        forceShowSidebarBtn={forceShowSidebarBtn}
        inAppDetail={selectedAppId !== null}
        onExpandSidebar={onExpandSidebar}
        onOpenRecall={(mode, instant) => openRecall(mode, undefined, Boolean(instant))}
        onOpenReport={() => openReport(st.period === 'month' ? 'month' : 'week', st.dayKey)}
      />

      {isSystemTimeline ? (
        <div className="st-pulse-host">
          <Suspense fallback={null}>
            <PulseTimelinePage />
          </Suspense>
        </div>
      ) : (
        <div
          ref={scrollRef}
          className="st-scroll"
          onScroll={(e) => {
            const next = e.currentTarget.scrollTop > 4;
            setScrolled((prev) => (prev === next ? prev : next));
          }}
        >
          <div className="st-container">
            <Suspense fallback={null}>
              {st.tab === 'overview' && st.period === 'day' && (
                <OverviewDay
                  onSelectApp={(id) => navigateAppDetail(id)}
                  onOpenLightbox={openLightbox}
                />
              )}
              {st.tab === 'overview' && st.period === 'week' && (
                <OverviewWeek onSelectApp={(id) => navigateAppDetail(id)} />
              )}
              {st.tab === 'overview' && st.period === 'month' && (
                <OverviewMonth onSelectApp={(id) => navigateAppDetail(id)} />
              )}

              {st.tab === 'timeline' && st.timelineView === 'frames' && (
                <FramesTimelinePage
                  onOpenLightbox={openLightbox}
                  onAskHour={(dk, hour) => {
                    const h0 = String(hour).padStart(2, '0');
                    const h1 = String((hour + 1) % 24).padStart(2, '0');
                    st.setDayKey(dk);
                    openRecall('ask', `${dk} ${h0}:00-${h1}:00 我主要做了什么？`, false);
                  }}
                />
              )}
              {st.tab === 'timeline' && st.timelineView === 'calendar' && (
                <DriftyCalendarPage onSelectApp={(id) => navigateAppDetail(id)} />
              )}
              {st.tab === 'timeline' && st.timelineView === 'activities' && (
                <ActivitiesWorkspace
                  onSelectApp={(id) => navigateAppDetail(id)}
                  onOpenLightbox={openLightbox}
                />
              )}

              {st.tab === 'apps' &&
                (selectedAppId !== null ? (
                  <AppDetailView
                    appId={selectedAppId}
                    onBack={() => navigateAppDetail(null)}
                    onOpenLightbox={openLightbox}
                  />
                ) : (
                  <AppsWallTab onSelectApp={(id) => navigateAppDetail(id)} />
                ))}

              {st.tab === 'moments' && st.momentsView === 'events' && (
                <MomentsWorkspace
                  onOpenLightbox={openLightbox}
                  onAskSegment={(seg) => st.askAboutSegment(seg)}
                  onOpenAiSettings={() => void screenRecord.openSettingsWindow('ai')}
                />
              )}
              {st.tab === 'moments' && st.momentsView === 'life' && <LifeWorkspace />}

              {st.tab === 'favorites' && <FavoritesWorkspace onOpenLightbox={openLightbox} />}

              {st.tab === 'assistant' && (
                <AiAssistantWorkspace
                  onOpenLightbox={openLightbox}
                  onJumpSegment={(seg) => {
                    st.setDayKey(seg.dayKey);
                    st.navigate('moments');
                  }}
                  onOpenAiSettings={() => void screenRecord.openSettingsWindow('ai')}
                  onOpenImageSearch={() => openRecall('search', '', false)}
                />
              )}
              {st.tab === 'rules' && <RulesMemoryWorkspace />}
              {st.tab === 'storage' && <StorageWorkspace onSelectApp={(id) => navigateAppDetail(id)} />}
            </Suspense>
          </div>
        </div>
      )}

      {modalsMounted && (
        <Suspense fallback={null}>
          <ScreenTimeModals />
        </Suspense>
      )}

      {recallMounted && (
        <Suspense fallback={null}>
          <SearchRecallModal
            open={recall.open}
            initialMode={recall.mode}
            initialQuery={recall.query}
            instant={recall.instant}
            onClose={() => setRecall((prev) => ({ ...prev, open: false }))}
            onSelectFrame={(frames, idx) => {
              setRecall((prev) => ({ ...prev, open: false }));
              openLightbox(frames, idx);
            }}
          />
        </Suspense>
      )}

      {lightboxPresence.mounted && shownLightbox && (
        <Suspense fallback={null}>
          <FrameLightbox
            frames={shownLightbox.frames}
            initialIndex={shownLightbox.index}
            sessionKey={shownLightbox.sessionKey}
            privacyBlur={st.privacyBlur}
            presenceState={lightboxPresence.state}
            onClose={() => setLightbox(null)}
            onAskFrame={(frame) => {
              setLightbox(null);
              st.askAboutFrame(frame);
            }}
            onLocateInTimeline={(frame) => {
              setLightbox(null);
              st.locateFrameInTimeline(frame);
            }}
            onStarChanged={(frameId, starred) => {
              setLightbox((prev) =>
                prev
                  ? {
                      ...prev,
                      frames: prev.frames.map((f) => (f.id === frameId ? { ...f, starred } : f)),
                    }
                  : null,
              );
              void qc.invalidateQueries({ queryKey: ['sr-day-frames'] });
              void qc.invalidateQueries({ queryKey: ['sr-app-detail'] });
              void qc.invalidateQueries({ queryKey: ['sr-storage-overview'] });
              void qc.invalidateQueries({ queryKey: ['sr-dynamics-day'] });
              void qc.invalidateQueries({ queryKey: ['sr-favorites'] });
            }}
            onNoteChanged={(frameId, note) => {
              setLightbox((prev) =>
                prev
                  ? {
                      ...prev,
                      frames: prev.frames.map((f) => (f.id === frameId ? { ...f, note } : f)),
                    }
                  : null,
              );
              void qc.invalidateQueries({ queryKey: ['sr-day-frames'] });
              void qc.invalidateQueries({ queryKey: ['sr-app-detail'] });
              void qc.invalidateQueries({ queryKey: ['sr-favorites'] });
            }}
            onDeleted={(frameId) => {
              setLightbox((prev) => {
                if (!prev) return null;
                const next = prev.frames.filter((f) => f.id !== frameId);
                if (next.length === 0) return null;
                return { ...prev, frames: next, index: Math.min(prev.index, next.length - 1) };
              });
              void qc.invalidateQueries({ queryKey: ['sr-day-frames'] });
              void qc.invalidateQueries({ queryKey: ['sr-app-detail'] });
              void qc.invalidateQueries({ queryKey: ['sr-storage-overview'] });
              void qc.invalidateQueries({ queryKey: ['sr-day'] });
              void qc.invalidateQueries({ queryKey: ['sr-dynamics-day'] });
              void qc.invalidateQueries({ queryKey: ['sr-favorites'] });
            }}
          />
        </Suspense>
      )}
      {onboardingMounted && (
        <Suspense fallback={null}>
          <ScreenTimeOnboarding />
        </Suspense>
      )}
      {reportMounted && (
        <Suspense fallback={null}>
          <ScreenTimeReportModal
            open={reportModal.open}
            initialKind={reportModal.kind}
            initialAnchorDayKey={reportModal.anchorDayKey}
            onClose={() => setReportModal((cur) => ({ ...cur, open: false }))}
          />
        </Suspense>
      )}
      <MondayWeeklyReportDialog onOpenReport={(weekMonday) => openReport('week', weekMonday)} />
    </div>
  );
}
