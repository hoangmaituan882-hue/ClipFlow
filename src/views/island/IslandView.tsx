// 屏幕顶部「灵动岛」。
//
// 岛体形态、弹簧参数与窗口裁剪方案移植自 Bloom（https://github.com/little-systems/bloom ，GPL-3.0）；
// 统一顶栏图标导航、同页 2 行歌词展宽、封面共享飞行、两段式待办月历、双卡轻组件、
// 三槽语境化文件工作台、Liquid Glass 材质、脱离式 AI 问答/速算/翻译与一键语音速记全面融合。

import './island.css';
import './living-icons.css';

import { getCurrentWebview } from '@tauri-apps/api/webview';
import { AnimatePresence, LayoutGroup, motion, useReducedMotion, type Variants } from 'framer-motion';
import {
  Activity,
  CalendarCheck2,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  ClipboardList,
  CloudSun,
  Hourglass,
  Keyboard,
  LayoutGrid,
  Mic,
  Music2,
  Pin,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  Timer,
} from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useEvent } from '@/lib/events';
import { capture } from '@/lib/ipc/capture';
import { clipboard } from '@/lib/ipc/clipboard';
import { focus as focusIpc } from '@/lib/ipc/focus';
import { screenRecord } from '@/lib/ipc/screenRecord';
import { system } from '@/lib/ipc/system';
import { inputStats, island, notes } from '@/lib/ipc/workspace';
import { isMac } from '@/lib/platform';
import { useSettingsStore } from '@/lib/settings';
import type {
  CaptureIntent,
  ClipItem,
  FocusTimerSnapshot,
  InputReport,
  InputStatsTick,
  IslandCollapsedMode,
  IslandScreenTimePayload,
  IslandTickerTimersPriority,
  NoteItem,
  NoteTrigger,
  WeatherCity,
  WeatherUnit,
} from '@/lib/types';

import { resetAudioLevel } from './audioLevelStore';
import { useIslandBanners } from './hooks/useIslandBanners';
import { useIslandFocusTimers } from './hooks/useIslandFocusTimers';
import { useIslandMedia } from './hooks/useIslandMedia';
import { useIslandSystemTelemetry } from './hooks/useIslandSystemTelemetry';
import { useIslandTasksAndRecording } from './hooks/useIslandTasksAndRecording';
import { useIslandWeather } from './hooks/useIslandWeather';
import type { AskAttachedFile, AskOverlayMode } from './IslandAskPanel';
import {
  bannerShape,
  COLLAPSED_SHAPE as COLLAPSED,
  FOCUS_MULTI_SHAPE,
  loadCustomSizes,
  PANEL_SHAPES as PANEL,
  PEEK_SHAPE as PEEK,
  saveCustomSizes,
  VOICE_SHAPE,
  WEATHER_SHAPES,
  type IslandShape as Shape,
} from './islandBannerState';
import type { ControlsSubView } from './IslandControlsPanel';
import {
  activeLyricIndex,
  adaptiveLyricPillWidth,
  clampPanelSize,
  computeAdaptiveScale,
  countPendingNoteTodos,
  extrapolatePositionMs,
  formatClock,
  ISLAND_WIDGETS,
  nextEvent,
  selectActivities,
  shouldYieldWheel,
  toggleNoteTodoLine,
  triggersToEvents,
  yearProgress,
  type ActivityKind,
  type FocusState,
  type IslandEvent,
  type IslandPanelId,
  type IslandSizeDelta,
  type IslandTodoItem,
  type IslandWidgetId,
} from './islandData';
import type { DropZoneKind, ShelfFileItem } from './IslandExtraWidgets';
import { IslandHeroMorph } from './IslandHeroMorph';
import { ASK_DETACH_SPRING, CLOSE_SPRING, OPEN_SPRING, peekDelay } from './islandMotion';
import {
  BannerContent,
  OrbitBubble,
  OrbitGooPair,
  type OrbitExitMode,
  type OrbitMotionCtx,
} from './IslandLive';
import { IslandSurface } from './IslandSurface';
import {
  buildTickerSlots,
  normalizeTickerItems,
  resolveTickerSlot,
  stepTickerKey,
  type NotchTickerSlot,
} from './islandTickerModel';
import type { WeatherCardSize } from './IslandWeatherPanel';
import { CompactRow, PeekCard } from './IslandWidgets';
import { createRegionSender, islandBubbleBoxes, islandPillBox, type RegionRect } from './regionSender';
import { toolbarClock, toolbarDate, toolbarTop, type ToolbarPanel } from './toolbarLayout';

// 24h 常驻灵动岛内存瘦身：折叠态 / 微卡 / 临时横幅保持同步首帧渲染，所有展开态重型面板按需懒加载，
// 用户未点开时不解析 JS / CSS 也不占 V8 常驻堆内存。
const IslandAskPanel = lazy(() => import('./IslandAskPanel').then((m) => ({ default: m.IslandAskPanel })));
const BentoPanel = lazy(() => import('./IslandBentoPanel').then((m) => ({ default: m.BentoPanel })));
const IslandControlsPanel = lazy(() =>
  import('./IslandControlsPanel').then((m) => ({ default: m.IslandControlsPanel })),
);
const ShelfPanel = lazy(() => import('./IslandExtraWidgets').then((m) => ({ default: m.ShelfPanel })));
const IslandFocusPanel = lazy(() => import('./IslandFocusPanel').then((m) => ({ default: m.IslandFocusPanel })));
const MediaPanel = lazy(() => import('./IslandMediaPanel').then((m) => ({ default: m.MediaPanel })));
const IslandScreenTimePanel = lazy(() =>
  import('./IslandScreenTimePanel').then((m) => ({ default: m.IslandScreenTimePanel })),
);
const YearPanel = lazy(() => import('./IslandSecondaryPanels').then((m) => ({ default: m.YearPanel })));
const InputPanel = lazy(() => import('./IslandSecondaryPanels').then((m) => ({ default: m.InputPanel })));
const SystemPanel = lazy(() => import('./IslandSystemPanel').then((m) => ({ default: m.SystemPanel })));
const IslandToolbar = lazy(() => import('./IslandToolbar').then((m) => ({ default: m.IslandToolbar })));
const LazyIslandCollectorBanner = lazy(() =>
  import('./IslandCollectorBanner').then((m) => ({ default: m.IslandCollectorBanner })),
);

function triggerReminderChime() {
  void import('@/views/notes/noteSound')
    .then((m) => m.playNoteReminderChime())
    .catch(() => undefined);
}

const TodoCalendarPanel = lazy(() =>
  import('./IslandTodoCalendar').then((m) => ({ default: m.TodoCalendarPanel })),
);
const IslandVoiceBar = lazy(() => import('./IslandVoiceBar').then((m) => ({ default: m.IslandVoiceBar })));
const IslandWeatherPanel = lazy(() =>
  import('./IslandWeatherPanel').then((m) => ({ default: m.IslandWeatherPanel })),
);

type Mode = 'collapsed' | 'peek' | 'expanded';

type ResizeEdge = 'w' | 'e' | 's' | 'sw' | 'se';

function PanelTabIcon({ id }: { id: IslandPanelId }) {
  switch (id) {
    case 'media':
      return <Music2 size={12} strokeWidth={2.2} />;
    case 'calendar':
      return <CalendarCheck2 size={12} strokeWidth={2.2} />;
    case 'weather':
      return <CloudSun size={12} strokeWidth={2.2} />;
    case 'controls':
      return <SlidersHorizontal size={12} strokeWidth={2.2} />;
    case 'screentime':
      return <Hourglass size={12} strokeWidth={2.2} />;
    case 'bento':
      return <LayoutGrid size={12} strokeWidth={2.2} />;
    case 'shelf':
      return <ClipboardList size={12} strokeWidth={2.2} />;
    case 'focus':
      return <Timer size={12} strokeWidth={2.2} />;
    case 'system':
      return <Activity size={12} strokeWidth={2.2} />;
    case 'year':
      return <CalendarDays size={12} strokeWidth={2.2} />;
    case 'input':
      return <Keyboard size={12} strokeWidth={2.2} />;
  }
}

/** 内容切换变体：横向切页带空间方向感；纵向开合清晰利落，去掉模糊滤镜与多余延迟避免遮挡/洗暗常驻英雄层 */
const panelVariants: Variants = {
  initial: (dir: number) => ({
    opacity: 0,
    x: dir * 18,
    y: dir === 0 ? -3 : 0,
    scale: dir === 0 ? 0.985 : 0.99,
  }),
  animate: {
    opacity: 1,
    x: 0,
    y: 0,
    scale: 1,
    transition: {
      opacity: { duration: 0.14, ease: [0.22, 1, 0.36, 1] },
      x: { duration: 0.22, ease: [0.22, 1, 0.36, 1] },
      y: { duration: 0.2, ease: [0.22, 1, 0.36, 1] },
      scale: { type: 'spring', stiffness: 460, damping: 34 },
    },
  },
  exit: (dir: number) => ({
    opacity: 0,
    x: dir * -14,
    scale: 0.988,
    transition: { duration: 0.1, ease: [0.4, 0, 1, 1] },
  }),
};

const reducedSwap: Variants = {
  initial: { opacity: 0 },
  animate: { opacity: 1, transition: { duration: 0.12 } },
  exit: { opacity: 0, transition: { duration: 0.09 } },
};

/** 问 AI / 翻译内容层两段式衔接：等壳体先完成肩部收平与初段下浮后再柔和显影 */
const askVariants: Variants = {
  initial: { opacity: 0, y: -4, scale: 0.985 },
  animate: {
    opacity: 1,
    y: 0,
    scale: 1,
    transition: {
      opacity: { duration: 0.18, delay: 0.07, ease: [0.22, 1, 0.36, 1] },
      y: { duration: 0.22, delay: 0.055, ease: [0.22, 1, 0.36, 1] },
      scale: { duration: 0.22, delay: 0.055, ease: [0.22, 1, 0.36, 1] },
    },
  },
  exit: {
    opacity: 0,
    y: -3,
    scale: 0.985,
    transition: { duration: 0.1, ease: [0.4, 0, 1, 1] },
  },
};

/** 常态胶囊循环滚切动效：复用原版 CompactRow，仅在切槽时做轻柔纵向微滑 */
const compactCycleVariants: Variants = {
  initial: (dir: number) => ({
    opacity: 0,
    y: dir === 0 ? 0 : dir * 6,
  }),
  animate: {
    opacity: 1,
    y: 0,
    transition: { duration: 0.2, ease: [0.22, 1, 0.36, 1] },
  },
  exit: (dir: number) => ({
    opacity: 0,
    y: dir === 0 ? 0 : dir * -6,
    transition: { duration: 0.14, ease: [0.4, 0, 1, 1] },
  }),
};

const REGION_PAD_X = 16;
const REGION_PAD_BOTTOM = 14;
const BUBBLE_SIZE = 34;

function isWidget(v: string): v is IslandWidgetId {
  return (ISLAND_WIDGETS as string[]).includes(v);
}

function pathToShelfFile(filePath: string): ShelfFileItem {
  const parts = filePath.split(/[/\\]/);
  const name = parts[parts.length - 1] || filePath;
  const dot = name.lastIndexOf('.');
  const rawExt = dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toUpperCase() : '';
  const ext = rawExt.slice(0, 5);
  const isImage = /^(PNG|JPG|JPEG|WEBP|GIF|BMP|AVIF)$/i.test(rawExt);
  return { path: filePath, name, ext, isImage };
}

