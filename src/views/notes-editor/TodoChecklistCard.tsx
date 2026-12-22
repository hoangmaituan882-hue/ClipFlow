import { getCurrentWindow } from '@tauri-apps/api/window';
import { AnimatePresence, LayoutGroup, motion, useReducedMotion } from 'framer-motion';
import {
  Archive,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  GripVertical,
  Maximize2,
  MoreHorizontal,
  Palette,
  Pencil,
  Pin,
  StickyNote,
  Undo2,
  X,
} from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { CardDoneOrder, CardTodoEntry } from '../notes/noteTodoBatch';
import type { CardStackControls } from './NoteCardModeView';
import {
  computeChecklistDisplay,
  computeUnpackStepMs,
  extractRowEmoji,
  todoEntryKey,
} from './todoChecklistModel';
import './todo-checklist-card.css';

export interface TodoChecklistCardProps {
  noteId: string;
  title: string;
  todos: CardTodoEntry[];
  doneCount: number;
  totalCount: number;
  doneOrder: CardDoneOrder;
  pinned: boolean;
  isDarkCard: boolean;
  inStack: boolean;
  controlsOpen: boolean;
  fontFamily: string;
  fontSize: number;
  stackControls?: CardStackControls;
  onHeaderWheel?: (e: React.WheelEvent<HTMLDivElement>) => void;
  onDragPointerDown: (e: React.PointerEvent<HTMLElement>) => void;
  onToggleTodo: (lineIndex: number, inlineIndex?: number) => void;
  onResetAll: () => void;
  onEnterEdit: () => void;
  onSwitchToPaper: () => void;
  onOpenAppearance: () => void;
  onToggleSizeMenu: (anchorRect: DOMRect) => void;
  onTogglePin: () => void;
  onOpenMoreMenu: (anchorRect: DOMRect) => void;
  onOpenContextMenu: (clientX: number, clientY: number) => void;
  onDockBack: () => void;
  onArchive: () => void;
}

type PillStage = 'expanded' | 'header-beat' | 'pill';

interface UnpackCascadeState {
  phase: 'header-beat' | 'cascading';
  revealCount: number;
  total: number;
}

interface ParsedRowMeta {
  label: string;
  emoji: string | null;
}

const CONFIRM_BEAT_MS = 370;
const HEADER_BEAT_MS = 280;
const UNPACK_HEADER_MS = 190;
const PILL_HOVER_GRACE_MS = 520;
const RING_RADIUS = 8.6;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

const SPRING_CARD = {
  type: 'spring' as const,
  stiffness: 430,
  damping: 35,
  mass: 0.82,
};

const SPRING_ORB = {
  type: 'spring' as const,
  stiffness: 460,
  damping: 34,
  mass: 0.78,
};

const EASE_OUT_EXPO = [0.22, 1, 0.36, 1] as const;

const ROW_INITIAL_MOTION = { opacity: 0, y: -6, scale: 0.985 } as const;
const ROW_ANIMATE_MOTION = { opacity: 1, y: 0, scale: 1 } as const;
const ROW_EXIT_MOTION = {
  opacity: 0,
  y: -6,
  scale: 0.985,
  transition: {
    opacity: { duration: 0.16, ease: 'easeOut' as const },
    y: { duration: 0.2, ease: EASE_OUT_EXPO },
    scale: { duration: 0.2, ease: EASE_OUT_EXPO },
  },
};
const ROW_TRANSITION_MOTION = {
  opacity: { duration: 0.18, ease: 'easeOut' as const },
  y: { duration: 0.22, ease: EASE_OUT_EXPO },
  scale: { duration: 0.22, ease: EASE_OUT_EXPO },
  layout: { duration: 0.24, ease: EASE_OUT_EXPO },
};
const INSTANT_TRANSITION = { duration: 0.01 } as const;
const ROW_REDUCED_INITIAL = { opacity: 1 } as const;
const ROW_REDUCED_EXIT = { opacity: 0, transition: INSTANT_TRANSITION } as const;

interface TodoChecklistRowProps {
  item: CardTodoEntry;
  label: string;
  emoji: string | null;
  hasDivider: boolean;
  isChecked: boolean;
  isCascadingArriving: boolean;
  prefersReducedMotion: boolean;
  fallbackTitle: string;
  onToggle: (item: CardTodoEntry) => void;
}

