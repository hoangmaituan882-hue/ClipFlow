// 新一代便签空间总控舞台：
// - `mode="window"`：独立「所有笔记」窗口，保留现有圆角边框、红黄绿圆点与暖象牙/深炭黑主题，顶栏融入 ◧ + ← → + 命令面板入口；
// - `mode="main"`：主窗口便签页，左侧由 MainView 将主导航栏直接平滑切换成 NotesFrostedSidebar，右侧渲染纯净书架/画布舞台！

import '@/views/notes/notes-fonts.css';
import './notes-shelf.css';

import { getCurrentWindow } from '@tauri-apps/api/window';
import { AnimatePresence, LayoutGroup, motion } from 'framer-motion';
import {
  ArrowLeft,
  ArrowRight,
  Command,
  PanelLeft,
  PencilLine,
  Search,
} from 'lucide-react';
import { lazy, Suspense } from 'react';
import { useTranslation } from 'react-i18next';

import { isMac } from '@/lib/platform';

import { FolderDialog } from './FolderDialog';
import { NotesCommandPalette } from './NotesCommandPalette';
import { NotesFrostedSidebar } from './NotesFrostedSidebar';
import { NotesOnboarding } from './NotesOnboarding';
import { NotesPeekPopover } from './NotesPeekPopover';
import { NotesShelfHome } from './NotesShelfHome';
import { NotesTabStrip } from './NotesTabStrip';
import { StackedDragOverlay } from './StackedDragOverlay';
import { NotesShelfProvider, useNotesShelf } from './useNotesShelfState';

const LazyNotesCanvasEditor = lazy(() =>
  import('./NotesCanvasEditor').then((m) => ({ default: m.NotesCanvasEditor })),
);

const SIDEBAR_SPRING = { type: 'spring' as const, stiffness: 420, damping: 36, mass: 0.85 };

/** 纯右侧画布舞台（供主窗口 `MainView` 和独立窗口共用） */
export function NotesShelfStage({
  showTopNav = true,
  forceShowSidebarBtn = false,
  onExpandSidebar,
}: {
  /** 主窗口模式下在画布顶栏展示 ◧（当侧栏收起或正显示主导航时）+ ← → + 按需标签条 + ⌘K */
  showTopNav?: boolean;
  forceShowSidebarBtn?: boolean;
  onExpandSidebar?: () => void;
}) {
  const { t } = useTranslation();
  const shelf = useNotesShelf();
  const mod = isMac ? '⌘' : 'Ctrl+';

  return (
    <LayoutGroup id="clipflow-notes-shelf">
      <div className="ns-stage">
        {showTopNav && (
          <div className={`ns-stage-bar${shelf.canvasScrolled ? ' is-scrolled' : ''}`}>
            <div className="ns-stage-bar__left">
              {(!shelf.sidebarOpen || forceShowSidebarBtn) && (
                <button
                  type="button"
                  className="ns-nav-btn"
                  title={t('notes.shelf.toggleSidebar')}
                  aria-label={t('notes.shelf.toggleSidebar')}
                  onClick={() => {
                    shelf.setSidebarOpen(true);
                    onExpandSidebar?.();
                  }}
                >
                  <PanelLeft size={15} strokeWidth={1.8} />
                </button>
              )}
              <button
                type="button"
                className="ns-nav-btn"
                disabled={!shelf.canGoBack}
                title={t('notes.shelf.back')}
                aria-label={t('notes.shelf.back')}
                onClick={shelf.goBack}
              >
                <ArrowLeft size={15} strokeWidth={1.8} />
              </button>
              <button
                type="button"
                className="ns-nav-btn"
                disabled={!shelf.canGoForward}
                title={t('notes.shelf.forward')}
                aria-label={t('notes.shelf.forward')}
                onClick={shelf.goForward}
              >
                <ArrowRight size={15} strokeWidth={1.8} />
              </button>
            </div>

            <div className="ns-stage-bar__center">
              <NotesTabStrip />
            </div>

            <div className="ns-stage-bar__right">
              <button
                type="button"
                className="ns-nav-btn"
                title={t('notes.shelf.openCommandPalette')}
                aria-label={t('notes.shelf.openCommandPalette')}
                onClick={() => shelf.setCommandOpen(true)}
              >
                <Command size={14} strokeWidth={1.8} />
              </button>
            </div>
          </div>
        )}

        <div className="ns-stage-body">
          {shelf.route.kind === 'note' ? (
            <Suspense fallback={null}>
              <LazyNotesCanvasEditor noteId={shelf.route.noteId} />
            </Suspense>
          ) : shelf.route.kind === 'blank-tab' ? (
            <div className="ns-blank-tab">
              <button
                type="button"
                className="ns-blank-tab__btn"
                onClick={() => void shelf.createNote()}
              >
                <PencilLine size={14} strokeWidth={1.8} />
                <span>{t('notes.shelf.newNote')}</span>
                <kbd>{mod}N</kbd>
              </button>
              <button
                type="button"
                className="ns-blank-tab__btn"
                onClick={() => shelf.setCommandOpen(true)}
              >
                <Search size={14} strokeWidth={1.8} />
                <span>{t('notes.shelf.openNoteCmd')}</span>
                <kbd>{mod}O</kbd>
              </button>
            </div>
          ) : (
            <NotesShelfHome />
          )}
        </div>
        <NotesOnboarding />
      </div>

      <NotesCommandPalette />
      <NotesPeekPopover />
      <FolderDialog />
      <StackedDragOverlay />
    </LayoutGroup>
  );
}

