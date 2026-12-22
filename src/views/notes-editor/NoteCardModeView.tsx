import {
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  Copy,
  Image as ImageIcon,
  ListChecks,
  Maximize2,
  Mic,
  MoreHorizontal,
  Palette,
  Pencil,
  Pin,
  X,
} from 'lucide-react';
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useWindowEvent } from '@/lib/events';
import { notes } from '@/lib/ipc';
import { assetUrl, loadDataDir, windowLabel } from '@/lib/platform';
import type { KnownAppEntry, NoteCollectorMode, NoteItem, NoteTrigger } from '@/lib/types';
import { appMenuClosed, popupAppMenu, runAppMenuPick } from '@/ui/nativeMenu';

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
import { buildCardMoreMenuItems, buildCardSizeMenuItems } from './NoteCardContextMenu';

// 仅在卡片处于「待办清单模式」时才按需加载 framer-motion（~124KB），普通文字贴纸零加载开销
const LazyTodoChecklistCard = lazy(() =>
  import('./TodoChecklistCard').then((m) => ({ default: m.TodoChecklistCard })),
);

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
  isDarkCard?: boolean;
  todoStats?: { total: number; done: number };
  imageCount?: number;
  audioCount?: number;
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
  enteringCard?: boolean;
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

export const NoteCardModeView = memo(function NoteCardModeView({
  note,
  fontFamily,
  fontSize,
  fontWeight,
  lineHeight,
  pinned,
  isDarkCard = false,
  todoStats: externalTodoStats,
  imageCount: externalImageCount,
  audioCount: externalAudioCount,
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
  enteringCard = false,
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
  const [menuOpenKind, setMenuOpenKind] = useState<'more' | 'size' | null>(null);
  const [completedExpanded, setCompletedExpanded] = useState(false);
  const [dataDirReady, setDataDirReady] = useState(() => Boolean(assetUrl('notes/probe')));
  const [previewPhotoIdx, setPreviewPhotoIdx] = useState<number | null>(null);
  const [copiedRelPath, setCopiedRelPath] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const todoStats = useMemo(
    () => externalTodoStats ?? parseTodoStats(note.body),
    [externalTodoStats, note.body],
  );
  const isChecklistActive = contentMode === 'checklist' && todoStats.total > 0;
  const needsCardTodos = isChecklistActive || contentMode === 'todos' || contentMode === 'next' || doneOrder !== 'keep';
  const cardTodos = useMemo(
    () => (needsCardTodos ? extractCardTodos(note.body) : []),
    [needsCardTodos, note.body],
  );
  const orderedTodos = useMemo(
    () =>
      !isChecklistActive && needsCardTodos
        ? orderCardTodos(cardTodos, doneOrder, completedExpanded)
        : { visible: cardTodos, collapsedDoneCount: 0 },
    [cardTodos, completedExpanded, doneOrder, isChecklistActive, needsCardTodos],
  );
  const nextUp = useMemo(
    () => (contentMode === 'next' ? cardTodos.find((item) => !item.done) ?? null : null),
    [cardTodos, contentMode],
  );
  const remainingCount = useMemo(
    () => (contentMode === 'next' ? cardTodos.filter((item) => !item.done).length : 0),
    [cardTodos, contentMode],
  );
  const allDone = todoStats.total > 0 && todoStats.done === todoStats.total;
  const { cardImages, imagePlacement, imageCount, audioCount, nonEmptyLines, hasTextLines } = useMemo(() => {
    const { bodyWithoutAudio, audios } = splitNoteBodyAndAudio(note.body);
    const { images, placement } = splitNoteBodyAndImages(bodyWithoutAudio);
    if (isChecklistActive) {
      return {
        cardImages: images,
        imagePlacement: placement,
        imageCount: externalImageCount ?? images.length,
        audioCount: externalAudioCount ?? audios.length,
        nonEmptyLines: 0,
        hasTextLines: true,
      };
    }
    const lines = indexedNoteLines(note.body).filter((item) => item.line.trim().length > 0);
    return {
      cardImages: images,
      imagePlacement: placement,
      imageCount: externalImageCount ?? images.length,
      audioCount: externalAudioCount ?? audios.length,
      nonEmptyLines: lines.length,
      hasTextLines: lines.length > 0,
    };
  }, [externalAudioCount, externalImageCount, isChecklistActive, note.body]);

  useEffect(() => {
    if (dataDirReady || cardImages.length === 0) return;
    let alive = true;
    void loadDataDir()
      .then(() => {
        if (alive) setDataDirReady(true);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [cardImages.length, dataDirReady]);

  useEffect(() => {
    if (previewPhotoIdx !== null && previewPhotoIdx >= cardImages.length) {
      setPreviewPhotoIdx(null);
    }
  }, [cardImages.length, previewPhotoIdx]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (previewPhotoIdx === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setPreviewPhotoIdx(null);
      } else if (e.key === 'ArrowRight' && cardImages.length > 1) {
        e.preventDefault();
        setPreviewPhotoIdx((idx) => (idx === null ? null : (idx + 1) % cardImages.length));
      } else if (e.key === 'ArrowLeft' && cardImages.length > 1) {
        e.preventDefault();
        setPreviewPhotoIdx((idx) =>
          idx === null ? null : (idx - 1 + cardImages.length) % cardImages.length,
        );
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [cardImages.length, previewPhotoIdx]);

  const handleCopyCardImage = useCallback((relPath: string, e: React.MouseEvent) => {
    e.stopPropagation();
    void notes
      .copyImage(relPath)
      .then(() => {
        setCopiedRelPath(relPath);
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null;
          setCopiedRelPath(null);
        }, 1200);
      })
      .catch(() => undefined);
  }, []);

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
    if (isChecklistActive) return;
    recomputeOverflow();
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(recomputeOverflow);
    ro.observe(el);
    return () => ro.disconnect();
  }, [isChecklistActive, recomputeOverflow, note.body]);

  useWindowEvent('popmenu-select', (id) => {
    setMenuOpenKind(null);
    runAppMenuPick(id);
  });

  useWindowEvent('popmenu-closed', () => {
    setMenuOpenKind(null);
    appMenuClosed();
  });

  const openMoreMenu = useCallback(() => {
    const items = buildCardMoreMenuItems({
      t,
      pinned,
      hasSticker,
      todoTotal: todoStats.total,
      todoDone: todoStats.done,
      canUndo,
      contentMode,
      doneOrder,
      stackControls,
      collectorControls,
      onOpenAsStack,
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
    });
    setMenuOpenKind('more');
    void popupAppMenu(windowLabel(), items).catch(() => setMenuOpenKind(null));
  }, [
    canUndo,
    collectorControls,
    contentMode,
    doneOrder,
    hasSticker,
    onArchive,
    onBatchAction,
    onChangeContentMode,
    onChangeDoneOrder,
    onDelete,
    onDockBack,
    onEnterEdit,
    onOpenAppearance,
    onOpenAsStack,
    onOpenManager,
    onResizePreset,
    onStartStickerEdit,
    onTogglePin,
    pinned,
    stackControls,
    t,
    todoStats.done,
    todoStats.total,
  ]);

  const openSizeMenu = useCallback(() => {
    const items = buildCardSizeMenuItems(t, onResizePreset);
    setMenuOpenKind('size');
    void popupAppMenu(windowLabel(), items).catch(() => setMenuOpenKind(null));
  }, [onResizePreset, t]);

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

  const handleChecklistResetAll = useCallback(() => onBatchAction('resetAll'), [onBatchAction]);
  const handleChecklistSwitchToPaper = useCallback(
    () => onChangeContentMode('full'),
    [onChangeContentMode],
  );
  const handleChecklistToggleSizeMenu = useCallback(
    (_rect: DOMRect) => {
      openSizeMenu();
    },
    [openSizeMenu],
  );
  const handleChecklistOpenMoreMenu = useCallback(
    (_rect: DOMRect) => {
      openMoreMenu();
    },
    [openMoreMenu],
  );
  const handleChecklistContextMenu = useCallback(
    (_x: number, _y: number) => {
      openMoreMenu();
    },
    [openMoreMenu],
  );

  if (isChecklistActive) {
    return (
      <Suspense fallback={null}>
        <LazyTodoChecklistCard
          key={stackControls?.slideSeq ? `stk-${stackControls.slideSeq}` : 'cl-card-root'}
          noteId={note.id}
          title={note.title}
          todos={cardTodos}
          doneCount={todoStats.done}
          totalCount={todoStats.total}
          doneOrder={doneOrder}
          pinned={pinned}
          isDarkCard={isDarkCard}
          inStack={Boolean(stackControls)}
          controlsOpen={menuOpenKind !== null}
          fontFamily={fontFamily}
          fontSize={fontSize}
          stackControls={stackControls}
          onHeaderWheel={handleHeaderWheel}
          onDragPointerDown={onDragPointerDown}
          onToggleTodo={onToggleTodo}
          onResetAll={handleChecklistResetAll}
          onEnterEdit={onEnterEdit}
          onSwitchToPaper={handleChecklistSwitchToPaper}
          onOpenAppearance={onOpenAppearance}
          onToggleSizeMenu={handleChecklistToggleSizeMenu}
          onTogglePin={onTogglePin}
          onOpenMoreMenu={handleChecklistOpenMoreMenu}
          onOpenContextMenu={handleChecklistContextMenu}
          onDockBack={onDockBack}
          onArchive={onArchive}
        />
      </Suspense>
    );
  }

  const showInlinePhotos =
    cardImages.length > 0 && !(contentMode === 'next' && todoStats.total > 0) && !((contentMode === 'todos' || doneOrder !== 'keep') && todoStats.total > 0);
  const visibleCardPhotos = showInlinePhotos ? cardImages.slice(0, 4) : [];
  const extraPhotoCount = showInlinePhotos ? Math.max(0, cardImages.length - 4) : 0;

  const photosBlock =
    showInlinePhotos && visibleCardPhotos.length > 0 ? (
      <div
        className={`hmn-card-mode__photos${
          visibleCardPhotos.length === 1 ? ' is-single' : ' is-grid'
        }${!hasTextLines ? ' is-photo-only' : ''}${
          imagePlacement === 'top' ? ' is-top' : ''
        }`}
        onPointerDown={(e) => e.stopPropagation()}
      >
        {visibleCardPhotos.map((img, idx) => {
          const src = assetUrl(img.relPath);
          const isLastOverflow = idx === visibleCardPhotos.length - 1 && extraPhotoCount > 0;
          const isCopied = copiedRelPath === img.relPath;
          return (
            <div
              key={`${img.relPath}-${idx}`}
              className="hmn-card-mode__photo-tile"
              role="button"
              tabIndex={0}
              aria-label={img.alt || t('notes.cardMode.imageCount', { count: idx + 1 })}
              onClick={(e) => {
                e.stopPropagation();
                setPreviewPhotoIdx(idx);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  setPreviewPhotoIdx(idx);
                }
              }}
              onDoubleClick={(e) => {
                e.stopPropagation();
                onEnterEdit();
              }}
            >
              {src ? (
                <img
                  src={src}
                  alt={img.alt || ''}
                  className="hmn-card-mode__photo-img"
                  loading="lazy"
                  decoding="async"
                  draggable={false}
                  onLoad={recomputeOverflow}
                />
              ) : (
                <span className="hmn-card-mode__photo-fallback">
                  <ImageIcon size={16} strokeWidth={1.8} />
                </span>
              )}
              {isLastOverflow && (
                <span className="hmn-card-mode__photo-more">+{extraPhotoCount}</span>
              )}
              <button
                type="button"
                className={`hmn-card-mode__photo-copy${isCopied ? ' is-copied' : ''}`}
                data-tip={isCopied ? t('notes.appearance.copied') : t('common.copy')}
                data-tip-side="top"
                aria-label={t('common.copy')}
                onClick={(e) => handleCopyCardImage(img.relPath, e)}
              >
                {isCopied ? <Check size={11} strokeWidth={2.6} /> : <Copy size={11} strokeWidth={2} />}
              </button>
            </div>
          );
        })}
      </div>
    ) : null;

  const activePreviewImg =
    previewPhotoIdx !== null ? cardImages[previewPhotoIdx] ?? null : null;

  return (
    <div
      key={stackControls?.slideSeq ? `stk-${stackControls.slideSeq}` : 'card-root'}
      className={`hmn-card-mode${menuOpenKind !== null ? ' is-controls-open' : ''}${
        enteringCard ? ' is-entering-card' : ''
      }${stackAnimClass}`}
      onPointerDown={(e) => {
        const target = e.target as HTMLElement | null;
        if (target?.closest('button, .hmn-card-mode__photo-tile, .hmn-card-mode__lightbox')) return;
        onDragPointerDown(e);
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        openMoreMenu();
      }}
      onDoubleClick={(e) => {
        const target = e.target as HTMLElement | null;
        if (target?.closest('button, .hmn-lp__cb, .hmn-card-mode__lightbox')) return;
        onEnterEdit();
      }}
    >
      {/* 顶边 36px 轻浮微胶囊（含一键关闭/收回，操作无需钻进二级菜单） */}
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
            <Pencil size={11.5} strokeWidth={2} />
          </button>
          {todoStats.total > 0 && (
            <button
              type="button"
              className="hmn-card-mode__cap-btn"
              title={t('notes.cardMode.switchToChecklist')}
              aria-label={t('notes.cardMode.switchToChecklist')}
              onClick={() => onChangeContentMode('checklist')}
            >
              <ListChecks size={11.5} strokeWidth={2} />
            </button>
          )}
          <button
            type="button"
            className="hmn-card-mode__cap-btn"
            title={t('notes.appearance.title')}
            aria-label={t('notes.appearance.title')}
            onClick={onOpenAppearance}
          >
            <Palette size={11.5} strokeWidth={2} />
          </button>
          <button
            type="button"
            className={`hmn-card-mode__cap-btn${menuOpenKind === 'size' ? ' is-active' : ''}`}
            title={t('notes.cardMode.size')}
            aria-label={t('notes.cardMode.size')}
            onClick={(e) => {
              e.stopPropagation();
              openSizeMenu();
            }}
          >
            <Maximize2 size={11} strokeWidth={2} />
          </button>
          <button
            type="button"
            className={`hmn-card-mode__cap-btn${pinned ? ' is-active' : ''}`}
            title={pinned ? t('notes.unpin') : t('notes.pin')}
            aria-label={pinned ? t('notes.unpin') : t('notes.pin')}
            onClick={onTogglePin}
          >
            <Pin size={11.5} strokeWidth={2} />
          </button>
          <button
            type="button"
            className={`hmn-card-mode__cap-btn${menuOpenKind === 'more' ? ' is-active' : ''}`}
            title={t('notes.cardMode.more')}
            aria-label={t('notes.cardMode.more')}
            onClick={(e) => {
              e.stopPropagation();
              openMoreMenu();
            }}
          >
            <MoreHorizontal size={12} strokeWidth={2} />
          </button>
          <span className="hmn-card-mode__cap-sep" aria-hidden="true" />
          <button
            type="button"
            className="hmn-card-mode__cap-btn hmn-card-mode__cap-btn--close"
            title={t('notes.cardMode.dockBack')}
            aria-label={t('notes.cardMode.dockBack')}
            onClick={(e) => {
              e.stopPropagation();
              onDockBack();
            }}
          >
            <X size={11.5} strokeWidth={2.2} />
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
            <>
              {imagePlacement === 'top' && photosBlock}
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
              {imagePlacement !== 'top' && photosBlock}
            </>
          )}

          {((!showInlinePhotos && imageCount > 0) || audioCount > 0 || note.appearance?.sourceFrame) && (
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
              {!showInlinePhotos && imageCount > 0 && (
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

      {/* 纸卡内快速大图预览弹层（点击缩略图即看原图、支持左右切图与一键复制） */}
      {activePreviewImg && (
        <div
          className="hmn-card-mode__lightbox"
          role="dialog"
          aria-modal="true"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => setPreviewPhotoIdx(null)}
        >
          <img
            src={assetUrl(activePreviewImg.relPath)}
            alt={activePreviewImg.alt || ''}
            className="hmn-card-mode__lightbox-img"
            draggable={false}
            onClick={(e) => e.stopPropagation()}
          />
          <div className="hmn-card-mode__lightbox-bar" onClick={(e) => e.stopPropagation()}>
            {cardImages.length > 1 && (
              <>
                <button
                  type="button"
                  className="hmn-card-mode__lightbox-btn"
                  aria-label={t('notes.prevNote')}
                  onClick={() =>
                    setPreviewPhotoIdx((idx) =>
                      idx === null ? null : (idx - 1 + cardImages.length) % cardImages.length,
                    )
                  }
                >
                  <ChevronLeft size={13} strokeWidth={2.2} />
                </button>
                <span className="hmn-card-mode__lightbox-idx">
                  {(previewPhotoIdx ?? 0) + 1}/{cardImages.length}
                </span>
                <button
                  type="button"
                  className="hmn-card-mode__lightbox-btn"
                  aria-label={t('notes.nextNote')}
                  onClick={() =>
                    setPreviewPhotoIdx((idx) =>
                      idx === null ? null : (idx + 1) % cardImages.length,
                    )
                  }
                >
                  <ChevronRight size={13} strokeWidth={2.2} />
                </button>
              </>
            )}
            <button
              type="button"
              className="hmn-card-mode__lightbox-btn"
              title={t('common.copy')}
              aria-label={t('common.copy')}
              onClick={(e) => handleCopyCardImage(activePreviewImg.relPath, e)}
            >
              {copiedRelPath === activePreviewImg.relPath ? (
                <Check size={12.5} strokeWidth={2.4} />
              ) : (
                <Copy size={12.5} strokeWidth={2} />
              )}
            </button>
            <button
              type="button"
              className="hmn-card-mode__lightbox-btn"
              title={t('notes.cardMode.edit')}
              aria-label={t('notes.cardMode.edit')}
              onClick={() => {
                setPreviewPhotoIdx(null);
                onEnterEdit();
              }}
            >
              <Pencil size={12} strokeWidth={2} />
            </button>
            <button
              type="button"
              className="hmn-card-mode__lightbox-btn"
              title={t('notes.close')}
              aria-label={t('notes.close')}
              onClick={() => setPreviewPhotoIdx(null)}
            >
              <X size={13} strokeWidth={2.2} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
});