const TodoChecklistRow = memo(function TodoChecklistRow({
  item,
  label,
  emoji,
  hasDivider,
  isChecked,
  isCascadingArriving,
  prefersReducedMotion,
  fallbackTitle,
  onToggle,
}: TodoChecklistRowProps) {
  return (
    <motion.div
      role="listitem"
      layout={prefersReducedMotion ? false : 'position'}
      initial={prefersReducedMotion ? ROW_REDUCED_INITIAL : ROW_INITIAL_MOTION}
      animate={ROW_ANIMATE_MOTION}
      exit={prefersReducedMotion ? ROW_REDUCED_EXIT : ROW_EXIT_MOTION}
      transition={prefersReducedMotion ? INSTANT_TRANSITION : ROW_TRANSITION_MOTION}
      className={`hmn-cl-row-shell${hasDivider ? ' has-divider' : ''}`}
    >
      <button
        type="button"
        role="checkbox"
        aria-checked={item.done}
        className={`hmn-cl-row${isChecked ? ' is-checked' : ''}${
          isCascadingArriving ? ' is-unpack-releasing' : ''
        }`}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={() => onToggle(item)}
      >
        <motion.span
          className={`hmn-cl-check${isChecked ? ' is-checked' : ''}`}
          aria-hidden="true"
          animate={
            isChecked && !isCascadingArriving && !prefersReducedMotion
              ? { scale: [0.85, 1.12, 1] }
              : { scale: 1 }
          }
          transition={{ duration: 0.22, ease: EASE_OUT_EXPO }}
        >
          <svg viewBox="0 0 20 20" fill="none" className="hmn-cl-check-svg">
            <motion.path
              d="M5.5 10.3 L8.6 13.3 L14.6 7.0"
              stroke="currentColor"
              strokeWidth="2.4"
              strokeLinecap="round"
              strokeLinejoin="round"
              initial={false}
              animate={{
                pathLength: isChecked ? 1 : 0,
                opacity: isChecked ? 1 : 0,
              }}
              transition={
                prefersReducedMotion
                  ? INSTANT_TRANSITION
                  : { duration: 0.18, ease: EASE_OUT_EXPO }
              }
            />
          </svg>
        </motion.span>

        <span className="hmn-cl-label-wrap">
          <span className={`hmn-cl-label${isChecked ? ' is-checked' : ''}`}>
            {label || fallbackTitle}
          </span>
        </span>

        {emoji && (
          <span className="hmn-cl-emoji" aria-hidden="true">
            {emoji}
          </span>
        )}
      </button>
    </motion.div>
  );
});

