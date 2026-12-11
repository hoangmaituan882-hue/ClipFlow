// 主窗口（规格 06 §6.1）：毛玻璃侧边栏 + 内容区。平时关着，托盘里留图标。

import './main.css';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, ClipboardList, Crop, Images, Keyboard, MonitorSmartphone, PanelTop, ScanText, ScrollText, Settings as SettingsIcon, StickyNote, type LucideIcon } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useEvent } from '@/lib/events';
import { capture, clipboard, inputStats } from '@/lib/ipc';
import { useMotionStore } from '@/lib/motion';
import { useLiveInvalidation, useNoteStats } from '@/lib/queries';
import { useSettings } from '@/lib/settings';
import { BrandMark } from '@/ui/BrandMark';
import { notify } from '@/ui/overlays';
import { TitleBar } from '@/ui/TitleBar';
import { InputStatsPage } from '@/views/input-stats/InputStatsPage';
import { formatCompactCount } from '@/views/input-stats/tklLayout';
import { NotesManagerPanel } from '@/views/notes-manager/NotesManagerPanel';

import { ClipboardPage } from './ClipboardPage';
import { IslandStudioPage } from './IslandStudioPage';
import { LibraryPage } from './LibraryPage';
import { OcrHistoryPage } from './OcrHistoryPage';
import { SettingsPage } from './SettingsPage';
import { SyncPage } from './SyncPage';
import { useUpdate } from './UpdateDialog';

export type Page = 'library' | 'clipboard' | 'notes' | 'island' | 'inputStats' | 'ocr' | 'sync' | 'settings';

const NAV: { id: Page; icon: LucideIcon }[] = [
  { id: 'library', icon: Images },
  { id: 'clipboard', icon: ClipboardList },
  { id: 'notes', icon: StickyNote },
  { id: 'island', icon: PanelTop },
  { id: 'inputStats', icon: Activity },
  { id: 'ocr', icon: ScanText },
  { id: 'sync', icon: MonitorSmartphone },
  { id: 'settings', icon: SettingsIcon },
];