/** 独立「所有笔记」窗口的书架画布壳（保留原有圆角边框、红黄绿三色圆点与暖象牙/深炭黑底色） */
function StandaloneShelfInner() {
  const { t } = useTranslation();
  const shelf = useNotesShelf();
  const win = getCurrentWindow();

  return (
    <div className="ns-window-shell">
      <header
        className={`ns-window-titlebar${shelf.canvasScrolled ? ' is-scrolled' : ''}`}
        data-tauri-drag-region
      >
        <div className="hmn-traffic">
          <button
            type="button"
            className="hmn-traffic__btn hmn-traffic__btn--close"
            data-tip={t('notes.close')}
            aria-label={t('notes.close')}
            onClick={() => void win.close()}
          />
          <button
            type="button"
            className="hmn-traffic__btn hmn-traffic__btn--min"
            data-tip={t('window.minimize')}
            aria-label={t('window.minimize')}
            onClick={() => void win.minimize()}
          />
          <button
            type="button"
            className="hmn-traffic__btn hmn-traffic__btn--max"
            data-tip={t('window.maximize')}
            aria-label={t('window.maximize')}
            onClick={() => void win.toggleMaximize()}
          />
        </div>

        <div className="ns-window-titlebar__nav">
          <button
            type="button"
            className={`ns-nav-btn${shelf.sidebarOpen ? ' is-active' : ''}`}
            title={t('notes.shelf.toggleSidebar')}
            aria-label={t('notes.shelf.toggleSidebar')}
            onClick={() => shelf.setSidebarOpen((v) => !v)}
          >
            <PanelLeft size={15} strokeWidth={1.8} />
          </button>
          <button
            type="button"
            className="ns-nav-btn"
            disabled={!shelf.canGoBack}
            title={t('notes.shelf.back')}
            aria-label={t('notes.shelf.back')}
            onClick={shelf.goBack}
          >
            <ArrowLeft size={15} strokeWidth={1.8} />
          </button>
          <button
            type="button"
            className="ns-nav-btn"
            disabled={!shelf.canGoForward}
            title={t('notes.shelf.forward')}
            aria-label={t('notes.shelf.forward')}
            onClick={shelf.goForward}
          >
            <ArrowRight size={15} strokeWidth={1.8} />
          </button>
        </div>

        <div className="ns-window-titlebar__tabs" data-tauri-drag-region>
          <NotesTabStrip />
        </div>

        <button
          type="button"
          className="ns-nav-btn"
          title={t('notes.shelf.openCommandPalette')}
          aria-label={t('notes.shelf.openCommandPalette')}
          onClick={() => shelf.setCommandOpen(true)}
        >
          <Command size={14} strokeWidth={1.8} />
        </button>
      </header>

      <div className={`ns-window-body${shelf.sidebarOpen ? ' is-sidebar-open' : ''}`}>
        <AnimatePresence initial={false}>
          {shelf.sidebarOpen && (
            <motion.div
              className="ns-sidebar-slot"
              initial={{ width: 0, opacity: 0 }}
              animate={{ width: shelf.sidebarWidth, opacity: 1 }}
              exit={{ width: 0, opacity: 0 }}
              transition={SIDEBAR_SPRING}
            >
              <NotesFrostedSidebar />
            </motion.div>
          )}
        </AnimatePresence>

        <div className="ns-window-canvas-frame">
          <NotesShelfStage showTopNav={false} />
        </div>
      </div>
    </div>
  );
}

export function NotesShelfWindow({ initialNoteId }: { initialNoteId?: string | null }) {
  return (
    <NotesShelfProvider initialNoteId={initialNoteId} defaultSidebarOpen={false}>
      <StandaloneShelfInner />
    </NotesShelfProvider>
  );
}
