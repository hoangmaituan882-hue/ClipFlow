// Hold My Notes 1:1 多边吸附便签牌组视图（支持右侧 / 左侧 / 底部三边吸附 + 待办进度 + 一键完成 + 撕离桌面小组件）。

import '../notes/notes-fonts.css';
import './notes-deck.css';

import {
  ArrowDownToLine,
  ArrowLeftToLine,
  ArrowRightToLine,
  Check,
  Plus,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useEvent } from '@/lib/events';
import { notes } from '@/lib/ipc';
import { useSettingsStore } from '@/lib/settings';
import type {
  DeckDockHoverPayload,
  LogicalRect,
  NoteColor,
  NoteDockEdge,
  NoteDockStyle,
  NoteItem,
} from '@/lib/types';

import { formatCompactPreview, parseTodoStats } from '../notes/noteMarkdown';
import { formatTabLabel, noteBodySizePx, noteBodyWeight, paletteOf, resolveNoteFont } from '../notes/noteTheme';

const DECK_WIDTH = 300;
const DECK_BOTTOM_HEIGHT = 276;
const CARD_WIDTH = 248;
const CARD_HEIGHT = 192;
const TAB_EXPOSED = 40;
const BOTTOM_CARD_WIDTH = 212;
const BOTTOM_CARD_HEIGHT = 214;
const BOTTOM_TAB_EXPOSED = 38;
const MAX_VISIBLE_CARDS = 8;
/** macOS 桌面惯性滑行减速率（r = 0.996 / ms） */
const MAC_DECEL = 0.996;

type DeckPhase = 'resting' | 'fanned' | 'peeking';

