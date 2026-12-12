// 按需浮现的 macOS 风格顶栏标签条 + 弹簧拖拽重排 + 往下/外撕出变 ClipFlow 桌面贴片便签（复刻视频 3 00:08–00:10 & 00:25–00:28）。

import { AnimatePresence, motion } from 'framer-motion';
import { ExternalLink, Plus, X } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import type { NoteItem } from '@/lib/types';
import { splitNoteBodyAndAudio } from '@/views/notes/noteAudio';
import { splitNoteBodyAndImages } from '@/views/notes/noteImages';
import { formatCompactPreview } from '@/views/notes/noteMarkdown';

import { swatchOfFolder } from './folderTheme';
import { useNotesShelf } from './useNotesShelfState';

const TAB_SPRING = { type: 'spring' as const, stiffness: 480, damping: 36, mass: 0.8 };

interface TearPreview {
  tabId: string;
  noteId: string;
  title: string;
  snippet: string;
  accent?: string;
  x: number;
  y: number;
  ready: boolean;
}

export function NotesTabStrip() {
  const { t } = useTranslation();
  const shelf = useNotesShelf();
  const stripRef = useRef<HTMLDivElement>(null);
  const [tear, setTear] = useState<TearPreview | null>(null);
  const [draggingTabId, setDraggingTabId] = useState<string | null>(null);

  const noteMap = useMemo(() => {
    const m = new Map<string, NoteItem>();
    for (const n of shelf.allNotes) m.set(n.id, n);
    return m;
  }, [shelf.allNotes]);

  // 平时隐身：只有多开标签（>= 2）或处于空白新标签态时才顺滑出现
  const shouldShow =
    shelf.tabs.length >= 2 || shelf.route.kind === 'blank-tab';

  if (!shouldShow) return null;

  return (
    <>
      <motion.div
        ref={stripRef}
        className="ns-tab-strip"
        initial={{ opacity: 0, y: -4 }}
        animate={{ opacity: 1, y: 0 }}
        exit={{ opacity: 0, y: -4 }}
        transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
      >
        <AnimatePresence initial={false}>
          {shelf.tabs.map((tab, idx) => {
            const note = tab.noteId ? noteMap.get(tab.noteId) : null;
            const folder = note?.folderId ? shelf.folderMap.get(note.folderId) : null;
            const swatch = folder ? swatchOfFolder(folder.color) : null;
            const isActive =
              shelf.activeTabId === tab.tabId &&
              (shelf.route.kind === 'note' || shelf.route.kind === 'blank-tab');
            const label = note
              ? note.title.trim() || t('notes.shelf.untitled')
              : t('notes.shelf.emptyTabTitle');

            return (
              <motion.div
                key={tab.tabId}
                layout
                initial={{ opacity: 0, scale: 0.9, width: 0 }}
                animate={{ opacity: 1, scale: 1, width: 'auto' }}
                exit={{ opacity: 0, scale: 0.9, width: 0 }}
                transition={TAB_SPRING}
                className={`ns-tab${isActive ? ' is-active' : ''}${draggingTabId === tab.tabId ? ' is-dragging' : ''}`}
                data-tab-index={idx}
                onClick={() => shelf.activateTab(tab.tabId)}
                onAuxClick={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    shelf.closeTab(tab.tabId);
                  }
                }}
                onPointerDown={(e) => {
                  if (e.button !== 0) return;
                  const target = e.target as HTMLElement | null;
                  if (target?.closest('.ns-tab__close')) return;

                  const startX = e.clientX;
                  const startY = e.clientY;
                  let curIdx = idx;
                  let started = false;
                  let isTear = false;

                  const snippet = note
                    ? formatCompactPreview(
                        splitNoteBodyAndImages(splitNoteBodyAndAudio(note.body).bodyWithoutAudio)
                          .textBody,
                      ).slice(0, 96)
                    : '';

                  const onMove = (ev: PointerEvent) => {
                    const dx = ev.clientX - startX;
                    const dy = ev.clientY - startY;
                    if (!started) {
                      if (Math.hypot(dx, dy) < 6) return;
                      started = true;
                      setDraggingTabId(tab.tabId);
                    }

                    // 两段式撕出形变（复刻视频 3 00:26–00:28）：
                    // Stage A (dy 18..64px)：紧凑磨砂标签药丸跟随光标；
                    // Stage B (dy > 64px)：丝滑弹簧膨胀为带色条顶栏的迷你悬浮窗口预览卡，松手弹出桌面贴片！
                    if (tab.noteId && Math.abs(dy) > 18) {
                      isTear = true;
                      setTear({
                        tabId: tab.tabId,
                        noteId: tab.noteId,
                        title: label,
                        snippet,
                        accent: swatch?.accent,
                        x: ev.clientX,
                        y: ev.clientY,
                        ready: Math.abs(dy) > 64,
                      });
                      return;
                    }
                    if (isTear) {
                      isTear = false;
                      setTear(null);
                    }

                    // 横向在标签条内弹簧重排顺序
                    const hit = document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null;
                    const overTab = hit?.closest<HTMLElement>('[data-tab-index]');
                    if (overTab) {
                      const nextIdx = Number(overTab.dataset.tabIndex);
                      if (!Number.isNaN(nextIdx) && nextIdx !== curIdx) {
                        shelf.reorderTabs(curIdx, nextIdx);
                        curIdx = nextIdx;
                      }
                    }
                  };

                  const onUp = () => {
                    window.removeEventListener('pointermove', onMove, true);
                    window.removeEventListener('pointerup', onUp, true);
                    window.removeEventListener('pointercancel', onUp, true);
                    setDraggingTabId(null);
                    setTear((curTear) => {
                      if (curTear?.ready) {
                        void shelf.tearOffTabToDesktop(curTear.tabId);
                      }
                      return null;
                    });
                  };

                  window.addEventListener('pointermove', onMove, true);
                  window.addEventListener('pointerup', onUp, true);
                  window.addEventListener('pointercancel', onUp, true);
                }}
              >
                {swatch && (
                  <span
                    className="ns-tab__dot"
                    style={{ background: swatch.accent }}
                    aria-hidden="true"
                  />
                )}
                <span className="ns-tab__label">{label}</span>
                <button
                  type="button"
                  className="ns-tab__close"
                  title={t('notes.shelf.closeTab')}
                  aria-label={t('notes.shelf.closeTab')}
                  onClick={(e) => {
                    e.stopPropagation();
                    shelf.closeTab(tab.tabId);
                  }}
                >
                  <X size={10.5} strokeWidth={2.4} />
                </button>
              </motion.div>
            );
          })}
        </AnimatePresence>

        <button
          type="button"
          className="ns-tab-add"
          title={t('notes.shelf.newTab')}
          aria-label={t('notes.shelf.newTab')}
          onClick={shelf.openNewBlankTab}
        >
          <Plus size={12.5} strokeWidth={2.2} />
        </button>
      </motion.div>

      {/* 两段式撕出标签浮卡（Stage A 紧凑药丸 ↔ Stage B 带色条迷你浮窗预览） */}
      {tear &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className={`ns-tear-preview${tear.ready ? ' is-ready' : ' is-pill-stage'}`}
            aria-hidden="true"
            style={{
              transform: `translate3d(${Math.round(tear.x - (tear.ready ? 112 : 76))}px, ${Math.round(tear.y - 18)}px, 0)`,
              ...(tear.accent ? ({ '--ns-tear-accent': tear.accent } as React.CSSProperties) : {}),
            }}
          >
            <div className="ns-tear-preview__head">
              {tear.accent && (
                <span className="ns-tear-preview__dot" style={{ background: tear.accent }} />
              )}
              <span className="ns-tear-preview__title">{tear.title}</span>
              {tear.ready && (
                <ExternalLink size={11} strokeWidth={2.2} className="ns-tear-preview__ico" />
              )}
            </div>
            {tear.ready && (
              <div className="ns-tear-preview__sheet">
                {tear.snippet && <p className="ns-tear-preview__body">{tear.snippet}</p>}
                <div className="ns-tear-preview__hint">{t('notes.shelf.tearOffHint')}</div>
              </div>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}
