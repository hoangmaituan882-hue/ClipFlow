// 主窗口（规格 06 §6.1）：毛玻璃侧边栏 + 内容区。平时关着，托盘里留图标。

import './main.css';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, Calendar, ClipboardList, Clock, Crop, Download, Gauge, Images, Keyboard, LayoutGrid, MonitorSmartphone, PanelTop, Puzzle, ScanText, ScrollText, Search, Settings as SettingsIcon, Square, StickyNote, type LucideIcon } from 'lucide-react';
import { lazy, memo, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useEvent } from '@/lib/events';
import { capture, clipboard, inputStats, plugins as pluginIpc, screenRecord } from '@/lib/ipc';
import { focus as focusIpc } from '@/lib/ipc/focus';
import { useMotionStore } from '@/lib/motion';
import { shortcutLabel } from '@/lib/platform';
import { useLiveInvalidation, useNoteStats } from '@/lib/queries';
import { useSettings } from '@/lib/settings';
import type { FocusTimerSnapshot } from '@/lib/types/focus';
import { BrandMark } from '@/ui/BrandMark';
import { GlobalSearchModal, openGlobalSearch } from '@/ui/GlobalSearchModal';
import { notify } from '@/ui/host';
import { TitleBar } from '@/ui/TitleBar';
import { formatCompactCount } from '@/views/input-stats/tklLayout';
import { NotesShelfProvider, useNotesShelf } from '@/views/notes-manager/shelf/useNotesShelfState';
import { formatDuration } from '@/views/screen-time/format';
import { ScreenTimeProvider, useScreenTime } from '@/views/screen-time/useScreenTimeState';

import { LibraryPage } from './LibraryPage';
import { UpdateDialog, useUpdate } from './UpdateDialog';
import { WhatsNewDialog } from './WhatsNewDialog';
import {
  normalizeVersion,
  readStorageKey,
  shouldAutoShowUpdate,
  shouldAutoShowWhatsNew,
  UPDATE_PROMPTED_KEY,
  WHATS_NEW_RELEASE,
  WHATS_NEW_SEEN_KEY,
  writeStorageKey,
} from './whatsNewData';

// 非默认主页面与独立侧栏按需懒加载，显著压低主窗口首次解析体积与常驻内存
const loadClipboardPage = () => import('./ClipboardPage').then((m) => ({ default: m.ClipboardPage }));
const loadIslandStudioPage = () => import('./IslandStudioPage').then((m) => ({ default: m.IslandStudioPage }));
const loadOcrHistoryPage = () => import('./OcrHistoryPage').then((m) => ({ default: m.OcrHistoryPage }));
const loadSettingsPage = () => import('./SettingsPage').then((m) => ({ default: m.SettingsPage }));
const loadSyncPage = () => import('./SyncPage').then((m) => ({ default: m.SyncPage }));
const loadToolsHubPage = () =>
  import('@/views/tools/ToolsHubPage').then((m) => ({ default: m.ToolsHubPage }));
const loadInputStatsPage = () =>
  import('@/views/input-stats/InputStatsPage').then((m) => ({ default: m.InputStatsPage }));
const loadNotesManagerPanel = () =>
  import('@/views/notes-manager/NotesManagerPanel').then((m) => ({ default: m.NotesManagerPanel }));
const loadNotesFrostedSidebar = () =>
  import('@/views/notes-manager/shelf/NotesFrostedSidebar').then((m) => ({ default: m.NotesFrostedSidebar }));
const loadNotesShelfStage = () =>
  import('@/views/notes-manager/shelf/NotesShelfWorkspace').then((m) => ({ default: m.NotesShelfStage }));
const loadScreenTimeFrostedSidebar = () =>
  import('@/views/screen-time/ScreenTimeFrostedSidebar').then((m) => ({ default: m.ScreenTimeFrostedSidebar }));
const loadScreenTimeStage = () =>
  import('@/views/screen-time/ScreenTimeWorkspace').then((m) => ({ default: m.ScreenTimeStage }));

