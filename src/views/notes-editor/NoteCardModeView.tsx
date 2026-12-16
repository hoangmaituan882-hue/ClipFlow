import {
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  Image as ImageIcon,
  Maximize2,
  Mic,
  MoreHorizontal,
  Palette,
  Pencil,
  Pin,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { notes } from '@/lib/ipc';
import { assetUrl } from '@/lib/platform';
import type { KnownAppEntry, NoteCollectorMode, NoteItem, NoteTrigger } from '@/lib/types';

import { NoteLivingPreview } from '../notes/NoteLivingPreview';
import { splitNoteBodyAndAudio } from '../notes/noteAudio';
import { splitNoteBodyAndImages } from '../notes/noteImages';
import { parseTodoStats } from '../notes/noteMarkdown';
import { indexedNoteLines } from '../notes/notePreviewModel';
import {
  extractCardTodos,
  orderCardTodos,
  type CardContentMode,
  type CardDoneOrder,
} from '../notes/noteTodoBatch';
import { NoteCardContextMenu } from './NoteCardContextMenu';

export type CardSizePreset = 'square' | 'wide' | 'tall';

export interface CardStackControls {
  title: string;
  index: number;
  total: number;
  slideDir?: 1 | -1;
  slideSeq?: number;
  onStep: (dir: 1 | -1) => void;
  onAddNote: () => void;
  onCloseStack: () => void;
}

export interface CardCollectorControls {
  isCurrent: boolean;
  mode?: NoteCollectorMode;
  onStart: (mode: NoteCollectorMode) => void;
  onStop: () => void;
}

export interface NoteCardModeViewProps {
  note: NoteItem;
  fontFamily: string;
  fontSize: number;
  fontWeight: number;
  lineHeight: number;
  pinned: boolean;
  contentMode: CardContentMode;
  doneOrder: CardDoneOrder;
  canUndo: boolean;
  hasSticker: boolean;
  stackControls?: CardStackControls;
  collectorControls?: CardCollectorControls;
  onOpenAsStack?: () => void;
  triggers: NoteTrigger[];
  knownApps: KnownAppEntry[];
  nowMs: number;
  mutedInk: string;
  onDragPointerDown: (e: React.PointerEvent<HTMLElement>) => void;
  onEnterEdit: () => void;
  onOpenAppearance: () => void;
  onStartStickerEdit: () => void;
  onChangeContentMode: (mode: CardContentMode) => void;
  onChangeDoneOrder: (order: CardDoneOrder) => void;
  onBatchAction: (action: 'completeAll' | 'resetAll' | 'clearDone' | 'undo') => void;
  onResizePreset: (preset: CardSizePreset) => void;
  onTogglePin: () => void;
  onOpenManager: () => void;
  onDockBack: () => void;
  onArchive: () => void;
  onDelete: () => void;
  onToggleTodo: (lineIndex: number, inlineIndex?: number) => void;
}

export function NoteCardModeView({
  note,
  fontFamily,
  fontSize,
  fontWeight,
  lineHeight,
  pinned,
  contentMode,
  doneOrder,
  canUndo,
  hasSticker,
  stackControls,
  collectorControls,
  onOpenAsStack,
  triggers,
  knownApps,
  nowMs,
  mutedInk,
  onDragPointerDown,
  onEnterEdit,
  onOpenAppearance,
  onStartStickerEdit,
  onChangeContentMode,
  onChangeDoneOrder,
  onBatchAction,
  onResizePreset,
  onTogglePin,
  onOpenManager,
  onDockBack,
  onArchive,
  onDelete,
  onToggleTodo,
}: NoteCardModeViewProps) {
  const { t } = useTranslation();
  const scrollRef = useRef<HTMLDivElement>(null);
  const wheelStampRef = useRef(0);
  const [hiddenCount, setHiddenCount] = useState(0);
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const [sizeMenuOpen, setSizeMenuOpen] = useState(false);
  const [completedExpanded, setCompletedExpanded] = useState(false);

  const todoStats = useMemo(() => parseTodoStats(note.body), [note.body]);
  const cardTodos = useMemo(() => extractCardTodos(note.body), [note.body]);
  const orderedTodos = useMemo(
    () => orderCardTodos(cardTodos, doneOrder, completedExpanded),
    [cardTodos, doneOrder, completedExpanded],
  );
  const nextUp = useMemo(() => cardTodos.find((item) => !item.done) ?? null, [cardTodos]);
  const remainingCount = useMemo(() => cardTodos.filter((item) => !item.done).length, [cardTodos]);
  const allDone = todoStats.total > 0 && todoStats.done === todoStats.total;
  const { imageCount, audioCount, nonEmptyLines } = useMemo(() => {
    const { bodyWithoutAudio, audios } = splitNoteBodyAndAudio(note.body);
    const { images } = splitNoteBodyAndImages(bodyWithoutAudio);
    const lines = indexedNoteLines(note.body).filter((item) => item.line.trim().length > 0);
    return {
      imageCount: images.length,
      audioCount: audios.length,
      nonEmptyLines: lines.length,
    };
  }, [note.body]);

  const recomputeOverflow = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const remainingPx = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (remainingPx <= 6) {
      setHiddenCount(0);
      return;
    }
    const approxLinePx = Math.max(18, fontSize * lineHeight);
    const est = Math.max(1, Math.min(nonEmptyLines, Math.ceil(remainingPx / approxLinePx)));
    setHiddenCount(est);
  }, [fontSize, lineHeight, nonEmptyLines]);

  useEffect(() => {
    recomputeOverflow();
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(recomputeOverflow);
    ro.observe(el);
    return () => ro.disconnect();
  }, [recomputeOverflow, note.body]);

  useEffect(() => {
    if (!menuPos && !sizeMenuOpen) return;
    const close = () => {
      setMenuPos(null);
      setSizeMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('pointerdown', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [menuPos, sizeMenuOpen]);

  const openMenuAt = useCallback((clientX: number, clientY: number) => {
    const menuW = 192;
    const menuH = 420;
    const x = Math.max(8, Math.min(clientX, window.innerWidth - menuW - 8));
    const y = Math.max(8, Math.min(clientY, window.innerHeight - menuH - 8));
    setSizeMenuOpen(false);
    setMenuPos({ x, y });
  }, []);

  const handleHeaderWheel = useCallback(
    (e: React.WheelEvent<HTMLDivElement>) => {
      if (!stackControls || stackControls.total <= 1) return;
      const now = performance.now();
      if (now - wheelStampRef.current < 160) return;
      if (Math.abs(e.deltaY) < 4 && Math.abs(e.deltaX) < 4) return;
      e.preventDefault();
      wheelStampRef.current = now;
      const dir: 1 | -1 = e.deltaY + e.deltaX > 0 ? 1 : -1;
      stackControls.onStep(dir);
    },
    [stackControls],
  );

  const stackAnimClass =
    stackControls?.slideDir === 1
      ? ' is-stack-next'
      : stackControls?.slideDir === -1
        ? ' is-stack-prev'
        : '';

  const emptyPlaceholder =
    imageCount > 0 || audioCount > 0 ? undefined : t('notes.cardMode.emptyHint');

  return (
    <div
      key={stackControls?.slideSeq ? `stk-${stackControls.slideSeq}` : 'card-root'}
      className={`hmn-card-mode${menuPos || sizeMenuOpen ? ' is-controls-open' : ''}${stackAnimClass}`}
      onPointerDown={(e) => {
        const target = e.target as HTMLElement | null;
        if (target?.closest('button, .hmn-card-mode__menu')) return;
        onDragPointerDown(e);
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        openMenuAt(e.clientX, e.clientY);
      }}
      onDoubleClick={(e) => {
        const target = e.target as HTMLElement | null;
        if (target?.closest('button, .hmn-lp__cb, .hmn-card-mode__menu')) return;
        onEnterEdit();
      }}
    >
      {/* 顶边 36px 轻浮微胶囊 */}
      <div className="hmn-card-mode__top-zone">
        <div
          className="hmn-card-mode__capsule"
          onPointerDown={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            className="hmn-card-mode__cap-btn"
            title={t('notes.cardMode.edit')}
            aria-label={t('notes.cardMode.edit')}
            onClick={onEnterEdit}
          >
            <Pencil size={12} strokeWidth={2} />
          </button>
          <button
            type="button"
            className="hmn-card-mode__cap-btn"
            title={t('notes.appearance.title')}
            aria-label={t('notes.appearance.title')}
            onClick={onOpenAppearance}
          >
            <Palette size={12} strokeWidth={2} />
          </button>
          <button
            type="button"
            className={`hmn-card-mode__cap-btn${sizeMenuOpen ? ' is-active' : ''}`}
            title={t('notes.cardMode.size')}
            aria-label={t('notes.cardMode.size')}
            onClick={(e) => {
              e.stopPropagation();
              const rect = e.currentTarget.getBoundingClientRect();
              setMenuPos(null);
              setSizeMenuOpen((v) => !v);
              if (!sizeMenuOpen) {
                openMenuAt(rect.right - 140, rect.bottom + 4);
              }
            }}
          >
            <Maximize2 size={11.5} strokeWidth={2} />
          </button>
          <button
            type="button"
            className={`hmn-card-mode__cap-btn${pinned ? ' is-active' : ''}`}
            title={pinned ? t('notes.unpin') : t('notes.pin')}
            aria-label={pinned ? t('notes.unpin') : t('notes.pin')}
            onClick={onTogglePin}
          >
            <Pin size={12} strokeWidth={2} />
          </button>
          <button
            type="button"
            className="hmn-card-mode__cap-btn"
            title={t('notes.cardMode.more')}
            aria-label={t('notes.cardMode.more')}
            onClick={(e) => {
              e.stopPropagation();
              const rect = e.currentTarget.getBoundingClientRect();
              openMenuAt(rect.right - 150, rect.bottom + 4);
            }}
          >
            <MoreHorizontal size={12.5} strokeWidth={2} />
          </button>
        </div>
      </div>

      {/* 标题与待办进度 / 卡组滚轮切卡区 */}
      {(note.title.trim().length > 0 || todoStats.total > 0 || stackControls) && (
        <div className="hmn-card-mode__head" onWheel={handleHeaderWheel}>
          <h2 className="hmn-card-mode__title">
            {note.title.trim() || t('notes.untitled')}
          </h2>
          {stackControls && stackControls.total > 0 && (
            <div
              className="hmn-stack-nav"
              onPointerDown={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                className="hmn-stack-nav__btn"
                disabled={stackControls.total <= 1}
                aria-label={t('notes.prevNote')}
                onClick={() => stackControls.onStep(-1)}
              >
                <ChevronLeft size={12} strokeWidth={2.2} />
              </button>
              <span>
                {stackControls.index + 1}/{stackControls.total}
              </span>
              <button
                type="button"
                className="hmn-stack-nav__btn"
                disabled={stackControls.total <= 1}
                aria-label={t('notes.nextNote')}
                onClick={() => stackControls.onStep(1)}
              >
                <ChevronRight size={12} strokeWidth={2.2} />
              </button>
            </div>
          )}
          {todoStats.total > 0 && (
            <span className="hmn-card-mode__badge">
              {todoStats.done}/{todoStats.total}
            </span>
          )}
        </div>
      )}

      {/* 全文可滚动阅读与直勾区域 */}
      <div className="hmn-card-mode__scroll-wrap">
        <div
          ref={scrollRef}
          className="hmn-card-mode__body"
          style={
            {
              fontFamily,
              fontSize,
              fontWeight,
              '--hmn-card-lh': String(lineHeight),
            } as React.CSSProperties
          }
          onScroll={recomputeOverflow}
          onPointerDown={(e) => {
            const target = e.target as HTMLElement | null;
            if (target?.closest('button, .hmn-lp__cb')) {
              e.stopPropagation();
            }
          }}
        >
          {contentMode === 'next' && todoStats.total > 0 ? (
            <div className="hmn-card-mode__next-card">
              {nextUp ? (
                <div className="hmn-card-mode__todo-row">
                  <button
                    type="button"
                    className="hmn-lp__cb is-clickable"
                    aria-label={nextUp.text || 'todo'}
                    onClick={() => onToggleTodo(nextUp.origLineIndex, nextUp.inlineIndex)}
                  />
                  <span className="hmn-card-mode__todo-txt">{nextUp.text}</span>
                </div>
              ) : (
                <div className="hmn-card-mode__next-meta">{t('notes.cardMode.allDoneTitle')}</div>
              )}
              {remainingCount > 1 && (
                <div className="hmn-card-mode__next-meta">
                  {t('notes.cardMode.remainingTodos', { count: remainingCount - 1 })}
                </div>
              )}
            </div>
          ) : (contentMode === 'todos' || doneOrder !== 'keep') && todoStats.total > 0 ? (
            <div className="hmn-card-mode__todo-list">
              {orderedTodos.visible.map((item) => (
                <div
                  key={`${item.origLineIndex}:${item.inlineIndex ?? 'row'}`}
                  className={`hmn-card-mode__todo-row${item.done ? ' is-done' : ''}`}
                >
                  <button
                    type="button"
                    className={`hmn-lp__cb is-clickable${item.done ? ' is-checked' : ''}`}
                    aria-label={item.text || 'todo'}
                    onClick={() => onToggleTodo(item.origLineIndex, item.inlineIndex)}
                  >
                    {item.done && <Check size={10} strokeWidth={3} />}
                  </button>
                  <span className="hmn-card-mode__todo-txt">{item.text}</span>
                </div>
              ))}
              {orderedTodos.collapsedDoneCount > 0 && (
                <button
                  type="button"
                  className="hmn-card-mode__collapsed-btn"
                  onClick={() => setCompletedExpanded(true)}
                >
                  {t('notes.cardMode.showDone', { count: orderedTodos.collapsedDoneCount })}
                </button>
              )}
              {doneOrder === 'collapse' && completedExpanded && todoStats.done > 0 && (
                <button
                  type="button"
                  className="hmn-card-mode__collapsed-btn"
                  onClick={() => setCompletedExpanded(false)}
                >
                  {t('notes.cardMode.hideDone')}
                </button>
              )}
            </div>
          ) : (
            <NoteLivingPreview
              noteId={note.id}
              body={note.body}
              maxLines={Number.MAX_SAFE_INTEGER}
              triggers={triggers}
              knownApps={knownApps}
              nowMs={triggers.length > 0 ? nowMs : 0}
              emptyPlaceholder={emptyPlaceholder}
              emptyColor={mutedInk}
              onToggleTodo={onToggleTodo}
            />
          )}

          {(imageCount > 0 || audioCount > 0 || note.appearance?.sourceFrame) && (
            <div className="hmn-card-mode__media-row">
              {note.appearance?.sourceFrame && (
                <button
                  type="button"
                  className="hmn-source-frame-pill"
                  title={t('notes.sourceFrame.jumpHint')}
                  onClick={(e) => {
                    e.stopPropagation();
                    const sf = note.appearance?.sourceFrame;
                    if (sf) void notes.openSourceFrame(sf.frameId, sf.tsMs).catch(() => undefined);
                  }}
                >
                  {note.appearance.sourceFrame.relPath ? (
                    <img
                      src={assetUrl(note.appearance.sourceFrame.relPath)}
                      alt=""
                      className="hmn-source-frame-pill__thumb"
                    />
                  ) : (
                    <Clock size={11} strokeWidth={2} />
                  )}
                  <span>
                    {note.appearance.sourceFrame.appName} ·{' '}
                    {new Date(note.appearance.sourceFrame.tsMs).toLocaleTimeString([], {
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </span>
                </button>
              )}
              {imageCount > 0 && (
                <span className="hmn-card-mode__media-chip">
                  <ImageIcon size={11} strokeWidth={2} />
                  {t('notes.cardMode.imageCount', { count: imageCount })}
                </span>
              )}
              {audioCount > 0 && (
                <span className="hmn-card-mode__media-chip">
                  <Mic size={11} strokeWidth={2} />
                  {t('notes.cardMode.audioCount', { count: audioCount })}
                </span>
              )}
            </div>
          )}
        </div>

        {hiddenCount > 0 && (
          <div className="hmn-card-mode__overflow-fade" aria-hidden="true">
            <span className="hmn-card-mode__more-pill">
              {t('notes.cardMode.moreItems', { count: hiddenCount })}
            </span>
          </div>
        )}
      </div>

      {/* 全部勾选完成时的轻量完成条（撤销 / 归档 / 重置勾选） */}
      {allDone && (
        <div
          className="hmn-card-mode__done-bar"
          onPointerDown={(e) => e.stopPropagation()}
        >
          <span>{t('notes.cardMode.allDoneTitle')}</span>
          <div className="hmn-card-mode__done-actions">
            {canUndo && (
              <button
                type="button"
                className="hmn-card-mode__done-btn"
                onClick={() => onBatchAction('undo')}
              >
                {t('notes.cardMode.undo')}
              </button>
            )}
            <button
              type="button"
              className="hmn-card-mode__done-btn"
              onClick={() => onBatchAction('resetAll')}
            >
              {t('notes.cardMode.resetAll')}
            </button>
            <button
              type="button"
              className="hmn-card-mode__done-btn"
              onClick={onArchive}
            >
              {t('notes.archive')}
            </button>
          </div>
        </div>
      )}

      {/* 右键 / 更多悬浮菜单 */}
      {menuPos && (
        <NoteCardContextMenu
          pos={menuPos}
          pinned={pinned}
          hasSticker={hasSticker}
          todoTotal={todoStats.total}
          todoDone={todoStats.done}
          canUndo={canUndo}
          contentMode={contentMode}
          doneOrder={doneOrder}
          stackControls={stackControls}
          collectorControls={collectorControls}
          onOpenAsStack={onOpenAsStack}
          onClose={() => setMenuPos(null)}
          onEnterEdit={onEnterEdit}
          onOpenAppearance={onOpenAppearance}
          onStartStickerEdit={onStartStickerEdit}
          onChangeContentMode={onChangeContentMode}
          onChangeDoneOrder={onChangeDoneOrder}
          onBatchAction={onBatchAction}
          onResizePreset={onResizePreset}
          onTogglePin={onTogglePin}
          onOpenManager={onOpenManager}
          onDockBack={onDockBack}
          onArchive={onArchive}
          onDelete={onDelete}
        />
      )}
    </div>
  );
}
