import './privacy.css';
import './screen-time.css';

import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';

import { useFluidPresence } from '@/lib/fluidSpring';
import { screenRecord } from '@/lib/ipc';
import type { SrFrameItem } from '@/lib/types';

import { ActivitiesWorkspace } from './activities/ActivitiesWorkspace';
import { AppDetailView } from './apps/AppDetailView';
import { AiAssistantWorkspace } from './assistant/AiAssistantWorkspace';
import { DriftyCalendarPage } from './calendar/DriftyCalendarPage';
import { FavoritesWorkspace } from './favorites/FavoritesWorkspace';
import { LifeWorkspace } from './life/LifeWorkspace';
import { FrameLightbox } from './lightbox/FrameLightbox';
import { SearchRecallModal } from './modals/SearchRecallModal';
import { MomentsWorkspace } from './moments/MomentsWorkspace';
import { OverviewDay } from './overview/OverviewDay';
import { OverviewMonth } from './overview/OverviewMonth';
import { OverviewWeek } from './overview/OverviewWeek';
import { PulseTimelinePage } from './pulse/PulseTimelinePage';
import { RulesMemoryWorkspace } from './rules/RulesMemoryWorkspace';
import { ScreenTimeModals } from './ScreenTimeModals';
import { ScreenTimeToolbar } from './ScreenTimeToolbar';
import { ScreenTimeSettingsWorkspace } from './settings/ScreenTimeSettingsWorkspace';
import { StorageWorkspace } from './storage/StorageWorkspace';
import { AppsWallTab } from './subpages/QuickSubpages';
import { FramesTimelinePage } from './timeline/FramesTimelinePage';
import { useScreenTime } from './useScreenTimeState';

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
  if (lightbox) lastLightboxRef.current = lightbox;
  const shownLightbox = lightbox ?? lastLightboxRef.current;
  const [recall, setRecall] = useState<{ open: boolean; mode: 'search' | 'ask'; query: string; instant: boolean }>({
    open: false,
    mode: 'search',
    query: '',
    instant: false,
  });
  const [scrolled, setScrolled] = useState(false);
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

  // macOS 原生风格全局快捷键体系（Ctrl/⌘ 1~6, , , [ ], T, F, B, \, K）
  useEffect(() => {
    const PRIMARY_TABS = ['overview', 'timeline', 'apps', 'moments', 'favorites', 'assistant'] as const;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const key = e.key.toLowerCase();
      const target = e.target as HTMLElement | null;
      const inEditable = Boolean(
        target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable),
      );

      if (key === 'k') {
        e.preventDefault();
        setRecall((prev) => ({
          open: !prev.open,
          mode: 'search',
          query: st.searchQuery,
          instant: true,
        }));
        return;
      }

      if (key === 'f') {
        const searchInput = document.querySelector<HTMLInputElement>('.st-search-box input');
        if (searchInput) {
          e.preventDefault();
          searchInput.focus();
          searchInput.select();
        }
        return;
      }

      if (key === ',') {
        e.preventDefault();
        void screenRecord.openSettingsWindow('recording');
        return;
      }

      if (key === '\\') {
        e.preventDefault();
        st.setSidebarOpen(!st.sidebarOpen);
        return;
      }

      if (inEditable) return;

      if (key >= '1' && key <= '6') {
        const idx = Number(key) - 1;
        const tabId = PRIMARY_TABS[idx];
        if (tabId) {
          e.preventDefault();
          st.setSelectedProjectId(null);
          st.setTab(tabId);
        }
        return;
      }

      if (key === '[') {
        e.preventDefault();
        st.stepDate(-1);
        return;
      }

      if (key === ']') {
        e.preventDefault();
        st.stepDate(1);
        return;
      }

      if (key === 't') {
        e.preventDefault();
        st.jumpToday();
        return;
      }

      if (key === 'b') {
        e.preventDefault();
        st.togglePrivacyBlur();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [st]);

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

  const openRecall = useCallback(
    (mode: 'search' | 'ask', query?: string, instant = false) => {
      setRecall({ open: true, mode, query: query ?? st.searchQuery, instant });
    },
    [st.searchQuery],
  );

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
      />

      {isSystemTimeline ? (
        <div className="st-pulse-host">
          <PulseTimelinePage />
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
              />
            )}
            {st.tab === 'rules' && <RulesMemoryWorkspace />}
            {st.tab === 'storage' && <StorageWorkspace onSelectApp={(id) => navigateAppDetail(id)} />}
            {st.tab === 'settings' && <ScreenTimeSettingsWorkspace />}
          </div>
        </div>
      )}

      <ScreenTimeModals />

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

      {lightboxPresence.mounted && shownLightbox && (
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
      )}
    </div>
  );
}
