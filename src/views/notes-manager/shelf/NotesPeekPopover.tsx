// 轻量毛玻璃笔记预览浮窗（复刻视频 3 的 00:01–00:03）：
// 不打断当前浏览或写作位置，一键偷看另一篇笔记正文与待办（支持直接勾选待办），
// 顶栏点 ↗ 直接展开全画布编辑，点外弹图标直接贴到桌面！

import { AnimatePresence, motion } from 'framer-motion';
import { ArrowUpRight, Check, ExternalLink, X } from 'lucide-react';
import { useMemo } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { splitNoteBodyAndAudio } from '@/views/notes/noteAudio';
import { splitNoteBodyAndImages } from '@/views/notes/noteImages';

import { swatchOfFolder } from './folderTheme';
import { useNotesShelf } from './useNotesShelfState';

const TODO_LINE_RE = /^\s*[-*+]\s+\[([ xX])\]\s?(.*)$/;
const BULLET_LINE_RE = /^\s*[-*+]\s+(.*)$/;
const HEADING_LINE_RE = /^(#{1,3})\s+(.*)$/;

export function NotesPeekPopover() {
  const { t } = useTranslation();
  const shelf = useNotesShelf();
  const peek = shelf.peekNote;

  const note = useMemo(
    () => (peek ? shelf.allNotes.find((n) => n.id === peek.noteId) ?? null : null),
    [peek, shelf.allNotes],
  );
  const folder = note?.folderId ? shelf.folderMap.get(note.folderId) ?? null : null;
  const swatch = folder ? swatchOfFolder(folder.color) : null;

  const lines = useMemo(() => {
    if (!note) return [];
    const { bodyWithoutAudio } = splitNoteBodyAndAudio(note.body);
    const { textBody } = splitNoteBodyAndImages(bodyWithoutAudio);
    return textBody.split('\n').slice(0, 16);
  }, [note]);

  if (typeof document === 'undefined') return null;

  const cardW = 340;
  const cardH = 300;
  const left = peek ? Math.max(14, Math.min(peek.x, window.innerWidth - cardW - 14)) : 0;
  const top = peek ? Math.max(44, Math.min(peek.y, window.innerHeight - cardH - 14)) : 0;

  return createPortal(
    <AnimatePresence>
      {peek && note && (
        <motion.div
          className="ns-peek-overlay"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.12 }}
          onClick={shelf.closePeekNote}
        >
          <motion.div
            className="ns-peek-card"
            role="dialog"
            aria-label={note.title || t('notes.shelf.untitled')}
            style={{ left, top, width: cardW }}
            initial={{ opacity: 0, scale: 0.9, y: 6 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.94, y: 4 }}
            transition={{
              scale: { type: 'spring', stiffness: 520, damping: 32 },
              y: { type: 'spring', stiffness: 520, damping: 32 },
              opacity: { duration: 0.11 },
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <header className="ns-peek-card__bar">
              <div className="ns-peek-card__bar-left">
                {swatch && (
                  <span
                    className="ns-peek-card__dot"
                    style={{ background: swatch.accent }}
                  />
                )}
                <span className="ns-peek-card__bar-title">
                  {note.title.trim() || t('notes.shelf.untitled')}
                </span>
              </div>
              <div className="ns-peek-card__bar-actions">
                <button
                  type="button"
                  className="ns-peek-card__btn"
                  title={t('notes.shelf.popOutDesktop')}
                  aria-label={t('notes.shelf.popOutDesktop')}
                  onClick={() => {
                    shelf.closePeekNote();
                    void shelf.popOutToDesktop(note.id);
                  }}
                >
                  <ExternalLink size={12.5} strokeWidth={2} />
                </button>
                <button
                  type="button"
                  className="ns-peek-card__btn"
                  title={t('notes.shelf.expandFull')}
                  aria-label={t('notes.shelf.expandFull')}
                  onClick={() => {
                    shelf.closePeekNote();
                    shelf.openNote(note.id, note.folderId);
                  }}
                >
                  <ArrowUpRight size={13.5} strokeWidth={2.2} />
                </button>
                <button
                  type="button"
                  className="ns-peek-card__btn"
                  title={t('common.close')}
                  aria-label={t('common.close')}
                  onClick={shelf.closePeekNote}
                >
                  <X size={13} strokeWidth={2.2} />
                </button>
              </div>
            </header>

            <div
              className="ns-peek-card__body"
              onDoubleClick={() => {
                shelf.closePeekNote();
                shelf.openNote(note.id, note.folderId);
              }}
            >
              <h3 className="ns-peek-card__h">
                {note.title.trim() || t('notes.shelf.untitled')}
              </h3>
              {lines.every((l) => !l.trim()) ? (
                <p className="ns-peek-card__empty">{t('notes.shelf.emptyBody')}</p>
              ) : (
                lines.map((raw, idx) => {
                  const trimmed = raw.trim();
                  if (!trimmed) return <div key={idx} className="ns-peek-card__gap" />;
                  const todoM = raw.match(TODO_LINE_RE);
                  if (todoM) {
                    const checked = todoM[1] === 'x' || todoM[1] === 'X';
                    return (
                      <div key={idx} className={`ns-peek-card__todo${checked ? ' is-done' : ''}`}>
                        <button
                          type="button"
                          className={`ns-card__cb${checked ? ' is-checked' : ''}`}
                          onClick={() => void shelf.toggleCardTodo(note, idx)}
                        >
                          {checked && <Check size={9} strokeWidth={3} />}
                        </button>
                        <span>{todoM[2]}</span>
                      </div>
                    );
                  }
                  const headM = trimmed.match(HEADING_LINE_RE);
                  if (headM) {
                    return (
                      <div key={idx} className="ns-peek-card__subh">
                        {headM[2]}
                      </div>
                    );
                  }
                  const bulM = raw.match(BULLET_LINE_RE);
                  if (bulM) {
                    return (
                      <div key={idx} className="ns-peek-card__bullet">
                        <span>•</span>
                        <span>{bulM[1]}</span>
                      </div>
                    );
                  }
                  return (
                    <p key={idx} className="ns-peek-card__p">
                      {trimmed.replace(/\*\*|__|~~|`/g, '')}
                    </p>
                  );
                })
              )}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}
