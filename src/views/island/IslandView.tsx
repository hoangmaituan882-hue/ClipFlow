import { appendNoteTodo, setNoteTodo } from '@/views/notes/noteTodoActions';
// 屏幕顶部「灵动岛」。
//
// 岛体形态、弹簧参数与窗口裁剪方案移植自 Bloom（https://github.com/little-systems/bloom ，GPL-3.0）；
// 统一顶栏图标导航、同页 2 行歌词展宽、封面共享飞行、两段式待办月历、双卡轻组件、
// 三槽语境化文件工作台、Liquid Glass 材质、脱离式 AI 问答/速算/翻译与一键语音速记全面融合。

import './island.css';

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
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useEvent } from '@/lib/events';
import { capture, clipboard, inputStats, island, notes, screenRecord, system } from '@/lib/ipc';
import { isMac } from '@/lib/platform';
import { useSettingsStore } from '@/lib/settings';
import type {
  CaptureIntent,
  ClipItem,
  InputReport,
  InputStatsTick,
  IslandControlsSnapshot,
  IslandScreenTimePayload,
  IslandSystemSnapshot,
  LyricsData,
  MediaSnapshot,
  NoteItem,
  NoteTrigger,
  WeatherCity,
  WeatherSnapshot,
  WeatherUnit,
} from '@/lib/types';
import { playNoteReminderChime } from '@/views/notes/noteSound';

import { extractAlbumAccent } from './albumColor';
import { resetAudioLevel } from './audioLevelStore';
import { IslandAskPanel, type AskAttachedFile, type AskOverlayMode } from './IslandAskPanel';
import { IslandCollectorBanner } from './IslandCollectorBanner';
import { BentoPanel } from './IslandBentoPanel';
import { IslandControlsPanel, preloadControlsSnapshot, type ControlsSubView } from './IslandControlsPanel';
import {
  activeFocus,
  activeLyricIndex,
  adaptiveLyricPillWidth,
  clampPanelSize,
  computeAdaptiveScale,
  extractNoteTodos,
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
  type FocusTimerMode,
  type IslandEvent,
  type IslandPanelId,
  type IslandSizeDelta,
  type IslandTodoItem,
  type IslandWidgetId,
  type QuickFocusTimer,
  type RecordingState,
} from './islandData';
import { ShelfPanel, type DropZoneKind, type ShelfFileItem } from './IslandExtraWidgets';
import { IslandFocusPanel, loadPomodoroPrefs, savePomodoroPrefs, type PomodoroPrefs } from './IslandFocusPanel';
import { IslandHeroMorph } from './IslandHeroMorph';
import { CLOSE_SPRING, OPEN_SPRING, peekDelay } from './islandMotion';
import {
  BannerContent,
  MediaPanel,
  OrbitBubble,
  OrbitGooPair,
  type IslandBanner,
  type MediaAction,
  type OrbitExitMode,
  type OrbitMotionCtx,
} from './IslandLive';
import { IslandSurface } from './IslandSurface';
import { IslandScreenTimePanel } from './IslandScreenTimePanel';
import { SystemPanel } from './IslandSystemPanel';
import { IslandToolbar } from './IslandToolbar';
import { TodoCalendarPanel } from './IslandTodoCalendar';
import { IslandVoiceBar } from './IslandVoiceBar';
import { IslandWeatherPanel, type WeatherCardSize } from './IslandWeatherPanel';
import {
  CompactRow,
  InputPanel,
  PeekCard,
  YearPanel,
} from './IslandWidgets';
import { createRegionSender, islandBubbleBoxes, islandPillBox, type RegionRect } from './regionSender';
import { appendCpuSample, type CpuSample } from './systemMonitor';
import { toolbarClock, toolbarDate, toolbarTop, type ToolbarPanel } from './toolbarLayout';

type Mode = 'collapsed' | 'peek' | 'expanded';

interface Shape {
  w: number;
  h: number;
  r: number;
}

const COLLAPSED: Shape = { w: 228, h: 34, r: 12 };
const PEEK: Shape = { w: 308, h: 64, r: 24 };
const VOICE_SHAPE: Shape = { w: 396, h: 56, r: 28 };
const PANEL: Record<IslandPanelId, Shape> = {
  media: { w: 422, h: 204, r: 30 },
  calendar: { w: 424, h: 206, r: 30 },
  weather: { w: 458, h: 198, r: 30 },
  controls: { w: 440, h: 244, r: 30 },
  screentime: { w: 432, h: 176, r: 30 },
  bento: { w: 424, h: 184, r: 30 },
  shelf: { w: 440, h: 244, r: 30 },
  focus: { w: 436, h: 192, r: 30 },
  system: { w: 432, h: 200, r: 30 },
  year: { w: 420, h: 184, r: 30 },
  input: { w: 420, h: 184, r: 30 },
};

const WEATHER_SHAPES: Record<WeatherCardSize, Shape> = {
  compact: { w: 458, h: 198, r: 30 },
  medium: { w: 428, h: 352, r: 30 },
  tall: { w: 396, h: 438, r: 30 },
};

type ResizeEdge = 'w' | 'e' | 's' | 'sw' | 'se';

const SIZE_STORAGE_KEY = 'clipflow-island-panel-sizes';
const POMO_COUNT_KEY = 'clipflow-island-pomo-today';