const ClipboardPage = lazy(loadClipboardPage);
const IslandStudioPage = lazy(loadIslandStudioPage);
const OcrHistoryPage = lazy(loadOcrHistoryPage);
const SettingsPage = lazy(loadSettingsPage);
const SyncPage = lazy(loadSyncPage);
const ToolsHubPage = lazy(loadToolsHubPage);
const InputStatsPage = lazy(loadInputStatsPage);
const NotesManagerPanel = lazy(loadNotesManagerPanel);
const NotesFrostedSidebar = lazy(loadNotesFrostedSidebar);
const NotesShelfStage = lazy(loadNotesShelfStage);
const ScreenTimeFrostedSidebar = lazy(loadScreenTimeFrostedSidebar);
const ScreenTimeStage = lazy(loadScreenTimeStage);

function prefetchMainPage(id: Page): void {
  switch (id) {
    case 'clipboard':
      void loadClipboardPage();
      break;
    case 'notes':
      void loadNotesFrostedSidebar();
      void loadNotesShelfStage();
      break;
    case 'island':
      void loadIslandStudioPage();
      break;
    case 'screenTime':
      void loadScreenTimeFrostedSidebar();
      void loadScreenTimeStage();
      break;
    case 'tools':
      void loadToolsHubPage();
      break;
    case 'inputStats':
      void loadInputStatsPage();
      break;
    case 'ocr':
      void loadOcrHistoryPage();
      break;
    case 'sync':
      void loadSyncPage();
      break;
    case 'settings':
      void loadSettingsPage();
      break;
    default:
      break;
  }
}

export type Page = 'library' | 'clipboard' | 'notes' | 'island' | 'screenTime' | 'tools' | 'inputStats' | 'ocr' | 'sync' | 'settings';

const NAV: { id: Page; icon: LucideIcon }[] = [
  { id: 'library', icon: Images },
  { id: 'clipboard', icon: ClipboardList },
  { id: 'notes', icon: StickyNote },
  { id: 'island', icon: PanelTop },
  { id: 'screenTime', icon: Clock },
  { id: 'tools', icon: LayoutGrid },
  { id: 'inputStats', icon: Activity },
  { id: 'ocr', icon: ScanText },
  { id: 'sync', icon: MonitorSmartphone },
  { id: 'settings', icon: SettingsIcon },
];

// 侧栏动态计数独立成叶组件，隔离剪贴板 / 便签 / 2 秒输入统计高频刷新，避免整棵 MainView 与当前活跃页面随敲字每 2 秒重渲染
const ClipboardCountBadge = memo(function ClipboardCountBadge() {
  const stats = useQuery({ queryKey: ['clip-stats'], queryFn: clipboard.stats });
  if (!stats.data) return null;
  return <span className="sidebar__count cn-numeric">{stats.data.total.toLocaleString()}</span>;
});

const NotesCountBadge = memo(function NotesCountBadge() {
  const noteStats = useNoteStats();
  if (!noteStats.data || noteStats.data.active <= 0) return null;
  return <span className="sidebar__count cn-numeric">{noteStats.data.active}</span>;
});

