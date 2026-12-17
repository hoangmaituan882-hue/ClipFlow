// Apple Health「睡眠分期」+ macOS Screen Time 风格「活动分期 / 分时分布」主可视化卡：
// - 右上角收敛为「分期 ｜ 分时」轻切换 + 单枚「显示范围」液态玻璃 Popover（内置预设/自定义起止小时与显示开关）
// - Apple Charts Scrub-to-Replace Header：未悬停显示客观区间摘要，指针划过/框选时原地切换为精准窗口与时段读数
// - 画布直接操纵：横向拖选局部放大、双击复原、Ctrl+滚轮缩放、Shift+滚轮平移、点击状态过滤、原生右键上下文菜单
// - 叠加日程与音频附加轨与主图严格共用同一套 X 轴小时范围

import * as RadixPopover from '@radix-ui/react-popover';
import { useQueryClient } from '@tanstack/react-query';
import {
  ChevronDown,
  Clock,
  ExternalLink,
  Image as ImageIcon,
  ListTree,
  Plus,
  RotateCcw,
  Tag,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { screenRecord } from '@/lib/ipc';
import { srThumbUrl } from '@/lib/platform';
import type {
  DayOverview,
  ScreenStage,
  SrFrameItem,
  SrSessionItem,
} from '@/lib/types';
import { Collapsible, Select, Switch } from '@/ui/controls';
import { ContextMenu, type MenuItemSpec, notify } from '@/ui/overlays';

import {
  computeStageTotalsUnion,
  formatClock,
  formatDuration,
  formatDurationLong,
  stageColorVar,
} from '../format';
import { ScreenTimeSegmented } from '../ScreenTimeSegmented';
import { useScreenTime } from '../useScreenTimeState';
import { HourlyRhythmCard } from './HourlyRhythmCard';

type ActiveStage = Exclude<ScreenStage, 'away'>;
type ChartViewMode = 'stages' | 'hourly';
type HourRangePreset = 'auto' | 'full' | 'morning' | 'afternoon' | 'evening' | 'custom';

interface StagePill {
  id: string;
  stage: ActiveStage;
  startMs: number;
  endMs: number;
  durationMs: number;
  session: SrSessionItem;
}

interface FlowPrefs {
  preset: HourRangePreset;
  customStartMin: number;
  customEndMin: number;
  lanesOpen: boolean;
}

const PREFS_KEY = 'clipflow.screenTime.flowPrefs.v1';

const DEFAULT_PREFS: FlowPrefs = {
  preset: 'auto',
  customStartMin: 9 * 60,
  customEndMin: 18 * 60,
  lanesOpen: false,
};

function loadFlowPrefs(): FlowPrefs {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return DEFAULT_PREFS;
    const p = JSON.parse(raw) as Partial<FlowPrefs>;
    const validPreset: HourRangePreset =
      p.preset === 'auto' ||
      p.preset === 'full' ||
      p.preset === 'morning' ||
      p.preset === 'afternoon' ||
      p.preset === 'evening' ||
      p.preset === 'custom'
        ? p.preset
        : 'auto';
    const s = typeof p.customStartMin === 'number' ? Math.max(0, Math.min(23 * 60 + 30, p.customStartMin)) : 9 * 60;
    const e = typeof p.customEndMin === 'number' ? Math.max(s + 30, Math.min(24 * 60, p.customEndMin)) : 18 * 60;
    return {
      preset: validPreset,
      customStartMin: s,
      customEndMin: e,
      lanesOpen: Boolean(p.lanesOpen),
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

function saveFlowPrefs(prefs: FlowPrefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage errors
  }
}

function fmtMinutes(min: number): string {
  const clamped = Math.max(0, Math.min(24 * 60, Math.round(min)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function fmtEdgeClock(ms: number, dayEndMs: number): string {
  if (ms >= dayEndMs - 1000) return '24:00';
  return formatClock(ms);
}

const HALF_HOUR_START_OPTIONS = Array.from({ length: 48 }, (_, i) => ({
  value: String(i * 30),
  label: fmtMinutes(i * 30),
}));

const HALF_HOUR_END_OPTIONS = Array.from({ length: 48 }, (_, i) => ({
  value: String((i + 1) * 30),
  label: fmtMinutes((i + 1) * 30),
}));

const STAGE_ROWS: { id: ActiveStage; rowIndex: number; color: string }[] = [
  { id: 'distract', rowIndex: 0, color: 'var(--st-distract)' },
  { id: 'browse', rowIndex: 1, color: 'var(--st-browse)' },
  { id: 'create', rowIndex: 2, color: 'var(--st-create)' },
  { id: 'flow', rowIndex: 3, color: 'var(--st-flow)' },
];

const ROW_Y: Record<ActiveStage, number> = {
  distract: 22,
  browse: 62,
  create: 102,
  flow: 142,
};

const PILL_H = 18;
const COMPANION_Y = 172;
const VIEW_H = 204;
const VIEW_W = 760;
const PAD_L = 44;
const PAD_R = 16;
const PLOT_W = VIEW_W - PAD_L - PAD_R;
const MIN_ZOOM_MS = 15 * 60_000;

export function FlowStagesCard({
  data,
  dayKey,
  visibleSessions,
  dayFrames,
  foldBrief,
  onToggleFoldBrief,
  onSelectApp,
  onOpenLightbox,
}: {
  data: DayOverview;
  dayKey: string;
  visibleSessions: SrSessionItem[];
  dayFrames: SrFrameItem[];
  foldBrief: boolean;
  onToggleFoldBrief: () => void;
  onSelectApp?: (appId: number) => void;
  onOpenLightbox?: (frames: SrFrameItem[], index: number) => void;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const st = useScreenTime();
  const qc = useQueryClient();

  const [prefs, setPrefs] = useState<FlowPrefs>(loadFlowPrefs);
  const [viewMode, setViewMode] = useState<ChartViewMode>('stages');
  const [stageFilter, setStageFilter] = useState<ActiveStage | null>(null);
  const [brushZoom, setBrushZoom] = useState<{ startMs: number; endMs: number } | null>(null);
  const [dragSel, setDragSel] = useState<{ anchorPct: number; curPct: number } | null>(null);

  const [hovered, setHovered] = useState<SrSessionItem | null>(null);
  const [contextAnchorTs, setContextAnchorTs] = useState<number | null>(null);
  const [scrubPreview, setScrubPreview] = useState<{
    frame: SrFrameItem;
    index: number;
  } | null>(null);

  const plotRef = useRef<HTMLDivElement | null>(null);
  const cursorLineRef = useRef<SVGLineElement | null>(null);
  const scrubThumbRef = useRef<HTMLDivElement | null>(null);
  const cursorTsRef = useRef<number | null>(null);
  const scrubPctRef = useRef<number>(50);
  const dragMetaRef = useRef<{ startX: number; anchorPct: number; moved: boolean } | null>(null);
  const suppressClickRef = useRef(false);

  // 切换日期时重置临时画布框选缩放（保留用户的持久化范围预设）
  useEffect(() => {
    setBrushZoom(null);
    setDragSel(null);
  }, [dayKey]);

  const updatePrefs = useCallback((patch: Partial<FlowPrefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      saveFlowPrefs(next);
      return next;
    });
  }, []);

  // 合并同分期相邻微段（gap <= 90s），生成视觉饱满的 Apple Health 阶梯胶囊
  const pills = useMemo<StagePill[]>(() => {
    const active = visibleSessions
      .filter((s): s is SrSessionItem & { stage: ActiveStage } => s.stage !== 'away')
      .sort((a, b) => a.startMs - b.startMs);

    const merged: StagePill[] = [];
    for (const s of active) {
      const prev = merged[merged.length - 1];
      if (prev && prev.stage === s.stage && s.startMs - prev.endMs <= 90_000) {
        prev.endMs = Math.max(prev.endMs, s.endMs);
        prev.durationMs = prev.endMs - prev.startMs;
        if (s.durationMs > prev.session.durationMs) prev.session = s;
      } else {
        merged.push({
          id: `${s.id}`,
          stage: s.stage,
          startMs: s.startMs,
          endMs: s.endMs,
          durationMs: Math.max(1000, s.endMs - s.startMs),
          session: s,
        });
      }
    }
    return merged;
  }, [visibleSessions]);

  // 计算当前 X 轴起止时间（优先画布临时框选缩放，其次预设/自定义范围）
  const { winStartMs, winEndMs, tickMsList } = useMemo(() => {
    const dayStart = data.dayStartMs;
    const dayEnd = data.dayEndMs;
    let s = dayStart;
    let e = dayEnd;

    if (brushZoom) {
      s = Math.max(dayStart, Math.min(dayEnd - MIN_ZOOM_MS, brushZoom.startMs));
      e = Math.max(s + MIN_ZOOM_MS, Math.min(dayEnd, brushZoom.endMs));
    } else if (prefs.preset === 'full') {
      s = dayStart;
      e = dayEnd;
    } else if (prefs.preset === 'morning') {
      s = dayStart + 6 * 3_600_000;
      e = dayStart + 12 * 3_600_000;
    } else if (prefs.preset === 'afternoon') {
      s = dayStart + 12 * 3_600_000;
      e = dayStart + 18 * 3_600_000;
    } else if (prefs.preset === 'evening') {
      s = dayStart + 18 * 3_600_000;
      e = dayEnd;
    } else if (prefs.preset === 'custom') {
      s = dayStart + prefs.customStartMin * 60_000;
      e = Math.min(dayEnd, dayStart + prefs.customEndMin * 60_000);
      if (e <= s + MIN_ZOOM_MS) e = Math.min(dayEnd, s + 3_600_000);
    } else {
      // auto：聚焦当日有效活跃时段
      if (pills.length === 0) {
        s = dayStart + 9 * 3_600_000;
        e = dayStart + 19 * 3_600_000;
      } else {
        const minStart = pills[0]!.startMs;
        const maxEnd = pills[pills.length - 1]!.endMs;
        const startH = Math.max(0, Math.floor((minStart - dayStart) / 3_600_000));
        const endH = Math.min(24, Math.max(startH + 4, Math.ceil((maxEnd - dayStart) / 3_600_000)));
        s = dayStart + startH * 3_600_000;
        e = Math.min(dayEnd, dayStart + endH * 3_600_000);
      }
    }

    const spanMs = Math.max(MIN_ZOOM_MS, e - s);
    const spanMin = spanMs / 60_000;
    const stepMin =
      spanMin <= 90
        ? 15
        : spanMin <= 240
          ? 30
          : spanMin <= 420
            ? 60
            : spanMin <= 780
              ? 120
              : spanMin <= 1140
                ? 180
                : 240;

    const startOffsetMin = (s - dayStart) / 60_000;
    const endOffsetMin = (e - dayStart) / 60_000;
    const firstMin = Math.ceil(startOffsetMin / stepMin) * stepMin;
    const ticks: number[] = [];
    for (let m = firstMin; m <= endOffsetMin; m += stepMin) {
      if (m > startOffsetMin + stepMin * 0.15 && m < endOffsetMin - stepMin * 0.1) {
        ticks.push(dayStart + m * 60_000);
      }
    }
    if (ticks.length < 2) {
      ticks.length = 0;
      const mid = s + spanMs * 0.5;
      ticks.push(s, mid, e);
    }
    return { winStartMs: s, winEndMs: e, tickMsList: ticks };
  }, [data.dayStartMs, data.dayEndMs, brushZoom, prefs.preset, prefs.customStartMin, prefs.customEndMin, pills]);

  const winSpan = Math.max(1, winEndMs - winStartMs);
  const toX = useCallback(
    (ms: number) => PAD_L + Math.max(0, Math.min(1, (ms - winStartMs) / winSpan)) * PLOT_W,
    [winStartMs, winSpan],
  );

  // 当前可见窗口内的四态汇总：缩放前后统一基于 `visibleSessions` 按并集口径计算，避免缩放切换统计集合（P2-10）
  const isScopedRange = brushZoom !== null || (prefs.preset !== 'auto' && prefs.preset !== 'full');
  const rangeTotals = useMemo(
    () => computeStageTotalsUnion(visibleSessions, winStartMs, winEndMs),
    [visibleSessions, winStartMs, winEndMs],
  );

  const { longestFlowId, lastFlowId } = useMemo(() => {
    let best: StagePill | null = null;
    let last: StagePill | null = null;
    for (const p of pills) {
      if (p.stage !== 'flow') continue;
      if (p.endMs <= winStartMs || p.startMs >= winEndMs) continue;
      if (!best || p.durationMs > best.durationMs) best = p;
      last = p;
    }
    return {
      longestFlowId: best && best.durationMs >= 10 * 60_000 ? best.id : null,
      lastFlowId: last && last.id !== best?.id ? last.id : null,
    };
  }, [pills, winStartMs, winEndMs]);

  // Ctrl + 滚轮缩放，Shift + 滚轮左右平移（非被动事件以阻止页面滚动）
  useEffect(() => {
    const el = plotRef.current;
    if (!el || viewMode !== 'stages') return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.shiftKey) return;
      e.preventDefault();
      const dayStart = data.dayStartMs;
      const dayEnd = data.dayEndMs;
      const daySpan = dayEnd - dayStart;
      if (e.ctrlKey) {
        const rect = el.getBoundingClientRect();
        const plotLeft = rect.left + (PAD_L / VIEW_W) * rect.width;
        const plotWidth = (PLOT_W / VIEW_W) * rect.width;
        const rel = Math.max(0, Math.min(1, (e.clientX - plotLeft) / Math.max(1, plotWidth)));
        const anchorMs = winStartMs + rel * winSpan;
        const factor = e.deltaY > 0 ? 1.28 : 0.78;
        const nextSpan = Math.max(MIN_ZOOM_MS, Math.min(daySpan, winSpan * factor));
        if (nextSpan >= daySpan - 60_000) {
          setBrushZoom(null);
          return;
        }
        let ns = anchorMs - rel * nextSpan;
        let ne = ns + nextSpan;
        if (ns < dayStart) {
          ns = dayStart;
          ne = ns + nextSpan;
        }
        if (ne > dayEnd) {
          ne = dayEnd;
          ns = ne - nextSpan;
        }
        setBrushZoom({ startMs: Math.round(ns), endMs: Math.round(ne) });
      } else if (e.shiftKey) {
        const delta = (e.deltaY > 0 ? 1 : -1) * Math.max(10 * 60_000, winSpan * 0.18);
        let ns = winStartMs + delta;
        let ne = winEndMs + delta;
        if (ns < dayStart) {
          ns = dayStart;
          ne = ns + winSpan;
        }
        if (ne > dayEnd) {
          ne = dayEnd;
          ns = ne - winSpan;
        }
        setBrushZoom({ startMs: Math.round(ns), endMs: Math.round(ne) });
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [viewMode, data.dayStartMs, data.dayEndMs, winStartMs, winEndMs, winSpan]);

  const relFromClientX = useCallback((clientX: number): number => {
    const box = plotRef.current;
    if (!box) return 0;
    const rect = box.getBoundingClientRect();
    const plotLeft = rect.left + (PAD_L / VIEW_W) * rect.width;
    const plotWidth = (PLOT_W / VIEW_W) * rect.width;
    return Math.max(0, Math.min(1, (clientX - plotLeft) / Math.max(1, plotWidth)));
  }, []);

  const scrubLeftCss = (pct: number) =>
    `clamp(104px, calc(${(PAD_L / VIEW_W) * 100}% + ${(pct / 100) * (PLOT_W / VIEW_W) * 100}%), calc(100% - 104px))`;

  const syncCursorDom = useCallback((rel: number | null) => {
    const line = cursorLineRef.current;
    if (line) {
      if (rel === null) {
        line.style.opacity = '0';
      } else {
        line.setAttribute('transform', `translate(${(rel * PLOT_W).toFixed(2)}, 0)`);
        line.style.opacity = '1';
      }
    }
    if (rel !== null) {
      const pct = rel * 100;
      scrubPctRef.current = pct;
      if (scrubThumbRef.current) {
        scrubThumbRef.current.style.left = scrubLeftCss(pct);
      }
    }
  }, []);

  const inspectAtRel = useCallback(
    (rel: number) => {
      syncCursorDom(rel);
      const ts = winStartMs + rel * winSpan;
      cursorTsRef.current = ts;

      const hit = visibleSessions.find((s) => ts >= s.startMs && ts <= s.endMs) ?? null;
      setHovered((prev) => ((prev?.id ?? null) === (hit?.id ?? null) ? prev : hit));

      if (dayFrames.length > 0) {
        let lo = 0;
        let hi = dayFrames.length - 1;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (dayFrames[mid]!.tsMs < ts) lo = mid + 1;
          else hi = mid;
        }
        let bestIdx = lo;
        if (
          lo > 0 &&
          Math.abs(dayFrames[lo - 1]!.tsMs - ts) < Math.abs(dayFrames[lo]!.tsMs - ts)
        ) {
          bestIdx = lo - 1;
        }
        const cand = dayFrames[bestIdx]!;
        if (Math.abs(cand.tsMs - ts) <= 30 * 60_000) {
          setScrubPreview((prev) => (prev?.frame.id === cand.id ? prev : { frame: cand, index: bestIdx }));
        } else {
          setScrubPreview((prev) => (prev === null ? prev : null));
        }
      } else {
        setScrubPreview((prev) => (prev === null ? prev : null));
      }
    },
    [syncCursorDom, winStartMs, winSpan, visibleSessions, dayFrames],
  );

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      const rel = relFromClientX(e.clientX);
      dragMetaRef.current = { startX: e.clientX, anchorPct: rel * 100, moved: false };
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    [relFromClientX],
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const rel = relFromClientX(e.clientX);
      const drag = dragMetaRef.current;
      if (drag) {
        if (!drag.moved && Math.abs(e.clientX - drag.startX) > 8) {
          drag.moved = true;
          setScrubPreview(null);
        }
        if (drag.moved) {
          setDragSel({ anchorPct: drag.anchorPct, curPct: rel * 100 });
          syncCursorDom(rel);
          return;
        }
      }
      inspectAtRel(rel);
    },
    [relFromClientX, syncCursorDom, inspectAtRel],
  );

  const handlePointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragMetaRef.current;
      dragMetaRef.current = null;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      if (drag && drag.moved) {
        suppressClickRef.current = true;
        const rel = relFromClientX(e.clientX);
        const loPct = Math.min(drag.anchorPct, rel * 100) / 100;
        const hiPct = Math.max(drag.anchorPct, rel * 100) / 100;
        const s = winStartMs + loPct * winSpan;
        const end = winStartMs + hiPct * winSpan;
        if (end - s >= 5 * 60_000) {
          const finalEnd = Math.min(data.dayEndMs, Math.max(s + MIN_ZOOM_MS, end));
          setBrushZoom({ startMs: Math.round(s), endMs: Math.round(finalEnd) });
        }
        setDragSel(null);
      }
    },
    [relFromClientX, winStartMs, winSpan, data.dayEndMs],
  );

  const handlePlotLeave = useCallback(() => {
    if (dragMetaRef.current?.moved) return;
    syncCursorDom(null);
    cursorTsRef.current = null;
    setHovered((prev) => (prev === null ? prev : null));
    setScrubPreview((prev) => (prev === null ? prev : null));
  }, [syncCursorDom]);

  const toggleStageFilter = (sg: ActiveStage) => {
    setStageFilter((prev) => (prev === sg ? null : sg));
  };

  const rangePillLabel = useMemo(() => {
    if (brushZoom) {
      return `${formatClock(winStartMs)}–${fmtEdgeClock(winEndMs, data.dayEndMs)}`;
    }
    if (prefs.preset === 'full') return isZh ? '全天' : 'Full day';
    return `${formatClock(winStartMs)}–${fmtEdgeClock(winEndMs, data.dayEndMs)}`;
  }, [brushZoom, prefs.preset, winStartMs, winEndMs, data.dayEndMs, isZh]);

  const firstActiveMs = pills.length > 0 ? pills[0]!.startMs : null;
  const lastActiveMs = pills.length > 0 ? pills[pills.length - 1]!.endMs : null;

  const dragSummary = useMemo(() => {
    if (!dragSel) return null;
    const lo = Math.min(dragSel.anchorPct, dragSel.curPct) / 100;
    const hi = Math.max(dragSel.anchorPct, dragSel.curPct) / 100;
    const s = winStartMs + lo * winSpan;
    const e = winStartMs + hi * winSpan;
    return { startMs: s, endMs: e, durMs: Math.max(0, e - s) };
  }, [dragSel, winStartMs, winSpan]);

  const scopedFocusPct =
    rangeTotals.activeMs > 0
      ? Math.round(((rangeTotals.flowMs + rangeTotals.createMs) / rangeTotals.activeMs) * 100)
      : 0;

  // 原生右键上下文菜单（支持看截帧、看应用详情、跳时间轴、在此处补录、修改应用分类、重置范围）
  const contextMenuItems = useMemo<MenuItemSpec[]>(() => {
    const items: MenuItemSpec[] = [];
    if (scrubPreview && onOpenLightbox && dayFrames.length > 0) {
      const idx = scrubPreview.index;
      items.push({
        label: isZh
          ? `查看 ${formatClock(scrubPreview.frame.tsMs)} 画面`
          : `Inspect frame at ${formatClock(scrubPreview.frame.tsMs)}`,
        icon: ImageIcon,
        onSelect: () => onOpenLightbox(dayFrames, idx),
      });
    }
    if (hovered) {
      const target = hovered;
      const appId = target.appId;
      if (onSelectApp && appId !== null && appId > 0) {
        items.push({
          label: isZh ? `打开「${target.appName}」详情` : `Open ${target.appName}`,
          icon: ExternalLink,
          onSelect: () => onSelectApp(appId),
        });
      }
      items.push({
        label: isZh ? '在时间轴明细中查看' : 'Show in Timeline Details',
        icon: ListTree,
        onSelect: () => st.navigate('activities'),
      });
      if (appId !== null && appId > 0) {
        const stages: ActiveStage[] = ['flow', 'create', 'browse', 'distract'];
        items.push({
          label: isZh ? `更改「${target.appName}」分类` : `Classify ${target.appName}`,
          icon: Tag,
          submenu: stages.map((sg) => ({
            label: t(`screenTime.stages.${sg}`),
            selected: target.stage === sg,
            onSelect: () => {
              void screenRecord
                .updateApp({ appId, defaultStage: sg })
                .then(() => screenRecord.reclassifySession(target.id, sg))
                .then(() => {
                  void qc.invalidateQueries({ queryKey: ['sr-day'] });
                  void qc.invalidateQueries({ queryKey: ['sr-sidebar'] });
                  void qc.invalidateQueries({ queryKey: ['sr-apps'] });
                  notify.success(
                    isZh
                      ? `已归类为「${t(`screenTime.stages.${sg}`)}」`
                      : `Classified as ${t(`screenTime.stages.${sg}`)}`,
                  );
                })
                .catch(notify.error);
            },
          })),
        });
      }
    }
    if (items.length > 0) items.push({ separator: true });
    const anchor = contextAnchorTs ?? winStartMs + winSpan * 0.5;
    items.push({
      label: isZh ? `在 ${formatClock(anchor)} 附近补录` : `Add entry around ${formatClock(anchor)}`,
      icon: Plus,
      onSelect: () => st.openManualWithRange(anchor, anchor + 30 * 60_000),
    });
    if (brushZoom || prefs.preset !== 'auto') {
      items.push({
        label: isZh ? '恢复默认显示范围' : 'Reset Time Range',
        icon: RotateCcw,
        onSelect: () => {
          setBrushZoom(null);
          updatePrefs({ preset: 'auto' });
        },
      });
    }
    return items;
  }, [
    scrubPreview,
    onOpenLightbox,
    dayFrames,
    hovered,
    onSelectApp,
    contextAnchorTs,
    winStartMs,
    winSpan,
    brushZoom,
    prefs.preset,
    isZh,
    st,
    t,
    qc,
    updatePrefs,
  ]);

  const startHourNum = Math.max(0, Math.floor((winStartMs - data.dayStartMs) / 3_600_000));
  const endHourNum = Math.min(24, Math.max(startHourNum + 1, Math.ceil((winEndMs - data.dayStartMs) / 3_600_000)));

  const viewOptions = useMemo<{ value: ChartViewMode; label: string }[]>(
    () => [
      { value: 'stages', label: isZh ? '分期' : 'Stages' },
      { value: 'hourly', label: isZh ? '分时' : 'Hourly' },
    ],
    [isZh],
  );

  const presetItems: { id: HourRangePreset; zh: string; en: string }[] = [
    { id: 'auto', zh: '自动聚焦', en: 'Auto' },
    { id: 'full', zh: '全天', en: 'Full Day' },
    { id: 'morning', zh: '上午 06–12', en: 'Morning' },
    { id: 'afternoon', zh: '下午 12–18', en: 'Afternoon' },
    { id: 'evening', zh: '晚间 18–24', en: 'Evening' },
    { id: 'custom', zh: '自定义', en: 'Custom' },
  ];

  return (
    <section className="st-card st-flow-stage-card">
      {/* 顶行：简短标题 + 「分期｜分时」轻切换 + 单枚「显示范围与选项」液态玻璃浮层 */}
      <div className="st-flow-stage__head">
        <div className="st-flow-stage__head-left">
          <h3 className="st-flow-stage__title">
            {viewMode === 'stages'
              ? t('screenTime.overview.flowTimeline')
              : t('screenTime.overview.hourlyDist')}
          </h3>
          {stageFilter && (
            <button
              type="button"
              className="st-stage-filter-chip"
              onClick={() => setStageFilter(null)}
            >
              <span className="st-legend-dot" style={{ background: stageColorVar(stageFilter) }} />
              <span>{t(`screenTime.stages.${stageFilter}`)}</span>
              <X size={11} strokeWidth={1.75} />
            </button>
          )}
        </div>

        <div className="st-flow-stage__actions">
          <ScreenTimeSegmented options={viewOptions} value={viewMode} onChange={setViewMode} />

          <div className="st-range-trigger-wrap">
            <RadixPopover.Root>
              <RadixPopover.Trigger asChild>
                <button
                  type="button"
                  className={`st-range-pill cn-numeric${isScopedRange ? ' is-scoped' : ''}`}
                  aria-label={isZh ? '显示范围与选项' : 'Time range and display options'}
                >
                  <Clock size={12.5} strokeWidth={1.5} aria-hidden="true" />
                  <span>{rangePillLabel}</span>
                  <ChevronDown size={12} strokeWidth={1.6} style={{ opacity: 0.65 }} aria-hidden="true" />
                </button>
              </RadixPopover.Trigger>
              <RadixPopover.Portal>
                <RadixPopover.Content
                  className="cn-popover cn-glass-thick st-range-pop"
                  align="end"
                  sideOffset={6}
                  collisionPadding={10}
                >
                  <div className="st-range-pop__head">
                    <span>{isZh ? '显示范围' : 'Time Range'}</span>
                    {(brushZoom || prefs.preset !== 'auto') && (
                      <button
                        type="button"
                        className="st-range-pop__reset"
                        onClick={() => {
                          setBrushZoom(null);
                          updatePrefs({ preset: 'auto' });
                        }}
                      >
                        {isZh ? '恢复默认' : 'Reset'}
                      </button>
                    )}
                  </div>

                  <div className="st-range-pop__presets" role="radiogroup" aria-label={isZh ? '快捷范围' : 'Range presets'}>
                    {presetItems.map((item) => {
                      const active = !brushZoom && prefs.preset === item.id;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          className={`st-range-pop__preset${active ? ' is-active' : ''}`}
                          onClick={() => {
                            setBrushZoom(null);
                            updatePrefs({ preset: item.id });
                          }}
                        >
                          {isZh ? item.zh : item.en}
                        </button>
                      );
                    })}
                  </div>

                  <Collapsible open={prefs.preset === 'custom' && !brushZoom}>
                    <div className="st-range-pop__custom">
                      <div className="st-range-pop__field">
                        <span>{isZh ? '开始' : 'From'}</span>
                        <Select
                          size="sm"
                          ariaLabel={isZh ? '开始时间' : 'Start time'}
                          value={String(prefs.customStartMin)}
                          onChange={(v) => {
                            const nextStart = Number(v);
                            const nextEnd = Math.max(nextStart + 30, prefs.customEndMin);
                            updatePrefs({ preset: 'custom', customStartMin: nextStart, customEndMin: nextEnd });
                          }}
                          options={HALF_HOUR_START_OPTIONS}
                        />
                      </div>
                      <div className="st-range-pop__field">
                        <span>{isZh ? '结束' : 'To'}</span>
                        <Select
                          size="sm"
                          ariaLabel={isZh ? '结束时间' : 'End time'}
                          value={String(prefs.customEndMin)}
                          onChange={(v) => {
                            const nextEnd = Number(v);
                            const nextStart = Math.min(prefs.customStartMin, nextEnd - 30);
                            updatePrefs({
                              preset: 'custom',
                              customStartMin: Math.max(0, nextStart),
                              customEndMin: nextEnd,
                            });
                          }}
                          options={HALF_HOUR_END_OPTIONS.filter((o) => Number(o.value) > prefs.customStartMin)}
                        />
                      </div>
                    </div>
                  </Collapsible>

                  <div className="st-range-pop__sep" />

                  <div className="st-range-pop__switches">
                    <div className="st-range-pop__swrow">
                      <span>{t('screenTime.overview.hideBrief')}</span>
                      <Switch
                        size="sm"
                        checked={foldBrief}
                        label={t('screenTime.overview.hideBrief')}
                        onChange={onToggleFoldBrief}
                      />
                    </div>
                    {viewMode === 'stages' && (
                      <div className="st-range-pop__swrow">
                        <span>{t('screenTime.overview.fiveLanes')}</span>
                        <Switch
                          size="sm"
                          checked={prefs.lanesOpen}
                          label={t('screenTime.overview.fiveLanes')}
                          onChange={(v) => updatePrefs({ lanesOpen: v })}
                        />
                      </div>
                    )}
                  </div>
                </RadixPopover.Content>
              </RadixPopover.Portal>
            </RadixPopover.Root>

            {brushZoom && (
              <button
                type="button"
                className="st-icon-btn"
                style={{ width: 24, height: 24 }}
                aria-label={isZh ? '重置缩放' : 'Reset zoom'}
                data-tip={isZh ? '重置缩放' : 'Reset zoom'}
                onClick={() => setBrushZoom(null)}
              >
                <X size={13} strokeWidth={1.6} />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Apple Charts Scrub-to-Replace 实时抬头（无操作教程、零高度抖动） */}
      {viewMode === 'stages' && (
        <div className="st-flow-stage__readout cn-numeric">
          {dragSummary ? (
            <>
              <span className="st-flow-stage__readout-tag">
                {isZh ? '松手放大' : 'Release to zoom'}
              </span>
              <strong>
                {formatClock(dragSummary.startMs)} – {formatClock(dragSummary.endMs)}
              </strong>
              <span style={{ color: 'var(--st-ink-3)' }}>
                {formatDurationLong(dragSummary.durMs, i18n.language)}
              </span>
            </>
          ) : hovered ? (
            <>
              <span
                className="st-legend-dot"
                style={{ background: stageColorVar(hovered.stage), width: 8, height: 8 }}
              />
              <strong className="st-sensitive" style={{ whiteSpace: 'nowrap' }}>
                {hovered.appName}
              </strong>
              {(hovered.subwindowName || hovered.manualNote) && (
                <span className="cn-truncate st-sensitive" style={{ color: 'var(--st-ink-3)' }}>
                  {hovered.subwindowName || hovered.manualNote}
                </span>
              )}
              <span style={{ marginLeft: 'auto', color: 'var(--st-ink-2)', whiteSpace: 'nowrap' }}>
                {formatClock(hovered.startMs)}–{formatClock(hovered.endMs)} ·{' '}
                {formatDuration(hovered.durationMs)}
              </span>
            </>
          ) : isScopedRange ? (
            <>
              <span style={{ color: 'var(--st-ink-2)' }}>
                {isZh ? '所选时段' : 'Selected'}{' '}
                <strong style={{ color: 'var(--st-ink)' }}>
                  {formatDurationLong(rangeTotals.activeMs, i18n.language)}
                </strong>
              </span>
              <span style={{ color: 'var(--st-ink-3)' }}>·</span>
              <span style={{ color: 'var(--st-ink-2)' }}>
                {t('screenTime.overview.focusRatio')}{' '}
                <strong style={{ color: 'var(--st-ink)' }}>{scopedFocusPct}%</strong>
              </span>
            </>
          ) : (
            <>
              {firstActiveMs !== null && lastActiveMs !== null ? (
                <span style={{ color: 'var(--st-ink-2)' }}>
                  {formatClock(firstActiveMs)} – {formatClock(lastActiveMs)}
                </span>
              ) : null}
              {data.totals.awayMs > 0 && (
                <>
                  {firstActiveMs !== null && <span style={{ color: 'var(--st-ink-3)' }}>·</span>}
                  <span style={{ color: 'var(--st-ink-3)' }}>
                    {t('screenTime.stages.away')} {formatDuration(data.totals.awayMs)}
                  </span>
                </>
              )}
            </>
          )}
        </div>
      )}

      {/* 主视图：分期阶梯图 或 分时分布柱图 */}
      {viewMode === 'hourly' ? (
        <HourlyRhythmCard
          data={data}
          embedded
          startHour={startHourNum}
          endHour={endHourNum}
          stageFilter={stageFilter}
        />
      ) : (
        <ContextMenu items={contextMenuItems}>
          <div
            ref={plotRef}
            className={`st-flow-stage__plot${dragSel ? ' is-dragging' : ''}`}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            onMouseLeave={handlePlotLeave}
            onContextMenu={() => setContextAnchorTs(cursorTsRef.current)}
            onDoubleClick={() => setBrushZoom(null)}
            onClick={() => {
              if (suppressClickRef.current) {
                suppressClickRef.current = false;
                return;
              }
              if (scrubPreview && onOpenLightbox && dayFrames.length > 0) {
                onOpenLightbox(dayFrames, scrubPreview.index);
              }
            }}
            style={
              dragSel
                ? { cursor: 'ew-resize' }
                : scrubPreview && onOpenLightbox
                  ? { cursor: 'pointer' }
                  : undefined
            }
            role="region"
            aria-label={t('screenTime.overview.flowTimeline')}
          >
            {scrubPreview && !dragSel && (
              <div
                ref={scrubThumbRef}
                className="st-scrub-thumb"
                style={{
                  left: scrubLeftCss(scrubPctRef.current),
                }}
              >
                <img src={srThumbUrl(scrubPreview.frame.id, scrubPreview.frame.fileRev, scrubPreview.frame.relPath)} alt="" className="st-sensitive" />
                <div className="st-scrub-thumb__meta">
                  <span className="cn-truncate st-sensitive">{scrubPreview.frame.appName}</span>
                  <span className="cn-numeric">{formatClock(scrubPreview.frame.tsMs)}</span>
                </div>
              </div>
            )}

            <svg
              viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
              className="st-flow-stage__svg"
              preserveAspectRatio="xMidYMid meet"
            >
              <defs>
                <clipPath id="st-flow-plot-clip">
                  <rect x={PAD_L} y={0} width={PLOT_W} height={COMPANION_Y + 14} />
                </clipPath>
              </defs>

              {/* 4 条分期水平基线 + 左侧可点击短标签（深度 / 工作 / 浏览 / 娱乐） */}
              {STAGE_ROWS.map((row) => {
                const y = ROW_Y[row.id];
                const dimmed = stageFilter !== null && stageFilter !== row.id;
                return (
                  <g key={row.id} opacity={dimmed ? 0.34 : 1}>
                    <text
                      x={PAD_L - 10}
                      y={y + 4}
                      textAnchor="end"
                      className="st-flow-stage__ylabel is-clickable"
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleStageFilter(row.id);
                      }}
                    >
                      {t(`screenTime.stagesShort.${row.id}`)}
                    </text>
                    <line
                      x1={PAD_L}
                      y1={y}
                      x2={VIEW_W - PAD_R}
                      y2={y}
                      className="st-flow-stage__hline"
                    />
                  </g>
                );
              })}

              {/* 音频轨基线 */}
              <text
                x={PAD_L - 10}
                y={COMPANION_Y + 3.5}
                textAnchor="end"
                className="st-flow-stage__ylabel is-muted"
              >
                {t('screenTime.overview.laneAudio')}
              </text>
              <line
                x1={PAD_L}
                y1={COMPANION_Y}
                x2={VIEW_W - PAD_R}
                y2={COMPANION_Y}
                className="st-flow-stage__hline is-faint"
              />

              {/* 动态时间刻度虚线与时刻标签 */}
              {tickMsList.map((ms) => {
                const x = toX(ms);
                return (
                  <g key={ms}>
                    <line
                      x1={x}
                      y1={10}
                      x2={x}
                      y2={COMPANION_Y + 6}
                      className="st-flow-stage__vline"
                    />
                    <text
                      x={x}
                      y={VIEW_H - 6}
                      textAnchor="middle"
                      className="st-flow-stage__xlabel cn-numeric"
                    >
                      {fmtEdgeClock(ms, data.dayEndMs)}
                    </text>
                  </g>
                );
              })}

              {/* 裁剪在画布区域内的过渡线、分期胶囊、音频条与拖选高亮 */}
              <g clipPath="url(#st-flow-plot-clip)">
                {pills.map((p, idx) => {
                  if (idx === 0) return null;
                  const prev = pills[idx - 1]!;
                  if (prev.stage === p.stage || p.startMs - prev.endMs > 8 * 60_000) return null;
                  if (prev.endMs < winStartMs || prev.endMs > winEndMs) return null;
                  const x = toX(prev.endMs);
                  const y1 = ROW_Y[prev.stage];
                  const y2 = ROW_Y[p.stage];
                  const dimmed = stageFilter !== null && stageFilter !== p.stage && stageFilter !== prev.stage;
                  return (
                    <line
                      key={`conn-${prev.id}-${p.id}`}
                      x1={x}
                      y1={y1}
                      x2={x}
                      y2={y2}
                      opacity={dimmed ? 0.16 : 1}
                      className="st-flow-stage__connector"
                    />
                  );
                })}

                {pills.map((p) => {
                  if (p.endMs <= winStartMs || p.startMs >= winEndMs) return null;
                  const x1 = toX(Math.max(winStartMs, p.startMs));
                  const x2 = toX(Math.min(winEndMs, p.endMs));
                  const w = Math.max(5, x2 - x1);
                  const y = ROW_Y[p.stage] - PILL_H / 2;
                  const isHot = hovered?.id === p.session.id;
                  const dimmed = stageFilter !== null && stageFilter !== p.stage;
                  return (
                    <g key={p.id}>
                      <rect
                        x={x1}
                        y={y}
                        width={w}
                        height={PILL_H}
                        rx={Math.min(7, w / 2)}
                        fill={stageColorVar(p.stage)}
                        opacity={dimmed ? 0.16 : isHot ? 1 : 0.94}
                        className="st-flow-stage__pill"
                      />
                      {p.id === longestFlowId && w >= 26 && !dimmed && (
                        <circle cx={x1 + w / 2} cy={ROW_Y[p.stage]} r={2.4} fill="#ffffff" />
                      )}
                      {p.id === lastFlowId && !dimmed && (
                        <circle
                          cx={x1 + w + 2}
                          cy={ROW_Y[p.stage]}
                          r={3.2}
                          fill="var(--st-card)"
                          stroke={stageColorVar('flow')}
                          strokeWidth={1.6}
                        />
                      )}
                    </g>
                  );
                })}

                {/* 音频轨：通话（绿） / 媒体（玫瑰红） */}
                {data.companions.map((c) => {
                  if (c.endMs <= winStartMs || c.startMs >= winEndMs) return null;
                  const x1 = toX(Math.max(winStartMs, c.startMs));
                  const x2 = toX(Math.min(winEndMs, c.endMs));
                  const w = Math.max(6, x2 - x1);
                  return (
                    <rect
                      key={`comp-${c.id}`}
                      x={x1}
                      y={COMPANION_Y - 2}
                      width={w}
                      height={4}
                      rx={2}
                      fill={c.kind === 'call' ? 'var(--st-good)' : '#f2607c'}
                      opacity={0.92}
                    />
                  );
                })}

                {/* 拖拽框选区域高亮 */}
                {dragSel && (
                  <rect
                    x={PAD_L + (Math.min(dragSel.anchorPct, dragSel.curPct) / 100) * PLOT_W}
                    y={8}
                    width={Math.max(2, (Math.abs(dragSel.curPct - dragSel.anchorPct) / 100) * PLOT_W)}
                    height={COMPANION_Y}
                    rx={6}
                    className="st-flow-stage__brush"
                  />
                )}
              </g>

              {/* 交互搓动垂直游标（纯 DOM 直驱 transform，避免 pointermove 触发整卡重渲染） */}
              <line
                ref={cursorLineRef}
                x1={PAD_L}
                y1={8}
                x2={PAD_L}
                y2={COMPANION_Y + 6}
                className="st-flow-stage__cursor"
                style={{ opacity: 0 }}
              />
            </svg>
          </div>
        </ContextMenu>
      )}

      {/* 底部 4 列可点击状态汇总（点击高亮过滤单一状态，再点恢复） */}
      <div className="st-flow-stage__footer">
        <StageFooterStat
          stage="flow"
          color="var(--st-flow)"
          label={t('screenTime.stages.flow')}
          value={formatDurationLong(rangeTotals.flowMs, i18n.language)}
          active={stageFilter === 'flow'}
          dimmed={stageFilter !== null && stageFilter !== 'flow'}
          onClick={() => toggleStageFilter('flow')}
        />
        <StageFooterStat
          stage="create"
          color="var(--st-create)"
          label={t('screenTime.stages.create')}
          value={formatDurationLong(rangeTotals.createMs, i18n.language)}
          active={stageFilter === 'create'}
          dimmed={stageFilter !== null && stageFilter !== 'create'}
          onClick={() => toggleStageFilter('create')}
        />
        <StageFooterStat
          stage="browse"
          color="var(--st-browse)"
          label={t('screenTime.stages.browse')}
          value={formatDurationLong(rangeTotals.browseMs, i18n.language)}
          active={stageFilter === 'browse'}
          dimmed={stageFilter !== null && stageFilter !== 'browse'}
          onClick={() => toggleStageFilter('browse')}
        />
        <StageFooterStat
          stage="distract"
          color="var(--st-distract)"
          label={t('screenTime.stages.distract')}
          value={formatDurationLong(rangeTotals.distractMs, i18n.language)}
          active={stageFilter === 'distract'}
          dimmed={stageFilter !== null && stageFilter !== 'distract'}
          onClick={() => toggleStageFilter('distract')}
        />
      </div>

      {/* 可折叠叠加轨道（日程 / 补录 / 应用 / 音频），严格与主图共用同一套 winStartMs..winEndMs 轴范围 */}
      <Collapsible open={prefs.lanesOpen && viewMode === 'stages'}>
        <div className="st-lanes" style={{ paddingTop: 10 }}>
          <CoaxialLane
            label={t('screenTime.overview.laneSchedule')}
            blocks={data.calendarEvents.map((ev) => ({
              id: ev.id,
              startMs: ev.startMs,
              endMs: ev.endMs,
              color: ev.color || 'var(--st-create)',
              title: ev.title,
            }))}
            winStart={winStartMs}
            winSpan={winSpan}
          />
          <CoaxialLane
            label={t('screenTime.overview.laneManual')}
            blocks={data.sessions
              .filter((s) => s.source === 'manual')
              .map((s) => ({
                id: String(s.id),
                startMs: s.startMs,
                endMs: s.endMs,
                color: stageColorVar(s.stage),
                title: s.manualNote || s.appName,
              }))}
            winStart={winStartMs}
            winSpan={winSpan}
          />
          <CoaxialLane
            label={t('screenTime.overview.laneForeground')}
            blocks={visibleSessions
              .filter((s) => s.source === 'auto' && s.stage !== 'away')
              .map((s) => ({
                id: String(s.id),
                startMs: s.startMs,
                endMs: s.endMs,
                color: stageColorVar(s.stage),
                title: `${s.appName} ${s.subwindowName}`,
              }))}
            winStart={winStartMs}
            winSpan={winSpan}
          />
          <CoaxialLane
            label={t('screenTime.overview.laneAudio')}
            blocks={data.companions.map((c) => ({
              id: String(c.id),
              startMs: c.startMs,
              endMs: c.endMs,
              color: c.kind === 'call' ? 'var(--st-good)' : '#f2607c',
              title: c.label,
            }))}
            winStart={winStartMs}
            winSpan={winSpan}
          />
        </div>
      </Collapsible>
    </section>
  );
}