export default function IslandView() {
  const { i18n, t } = useTranslation();
  const reduce = useReducedMotion() ?? false;
  const settings = useSettingsStore((s) => s.settings);
  const cfg = settings?.island;
  const toolbar = !isMac && !!cfg?.enabled && !!cfg?.toolbarEnabled;
  const [toolbarRegions, setToolbarRegions] = useState<RegionRect[]>([]);
  const [dropdown, setDropdown] = useState<ToolbarPanel | null>(null);
  const [unitTyping, setUnitTyping] = useState(false);
  const dropdownRef = useRef(dropdown);
  dropdownRef.current = dropdown;
  const floating = (cfg?.style ?? 'attached') === 'floating';
  const sizeMode = cfg?.sizeMode ?? 'auto';
  const glass = cfg?.glass ?? false;
  const lyricPillOn = cfg?.lyricPill ?? true;
  const showMedia = cfg?.showMedia ?? true;
  const showHud = cfg?.showHud ?? true;
  const showCopy = cfg?.showCopy ?? true;
  const replaceToasts = cfg?.replaceToasts ?? true;
  const mondayFirst = cfg?.mondayFirst ?? true;
  const weatherCompact = cfg?.weatherCompact ?? true;
  const weatherUnit: WeatherUnit = cfg?.weatherUnit === 'f' ? 'f' : 'c';
  const weatherSize: WeatherCardSize =
    cfg?.weatherCardSize === 'medium' || cfg?.weatherCardSize === 'tall' ? cfg.weatherCardSize : 'compact';
  const weatherCities = useMemo<WeatherCity[]>(() => cfg?.weatherCities ?? [], [cfg?.weatherCities]);
  const weatherSelected = cfg?.weatherSelected ?? -1;
  const collapsedMode: IslandCollapsedMode = cfg?.collapsedMode === 'classic' ? 'classic' : 'ticker';
  const tickerItems = useMemo(() => normalizeTickerItems(cfg?.tickerItems), [cfg?.tickerItems]);
  const tickerIntervalSec =
    typeof cfg?.tickerIntervalSec === 'number' && Number.isFinite(cfg.tickerIntervalSec)
      ? Math.max(0, Math.min(60, Math.round(cfg.tickerIntervalSec)))
      : 5;
  const tickerTimersPriority: IslandTickerTimersPriority =
    cfg?.tickerTimersPriority === 'mix' ? 'mix' : 'timers_only';
  const livingIcons = Boolean(cfg?.livingIcons);
  const isTickerMode = !toolbar && collapsedMode === 'ticker';

  const baseWidgets = useMemo<IslandWidgetId[]>(() => {
    const list = (cfg?.widgets ?? ISLAND_WIDGETS).filter(isWidget);
    return list.length > 0 ? list : ['calendar'];
  }, [cfg?.widgets]);

  const [mode, setMode] = useState<Mode>('collapsed');
  const [active, setActive] = useState<IslandPanelId>('calendar');
  const [navDir, setNavDir] = useState(0);
  const [pinned, setPinned] = useState(false);
  const [triggers, setTriggers] = useState<NoteTrigger[]>([]);
  const [noteItems, setNoteItems] = useState<NoteItem[]>([]);
  const [tickerKey, setTickerKey] = useState<string | null>(null);
  const [tickerDir, setTickerDir] = useState(1);
  const [tickerHoverPaused, setTickerHoverPaused] = useState(false);
  const tickerSlotsRef = useRef<NotchTickerSlot[]>([]);
  const [now, setNow] = useState(() => Date.now());
  const [tick, setTick] = useState<InputStatsTick | null>(null);
  const [report, setReport] = useState<InputReport | null>(null);
  const [recentClips, setRecentClips] = useState<ClipItem[]>([]);
  const [shelfFiles, setShelfFiles] = useState<ShelfFileItem[]>([]);
  const [fileDragOver, setFileDragOver] = useState(false);
  const [dropZone, setDropZone] = useState<DropZoneKind>('stage');
  const [screenTimeData, setScreenTimeData] = useState<IslandScreenTimePayload | null>(null);
  const srNotifCfg = settings?.screenRecord?.notifications;
  const dndDeferTimers = srNotifCfg?.dndDeferTimers !== false;
  const dndMaxDeferMs = Math.max(5, srNotifCfg?.dndMaxDeferMinutes ?? 30) * 60_000;

  // 两段式待办月历、一键语音速记与脱离式 AI 问答 / 翻译胶囊
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [todoTyping, setTodoTyping] = useState(false);
  const [controlsSub, setControlsSub] = useState<ControlsSubView>('main');
  const [controlsTyping, setControlsTyping] = useState(false);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [askMode, setAskMode] = useState<AskOverlayMode | null>(null);
  const [askHeight, setAskHeight] = useState(54);
  const [askBusy, setAskBusy] = useState(false);
  const [askAttachment, setAskAttachment] = useState<AskAttachedFile | null>(null);

  // 自适应屏幕尺寸 + 展开态手动拖拽缩放
  const [screenW, setScreenW] = useState(() => window.screen?.availWidth || 1920);
  const [winW, setWinW] = useState(() => window.innerWidth || 920);
  const [customSizes, setCustomSizes] = useState<Record<string, IslandSizeDelta>>(loadCustomSizes);
  const [resizing, setResizing] = useState(false);
  const resizeDragRef = useRef<{
    edge: ResizeEdge;
    key: string;
    startX: number;
    startY: number;
    startW: number;
    startH: number;
    baseW: number;
    baseH: number;
  } | null>(null);
  const resizeRafRef = useRef<number | null>(null);
  const resizeLatestPosRef = useRef<{ x: number; y: number } | null>(null);
  const customSizesRef = useRef(customSizes);
  customSizesRef.current = customSizes;

  useEffect(() => {
    return () => {
      if (resizeRafRef.current !== null) {
        window.cancelAnimationFrame(resizeRafRef.current);
        resizeRafRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const onResize = () => {
      setScreenW(window.screen?.availWidth || 1920);
      setWinW(window.innerWidth || 920);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const [pointerInside, setPointerInside] = useState(false);
  const hoverTimerRef = useRef<number | null>(null);
  const wakeDragTimerRef = useRef<number | null>(null);
  const lastWheelRef = useRef(0);
  const pointerInsideRef = useRef(false);
  const interactingRef = useRef(false);
  const pendingCollapseRef = useRef(false);
  const suppressCopyUntilRef = useRef(0);
  const suppressVolUntilRef = useRef(0);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const activeRef = useRef(active);
  activeRef.current = active;
  const latestTickRef = useRef<InputStatsTick | null>(null);
  const pinnedRef = useRef(pinned);
  pinnedRef.current = pinned;
  const voiceOpenRef = useRef(voiceOpen);
  voiceOpenRef.current = voiceOpen;
  const noteItemsRef = useRef(noteItems);
  noteItemsRef.current = noteItems;
  const askModeRef = useRef(askMode);
  askModeRef.current = askMode;
  const controlsSubRef = useRef(controlsSub);
  controlsSubRef.current = controlsSub;
  const typingActiveRef = useRef(false);
  const fileDragOverRef = useRef(false);
  fileDragOverRef.current = fileDragOver;
  const dropZoneRef = useRef<DropZoneKind>('stage');
  dropZoneRef.current = dropZone;
  const winWRef = useRef(winW);
  winWRef.current = winW;
  const currentPillWRef = useRef(PANEL.shelf.w);
  const collapsedWRef = useRef(COLLAPSED.w);
  const orbitAnchorWRef = useRef(COLLAPSED.w);
  const prevInCollapsedRef = useRef(true);
  const chimeEnabledRef = useRef(true);

  /* ── 数据加载与领域控制器 ── */
  const loadTriggers = useCallback(() => {
    void notes
      .listTriggers()
      .then(setTriggers)
      .catch(() => undefined);
  }, []);

  const loadNotes = useCallback(() => {
    void notes
      .list({ status: 'active' })
      .then(setNoteItems)
      .catch(() => undefined);
  }, []);

  const clipsDirtyRef = useRef(true);
  const recentClipsSigRef = useRef('');
  const loadRecentClips = useCallback(() => {
    void clipboard
      .query({ limit: 4 })
      .then((page) => {
        clipsDirtyRef.current = false;
        const sig = page.items.map((c) => `${c.id}:${c.createdAt}:${c.preview ?? ''}:${c.thumbPath ?? ''}`).join('|');
        if (sig === recentClipsSigRef.current) return;
        recentClipsSigRef.current = sig;
        setRecentClips(page.items);
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    loadTriggers();
    loadNotes();
    void screenRecord
      .islandState()
      .then(setScreenTimeData)
      .catch(() => undefined);
  }, [loadTriggers, loadNotes]);

  useEvent('notes-triggers-changed', loadTriggers);
  useEvent('notes-changed', () => {
    loadTriggers();
    loadNotes();
  });
  // 仅当真正展开「今日输入」或「双卡轻组件」时才更新 React state，杜绝日常打字期间后台反复重渲染收起态灵动岛
  useEvent('input-stats-tick', (next) => {
    latestTickRef.current = next;
    if (modeRef.current === 'expanded' && (activeRef.current === 'input' || activeRef.current === 'bento')) {
      setTick(next);
    }
  });

  const weatherWidgetOn = baseWidgets.includes('weather');
  const handleClearWeatherCustomSize = useCallback(() => {
    setCustomSizes((prev) => {
      if (!('weather' in prev)) return prev;
      const next = { ...prev };
      delete next.weather;
      saveCustomSizes(next);
      return next;
    });
  }, []);

  const {
    weatherSnap,
    weatherLoading,
    weatherError,
    weatherTyping,
    setWeatherTyping,
    loadWeather,
    handleSelectWeatherCity,
    handleAddWeatherCity,
    handleCycleWeatherSize,
    handleRemoveWeatherCity,
  } = useIslandWeather({
    weatherWidgetOn,
    weatherCompact,
    weatherCities,
    weatherSelected,
    weatherSize,
    mode,
    active,
    dropdown,
    onClearWeatherCustomSize: handleClearWeatherCustomSize,
  });

  const { recording, taskInfo } = useIslandTasksAndRecording();

  const {
    media,
    artUrl,
    albumAccent,
    lyrics,
    lyricsLoading,
    lyricsOpen,
    setLyricsOpen,
    handleMediaControl,
  } = useIslandMedia({ showMedia, lyricPillOn });

  const {
    banner,
    setBanner,
    bannerRef,
    dndActiveRef,
    hasPendingBanners,
    clearBannerTimer,
    scheduleBannerDismiss,
    showBanner,
    deferBanner,
    handleVolumeBanner,
  } = useIslandBanners({
    showHud,
    showCopy,
    replaceToasts,
    dndDeferTimers,
    dndMaxDeferMs,
    chimeEnabledRef,
    modeRef,
    activeRef,
    dropdown,
    askModeRef,
    voiceOpenRef,
    pointerInsideRef,
    interactingRef,
    suppressCopyUntilRef,
    suppressVolUntilRef,
    clipsDirtyRef,
    setNavDir,
    setScreenTimeData,
    loadRecentClips,
    loadTriggers,
    triggerChime: triggerReminderChime,
  });

  const handleTimerStarted = useCallback((timerId: string) => {
    setTickerDir(1);
    setTickerKey(`timer:${timerId}`);
  }, []);

  const {
    pomoPrefs,
    completedMode,
    setCompletedMode,
    completedToday,
    focusTyping,
    setFocusTyping,
    focusList: localFocusList,
    updatePomoPrefs,
    startQuickFocus,
    toggleFocus: toggleLocalFocus,
    extendFocus: extendLocalFocus,
    adjustFocusMs: adjustLocalFocusMs,
    stopFocus: stopLocalFocus,
    toggleDemoTimers,
  } = useIslandFocusTimers({
    triggers,
    now,
    setNow,
    modeRef,
    active,
    dndActiveRef,
    dndDeferTimers,
    reminderSoundEnabled: settings?.notes?.reminderSound !== false,
    deferBanner,
    showBanner,
    loadTriggers,
    triggerChime: triggerReminderChime,
    onTimerStarted: handleTimerStarted,
  });

  // 订阅 Rust FocusTimerService 实时状态：展开/可见时无缝融合到灵动岛视图，但收起态绝不阻塞原生胶囊释放 WebView2
  const [rustFocus, setRustFocus] = useState<FocusTimerSnapshot | null>(null);
  useEffect(() => {
    void focusIpc.snapshot().then(setRustFocus).catch(() => undefined);
  }, []);
  useEvent('focus-timer-state', (next) => {
    setRustFocus(next);
    setNow(Date.now());
  });

  const focusDisplayMode = settings?.focus?.displayMode ?? 'auto';
  const rustFocusState = useMemo<FocusState | null>(() => {
    if (focusDisplayMode === 'floating' || focusDisplayMode === 'none') return null;
    if (!rustFocus || !rustFocus.active) return null;
    const liveNetMs =
      rustFocus.status === 'running' && rustFocus.runningSinceMs != null
        ? Math.max(0, rustFocus.baseFocusMs + Math.max(0, now - rustFocus.runningSinceMs))
        : Math.max(0, rustFocus.netFocusMs);
    const label =
      (rustFocus.taskTitle ?? '').trim() ||
      [rustFocus.categoryName, rustFocus.subcategoryName].filter(Boolean).join(' · ') ||
      t('focus.quickFocus');
    const paused = rustFocus.status !== 'running';
    const color = rustFocus.distracted
      ? '#ff9f0a'
      : rustFocus.categoryColor || '#ff9f0a';

    if (rustFocus.mode === 'countdown' && rustFocus.targetMs != null && rustFocus.targetMs > 0) {
      const totalMs = Math.max(1_000, rustFocus.targetMs);
      if (liveNetMs < totalMs) {
        const remainingMs = Math.max(0, totalMs - liveNetMs);
        return {
          id: 'rust-focus-session',
          source: 'quick',
          mode: 'focus',
          trigger: null,
          label,
          remainingMs,
          totalMs,
          progress: Math.max(0, Math.min(1, liveNetMs / totalMs)),
          paused,
          color,
          icon: 'timer',
        };
      }
      return {
        id: 'rust-focus-session',
        source: 'quick',
        mode: 'focus',
        trigger: null,
        label,
        remainingMs: Math.max(0, liveNetMs - totalMs),
        totalMs,
        progress: 1,
        paused,
        overtime: true,
        color: '#30d158',
        icon: 'timer',
      };
    }

    return {
      id: 'rust-focus-session',
      source: 'quick',
      mode: 'stopwatch',
      trigger: null,
      label,
      remainingMs: liveNetMs,
      totalMs: Math.max(60_000, liveNetMs),
      progress: (liveNetMs % 60_000) / 60_000,
      paused,
      color,
      icon: 'stopwatch',
    };
  }, [focusDisplayMode, rustFocus, now, t]);

  const focusList = useMemo(
    () => (rustFocusState ? [rustFocusState, ...localFocusList] : localFocusList),
    [rustFocusState, localFocusList],
  );
  const focus = focusList[0] ?? null;

  const toggleFocus = useCallback(
    (f: FocusState) => {
      if (f.id === 'rust-focus-session') {
        void (f.paused ? focusIpc.resume() : focusIpc.pause())
          .then(setRustFocus)
          .catch(() => undefined);
        return;
      }
      toggleLocalFocus(f);
    },
    [toggleLocalFocus],
  );

  const extendFocus = useCallback(
    (f: FocusState, extraMs?: number) => {
      if (f.id === 'rust-focus-session') {
        void focusIpc
          .extend(extraMs ?? 300_000)
          .then(setRustFocus)
          .catch(() => undefined);
        return;
      }
      extendLocalFocus(f, extraMs);
    },
    [extendLocalFocus],
  );

  const adjustFocusMs = useCallback(
    (f: FocusState, nextRemainingMs: number) => {
      if (f.id === 'rust-focus-session') return;
      adjustLocalFocusMs(f, nextRemainingMs);
    },
    [adjustLocalFocusMs],
  );

  const stopFocus = useCallback(
    (f: FocusState) => {
      if (f.id === 'rust-focus-session') {
        void focusIpc
          .finish(false)
          .then(() => focusIpc.snapshot())
          .then(setRustFocus)
          .catch(() => undefined);
        return;
      }
      stopLocalFocus(f);
    },
    [stopLocalFocus],
  );
  chimeEnabledRef.current = pomoPrefs.soundOn && settings?.notes?.reminderSound !== false;

  const showingAsk = askMode !== null;
  const showingVoice = !showingAsk && voiceOpen;
  const showingBanner = !showingAsk && !showingVoice && banner !== null;
  const sysVisible =
    dropdown === 'system' ||
    (!showingAsk && !showingVoice && !showingBanner && mode === 'expanded' && (active === 'system' || active === 'bento'));

  const {
    sysSnap,
    cpuHistory,
    micMuted,
    keepAwake,
    handleSyncControlsSystem,
    handleSetVolume,
    handleToggleMic,
    handleToggleAwake,
  } = useIslandSystemTelemetry({
    sysVisible,
    isTickerMode,
    tickerItems,
    suppressVolUntilRef,
    onVolumeEvent: handleVolumeBanner,
  });

  const openAsk = useCallback(
    (initial: AskOverlayMode, attachment?: AskAttachedFile | null) => {
      clearBannerTimer();
      setBanner(null);
      setVoiceOpen(false);
      setTodoTyping(false);
      if (attachment !== undefined) setAskAttachment(attachment);
      setAskHeight(initial === 'translate' ? 268 : attachment ? 92 : 54);
      setAskMode(initial);
    },
    [clearBannerTimer, setBanner],
  );

  const closeAsk = useCallback(() => {
    setAskMode(null);
    setAskBusy(false);
    setAskAttachment(null);
    setNavDir(0);
    if (!pointerInsideRef.current && !pinnedRef.current) {
      setMode('collapsed');
    }
  }, []);

  // 包 C：真实文件拖放三槽裂变（左 暂存托盘 · 中 识字/贴图 · 右 问 AI）
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (disposed) return;
        if (wakeDragTimerRef.current !== null) {
          window.clearTimeout(wakeDragTimerRef.current);
          wakeDragTimerRef.current = null;
        }
        const payload = event.payload;
        if (payload.type === 'enter' || payload.type === 'over') {
          const dpr = window.devicePixelRatio || 1;
          const lx = payload.position.x / dpr;
          const pw = Math.max(360, currentPillWRef.current);
          const left = (winWRef.current - pw) / 2;
          const rel = (lx - left) / pw;
          const zone: DropZoneKind = rel < 0.34 ? 'stage' : rel < 0.67 ? 'ocr' : 'ask';
          dropZoneRef.current = zone;
          setDropZone(zone);
          setFileDragOver(true);
          if (!askModeRef.current && !voiceOpenRef.current) {
            clearBannerTimer();
            setBanner(null);
            setNavDir(0);
            setActive('shelf');
            setMode('expanded');
          }
        } else if (payload.type === 'drop') {
          const zone = dropZoneRef.current;
          setFileDragOver(false);
          if (payload.paths.length > 0) {
            const items = payload.paths.map(pathToShelfFile);
            const first = items[0]!;
            if (zone === 'ocr' && first.isImage) {
              setMode('collapsed');
              void island.ocrFile(first.path, false).catch(() => undefined);
              return;
            }
            if (zone === 'ask') {
              openAsk('ask', { path: first.path, name: first.name, isImage: first.isImage });
              return;
            }
            setShelfFiles((prev) => {
              const seen = new Set(prev.map((f) => f.path));
              const added = items.filter((f) => !seen.has(f.path));
              return [...added, ...prev].slice(0, 12);
            });
            if (!askModeRef.current) {
              setActive('shelf');
              setMode('expanded');
            }
          }
        } else if (payload.type === 'leave') {
          fileDragOverRef.current = false;
          setFileDragOver(false);
          setDropZone('stage');
          if (
            !pointerInsideRef.current &&
            !pinnedRef.current &&
            !typingActiveRef.current &&
            !interactingRef.current &&
            !voiceOpenRef.current &&
            !askModeRef.current &&
            modeRef.current === 'expanded' &&
            activeRef.current === 'shelf'
          ) {
            setNavDir(0);
            setMode('collapsed');
          }
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      if (wakeDragTimerRef.current !== null) {
        window.clearTimeout(wakeDragTimerRef.current);
        wakeDragTimerRef.current = null;
      }
      unlisten?.();
    };
  }, [openAsk, clearBannerTimer, setBanner]);

  /* ── 键盘焦点管理 ── */
  const typingActive = askMode !== null || todoTyping || weatherTyping || controlsTyping || unitTyping || focusTyping;
  typingActiveRef.current = typingActive;
  useEffect(() => {
    void island.setFocusable(typingActive).catch(() => undefined);
    return () => {
      void island.setFocusable(false).catch(() => undefined);
    };
  }, [typingActive]);

  useEffect(() => {
    if (dropdown !== 'calendar' && (mode !== 'expanded' || active !== 'calendar')) {
      setCalendarOpen(false);
      setTodoTyping(false);
    }
    if (dropdown !== 'weather' && (mode !== 'expanded' || active !== 'weather')) {
      setWeatherTyping(false);
    }
    if (dropdown !== 'controls' && (mode !== 'expanded' || active !== 'controls')) {
      setControlsSub('main');
      setControlsTyping(false);
    }
    if (dropdown !== 'focus' && (mode !== 'expanded' || active !== 'focus')) {
      setFocusTyping(false);
    }
    if (mode !== 'expanded' || active !== 'media') {
      setLyricsOpen(false);
    }
    if (dropdown !== 'units') setUnitTyping(false);
  }, [mode, active, dropdown, setWeatherTyping, setFocusTyping, setLyricsOpen]);

  /* ── 活动排布与面板序列 ── */
  const mediaPlaying = showMedia && Boolean(media?.active && media.playing);
  // 暂停的浏览器视频/音乐不常驻显示播放器状态；若用户正停留在展开的媒体面板内手动暂停，保留当前页以便随时续播，收起或切页后自动隐藏
  const mediaActive = mediaPlaying || (mode === 'expanded' && active === 'media' && showMedia && Boolean(media?.active));
  // 有媒体播放时后台预热展开态媒体卡片，保持无媒体冷启动轻盈的同时避免首次展开与封面英雄层形变脱节
  useEffect(() => {
    if (mediaActive) {
      void import('./IslandMediaPanel');
    }
  }, [mediaActive]);
  const panels = useMemo<IslandPanelId[]>(
    () => (mediaActive ? ['media', ...baseWidgets] : [...baseWidgets]),
    [mediaActive, baseWidgets],
  );

  useEffect(() => {
    if (!panels.includes(active)) {
      setNavDir(0);
      setActive(panels[0] ?? 'calendar');
    }
  }, [panels, active]);

  const events = useMemo(() => triggersToEvents(triggers), [triggers]);
  const pendingTodoCount = useMemo(() => countPendingNoteTodos(noteItems), [noteItems]);
  const upcoming = useMemo(() => nextEvent(events, now), [events, now]);
  const yp = useMemo(() => yearProgress(now), [now]);

  const showWeatherOrbit = !toolbar && weatherWidgetOn && weatherCompact && weatherSnap !== null && weatherSnap.temperature !== null;
  const screenTimeWidgetOn =
    baseWidgets.includes('screentime') && (settings?.screenRecord?.islandSync ?? true);
  const toolbarPanels = useMemo(
    () => screenTimeWidgetOn ? panels : panels.filter((panel) => panel !== 'screentime'),
    [panels, screenTimeWidgetOn],
  );
  useEffect(() => {
    if (!toolbar || askMode || voiceOpen || mode === 'expanded') setDropdown(null);
  }, [toolbar, askMode, voiceOpen, mode]);
  const activities = useMemo(
    () =>
      selectActivities({
        recording,
        taskActive: taskInfo !== null,
        media,
        showMedia,
        focus,
        upcoming,
        micMuted: micMuted === true,
        keepAwake,
        showWeather: showWeatherOrbit,
        screenTime: screenTimeWidgetOn ? screenTimeData : null,
        showScreenTime: screenTimeWidgetOn,
        now,
      }),
    [
      recording,
      taskInfo,
      media,
      showMedia,
      focus,
      upcoming,
      micMuted,
      keepAwake,
      showWeatherOrbit,
      screenTimeWidgetOn,
      screenTimeData,
      now,
    ],
  );

  // 当前播放进度对应的实时歌词行
  const liveMediaPos = media ? extrapolatePositionMs(media, now) : 0;
  const syncedLines = lyrics?.synced ?? [];
  const activeLyricIdx = mediaActive ? activeLyricIndex(syncedLines, liveMediaPos) : -1;
  const activeLyricText = activeLyricIdx >= 0 ? syncedLines[activeLyricIdx]?.text ?? null : null;

  const adaptiveScale = useMemo(() => computeAdaptiveScale(sizeMode, screenW), [sizeMode, screenW]);
  const lyricPillW = useMemo(
    () => adaptiveLyricPillWidth(activeLyricText, adaptiveScale),
    [activeLyricText, adaptiveScale],
  );
  // 仅在循环收起/轻触态才按 now 驱动 buildTickerSlots；经典模式或展开态冻结 tickerNow，消除 500ms/1s 歌词/秒表心跳的无意义重算
  const tickerNow = isTickerMode && mode !== 'expanded' ? now : 0;
  const tickerSlots = useMemo(
    () =>
      buildTickerSlots({
        items: tickerItems,
        timersPriority: tickerTimersPriority,
        focusList,
        now: tickerNow,
        lang: i18n.language || 'zh-CN',
        weather: weatherWidgetOn ? weatherSnap : null,
        weatherUnit,
        weatherEnabled: weatherWidgetOn,
        screenTime: screenTimeWidgetOn ? screenTimeData : null,
        screenTimeEnabled: screenTimeWidgetOn,
        media,
        showMedia,
        artUrl,
        albumAccent,
        upcoming,
        sysSnap,
        yp,
        tick,
        report,
        t,
      }),
    [
      tickerItems,
      tickerTimersPriority,
      focusList,
      tickerNow,
      i18n.language,
      weatherWidgetOn,
      weatherSnap,
      weatherUnit,
      screenTimeWidgetOn,
      screenTimeData,
      media,
      showMedia,
      artUrl,
      albumAccent,
      upcoming,
      sysSnap,
      yp,
      tick,
      report,
      t,
    ],
  );
  tickerSlotsRef.current = tickerSlots;
  const { slot: activeTickerSlot } = useMemo(
    () => resolveTickerSlot(tickerSlots, tickerKey),
    [tickerSlots, tickerKey],
  );
  const tickerCollapsed =
    isTickerMode &&
    mode === 'collapsed' &&
    !showingAsk &&
    !showingVoice &&
    !showingBanner &&
    !recording?.active &&
    taskInfo === null;

  // 自动循环轮播：仅在缺口循环收起态、槽位数 > 1 且鼠标未悬停冻结时推进
  useEffect(() => {
    if (!tickerCollapsed || tickerIntervalSec <= 0 || tickerSlots.length <= 1 || tickerHoverPaused) return;
    const id = window.setInterval(() => {
      if (document.hidden) return;
      setTickerDir(1);
      setTickerKey((cur) => stepTickerKey(tickerSlotsRef.current, cur, 1));
    }, tickerIntervalSec * 1000);
    return () => window.clearInterval(id);
  }, [tickerCollapsed, tickerIntervalSec, tickerSlots.length, tickerHoverPaused]);

  const showLyricPill =
    !showingAsk &&
    !showingVoice &&
    !showingBanner &&
    mode === 'collapsed' &&
    lyricPillOn &&
    (isTickerMode ? activeTickerSlot.kind === 'media' : activities.primary === 'media') &&
    Boolean(media?.playing) &&
    Boolean(activeLyricText);
  const toolbarIdle = toolbar && activities.primary === 'clock';
  const compactShape = toolbarIdle ? toolbarClock : COLLAPSED;
  collapsedWRef.current = showLyricPill ? lyricPillW : compactShape.w;

  const lyricsLive =
    mediaActive &&
    Boolean(media?.playing) &&
    syncedLines.length > 0 &&
    (showLyricPill || (mode === 'expanded' && active === 'media' && lyricsOpen));
  const upcomingRemMs = upcoming
    ? Math.max(0, (upcoming.startMs > now ? upcoming.startMs : (upcoming.endMs ?? upcoming.startMs)) - now)
    : Infinity;
  const calendarFastTick =
    upcoming !== null &&
    ((activities.primary === 'calendar' && upcomingRemMs < 3_600_000) ||
      ((activities.leftBubble === 'calendar' || activities.rightBubble === 'calendar') && upcomingRemMs <= 120_000) ||
      (mode === 'expanded' && active === 'calendar' && upcomingRemMs < 3_600_000));
  const hasLocalRunningTimer = localFocusList.some((f) => !f.paused);
  const hasRunningTimer = focusList.some((f) => !f.paused);
  // 仅在屏幕上存在秒级动态数字时才 1Hz 刷新；循环缺口模式下若当前槽为静态时间/天气/屏幕时间，跳过 1Hz 轮询
  const fastTick =
    Boolean(recording?.active) ||
    (tickerCollapsed
      ? activeTickerSlot.needsSecondTick
      : hasRunningTimer || calendarFastTick) ||
    (mode === 'expanded' && active === 'focus' && hasRunningTimer) ||
    (mediaActive && Boolean(media?.playing) && mode === 'expanded' && active === 'media');

  useEffect(() => {
    setNow(Date.now());
    if (lyricsLive || fastTick) {
      const id = window.setInterval(() => {
        if (!document.hidden) setNow(Date.now());
      }, lyricsLive ? 500 : 1000);
      return () => window.clearInterval(id);
    }
    let tid: number | null = null;
    const scheduleMinute = () => {
      const msToNextMin = Math.max(250, 60_000 - (Date.now() % 60_000) + 50);
      tid = window.setTimeout(() => {
        if (!document.hidden) setNow(Date.now());
        scheduleMinute();
      }, msToNextMin);
    };
    scheduleMinute();
    return () => {
      if (tid !== null) window.clearTimeout(tid);
    };
  }, [lyricsLive, fastTick]);

  // 收起态静置 12 秒且无交互/媒体/录屏时切入 WebView2 低内存目标（保持可见），有活动立刻恢复正常模式
  const canIdleMemory =
    mode === 'collapsed' &&
    !dropdown &&
    !showingAsk &&
    !showingVoice &&
    !showingBanner &&
    !resizing &&
    !media?.playing &&
    !recording?.active;

  useEffect(() => {
    if (!canIdleMemory) {
      void island.setIdleMemory(false).catch(() => undefined);
      return;
    }
    const id = window.setTimeout(() => {
      void island.setIdleMemory(true).catch(() => undefined);
    }, 12_000);
    return () => window.clearTimeout(id);
  }, [canIdleMemory]);

  // Windows 原生静息药丸：收起态无交互/无实时歌词/无运行中计时器/无暂存文件与待播横幅持续 3 秒后交接给原生分层窗口并在 40s 后释放 WebView2
  const [wakeSeq, setWakeSeq] = useState(0);
  const canNativeCollapsed =
    !isMac &&
    !toolbar &&
    mode === 'collapsed' &&
    dropdown === null &&
    !showingAsk &&
    !showingVoice &&
    !showingBanner &&
    !hasPendingBanners &&
    shelfFiles.length === 0 &&
    !pinned &&
    !resizing &&
    !fileDragOver &&
    !(recording?.active) &&
    taskInfo === null &&
    !(lyricPillOn && Boolean(media?.playing)) &&
    !hasLocalRunningTimer;

  const activeTickerKeyRef = useRef<string | null>(null);
  activeTickerKeyRef.current = activeTickerSlot?.key ?? null;
  const pendingTodoCountRef = useRef(0);
  pendingTodoCountRef.current = pendingTodoCount;

  useEffect(() => {
    if (!canNativeCollapsed || pointerInside) return;
    const id = window.setTimeout(() => {
      if (pointerInsideRef.current || interactingRef.current || fileDragOverRef.current) return;
      void island
        .enterNativePill({
          tickerKey: activeTickerKeyRef.current,
          pendingTodoCount: pendingTodoCountRef.current,
        })
        .catch(() => undefined);
    }, 3_000);
    return () => window.clearTimeout(id);
  }, [canNativeCollapsed, pointerInside, wakeSeq]);

  const eqVisible =
    mediaActive &&
    Boolean(media?.playing) &&
    !showingBanner &&
    !showingAsk &&
    !showingVoice &&
    (mode === 'expanded' ||
      (tickerCollapsed
        ? activeTickerSlot.kind === 'media'
        : activities.primary === 'media' ||
          (mode === 'collapsed' && !artUrl && (activities.leftBubble === 'media' || activities.rightBubble === 'media'))));

  useEffect(() => {
    void island.watchAudioLevels(eqVisible).catch(() => undefined);
    if (!eqVisible) resetAudioLevel();
    return () => {
      void island.watchAudioLevels(false).catch(() => undefined);
    };
  }, [eqVisible]);

  const tickerNeedsInput = isTickerMode && tickerItems.includes('input');
  useEffect(() => {
    if (!tickerNeedsInput || tick) return;
    void inputStats
      .today()
      .then((snap) => {
        latestTickRef.current = snap;
        setTick(snap);
      })
      .catch(() => undefined);
  }, [tickerNeedsInput, tick]);

  // 展开灵动岛后延迟 260ms 后台静默预热命令中心与最近剪贴板（完全避开展开动画帧），滚切时首帧即完整、零卡顿零闪烁
  useEffect(() => {
    if (mode !== 'expanded') return;
    const tid = window.setTimeout(() => {
      if (panels.includes('controls')) {
        void import('./IslandControlsPanel').then((m) => m.preloadControlsSnapshot());
      }
      if (panels.includes('shelf') && clipsDirtyRef.current) loadRecentClips();
    }, 260);
    return () => window.clearTimeout(tid);
  }, [mode, panels, loadRecentClips]);

  // 切入「剪贴板」时若数据未脏则零 IPC；脏数据延迟 240ms 待滑入动画落地后再增量刷新
  useEffect(() => {
    if (dropdown !== 'shelf' && (mode !== 'expanded' || active !== 'shelf')) return;
    if (!clipsDirtyRef.current) return;
    if (recentClipsSigRef.current === '') {
      loadRecentClips();
      return;
    }
    const tid = window.setTimeout(() => loadRecentClips(), 240);
    return () => window.clearTimeout(tid);
  }, [mode, active, dropdown, loadRecentClips]);

  useEffect(() => {
    if (mode !== 'expanded' || (active !== 'input' && active !== 'bento')) return;
    if (latestTickRef.current) {
      setTick(latestTickRef.current);
    } else {
      void inputStats
        .today()
        .then((snap) => {
          latestTickRef.current = snap;
          setTick(snap);
        })
        .catch(() => undefined);
    }
    const load = () => {
      if (document.hidden) return;
      void inputStats
        .report({ range: 'day' })
        .then(setReport)
        .catch(() => undefined);
    };
    load();
    const id = window.setInterval(load, 60_000);
    return () => window.clearInterval(id);
  }, [mode, active]);

  /* ── 交互与拖拽防误收 ── */
  const clearHoverTimer = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  }, []);

  const handleInteractingChange = useCallback((isBusy: boolean) => {
    interactingRef.current = isBusy;
    if (
      !isBusy &&
      pendingCollapseRef.current &&
      !pointerInsideRef.current &&
      !typingActiveRef.current &&
      !pinnedRef.current &&
      !voiceOpenRef.current
    ) {
      pendingCollapseRef.current = false;
      setNavDir(0);
      setMode('collapsed');
    }
  }, []);

  const startPeekTimer = useCallback(() => {
    clearHoverTimer();
    if (dropdownRef.current || bannerRef.current || askModeRef.current || voiceOpenRef.current || modeRef.current !== 'collapsed') return;
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = null;
      if (dropdownRef.current || bannerRef.current || askModeRef.current || voiceOpenRef.current) return;
      setNavDir(0);
      setMode((m) => (m === 'collapsed' ? 'peek' : m));
    }, peekDelay);
  }, [clearHoverTimer, bannerRef]);

  useEvent('island-hover', (p) => {
    pointerInsideRef.current = p.inside;
    setPointerInside(p.inside);
    setTickerHoverPaused(p.inside);
    clearHoverTimer();
    if (p.inside) {
      pendingCollapseRef.current = false;
      if (askModeRef.current || voiceOpenRef.current) return;
      if (bannerRef.current) {
        clearBannerTimer();
        return;
      }
      const overMainPill = Math.abs(p.x - window.innerWidth / 2) <= collapsedWRef.current / 2 + 4;
      if (overMainPill) {
        startPeekTimer();
      }
    } else {
      // 问答 / 语音速记 / 钉住 Pin / 待办输入 / 进度拖拽 / 文件拖放期间不误收
      if (typingActiveRef.current || fileDragOverRef.current || pinnedRef.current || voiceOpenRef.current) return;
      if (interactingRef.current) {
        pendingCollapseRef.current = true;
        return;
      }
      if (bannerRef.current) {
        scheduleBannerDismiss(450);
      }
      setNavDir(0);
      setMode('collapsed');
    }
  });
  useEffect(() => clearHoverTimer, [clearHoverTimer]);

  useEvent('island-ask-toggle', () => {
    if (askModeRef.current) {
      closeAsk();
    } else {
      openAsk('ask');
    }
  });

  useEvent('island-dev-action', (action) => {
    if (action.kind === 'step-slot') {
      clearHoverTimer();
      setAskMode(null);
      setVoiceOpen(false);
      setBanner(null);
      setMode('collapsed');
      setTickerDir(action.step);
      setTickerKey((cur) => stepTickerKey(tickerSlotsRef.current, cur, action.step));
    } else if (action.kind === 'toggle-demo-timers') {
      toggleDemoTimers();
    } else if (action.kind === 'trigger-banner') {
      setAskMode(null);
      setVoiceOpen(false);
      if (action.variant === 'notice') {
        showBanner({ kind: 'notice', data: { kind: 'info', message: t('islandStudio.dev.title') }, key: Date.now() });
      } else if (action.variant === 'reminder') {
        showBanner({ kind: 'reminder', title: t('island.focusDone'), trigger: null, key: Date.now() });
      } else {
        showBanner({
          kind: 'healthReminder',
          data: {
            id: Date.now(),
            kind: 'sedentary',
            title: t('island.screenRest'),
            body: t('islandStudio.dev.playgroundDesc'),
            button: t('common.close'),
            canSnooze: true,
            snoozeMinutes: 5,
            deferred: false,
            preview: true,
            exeKey: null,
            minutes: 45,
          },
          key: Date.now(),
        });
      }
    } else if (action.kind === 'trigger-ask') {
      if (askModeRef.current) closeAsk();
      else openAsk('ask');
    } else if (action.kind === 'force-mode') {
      clearHoverTimer();
      clearBannerTimer();
      setBanner(null);
      setAskMode(null);
      setVoiceOpen(false);
      if (action.mode === 'collapsed') {
        setPinned(false);
        setMode('collapsed');
      } else if (action.mode === 'peek') {
        setPinned(true);
        setMode('peek');
      } else {
        setPinned(true);
        expandTo(undefined, 0);
      }
    }
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (dropdownRef.current) {
        e.preventDefault();
        if (dropdownRef.current === 'controls' && controlsSubRef.current !== 'main') setControlsSub('main');
        else setDropdown(null);
      } else if (askModeRef.current) {
        e.preventDefault();
        closeAsk();
      } else if (voiceOpenRef.current) {
        e.preventDefault();
        setVoiceOpen(false);
      } else if (modeRef.current === 'expanded') {
        e.preventDefault();
        if (controlsSubRef.current !== 'main') {
          setControlsSub('main');
          setControlsTyping(false);
          return;
        }
        setPinned(false);
        setTodoTyping(false);
        setNavDir(0);
        setMode('collapsed');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [closeAsk]);

  const defaultPanel = (): IslandPanelId => {
    if (isTickerMode && !recording?.active && taskInfo === null) {
      if (panels.includes(activeTickerSlot.panelTarget)) {
        return activeTickerSlot.panelTarget;
      }
    }
    if (
      activities.primary === 'media' ||
      activities.primary === 'focus' ||
      activities.primary === 'screentime' ||
      activities.primary === 'calendar'
    ) {
      if (panels.includes(activities.primary)) return activities.primary;
    }
    if (activities.primary === 'mic' || activities.primary === 'awake') {
      if (panels.includes('system')) return 'system';
      if (panels.includes('controls')) return 'controls';
    }
    if (toolbarIdle) return panels.includes('calendar') ? 'calendar' : panels[0] ?? 'calendar';
    if (activities.primary === 'clock' && weatherCompact && weatherSnap && panels.includes('weather')) {
      return 'weather';
    }
    return panels[0] ?? 'calendar';
  };

  const expandTo = (target?: IslandPanelId, dir = 0) => {
    setDropdown(null);
    clearBannerTimer();
    setBanner(null);
    setAskMode(null);
    setVoiceOpen(false);
    setNavDir(dir);
    setActive(target && panels.includes(target) ? target : defaultPanel());
    setMode('expanded');
  };

  useEvent('island-wake', ({ intent, tickerKey: wakeTickerKey }) => {
    clearHoverTimer();
    setWakeSeq((s) => s + 1);
    let wakePanel: IslandPanelId | undefined;
    if (wakeTickerKey) {
      setTickerDir(0);
      setTickerKey(wakeTickerKey);
      if (isTickerMode && !recording?.active && taskInfo === null) {
        const matched = tickerSlotsRef.current.find((slot) => slot.key === wakeTickerKey);
        const candidate: IslandPanelId | undefined =
          matched?.panelTarget ??
          (wakeTickerKey === 'clock' || wakeTickerKey.startsWith('calendar:')
            ? 'calendar'
            : wakeTickerKey.startsWith('timer:')
              ? 'focus'
              : panels.includes(wakeTickerKey as IslandPanelId)
                ? (wakeTickerKey as IslandPanelId)
                : undefined);
        if (candidate && panels.includes(candidate)) {
          wakePanel = candidate;
        }
      }
    }
    if (intent === 'expand') {
      if (rustFocusState && panels.includes('focus') && wakePanel !== 'media') {
        wakePanel = 'focus';
      }
      expandTo(wakePanel, 0);
    } else if (intent === 'ask') {
      openAsk('ask');
    } else if (intent === 'drag') {
      fileDragOverRef.current = true;
      setFileDragOver(true);
      expandTo('shelf', 0);
      if (wakeDragTimerRef.current !== null) {
        window.clearTimeout(wakeDragTimerRef.current);
      }
      wakeDragTimerRef.current = window.setTimeout(() => {
        wakeDragTimerRef.current = null;
        fileDragOverRef.current = false;
        setFileDragOver(false);
        if (
          !pointerInsideRef.current &&
          !pinnedRef.current &&
          !typingActiveRef.current &&
          !interactingRef.current &&
          !voiceOpenRef.current &&
          !askModeRef.current &&
          modeRef.current === 'expanded' &&
          activeRef.current === 'shelf'
        ) {
          setNavDir(0);
          setMode('collapsed');
        }
      }, 2500);
    }
  });

  const switchPanel = (target: IslandPanelId) => {
    if (target === active) return;
    const curIdx = panels.indexOf(active);
    const nextIdx = panels.indexOf(target);
    if (active === 'controls' && controlsSubRef.current !== 'main') {
      setControlsSub('main');
      setControlsTyping(false);
    }
    setNavDir(nextIdx >= curIdx ? 1 : -1);
    setActive(target);
  };

  const cycleWidget = (step = 1) => {
    if (panels.length <= 1) return;
    if (activeRef.current === 'controls' && controlsSubRef.current !== 'main') {
      setControlsSub('main');
      setControlsTyping(false);
    }
    setNavDir(step >= 0 ? 1 : -1);
    setActive((cur) => {
      const idx = Math.max(0, panels.indexOf(cur));
      return panels[(idx + step + panels.length) % panels.length]!;
    });
  };

  const handlePillClick = () => {
    if (askModeRef.current || voiceOpenRef.current) return;
    const curBanner = bannerRef.current;
    if (curBanner) {
      clearBannerTimer();
      setBanner(null);
      if (curBanner.kind === 'reminder' && curBanner.trigger) {
        void notes.openEditor(curBanner.trigger.noteId).catch(() => undefined);
      } else if (curBanner.kind === 'weatherAlert' && panels.includes('weather')) {
        expandTo('weather', 0);
      } else if (curBanner.kind === 'drift' && panels.includes('screentime')) {
        expandTo('screentime', 0);
      } else if (curBanner.kind === 'healthReminder' && panels.includes('screentime')) {
        expandTo('screentime', 0);
      }
      return;
    }
    if (modeRef.current === 'expanded') return;
    expandTo(undefined, 0);
  };

  const handleWheel = (e: React.WheelEvent) => {
    if (askModeRef.current || voiceOpenRef.current) return;
    const target = e.target as HTMLElement | null;
    if (target) {
      // 1. 番茄钟刻度旋钮始终独占滚轮
      if (target.closest('.isl-pomo__ruler')) return;

      // 2. 歌词栏仅在存在多行同步歌词时拦截纵向滚轮
      const lyrEl = target.closest('.isl-lyr__viewport') as HTMLElement | null;
      if (
        lyrEl &&
        shouldYieldWheel({ axis: 'vertical', scrollableFlag: lyrEl.dataset.scrollable === 'true' }, e.deltaX, e.deltaY)
      ) {
        return;
      }

      // 3. 横向滚动条（如逐小时天气）仅在真正水平溢出时拦截滚轮
      const horizEl = target.closest('.isl-wb__hourly') as HTMLElement | null;
      if (
        horizEl &&
        shouldYieldWheel(
          { axis: 'horizontal', scrollWidth: horizEl.scrollWidth, clientWidth: horizEl.clientWidth },
          e.deltaX,
          e.deltaY,
        )
      ) {
        return;
      }

      // 4. 纵向列表（日历待办 / 暂存文件 / 天气预报 / 城市列表 / 命令中心二级列表 / 屏幕时间 / 多计时器列表）：
      //    内容不多无需滚动时自动放行给灵动岛切页；真正溢出时纵向滚轮留给列表，横向手势仍可切页
      const vertEl = target.closest(
        '.isl-todo__items, .isl-shelf__files, .isl-wb__days, .isl-wb__drawer-body, .isl-w__picker-list, .isl-cc__sub-body, .isl-st__list, .isl-mt__list',
      ) as HTMLElement | null;
      if (
        vertEl &&
        shouldYieldWheel(
          { axis: 'vertical', scrollHeight: vertEl.scrollHeight, clientHeight: vertEl.clientHeight },
          e.deltaX,
          e.deltaY,
        )
      ) {
        return;
      }
    }
    const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (Math.abs(delta) < 4 || performance.now() - lastWheelRef.current < 220) return;
    lastWheelRef.current = performance.now();
    // 循环缺口收起态下滚动滚轮：直接按方向切换上一槽 / 下一槽，同时抑制悬停 Peek 误弹出
    if (tickerCollapsed && tickerSlots.length > 1) {
      clearHoverTimer();
      const step: 1 | -1 = delta > 0 ? 1 : -1;
      setTickerDir(step);
      setTickerKey((cur) => stepTickerKey(tickerSlots, cur, step));
      return;
    }
    if (bannerRef.current || modeRef.current !== 'expanded') {
      if (delta > 0) expandTo(undefined, 0);
      return;
    }
    cycleWidget(delta > 0 ? 1 : -1);
  };

  /* ── 动作回调 ── */
  const handleToggleTodo = useCallback(
    (item: IslandTodoItem) => {
      const note = noteItemsRef.current.find((n) => n.id === item.noteId);
      if (!note) return;
      const nextBody = toggleNoteTodoLine(note.body, item.lineIndex);
      setNoteItems((prev) => prev.map((n) => (n.id === item.noteId ? { ...n, body: nextBody } : n)));
      void import('@/views/notes/noteTodoActions')
        .then((m) => m.setNoteTodo(note, item.lineIndex, undefined, !item.done))
        .catch(loadNotes);
    },
    [loadNotes],
  );

  const handleToggleEventDone = useCallback(
    (ev: IslandEvent) => {
      void notes
        .triggerAction(ev.id, ev.done ? 'rearm' : 'complete')
        .then(loadTriggers)
        .catch(() => undefined);
    },
    [loadTriggers],
  );

  const handleQuickAddTodo = useCallback(
    (text: string) => {
      const line = `- [ ] ${text}`;
      const target = noteItemsRef.current[0];
      if (target) {
        const sep = target.body.trim().length > 0 ? (target.body.endsWith('\n') ? '' : '\n') : '';
        const nextBody = `${target.body}${sep}${line}`;
        setNoteItems((prev) => prev.map((n) => (n.id === target.id ? { ...n, body: nextBody } : n)));
        void import('@/views/notes/noteTodoActions')
          .then((m) => m.appendNoteTodo(target, line))
          .catch(loadNotes);
      } else {
        void notes
          .quickCreate({ title: t('island.calendar'), body: line, openWindow: false })
          .then(loadNotes)
          .catch(() => undefined);
      }
    },
    [loadNotes, t],
  );

  const bubbleActionRef = useRef((kind: ActivityKind) => {
    void kind;
  });
  bubbleActionRef.current = (kind: ActivityKind) => {
    if (kind === 'recording' || kind === 'task') {
      expandTo('shelf', 0);
      return;
    }
    if (kind === 'mic' || kind === 'awake') {
      expandTo(panels.includes('system') ? 'system' : panels.includes('controls') ? 'controls' : undefined, 0);
      return;
    }
    expandTo(kind, 0);
  };
  const handleBubbleSelect = useCallback((kind: ActivityKind) => {
    bubbleActionRef.current(kind);
  }, []);

  const handleCopyFromShelf = (id: number) => {
    suppressCopyUntilRef.current = Date.now() + 900;
    void clipboard.copy(id).catch(() => undefined);
  };

  const handleCopyFiles = (paths: string[]) => {
    suppressCopyUntilRef.current = Date.now() + 900;
    void island.copyFiles(paths).catch(() => undefined);
  };

  const handleZipFiles = async (paths: string[]) => {
    suppressCopyUntilRef.current = Date.now() + 1400;
    try {
      await island.zipFiles(paths);
    } catch (err) {
      showBanner({
        kind: 'notice',
        data: { kind: 'error', message: err instanceof Error ? err.message : t('island.shelfZipErr') },
        key: Date.now(),
      });
    }
  };

  const handleRevealFile = (path: string) => {
    void island.revealFile(path).catch(() => undefined);
  };

  const handlePinFile = (path: string) => {
    setPinned(false);
    setMode('collapsed');
    void island.pinFile(path).catch(() => undefined);
  };

  const handleOcrFile = (path: string) => {
    setPinned(false);
    setMode('collapsed');
    void island.ocrFile(path, false).catch(() => undefined);
  };

  const handlePinClip = (id: number) => {
    clearBannerTimer();
    setBanner(null);
    setPinned(false);
    setMode('collapsed');
    void clipboard.pinImage(id).catch(() => undefined);
  };

  const handleOpenClip = (id: number) => {
    if (banner?.kind === 'copy' && banner.clip.type === 'image') {
      clearBannerTimer();
      setBanner(null);
      void clipboard.previewOpen(id).catch(() => undefined);
    } else if (banner?.kind === 'copy' && banner.clip.type === 'otp') {
      clearBannerTimer();
      setBanner(null);
      suppressCopyUntilRef.current = Date.now() + 900;
      void clipboard.paste(id, false).catch(() => clipboard.copy(id).catch(() => undefined));
    } else {
      clearBannerTimer();
      setBanner(null);
    }
  };

  const handleCapture = (intent: CaptureIntent) => {
    setDropdown(null);
    setPinned(false);
    setMode('collapsed');
    void capture.start(intent).catch(() => undefined);
  };

  const handleQuickNote = () => {
    setDropdown(null);
    setPinned(false);
    setMode('collapsed');
    void notes.quickCreate({ openWindow: true }).catch(() => undefined);
  };

  const handleCycleIslandStyle = useCallback(() => {
    const next: 'attached' | 'floating' = floating ? 'attached' : 'floating';
    void useSettingsStore
      .getState()
      .update((d) => {
        d.island.style = next;
      })
      .catch(() => undefined);
  }, [floating]);

  const handleToggleGlass = useCallback(() => {
    const next = !glass;
    void useSettingsStore
      .getState()
      .update((d) => {
        d.island.glass = next;
      })
      .catch(() => undefined);
  }, [glass]);

  const handleOpenIslandStudio = useCallback(() => {
    setDropdown(null);
    setPinned(false);
    setMode('collapsed');
    void system.showMain('island').catch(() => undefined);
  }, []);

  const screenTimeBackRef = useRef<() => void>(() => undefined);
  screenTimeBackRef.current = () => {
    const target = panels.includes('bento')
      ? 'bento'
      : panels.find((p) => p !== 'screentime') ?? 'calendar';
    switchPanel(target);
  };
  const handleScreenTimeBack = useCallback(() => {
    screenTimeBackRef.current();
  }, []);
  const handleScreenTimeActionDone = useCallback(() => {
    clearBannerTimer();
    setBanner(null);
    void screenRecord.islandState().then(setScreenTimeData).catch(() => undefined);
  }, [clearBannerTimer, setBanner]);
  const screenTimeRestRemainMin =
    screenTimeData?.restUntilMs && screenTimeData.restUntilMs > now
      ? Math.max(0, Math.floor((screenTimeData.restUntilMs - now) / 60_000))
      : 0;

  const handleReminderAction = (trigger: NoteTrigger | null, action: 'done' | 'snooze') => {
    clearBannerTimer();
    setBanner(null);
    if (!trigger) return;
    void notes
      .triggerAction(trigger.id, action === 'done' ? 'complete' : 'snooze', action === 'snooze' ? 5 * 60_000 : undefined)
      .then(loadTriggers)
      .catch(() => undefined);
  };

  /* ── 形状、圆角、自适应尺寸、手动缩放与窗口裁剪 ── */
  const maxCanvasW = Math.max(460, winW - 64);
  const sizeKey: string | null = showingAsk
    ? askMode
    : !showingVoice && !showingBanner && mode === 'expanded'
      ? active === 'media' && lyricsOpen
        ? 'media:lyrics'
        : active === 'calendar' && calendarOpen
          ? 'calendar:wide'
          : active === 'weather'
            ? `weather:${weatherSize}`
            : active === 'focus' && focusList.length > 0
              ? 'focus:multi'
              : active === 'controls' && controlsSub !== 'main'
                ? 'controls:sub'
                : active
      : null;

  const baseExpandedShape = (): Shape => {
    if (showingAsk) {
      if (askMode === 'translate') {
        return { w: Math.round(560 * adaptiveScale), h: Math.round(268 * adaptiveScale), r: 26 };
      }
      return { w: Math.round(460 * adaptiveScale), h: askHeight, r: askHeight <= 60 ? 27 : 26 };
    }
    const raw =
      active === 'media' && lyricsOpen
        ? { w: 584, h: 206, r: 30 }
        : active === 'calendar' && calendarOpen
          ? { w: 660, h: 236, r: 30 }
          : active === 'weather'
            ? WEATHER_SHAPES[weatherSize]
            : active === 'focus' && focusList.length > 0
              ? FOCUS_MULTI_SHAPE
              : active === 'controls' && controlsSub === 'mixer'
                ? { w: 440, h: 288, r: 30 }
                : active === 'controls' && controlsSub !== 'main'
                  ? { w: 440, h: 274, r: 30 }
                  : PANEL[active];
    return {
      w: Math.round(raw.w * adaptiveScale),
      h: Math.round(raw.h * adaptiveScale),
      r: raw.r,
    };
  };

  const baseForResize = sizeKey ? baseExpandedShape() : null;
  const clampedExpanded =
    sizeKey && baseForResize
      ? clampPanelSize(baseForResize.w, baseForResize.h, customSizes[sizeKey], maxCanvasW, 440)
      : null;

  const peekW = Math.max(
    Math.round(PEEK.w * adaptiveScale),
    lyricPillOn && activities.primary === 'media' && Boolean(media?.playing) ? lyricPillW : 0,
  );

  const shape: Shape = showingVoice
    ? VOICE_SHAPE
    : clampedExpanded && baseForResize
      ? { w: clampedExpanded.w, h: clampedExpanded.h, r: baseForResize.r }
      : showingBanner
        ? bannerShape(banner)
        : mode === 'peek'
          ? { w: peekW, h: PEEK.h, r: PEEK.r }
          : showLyricPill
            ? { w: lyricPillW, h: 34, r: 14 }
            : compactShape;
  currentPillWRef.current = shape.w;

  const canResize = sizeKey !== null && (mode === 'expanded' || showingAsk);
  const canResizeHeight = canResize && !(showingAsk && askMode === 'ask' && askHeight <= 60);
  const isCustomSize = Boolean(clampedExpanded?.isCustom);

  const resetCurrentSize = () => {
    if (!sizeKey) return;
    setCustomSizes((prev) => {
      if (!(sizeKey in prev)) return prev;
      const next = { ...prev };
      delete next[sizeKey];
      saveCustomSizes(next);
      return next;
    });
  };

  const handleResizeDown = (edge: ResizeEdge, e: React.PointerEvent<HTMLDivElement>) => {
    if (!sizeKey || !baseForResize) return;
    e.stopPropagation();
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    resizeDragRef.current = {
      edge,
      key: sizeKey,
      startX: e.clientX,
      startY: e.clientY,
      startW: shape.w,
      startH: shape.h,
      baseW: baseForResize.w,
      baseH: baseForResize.h,
    };
    setResizing(true);
    handleInteractingChange(true);
  };

  const handleResizeMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!resizeDragRef.current) return;
    resizeLatestPosRef.current = { x: e.clientX, y: e.clientY };
    if (resizeRafRef.current !== null) return;
    resizeRafRef.current = window.requestAnimationFrame(() => {
      resizeRafRef.current = null;
      const drag = resizeDragRef.current;
      const pos = resizeLatestPosRef.current;
      if (!drag || !pos) return;
      const dx = pos.x - drag.startX;
      const dy = pos.y - drag.startY;
      let nextW = drag.startW;
      let nextH = drag.startH;
      if (drag.edge === 'e' || drag.edge === 'se') nextW = drag.startW + dx * 2;
      if (drag.edge === 'w' || drag.edge === 'sw') nextW = drag.startW - dx * 2;
      if (drag.edge === 's' || drag.edge === 'se' || drag.edge === 'sw') nextH = drag.startH + dy;

      const clamped = clampPanelSize(
        drag.baseW,
        drag.baseH,
        { dw: nextW - drag.baseW, dh: nextH - drag.baseH },
        maxCanvasW,
        440,
      );
      setCustomSizes((prev) => {
        if (!clamped.isCustom) {
          if (!(drag.key in prev)) return prev;
          const next = { ...prev };
          delete next[drag.key];
          return next;
        }
        const cur = prev[drag.key];
        if (cur && cur.dw === clamped.dw && cur.dh === clamped.dh) return prev;
        return { ...prev, [drag.key]: { dw: clamped.dw, dh: clamped.dh } };
      });
    });
  };

  const finishResize = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!resizeDragRef.current) return;
    e.stopPropagation();
    if (resizeRafRef.current !== null) {
      window.cancelAnimationFrame(resizeRafRef.current);
      resizeRafRef.current = null;
    }
    resizeLatestPosRef.current = null;
    resizeDragRef.current = null;
    saveCustomSizes(customSizesRef.current);
    setResizing(false);
    handleInteractingChange(false);
  };

  const detached = toolbar || floating || showingAsk || showingVoice;
  const topOffset = toolbar ? toolbarTop : detached ? 10 : 0;
  const pillRadius =
    detached && !showingAsk && !showingVoice && !showingBanner && mode === 'collapsed'
      ? Math.round(shape.h / 2)
      : shape.r;
  const topRadius = detached ? pillRadius : 0;
  const isClosing = !showingAsk && !showingVoice && !showingBanner && mode === 'collapsed';
  const bubbleGap = detached ? 10 : 14;

  const inCollapsed = isClosing;
  if (inCollapsed) {
    orbitAnchorWRef.current = shape.w;
  }
  const orbitAnchorW = orbitAnchorWRef.current;
  const enterFromReturn = inCollapsed && !prevInCollapsedRef.current;
  useEffect(() => {
    prevInCollapsedRef.current = inCollapsed;
  }, [inCollapsed]);

  const orbitExitMode: OrbitExitMode =
    mode === 'peek'
      ? 'swallow'
      : mode === 'expanded' || showingAsk || showingVoice || showingBanner
        ? 'vanish'
        : 'merge';
  const orbitEnterDelay = enterFromReturn ? 0.045 : 0;
  const orbitMotionCtx = useMemo<OrbitMotionCtx>(
    () => ({
      exitMode: orbitExitMode,
      enterDelay: orbitEnterDelay,
    }),
    [orbitExitMode, orbitEnterDelay],
  );

  // 循环模式下彻底关闭所有左右伴随小球；经典模式下仅保留非计时器伴随圆泡（focus 已在 selectActivities 中排除）
  const showLeftBubble = !isTickerMode && inCollapsed && activities.leftBubble !== null;
  const showRightBubble = !isTickerMode && inCollapsed && activities.rightBubble !== null;
  const showToolbarClock = toolbarIdle && inCollapsed;

  const sendRegion = useMemo(
    () => createRegionSender((rects, sides, width) => void island.setRegion(rects, sides, width).catch(() => undefined), 700),
    [],
  );
  const prevResizingRef = useRef(false);
  const isLargeSurface = showingAsk || showingVoice || mode === 'expanded';
  const isMidSurface = !isLargeSurface && (showingBanner || mode === 'peek');
  // 拖拽缩放期间一次性上报覆盖最大可拖拽边界的宽松裁剪框，暂停逐帧 SetWindowRgn IPC；松手后立即回缩到精确区域
  const regionW = resizing ? Math.max(maxCanvasW, shape.w) : shape.w;
  const regionH = resizing ? Math.max(440, shape.h) : shape.h;
  useEffect(() => {
    const immediate = prevResizingRef.current && !resizing;
    prevResizingRef.current = resizing;
    const padX = resizing ? 34 : isLargeSurface ? 30 : isMidSurface ? 22 : REGION_PAD_X;
    const padB = resizing ? 44 : isLargeSurface ? 40 : isMidSurface ? 28 : REGION_PAD_BOTTOM;
    const rects = [
      islandPillBox(winW, regionW, regionH, padX, padB, topOffset),
      ...islandBubbleBoxes(
        winW,
        regionW,
        regionH,
        topOffset,
        showLeftBubble,
        showRightBubble,
        BUBBLE_SIZE,
        bubbleGap,
        12,
      ),
    ];
    sendRegion(rects, toolbar ? toolbarRegions : [], winW, immediate);
  }, [
    sendRegion,
    toolbar,
    toolbarRegions,
    winW,
    regionW,
    regionH,
    topOffset,
    showLeftBubble,
    showRightBubble,
    bubbleGap,
    resizing,
    isLargeSurface,
    isMidSurface,
  ]);

  const lang = i18n.language || 'zh-CN';

  const pillClasses = [
    'isl-pill',
    showingAsk ? 'is-ask' : showingVoice ? 'is-voice' : showingBanner ? 'is-banner' : `is-${mode}`,
    detached ? 'is-floating' : 'is-attached',
    showToolbarClock ? 'is-toolbar-clock' : '',
    glass ? 'is-glass' : '',
    livingIcons ? 'is-living-icons' : '',
    resizing ? 'is-resizing' : '',
    isCustomSize ? 'is-custom-size' : '',
    pinned ? 'is-pinned' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const pillTransition =
    reduce || resizing
      ? { duration: 0 }
      : isClosing
        ? CLOSE_SPRING
        : (showingAsk || showingVoice) && !floating && !toolbar
          ? ASK_DETACH_SPRING
          : OPEN_SPRING;

  const activeVariants = reduce ? reducedSwap : panelVariants;
  const askContentVariants = reduce ? reducedSwap : askVariants;
  const compactSwapVariants = reduce ? reducedSwap : compactCycleVariants;
  const compactWeatherFallback = !toolbar && !isTickerMode && weatherWidgetOn && weatherCompact;

  const renderWidget = (panel: IslandPanelId) => {
    switch (panel) {
      case 'calendar': return (
        <TodoCalendarPanel
          events={events} noteItems={noteItems} now={now} mondayFirst={mondayFirst} lang={lang}
          calendarOpen={calendarOpen} onToggleCalendar={() => setCalendarOpen((value) => !value)}
          onToggleTodo={handleToggleTodo} onToggleEventDone={handleToggleEventDone}
          onQuickAddTodo={handleQuickAddTodo} onOpenNote={(id) => void notes.openEditor(id).catch(() => undefined)}
          onInputFocusChange={setTodoTyping}
        />
      );
      case 'weather': return (
        <IslandWeatherPanel
          snap={weatherSnap} loading={weatherLoading} error={weatherError} unit={weatherUnit}
          cities={weatherCities} selectedIdx={weatherSelected} cardSize={weatherSize} resizing={resizing}
          now={now} lang={lang} onCycleSize={handleCycleWeatherSize} onRefresh={() => loadWeather(true)}
          onSelectCity={handleSelectWeatherCity} onAddCity={handleAddWeatherCity} onRemoveCity={handleRemoveWeatherCity}
          onInputFocusChange={setWeatherTyping} onInteractingChange={handleInteractingChange}
        />
      );
      case 'controls': return (
        <IslandControlsPanel
          toolbar={dropdown === 'controls'} batteryPct={sysSnap?.batteryPct}
          subView={controlsSub} onSubViewChange={setControlsSub}
          volume={sysSnap?.volume ?? 0.5} muted={sysSnap?.muted ?? false} micMuted={micMuted} keepAwake={keepAwake}
          islandStyle={floating ? 'floating' : 'attached'} glass={glass}
          onSetVolume={handleSetVolume} onToggleMic={handleToggleMic} onToggleAwake={handleToggleAwake}
          onCycleIslandStyle={handleCycleIslandStyle} onToggleGlass={handleToggleGlass}
          onOpenIslandStudio={handleOpenIslandStudio} onSyncSystem={handleSyncControlsSystem}
          onInteractingChange={handleInteractingChange} onInputFocusChange={setControlsTyping}
        />
      );
      case 'screentime': return (
        <IslandScreenTimePanel
          data={screenTimeData}
          restRemainMin={screenTimeRestRemainMin}
          mondayFirst={mondayFirst}
          toolbar={dropdown === 'screentime'}
          onBack={panels.length > 1 ? handleScreenTimeBack : undefined}
          onActionDone={handleScreenTimeActionDone}
        />
      );
      case 'focus': return (
        <IslandFocusPanel
          focus={focus} focusList={focusList} now={now} prefs={pomoPrefs}
          completedMode={completedMode} completedToday={completedToday}
          onUpdatePrefs={updatePomoPrefs} onStart={startQuickFocus} onToggle={toggleFocus}
          onExtend={extendFocus} onAdjustMs={adjustFocusMs} onStop={stopFocus}
          onDismissCompleted={() => setCompletedMode(null)} onInteractingChange={handleInteractingChange}
          onTypingChange={setFocusTyping}
        />
      );
      case 'shelf': return (
        <ShelfPanel
          clips={recentClips} files={shelfFiles} dragOver={fileDragOver} dropZone={dropZone}
          onCopyClip={handleCopyFromShelf} onPinClip={handlePinClip} onCopyFiles={handleCopyFiles}
          onZipFiles={handleZipFiles} onRevealFile={handleRevealFile} onPinFile={handlePinFile} onOcrFile={handleOcrFile}
          onRemoveFile={(path) => setShelfFiles((prev) => prev.filter((file) => file.path !== path))}
          onClearFiles={() => setShelfFiles([])} onCapture={handleCapture} onQuickNote={handleQuickNote}
        />
      );
      case 'system': return (
        <SystemPanel
          snap={sysSnap} cpuHistory={cpuHistory ?? []} micMuted={micMuted} keepAwake={keepAwake}
          onSetVolume={handleSetVolume} onToggleMic={handleToggleMic} onToggleAwake={handleToggleAwake}
          onInteractingChange={handleInteractingChange}
        />
      );
      case 'year': return <YearPanel now={now} yp={yp} lang={lang} />;
      default: return null;
    }
  };
  const dropdownShape = dropdown === 'weather' ? WEATHER_SHAPES[weatherSize]
    : dropdown === 'calendar' && calendarOpen ? { w: 660, h: 252 }
    : dropdown === 'screentime' ? { w: 644, h: 360 }
    : dropdown === 'focus' && focusList.length > 0 ? FOCUS_MULTI_SHAPE
    : dropdown === 'controls' ? (controlsSub === 'main' ? { w: 360, h: sysSnap?.batteryPct != null ? 434 : 390 } : { w: 440, h: 340 })
    : dropdown === 'units' ? { w: 324, h: 244 }
    : dropdown ? PANEL[dropdown] : null;

  const effectivePrimary =
    isTickerMode && !recording?.active && taskInfo === null ? activeTickerSlot.peekKind : activities.primary;
  const effectiveFocus =
    (isTickerMode && activeTickerSlot.focusId
      ? focusList.find((f) => f.id === activeTickerSlot.focusId)
      : null) ?? focus;

  return (
    <div
      className="isl-root"
      onContextMenu={(e) => {
        e.preventDefault();
        if (!askModeRef.current && !voiceOpenRef.current && modeRef.current !== 'expanded') {
          openAsk('ask');
        }
      }}
    >
      {toolbar && (
        <Suspense fallback={null}>
          <IslandToolbar
          width={winW}
          centerWidth={shape.w + (showLeftBubble || showRightBubble ? 2 * (BUBBLE_SIZE + bubbleGap) : 0)}
          centerIsClock={toolbarIdle}
          panels={toolbarPanels}
          active={dropdown}
          panelShape={dropdownShape}
          pendingTodos={pendingTodoCount}
          busy={typingActive}
          onUnitTyping={setUnitTyping}
          controlsSub={controlsSub}
          weather={weatherWidgetOn && weatherCompact ? weatherSnap : null}
          weatherUnit={weatherUnit}
          system={sysVisible ? sysSnap : null}
          glass={glass}
          now={now}
          focus={focus}
          screen={screenTimeWidgetOn && settings?.screenRecord?.enabled ? screenTimeData : null}
          privacy={!!settings?.screenRecord?.privacyBlur || !!(settings?.screenRecord?.enabled && (
            screenTimeData?.privacyBlur || screenTimeData?.privacyShield || screenTimeData?.scene === 'privacy'
          ))}
          shelfCount={shelfFiles.length}
          onRegions={setToolbarRegions}
          onCapture={() => handleCapture('normal')}
          onPanel={(panel, sub) => {
            setDropdown(panel);
            if (!panel) return;
            clearHoverTimer();
            setPinned(false);
            setMode('collapsed');
            setAskMode(null);
            setVoiceOpen(false);
            if (panel === 'controls') {
              setControlsSub(sub ?? 'main');
              setControlsTyping(false);
            }
          }}
        >
          {dropdown && dropdown !== 'units' && <Suspense fallback={null}>{renderWidget(dropdown)}</Suspense>}
        </IslandToolbar>
        </Suspense>
      )}
      {/* 液体融球滤镜定义：仅作用于纯色剪影层 .isl-goo，不影响文字、进度环与毛玻璃锐度 */}
      <svg className="isl-goo-defs" width="0" height="0" aria-hidden="true">
        <defs>
          <filter id="isl-metaball-goo" colorInterpolationFilters="sRGB" x="-35%" y="-90%" width="170%" height="280%">
            <feGaussianBlur in="SourceGraphic" stdDeviation="8" result="blur" />
            <feColorMatrix
              in="blur"
              mode="matrix"
              values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 22 -9"
              result="goo"
            />
          </filter>
        </defs>
      </svg>

      <LayoutGroup id="clipflow-island">
        {/* 伴随圆泡独立居中层（z-index: 1 位于主胶囊 2 之下）：收起态锁步跟随宽度，悬停/点击展开时冻结原地不向外甩动 */}
        <motion.div
          className="isl-orbits"
          initial={false}
          animate={{
            width: orbitAnchorW,
            y: topOffset,
          }}
          transition={reduce || resizing ? { duration: 0 } : isClosing ? CLOSE_SPRING : OPEN_SPRING}
        >
          {/* 液体融球剪影桥接层：仅在收起态纯分裂/合并时激活 */}
          <div className="isl-goo" aria-hidden="true">
            <AnimatePresence custom={orbitMotionCtx}>
              {showLeftBubble && activities.leftBubble && !reduce && (
                <OrbitGooPair
                  key={`goo-left-${activities.leftBubble}`}
                  side="left"
                  floating={detached}
                  glass={glass}
                  motionCtx={orbitMotionCtx}
                />
              )}
              {showRightBubble && activities.rightBubble && !reduce && (
                <OrbitGooPair
                  key={`goo-right-${activities.rightBubble}`}
                  side="right"
                  floating={detached}
                  glass={glass}
                  motionCtx={orbitMotionCtx}
                />
              )}
            </AnimatePresence>
          </div>

          {/* 左右伴随多活动小圆泡 */}
          <AnimatePresence custom={orbitMotionCtx}>
            {showLeftBubble && activities.leftBubble && (
              <OrbitBubble
                key={`bubble-left-${activities.leftBubble}`}
                side="left"
                kind={activities.leftBubble}
                floating={detached}
                glass={glass}
                reduce={reduce}
                motionCtx={orbitMotionCtx}
                media={media}
                artUrl={artUrl}
                accentColor={albumAccent}
                focus={focus}
                screenTime={screenTimeWidgetOn ? screenTimeData : null}
                upcoming={upcoming}
                weather={weatherWidgetOn ? weatherSnap : null}
                weatherUnit={weatherUnit}
                now={now}
                taskPct={taskInfo?.pct ?? 0}
                onSelect={handleBubbleSelect}
                onHover={clearHoverTimer}
              />
            )}
            {showRightBubble && activities.rightBubble && (
              <OrbitBubble
                key={`bubble-right-${activities.rightBubble}`}
                side="right"
                kind={activities.rightBubble}
                floating={detached}
                glass={glass}
                reduce={reduce}
                motionCtx={orbitMotionCtx}
                media={media}
                artUrl={artUrl}
                accentColor={albumAccent}
                focus={focus}
                screenTime={screenTimeWidgetOn ? screenTimeData : null}
                upcoming={upcoming}
                weather={weatherWidgetOn ? weatherSnap : null}
                weatherUnit={weatherUnit}
                now={now}
                taskPct={taskInfo?.pct ?? 0}
                onSelect={handleBubbleSelect}
                onHover={clearHoverTimer}
              />
            )}
          </AnimatePresence>
        </motion.div>

        <motion.div
          className={pillClasses}
          initial={false}
          animate={{
            width: shape.w,
            height: shape.h,
            y: topOffset,
            borderTopLeftRadius: topRadius,
            borderTopRightRadius: topRadius,
            borderBottomLeftRadius: pillRadius,
            borderBottomRightRadius: pillRadius,
          }}
          whileTap={
            !reduce && !resizing && !showingAsk && !showingVoice && !showingBanner && mode !== 'expanded'
              ? { scale: 0.975 }
              : undefined
          }
          transition={pillTransition}
          onClick={handlePillClick}
          onWheel={handleWheel}
        >
          <IslandSurface flares={!detached} glass={glass && !showToolbarClock} wave={showingAsk} waveBusy={askBusy} />
          {!showToolbarClock && <span className="isl-shadow" aria-hidden="true" />}
          {detached && !showToolbarClock && <span className="isl-rim" aria-hidden="true" />}

          <div
            className="isl-clip"
            onMouseEnter={() => {
              setTickerHoverPaused(true);
              startPeekTimer();
            }}
            onMouseLeave={() => setTickerHoverPaused(false)}
          >
            <IslandHeroMorph
              mode={mode}
              active={active}
              navDir={navDir}
              reduce={reduce}
              resizing={resizing}
              showingOverlay={showingAsk || showingVoice || showingBanner || showToolbarClock}
              primary={effectivePrimary}
              showLyricPill={showLyricPill}
              lyricsOpen={lyricsOpen}
              media={media}
              mediaActive={mediaActive}
              artUrl={artUrl}
              accentColor={albumAccent}
              focus={effectiveFocus}
              screenTime={screenTimeWidgetOn ? screenTimeData : null}
              upcoming={upcoming}
              weather={weatherWidgetOn ? weatherSnap : null}
              weatherCompact={compactWeatherFallback}
              sysSnap={sysSnap}
              yp={yp}
              taskProgress={taskInfo}
              micMuted={micMuted === true}
              keepAwake={keepAwake}
              now={now}
            />
            <AnimatePresence initial={false} custom={navDir}>
              {showingAsk ? (
                <motion.div
                  key={`ask-${askMode}`}
                  className="isl-content isl-content--ask"
                  style={{ width: shape.w, height: shape.h }}
                  custom={0}
                  variants={askContentVariants}
                  initial="initial"
                  animate="animate"
                  exit="exit"
                >
                  <Suspense fallback={null}>
                    <IslandAskPanel
                    mode={askMode}
                    attachedFile={askAttachment}
                    onClearAttachment={() => setAskAttachment(null)}
                    onModeChange={(m) => {
                      setAskHeight(m === 'translate' ? 268 : askAttachment ? 92 : 54);
                      setAskMode(m);
                    }}
                    onBusyChange={setAskBusy}
                    onHeightChange={setAskHeight}
                    onClose={closeAsk}
                  />
                  </Suspense>
                </motion.div>
              ) : showingVoice ? (
                <motion.div
                  key="voice-bar"
                  className="isl-content isl-content--voice"
                  style={{ width: shape.w, height: shape.h }}
                  custom={0}
                  variants={activeVariants}
                  initial="initial"
                  animate="animate"
                  exit="exit"
                >
                  <Suspense fallback={null}>
                    <IslandVoiceBar
                    autoTranscribe={settings?.notes?.voiceAutoTranscribe !== false}
                    onSaved={(msg) => {
                      setVoiceOpen(false);
                      setMode('collapsed');
                      loadNotes();
                      showBanner({ kind: 'notice', data: { kind: 'success', message: msg }, key: Date.now() });
                    }}
                    onCancel={() => {
                      setVoiceOpen(false);
                      if (!pointerInsideRef.current && !pinnedRef.current) {
                        setMode('collapsed');
                      }
                    }}
                  />
                  </Suspense>
                </motion.div>
              ) : showingBanner ? (
                <motion.div
                  key={`banner-${banner.kind}-${banner.key}`}
                  className="isl-content isl-content--banner"
                  style={{ width: shape.w, height: shape.h }}
                  custom={0}
                  variants={activeVariants}
                  initial="initial"
                  animate="animate"
                  exit="exit"
                >
                  <BannerContent
                    banner={banner}
                    screenTimeUiMode={settings?.screenRecord?.uiMode ?? 'full'}
                    onPinClip={handlePinClip}
                    onOpenClip={handleOpenClip}
                    onReminderAction={handleReminderAction}
                    onDismissBanner={() => {
                      clearBannerTimer();
                      setBanner(null);
                    }}
                  />
                </motion.div>
              ) : mode === 'expanded' ? (
                <motion.div
                  key="expanded-shell"
                  className="isl-content isl-content--shell"
                  initial={false}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0, transition: { duration: 0.1 } }}
                >
                  {/* 包 A-1 & B-2：极简顶栏图标 Tab 导航 + 右侧时钟 / 还原 / Pin 钉住 / 语音速记 / AI */}
                  <Suspense fallback={null}>
                    <LazyIslandCollectorBanner onOpenNote={(id) => void notes.openEditor(id).catch(() => undefined)} />
                  </Suspense>
                  <motion.div
                    className="isl-hdr"
                    initial={reduce ? { opacity: 0 } : { opacity: 0, y: -3 }}
                    animate={{ opacity: 1, y: 0, transition: { duration: 0.15, ease: [0.22, 1, 0.36, 1] } }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div className="isl-hdr__nav" role="tablist" aria-label={t('settings.island.widgets')}>
                      {panels.map((w) => {
                        const isAct = w === active;
                        const mediaPulse = w === 'media' && mediaActive && media?.playing && !isAct;
                        return (
                          <button
                            key={w}
                            type="button"
                            role="tab"
                            aria-selected={isAct}
                            className={`isl-hdr__tab${isAct ? ' is-active' : ''}`}
                            title={t(`island.${w}`)}
                            aria-label={t(`island.${w}`)}
                            onClick={() => switchPanel(w)}
                          >
                            {isAct && (
                              <motion.span
                                layoutId="isl-nav-pill"
                                className="isl-hdr__pill-bg"
                                transition={{ type: 'spring', stiffness: 520, damping: 36 }}
                              />
                            )}
                            <span className="isl-hdr__tab-ico">
                              <PanelTabIcon id={w} />
                            </span>
                            {mediaPulse && <i className="isl-hdr__pulse" style={{ background: albumAccent }} />}
                          </button>
                        );
                      })}
                    </div>

                    <div className="isl-hdr__right">
                      <strong className="isl-hdr__clock cn-numeric">{formatClock(now)}</strong>
                      {isCustomSize && (
                        <button
                          type="button"
                          className="isl-hdr__ibtn"
                          title={t('island.resetSize')}
                          aria-label={t('island.resetSize')}
                          onClick={resetCurrentSize}
                        >
                          <RotateCcw size={10} strokeWidth={2.3} />
                        </button>
                      )}
                      <button
                        type="button"
                        className={`isl-hdr__ibtn${pinned ? ' is-pinned' : ''}`}
                        title={pinned ? t('island.unpinIsland') : t('island.pinIsland')}
                        aria-label={pinned ? t('island.unpinIsland') : t('island.pinIsland')}
                        aria-pressed={pinned}
                        onClick={() => setPinned((v) => !v)}
                      >
                        <Pin size={10} strokeWidth={2.3} />
                      </button>
                      <button
                        type="button"
                        className="isl-hdr__ibtn is-mic"
                        title={t('island.voiceQuick')}
                        aria-label={t('island.voiceQuick')}
                        onClick={() => {
                          clearBannerTimer();
                          setBanner(null);
                          setVoiceOpen(true);
                        }}
                      >
                        <Mic size={10} strokeWidth={2.3} />
                      </button>
                      <button
                        type="button"
                        className="isl-hdr__ask"
                        title={t('island.askTitle')}
                        aria-label={t('island.askTitle')}
                        onClick={() => openAsk('ask')}
                      >
                        <Sparkles size={10} strokeWidth={2.3} />
                        <span>AI</span>
                      </button>
                    </div>
                  </motion.div>

                  {/* 面板主体：横向空间方向切换（.isl-panel-slide 已 position: absolute; inset: 0，无需 popLayout 注入 style 重排） */}
                  <div className="isl-panel-body">
                    <AnimatePresence initial={false} custom={navDir}>
                      <motion.div
                        key={`panel-${active}`}
                        className="isl-panel-slide"
                        custom={navDir}
                        variants={activeVariants}
                        initial="initial"
                        animate="animate"
                        exit="exit"
                      >
                        <Suspense fallback={null}>
                          {active === 'media' && (
                            <MediaPanel
                              media={media}
                              artUrl={artUrl}
                              accentColor={albumAccent}
                              lyrics={lyrics}
                              lyricsLoading={lyricsLoading}
                              lyricsOpen={lyricsOpen}
                              onToggleLyrics={() => setLyricsOpen((v) => !v)}
                              now={now}
                              volume={sysSnap?.volume}
                              muted={sysSnap?.muted}
                              onSetVolume={handleSetVolume}
                              canCycle={panels.length > 1}
                              heroManaged
                              onControl={handleMediaControl}
                              onCycleWidget={() => cycleWidget(1)}
                              onInteractingChange={handleInteractingChange}
                            />
                          )}
                          {renderWidget(active)}
                          {active === 'bento' && (
                            <BentoPanel
                              events={events}
                              focus={focus}
                              tick={tick}
                              report={report}
                              sysSnap={sysSnap}
                              cpuHistory={cpuHistory ?? []}
                              weather={weatherSnap}
                              weatherUnit={weatherUnit}
                              yp={yp}
                              now={now}
                              mondayFirst={mondayFirst}
                              lang={lang}
                              onStartQuickFocus={startQuickFocus}
                              onJumpPanel={(p) => switchPanel(p)}
                            />
                          )}
                          {active === 'input' && <InputPanel tick={tick} report={report} now={now} />}
                        </Suspense>
                      </motion.div>
                    </AnimatePresence>

                    {panels.length > 1 && (
                      <>
                        <button
                          type="button"
                          className="isl-nav-arrow isl-nav-arrow--prev"
                          aria-label={t('island.switchWidget')}
                          onClick={(e) => {
                            e.stopPropagation();
                            cycleWidget(-1);
                          }}
                        >
                          <ChevronLeft size={13} strokeWidth={2.4} />
                        </button>
                        <button
                          type="button"
                          className="isl-nav-arrow isl-nav-arrow--next"
                          aria-label={t('island.switchWidget')}
                          onClick={(e) => {
                            e.stopPropagation();
                            cycleWidget(1);
                          }}
                        >
                          <ChevronRight size={13} strokeWidth={2.4} />
                        </button>
                      </>
                    )}
                  </div>
                </motion.div>
              ) : mode === 'peek' ? (
                /* 包 A-1：重构统一 2 行微卡 PeekCard，消除原本第 1 行 240px 空白断层 */
                <motion.div
                  key={`peek-${effectivePrimary}-${effectiveFocus?.id ?? ''}`}
                  className="isl-content isl-content--peek"
                  custom={0}
                  variants={activeVariants}
                  initial="initial"
                  animate="animate"
                  exit="exit"
                >
                  <PeekCard
                    kind={effectivePrimary}
                    recording={recording}
                    media={media}
                    artUrl={artUrl}
                    accentColor={albumAccent}
                    focus={effectiveFocus}
                    screenTime={screenTimeWidgetOn ? screenTimeData : null}
                    upcoming={upcoming}
                    keepAwake={keepAwake}
                    micMuted={micMuted === true}
                    taskProgress={taskInfo}
                    weather={weatherWidgetOn ? weatherSnap : null}
                    weatherUnit={weatherUnit}
                    weatherCompact={compactWeatherFallback}
                    sysSnap={sysSnap}
                    yp={yp}
                    inputTick={tick}
                    inputReport={report}
                    heroManaged
                    now={now}
                    lang={lang}
                    onMediaControl={handleMediaControl}
                    onToggleFocus={toggleFocus}
                    onQuickCapture={() => handleCapture('normal')}
                    onOpenAsk={() => openAsk('ask')}
                  />
                </motion.div>
              ) : showToolbarClock ? (
                <motion.div
                  key="toolbar-clock"
                  className="isl-content isl-content--compact itb-clock"
                  custom={0}
                  variants={activeVariants}
                  initial="initial"
                  animate="animate"
                  exit="exit"
                >
                  <span>{toolbarDate(now, lang)}</span>
                  <strong>{formatClock(now)}</strong>
                </motion.div>
              ) : (
                <motion.div
                  key={
                    tickerCollapsed
                      ? `compact-ticker-${activeTickerSlot.key}`
                      : `compact-${activities.primary}`
                  }
                  className="isl-content isl-content--compact"
                  custom={tickerCollapsed ? tickerDir : 0}
                  variants={tickerCollapsed ? compactSwapVariants : activeVariants}
                  initial="initial"
                  animate="animate"
                  exit="exit"
                >
                  <CompactRow
                    kind={effectivePrimary}
                    recording={recording}
                    media={media}
                    artUrl={artUrl}
                    accentColor={albumAccent}
                    lyricLine={showLyricPill ? activeLyricText : null}
                    focus={effectiveFocus}
                    screenTime={screenTimeWidgetOn ? screenTimeData : null}
                    upcoming={upcoming}
                    keepAwake={keepAwake}
                    micMuted={micMuted === true}
                    taskProgress={taskInfo}
                    weather={weatherWidgetOn ? weatherSnap : null}
                    weatherUnit={weatherUnit}
                    weatherCompact={compactWeatherFallback}
                    sysSnap={sysSnap}
                    yp={yp}
                    inputTick={tick}
                    inputReport={report}
                    heroManaged
                    now={now}
                  />
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          {/* 展开态边缘与底角对称拖拽缩放手柄 */}
          {canResize && (
            <>
              <div
                className="isl-resize isl-resize--w"
                title={t('island.resizeHint')}
                onPointerDown={(e) => handleResizeDown('w', e)}
                onPointerMove={handleResizeMove}
                onPointerUp={finishResize}
                onPointerCancel={finishResize}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  resetCurrentSize();
                }}
              />
              <div
                className="isl-resize isl-resize--e"
                title={t('island.resizeHint')}
                onPointerDown={(e) => handleResizeDown('e', e)}
                onPointerMove={handleResizeMove}
                onPointerUp={finishResize}
                onPointerCancel={finishResize}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  resetCurrentSize();
                }}
              />
              {canResizeHeight && (
                <>
                  <div
                    className="isl-resize isl-resize--s"
                    title={t('island.resizeHint')}
                    onPointerDown={(e) => handleResizeDown('s', e)}
                    onPointerMove={handleResizeMove}
                    onPointerUp={finishResize}
                    onPointerCancel={finishResize}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      resetCurrentSize();
                    }}
                  >
                    <i aria-hidden="true" />
                  </div>
                  <div
                    className="isl-resize isl-resize--sw"
                    title={t('island.resizeHint')}
                    onPointerDown={(e) => handleResizeDown('sw', e)}
                    onPointerMove={handleResizeMove}
                    onPointerUp={finishResize}
                    onPointerCancel={finishResize}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      resetCurrentSize();
                    }}
                  />
                  <div
                    className="isl-resize isl-resize--se"
                    title={t('island.resizeHint')}
                    onPointerDown={(e) => handleResizeDown('se', e)}
                    onPointerMove={handleResizeMove}
                    onPointerUp={finishResize}
                    onPointerCancel={finishResize}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      resetCurrentSize();
                    }}
                  />
                </>
              )}
              <AnimatePresence>
                {resizing && (
                  <motion.span
                    className="isl-resize-hud cn-numeric"
                    initial={{ opacity: 0, y: 4, scale: 0.92 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: 3, scale: 0.94 }}
                    transition={{ duration: 0.14 }}
                  >
                    {isCustomSize ? `${shape.w} × ${shape.h}` : t('island.sizeAutoSnap')}
                  </motion.span>
                )}
              </AnimatePresence>
            </>
          )}
        </motion.div>
      </LayoutGroup>
    </div>
  );
}