export default function MainView() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  useLiveInvalidation();
  const [page, setPage] = useState<Page>('library');
  const [leaving, setLeaving] = useState<{ page: Page; dir: 1 | -1 } | null>(null);
  const [routeDir, setRouteDir] = useState<1 | -1>(1);
  const [section, setSection] = useState<string | null>(null);
  const leaveTimerRef = useRef<number | null>(null);
  const pageRef = useRef<Page>(page);
  pageRef.current = page;

  const navigateTo = useCallback((next: Page, nextSection: string | null = null) => {
    setSection(nextSection);
    const cur = pageRef.current;
    if (next === cur) return;
    const prevIdx = NAV.findIndex((n) => n.id === cur);
    const nextIdx = NAV.findIndex((n) => n.id === next);
    const dir: 1 | -1 = nextIdx >= prevIdx ? 1 : -1;
    setRouteDir(dir);
    setLeaving({ page: cur, dir });
    setPage(next);
    if (leaveTimerRef.current !== null) window.clearTimeout(leaveTimerRef.current);
    const { config, playbackRate } = useMotionStore.getState();
    const outMs = Math.max(90, Math.round((config.tabDuration * 0.5 * config.tabSpeed) / playbackRate));
    leaveTimerRef.current = window.setTimeout(() => {
      leaveTimerRef.current = null;
      setLeaving(null);
    }, outMs + 24);
  }, []);

  useEffect(() => {
    return () => {
      if (leaveTimerRef.current !== null) window.clearTimeout(leaveTimerRef.current);
    };
  }, []);
  const stats = useQuery({ queryKey: ['clip-stats'], queryFn: clipboard.stats });
  const noteStats = useNoteStats();
  const settings = useSettings();
  const todayInput = useQuery({ queryKey: ['input-stats-today'], queryFn: inputStats.today });
  useEvent('input-stats-tick', (tick) => {
    if (document.hidden) return;
    qc.setQueryData(['input-stats-today'], tick);
  });
  useEffect(() => {
    const onVis = () => {
      if (!document.hidden) {
        void qc.invalidateQueries({ queryKey: ['input-stats-today'] });
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [qc]);
  // 有新版本（且没选"不显示更新提示"）：设置旁边亮个小红点
  const { prompt: updatePrompt } = useUpdate();

  // Rust 侧（托盘、剪贴板面板的齿轮按钮）可以指定打开哪一页：`settings` / `settings:translate`
  useEvent('navigate', (target) => {
    const [p, s] = target.split(':');
    if (
      p === 'library' ||
      p === 'clipboard' ||
      p === 'notes' ||
      p === 'island' ||
      p === 'inputStats' ||
      p === 'ocr' ||
      p === 'sync' ||
      p === 'settings'
    ) {
      navigateTo(p, s ?? null);
    }
  });

  const start = (intent: 'normal' | 'longshot' | 'ocr') => void capture.start(intent).catch(notify.error);

  return (
    <div className="main-root">
      <aside className="sidebar">
        <div className="sidebar__brand" data-tauri-drag-region>
          {/* 标志只在 Windows 上放：macOS 这个位置是系统的红黄绿灯，再挤一个标志太满（样式里藏掉） */}
          <span className="sidebar__logo">
            <BrandMark size={16} />
          </span>
          <span className="sidebar__name" data-tauri-drag-region>
            ClipFlow
          </span>
        </div>
        <div className="sidebar__quick">
          <button type="button" className="sidebar__qbtn" onClick={() => start('normal')}>
            <Crop size={16} strokeWidth={1.5} />
            {t('nav.capture')}
          </button>
          <button type="button" className="sidebar__qbtn" onClick={() => start('longshot')}>
            <ScrollText size={16} strokeWidth={1.5} />
            {t('nav.longshot')}
          </button>
          <button type="button" className="sidebar__qbtn" onClick={() => start('ocr')}>
            <ScanText size={16} strokeWidth={1.5} />
            {t('nav.ocrCapture')}
          </button>
        </div>
        {NAV.map(({ id, icon: Icon }) => (
          <button
            key={id}
            type="button"
            className="sidebar__item"
            data-active={page === id}
            onClick={() => navigateTo(id, null)}
          >
            <Icon size={16} strokeWidth={1.5} />
            {t(`nav.${id}`)}
            {id === 'clipboard' && stats.data && <span className="sidebar__count cn-numeric">{stats.data.total.toLocaleString()}</span>}
            {id === 'notes' && noteStats.data && noteStats.data.active > 0 && (
              <span className="sidebar__count cn-numeric">{noteStats.data.active}</span>
            )}
            {id === 'island' && (settings?.island?.enabled ?? true) && (
              <span className="sidebar__count cn-numeric">{settings?.island?.widgets?.length ?? 9}</span>
            )}
            {id === 'inputStats' && todayInput.data && todayInput.data.todayKeystrokes > 0 && (
              <span className="sidebar__count cn-numeric">
                {formatCompactCount(todayInput.data.todayKeystrokes)}
              </span>
            )}
            {id === 'settings' && updatePrompt && <span className="sidebar__dot" title={t('update.dot')} />}
          </button>
        ))}
        <span className="sidebar__spacer" />
        <button
          type="button"
          className="sidebar__item"
          onClick={() => navigateTo('settings', 'hotkeys')}
        >
          <Keyboard size={16} strokeWidth={1.5} />
          {t('nav.hotkeys')}
        </button>
      </aside>
      <main className={page === 'settings' || page === 'sync' || page === 'island' ? 'content content--grouped' : 'content'}>
        <TitleBar />
        <div className="route-stage">
          {[
            ...(leaving && leaving.page !== page ? [{ id: leaving.page, phase: 'out' as const, dir: leaving.dir }] : []),
            { id: page, phase: 'in' as const, dir: routeDir },
          ].map((slot) => (
            <div
              key={slot.id}
              className={slot.phase === 'out' ? 'route-layer route-layer--out' : 'route-layer route-layer--in'}
              data-dir={slot.dir}
              aria-hidden={slot.phase === 'out' || undefined}
            >
              {slot.id === 'library' && <LibraryPage />}
              {slot.id === 'clipboard' && <ClipboardPage />}
              {slot.id === 'notes' && <NotesManagerPanel />}
              {slot.id === 'island' && <IslandStudioPage />}
              {slot.id === 'inputStats' && <InputStatsPage />}
              {slot.id === 'ocr' && <OcrHistoryPage />}
              {slot.id === 'sync' && <SyncPage />}
              {slot.id === 'settings' && <SettingsPage section={section} />}
            </div>
          ))}
        </div>
      </main>
    </div>
  );
}
