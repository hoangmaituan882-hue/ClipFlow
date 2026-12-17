// 「屏幕时间」独立工作台窗口（window label: `screen-time`）。

import './privacy.css';
import './screen-time.css';

import { getCurrentWindow } from '@tauri-apps/api/window';
import { useEffect, useState } from 'react';

import { useEvent } from '@/lib/events';
import { useLiveInvalidation } from '@/lib/queries';
import { GlobalSearchModal } from '@/ui/GlobalSearchModal';
import { TitleBar } from '@/ui/TitleBar';

import { ScreenTimeFrostedSidebar } from './ScreenTimeFrostedSidebar';
import { ScreenTimeStage } from './ScreenTimeWorkspace';
import { ScreenTimeProvider, useScreenTime } from './useScreenTimeState';

export default function ScreenTimeWindow() {
  return (
    <ScreenTimeProvider defaultSidebarOpen={true}>
      <ScreenTimeWindowInner />
    </ScreenTimeProvider>
  );
}

function ScreenTimeWindowInner() {
  const st = useScreenTime();
  const [windowInactive, setWindowInactive] = useState(() =>
    typeof document !== 'undefined' ? !document.hasFocus() : false,
  );
  useLiveInvalidation();

  useEvent('navigate', (target) => {
    if (typeof target === 'string') {
      st.navigate(target);
    }
  });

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

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (st.manualOpen || st.projectModalOpen || st.onboardingOpen) return;
      if (document.querySelector('[role="dialog"], [data-radix-popper-content-wrapper]')) return;
      const active = document.activeElement as HTMLElement | null;
      if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable)) {
        active.blur();
        return;
      }
      void getCurrentWindow().close();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [st.manualOpen, st.projectModalOpen, st.onboardingOpen]);

  return (
    <div
      className="st-window"
      data-privacy-blur={st.privacyBlur ? 'true' : 'false'}
      data-window-inactive={windowInactive ? 'true' : 'false'}
    >
      <aside className={`st-window__aside${st.sidebarOpen ? '' : ' is-collapsed'}`}>
        <ScreenTimeFrostedSidebar embeddedInMain={false} />
      </aside>
      <main className="st-window__main">
        <TitleBar />
        <ScreenTimeStage />
      </main>
      <GlobalSearchModal privacyBlur={st.privacyBlur} />
    </div>
  );
}
