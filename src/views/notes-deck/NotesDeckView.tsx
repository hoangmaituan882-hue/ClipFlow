// Hold My Notes 1:1 真实物理弹簧多边吸附便签牌组视图
// - State 01: 12pt 全圆角悬浮细药丸（或 Stack 叠层便签栈）
// - State 02: 鼠标触边后 45ms 级联扇开「放大形态选项卡」（~38–42px 露出虚线撕纸边 + 放射状手叠倾角 + 底部卡片居上）；鼠标静止不误触展开正文
// - State 03: 移动滑过任意选项卡时，该卡片立刻置顶并基于胡克定律真实弹簧滑出，其余选项卡同步向边缘收缩为 25px 窄标签让出视觉焦点

import '../notes/notes-fonts.css';
import '../notes/notePaper.css';
import '../notes/note-voice.css';
import './notes-deck.css';

import {
  ArrowDownToLine,
  ArrowLeftToLine,
  ArrowRightToLine,
  Check,
  Image as ImageIcon,
  Plus,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useEvent } from '@/lib/events';
import { notes } from '@/lib/ipc/workspace';
import { useSettingsStore } from '@/lib/settings';
import type {
  DeckDockHoverPayload,
  KnownAppEntry,
  LogicalRect,
  NoteColor,
  NoteDockEdge,
  NoteDockStyle,
  NoteItem,
  NoteTrigger,
} from '@/lib/types';

import { NoteLivingPreview } from '../notes/NoteLivingPreview';
import { NoteStickerThumb } from '../notes/NoteStickerLayer';
import { normalizeSticker } from '../notes/noteStickers';
import { formatAudioDuration, splitNoteBodyAndAudio } from '../notes/noteAudio';
import { extractNoteImages } from '../notes/noteImages';
import { setNoteTodo } from '../notes/noteTodoActions';
import { parseTodoStats, toggleTodoLine } from '../notes/noteMarkdown';
import { paperStyle } from '../notes/notePaper';
import { playNoteReminderChime } from '../notes/noteSound';
import { formatTabLabel, noteBodySizePx, noteBodyWeight, paletteOf, resolveNoteFont } from '../notes/noteTheme';
import {
  formatCountdownDigits,
  formatOverdueElapsed,
} from '../notes/noteTriggers';

const DECK_WIDTH = 300;
const DECK_BOTTOM_HEIGHT = 276;
const CARD_WIDTH = 240;
const CARD_HEIGHT = 148;
const BOTTOM_CARD_WIDTH = 212;
const BOTTOM_CARD_HEIGHT = 158;
/** State 02 默认放大选项卡基础露边宽度（完整展示 30px 标签条 + 虚线撕纸边 + 约 8–12px 纸面） */
const TAB_EXPANDED_BASE = 37;
/** State 03 某张便签展开时，其余非活跃选项卡向边缘收缩后的精简露边宽度 */
const TAB_CONTRACTED = 25;
/** 未处理提醒 7 秒后退回的安静书签半探头宽度（不发光、不闪烁，像抽出半截的书签） */
const TAB_BOOKMARK_NUDGE = 46;
/** 展开态 SetWindowRgn 边缘交互条宽度（包住 42px 放大标签 + 倾角余量 + 投影） */
const EDGE_STRIP_HIT = 58;
const MAX_VISIBLE_CARDS = 8;
/** macOS 桌面惯性滑行减速率（r = 0.996 / ms） */
const MAC_DECEL = 0.996;
/** 触边扇开后的初始停稳保护窗（ms）：过滤鼠标停靠边缘时的收尾惯性 */
const FAN_ARRIVAL_GRACE_MS = 130;
/** 触发从 State 02 放大选项卡进入 State 03 便签展开所需的有效光标位移（px） */
const FAN_UNLOCK_MOVE_PX = 7;
const EMPTY_TRIGGERS: NoteTrigger[] = [];

type DeckPhase = 'resting' | 'fanned' | 'peeking';

interface CardSpring {
  /** 当前从屏幕边缘探出的逻辑像素（-10 隐藏，25 收缩标签，37–42 放大标签，240/158 完整展开） */
  x: number;
  vx: number;
  /** 当前纸张倾角（deg） */
  rot: number;
  vrot: number;
  /** 当前不透明度（0..1） */
  opacity: number;
  /** 级联触发时间戳（ms），未到时间前保持原位 */
  startAt: number;
  /** 本次目标态对应的弹簧刚度与阻尼 */
  k: number;
  c: number;
}