function todayKey(): string {
  const d = new Date();
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function loadCompletedToday(): number {
  try {
    const raw = window.localStorage.getItem(POMO_COUNT_KEY);
    if (!raw) return 0;
    const p = JSON.parse(raw) as { day?: string; count?: number };
    return p.day === todayKey() && typeof p.count === 'number' ? p.count : 0;
  } catch {
    return 0;
  }
}

function saveCompletedToday(count: number) {
  try {
    window.localStorage.setItem(POMO_COUNT_KEY, JSON.stringify({ day: todayKey(), count }));
  } catch {
    // ignore storage errors
  }
}

function loadCustomSizes(): Record<string, IslandSizeDelta> {
  try {
    const raw = window.localStorage.getItem(SIZE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, IslandSizeDelta> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        v &&
        typeof v === 'object' &&
        typeof (v as IslandSizeDelta).dw === 'number' &&
        typeof (v as IslandSizeDelta).dh === 'number'
      ) {
        out[k] = { dw: (v as IslandSizeDelta).dw, dh: (v as IslandSizeDelta).dh };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function saveCustomSizes(sizes: Record<string, IslandSizeDelta>) {
  try {
    window.localStorage.setItem(SIZE_STORAGE_KEY, JSON.stringify(sizes));
  } catch {
    // ignore storage errors
  }
}

function bannerShape(b: IslandBanner): Shape {
  switch (b.kind) {
    case 'volume':
      return { w: 288, h: 48, r: 22 };
    case 'device':
      return { w: 326, h: 74, r: 26 };
    case 'power':
      return { w: 316, h: 72, r: 26 };
    case 'reminder':
      return { w: 346, h: 64, r: 24 };
    case 'weatherAlert':
      return { w: 356, h: 64, r: 24 };
    case 'drift':
      return { w: 416, h: 72, r: 26 };
    case 'copy':
      return b.clip.type === 'otp' ? { w: 348, h: 68, r: 26 } : { w: 326, h: 58, r: 24 };
    case 'notice':
      return { w: b.data.message.length > 18 ? 344 : 296, h: 48, r: 22 };
  }
}

function bannerDurationMs(b: IslandBanner): number {
  switch (b.kind) {
    case 'volume':
      return 1600;
    case 'device':
      return 3200;
    case 'power':
      return 3000;
    case 'reminder':
      return 5200;
    case 'weatherAlert':
      return 5600;
    case 'drift':
      return 8500;
    case 'copy':
      return b.clip.type === 'otp' ? 4200 : 2600;
    case 'notice':
      return b.data.kind === 'error' ? 3600 : 2600;
  }
}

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

function normalizePct(v: number | null | undefined): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return 0;
  return v <= 1 ? Math.round(v * 100) : Math.round(Math.min(100, Math.max(0, v)));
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
  const [quickFocus, setQuickFocus] = useState<QuickFocusTimer | null>(null);
  const [pomoPrefs, setPomoPrefs] = useState<PomodoroPrefs>(loadPomodoroPrefs);
  const [completedMode, setCompletedMode] = useState<'focus' | 'break' | null>(null);
  const [completedToday, setCompletedToday] = useState<number>(loadCompletedToday);
  const [now, setNow] = useState(() => Date.now());
  const [tick, setTick] = useState<InputStatsTick | null>(null);
  const [report, setReport] = useState<InputReport | null>(null);
  const [recentClips, setRecentClips] = useState<ClipItem[]>([]);
  const [shelfFiles, setShelfFiles] = useState<ShelfFileItem[]>([]);
  const [fileDragOver, setFileDragOver] = useState(false);
  const [dropZone, setDropZone] = useState<DropZoneKind>('stage');
  const [sysSnap, setSysSnap] = useState<IslandSystemSnapshot | null>(null);
  const [cpuHistory, setCpuHistory] = useState<CpuSample[] | null>(null);
  const [micMuted, setMicMuted] = useState<boolean | null>(null);
  const [keepAwake, setKeepAwake] = useState(false);

  // 实时活动：媒体 / 歌词 / 声波 / 封面主题色 / 录屏 / 内部后台进度 / 临时提示胶囊
  const [media, setMedia] = useState<MediaSnapshot | null>(null);
  const [artUrl, setArtUrl] = useState<string | null>(null);
  const [albumAccent, setAlbumAccent] = useState('#ff4560');
  const [lyrics, setLyrics] = useState<LyricsData | null>(null);
  const [lyricsLoading, setLyricsLoading] = useState(false);
  const [lyricsOpen, setLyricsOpen] = useState(false);
  const [recording, setRecording] = useState<RecordingState | null>(null);
  const [taskInfo, setTaskInfo] = useState<{ label: string; pct: number } | null>(null);
  const [banner, setBanner] = useState<IslandBanner | null>(null);
  const [screenTimeData, setScreenTimeData] = useState<IslandScreenTimePayload | null>(null);

  // 两段式待办月历、天气状态、一键语音速记与脱离式 AI 问答 / 翻译胶囊
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [todoTyping, setTodoTyping] = useState(false);
  const [weatherSnap, setWeatherSnap] = useState<WeatherSnapshot | null>(null);
  const [weatherLoading, setWeatherLoading] = useState(false);
  const [weatherError, setWeatherError] = useState<string | null>(null);
  const [weatherTyping, setWeatherTyping] = useState(false);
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
  const customSizesRef = useRef(customSizes);
  customSizesRef.current = customSizes;

  useEffect(() => {
    const onResize = () => {
      setScreenW(window.screen?.availWidth || 1920);
      setWinW(window.innerWidth || 920);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const hoverTimerRef = useRef<number | null>(null);
  const bannerTimerRef = useRef<number | null>(null);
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
  const bannerRef = useRef(banner);
  bannerRef.current = banner;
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

  /* ── 数据加载与实时订阅 ── */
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
    void island
      .mediaGet()
      .then((snap) => {
        if (snap) setMedia(snap);
      })
      .catch(() => undefined);
    void island
      .systemGet()
      .then((snap) => {
        setSysSnap(snap);
        setMicMuted(snap.micMuted);
        setKeepAwake(snap.keepAwake);
      })
      .catch(() => undefined);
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
  useEvent('island-media', (snap) => setMedia(snap));
  useEvent('island-weather', (snap) => {
    setWeatherSnap(snap);
    setWeatherError(null);
    setWeatherLoading(false);
  });

  const weatherWidgetOn = baseWidgets.includes('weather');
  const weatherCityKey = useMemo(() => {
    if (weatherSelected >= 0 && weatherSelected < weatherCities.length) {
      const c = weatherCities[weatherSelected]!;
      return `${weatherSelected}:${c.locationId || `${c.latitude.toFixed(2)},${c.longitude.toFixed(2)}`}`;
    }
    return 'auto';
  }, [weatherSelected, weatherCities]);

  const loadWeather = useCallback((force = false) => {
    setWeatherLoading(true);
    setWeatherError(null);
    void island
      .weatherGet(force)
      .then((snap) => {
        setWeatherSnap(snap);
        setWeatherLoading(false);
      })
      .catch((err) => {
        setWeatherError(err instanceof Error ? err.message : String(err));
        setWeatherLoading(false);
      });
  }, []);

  // 收起态显示天气且启用天气组件时，挂载与切换城市即刻同步一次
  useEffect(() => {
    if (!weatherWidgetOn || !weatherCompact) return;
    loadWeather(false);
  }, [weatherWidgetOn, weatherCompact, weatherCityKey, loadWeather]);

  // 展开天气或 Bento 页时按需拉取（命中后端 15 分钟缓存时零网络开销）
  useEffect(() => {
    if (!weatherWidgetOn) return;
    if (dropdown === 'weather' || (mode === 'expanded' && (active === 'weather' || active === 'bento'))) {
      loadWeather(false);
    }
  }, [mode, active, dropdown, weatherWidgetOn, weatherCityKey, loadWeather]);

  const handleSelectWeatherCity = useCallback(
    (idx: number) => {
      void useSettingsStore
        .getState()
        .update((d) => {
          d.island.weatherSelected = idx;
        })
        .then(() => loadWeather(false))
        .catch(() => undefined);
    },
    [loadWeather],
  );

  const handleAddWeatherCity = useCallback(
    (city: WeatherCity) => {
      void useSettingsStore
        .getState()
        .update((d) => {
          const list = d.island.weatherCities ?? [];
          const existing = list.findIndex(
            (c) =>
              (c.locationId && city.locationId && c.locationId === city.locationId && c.name === city.name) ||
              (c.name === city.name && Math.abs(c.latitude - city.latitude) < 0.02 && Math.abs(c.longitude - city.longitude) < 0.02),
          );
          if (existing >= 0) {
            d.island.weatherSelected = existing;
          } else {
            const next = [...list, city].slice(0, 10);
            d.island.weatherCities = next;
            d.island.weatherSelected = next.length - 1;
          }
        })
        .then(() => loadWeather(false))
        .catch(() => undefined);
    },
    [loadWeather],
  );

  const handleCycleWeatherSize = useCallback(() => {
    const nextSize: WeatherCardSize = weatherSize === 'compact' ? 'medium' : weatherSize === 'medium' ? 'tall' : 'compact';
    void useSettingsStore
      .getState()
      .update((d) => {
        d.island.weatherCardSize = nextSize;
      })
      .catch(() => undefined);
    setCustomSizes((prev) => {
      if (!('weather' in prev)) return prev;
      const next = { ...prev };
      delete next.weather;
      saveCustomSizes(next);
      return next;
    });
  }, [weatherSize]);

  const handleRemoveWeatherCity = useCallback(
    (idx: number) => {
      void useSettingsStore
        .getState()
        .update((d) => {
          const list = [...(d.island.weatherCities ?? [])];
          if (idx < 0 || idx >= list.length) return;
          list.splice(idx, 1);
          d.island.weatherCities = list;
          if (d.island.weatherSelected === idx) {
            d.island.weatherSelected = -1;
          } else if (d.island.weatherSelected > idx) {
            d.island.weatherSelected -= 1;
          }
        })
        .then(() => loadWeather(false))
        .catch(() => undefined);
    },
    [loadWeather],
  );

  // 录屏实时活动
  useEvent('gif-state', (ev) => {
    if (ev.active) {
      setRecording({ active: true, elapsedMs: 0, frames: 0 });
    } else {
      setRecording(null);
    }
  });
  useEvent('gif-progress', (p) => {
    setRecording((prev) => (prev ? { active: true, elapsedMs: p.elapsedMs, frames: p.frames } : null));
  });

  // 包 C：ClipFlow 内部长耗时任务实时进度环（模型下载、长截图拼接、应用更新）
  useEvent('ocr-engine-download', (d) => {
    if (!d.stage || d.error) {
      setTaskInfo(null);
    } else {
      setTaskInfo({
        label: d.stage === 'extracting' ? t('island.taskExtracting') : t('island.taskOcrDownload'),
        pct: normalizePct(d.progress),
      });
    }
  });
  useEvent('ocr-latex-download', (d) => {
    if (!d.stage || d.error) {
      setTaskInfo(null);
    } else {
      setTaskInfo({
        label: d.stage === 'extracting' ? t('island.taskExtracting') : t('island.taskLatexDownload'),
        pct: normalizePct(d.progress),
      });
    }
  });
  useEvent('longshot-state', (s) => {
    if (s.active) {
      setTaskInfo({ label: t('island.taskLongshot'), pct: 12 });
    } else {
      setTaskInfo(null);
    }
  });
  useEvent('longshot-progress', (p) => {
    setTaskInfo({
      label: `${t('island.taskLongshot')} · ${p.frames}f`,
      pct: Math.min(96, Math.max(15, p.frames * 12)),
    });
  });
  useEvent('update-status', (u) => {
    if (u.stage === 'downloading' || u.stage === 'verifying' || u.stage === 'installing') {
      setTaskInfo({
        label: t('island.taskUpdating'),
        pct: normalizePct(u.progress),
      });
    } else {
      setTaskInfo((prev) => (prev?.label === t('island.taskUpdating') ? null : prev));
    }
  });

  // 仅曲目封面标识变化时拉一次封面并提取点缀色
  const artKey = showMedia && media?.active && media.hasArt ? media.artKey : '';
  useEffect(() => {
    if (!artKey) {
      setArtUrl(null);
      setAlbumAccent('#ff4560');
      return;
    }
    let cancelled = false;
    void island
      .mediaArt()
      .then((url) => {
        if (cancelled) return;
        setArtUrl(url);
        return extractAlbumAccent(url);
      })
      .then((accent) => {
        if (!cancelled && accent) setAlbumAccent(accent);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [artKey]);

  // 仅在启用收起态歌词胶囊（且正在播放）或手动展开歌词栏时按曲目拉取 LRCLIB 同步歌词
  const trackKey =
    showMedia && media?.active && media.title.trim()
      ? `${media.title}|${media.artist}|${media.album}|${Math.round(media.durationMs / 1000)}`
      : '';
  const wantLyrics = Boolean(trackKey && ((lyricPillOn && media?.playing) || lyricsOpen));
  useEffect(() => {
    if (!trackKey) {
      setLyrics(null);
      setLyricsLoading(false);
      setLyricsOpen(false);
      return;
    }
    if (!wantLyrics) return;
    let cancelled = false;
    setLyricsLoading(true);
    void island
      .lyricsGet(media?.title ?? '', media?.artist ?? '', media?.album ?? '', media?.durationMs ?? 0)
      .then((data) => {
        if (cancelled) return;
        setLyrics(data);
        setLyricsLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setLyrics(null);
        setLyricsLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trackKey, wantLyrics]);

  /* ── 临时提示胶囊生命周期 ── */
  const clearBannerTimer = useCallback(() => {
    if (bannerTimerRef.current !== null) {
      window.clearTimeout(bannerTimerRef.current);
      bannerTimerRef.current = null;
    }
  }, []);

  const scheduleBannerDismiss = useCallback(
    (ms: number) => {
      clearBannerTimer();
      bannerTimerRef.current = window.setTimeout(() => {
        bannerTimerRef.current = null;
        if (pointerInsideRef.current || interactingRef.current) return;
        setBanner(null);
      }, ms);
    },
    [clearBannerTimer],
  );

  const showBanner = useCallback(
    (next: IslandBanner) => {
      if (askModeRef.current || voiceOpenRef.current) return;
      setNavDir(0);
      setBanner(next);
      scheduleBannerDismiss(bannerDurationMs(next));
    },
    [scheduleBannerDismiss],
  );

  useEffect(() => clearBannerTimer, [clearBannerTimer]);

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
    [clearBannerTimer],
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
            if (bannerTimerRef.current !== null) {
              window.clearTimeout(bannerTimerRef.current);
              bannerTimerRef.current = null;
            }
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
          setFileDragOver(false);
          setDropZone('stage');
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [openAsk]);

  /* ── 键盘焦点管理 ── */
  const typingActive = askMode !== null || todoTyping || weatherTyping || controlsTyping || unitTyping;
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
    if (mode !== 'expanded' || active !== 'media') {
      setLyricsOpen(false);
    }
    if (dropdown !== 'units') setUnitTyping(false);
  }, [mode, active, dropdown]);

  useEvent('island-volume', (data) => {
    setSysSnap((s) => (s ? { ...s, volume: data.level, muted: data.muted } : s));
    if (!showHud || askModeRef.current || voiceOpenRef.current) return;
    if (
      Date.now() < suppressVolUntilRef.current ||
      dropdown === 'system' || dropdown === 'controls' ||
      (modeRef.current === 'expanded' && (active === 'system' || active === 'controls'))
    ) {
      return;
    }
    setBanner((prev) => {
      const next: IslandBanner = { kind: 'volume', data, key: prev?.kind === 'volume' ? prev.key : Date.now() };
      scheduleBannerDismiss(bannerDurationMs(next));
      return next;
    });
  });

  useEvent('island-device', (data) => {
    if (!showHud) return;
    showBanner({ kind: 'device', data, key: Date.now() });
  });

  useEvent('island-power', (data) => {
    if (!showHud) return;
    showBanner({ kind: 'power', data, key: Date.now() });
  });

  useEvent('island-notice', (data) => {
    showBanner({ kind: 'notice', data, key: Date.now() });
  });

  useEvent('island-weather-alert', (data) => {
    showBanner({ kind: 'weatherAlert', data, key: Date.now() });
  });

  useEvent('screen-record-island', (payload) => {
    setScreenTimeData(payload);
    if (
      payload.triggerDriftBanner &&
      modeRef.current !== 'expanded' &&
      bannerRef.current?.kind !== 'drift'
    ) {
      showBanner({ kind: 'drift', data: payload, key: Date.now() });
    }
  });

  useEvent('notes-trigger-fired', (p) => {
    loadTriggers();
    if (!replaceToasts) return;
    showBanner({
      kind: 'reminder',
      title: p.trigger.linePreview.trim() || p.trigger.rawToken,
      trigger: p.trigger,
      key: Date.now(),
    });
  });

  useEvent('clipboard-changed', (p) => {
    clipsDirtyRef.current = true;
    if (dropdown === 'shelf' || (modeRef.current === 'expanded' && activeRef.current === 'shelf')) {
      loadRecentClips();
    }
    if (
      !showCopy ||
      !p.isNew ||
      dropdown !== null ||
      modeRef.current === 'expanded' ||
      askModeRef.current !== null ||
      voiceOpenRef.current ||
      Date.now() < suppressCopyUntilRef.current
    ) {
      return;
    }
    void clipboard
      .get(p.id)
      .then((clip) => {
        if (modeRef.current === 'expanded' || askModeRef.current !== null || voiceOpenRef.current) return;
        showBanner({ kind: 'copy', clip, key: Date.now() });
      })
      .catch(() => undefined);
  });

  /* ── 活动排布与面板序列 ── */
  const mediaPlaying = showMedia && Boolean(media?.active && media.playing);
  // 暂停的浏览器视频/音乐不常驻显示播放器状态；若用户正停留在展开的媒体面板内手动暂停，保留当前页以便随时续播，收起或切页后自动隐藏
  const mediaActive = mediaPlaying || (mode === 'expanded' && active === 'media' && showMedia && Boolean(media?.active));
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
  const todos = useMemo(() => extractNoteTodos(noteItems), [noteItems]);
  const focus = useMemo(() => activeFocus(triggers, now, quickFocus), [triggers, now, quickFocus]);
  const upcoming = useMemo(() => nextEvent(events, now), [events, now]);
  const yp = useMemo(() => yearProgress(now), [now]);

  // 岛内快捷专注/休息计时器自然到期：播放轻柔木质提示音 + 累加今日番茄数 + 进入完成衔接态
  useEffect(() => {
    if (!quickFocus || quickFocus.paused || quickFocus.mode === 'stopwatch') return;
    if (now < quickFocus.endAtMs) return;
    const finishedMode = quickFocus.mode === 'break' ? 'break' : 'focus';
    setQuickFocus(null);
    setCompletedMode(finishedMode);
    if (finishedMode === 'focus') {
      setCompletedToday((prev) => {
        const next = prev + 1;
        saveCompletedToday(next);
        return next;
      });
    }
    if (pomoPrefs.soundOn && settings?.notes?.reminderSound !== false) {
      playNoteReminderChime();
    }
    if (modeRef.current !== 'expanded' || active !== 'focus') {
      showBanner({
        kind: 'reminder',
        title: finishedMode === 'break' ? t('island.breakDone') : t('island.focusDone'),
        trigger: null,
        key: Date.now(),
      });
    }
  }, [quickFocus, now, pomoPrefs.soundOn, settings?.notes?.reminderSound, showBanner, t, active]);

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

  const showingAsk = askMode !== null;
  const showingVoice = !showingAsk && voiceOpen;
  const showingBanner = !showingAsk && !showingVoice && banner !== null;
  const adaptiveScale = useMemo(() => computeAdaptiveScale(sizeMode, screenW), [sizeMode, screenW]);
  const lyricPillW = useMemo(
    () => adaptiveLyricPillWidth(activeLyricText, adaptiveScale),
    [activeLyricText, adaptiveScale],
  );
  const showLyricPill =
    !showingAsk &&
    !showingVoice &&
    !showingBanner &&
    mode === 'collapsed' &&
    lyricPillOn &&
    activities.primary === 'media' &&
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
  // 仅在屏幕上存在秒级动态数字（录屏、番茄钟、近场日程倒计时、媒体播放进度条）时才 1Hz 刷新；
  // 其余收起态与静态面板（命令中心 / 天气 / 托盘 / 年度 / 输入统计）精确对齐整分钟边界，每分钟仅刷新 1 次
  const fastTick =
    Boolean(recording?.active) ||
    (focus !== null && !focus.paused) ||
    calendarFastTick ||
    (mediaActive && Boolean(media?.playing) && mode === 'expanded' && active === 'media');

  useEffect(() => {
    setNow(Date.now());
    if (lyricsLive || fastTick) {
      const id = window.setInterval(() => setNow(Date.now()), lyricsLive ? 500 : 1000);
      return () => window.clearInterval(id);
    }
    let tid: number | null = null;
    const scheduleMinute = () => {
      const msToNextMin = Math.max(250, 60_000 - (Date.now() % 60_000) + 50);
      tid = window.setTimeout(() => {
        setNow(Date.now());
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

  const eqVisible =
    mediaActive &&
    Boolean(media?.playing) &&
    !showingBanner &&
    !showingAsk &&
    !showingVoice &&
    (mode === 'expanded' ||
      activities.primary === 'media' ||
      (mode === 'collapsed' && !artUrl && (activities.leftBubble === 'media' || activities.rightBubble === 'media')));

  useEffect(() => {
    void island.watchAudioLevels(eqVisible).catch(() => undefined);
    if (!eqVisible) resetAudioLevel();
    return () => {
      void island.watchAudioLevels(false).catch(() => undefined);
    };
  }, [eqVisible]);

  // 展开「系统状态」或「双卡轻组件」时订阅 1Hz 系统遥测，平时 0 轮询开销
  const sysVisible = dropdown === 'system' || (
    !showingAsk && !showingVoice && !showingBanner && mode === 'expanded' && (active === 'system' || active === 'bento')
  );
  useEffect(() => {
    if (!sysVisible) {
      setCpuHistory(null);
      void island.watchSystem(false).catch(() => undefined);
      return;
    }
    void island.watchSystem(true).catch(() => undefined);
    return () => {
      void island.watchSystem(false).catch(() => undefined);
    };
  }, [sysVisible]);

  useEvent('island-system', (snap) => {
    if (!sysVisible) return;
    setSysSnap(snap);
    setMicMuted(snap.micMuted);
    setKeepAwake(snap.keepAwake);
    const at = Date.now();
    setCpuHistory((history) => appendCpuSample(history, snap, at));
  });

  // 展开灵动岛后延迟 260ms 后台静默预热命令中心与最近剪贴板（完全避开展开动画帧），滚切时首帧即完整、零卡顿零闪烁
  useEffect(() => {
    if (mode !== 'expanded') return;
    const tid = window.setTimeout(() => {
      if (panels.includes('controls')) void preloadControlsSnapshot();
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
    const load = () =>
      void inputStats
        .report({ range: 'day' })
        .then(setReport)
        .catch(() => undefined);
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
  }, [clearHoverTimer]);

  useEvent('island-hover', (p) => {
    pointerInsideRef.current = p.inside;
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

      // 4. 纵向列表（日历待办 / 暂存文件 / 天气预报 / 城市列表 / 命令中心二级列表）：
      //    内容不多无需滚动时自动放行给灵动岛切页；真正溢出时纵向滚轮留给列表，横向手势仍可切页
      const vertEl = target.closest(
        '.isl-todo__items, .isl-shelf__files, .isl-wb__days, .isl-wb__drawer-body, .isl-w__picker-list, .isl-cc__sub-body',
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
    if (Math.abs(delta) < 4 || performance.now() - lastWheelRef.current < 280) return;
    lastWheelRef.current = performance.now();
    if (bannerRef.current || modeRef.current !== 'expanded') {
      if (delta > 0) expandTo(undefined, 0);
      return;
    }
    cycleWidget(delta > 0 ? 1 : -1);
  };

  const handleSyncControlsSystem = useCallback((snap: IslandControlsSnapshot) => {
    setSysSnap((prev) => {
      if (
        prev &&
        prev.volume === snap.volume &&
        prev.muted === snap.muted &&
        prev.micMuted === snap.micMuted &&
        prev.keepAwake === snap.keepAwake
      ) {
        return prev;
      }
      return prev
        ? { ...prev, volume: snap.volume, muted: snap.muted, micMuted: snap.micMuted, keepAwake: snap.keepAwake }
        : prev;
    });
    setMicMuted((prev) => (prev === snap.micMuted ? prev : snap.micMuted));
    setKeepAwake((prev) => (prev === snap.keepAwake ? prev : snap.keepAwake));
  }, []);

  /* ── 动作回调 ── */
  const handleMediaControl = useCallback((action: MediaAction, positionMs?: number) => {
    if (action === 'toggle') {
      setMedia((m) => (m ? { ...m, playing: !m.playing, updatedAtMs: Date.now() } : m));
    } else if (action === 'seek' && positionMs !== undefined) {
      setMedia((m) => (m ? { ...m, positionMs, updatedAtMs: Date.now() } : m));
    }
    void island.mediaControl(action, positionMs).catch(() => undefined);
  }, []);

  const handleToggleTodo = useCallback(
    (item: IslandTodoItem) => {
      const note = noteItemsRef.current.find((n) => n.id === item.noteId);
      if (!note) return;
      const nextBody = toggleNoteTodoLine(note.body, item.lineIndex);
      setNoteItems((prev) => prev.map((n) => (n.id === item.noteId ? { ...n, body: nextBody } : n)));
      void setNoteTodo(note, item.lineIndex, undefined, !item.done).catch(loadNotes);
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
        void appendNoteTodo(target, line).catch(loadNotes);
      } else {
        void notes
          .quickCreate({ title: t('island.calendar'), body: line, openWindow: false })
          .then(loadNotes)
          .catch(() => undefined);
      }
    },
    [loadNotes, t],
  );

  const updatePomoPrefs = useCallback((patch: Partial<PomodoroPrefs>) => {
    setPomoPrefs((prev) => {
      const next = { ...prev, ...patch };
      savePomodoroPrefs(next);
      return next;
    });
  }, []);

  const startQuickFocus = (minutes: number, focusMode: FocusTimerMode = 'focus') => {
    const t0 = Date.now();
    setCompletedMode(null);
    if (focusMode === 'stopwatch') {
      setQuickFocus({
        mode: 'stopwatch',
        totalMs: 60_000,
        endAtMs: t0,
        startedAtMs: t0,
        elapsedMs: 0,
        paused: false,
        remainingMs: 0,
        label: t('island.stopwatchMode'),
      });
      return;
    }
    const totalMs = Math.max(1, Math.round(minutes)) * 60_000;
    setQuickFocus({
      mode: focusMode,
      totalMs,
      endAtMs: t0 + totalMs,
      paused: false,
      remainingMs: totalMs,
      label: focusMode === 'break' ? t('island.breakMode') : t('island.focusQuickLabel', { minutes }),
    });
  };

  const toggleFocus = (f: FocusState) => {
    if (f.source === 'quick') {
      setQuickFocus((prev) => {
        if (!prev) return null;
        const t0 = Date.now();
        if (prev.mode === 'stopwatch') {
          if (prev.paused) {
            return { ...prev, paused: false, startedAtMs: t0 };
          }
          const elapsed = (prev.elapsedMs ?? 0) + Math.max(0, t0 - (prev.startedAtMs ?? t0));
          return { ...prev, paused: true, elapsedMs: elapsed };
        }
        if (prev.paused) {
          return { ...prev, paused: false, endAtMs: t0 + prev.remainingMs };
        }
        return { ...prev, paused: true, remainingMs: Math.max(0, prev.endAtMs - t0) };
      });
      return;
    }
    if (!f.trigger) return;
    void notes
      .triggerAction(f.trigger.id, f.paused ? 'resume' : 'pause')
      .then(loadTriggers)
      .catch(() => undefined);
  };

  const extendFocus = (f: FocusState) => {
    const extra = 5 * 60_000;
    if (f.source === 'quick') {
      setQuickFocus((prev) => {
        if (!prev || prev.mode === 'stopwatch') return prev;
        return {
          ...prev,
          totalMs: prev.totalMs + extra,
          endAtMs: prev.endAtMs + extra,
          remainingMs: prev.remainingMs + extra,
        };
      });
      return;
    }
    if (!f.trigger) return;
    void notes
      .triggerAction(f.trigger.id, 'snooze', extra)
      .then(loadTriggers)
      .catch(() => undefined);
  };

  const adjustFocusMs = (f: FocusState, nextRemainingMs: number) => {
    if (f.source !== 'quick') return;
    const clamped = Math.max(60_000, nextRemainingMs);
    const t0 = Date.now();
    setQuickFocus((prev) => {
      if (!prev || prev.mode === 'stopwatch') return prev;
      return {
        ...prev,
        totalMs: Math.max(prev.totalMs, clamped),
        remainingMs: clamped,
        endAtMs: prev.paused ? prev.endAtMs : t0 + clamped,
      };
    });
  };

  const stopFocus = (f: FocusState) => {
    if (f.source === 'quick') {
      setQuickFocus(null);
      setCompletedMode(null);
      return;
    }
    if (!f.trigger) return;
    void notes
      .triggerAction(f.trigger.id, 'complete')
      .then(loadTriggers)
      .catch(() => undefined);
  };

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

  const handleSetVolume = (level: number | null, muted: boolean | null) => {
    suppressVolUntilRef.current = Date.now() + 700;
    setSysSnap((s) =>
      s
        ? {
            ...s,
            volume: level !== null ? level : s.volume,
            muted: muted !== null ? muted : level !== null && level > 0.01 ? false : s.muted,
          }
        : s,
    );
    void island.setVolume(level, muted).catch(() => undefined);
  };

  const handleToggleMic = () => {
    if (micMuted === null) return;
    const next = !micMuted;
    setMicMuted(next);
    setSysSnap((s) => (s ? { ...s, micMuted: next } : s));
    void island
      .setMicMute(next)
      .then((actual) => {
        setMicMuted(actual);
        setSysSnap((s) => (s ? { ...s, micMuted: actual } : s));
      })
      .catch(() => {
        setMicMuted(!next);
      });
  };

  const handleToggleAwake = () => {
    const next = !keepAwake;
    setKeepAwake(next);
    setSysSnap((s) => (s ? { ...s, keepAwake: next } : s));
    void island
      .setKeepAwake(next)
      .then((actual) => {
        setKeepAwake(actual);
        setSysSnap((s) => (s ? { ...s, keepAwake: actual } : s));
      })
      .catch(() => undefined);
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
    const drag = resizeDragRef.current;
    if (!drag) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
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
      return { ...prev, [drag.key]: { dw: clamped.dw, dh: clamped.dh } };
    });
  };

  const finishResize = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!resizeDragRef.current) return;
    e.stopPropagation();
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

  const showLeftBubble = inCollapsed && activities.leftBubble !== null;
  const showRightBubble = inCollapsed && activities.rightBubble !== null;
  const showToolbarClock = toolbarIdle && inCollapsed;

  const sendRegion = useMemo(
    () => createRegionSender((rects, sides, width) => void island.setRegion(rects, sides, width).catch(() => undefined), 700),
    [],
  );
  const isLargeSurface = showingAsk || showingVoice || mode === 'expanded';
  const isMidSurface = !isLargeSurface && (showingBanner || mode === 'peek');
  useEffect(() => {
    const padX = resizing ? 34 : isLargeSurface ? 30 : isMidSurface ? 22 : REGION_PAD_X;
    const padB = resizing ? 44 : isLargeSurface ? 40 : isMidSurface ? 28 : REGION_PAD_BOTTOM;
    const rects = [
      islandPillBox(winW, shape.w, shape.h, padX, padB, topOffset),
      ...islandBubbleBoxes(
        winW,
        shape.w,
        shape.h,
        topOffset,
        showLeftBubble,
        showRightBubble,
        BUBBLE_SIZE,
        bubbleGap,
        12,
      ),
    ];
    sendRegion(rects, toolbar ? toolbarRegions : [], winW);
  }, [
    sendRegion,
    toolbar,
    toolbarRegions,
    winW,
    shape.w,
    shape.h,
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
    resizing ? 'is-resizing' : '',
    isCustomSize ? 'is-custom-size' : '',
    pinned ? 'is-pinned' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const activeVariants = reduce ? reducedSwap : panelVariants;

  const renderWidget = (panel: IslandPanelId) => {
    switch (panel) {
      case 'calendar': return (
        <TodoCalendarPanel
          events={events} todos={todos} now={now} mondayFirst={mondayFirst} lang={lang}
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
          data={screenTimeData} now={now}
          onActionDone={() => {
            clearBannerTimer();
            setBanner(null);
            void screenRecord.islandState().then(setScreenTimeData).catch(() => undefined);
          }}
        />
      );
      case 'focus': return (
        <IslandFocusPanel
          focus={focus} prefs={pomoPrefs} completedMode={completedMode} completedToday={completedToday}
          onUpdatePrefs={updatePomoPrefs} onStart={startQuickFocus} onToggle={toggleFocus}
          onExtend={extendFocus} onAdjustMs={adjustFocusMs} onStop={stopFocus}
          onDismissCompleted={() => setCompletedMode(null)} onInteractingChange={handleInteractingChange}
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
    : dropdown === 'controls' ? (controlsSub === 'main' ? { w: 360, h: sysSnap?.batteryPct != null ? 434 : 390 } : { w: 440, h: 340 })
    : dropdown === 'units' ? { w: 324, h: 244 }
    : dropdown ? PANEL[dropdown] : null;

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
        <IslandToolbar
          width={winW}
          centerWidth={shape.w + (showLeftBubble || showRightBubble ? 2 * (BUBBLE_SIZE + bubbleGap) : 0)}
          centerIsClock={toolbarIdle}
          panels={toolbarPanels}
          active={dropdown}
          panelShape={dropdownShape}
          pendingTodos={todos.filter((item) => !item.done).length}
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
          {dropdown && dropdown !== 'units' && renderWidget(dropdown)}
        </IslandToolbar>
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
          transition={reduce || resizing ? { duration: 0 } : isClosing ? CLOSE_SPRING : OPEN_SPRING}
          onClick={handlePillClick}
          onWheel={handleWheel}
        >
          <IslandSurface flares={!detached} glass={glass && !showToolbarClock} wave={showingAsk} waveBusy={askBusy} />
          {!showToolbarClock && <span className="isl-shadow" aria-hidden="true" />}
          {detached && !showToolbarClock && <span className="isl-rim" aria-hidden="true" />}

          <div className="isl-clip" onMouseEnter={startPeekTimer}>
            <IslandHeroMorph
              mode={mode}
              active={active}
              navDir={navDir}
              reduce={reduce}
              resizing={resizing}
              showingOverlay={showingAsk || showingVoice || showingBanner || showToolbarClock}
              primary={activities.primary}
              showLyricPill={showLyricPill}
              lyricsOpen={lyricsOpen}
              media={media}
              mediaActive={mediaActive}
              artUrl={artUrl}
              accentColor={albumAccent}
              focus={focus}
              screenTime={screenTimeWidgetOn ? screenTimeData : null}
              upcoming={upcoming}
              weather={weatherWidgetOn ? weatherSnap : null}
              weatherCompact={!toolbar && weatherWidgetOn && weatherCompact}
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
                  variants={activeVariants}
                  initial="initial"
                  animate="animate"
                  exit="exit"
                >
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
                  <IslandCollectorBanner onOpenNote={(id) => void notes.openEditor(id).catch(() => undefined)} />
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
                  key={`peek-${activities.primary}`}
                  className="isl-content isl-content--peek"
                  custom={0}
                  variants={activeVariants}
                  initial="initial"
                  animate="animate"
                  exit="exit"
                >
                  <PeekCard
                    kind={activities.primary}
                    recording={recording}
                    media={media}
                    artUrl={artUrl}
                    accentColor={albumAccent}
                    focus={focus}
                    screenTime={screenTimeWidgetOn ? screenTimeData : null}
                    upcoming={upcoming}
                    keepAwake={keepAwake}
                    micMuted={micMuted === true}
                    taskProgress={taskInfo}
                    weather={weatherWidgetOn ? weatherSnap : null}
                    weatherUnit={weatherUnit}
                    weatherCompact={!toolbar && weatherWidgetOn && weatherCompact}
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
                  key={`compact-${activities.primary}`}
                  className="isl-content isl-content--compact"
                  custom={0}
                  variants={activeVariants}
                  initial="initial"
                  animate="animate"
                  exit="exit"
                >
                  <CompactRow
                    kind={activities.primary}
                    recording={recording}
                    media={media}
                    artUrl={artUrl}
                    accentColor={albumAccent}
                    lyricLine={showLyricPill ? activeLyricText : null}
                    focus={focus}
                    screenTime={screenTimeWidgetOn ? screenTimeData : null}
                    upcoming={upcoming}
                    keepAwake={keepAwake}
                    micMuted={micMuted === true}
                    taskProgress={taskInfo}
                    weather={weatherWidgetOn ? weatherSnap : null}
                    weatherUnit={weatherUnit}
                    weatherCompact={weatherWidgetOn && weatherCompact}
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