export const TodoChecklistCard = memo(function TodoChecklistCard({
  noteId,
  title,
  todos,
  doneCount,
  totalCount,
  doneOrder,
  pinned,
  isDarkCard,
  inStack,
  controlsOpen,
  fontFamily,
  fontSize,
  stackControls,
  onHeaderWheel,
  onDragPointerDown,
  onToggleTodo,
  onResetAll,
  onEnterEdit,
  onSwitchToPaper,
  onOpenAppearance,
  onToggleSizeMenu,
  onTogglePin,
  onOpenMoreMenu,
  onOpenContextMenu,
  onDockBack,
  onArchive,
}: TodoChecklistCardProps) {
  const { t } = useTranslation();
  const prefersReducedMotion = useReducedMotion() ?? false;

  const allDone = totalCount > 0 && doneCount === totalCount;

  const [confirmingKeys, setConfirmingKeys] = useState<Set<string>>(() => new Set());
  const [peekDone, setPeekDone] = useState(false);
  const [pillStage, setPillStage] = useState<PillStage>(() =>
    allDone && doneOrder === 'collapse' ? 'pill' : 'expanded',
  );
  const [unpackState, setUnpackState] = useState<UnpackCascadeState | null>(null);
  const [pillHovered, setPillHovered] = useState(false);
  const [pillHoverArmed, setPillHoverArmed] = useState(true);

  const confirmTimersRef = useRef<Map<string, number>>(new Map());
  const headerBeatTimerRef = useRef<number | null>(null);
  const pillGraceTimerRef = useRef<number | null>(null);
  const unpackTimersRef = useRef<number[]>([]);
  const prevNoteIdRef = useRef(noteId);

  // 用 ref 保持行点击回调引用完全稳定，配合 React.memo 避免勾选单行时全列表重渲染
  const unpackActiveRef = useRef(false);
  const doneOrderRef = useRef(doneOrder);
  const peekDoneRef = useRef(peekDone);
  const reducedMotionRef = useRef(prefersReducedMotion);
  unpackActiveRef.current = unpackState !== null;
  doneOrderRef.current = doneOrder;
  peekDoneRef.current = peekDone;
  reducedMotionRef.current = prefersReducedMotion;

  const clearUnpackTimers = useCallback(() => {
    for (const id of unpackTimersRef.current) {
      window.clearTimeout(id);
    }
    unpackTimersRef.current = [];
  }, []);

  const clearAllTimers = useCallback(() => {
    for (const timer of confirmTimersRef.current.values()) {
      window.clearTimeout(timer);
    }
    confirmTimersRef.current.clear();
    if (headerBeatTimerRef.current !== null) {
      window.clearTimeout(headerBeatTimerRef.current);
      headerBeatTimerRef.current = null;
    }
    if (pillGraceTimerRef.current !== null) {
      window.clearTimeout(pillGraceTimerRef.current);
      pillGraceTimerRef.current = null;
    }
    clearUnpackTimers();
  }, [clearUnpackTimers]);

  useEffect(() => clearAllTimers, [clearAllTimers]);

  // 切换便签时清空在途定时器并直接落位到目标态（避免串卡与重放动画）
  useEffect(() => {
    if (prevNoteIdRef.current === noteId) return;
    prevNoteIdRef.current = noteId;
    clearAllTimers();
    setConfirmingKeys(new Set());
    setPeekDone(false);
    setUnpackState(null);
    setPillHovered(false);
    setPillHoverArmed(true);
    setPillStage(allDone && doneOrder === 'collapse' ? 'pill' : 'expanded');
  }, [noteId, allDone, doneOrder, clearAllTimers]);

  // 全部完成后的两段式收拢编排：末行退场 -> 胶囊标题短停（header-beat） -> 绿环左滑化实心对勾（pill）
  const canMorphToPill =
    unpackState === null &&
    allDone &&
    doneOrder === 'collapse' &&
    !peekDone &&
    confirmingKeys.size === 0;

  useEffect(() => {
    if (unpackState !== null) return;

    if (headerBeatTimerRef.current !== null) {
      window.clearTimeout(headerBeatTimerRef.current);
      headerBeatTimerRef.current = null;
    }

    if (!canMorphToPill) {
      if (pillStage !== 'expanded') {
        setPillStage('expanded');
      }
      setPillHovered(false);
      return;
    }

    if (pillStage === 'pill') return;

    if (prefersReducedMotion) {
      setPillStage('pill');
      setPillHoverArmed(true);
      return;
    }

    setPillStage('header-beat');
    headerBeatTimerRef.current = window.setTimeout(() => {
      headerBeatTimerRef.current = null;
      setPillStage('pill');
      setPillHoverArmed(false);
      if (pillGraceTimerRef.current !== null) {
        window.clearTimeout(pillGraceTimerRef.current);
      }
      pillGraceTimerRef.current = window.setTimeout(() => {
        pillGraceTimerRef.current = null;
        setPillHoverArmed(true);
      }, PILL_HOVER_GRACE_MS);
    }, HEADER_BEAT_MS);
  }, [canMorphToPill, pillStage, prefersReducedMotion, unpackState]);

  // 仅在 todos 变化时一次性解析所有行的绘文字，悬停/开关菜单/勾选节拍零重复正则开销
  const parsedRowMeta = useMemo(() => {
    const map = new Map<string, ParsedRowMeta>();
    for (const item of todos) {
      map.set(todoEntryKey(item), extractRowEmoji(item.text));
    }
    return map;
  }, [todos]);

  const baseDisplay = useMemo(
    () => computeChecklistDisplay(todos, confirmingKeys, doneOrder, peekDone),
    [todos, confirmingKeys, doneOrder, peekDone],
  );

  // 级联展开态（Unpack）下，同步推进可见行与倒数计数/进度环，与参考视频逐项弹回一一对应
  const visibleRows = useMemo(() => {
    if (!unpackState) return baseDisplay.visible;
    if (unpackState.phase === 'header-beat') return [];
    return todos.slice(0, Math.min(todos.length, unpackState.revealCount));
  }, [baseDisplay.visible, todos, unpackState]);

  const displayedDoneCount = useMemo(() => {
    if (!unpackState) return doneCount;
    if (unpackState.phase === 'header-beat') return unpackState.total;
    return Math.max(0, unpackState.total - unpackState.revealCount);
  }, [doneCount, unpackState]);

  const prevDisplayedDoneRef = useRef(displayedDoneCount);
  const countDir = displayedDoneCount >= prevDisplayedDoneRef.current ? 1 : -1;
  useEffect(() => {
    prevDisplayedDoneRef.current = displayedDoneCount;
  }, [displayedDoneCount]);

  const displayedProgress =
    totalCount > 0 ? Math.min(1, Math.max(0, displayedDoneCount / totalCount)) : 0;

  const handleRowToggle = useCallback(
    (item: CardTodoEntry) => {
      if (unpackActiveRef.current) {
        clearUnpackTimers();
        setUnpackState(null);
      }

      const key = todoEntryKey(item);
      const existingTimer = confirmTimersRef.current.get(key);
      if (existingTimer !== undefined) {
        window.clearTimeout(existingTimer);
        confirmTimersRef.current.delete(key);
      }

      if (
        !item.done &&
        doneOrderRef.current === 'collapse' &&
        !peekDoneRef.current &&
        !reducedMotionRef.current
      ) {
        setConfirmingKeys((prev) => {
          const next = new Set(prev);
          next.add(key);
          return next;
        });
        const timer = window.setTimeout(() => {
          confirmTimersRef.current.delete(key);
          setConfirmingKeys((prev) => {
            if (!prev.has(key)) return prev;
            const next = new Set(prev);
            next.delete(key);
            return next;
          });
        }, CONFIRM_BEAT_MS);
        confirmTimersRef.current.set(key, timer);
      } else {
        setConfirmingKeys((prev) => {
          if (!prev.has(key)) return prev;
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }

      onToggleTodo(item.origLineIndex, item.inlineIndex);
    },
    [clearUnpackTimers, onToggleTodo],
  );

  const handleUnpack = useCallback(() => {
    clearAllTimers();
    setConfirmingKeys(new Set());
    setPeekDone(false);
    setPillHovered(false);

    // 单次原子落盘重置全部勾选态
    onResetAll();

    if (prefersReducedMotion || pillStage !== 'pill' || totalCount <= 0) {
      setUnpackState(null);
      setPillStage('expanded');
      return;
    }

    // 1:1 复刻视频 Unpack 逆向编排：
    // ① 胶囊展开为标题条，绿圆从左滑向右化作 5/5 满进度环
    // ② 待办项自上而下逐行弹回，进度环与计数同步回落至 0/5
    setPillStage('header-beat');
    setUnpackState({ phase: 'header-beat', revealCount: 0, total: totalCount });

    const stepMs = computeUnpackStepMs(totalCount);
    const startCascade = window.setTimeout(() => {
      setPillStage('expanded');
      setUnpackState({ phase: 'cascading', revealCount: 1, total: totalCount });

      for (let i = 2; i <= totalCount; i += 1) {
        const tId = window.setTimeout(() => {
          setUnpackState({ phase: 'cascading', revealCount: i, total: totalCount });
        }, stepMs * (i - 1));
        unpackTimersRef.current.push(tId);
      }

      const finishId = window.setTimeout(
        () => {
          setUnpackState(null);
        },
        stepMs * Math.max(1, totalCount) + 60,
      );
      unpackTimersRef.current.push(finishId);
    }, UNPACK_HEADER_MS);

    unpackTimersRef.current.push(startCascade);
  }, [clearAllTimers, onResetAll, pillStage, prefersReducedMotion, totalCount]);

  const handlePeekToggle = useCallback(() => {
    if (unpackActiveRef.current) {
      clearUnpackTimers();
      setUnpackState(null);
    }
    setPeekDone((prev) => !prev);
  }, [clearUnpackTimers]);

  const handlePillHoverMove = useCallback(() => {
    setPillHovered(true);
  }, []);

  const isPill = pillStage === 'pill';
  const isHeaderBeat = pillStage === 'header-beat';
  const showUnpack = isPill && pillHovered && pillHoverArmed;

  const clampedRowSize = Math.max(14, Math.min(18, Math.round(fontSize * 0.94)));
  const cardLayoutTransition = prefersReducedMotion ? INSTANT_TRANSITION : SPRING_CARD;
  const orbLayoutTransition = prefersReducedMotion ? INSTANT_TRANSITION : SPRING_ORB;
  const untitledFallback = t('notes.untitled');

  const cardInlineStyle = useMemo(
    () =>
      ({
        '--hmn-cl-font-size': `${clampedRowSize}px`,
        '--hmn-cl-font-family': fontFamily,
        borderRadius: isPill || isHeaderBeat ? 26 : 28,
      }) as React.CSSProperties,
    [clampedRowSize, fontFamily, isHeaderBeat, isPill],
  );

  const microCapsule = (
    <div
      className={`hmn-cl-capsule${controlsOpen ? ' is-open' : ''}`}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        className="hmn-cl-cap-btn"
        title={t('notes.cardMode.edit')}
        aria-label={t('notes.cardMode.edit')}
        onClick={onEnterEdit}
      >
        <Pencil size={12} strokeWidth={2} />
      </button>
      {(baseDisplay.hiddenDoneCount > 0 || peekDone || isPill) && (
        <button
          type="button"
          className={`hmn-cl-cap-btn${peekDone ? ' is-active' : ''}`}
          title={
            peekDone
              ? t('notes.cardMode.hideDone')
              : t('notes.cardMode.peekDone')
          }
          aria-label={
            peekDone
              ? t('notes.cardMode.hideDone')
              : t('notes.cardMode.peekDone')
          }
          onClick={handlePeekToggle}
        >
          {peekDone ? <EyeOff size={12} strokeWidth={2} /> : <Eye size={12} strokeWidth={2} />}
        </button>
      )}
      <button
        type="button"
        className="hmn-cl-cap-btn"
        title={t('notes.cardMode.switchToPaper')}
        aria-label={t('notes.cardMode.switchToPaper')}
        onClick={onSwitchToPaper}
      >
        <StickyNote size={12} strokeWidth={2} />
      </button>
      <button
        type="button"
        className="hmn-cl-cap-btn"
        title={t('notes.appearance.title')}
        aria-label={t('notes.appearance.title')}
        onClick={onOpenAppearance}
      >
        <Palette size={12} strokeWidth={2} />
      </button>
      {!isPill && (
        <button
          type="button"
          className="hmn-cl-cap-btn"
          title={t('notes.cardMode.size')}
          aria-label={t('notes.cardMode.size')}
          onClick={(e) => {
            e.stopPropagation();
            onToggleSizeMenu(e.currentTarget.getBoundingClientRect());
          }}
        >
          <Maximize2 size={11.5} strokeWidth={2} />
        </button>
      )}
      {isPill && (
        <button
          type="button"
          className="hmn-cl-cap-btn"
          title={t('notes.archive')}
          aria-label={t('notes.archive')}
          onClick={onArchive}
        >
          <Archive size={12} strokeWidth={2} />
        </button>
      )}
      <button
        type="button"
        className={`hmn-cl-cap-btn${pinned ? ' is-active' : ''}`}
        title={pinned ? t('notes.unpin') : t('notes.pin')}
        aria-label={pinned ? t('notes.unpin') : t('notes.pin')}
        onClick={onTogglePin}
      >
        <Pin size={12} strokeWidth={2} />
      </button>
      <button
        type="button"
        className="hmn-cl-cap-btn"
        title={t('notes.cardMode.more')}
        aria-label={t('notes.cardMode.more')}
        onClick={(e) => {
          e.stopPropagation();
          onOpenMoreMenu(e.currentTarget.getBoundingClientRect());
        }}
      >
        <MoreHorizontal size={12.5} strokeWidth={2} />
      </button>
      <span className="hmn-cl-cap-sep" aria-hidden="true" />
      <button
        type="button"
        className="hmn-cl-cap-btn hmn-cl-cap-btn--close"
        title={t('notes.cardMode.dockBack')}
        aria-label={t('notes.cardMode.dockBack')}
        onClick={(e) => {
          e.stopPropagation();
          onDockBack();
        }}
      >
        <X size={12} strokeWidth={2.2} />
      </button>
    </div>
  );

  return (
    <LayoutGroup id={`cl-${noteId}`}>
      <div
        className={`hmn-cl-stage${isDarkCard ? ' is-dark' : ''}${inStack ? ' is-in-stack' : ''}${
          isPill ? ' is-pill-stage' : ''
        }${controlsOpen ? ' is-controls-open' : ''}`}
        onContextMenu={(e) => {
          e.preventDefault();
          onOpenContextMenu(e.clientX, e.clientY);
        }}
      >
        <div className={`hmn-cl-anchor${isPill ? ' is-pill' : ''}`}>
          {/* 悬浮顶区微胶囊：位于紧贴卡片/胶囊上沿的无断层悬停桥内，常态隐身且不占 backdrop 合成层 */}
          <div className="hmn-cl-top-zone">{microCapsule}</div>

          <motion.div
            layout
            transition={cardLayoutTransition}
            className={`hmn-cl-card${isPill ? ' is-pill' : ''}${showUnpack ? ' is-unpack-hover' : ''}${
              isHeaderBeat ? ' is-header-beat' : ''
            }`}
            style={cardInlineStyle}
            onPointerDown={(e) => {
              const target = e.target as HTMLElement | null;
              if (target?.closest('button, .hmn-cl-row, .hmn-cl-resize-grip')) return;
              onDragPointerDown(e);
            }}
            onDoubleClick={(e) => {
              const target = e.target as HTMLElement | null;
              if (target?.closest('button, .hmn-cl-row')) return;
              onEnterEdit();
            }}
            onPointerEnter={isPill ? () => setPillHovered(true) : undefined}
            onPointerMove={isPill && pillHoverArmed && !pillHovered ? handlePillHoverMove : undefined}
            onPointerLeave={isPill ? () => setPillHovered(false) : undefined}
          >
            {isPill ? (
              <motion.div
                key="cl-pill"
                layout="position"
                transition={cardLayoutTransition}
                className="hmn-cl-pill-inner"
              >
                <button
                  type="button"
                  className={`hmn-cl-pill-action${showUnpack ? ' is-unpack' : ''}`}
                  aria-label={
                    showUnpack ? t('notes.cardMode.unpack') : t('notes.cardMode.allPacked')
                  }
                  title={t('notes.cardMode.unpack')}
                  onPointerDown={(e) => e.stopPropagation()}
                  onFocus={() => {
                    setPillHoverArmed(true);
                    setPillHovered(true);
                  }}
                  onBlur={() => setPillHovered(false)}
                  onClick={handleUnpack}
                >
                  {/* 共享元素绿球：与顶栏进度环共享 layoutId，收拢时从右向左滑入化作实心绿徽标 */}
                  <motion.span
                    layoutId={prefersReducedMotion ? undefined : 'cl-status-orb'}
                    transition={orbLayoutTransition}
                    className="hmn-cl-orb hmn-cl-orb--pill"
                    aria-hidden="true"
                  >
                    <AnimatePresence mode="wait" initial={false}>
                      {showUnpack ? (
                        <motion.span
                          key="icon-unpack"
                          className="hmn-cl-pill-icon"
                          initial={
                            prefersReducedMotion
                              ? false
                              : { opacity: 0, scale: 0.58, rotate: 42 }
                          }
                          animate={{ opacity: 1, scale: 1, rotate: 0 }}
                          exit={
                            prefersReducedMotion
                              ? undefined
                              : { opacity: 0, scale: 0.58, rotate: -42 }
                          }
                          transition={{ duration: 0.16, ease: EASE_OUT_EXPO }}
                        >
                          <Undo2 size={14} strokeWidth={2.55} />
                        </motion.span>
                      ) : (
                        <motion.svg
                          key="icon-packed"
                          className="hmn-cl-pill-check-svg"
                          viewBox="0 0 22 22"
                          fill="none"
                          initial={prefersReducedMotion ? false : { scale: 0.82, opacity: 0 }}
                          animate={{ scale: 1, opacity: 1 }}
                          exit={prefersReducedMotion ? undefined : { scale: 0.72, opacity: 0 }}
                          transition={{ duration: 0.16, ease: EASE_OUT_EXPO }}
                        >
                          <motion.path
                            d="M6.2 11.4 L9.5 14.6 L15.9 7.7"
                            stroke="currentColor"
                            strokeWidth="2.55"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            initial={
                              prefersReducedMotion ? { pathLength: 1 } : { pathLength: 0 }
                            }
                            animate={{ pathLength: 1 }}
                            transition={{ duration: 0.24, delay: 0.06, ease: EASE_OUT_EXPO }}
                          />
                        </motion.svg>
                      )}
                    </AnimatePresence>
                  </motion.span>

                  <motion.span
                    layout="position"
                    transition={cardLayoutTransition}
                    className="hmn-cl-pill-label-slot"
                  >
                    <AnimatePresence mode="wait" initial={false}>
                      <motion.span
                        key={showUnpack ? 'lbl-unpack' : 'lbl-packed'}
                        className={`hmn-cl-pill-label${showUnpack ? ' is-unpack' : ''}`}
                        initial={prefersReducedMotion ? false : { opacity: 0, y: 5 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={prefersReducedMotion ? undefined : { opacity: 0, y: -5 }}
                        transition={{ duration: 0.16, ease: EASE_OUT_EXPO }}
                      >
                        {showUnpack ? t('notes.cardMode.unpack') : t('notes.cardMode.allPacked')}
                      </motion.span>
                    </AnimatePresence>
                  </motion.span>
                </button>

                {/* 胶囊右侧极轻隐形拖拽耳：悬停显现微弱竖点，既保证整枚按钮一键重置又可随时拖动位置 */}
                <div
                  className="hmn-cl-pill-drag"
                  aria-hidden="true"
                  onPointerDown={onDragPointerDown}
                >
                  <GripVertical size={12} strokeWidth={2} />
                </div>
              </motion.div>
            ) : (
              <div className="hmn-cl-expanded">
                {/* 头部：左侧加粗标题 + 右侧滚动计数与共享元素绿环进度 */}
                <motion.div
                  layout="position"
                  transition={cardLayoutTransition}
                  className="hmn-cl-head"
                  onWheel={onHeaderWheel}
                >
                  <motion.h2
                    layout="position"
                    transition={{
                      layout: cardLayoutTransition,
                      opacity: { duration: 0.18, ease: 'easeOut' },
                    }}
                    className="hmn-cl-title"
                    initial={prefersReducedMotion ? false : { opacity: 0 }}
                    animate={{ opacity: 1 }}
                  >
                    {title.trim() || untitledFallback}
                  </motion.h2>

                  {stackControls && stackControls.total > 0 && (
                    <div
                      className="hmn-cl-stack-nav"
                      onPointerDown={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        className="hmn-cl-stack-btn"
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
                        className="hmn-cl-stack-btn"
                        disabled={stackControls.total <= 1}
                        aria-label={t('notes.nextNote')}
                        onClick={() => stackControls.onStep(1)}
                      >
                        <ChevronRight size={12} strokeWidth={2.2} />
                      </button>
                    </div>
                  )}

                  <motion.div
                    layout="position"
                    transition={cardLayoutTransition}
                    className="hmn-cl-progress"
                    aria-live="polite"
                    aria-label={`${displayedDoneCount} / ${totalCount}`}
                  >
                    <motion.span
                      className="hmn-cl-fraction"
                      initial={prefersReducedMotion ? false : { opacity: 0 }}
                      animate={{ opacity: 1 }}
                      transition={{ duration: 0.16, ease: 'easeOut' }}
                    >
                      <span className="hmn-cl-fraction-num">
                        <AnimatePresence mode="popLayout" initial={false}>
                          <motion.span
                            key={displayedDoneCount}
                            className="hmn-cl-digit"
                            initial={
                              prefersReducedMotion
                                ? false
                                : { opacity: 0, y: countDir * 6 }
                            }
                            animate={{ opacity: 1, y: 0 }}
                            exit={
                              prefersReducedMotion
                                ? undefined
                                : { opacity: 0, y: countDir * -6 }
                            }
                            transition={{ duration: 0.15, ease: EASE_OUT_EXPO }}
                          >
                            {displayedDoneCount}
                          </motion.span>
                        </AnimatePresence>
                      </span>
                      <span className="hmn-cl-fraction-sep">/</span>
                      <span>{totalCount}</span>
                    </motion.span>

                    {/* 共享元素绿环：与完成胶囊左侧绿徽标共享 layoutId，展开/收拢时跨越胶囊丝滑互化 */}
                    <motion.span
                      layoutId={prefersReducedMotion ? undefined : 'cl-status-orb'}
                      transition={orbLayoutTransition}
                      className="hmn-cl-orb hmn-cl-orb--ring"
                      aria-hidden="true"
                    >
                      <motion.svg
                        className="hmn-cl-ring"
                        width="22"
                        height="22"
                        viewBox="0 0 22 22"
                        animate={
                          displayedProgress >= 1 && !prefersReducedMotion
                            ? { scale: [1, 1.1, 1] }
                            : { scale: 1 }
                        }
                        transition={{ duration: 0.3, ease: EASE_OUT_EXPO }}
                      >
                        <circle
                          className="hmn-cl-ring-track"
                          cx="11"
                          cy="11"
                          r={RING_RADIUS}
                          fill="none"
                          strokeWidth="2.6"
                        />
                        <motion.circle
                          className="hmn-cl-ring-arc"
                          cx="11"
                          cy="11"
                          r={RING_RADIUS}
                          fill="none"
                          strokeWidth="2.6"
                          strokeLinecap="round"
                          strokeDasharray={RING_CIRCUMFERENCE}
                          initial={false}
                          animate={{
                            strokeDashoffset: RING_CIRCUMFERENCE * (1 - displayedProgress),
                            opacity: displayedProgress > 0 ? 1 : 0,
                          }}
                          transition={
                            prefersReducedMotion
                              ? INSTANT_TRANSITION
                              : { type: 'spring', stiffness: 320, damping: 30 }
                          }
                          transform="rotate(-90 11 11)"
                        />
                      </motion.svg>
                    </motion.span>
                  </motion.div>
                </motion.div>

                {/* 待办行列表：采用 popLayout 纯 FLIP 合成（transform + opacity），消除逐帧 height 回流 */}
                {!isHeaderBeat && (
                  <div className="hmn-cl-list" role="list">
                    <AnimatePresence mode="popLayout" initial={false}>
                      {visibleRows.map((item, idx) => {
                        const key = todoEntryKey(item);
                        const meta = parsedRowMeta.get(key);
                        const isCascadingArriving =
                          unpackState?.phase === 'cascading' &&
                          idx === unpackState.revealCount - 1 &&
                          unpackState.revealCount < unpackState.total;
                        const isChecked = unpackState ? isCascadingArriving : item.done;
                        return (
                          <TodoChecklistRow
                            key={key}
                            item={item}
                            label={meta?.label ?? item.text}
                            emoji={meta?.emoji ?? null}
                            hasDivider={idx > 0}
                            isChecked={isChecked}
                            isCascadingArriving={isCascadingArriving}
                            prefersReducedMotion={prefersReducedMotion}
                            fallbackTitle={untitledFallback}
                            onToggle={handleRowToggle}
                          />
                        );
                      })}
                    </AnimatePresence>

                    {/* 展开查看已完成态下的轻量底部动作条（重置清单 / 收起为胶囊） */}
                    {peekDone && doneCount > 0 && (
                      <motion.div
                        layout={prefersReducedMotion ? false : 'position'}
                        transition={cardLayoutTransition}
                        className="hmn-cl-peek-bar"
                        onPointerDown={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          className="hmn-cl-peek-btn"
                          onClick={() => setPeekDone(false)}
                        >
                          {allDone
                            ? t('notes.cardMode.collapseToPill')
                            : t('notes.cardMode.hideDone')}
                        </button>
                        {allDone && (
                          <button
                            type="button"
                            className="hmn-cl-peek-btn is-accent"
                            onClick={handleUnpack}
                          >
                            {t('notes.cardMode.unpack')}
                          </button>
                        )}
                      </motion.div>
                    )}

                    {/* 仅在「保持原序 / 沉底」全部完成时提供轻量一键重置条 */}
                    {allDone && doneOrder !== 'collapse' && (
                      <motion.div
                        layout={prefersReducedMotion ? false : 'position'}
                        transition={cardLayoutTransition}
                        className="hmn-cl-peek-bar"
                        onPointerDown={(e) => e.stopPropagation()}
                      >
                        <span className="hmn-cl-peek-status">{t('notes.cardMode.allPacked')}</span>
                        <button
                          type="button"
                          className="hmn-cl-peek-btn is-accent"
                          onClick={handleUnpack}
                        >
                          {t('notes.cardMode.unpack')}
                        </button>
                      </motion.div>
                    )}
                  </div>
                )}

                {/* 展开态卡片右下角隐形缩放手柄 */}
                {!inStack && !isHeaderBeat && (
                  <div
                    className="hmn-cl-resize-grip"
                    aria-hidden="true"
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      void getCurrentWindow()
                        .startResizeDragging('SouthEast')
                        .catch(() => undefined);
                    }}
                  />
                )}
              </div>
            )}
          </motion.div>
        </div>
      </div>
    </LayoutGroup>
  );
});