function StageFooterStat({
  color,
  label,
  value,
  active,
  dimmed,
  onClick,
}: {
  stage: ActiveStage;
  color: string;
  label: string;
  value: string;
  active: boolean;
  dimmed: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`st-flow-stage__stat${active ? ' is-active' : ''}${dimmed ? ' is-dim' : ''}`}
      aria-pressed={active}
      onClick={onClick}
    >
      <span className="st-flow-stage__stat-label" style={{ color }}>
        <span className="st-legend-dot" style={{ background: color }} />
        <span>{label}</span>
      </span>
      <strong className="st-flow-stage__stat-val cn-numeric">{value}</strong>
    </button>
  );
}

function CoaxialLane({
  label,
  blocks,
  winStart,
  winSpan,
}: {
  label: string;
  blocks: { id: string; startMs: number; endMs: number; color: string; title: string }[];
  winStart: number;
  winSpan: number;
}) {
  const winEnd = winStart + winSpan;
  return (
    <div className="st-lane-row">
      <span className="st-lane-label">{label}</span>
      <div className="st-lane-bar">
        {blocks.map((b) => {
          if (b.endMs <= winStart || b.startMs >= winEnd) return null;
          const clampedStart = Math.max(winStart, b.startMs);
          const clampedEnd = Math.min(winEnd, b.endMs);
          const left = ((clampedStart - winStart) / winSpan) * 100;
          const width = Math.max(0.6, ((clampedEnd - clampedStart) / winSpan) * 100);
          return (
            <span
              key={b.id}
              className="st-lane-block"
              style={{ left: `${left}%`, width: `${width}%`, background: b.color }}
              data-tip={b.title}
            />
          );
        })}
      </div>
    </div>
  );
}