export default function NotesDeckView() {
  const { t } = useTranslation();
  const settings = useSettingsStore((s) => s.settings);
  const edge: NoteDockEdge = settings?.notes?.dockEdge ?? 'right';
  const dockStyle: NoteDockStyle = settings?.notes?.dockStyle ?? 'dots';
  const isStack = dockStyle === 'stack';
  const isBottom = edge === 'bottom';
  const isLeft = edge === 'left';

  const [items, setItems] = useState<NoteItem[]>([]);
  const [phase, setPhase] = useState<DeckPhase>('resting');
  const [collapsing, setCollapsing] = useState(false);
  const [peekId, setPeekId] = useState<string | null>(null);
  const [retreatId, setRetreatId] = useState<string | null>(null);
  const [launchingId, setLaunchingId] = useState<string | null>(null);
  const [dragPull, setDragPull] = useState<{ id: string; delta: number } | null>(null);
  const [dockHover, setDockHover] = useState<DeckDockHoverPayload | null>(null);
  const [pulseColor, setPulseColor] = useState<NoteColor | null>(null);
  const [viewport, setViewport] = useState(() => ({
    w: document.documentElement.clientWidth || window.innerWidth || 300,
    h: document.documentElement.clientHeight || window.innerHeight || 900,
  }));
  const [dockRatio, setDockRatio] = useState<number>(() => settings?.notes?.dockYRatio ?? 0.5);
  const [dragging, setDragging] = useState(false);

  const fannedAtRef = useRef(0);
  const peekTimerRef = useRef<number | null>(null);
  const collapseTimerRef = useRef<number | null>(null);
  const shrinkRegionTimerRef = useRef<number | null>(null);
  const retreatTimerRef = useRef<number | null>(null);
  const launchTimerRef = useRef<number | null>(null);
  const pulseTimerRef = useRef<number | null>(null);
  const glideRafRef = useRef<number | null>(null);
  const lastRectsSigRef = useRef('');
  const dockRatioRef = useRef(dockRatio);
  dockRatioRef.current = dockRatio;

  const dragRef = useRef<{
    startPos: number;
    startRatio: number;
    lastPos: number;
    lastT: number;
    velocity: number;
    moved: boolean;
  } | null>(null);

  const cardGestureRef = useRef<{
    id: string;
    startX: number;
    startY: number;
    rect: DOMRect;
    tornOff: boolean;
  } | null>(null);

  const phaseRef = useRef<DeckPhase>('resting');
  phaseRef.current = phase;

  const bodySize = Math.max(13, Math.min(18, noteBodySizePx(settings?.notes?.fontSize) - 2));
  const bodyWeight = noteBodyWeight(settings?.notes?.fontWeight);

  useEffect(() => {
    if (settings?.notes?.dockYRatio != null && !dragging && glideRafRef.current === null) {
      setDockRatio(settings.notes.dockYRatio);
    }
  }, [settings?.notes?.dockYRatio, dragging]);

  // 切换吸附边缘时重置收起态，避免旧边坐标闪一下
  useEffect(() => {
    setPeekId(null);
    setRetreatId(null);
    setPhase('resting');
    setCollapsing(false);
    setDockHover(null);
  }, [edge]);

  const loadActive = useCallback(() => {
    void notes
      .list({ status: 'active' })
      .then((list) => setItems(list))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    loadActive();
  }, [loadActive]);

  useEvent('notes-changed', () => {
    loadActive();
  });

  useEffect(() => {
    const sync = () => {
      const w = document.documentElement.clientWidth || window.innerWidth;
      const h = document.documentElement.clientHeight || window.innerHeight;
      if (w > 40 && h > 40) {
        setViewport((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
      }
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(document.documentElement);
    window.addEventListener('resize', sync);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', sync);
    };
  }, []);

  const clearTimers = useCallback(() => {
    if (peekTimerRef.current !== null) {
      window.clearTimeout(peekTimerRef.current);
      peekTimerRef.current = null;
    }
    if (collapseTimerRef.current !== null) {
      window.clearTimeout(collapseTimerRef.current);
      collapseTimerRef.current = null;
    }
    if (shrinkRegionTimerRef.current !== null) {
      window.clearTimeout(shrinkRegionTimerRef.current);
      shrinkRegionTimerRef.current = null;
    }
  }, []);

  useEffect(
    () => () => {
      clearTimers();
      if (retreatTimerRef.current !== null) window.clearTimeout(retreatTimerRef.current);
      if (launchTimerRef.current !== null) window.clearTimeout(launchTimerRef.current);
      if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
      if (glideRafRef.current !== null) window.cancelAnimationFrame(glideRafRef.current);
    },
    [clearTimers],
  );

  const visibleCards = useMemo(() => items.slice(0, MAX_VISIBLE_CARDS), [items]);
  const pillDashes = useMemo(() => items.slice(0, 10), [items]);

  // 按当前吸附边缘（右 / 左 / 底）与停靠样式（dots / stack）精确计算静息把手、叠压卡片与 "+" 按钮位置
  const layout = useMemo(() => {
    const dashCount = Math.max(1, pillDashes.length);
    const pillLen = isStack
      ? 48
      : dashCount === 1 && pillDashes.length === 0
        ? 38
        : dashCount * 15 + (dashCount - 1) * 4 + 14;
    const axisSpan = isBottom ? viewport.w : viewport.h;
    const pillOffset = Math.round(
      Math.max(18, Math.min(axisSpan - pillLen - 18, axisSpan * dockRatio - pillLen / 2)),
    );

    const n = visibleCards.length;
    if (isBottom) {
      const tabStep =
        n <= 1
          ? 0
          : Math.max(
              76,
              Math.min(118, Math.floor((viewport.w - BOTTOM_CARD_WIDTH - 108) / Math.max(1, n - 1))),
            );
      const stackSpan = n === 0 ? 0 : BOTTOM_CARD_WIDTH + (n - 1) * tabStep;
      const totalSpan = stackSpan + 42;
      const deckOffset = Math.round(
        Math.max(16, Math.min(viewport.w - totalSpan - 16, viewport.w * dockRatio - totalSpan / 2)),
      );
      const addBtnOffset =
        n === 0 ? Math.round(pillOffset + pillLen / 2 - 14) : deckOffset + stackSpan + 12;
      return { pillLen, pillOffset, tabStep, stackSpan, deckOffset, addBtnOffset };
    }

    const tabStep =
      n <= 1
        ? 0
        : Math.max(46, Math.min(68, Math.floor((viewport.h - CARD_HEIGHT - 96) / Math.max(1, n - 1))));
    const stackSpan = n === 0 ? 0 : CARD_HEIGHT + (n - 1) * tabStep;
    const totalSpan = stackSpan + 42;
    const deckOffset = Math.round(
      Math.max(16, Math.min(viewport.h - totalSpan - 16, viewport.h * dockRatio - totalSpan / 2)),
    );
    const addBtnOffset =
      n === 0 ? Math.round(pillOffset + pillLen / 2 - 14) : deckOffset + stackSpan + 12;
    return { pillLen, pillOffset, tabStep, stackSpan, deckOffset, addBtnOffset };
  }, [dockRatio, isBottom, isStack, pillDashes.length, viewport.h, viewport.w, visibleCards.length]);

  const startCollapseNow = useCallback(() => {
    setPeekId(null);
    setPhase('resting');
    setCollapsing(true);
    if (shrinkRegionTimerRef.current !== null) window.clearTimeout(shrinkRegionTimerRef.current);
    shrinkRegionTimerRef.current = window.setTimeout(() => {
      shrinkRegionTimerRef.current = null;
      setCollapsing(false);
    }, 220);
  }, []);

  const openFan = useCallback(() => {
    if (collapseTimerRef.current !== null) {
      window.clearTimeout(collapseTimerRef.current);
      collapseTimerRef.current = null;
    }
    if (shrinkRegionTimerRef.current !== null) {
      window.clearTimeout(shrinkRegionTimerRef.current);
      shrinkRegionTimerRef.current = null;
    }
    setCollapsing(false);
    if (phaseRef.current === 'resting') {
      fannedAtRef.current = performance.now();
      setPhase('fanned');
    }
  }, []);

  const scheduleCollapse = useCallback(() => {
    if (dragRef.current?.moved || cardGestureRef.current) return;
    if (peekTimerRef.current !== null) {
      window.clearTimeout(peekTimerRef.current);
      peekTimerRef.current = null;
    }
    setPeekId((cur) => {
      if (cur) {
        setRetreatId(cur);
        if (retreatTimerRef.current !== null) window.clearTimeout(retreatTimerRef.current);
        retreatTimerRef.current = window.setTimeout(() => setRetreatId(null), 240);
      }
      return null;
    });
    if (phaseRef.current === 'peeking') {
      setPhase('fanned');
    }
    if (collapseTimerRef.current !== null) window.clearTimeout(collapseTimerRef.current);
    collapseTimerRef.current = window.setTimeout(() => {
      collapseTimerRef.current = null;
      startCollapseNow();
    }, 140);
  }, [startCollapseNow]);

  useEvent('notes-deck-hover', (payload) => {
    if (dragRef.current?.moved || cardGestureRef.current) return;
    if (payload.inside) {
      openFan();
    } else {
      scheduleCollapse();
    }
  });

  useEvent('notes-deck-dock-hover', (payload) => {
    if (payload.active) {
      clearTimers();
      setPeekId(null);
      setPhase('resting');
      setCollapsing(false);
      setDockHover(payload);
    } else {
      setDockHover(null);
    }
  });

  useEvent('notes-deck-pulse', (payload) => {
    setPulseColor(payload.color);
    if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
    pulseTimerRef.current = window.setTimeout(() => {
      pulseTimerRef.current = null;
      setPulseColor(null);
    }, 420);
  });

  // 同步精确多矩形 SetWindowRgn（左 / 底 / 右三边独立计算，区域外 100% 内核级点击穿透）
  useLayoutEffect(() => {
    const rects: LogicalRect[] = [];
    const restingThickness = isStack ? 30 : 24;
    if (isBottom) {
      const h = viewport.h || DECK_BOTTOM_HEIGHT;
      if (phase === 'resting' && !collapsing) {
        rects.push({
          x: Math.max(0, layout.pillOffset - 12),
          y: Math.max(0, h - restingThickness),
          width: layout.pillLen + 24,
          height: restingThickness,
        });
      } else {
        const left = Math.max(
          0,
          Math.min(
            layout.pillOffset - 10,
            visibleCards.length > 0 ? layout.deckOffset - 14 : layout.addBtnOffset - 12,
          ),
        );
        const right = Math.max(layout.pillOffset + layout.pillLen + 10, layout.addBtnOffset + 44);
        rects.push({
          x: left,
          y: Math.max(0, h - BOTTOM_TAB_EXPOSED - 18),
          width: Math.max(56, right - left),
          height: BOTTOM_TAB_EXPOSED + 18,
        });

        const activeCardIds = [peekId, retreatId].filter((x): x is string => Boolean(x));
        for (const cid of activeCardIds) {
          const idx = visibleCards.findIndex((c) => c.id === cid);
          if (idx >= 0) {
            const x = Math.max(0, layout.deckOffset + idx * layout.tabStep - 16);
            rects.push({
              x,
              y: Math.max(0, h - BOTTOM_CARD_HEIGHT - 32),
              width: BOTTOM_CARD_WIDTH + 32,
              height: BOTTOM_CARD_HEIGHT + 32,
            });
          }
        }
      }
    } else if (isLeft) {
      if (phase === 'resting' && !collapsing) {
        rects.push({
          x: 0,
          y: Math.max(0, layout.pillOffset - 12),
          width: restingThickness,
          height: layout.pillLen + 24,
        });
      } else {
        const top = Math.max(
          0,
          Math.min(
            layout.pillOffset - 10,
            visibleCards.length > 0 ? layout.deckOffset - 14 : layout.addBtnOffset - 12,
          ),
        );
        const bottom = Math.max(layout.pillOffset + layout.pillLen + 10, layout.addBtnOffset + 44);
        rects.push({
          x: 0,
          y: top,
          width: TAB_EXPOSED + 18,
          height: Math.max(56, bottom - top),
        });

        const activeCardIds = [peekId, retreatId].filter((x): x is string => Boolean(x));
        for (const cid of activeCardIds) {
          const idx = visibleCards.findIndex((c) => c.id === cid);
          if (idx >= 0) {
            const y = Math.max(0, layout.deckOffset + idx * layout.tabStep - 16);
            rects.push({
              x: 0,
              y,
              width: CARD_WIDTH + 32,
              height: CARD_HEIGHT + 40,
            });
          }
        }
      }
    } else {
      if (phase === 'resting' && !collapsing) {
        rects.push({
          x: DECK_WIDTH - restingThickness,
          y: Math.max(0, layout.pillOffset - 12),
          width: restingThickness,
          height: layout.pillLen + 24,
        });
      } else {
        const top = Math.max(
          0,
          Math.min(
            layout.pillOffset - 10,
            visibleCards.length > 0 ? layout.deckOffset - 14 : layout.addBtnOffset - 12,
          ),
        );
        const bottom = Math.max(layout.pillOffset + layout.pillLen + 10, layout.addBtnOffset + 44);
        rects.push({
          x: DECK_WIDTH - TAB_EXPOSED - 18,
          y: top,
          width: TAB_EXPOSED + 18,
          height: Math.max(56, bottom - top),
        });

        const activeCardIds = [peekId, retreatId].filter((x): x is string => Boolean(x));
        for (const cid of activeCardIds) {
          const idx = visibleCards.findIndex((c) => c.id === cid);
          if (idx >= 0) {
            const y = Math.max(0, layout.deckOffset + idx * layout.tabStep - 16);
            rects.push({
              x: Math.max(0, DECK_WIDTH - CARD_WIDTH - 32),
              y,
              width: CARD_WIDTH + 32,
              height: CARD_HEIGHT + 40,
            });
          }
        }
      }
    }
    const sig = `${edge}|${rects
      .map((r) => `${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.width)},${Math.round(r.height)}`)
      .join(';')}`;
    if (sig === lastRectsSigRef.current) return;
    lastRectsSigRef.current = sig;
    void notes.setDeckRects(rects).catch(() => undefined);
  }, [collapsing, edge, isBottom, isLeft, isStack, layout, peekId, phase, retreatId, viewport.h, visibleCards]);

  const markLaunching = useCallback((id: string) => {
    setLaunchingId(id);
    if (launchTimerRef.current !== null) window.clearTimeout(launchTimerRef.current);
    launchTimerRef.current = window.setTimeout(() => {
      launchTimerRef.current = null;
      setLaunchingId(null);
    }, 280);
  }, []);

  const handleCardEnter = useCallback((id: string) => {
    if (cardGestureRef.current) return;
    if (collapseTimerRef.current !== null) {
      window.clearTimeout(collapseTimerRef.current);
      collapseTimerRef.current = null;
    }
    if (shrinkRegionTimerRef.current !== null) {
      window.clearTimeout(shrinkRegionTimerRef.current);
      shrinkRegionTimerRef.current = null;
    }
    setCollapsing(false);
    if (peekTimerRef.current !== null) {
      window.clearTimeout(peekTimerRef.current);
      peekTimerRef.current = null;
    }
    const elapsed = performance.now() - fannedAtRef.current;
    const delay = elapsed < 220 ? Math.max(24, 120 - elapsed) : 16;
    peekTimerRef.current = window.setTimeout(() => {
      peekTimerRef.current = null;
      setPeekId((prev) => {
        if (prev && prev !== id) {
          setRetreatId(prev);
          if (retreatTimerRef.current !== null) window.clearTimeout(retreatTimerRef.current);
          retreatTimerRef.current = window.setTimeout(() => setRetreatId(null), 240);
        }
        return id;
      });
      setPhase('peeking');
    }, delay);
  }, []);

  // 窗口意外失焦（如 Alt+Tab / UAC）时立即清空手势锁，避免卡片卡在展开态
  useEffect(() => {
    const onBlur = () => {
      if (cardGestureRef.current) {
        cardGestureRef.current = null;
        setDragPull(null);
      }
      if (dragRef.current) {
        dragRef.current = null;
        setDragging(false);
        void notes.setDeckDragging(false).catch(() => undefined);
      }
    };
    window.addEventListener('blur', onBlur);
    return () => window.removeEventListener('blur', onBlur);
  }, []);

  // 卡片手势二合一：轻点 → 边缘原位形变飞向居中；沿离边方向拖拽 >14px → 撕离为置顶桌面小组件
  const handleCardPointerDown = useCallback((id: string, e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement | null)?.closest('button')) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    cardGestureRef.current = {
      id,
      startX: e.clientX,
      startY: e.clientY,
      rect: e.currentTarget.getBoundingClientRect(),
      tornOff: false,
    };
  }, []);

  const handleCardPointerMove = useCallback(
    (id: string, e: React.PointerEvent<HTMLDivElement>) => {
      const g = cardGestureRef.current;
      if (!g || g.id !== id || g.tornOff) return;
      if ((e.buttons & 1) === 0) {
        cardGestureRef.current = null;
        setDragPull(null);
        return;
      }
      const dx = e.clientX - g.startX;
      const dy = e.clientY - g.startY;
      const dist = Math.hypot(dx, dy);

      // 离边拖拽分量（右边缘向左为负，左边缘向右为正，底边缘向上为负）
      const outward = isBottom ? -dy : isLeft ? dx : -dx;
      if (outward > 3) {
        const signed = isLeft ? Math.min(24, outward * 0.5) : -Math.min(24, outward * 0.5);
        setDragPull({ id, delta: signed });
      } else {
        setDragPull(null);
      }

      if (outward >= 14 || (dist >= 20 && outward >= 8)) {
        g.tornOff = true;
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
        cardGestureRef.current = null;
        setDragPull(null);
        clearTimers();
        markLaunching(id);
        startCollapseNow();

        const relX = Math.max(0, e.clientX - g.rect.left);
        const relY = Math.max(0, e.clientY - g.rect.top);
        const grabX = Math.max(56, Math.min(304, relX + 20));
        const grabY = Math.max(24, Math.min(110, relY + 12));
        void notes.tearOff(id, grabX, grabY).catch(() => undefined);
      }
    },
    [clearTimers, isBottom, isLeft, markLaunching, startCollapseNow],
  );

  const handleCardPointerUp = useCallback(
    (id: string, e: React.PointerEvent<HTMLDivElement>) => {
      const g = cardGestureRef.current;
      if (!g || g.id !== id) return;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      cardGestureRef.current = null;
      setDragPull(null);
      if (g.tornOff) return;

      const rect = e.currentTarget.getBoundingClientRect();
      clearTimers();
      markLaunching(id);
      startCollapseNow();
      void notes
        .openEditor(id, {
          x: rect.left,
          y: rect.top,
          width: rect.width,
          height: rect.height,
          inDeck: true,
        })
        .catch(() => undefined);
    },
    [clearTimers, markLaunching, startCollapseNow],
  );

  const handleCardPointerCancel = useCallback((id: string) => {
    if (cardGestureRef.current?.id === id) {
      cardGestureRef.current = null;
      setDragPull(null);
    }
  }, []);

  const handleQuickComplete = useCallback((id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    void notes.setStatus([id], 'archived').catch(() => undefined);
  }, []);

  const handleAddClick = useCallback(
    (e: React.MouseEvent<HTMLButtonElement>) => {
      const rect = e.currentTarget.getBoundingClientRect();
      clearTimers();
      startCollapseNow();
      void notes
        .quickCreate({
          openWindow: true,
          origin: {
            x: rect.left,
            y: rect.top,
            width: rect.width,
            height: rect.height,
            inDeck: true,
          },
        })
        .catch(() => undefined);
    },
    [clearTimers, startCollapseNow],
  );

  const handleOpenManager = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      clearTimers();
      startCollapseNow();
      void notes.suppressDeckUntilLeave().catch(() => undefined);
      void notes.openManager().catch(() => undefined);
    },
    [clearTimers, startCollapseNow],
  );

  // 药丸沿边缘拖拽 + macOS 减速率 r=0.996 惯性滑行落位（左右边上下拖，底边左右拖）
  const handlePillPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      if (glideRafRef.current !== null) {
        window.cancelAnimationFrame(glideRafRef.current);
        glideRafRef.current = null;
      }
      e.currentTarget.setPointerCapture(e.pointerId);
      const pos = isBottom ? e.clientX : e.clientY;
      const now = performance.now();
      dragRef.current = {
        startPos: pos,
        startRatio: dockRatioRef.current,
        lastPos: pos,
        lastT: now,
        velocity: 0,
        moved: false,
      };
    },
    [isBottom],
  );

  const handlePillPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const d = dragRef.current;
      if (!d) return;
      const pos = isBottom ? e.clientX : e.clientY;
      const axisSpan = isBottom ? viewport.w : viewport.h;
      const now = performance.now();
      const dt = Math.max(1, now - d.lastT);
      const instV = ((pos - d.lastPos) / dt) * 1000;
      d.velocity = d.velocity * 0.65 + instV * 0.35;
      d.lastPos = pos;
      d.lastT = now;

      const delta = pos - d.startPos;
      if (!d.moved && Math.abs(delta) >= 5) {
        d.moved = true;
        setDragging(true);
        clearTimers();
        setCollapsing(false);
        setPeekId(null);
        setPhase('resting');
        void notes.setDeckDragging(true).catch(() => undefined);
      }
      if (d.moved) {
        const next = Math.max(0.12, Math.min(0.88, d.startRatio + delta / Math.max(200, axisSpan)));
        setDockRatio(next);
      }
    },
    [clearTimers, isBottom, viewport.h, viewport.w],
  );

  const handlePillPointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const d = dragRef.current;
      if (!d) return;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      dragRef.current = null;
      if (!d.moved) return;

      setDragging(false);
      const axisSpan = isBottom ? viewport.w : viewport.h;
      let v = d.velocity;
      let ratio = dockRatioRef.current;
      let prevT = performance.now();

      const finish = (finalRatio: number) => {
        glideRafRef.current = null;
        void notes.setDeckDragging(false).catch(() => undefined);
        void notes.setDockY(finalRatio).catch(() => undefined);
      };

      if (Math.abs(v) < 40) {
        finish(ratio);
        return;
      }

      const step = (now: number) => {
        const dtMs = Math.min(32, Math.max(1, now - prevT));
        prevT = now;
        const decay = Math.pow(MAC_DECEL, dtMs);
        const dPx = (v * dtMs) / 1000;
        v *= decay;
        const next = Math.max(0.12, Math.min(0.88, ratio + dPx / Math.max(200, axisSpan)));
        const hitBound = next === 0.12 || next === 0.88;
        ratio = next;
        setDockRatio(next);
        if (Math.abs(v) < 18 || hitBound) {
          finish(ratio);
        } else {
          glideRafRef.current = window.requestAnimationFrame(step);
        }
      };
      glideRafRef.current = window.requestAnimationFrame(step);
    },
    [isBottom, viewport.h, viewport.w],
  );

  const isExpanded = phase !== 'resting';
  const dockSlotPos = dockHover
    ? Math.round(
        Math.max(24, Math.min((isBottom ? viewport.w : viewport.h) - 136, dockHover.y - 56)),
      )
    : layout.pillOffset;
  const dockAccent = dockHover ? paletteOf(dockHover.color).bg : undefined;
  const pulseAccent = pulseColor ? paletteOf(pulseColor).bg : undefined;

  const DockArrow = isBottom ? ArrowDownToLine : isLeft ? ArrowLeftToLine : ArrowRightToLine;

  return (
    <div className="hmn-deck-root" data-edge={edge}>
      {/* State 01: 静息把手（Dots 细药丸 / Stack 叠层便签栈） */}
      {isStack ? (
        <div
          className={`hmn-stack-dock${isExpanded || dockHover?.active ? ' is-hidden' : ''}${
            dragging ? ' is-dragging' : ''
          }${pulseColor ? ' is-pulsing' : ''}`}
          style={
            {
              top: isBottom ? undefined : layout.pillOffset,
              left: isBottom ? layout.pillOffset : undefined,
              '--pulse-color': pulseAccent,
            } as React.CSSProperties
          }
          title={t('notes.deckTooltip')}
          onPointerDown={handlePillPointerDown}
          onPointerMove={handlePillPointerMove}
          onPointerUp={handlePillPointerUp}
          onContextMenu={handleOpenManager}
        >
          {(pillDashes.length === 0 ? [null] : pillDashes.slice(0, 4)).map((note, idx) => (
            <span
              key={note?.id ?? 'empty'}
              className="hmn-stack-dock__sheet"
              style={
                {
                  '--sheet-idx': idx,
                  backgroundColor: note ? paletteOf(note.color).bg : '#f5e27a',
                } as React.CSSProperties
              }
            />
          ))}
        </div>
      ) : (
        <div
          className={`hmn-pill${isExpanded || dockHover?.active ? ' is-hidden' : ''}${
            dragging ? ' is-dragging' : ''
          }${pulseColor ? ' is-pulsing' : ''}`}
          style={
            {
              top: isBottom ? undefined : layout.pillOffset,
              left: isBottom ? layout.pillOffset : undefined,
              '--pulse-color': pulseAccent,
            } as React.CSSProperties
          }
          title={t('notes.deckTooltip')}
          onPointerDown={handlePillPointerDown}
          onPointerMove={handlePillPointerMove}
          onPointerUp={handlePillPointerUp}
          onContextMenu={handleOpenManager}
        >
          {pillDashes.length === 0 ? (
            <span className="hmn-pill__dash hmn-pill__dash--empty" />
          ) : (
            pillDashes.map((note) => (
              <span
                key={note.id}
                className={`hmn-pill__dash${note.pinned ? ' is-pinned' : ''}`}
                style={{ backgroundColor: paletteOf(note.color).bg }}
              />
            ))
          )}
        </div>
      )}

      {/* 磁吸收回槽：拖动桌面小组件靠近/甩向吸附边时顺滑亮起 */}
      <div
        className={`hmn-dock-slot${dockHover?.active ? ' is-active' : ''}`}
        style={
          {
            top: isBottom ? undefined : dockSlotPos,
            left: isBottom ? dockSlotPos : undefined,
            '--dock-color': dockAccent ?? '#f5e27a',
          } as React.CSSProperties
        }
        aria-hidden="true"
      >
        <div className="hmn-dock-slot__glow" />
        <div className="hmn-dock-slot__rail">
          <DockArrow size={14} strokeWidth={2.2} />
        </div>
      </div>

      {/* State 02 & 03: 45ms 级联扇开叠压标签 & 原地滑出卡片 */}
      <div className="hmn-deck-stack">
        {visibleCards.map((note, idx) => {
          const pal = paletteOf(note.color);
          const tab = formatTabLabel(note.title, note.body);
          const todo = parseTodoStats(note.body);
          const previewText = formatCompactPreview(note.body);
          const isPeeked = isExpanded && peekId === note.id;
          const isRetreating = isExpanded && retreatId === note.id && !isPeeked;
          const isLaunching = launchingId === note.id;
          const pullDelta = dragPull?.id === note.id ? dragPull.delta : 0;
          const zIndex = isPeeked ? 60 : isRetreating ? 40 : 10 + idx;
          const pos = layout.deckOffset + idx * layout.tabStep;
          const fanDelay = `${idx * 45}ms`;
          const collapseDelay = `${(visibleCards.length - 1 - idx) * 16}ms`;

          return (
            <div
              key={note.id}
              role="button"
              tabIndex={-1}
              className={`hmn-card${isExpanded ? ' is-fanned' : ''}${isPeeked ? ' is-peeked' : ''}${
                isRetreating ? ' is-retreating' : ''
              }${isLaunching ? ' is-launching' : ''}${pullDelta !== 0 ? ' is-pulling' : ''}`}
              style={
                {
                  top: isBottom ? undefined : pos,
                  left: isBottom ? pos : undefined,
                  zIndex,
                  backgroundColor: pal.bg,
                  color: pal.ink,
                  '--fan-delay': fanDelay,
                  '--collapse-delay': collapseDelay,
                  '--pull-delta': `${pullDelta}px`,
                } as React.CSSProperties
              }
              onPointerEnter={() => handleCardEnter(note.id)}
              onPointerDown={(e) => handleCardPointerDown(note.id, e)}
              onPointerMove={(e) => handleCardPointerMove(note.id, e)}
              onPointerUp={(e) => handleCardPointerUp(note.id, e)}
              onPointerCancel={() => handleCardPointerCancel(note.id)}
              onContextMenu={handleOpenManager}
            >
              <div className="hmn-card__tab">
                <span
                  className={`hmn-card__tab-label${tab.cjk ? ' hmn-card__tab-label--cjk' : ''}`}
                  style={{ color: pal.tabInk }}
                >
                  {tab.text}
                </span>
                {note.pinned && <span className="hmn-card__pin-dot" />}
              </div>
              <div className="hmn-card__content">
                <div className="hmn-card__head">
                  <div className="hmn-card__title" style={{ color: pal.ink }}>
                    {note.title.trim() || t('notes.untitled')}
                  </div>
                  <div className="hmn-card__head-right">
                    {todo.total > 0 && (
                      <span className="hmn-card__todo-badge" style={{ color: pal.tabInk }}>
                        {todo.done}/{todo.total}
                      </span>
                    )}
                    <button
                      type="button"
                      className="hmn-card__done-btn"
                      title={t('notes.markComplete')}
                      aria-label={t('notes.markComplete')}
                      onClick={(e) => handleQuickComplete(note.id, e)}
                    >
                      <Check size={12} strokeWidth={2.4} />
                    </button>
                  </div>
                </div>
                <div
                  className="hmn-card__body"
                  style={{
                    fontFamily: resolveNoteFont(
                      note.font,
                      settings?.notes?.fontStyle,
                      settings?.notes?.customFont,
                    ),
                    fontSize: bodySize,
                    fontWeight: bodyWeight,
                    color: pal.ink,
                  }}
                >
                  {previewText.trim() ? (
                    previewText
                  ) : (
                    <span className="hmn-card__empty" style={{ color: pal.mutedInk }}>
                      {t('notes.emptyBody')}
                    </span>
                  )}
                </div>
              </div>
            </div>
          );
        })}

        {/* 28px 磨砂白圆形 "+" 新建按钮（右键直达「所有笔记」） */}
        <button
          type="button"
          className={`hmn-add-btn${isExpanded ? ' is-visible' : ''}`}
          style={{
            ...(isBottom ? { left: layout.addBtnOffset } : { top: layout.addBtnOffset }),
            zIndex: 70,
          }}
          title={t('notes.addHint')}
          aria-label={t('notes.newNote')}
          onPointerEnter={() => {
            if (collapseTimerRef.current !== null) {
              window.clearTimeout(collapseTimerRef.current);
              collapseTimerRef.current = null;
            }
            if (shrinkRegionTimerRef.current !== null) {
              window.clearTimeout(shrinkRegionTimerRef.current);
              shrinkRegionTimerRef.current = null;
            }
            setCollapsing(false);
            if (peekTimerRef.current !== null) {
              window.clearTimeout(peekTimerRef.current);
              peekTimerRef.current = null;
            }
            if (peekId) {
              setRetreatId(peekId);
              if (retreatTimerRef.current !== null) window.clearTimeout(retreatTimerRef.current);
              retreatTimerRef.current = window.setTimeout(() => setRetreatId(null), 240);
              setPeekId(null);
              setPhase('fanned');
            }
          }}
          onClick={handleAddClick}
          onContextMenu={handleOpenManager}
        >
          <Plus size={15} strokeWidth={2.2} />
        </button>
      </div>
    </div>
  );
}