interface CardTarget {
  id: string;
  x: number;
  rot: number;
  opacity: number;
  k: number;
  c: number;
  delayMs: number;
  launching: boolean;
}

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
  /** 物理位置仍探出超过边缘条（>50px）的卡片集合，用于精确维护 SetWindowRgn 与回收层级 */
  const [extendedIds, setExtendedIds] = useState<string[]>([]);
  const [launchingId, setLaunchingId] = useState<string | null>(null);
  const [dragPull, setDragPull] = useState<{ id: string; outward: number } | null>(null);
  const [dockHover, setDockHover] = useState<DeckDockHoverPayload | null>(null);
  const [pulseColor, setPulseColor] = useState<NoteColor | null>(null);
  const [triggers, setTriggers] = useState<NoteTrigger[]>([]);
  const [knownApps, setKnownApps] = useState<KnownAppEntry[]>([]);
  const [nudge, setNudge] = useState<{ trigger: NoteTrigger; stage: 'full' | 'bookmark' } | null>(null);
  const [tickerNow, setTickerNow] = useState(() => Date.now());
  const nudgeTimerRef = useRef<number | null>(null);
  const nudgeRef = useRef<{ trigger: NoteTrigger; stage: 'full' | 'bookmark' } | null>(null);
  nudgeRef.current = nudge;
  const [viewport, setViewport] = useState(() => ({
    w: document.documentElement.clientWidth || window.innerWidth || DECK_WIDTH,
    h: document.documentElement.clientHeight || window.innerHeight || 900,
  }));
  const [dockRatio, setDockRatio] = useState<number>(() => settings?.notes?.dockYRatio ?? 0.5);
  const [dragging, setDragging] = useState(false);

  const deckStackRef = useRef<HTMLDivElement>(null);
  const itemsRef = useRef<NoteItem[]>(items);
  itemsRef.current = items;
  const cardElsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const contentElsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const springsRef = useRef<Map<string, CardSpring>>(new Map());
  const targetsRef = useRef<CardTarget[]>([]);
  const rafRef = useRef<number | null>(null);
  const lastFrameRef = useRef(0);
  const extendedSetRef = useRef<Set<string>>(new Set());
  const retreatOrderRef = useRef<Map<string, number>>(new Map());
  const retreatSeqRef = useRef(0);
  const cascadeEpochRef = useRef(0);
  const lastAppliedEpochRef = useRef(0);
  const lastPhaseForDelayRef = useRef<DeckPhase>('resting');

  const fanGateRef = useRef<{
    openedAt: number;
    anchorX: number;
    anchorY: number;
    hasAnchor: boolean;
    unlocked: boolean;
  }>({ openedAt: 0, anchorX: 0, anchorY: 0, hasAnchor: false, unlocked: false });

  const collapseTimerRef = useRef<number | null>(null);
  const shrinkRegionTimerRef = useRef<number | null>(null);
  const launchTimerRef = useRef<number | null>(null);
  const pulseTimerRef = useRef<number | null>(null);
  const glideRafRef = useRef<number | null>(null);
  const pillDragRafRef = useRef<number | null>(null);
  const pendingDockRatioRef = useRef<number | null>(null);
  const lastRectsSigRef = useRef('');
  const peekIdRef = useRef<string | null>(null);
  peekIdRef.current = peekId;
  const phaseRef = useRef<DeckPhase>('resting');
  phaseRef.current = phase;
  const edgeRef = useRef<NoteDockEdge>(edge);
  edgeRef.current = edge;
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

  const bodySize = Math.max(13, Math.min(18, noteBodySizePx(settings?.notes?.fontSize) - 2));
  const bodyWeight = noteBodyWeight(settings?.notes?.fontWeight);

  useEffect(() => {
    if (settings?.notes?.dockYRatio != null && !dragging && glideRafRef.current === null) {
      setDockRatio(settings.notes.dockYRatio);
    }
  }, [settings?.notes?.dockYRatio, dragging]);

  const stopSpringLoop = useCallback(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    deckStackRef.current?.classList.remove('is-animating');
  }, []);

  // 切换吸附边缘时彻底重置物理弹簧状态与窗口裁剪签名，杜绝旧朝向残留
  useEffect(() => {
    stopSpringLoop();
    springsRef.current.clear();
    extendedSetRef.current.clear();
    retreatOrderRef.current.clear();
    fanGateRef.current = { openedAt: 0, anchorX: 0, anchorY: 0, hasAnchor: false, unlocked: false };
    setPeekId(null);
    setExtendedIds([]);
    setPhase('resting');
    setCollapsing(false);
    setDockHover(null);
    lastRectsSigRef.current = '';
    const w = document.documentElement.clientWidth || window.innerWidth;
    const h = document.documentElement.clientHeight || window.innerHeight;
    if (w > 40 && h > 40) {
      setViewport({ w, h });
    }
  }, [edge, stopSpringLoop]);

  const listRequest = useRef(0);
  const loadActive = useCallback(() => {
    const request = ++listRequest.current;
    void notes
      .list({ status: 'active' })
      .then((list) => {
        if (request !== listRequest.current) return;
        setItems((previous) => {
          const current = new Map(previous.map((item) => [item.id, item]));
          return list.map((item) => {
            const existing = current.get(item.id);
            return existing && existing.revision > item.revision ? existing : item;
          });
        });
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    loadActive();
    void notes
      .knownApps(false)
      .then((list) => setKnownApps(list))
      .catch(() => undefined);
  }, [loadActive]);

  const patchEcho = useRef<string | null>(null);
  useEvent('notes-patched', ({ noteId, revision }) => {
    patchEcho.current = noteId;
    const item = itemsRef.current.find((entry) => entry.id === noteId);
    if (!item || item.revision >= revision) return;
    void notes.get(noteId).then((updated) => {
      setItems((previous) => previous.map((entry) =>
        entry.id === noteId && entry.revision < updated.revision ? updated : entry,
      ));
    }).catch(loadActive);
  });
  useEvent('notes-changed', (payload) => {
    const patched = patchEcho.current === payload;
    patchEcho.current = null;
    if (patched) return;
    loadActive();
  });

  const loadTriggers = useCallback(() => {
    void notes
      .listTriggers()
      .then((list) => {
        setTriggers(list);
        setNudge((prev) => {
          if (!prev) return null;
          const match = list.find((tr) => tr.id === prev.trigger.id);
          if (!match || match.status !== 'fired') return null;
          return { ...prev, trigger: match };
        });
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    loadTriggers();
  }, [loadTriggers]);

  useEvent('notes-triggers-changed', () => {
    loadTriggers();
  });

  const clearNudgeTimer = useCallback(() => {
    if (nudgeTimerRef.current !== null) {
      window.clearTimeout(nudgeTimerRef.current);
      nudgeTimerRef.current = null;
    }
  }, []);

  const scheduleNudgeBookmark = useCallback(() => {
    clearNudgeTimer();
    nudgeTimerRef.current = window.setTimeout(() => {
      nudgeTimerRef.current = null;
      setNudge((prev) => (prev ? { ...prev, stage: 'bookmark' } : null));
    }, 7000);
  }, [clearNudgeTimer]);

  useEvent('notes-trigger-fired', (payload) => {
    loadTriggers();
    if (payload.target !== 'deck') return;
    if (payload.playSound) {
      playNoteReminderChime();
    }
    setNudge({ trigger: payload.trigger, stage: 'full' });
    scheduleNudgeBookmark();
  });

  useEffect(() => clearNudgeTimer, [clearNudgeTimer]);

  // 分级时钟调度：
  // - 静息且无轻弹时：无活跃倒计时/番茄则 0 定时器唤醒；有倒计时/番茄仅每 3s 刷新 14px 药丸微进度条
  // - 展开或提醒轻弹时：立即对齐当前时刻，有活跃计时/临期/逾期提醒时每秒驱动活字流动
  const hasSecondCountdown = useMemo(
    () =>
      triggers.some(
        (tr) =>
          (tr.kind === 'countdown' || tr.kind === 'pomodoro') &&
          (tr.status === 'armed' || tr.status === 'snoozed') &&
          !tr.paused &&
          tr.fireAtMs !== null,
      ),
    [triggers],
  );
  const hasAnyLiveTimer = useMemo(
    () =>
      hasSecondCountdown ||
      triggers.some(
        (tr) =>
          (tr.kind === 'countdown' || tr.kind === 'pomodoro' || tr.kind === 'clock') &&
          (tr.status === 'armed' || tr.status === 'snoozed' || tr.status === 'fired') &&
          !tr.paused &&
          (tr.fireAtMs !== null || tr.firedAtMs !== null),
      ),
    [hasSecondCountdown, triggers],
  );
  const isDeckVisuallyActive = phase !== 'resting' || Boolean(nudge);

  useEffect(() => {
    if (!hasAnyLiveTimer) return;
    if (!isDeckVisuallyActive) {
      if (!hasSecondCountdown) return;
      const id = window.setInterval(() => setTickerNow(Date.now()), 3000);
      return () => window.clearInterval(id);
    }
    setTickerNow(Date.now());
    const id = window.setInterval(() => setTickerNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [hasAnyLiveTimer, hasSecondCountdown, isDeckVisuallyActive]);

  const countdownByNoteId = useMemo(() => {
    const map = new Map<string, { trigger: NoteTrigger; remainingMs: number; progress: number }>();
    for (const tr of triggers) {
      if (
        (tr.kind !== 'countdown' && tr.kind !== 'pomodoro') ||
        (tr.status !== 'armed' && tr.status !== 'snoozed') ||
        tr.paused ||
        tr.fireAtMs === null
      ) {
        continue;
      }
      const rem = Math.max(0, tr.fireAtMs - tickerNow);
      const total = Math.max(1_000, tr.durationMs ?? rem);
      const prog = Math.max(0.08, Math.min(1, rem / total));
      const existing = map.get(tr.noteId);
      if (!existing || rem < existing.remainingMs) {
        map.set(tr.noteId, { trigger: tr, remainingMs: rem, progress: prog });
      }
    }
    return map;
  }, [tickerNow, triggers]);

  const triggersByNoteId = useMemo(() => {
    const map = new Map<string, NoteTrigger[]>();
    for (const tr of triggers) {
      const list = map.get(tr.noteId);
      if (list) list.push(tr);
      else map.set(tr.noteId, [tr]);
    }
    return map;
  }, [triggers]);

  const overdueNoteIds = useMemo(() => {
    const set = new Set<string>();
    for (const tr of triggers) {
      if (tr.status === 'fired') set.add(tr.noteId);
    }
    return set;
  }, [triggers]);

  const handleToggleTodoById = useCallback(
    (origLineIndex: number, inlineIndex?: number, noteId?: string) => {
      if (!noteId) return;
      const note = itemsRef.current.find((it) => it.id === noteId);
      if (!note) return;
      const nextBody = toggleTodoLine(note.body, origLineIndex, inlineIndex);
      if (nextBody === note.body) return;
      setItems((prev) =>
        prev.map((it) => (it.id === note.id ? { ...it, body: nextBody } : it)),
      );
      void setNoteTodo(note, origLineIndex, inlineIndex).catch(loadActive);
    },
    [loadActive],
  );

  const handleNudgeAction = useCallback(
    (
      triggerId: string,
      action: 'complete' | 'snooze' | 'rearm' | 'dismiss',
      e: React.MouseEvent,
      deltaMs?: number,
    ) => {
      e.preventDefault();
      e.stopPropagation();
      clearNudgeTimer();
      setNudge(null);
      // 「收起」仅收起本次边缘轻弹，不把未勾选完成的定时事项强行标为已忽略，保留纸面「已过 X分」活字提示直到打勾完成
      if (action === 'dismiss') return;
      void notes
        .triggerAction(triggerId, action, deltaMs)
        .then(() => {
          loadTriggers();
          if (action === 'complete') loadActive();
        })
        .catch(() => undefined);
    },
    [clearNudgeTimer, loadActive, loadTriggers],
  );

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
      stopSpringLoop();
      if (launchTimerRef.current !== null) window.clearTimeout(launchTimerRef.current);
      if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
      if (glideRafRef.current !== null) window.cancelAnimationFrame(glideRafRef.current);
      if (pillDragRafRef.current !== null) window.cancelAnimationFrame(pillDragRafRef.current);
    },
    [clearTimers, stopSpringLoop],
  );

  const visibleCards = useMemo(() => items.slice(0, MAX_VISIBLE_CARDS), [items]);
  const pillDashes = useMemo(() => items.slice(0, 10), [items]);

  const cardMetaById = useMemo(() => {
    const map = new Map<
      string,
      {
        pal: ReturnType<typeof paletteOf>;
        tab: ReturnType<typeof formatTabLabel>;
        todo: ReturnType<typeof parseTodoStats>;
        cardImages: ReturnType<typeof extractNoteImages>;
        cardAudios: ReturnType<typeof splitNoteBodyAndAudio>['audios'];
        fontFamily: string;
      }
    >();
    for (const note of visibleCards) {
      map.set(note.id, {
        pal: paletteOf(note.color),
        tab: formatTabLabel(note.title, note.body),
        todo: parseTodoStats(note.body),
        cardImages: extractNoteImages(note.body),
        cardAudios: splitNoteBodyAndAudio(note.body).audios,
        fontFamily: resolveNoteFont(
          note.font,
          settings?.notes?.fontStyle,
          settings?.notes?.customFont,
        ),
      });
    }
    return map;
  }, [visibleCards, settings?.notes?.fontStyle, settings?.notes?.customFont]);

  // 精确计算静息把手、固定叠压牌组与 "+" 按钮位置（State 02 ↔ State 03 全程零纵向/横向跳动）
  const layout = useMemo(() => {
    const dashCount = Math.max(1, pillDashes.length);
    const pillLen = isStack
      ? 48
      : dashCount === 1 && pillDashes.length === 0
        ? 34
        : dashCount * 14 + (dashCount - 1) * 4 + 10;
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
              72,
              Math.min(112, Math.floor((viewport.w - BOTTOM_CARD_WIDTH - 108) / Math.max(1, n - 1))),
            );
      const stackSpan = n === 0 ? 0 : BOTTOM_CARD_WIDTH + (n - 1) * tabStep;
      const totalSpan = stackSpan + 38;
      const deckOffset = Math.round(
        Math.max(16, Math.min(viewport.w - totalSpan - 16, viewport.w * dockRatio - totalSpan / 2)),
      );
      const addBtnOffset =
        n === 0 ? Math.round(pillOffset + pillLen / 2 - 12) : deckOffset + stackSpan + 10;
      return { pillLen, pillOffset, tabStep, stackSpan, deckOffset, addBtnOffset };
    }

    const tabStep =
      n <= 1
        ? 0
        : Math.max(46, Math.min(58, Math.floor((viewport.h - CARD_HEIGHT - 96) / Math.max(1, n - 1))));
    const stackSpan = n === 0 ? 0 : CARD_HEIGHT + (n - 1) * tabStep;
    const totalSpan = stackSpan + 38;
    const deckOffset = Math.round(
      Math.max(16, Math.min(viewport.h - totalSpan - 16, viewport.h * dockRatio - totalSpan / 2)),
    );
    const addBtnOffset =
      n === 0 ? Math.round(pillOffset + pillLen / 2 - 12) : deckOffset + stackSpan + 10;
    return { pillLen, pillOffset, tabStep, stackSpan, deckOffset, addBtnOffset };
  }, [dockRatio, isBottom, isStack, pillDashes.length, viewport.h, viewport.w, visibleCards.length]);

  const applyCardStyle = useCallback((id: string, s: CardSpring, curEdge: NoteDockEdge, launching: boolean) => {
    const el = cardElsRef.current.get(id);
    if (!el) return;
    if (curEdge === 'bottom') {
      const ty = BOTTOM_CARD_HEIGHT - s.x;
      el.style.transform = `translate3d(0, ${ty.toFixed(2)}px, 0) rotate(${s.rot.toFixed(3)}deg)`;
    } else if (curEdge === 'left') {
      const tx = -(CARD_WIDTH - s.x);
      el.style.transform = `translate3d(${tx.toFixed(2)}px, 0, 0) rotate(${s.rot.toFixed(3)}deg)`;
    } else {
      const tx = CARD_WIDTH - s.x;
      el.style.transform = `translate3d(${tx.toFixed(2)}px, 0, 0) rotate(${s.rot.toFixed(3)}deg)`;
    }
    el.style.opacity = launching ? '0' : s.opacity.toFixed(3);

    const contentEl = contentElsRef.current.get(id);
    if (contentEl) {
      const revealStart = curEdge === 'bottom' ? 54 : 62;
      const revealSpan = curEdge === 'bottom' ? 68 : 96;
      const reveal = Math.max(0, Math.min(1, (s.x - revealStart) / revealSpan));
      contentEl.style.opacity = reveal.toFixed(3);
      contentEl.style.visibility = reveal > 0.002 ? 'visible' : 'hidden';
      const slidePx = (1 - reveal) * 6;
      if (curEdge === 'bottom') {
        contentEl.style.transform = `translate3d(0, ${slidePx.toFixed(2)}px, 0)`;
      } else if (curEdge === 'left') {
        contentEl.style.transform = `translate3d(${(-slidePx).toFixed(2)}px, 0, 0)`;
      } else {
        contentEl.style.transform = `translate3d(${slidePx.toFixed(2)}px, 0, 0)`;
      }
    }
  }, []);

  const syncExtendedFromSprings = useCallback(() => {
    const next = new Set<string>();
    for (const target of targetsRef.current) {
      const sp = springsRef.current.get(target.id);
      if (sp && sp.x > 50) {
        next.add(target.id);
      }
    }
    // 已完全收回 50px 以内的卡片清理其回退层级记录，无缝归回自然层叠序
    for (const id of Array.from(retreatOrderRef.current.keys())) {
      if (!next.has(id) && peekIdRef.current !== id) {
        retreatOrderRef.current.delete(id);
      }
    }
    const prev = extendedSetRef.current;
    let changed = next.size !== prev.size;
    if (!changed) {
      for (const id of next) {
        if (!prev.has(id)) {
          changed = true;
          break;
        }
      }
    }
    if (changed) {
      extendedSetRef.current = next;
      setExtendedIds(Array.from(next));
    }
  }, []);

  const ensureSpringLoop = useCallback(() => {
    if (rafRef.current !== null) return;
    deckStackRef.current?.classList.add('is-animating');
    lastFrameRef.current = performance.now();
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

    const tick = (now: number) => {
      const rawDt = Math.min(0.032, Math.max(0.001, (now - lastFrameRef.current) / 1000));
      lastFrameRef.current = now;
      const curEdge = edgeRef.current;
      let anyActive = false;

      for (const target of targetsRef.current) {
        let s = springsRef.current.get(target.id);
        if (!s) {
          s = {
            x: -10,
            vx: 0,
            rot: 0,
            vrot: 0,
            opacity: 0,
            startAt: now + target.delayMs,
            k: target.k,
            c: target.c,
          };
          springsRef.current.set(target.id, s);
        }

        if (reduceMotion) {
          s.x = target.x;
          s.vx = 0;
          s.rot = target.rot;
          s.vrot = 0;
          s.opacity = target.opacity;
          applyCardStyle(target.id, s, curEdge, target.launching);
          continue;
        }

        if (now < s.startAt) {
          anyActive = true;
          applyCardStyle(target.id, s, curEdge, target.launching);
          continue;
        }

        // 8ms 子步长半隐式欧拉积分：保证 60/120/144Hz 与偶发掉帧下弹簧完全稳定、动量连续
        const steps = Math.max(1, Math.ceil(rawDt / 0.008));
        const h = rawDt / steps;
        const rotK = 240;
        const rotC = 23.5;

        for (let i = 0; i < steps; i++) {
          const ax = -target.k * (s.x - target.x) - target.c * s.vx;
          s.vx += ax * h;
          s.x += s.vx * h;

          const arot = -rotK * (s.rot - target.rot) - rotC * s.vrot;
          s.vrot += arot * h;
          s.rot += s.vrot * h;
        }

        // 展开时迅速显形；退场时保持实体随卡片按顺序滑出屏幕边缘，仅在最后 14px 贴边隐去
        if (target.opacity === 0) {
          s.opacity = Math.max(0, Math.min(1, (s.x + 6) / 14));
        } else {
          s.opacity += (target.opacity - s.opacity) * Math.min(1, rawDt * 26);
          if (Math.abs(target.opacity - s.opacity) < 0.008) {
            s.opacity = target.opacity;
          }
        }

        const settled =
          Math.abs(s.x - target.x) < 0.14 &&
          Math.abs(s.vx) < 1.2 &&
          Math.abs(s.rot - target.rot) < 0.015 &&
          Math.abs(s.vrot) < 0.25 &&
          Math.abs(s.opacity - target.opacity) < 0.01;

        if (settled) {
          s.x = target.x;
          s.vx = 0;
          s.rot = target.rot;
          s.vrot = 0;
          s.opacity = target.opacity;
        } else {
          anyActive = true;
        }

        applyCardStyle(target.id, s, curEdge, target.launching);
      }

      syncExtendedFromSprings();

      if (anyActive) {
        rafRef.current = window.requestAnimationFrame(tick);
      } else {
        rafRef.current = null;
        deckStackRef.current?.classList.remove('is-animating');
        if (phaseRef.current === 'resting') {
          if (shrinkRegionTimerRef.current !== null) {
            window.clearTimeout(shrinkRegionTimerRef.current);
            shrinkRegionTimerRef.current = null;
          }
          setCollapsing(false);
        }
      }
    };

    rafRef.current = window.requestAnimationFrame(tick);
  }, [applyCardStyle, syncExtendedFromSprings]);

  // 每次状态 / 悬停 / 拖拽目标变化时更新弹簧目标并唤醒物理求解器
  useLayoutEffect(() => {
    const n = visibleCards.length;
    const now = performance.now();
    const prevPhase = lastPhaseForDelayRef.current;
    const phaseChanged = prevPhase !== phase;
    const isFreshFan = prevPhase === 'resting' && phase !== 'resting';
    const isFreshCollapse = prevPhase !== 'resting' && phase === 'resting';
    if (isFreshFan || isFreshCollapse) {
      cascadeEpochRef.current += 1;
    }
    lastPhaseForDelayRef.current = phase;
    const applyStagger = cascadeEpochRef.current !== lastAppliedEpochRef.current;
    lastAppliedEpochRef.current = cascadeEpochRef.current;
    const collapseStep = n <= 1 ? 0 : Math.min(42, Math.floor(240 / (n - 1)));

    const fullSpan = isBottom ? BOTTOM_CARD_HEIGHT : CARD_WIDTH;
    const nextTargets: CardTarget[] = visibleCards.map((note, idx) => {
      const u = n <= 1 ? 0 : (idx / (n - 1)) * 2 - 1;
      const baseFanRot = isBottom ? u * 1.35 : isLeft ? -u * 1.55 : u * 1.55;
      const activePeekRot = isBottom ? u * 0.65 - 0.85 : isLeft ? 1.45 : -1.45;
      const launching = launchingId === note.id;

      if (phase === 'resting') {
        if (nudge && nudge.trigger.noteId === note.id) {
          if (nudge.stage === 'full') {
            return {
              id: note.id,
              x: fullSpan,
              rot: activePeekRot * 0.85,
              opacity: 1,
              k: 245,
              c: 21.5,
              delayMs: 0,
              launching,
            };
          }
          return {
            id: note.id,
            x: TAB_BOOKMARK_NUDGE,
            rot: isBottom ? -0.6 : isLeft ? 0.9 : -0.9,
            opacity: 1,
            k: 260,
            c: 26,
            delayMs: 0,
            launching,
          };
        }
        return {
          id: note.id,
          x: -10,
          rot: 0,
          opacity: 0,
          k: 340,
          c: 31,
          // 自下而上（底部吸附自右向左）按顺序级联退场，与入场 45ms 自上而下精准镜像
          delayMs: applyStagger && isFreshCollapse ? (n - 1 - idx) * collapseStep : 0,
          launching,
        };
      }

      if (phase === 'peeking' && peekId) {
        if (note.id === peekId) {
          const pull = dragPull?.id === note.id ? dragPull.outward : 0;
          return {
            id: note.id,
            x: fullSpan + pull,
            rot: activePeekRot,
            opacity: 1,
            k: pull > 0 ? 900 : 275,
            c: pull > 0 ? 56 : 24.5,
            delayMs: 0,
            launching,
          };
        }
        // State 03：某张便签展开后，其余选项卡自然向边缘收缩为 25px 窄标签
        return {
          id: note.id,
          x: TAB_CONTRACTED,
          rot: baseFanRot * 0.72,
          opacity: 1,
          k: 330,
          c: 30,
          delayMs: 0,
          launching,
        };
      }

      // State 02：默认放大形态的选项卡（~37–42px，露出虚线撕纸边与放射状手叠倾角）
      const pull = dragPull?.id === note.id ? dragPull.outward : 0;
      const expandedTab = TAB_EXPANDED_BASE + Math.min(5, idx * 1.35);
      return {
        id: note.id,
        x: expandedTab + pull,
        rot: baseFanRot,
        opacity: 1,
        k: pull > 0 ? 900 : 310,
        c: pull > 0 ? 56 : 26,
        delayMs: applyStagger && isFreshFan ? idx * 45 : 0,
        launching,
      };
    });

    targetsRef.current = nextTargets;

    // 清理已移除卡片的旧弹簧，给新出现/需要级联的卡片写入延迟时间戳
    const aliveIds = new Set(nextTargets.map((t) => t.id));
    for (const id of Array.from(springsRef.current.keys())) {
      if (!aliveIds.has(id)) {
        springsRef.current.delete(id);
      }
    }
    for (const target of nextTargets) {
      let s = springsRef.current.get(target.id);
      if (!s) {
        s = {
          x: -10,
          vx: 0,
          rot: 0,
          vrot: 0,
          opacity: 0,
          startAt: now + target.delayMs,
          k: target.k,
          c: target.c,
        };
        springsRef.current.set(target.id, s);
        applyCardStyle(target.id, s, edge, target.launching);
      } else {
        s.k = target.k;
        s.c = target.c;
        // 仅在阶段真正切换时更新级联延迟，避免中途 extendedIds 等重渲染意外抹掉在途退场/入场队列
        if (phaseChanged) {
          if (applyStagger && (isFreshFan || isFreshCollapse)) {
            s.startAt = now + target.delayMs;
          } else if (now < s.startAt) {
            s.startAt = now;
          }
        }
      }
    }

    ensureSpringLoop();
  }, [applyCardStyle, dragPull, edge, ensureSpringLoop, isBottom, isLeft, launchingId, nudge, peekId, phase, visibleCards]);

  const startCollapseNow = useCallback(() => {
    fanGateRef.current = { openedAt: 0, anchorX: 0, anchorY: 0, hasAnchor: false, unlocked: false };
    setPeekId(null);
    setPhase('resting');
    setCollapsing(true);
    const n = targetsRef.current.length;
    const step = n <= 1 ? 0 : Math.min(42, Math.floor(240 / (n - 1)));
    const maxHoldMs = Math.max(300, Math.max(0, n - 1) * step + 280);
    if (shrinkRegionTimerRef.current !== null) window.clearTimeout(shrinkRegionTimerRef.current);
    shrinkRegionTimerRef.current = window.setTimeout(() => {
      shrinkRegionTimerRef.current = null;
      setCollapsing(false);
    }, maxHoldMs);
  }, []);

  const openFan = useCallback((cursorX?: number, cursorY?: number) => {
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
      fanGateRef.current = {
        openedAt: performance.now(),
        anchorX: cursorX ?? 0,
        anchorY: cursorY ?? 0,
        hasAnchor: typeof cursorX === 'number' && typeof cursorY === 'number',
        unlocked: false,
      };
      setPeekId(null);
      setPhase('fanned');
    }
  }, []);

  const scheduleCollapse = useCallback(() => {
    if (dragRef.current?.moved || cardGestureRef.current) return;
    const wasPeeking = phaseRef.current === 'peeking' || peekIdRef.current !== null;
    setPeekId((cur) => {
      if (cur) {
        retreatSeqRef.current += 1;
        retreatOrderRef.current.set(cur, retreatSeqRef.current);
      }
      return null;
    });
    if (phaseRef.current === 'peeking') {
      setPhase('fanned');
    }
    if (collapseTimerRef.current !== null) window.clearTimeout(collapseTimerRef.current);
    collapseTimerRef.current = window.setTimeout(
      () => {
        collapseTimerRef.current = null;
        startCollapseNow();
      },
      wasPeeking ? 120 : 50,
    );
  }, [startCollapseNow]);

  useEvent('notes-deck-hover', (payload) => {
    if (dragRef.current?.moved || cardGestureRef.current) return;
    if (payload.inside) {
      openFan(payload.x, payload.y);
    } else {
      scheduleCollapse();
    }
  });

  useEvent('notes-deck-dock-hover', (payload) => {
    if (payload.active) {
      clearTimers();
      fanGateRef.current = { openedAt: 0, anchorX: 0, anchorY: 0, hasAnchor: false, unlocked: false };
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

  const isExpanded = phase !== 'resting';
  const peekIdx = phase === 'peeking' && peekId ? visibleCards.findIndex((c) => c.id === peekId) : -1;

  // 静息 800ms 防抖交棒给 Windows 原生分层药丸（零 WebView2 驻留，拖动/惯性滑行期间重置计时）
  const isFullyResting =
    phase === 'resting' &&
    !collapsing &&
    !dragging &&
    !dockHover?.active &&
    !nudge &&
    !pulseColor &&
    extendedIds.length === 0;
  const restingSignaledRef = useRef(false);
  useEffect(() => {
    if (!isFullyResting) {
      if (restingSignaledRef.current) {
        restingSignaledRef.current = false;
        void notes.setDeckResting(false).catch(() => undefined);
      }
      return;
    }
    const timer = window.setTimeout(() => {
      restingSignaledRef.current = true;
      void notes.setDeckResting(true).catch(() => undefined);
    }, 800);
    return () => {
      window.clearTimeout(timer);
    };
  }, [isFullyResting, dockRatio]);

  // 同步精确多矩形 SetWindowRgn：
  // - 静息态仅开放 22/28px 药丸区域（其余 100% 内核级点击穿透）
  // - 展开态开放 58px 边缘标签条（包住 State 02 放大标签与 '+'）+ 当前展开卡片与所有物理上尚未完全收回的卡片
  // - 切边窗口尚未完成原生 resize 前跳过上报，彻底杜绝旧朝向坐标把底部/左侧牌组裁空
  useLayoutEffect(() => {
    const viewportMatchesEdge = isBottom
      ? viewport.w > 380 && viewport.h <= 380
      : viewport.w <= 380 && viewport.h > 380;
    if (!viewportMatchesEdge) return;

    const rects: LogicalRect[] = [];
    const restingThickness = isStack ? 28 : 22;
    const activeSet = new Set<string>();
    if (peekId) activeSet.add(peekId);
    if (nudge && nudge.stage === 'full') activeSet.add(nudge.trigger.noteId);
    for (const eid of extendedIds) activeSet.add(eid);
    const hasBookmarkNudge = Boolean(nudge && nudge.stage === 'bookmark');

    if (isBottom) {
      const h = viewport.h || DECK_BOTTOM_HEIGHT;
      if (phase === 'resting' && !collapsing && activeSet.size === 0 && !hasBookmarkNudge) {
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
            layout.pillOffset - 12,
            visibleCards.length > 0 ? layout.deckOffset - 18 : layout.addBtnOffset - 14,
          ),
        );
        const right = Math.min(
          viewport.w,
          Math.max(layout.pillOffset + layout.pillLen + 12, layout.addBtnOffset + 44),
        );
        rects.push({
          x: left,
          y: Math.max(0, h - EDGE_STRIP_HIT),
          width: Math.max(58, right - left),
          height: EDGE_STRIP_HIT,
        });
        for (const cid of activeSet) {
          const idx = visibleCards.findIndex((c) => c.id === cid);
          if (idx >= 0) {
            const x = Math.max(0, layout.deckOffset + idx * layout.tabStep - 22);
            rects.push({
              x,
              y: Math.max(0, h - BOTTOM_CARD_HEIGHT - 36),
              width: BOTTOM_CARD_WIDTH + 44,
              height: BOTTOM_CARD_HEIGHT + 36,
            });
          }
        }
      }
    } else {
      const w = viewport.w || DECK_WIDTH;
      if (phase === 'resting' && !collapsing && activeSet.size === 0 && !hasBookmarkNudge) {
        rects.push({
          x: isLeft ? 0 : w - restingThickness,
          y: Math.max(0, layout.pillOffset - 12),
          width: restingThickness,
          height: layout.pillLen + 24,
        });
      } else {
        const top = Math.max(
          0,
          Math.min(
            layout.pillOffset - 12,
            visibleCards.length > 0 ? layout.deckOffset - 18 : layout.addBtnOffset - 14,
          ),
        );
        const bottom = Math.min(
          viewport.h,
          Math.max(layout.pillOffset + layout.pillLen + 12, layout.addBtnOffset + 44),
        );
        rects.push({
          x: isLeft ? 0 : w - EDGE_STRIP_HIT,
          y: top,
          width: EDGE_STRIP_HIT,
          height: Math.max(58, bottom - top),
        });
        for (const cid of activeSet) {
          const idx = visibleCards.findIndex((c) => c.id === cid);
          if (idx >= 0) {
            const y = Math.max(0, layout.deckOffset + idx * layout.tabStep - 22);
            rects.push({
              x: isLeft ? 0 : Math.max(0, w - CARD_WIDTH - 38),
              y,
              width: CARD_WIDTH + 38,
              height: CARD_HEIGHT + 44,
            });
          }
        }
      }
    }

    const sig = `${edge}|${viewport.w}x${viewport.h}|${rects
      .map((r) => `${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.width)},${Math.round(r.height)}`)
      .join(';')}`;
    if (sig === lastRectsSigRef.current) return;
    lastRectsSigRef.current = sig;
    void notes.setDeckRects(rects).catch(() => undefined);
  }, [collapsing, edge, extendedIds, isBottom, isLeft, isStack, layout, nudge, peekId, phase, viewport.h, viewport.w, visibleCards]);

  const markLaunching = useCallback((id: string) => {
    setLaunchingId(id);
    if (launchTimerRef.current !== null) window.clearTimeout(launchTimerRef.current);
    launchTimerRef.current = window.setTimeout(() => {
      launchTimerRef.current = null;
      setLaunchingId(null);
    }, 280);
  }, []);

  const activatePeek = useCallback((id: string) => {
    if (collapseTimerRef.current !== null) {
      window.clearTimeout(collapseTimerRef.current);
      collapseTimerRef.current = null;
    }
    if (shrinkRegionTimerRef.current !== null) {
      window.clearTimeout(shrinkRegionTimerRef.current);
      shrinkRegionTimerRef.current = null;
    }
    setCollapsing(false);
    if (peekIdRef.current === id && phaseRef.current === 'peeking') {
      return;
    }
    setPeekId((prev) => {
      if (prev && prev !== id) {
        retreatSeqRef.current += 1;
        retreatOrderRef.current.set(prev, retreatSeqRef.current);
      }
      retreatOrderRef.current.delete(id);
      return id;
    });
    setPhase('peeking');
  }, []);

  const tryUnlockAndPeek = useCallback(
    (id: string, clientX: number, clientY: number) => {
      if (cardGestureRef.current || phaseRef.current === 'resting') return;
      if (collapseTimerRef.current !== null) {
        window.clearTimeout(collapseTimerRef.current);
        collapseTimerRef.current = null;
      }
      if (shrinkRegionTimerRef.current !== null) {
        window.clearTimeout(shrinkRegionTimerRef.current);
        shrinkRegionTimerRef.current = null;
      }
      setCollapsing(false);

      const gate = fanGateRef.current;
      if (gate.unlocked) {
        activatePeek(id);
        return;
      }
      const now = performance.now();
      const elapsed = now - gate.openedAt;
      if (!gate.hasAnchor || elapsed < FAN_ARRIVAL_GRACE_MS) {
        gate.anchorX = clientX;
        gate.anchorY = clientY;
        gate.hasAnchor = true;
        return;
      }
      // 鼠标触边后真正移动（>=7px）才从「放大形态选项卡」进入「展开便签预览」
      const moved = Math.hypot(clientX - gate.anchorX, clientY - gate.anchorY);
      if (moved >= FAN_UNLOCK_MOVE_PX) {
        gate.unlocked = true;
        activatePeek(id);
      }
    },
    [activatePeek],
  );

  // 窗口意外失焦（如 Alt+Tab / UAC）时立即清空手势锁，避免卡片卡在拖拽态
  useEffect(() => {
    const onBlur = () => {
      if (cardGestureRef.current) {
        cardGestureRef.current = null;
        setDragPull(null);
      }
      if (dragRef.current) {
        dragRef.current = null;
        if (pillDragRafRef.current !== null) {
          window.cancelAnimationFrame(pillDragRafRef.current);
          pillDragRafRef.current = null;
        }
        pendingDockRatioRef.current = null;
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
      if (!g) {
        tryUnlockAndPeek(id, e.clientX, e.clientY);
        return;
      }
      if (g.id !== id || g.tornOff) return;
      if ((e.buttons & 1) === 0) {
        cardGestureRef.current = null;
        setDragPull(null);
        return;
      }
      const dx = e.clientX - g.startX;
      const dy = e.clientY - g.startY;
      const dist = Math.hypot(dx, dy);

      // 离边拖拽分量（右边缘向左为正，左边缘向右为正，底边缘向上为正）
      const outward = isBottom ? -dy : isLeft ? dx : -dx;
      if (outward > 3) {
        setDragPull({ id, outward: Math.min(22, outward * 0.48) });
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
    [clearTimers, isBottom, isLeft, markLaunching, startCollapseNow, tryUnlockAndPeek],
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
        dockRatioRef.current = next;
        pendingDockRatioRef.current = next;
        if (pillDragRafRef.current === null) {
          pillDragRafRef.current = window.requestAnimationFrame(() => {
            pillDragRafRef.current = null;
            if (pendingDockRatioRef.current !== null) {
              setDockRatio(pendingDockRatioRef.current);
            }
          });
        }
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
      if (pillDragRafRef.current !== null) {
        window.cancelAnimationFrame(pillDragRafRef.current);
        pillDragRafRef.current = null;
      }
      if (pendingDockRatioRef.current !== null) {
        setDockRatio(pendingDockRatioRef.current);
        pendingDockRatioRef.current = null;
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
      {/* State 01: 静息把手（Dots 细药丸 / Stack 叠层便签栈；等退场级联完全收完后再顺滑显现） */}
      {isStack ? (
        <div
          className={`hmn-stack-dock${isExpanded || collapsing || dockHover?.active || nudge ? ' is-hidden' : ''}${
            dragging ? ' is-dragging' : ''
          }${pulseColor ? ' is-pulsing' : ''}`}
          style={
            {
              top: isBottom ? undefined : layout.pillOffset,
              left: isBottom ? layout.pillOffset : undefined,
              '--pulse-color': pulseAccent,
            } as React.CSSProperties
          }
          aria-label={t('notes.deckTooltip')}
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
          className={`hmn-pill${isExpanded || collapsing || dockHover?.active || nudge ? ' is-hidden' : ''}${
            dragging ? ' is-dragging' : ''
          }${pulseColor ? ' is-pulsing' : ''}`}
          style={
            {
              top: isBottom ? undefined : layout.pillOffset,
              left: isBottom ? layout.pillOffset : undefined,
              '--pulse-color': pulseAccent,
            } as React.CSSProperties
          }
          aria-label={t('notes.deckTooltip')}
          onPointerDown={handlePillPointerDown}
          onPointerMove={handlePillPointerMove}
          onPointerUp={handlePillPointerUp}
          onContextMenu={handleOpenManager}
        >
          {pillDashes.length === 0 ? (
            <span className="hmn-pill__dash hmn-pill__dash--empty" />
          ) : (
            pillDashes.map((note) => {
              const liveCd = countdownByNoteId.get(note.id);
              const isOverdue = overdueNoteIds.has(note.id);
              return (
                <span
                  key={note.id}
                  className={`hmn-pill__dash${note.pinned ? ' is-pinned' : ''}${
                    liveCd ? ' has-timer' : ''
                  }${isOverdue ? ' has-overdue' : ''}`}
                  style={
                    {
                      backgroundColor: paletteOf(note.color).bg,
                      '--dash-prog': liveCd ? liveCd.progress.toFixed(3) : undefined,
                    } as React.CSSProperties
                  }
                />
              );
            })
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

      {/* State 02 & 03: 胡克定律弹簧驱动的放射状叠压选项卡 & 置顶滑出卡片 */}
      <div
        ref={deckStackRef}
        className={`hmn-deck-stack${
          phase === 'resting' && !collapsing && !nudge && extendedIds.length === 0
            ? ' is-resting-idle'
            : ''
        }`}
      >
        {visibleCards.map((note, idx) => {
          const meta = cardMetaById.get(note.id);
          const pal = meta?.pal ?? paletteOf(note.color);
          const tab = meta?.tab ?? formatTabLabel(note.title, note.body);
          const todo = meta?.todo ?? parseTodoStats(note.body);
          const cardImages = meta?.cardImages ?? [];
          const cardAudios = meta?.cardAudios ?? [];
          const cardFontFamily =
            meta?.fontFamily ??
            resolveNoteFont(note.font, settings?.notes?.fontStyle, settings?.notes?.customFont);
          const noteTriggers = triggersByNoteId.get(note.id) ?? EMPTY_TRIGGERS;
          const isNudged = nudge?.trigger.noteId === note.id;
          const isPeeked = (phase === 'peeking' && peekId === note.id) || (isNudged && nudge.stage === 'full');
          const liveCd = countdownByNoteId.get(note.id);
          const retreatRank = retreatOrderRef.current.get(note.id);
          // 1:1 复刻真实手叠牌组层级：
          // - State 02 默认态：最下方（底部模式最右侧）卡片在最上层（10 + idx）
          // - State 03 展开态：当前展开卡片置顶（60），其余卡片按距展开卡的距离双向递减（50 - |idx - peekIdx|），
          //   展开卡上方的露出顶边、下方的露出底边，保证中间任意卡片绝不会被上下两张夹没消失；
          // - 刚刚收回中的旧卡片在未回到 50px 内前暂留 52..58 层，在新展开卡下方顺滑归位
          const zIndex = isPeeked || isNudged
            ? 60
            : retreatRank !== undefined && extendedIds.includes(note.id)
              ? 52 + (retreatRank % 7)
              : peekIdx >= 0
                ? 50 - Math.abs(idx - peekIdx)
                : 10 + idx;
          const pos = layout.deckOffset + idx * layout.tabStep;

          return (
            <div
              key={note.id}
              ref={(el) => {
                if (el) {
                  cardElsRef.current.set(note.id, el);
                  const sp = springsRef.current.get(note.id);
                  if (sp) applyCardStyle(note.id, sp, edge, launchingId === note.id);
                } else {
                  cardElsRef.current.delete(note.id);
                }
              }}
              role="button"
              tabIndex={-1}
              className={`hmn-card${isExpanded || isNudged ? ' is-interactive' : ''}${
                isPeeked ? ' is-peeked' : ''
              }${isNudged ? ' is-nudged' : ''}${launchingId === note.id ? ' is-launching' : ''}`}
              style={{
                top: isBottom ? undefined : pos,
                left: isBottom ? pos : undefined,
                zIndex,
                ...paperStyle(note, bodySize),
              }}
              onPointerEnter={(e) => {
                if (isNudged) {
                  clearNudgeTimer();
                  if (nudge?.stage === 'bookmark') {
                    setNudge((prev) => (prev ? { ...prev, stage: 'full' } : null));
                  }
                }
                if (phaseRef.current !== 'resting') {
                  tryUnlockAndPeek(note.id, e.clientX, e.clientY);
                }
              }}
              onPointerLeave={() => {
                if (isNudged && phaseRef.current === 'resting') {
                  scheduleNudgeBookmark();
                }
              }}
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
              <div
                ref={(el) => {
                  if (el) {
                    contentElsRef.current.set(note.id, el);
                  } else {
                    contentElsRef.current.delete(note.id);
                  }
                }}
                className="hmn-card__content"
              >
                {isPeeked && normalizeSticker(note.appearance?.sticker) && (
                  <span className="hmn-mini-sticker" aria-hidden="true">
                    <NoteStickerThumb
                      source={note.appearance!.sticker!.source}
                      assetId={note.appearance!.sticker!.assetId}
                      frame={note.appearance!.sticker!.frame}
                      size={24}
                      outline={note.appearance!.sticker!.outline}
                    />
                  </span>
                )}
                <div className="hmn-card__head">
                  <div className="hmn-card__title" style={{ color: pal.ink }}>
                    {note.title.trim() || t('notes.untitled')}
                  </div>
                  <div className="hmn-card__head-right">
                    {liveCd && (
                      <span className="hmn-card__live-ink" style={{ color: pal.tabInk }}>
                        {formatCountdownDigits(liveCd.remainingMs)}
                      </span>
                    )}
                    {todo.total > 0 && (
                      <span className="hmn-card__todo-badge" style={{ color: pal.tabInk }}>
                        {todo.done}/{todo.total}
                      </span>
                    )}
                    {cardImages.length > 0 && (
                      <span
                        className="hmn-card__photo-badge"
                        style={{ color: pal.tabInk }}
                        aria-label={`含 ${cardImages.length} 张图片`}
                      >
                        <ImageIcon size={10} strokeWidth={2.2} aria-hidden="true" />
                        {cardImages.length > 1 && <span>{cardImages.length}</span>}
                      </span>
                    )}
                    <button
                      type="button"
                      className="hmn-card__done-btn"
                      data-tip={t('notes.markComplete')}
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
                    fontFamily: cardFontFamily,
                    fontSize: bodySize,
                    fontWeight: bodyWeight,
                    color: pal.ink,
                  }}
                >
                  {isNudged && nudge ? (
                    <div className="hmn-card__nudge-line">
                      <span>{nudge.trigger.linePreview || nudge.trigger.rawToken}</span>
                      <span className="hmn-card__nudge-tag" style={{ color: pal.tabInk }}>
                        {nudge.trigger.kind === 'app'
                          ? `${nudge.trigger.appLabel ?? ''} · 已打开`
                          : formatOverdueElapsed(
                              nudge.trigger.firedAtMs ?? nudge.trigger.fireAtMs ?? tickerNow,
                              tickerNow,
                            )}
                      </span>
                    </div>
                  ) : (
                    <div className="hmn-card__body-text">
                      <NoteLivingPreview
                        noteId={note.id}
                        body={note.body}
                        triggers={noteTriggers}
                        knownApps={knownApps}
                        nowMs={noteTriggers.length > 0 ? tickerNow : 0}
                        emptyPlaceholder={
                          cardAudios.length > 0
                            ? undefined
                            : cardImages.length > 0
                              ? `含 ${cardImages.length} 张图片 · 点开查看`
                              : t('notes.emptyBody')
                        }
                        emptyColor={pal.mutedInk}
                        onToggleTodo={handleToggleTodoById}
                      />
                      {cardAudios.length > 0 && (
                        <>
                          <div className="hmn-deck-voice-chip" aria-label="语音记录">
                            <span className="hmn-deck-voice-chip__bars" aria-hidden="true">
                              {cardAudios[0]!.peaks.slice(0, 7).map((p, bi) => (
                                <span key={bi} style={{ height: `${Math.max(24, p)}%` }} />
                              ))}
                            </span>
                            <span>
                              {formatAudioDuration(cardAudios[0]!.durationSec)}
                              {cardAudios.length > 1 ? ` ×${cardAudios.length}` : ''}
                            </span>
                          </div>
                          {cardAudios[0]!.transcript.trim().length > 0 && (
                            <p className="hmn-deck-voice-snippet">{cardAudios[0]!.transcript}</p>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </div>
                {isNudged && nudge && (
                  <div
                    className="hmn-card__nudge-ops"
                    onPointerDown={(e) => e.stopPropagation()}
                  >
                    <button
                      type="button"
                      className="hmn-card__nudge-btn is-primary"
                      onClick={(e) => handleNudgeAction(nudge.trigger.id, 'complete', e)}
                    >
                      完成
                    </button>
                    <span className="hmn-card__nudge-sep" aria-hidden="true">·</span>
                    {nudge.trigger.kind === 'app' ? (
                      <button
                        type="button"
                        className="hmn-card__nudge-btn"
                        onClick={(e) => handleNudgeAction(nudge.trigger.id, 'rearm', e)}
                      >
                        下次再说
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="hmn-card__nudge-btn"
                        onClick={(e) => handleNudgeAction(nudge.trigger.id, 'snooze', e, 5 * 60 * 1000)}
                      >
                        +5m
                      </button>
                    )}
                    <span className="hmn-card__nudge-sep" aria-hidden="true">·</span>
                    <button
                      type="button"
                      className="hmn-card__nudge-btn"
                      onClick={(e) => handleNudgeAction(nudge.trigger.id, 'dismiss', e)}
                    >
                      收起
                    </button>
                  </div>
                )}
              </div>
            </div>
          );
        })}

        {/* 24×24px 磨砂白圆形 "+" 新建按钮（全程坐标稳定零跳动，悬停平滑收起展开卡片并恢复放大选项卡） */}
        <button
          type="button"
          className={`hmn-add-btn${isExpanded ? ' is-visible' : ''}`}
          style={{
            top: isBottom ? undefined : layout.addBtnOffset,
            left: isBottom ? layout.addBtnOffset : undefined,
            zIndex: 70,
          }}
          aria-label={t('notes.newNote')}
          onPointerEnter={(e) => {
            if (collapseTimerRef.current !== null) {
              window.clearTimeout(collapseTimerRef.current);
              collapseTimerRef.current = null;
            }
            if (shrinkRegionTimerRef.current !== null) {
              window.clearTimeout(shrinkRegionTimerRef.current);
              shrinkRegionTimerRef.current = null;
            }
            setCollapsing(false);
            if (peekIdRef.current) {
              retreatSeqRef.current += 1;
              retreatOrderRef.current.set(peekIdRef.current, retreatSeqRef.current);
              setPeekId(null);
              setPhase('fanned');
              // 重新以当前位置作为锚点，滑回选项卡前保持 State 02 放大选项卡态
              fanGateRef.current = {
                openedAt: 0,
                anchorX: e.clientX,
                anchorY: e.clientY,
                hasAnchor: true,
                unlocked: false,
              };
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