const ToolsTimerBadge = memo(function ToolsTimerBadge() {
  const [snap, setSnap] = useState<FocusTimerSnapshot | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    void focusIpc.snapshot().then(setSnap).catch(() => undefined);
    const onVis = () => {
      if (!document.hidden) {
        setNowMs(Date.now());
        void focusIpc.snapshot().then(setSnap).catch(() => undefined);
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  useEvent('focus-timer-state', (next) => {
    setSnap(next);
    setNowMs(Date.now());
  });

  const running = Boolean(snap?.active && snap.status === 'running');
  useEffect(() => {
    if (!running) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => {
      if (!document.hidden) setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(id);
  }, [running]);

  if (!snap || !snap.active) return null;

  const liveNet =
    snap.status === 'running' && snap.runningSinceMs != null
      ? Math.max(0, snap.baseFocusMs + Math.max(0, nowMs - snap.runningSinceMs))
      : Math.max(0, snap.netFocusMs);
  let clockText: string;
  if (snap.mode === 'countdown' && snap.targetMs != null && snap.targetMs > 0) {
    const overtime = liveNet >= snap.targetMs;
    const ms = overtime ? liveNet - snap.targetMs : snap.targetMs - liveNet;
    const secs = Math.max(0, overtime ? Math.floor(ms / 1000) : Math.ceil(ms / 1000));
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    const s = secs % 60;
    const body =
      h > 0
        ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
        : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    clockText = overtime ? `+${body}` : body;
  } else {
    const secs = Math.max(0, Math.floor(liveNet / 1000));
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    const s = secs % 60;
    clockText =
      h > 0
        ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
        : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  const dotColor = snap.distracted
    ? 'var(--cn-orange)'
    : snap.status !== 'running'
      ? 'var(--cn-label-tertiary)'
      : 'var(--cn-green)';

  return (
    <span className="sidebar__timer-badge cn-numeric">
      <span className="sidebar__timer-dot" style={{ background: dotColor }} aria-hidden="true" />
      {clockText}
    </span>
  );
});

const InputStatsCountBadge = memo(function InputStatsCountBadge() {
  const qc = useQueryClient();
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
  if (!todayInput.data || todayInput.data.todayKeystrokes <= 0) return null;
  return (
    <span className="sidebar__count cn-numeric">
      {formatCompactCount(todayInput.data.todayKeystrokes)}
    </span>
  );
});

const SIDEBAR_PLUGIN_ICONS: Record<string, LucideIcon> = {
  calendar: Calendar,
  gauge: Gauge,
  download: Download,
};

const SidebarPlugins = memo(function SidebarPlugins() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const list = useQuery({
    queryKey: ['plugins-list'],
    queryFn: pluginIpc.list,
    refetchOnWindowFocus: true,
  });
  useEvent('plugins-changed', () => {
    void qc.invalidateQueries({ queryKey: ['plugins-list'] });
  });
  const visible = (list.data ?? []).filter((p) => p.installed && p.pref.showInSidebar);
  if (visible.length === 0) return null;
  return (
    <>
      <div className="sidebar__plugins-divider" aria-hidden="true" />
      {visible.map((item) => {
        const Icon = SIDEBAR_PLUGIN_ICONS[item.icon] ?? Puzzle;
        const label = t(`settings.plugins.items.${item.id}.name`, { defaultValue: item.name });
        return (
          <div key={item.id} className="sidebar__plugin-row">
            <button
              type="button"
              className={`sidebar__item${item.running ? ' sidebar__plugin-item' : ''}`}
              title={
                item.running
                  ? t('settings.plugins.sidebarRunning')
                  : t('settings.plugins.sidebarReady')
              }
              onClick={() => {
                void pluginIpc
                  .launch(item.id)
                  .then(() => qc.invalidateQueries({ queryKey: ['plugins-list'] }))
                  .catch(notify.error);
              }}
            >
              <Icon size={16} strokeWidth={1.5} />
              <span>{label}</span>
              {item.running && <span className="sidebar__plugin-dot" aria-hidden="true" />}
            </button>
            {item.running && (
              <button
                type="button"
                className="sidebar__plugin-stop"
                title={t('settings.plugins.stop')}
                aria-label={t('settings.plugins.stop')}
                onClick={(e) => {
                  e.stopPropagation();
                  void pluginIpc
                    .stop(item.id)
                    .then(() => qc.invalidateQueries({ queryKey: ['plugins-list'] }))
                    .catch(notify.error);
                }}
              >
                <Square size={10} fill="currentColor" strokeWidth={1.8} />
              </button>
            )}
          </div>
        );
      })}
    </>
  );
});

export default function MainView() {
  const [page, setPage] = useState<Page>('library');
  return (
    <NotesShelfProvider defaultSidebarOpen={true} active={page === 'notes'}>
      <ScreenTimeProvider defaultSidebarOpen={true} active={page === 'screenTime'}>
        <MainViewInner page={page} setPage={setPage} />
      </ScreenTimeProvider>
    </NotesShelfProvider>
  );
}

function MainViewInner({ page, setPage }: { page: Page; setPage: (p: Page) => void }) {
  const { t } = useTranslation();
  useLiveInvalidation();
  const shelf = useNotesShelf();
  const screenTime = useScreenTime();
  const [showMainNavInNotes, setShowMainNavInNotes] = useState(false);
  const [showMainNavInScreenTime, setShowMainNavInScreenTime] = useState(false);
  const [leaving, setLeaving] = useState<{ page: Page; dir: 1 | -1 } | null>(null);
  const [routeDir, setRouteDir] = useState<1 | -1>(1);
  const [section, setSection] = useState<string | null>(null);
  const [sectionSeq, setSectionSeq] = useState(0);
  const leaveTimerRef = useRef<number | null>(null);
  const pageRef = useRef<Page>(page);
  pageRef.current = page;

  const navigateTo = useCallback((next: Page, nextSection: string | null = null) => {
    setSection(nextSection);
    if (nextSection || next === 'tools') setSectionSeq((n) => n + 1);
    if (next === 'notes') {
      setShowMainNavInNotes(false);
    }
    if (next === 'screenTime') {
      setShowMainNavInScreenTime(false);
    }
    const cur = pageRef.current;
    if (next === cur) {
      if (next === 'notes') shelf.setSidebarOpen(true);
      if (next === 'screenTime') screenTime.setSidebarOpen(true);
      return;
    }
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
  }, [screenTime, setPage, shelf]);

  useEffect(() => {
    return () => {
      if (leaveTimerRef.current !== null) window.clearTimeout(leaveTimerRef.current);
    };
  }, []);
  const settings = useSettings();
  const notesLayout = settings?.notes?.managerLayout ?? 'shelf';
  const isNotesShelfPage = page === 'notes' && (notesLayout !== 'classic' || shelf.onboardingOpen);
  const showNotesSidebar = isNotesShelfPage && !showMainNavInNotes;
  const isScreenTimePage = page === 'screenTime';
  const showScreenTimeSidebar = isScreenTimePage && !showMainNavInScreenTime;
  const collapseSidebar =
    (showNotesSidebar && !shelf.sidebarOpen) || (showScreenTimeSidebar && !screenTime.sidebarOpen);
  // 有新版本（且没选"不显示更新提示"）：设置旁边亮个小红点，并在主窗口首次可见时自动弹出更新公告一次
  const { status: updateStatus, prompt: updatePrompt } = useUpdate();
  const [updOpen, setUpdOpen] = useState(false);
  const [whatsNewOpen, setWhatsNewOpen] = useState(false);
  const whatsNewAutoFiredRef = useRef(false);

  // 检测到新版本（未跳过、且该版本号尚未在主窗口自动弹过）：直接弹一次更新公告，无需用户自己翻去设置页
  useEffect(() => {
    const avail = updateStatus?.available?.version;
    if (!updatePrompt || !avail) return;
    const skipped = settings?.update.skippedVersion;
    const tryShow = () => {
      if (document.hidden) return;
      if (!shouldAutoShowUpdate(avail, skipped, readStorageKey(UPDATE_PROMPTED_KEY))) return;
      writeStorageKey(UPDATE_PROMPTED_KEY, normalizeVersion(avail));
      setWhatsNewOpen(false);
      setUpdOpen(true);
    };
    tryShow();
    document.addEventListener('visibilitychange', tryShow);
    return () => document.removeEventListener('visibilitychange', tryShow);
  }, [settings?.update.skippedVersion, updatePrompt, updateStatus?.available?.version]);

  // 升级到新版本后首次打开主窗口：自动展示一次「本次更新亮点」公告，之后不再重复打扰
  const currentVersion = updateStatus?.current;
  useEffect(() => {
    if (whatsNewAutoFiredRef.current) return;
    if (shelf.onboardingOpen || screenTime.onboardingOpen) return;
    if (!shouldAutoShowWhatsNew(currentVersion, readStorageKey(WHATS_NEW_SEEN_KEY), updatePrompt)) return;
    let timer: number | null = null;
    const schedule = () => {
      if (document.hidden || whatsNewAutoFiredRef.current) return;
      if (!shouldAutoShowWhatsNew(currentVersion, readStorageKey(WHATS_NEW_SEEN_KEY), updatePrompt)) return;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        if (document.hidden || whatsNewAutoFiredRef.current) return;
        whatsNewAutoFiredRef.current = true;
        writeStorageKey(WHATS_NEW_SEEN_KEY, WHATS_NEW_RELEASE.version);
        setWhatsNewOpen(true);
      }, 420);
    };
    schedule();
    document.addEventListener('visibilitychange', schedule);
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', schedule);
    };
  }, [currentVersion, screenTime.onboardingOpen, shelf.onboardingOpen, updatePrompt]);

  // Rust 侧（托盘、剪贴板面板的齿轮按钮）可以指定打开哪一页：`settings:translate` / `tools:focus-review:<id>`
  useEvent('navigate', (target) => {
    const colonIdx = target.indexOf(':');
    const p = colonIdx >= 0 ? target.slice(0, colonIdx) : target;
    const s = colonIdx >= 0 ? target.slice(colonIdx + 1) : null;
    if (
      p === 'library' ||
      p === 'clipboard' ||
      p === 'notes' ||
      p === 'island' ||
      p === 'screenTime' ||
      p === 'tools' ||
      p === 'inputStats' ||
      p === 'ocr' ||
      p === 'sync' ||
      p === 'settings'
    ) {
      navigateTo(p, s);
    }
  });

  const start = (intent: 'normal' | 'longshot' | 'ocr') => void capture.start(intent).catch(notify.error);

  return (
    <div className="main-root">
      <aside
        className={`sidebar${showNotesSidebar ? ' sidebar--notes-shelf' : ''}${showScreenTimeSidebar ? ' sidebar--screen-time' : ''}${collapseSidebar ? ' sidebar--collapsed' : ''}`}
      >
        {showNotesSidebar ? (
          <div key="notes-sidebar" className="sidebar-morph-panel">
            <Suspense fallback={null}>
              <NotesFrostedSidebar
                embeddedInMain
                onBackToMainNav={() => setShowMainNavInNotes(true)}
              />
            </Suspense>
          </div>
        ) : showScreenTimeSidebar ? (
          <div key="screen-time-sidebar" className="sidebar-morph-panel">
            <Suspense fallback={null}>
              <ScreenTimeFrostedSidebar
                embeddedInMain
                onBackToMainNav={() => setShowMainNavInScreenTime(true)}
              />
            </Suspense>
          </div>
        ) : (
          <div key="main-sidebar" className="sidebar-morph-panel">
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
            <div className="sidebar__nav">
              {NAV.map(({ id, icon: Icon }) => (
                <button
                  key={id}
                  type="button"
                  className="sidebar__item"
                  data-active={page === id}
                  onMouseEnter={() => prefetchMainPage(id)}
                  onFocus={() => prefetchMainPage(id)}
                  onClick={() => {
                    if (id === 'screenTime' && (settings?.screenRecord?.uiMode ?? 'full') === 'simple') {
                      void screenRecord.openSimpleWindow('day').catch(notify.error);
                      return;
                    }
                    navigateTo(id, null);
                  }}
                >
                  <Icon size={16} strokeWidth={1.5} />
                  {t(`nav.${id}`)}
                  {id === 'clipboard' && <ClipboardCountBadge />}
                  {id === 'notes' && <NotesCountBadge />}
                  {id === 'island' && (settings?.island?.enabled ?? true) && (
                    <span className="sidebar__count cn-numeric">{settings?.island?.widgets?.length ?? 9}</span>
                  )}
                  {id === 'screenTime' && (screenTime.sidebarSummary?.totals.activeMs ?? 0) > 0 && (
                    <span className="sidebar__count cn-numeric">
                      {formatDuration(screenTime.sidebarSummary!.totals.activeMs)}
                    </span>
                  )}
                  {id === 'tools' && <ToolsTimerBadge />}
                  {id === 'inputStats' && <InputStatsCountBadge />}
                  {id === 'settings' && updatePrompt && <span className="sidebar__dot" title={t('update.dot')} />}
                </button>
              ))}
              <SidebarPlugins />
            </div>
            <button
              type="button"
              className="sidebar__item"
              onClick={() => openGlobalSearch()}
            >
              <Search size={16} strokeWidth={1.5} />
              <span>{t('common.search', { defaultValue: '搜索' })}</span>
              <span className="sidebar__count">{shortcutLabel('Ctrl+K')}</span>
            </button>
            <button
              type="button"
              className="sidebar__item"
              onClick={() => navigateTo('settings', 'hotkeys')}
            >
              <Keyboard size={16} strokeWidth={1.5} />
              {t('nav.hotkeys')}
            </button>
          </div>
        )}
      </aside>
      <main
        className={
          isNotesShelfPage
            ? 'content content--notes-shelf'
            : isScreenTimePage
              ? 'content content--screen-time'
              : page === 'settings' || page === 'sync' || page === 'island' || page === 'tools'
                ? 'content content--grouped'
                : 'content'
        }
      >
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
              <Suspense fallback={null}>
                {slot.id === 'library' && <LibraryPage />}
                {slot.id === 'clipboard' && <ClipboardPage />}
                {slot.id === 'notes' &&
                  (notesLayout === 'classic' && !shelf.onboardingOpen ? (
                    <NotesManagerPanel />
                  ) : (
                    <NotesShelfStage
                      showTopNav
                      forceShowSidebarBtn={showMainNavInNotes}
                      onExpandSidebar={() => setShowMainNavInNotes(false)}
                    />
                  ))}
                {slot.id === 'island' && <IslandStudioPage />}
                {slot.id === 'screenTime' && (
                  <ScreenTimeStage
                    forceShowSidebarBtn={showMainNavInScreenTime}
                    onExpandSidebar={() => setShowMainNavInScreenTime(false)}
                  />
                )}
                {slot.id === 'tools' && (
                  <ToolsHubPage
                    section={section}
                    sectionSeq={sectionSeq}
                    onNavigate={(p, s) => navigateTo(p, s ?? null)}
                  />
                )}
                {slot.id === 'inputStats' && <InputStatsPage />}
                {slot.id === 'ocr' && <OcrHistoryPage />}
                {slot.id === 'sync' && <SyncPage />}
                {slot.id === 'settings' && (
                  <SettingsPage
                    section={section}
                    sectionSeq={sectionSeq}
                    onReplayNotesOnboarding={() => {
                      shelf.replayOnboarding();
                      navigateTo('notes', null);
                    }}
                    onReplayScreenTimeOnboarding={() => {
                      screenTime.replayOnboarding();
                      navigateTo('screenTime', null);
                    }}
                    onOpenUpdateDialog={() => setUpdOpen(true)}
                    onOpenWhatsNew={() => setWhatsNewOpen(true)}
                  />
                )}
              </Suspense>
            </div>
          ))}
        </div>
      </main>
      <GlobalSearchModal
        privacyBlur={screenTime.privacyBlur}
        onNavigateMainPage={(p) => navigateTo(p, null)}
      />
      {updateStatus && <UpdateDialog status={updateStatus} open={updOpen} onClose={() => setUpdOpen(false)} />}
      <WhatsNewDialog
        open={whatsNewOpen}
        onClose={() => {
          writeStorageKey(WHATS_NEW_SEEN_KEY, WHATS_NEW_RELEASE.version);
          setWhatsNewOpen(false);
        }}
        onTrySimpleScreenTime={() => {
          void screenRecord.openSimpleWindow('day').catch(notify.error);
        }}
      />
    </div>
  );
}
