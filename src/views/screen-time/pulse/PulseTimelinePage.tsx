// 时间轴独立页面（Apple macOS HIG 实底内容 + Radix 液态玻璃浮层，严禁玻璃叠玻璃）：
// 复用 ClipFlow 原生 Switch / Segmented / .cn-popover / .cn-glass-thick。

import './pulse.css';

import * as RadixPopover from '@radix-ui/react-popover';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Cpu,
  Download,
  Eye,
  Hand,
  HardDrive,
  HelpCircle,
  MemoryStick,
  MousePointerClick,
  PanelRightClose,
  PanelRightOpen,
  SlidersHorizontal,
  Tag,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { screenRecord } from '@/lib/ipc';
import type { PulseCollectConfig, ScreenStage } from '@/lib/types';
import { AnimatedValue, Segmented, Switch } from '@/ui/controls';
import { notify } from '@/ui/overlays';

import { localDayBoundsMs, todayDayKey } from '../format';
import { useScreenTime } from '../useScreenTimeState';
import { PulseInspectorPanel } from './PulseInspectorPanel';
import {
  analyzePulseRange,
  fmtGiBFromMiB,
  fmtPct,
  fmtPulseDuration,
  fmtRangeHeader,
  PULSE_TRACK_IDS,
  type PulseTrackId,
} from './pulseModel';
import { PulseOverviewBar } from './PulseOverviewBar';
import { type PulsePointerTool, PulseTracksCanvas } from './PulseTracksCanvas';

const HIDDEN_STORAGE_KEY = 'clipflow.pulse.hiddenTracks.v1';
const MIN_SPAN_MS = 20_000;
const MAX_SPAN_MS = 7 * 86_400_000;

type SpanPresetId = '15m' | '1h' | '6h' | '1d' | '3d' | '7d';

const SPAN_PRESETS: { id: SpanPresetId; ms: number; zh: string; en: string }[] = [
  { id: '15m', ms: 15 * 60_000, zh: '15分', en: '15m' },
  { id: '1h', ms: 3_600_000, zh: '1小时', en: '1h' },
  { id: '6h', ms: 6 * 3_600_000, zh: '6小时', en: '6h' },
  { id: '1d', ms: 86_400_000, zh: '1天', en: '1d' },
  { id: '3d', ms: 3 * 86_400_000, zh: '3天', en: '3d' },
  { id: '7d', ms: 7 * 86_400_000, zh: '7天', en: '7d' },
];

const DEFAULT_COLLECT_CONFIG: PulseCollectConfig = {
  enabled: true,
  activity: true,
  idle: true,
  cpuMem: true,
  gpuVram: true,
  netDisk: true,
  audioOut: true,
  audioIn: false,
  media: true,
  batteryPower: true,
};

function dayBoundsMs(dayKey: string): { start: number; end: number } {
  return localDayBoundsMs(dayKey);
}

function dayKeyFromMs(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function loadHiddenTracks(): Set<PulseTrackId> {
  try {
    const raw = localStorage.getItem(HIDDEN_STORAGE_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return new Set();
    return new Set(arr.filter((x): x is PulseTrackId => PULSE_TRACK_IDS.includes(x)));
  } catch {
    return new Set();
  }
}

function computeInitialPulseWindow(dayKey: string) {
  const now = Date.now();
  const today = todayDayKey();
  if (dayKey === today) {
    const { start: dayStart, end: dayEnd } = dayBoundsMs(today);
    const end = Math.max(now, dayStart + 3_600_000);
    return {
      domainStart: dayStart,
      domainEnd: Math.max(now + 60_000, dayEnd),
      viewStart: Math.max(dayStart, end - 3_600_000),
      viewEnd: end,
    };
  }
  const { start, end } = dayBoundsMs(dayKey);
  return { domainStart: start, domainEnd: end, viewStart: start, viewEnd: end };
}

export function PulseTimelinePage() {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const st = useScreenTime();
  const qc = useQueryClient();

  const [initWindow] = useState(() => computeInitialPulseWindow(st.dayKey));

  const [domainStartMs, setDomainStartMs] = useState(initWindow.domainStart);
  const [domainEndMs, setDomainEndMs] = useState(initWindow.domainEnd);
  const [viewStartMs, setViewStartMs] = useState(initWindow.viewStart);
  const [viewEndMs, setViewEndMs] = useState(initWindow.viewEnd);
  const boundsRef = useRef({
    domainStartMs: initWindow.domainStart,
    domainEndMs: initWindow.domainEnd,
    viewStartMs: initWindow.viewStart,
    viewEndMs: initWindow.viewEnd,
  });
  boundsRef.current = { domainStartMs, domainEndMs, viewStartMs, viewEndMs };
  const [liveFollow, setLiveFollow] = useState(() => st.dayKey === todayDayKey());
  const [selection, setSelection] = useState<{ startMs: number; endMs: number } | null>(null);
  const [tool, setTool] = useState<PulsePointerTool>('brush');
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [hiddenTracks, setHiddenTracks] = useState<Set<PulseTrackId>>(loadHiddenTracks);

  const queryStart = Math.floor(Math.min(domainStartMs, viewStartMs) / 60_000) * 60_000;
  const queryEnd = Math.ceil(Math.max(domainEndMs, viewEndMs) / 60_000) * 60_000;
  const span = Math.max(1_000, viewEndMs - viewStartMs);
  const maxPoints = span <= 30 * 60_000 ? 960 : 680;
  const queryBoundsRef = useRef({ queryStart, queryEnd, maxPoints });
  queryBoundsRef.current = { queryStart, queryEnd, maxPoints };

  // 实时模式复用稳定缓存键（按跨日范围 + 采样点数分桶），避免每 10s 产生孤立 960 点缓存条目
  const startDayKey = dayKeyFromMs(Math.min(domainStartMs, viewStartMs));
  const endDayKey = dayKeyFromMs(Math.max(domainEndMs, viewEndMs));
  const rangeDayKeysRef = useRef({ startDayKey, endDayKey });
  rangeDayKeysRef.current = { startDayKey, endDayKey };
  const rangeQueryKey = liveFollow
    ? (['sr-pulse-range', 'live', startDayKey, endDayKey, maxPoints] as const)
    : (['sr-pulse-range', queryStart, queryEnd, maxPoints] as const);

  const rangeQuery = useQuery({
    queryKey: rangeQueryKey,
    queryFn: () => {
      const b = queryBoundsRef.current;
      return screenRecord.pulseRange(b.queryStart, b.queryEnd, b.maxPoints);
    },
    // 实时模式由下方单一 4s 心跳同步推进视口并拉取，消除 setInterval + refetchInterval 双重重叠轮询
    refetchInterval: liveFollow ? false : st.dayKey === todayDayKey() ? 15_000 : false,
    refetchIntervalInBackground: false,
    placeholderData: (prev) => prev,
  });
  const rangeRefetchRef = useRef(rangeQuery.refetch);
  rangeRefetchRef.current = rangeQuery.refetch;
  const rangeFetchingRef = useRef(rangeQuery.isFetching);
  rangeFetchingRef.current = rangeQuery.isFetching;

  // 实时模式：单一 4 秒心跳同步跟随视口与最新采样（扁平状态更新，杜绝在 setState updater 内嵌套写其他状态，P2-12）
  useEffect(() => {
    if (!liveFollow) return;
    const id = window.setInterval(() => {
      if (document.hidden) return;
      const now = Date.now();
      const { domainStartMs: curDomStart, domainEndMs: curDomEnd, viewStartMs: curStart, viewEndMs: curEnd } =
        boundsRef.current;
      const spanMs = Math.max(MIN_SPAN_MS, curEnd - curStart);
      const nextEnd = now;
      const nextStart = nextEnd - spanMs;
      const nextDomEnd = nextEnd > curDomEnd ? nextEnd + 60_000 : curDomEnd;
      const nextDomStart = nextStart < curDomStart ? nextStart : curDomStart;
      const nextStartDayKey = dayKeyFromMs(Math.min(nextDomStart, nextStart));
      const nextEndDayKey = dayKeyFromMs(Math.max(nextDomEnd, nextEnd));
      const dayKeysChanged =
        nextStartDayKey !== rangeDayKeysRef.current.startDayKey ||
        nextEndDayKey !== rangeDayKeysRef.current.endDayKey;
      setViewStartMs(nextStart);
      setViewEndMs(nextEnd);
      if (nextDomEnd !== curDomEnd) setDomainEndMs(nextDomEnd);
      if (nextDomStart !== curDomStart) setDomainStartMs(nextDomStart);
      queryBoundsRef.current = {
        queryStart: Math.floor(Math.min(nextDomStart, nextStart) / 60_000) * 60_000,
        queryEnd: Math.ceil(Math.max(nextDomEnd, nextEnd) / 60_000) * 60_000,
        maxPoints: queryBoundsRef.current.maxPoints,
      };
      if (!dayKeysChanged && !rangeFetchingRef.current) {
        void rangeRefetchRef.current();
      }
    }, 4_000);
    return () => window.clearInterval(id);
  }, [liveFollow]);

  const configQuery = useQuery({
    queryKey: ['sr-pulse-config'],
    queryFn: () => screenRecord.pulseConfigGet(),
  });

  const categoriesQuery = useQuery({
    queryKey: ['sr-pulse-categories'],
    queryFn: () => screenRecord.pulseCategoriesGet(),
  });

  const collectConfig = configQuery.data ?? DEFAULT_COLLECT_CONFIG;
  const categoriesDoc = categoriesQuery.data ?? null;

  const handleChangeView = useCallback(
    (nextStart: number, nextEnd: number) => {
      const clampedSpan = Math.max(MIN_SPAN_MS, Math.min(MAX_SPAN_MS, nextEnd - nextStart));
      const s = nextStart;
      const e = s + clampedSpan;
      setLiveFollow(false);
      setViewStartMs(s);
      setViewEndMs(e);
      if (s < domainStartMs) {
        setDomainStartMs(Math.min(s, dayBoundsMs(dayKeyFromMs(s)).start));
      }
      if (e > domainEndMs) {
        setDomainEndMs(Math.max(e, dayBoundsMs(dayKeyFromMs(e)).end));
      }
    },
    [domainStartMs, domainEndMs],
  );

  // 响应顶部统一工具栏的日期步进 / 迷你月历选择
  const syncedDayRef = useRef(st.dayKey);
  useEffect(() => {
    if (syncedDayRef.current === st.dayKey) return;
    syncedDayRef.current = st.dayKey;
    const { start, end } = dayBoundsMs(st.dayKey);
    const isToday = st.dayKey === todayDayKey();
    setLiveFollow(isToday);
    setSelection(null);
    setDomainStartMs(start);
    setDomainEndMs(end);
    if (isToday) {
      const now = Date.now();
      const vEnd = Math.max(now, start + 3_600_000);
      setViewStartMs(Math.max(start, vEnd - 3_600_000));
      setViewEndMs(vEnd);
    } else {
      setViewStartMs(start);
      setViewEndMs(end);
    }
  }, [st.dayKey]);

  const applySpanPreset = (presetId: SpanPresetId) => {
    const preset = SPAN_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    const now = Date.now();
    const anchorEnd = liveFollow ? now : viewEndMs;
    const nextEnd = anchorEnd;
    const nextStart = nextEnd - preset.ms;
    setViewStartMs(nextStart);
    setViewEndMs(nextEnd);
    setDomainStartMs(Math.min(dayBoundsMs(dayKeyFromMs(nextStart)).start, nextStart));
    setDomainEndMs(Math.max(dayBoundsMs(dayKeyFromMs(nextEnd)).end, nextEnd));
  };

  const closestPreset: SpanPresetId = useMemo(() => {
    let best: SpanPresetId = '1h';
    let bestDiff = Infinity;
    for (const p of SPAN_PRESETS) {
      const diff = Math.abs(Math.log(span / p.ms));
      if (diff < bestDiff) {
        bestDiff = diff;
        best = p.id;
      }
    }
    return best;
  }, [span]);

  const zoomBy = useCallback(
    (factor: number) => {
      const center = (viewStartMs + viewEndMs) * 0.5;
      const nextSpan = Math.max(MIN_SPAN_MS, Math.min(MAX_SPAN_MS, (viewEndMs - viewStartMs) * factor));
      handleChangeView(Math.round(center - nextSpan * 0.5), Math.round(center + nextSpan * 0.5));
    },
    [viewStartMs, viewEndMs, handleChangeView],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return;
      if (document.querySelector('[role="dialog"], [data-radix-popper-content-wrapper]')) return;
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable) return;
      if (e.key === 'Escape' && selection) {
        e.preventDefault();
        setSelection(null);
      } else if ((e.key === '=' || e.key === '+') && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        zoomBy(0.65);
      } else if (e.key === '-' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        zoomBy(1.5);
      } else if (e.key === 'ArrowLeft' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        const delta = Math.round((viewEndMs - viewStartMs) * 0.2);
        handleChangeView(viewStartMs - delta, viewEndMs - delta);
      } else if (e.key === 'ArrowRight' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        const delta = Math.round((viewEndMs - viewStartMs) * 0.2);
        handleChangeView(viewStartMs + delta, viewEndMs + delta);
      } else if (e.key.toLowerCase() === 'b' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        setTool((prev) => (prev === 'brush' ? 'pan' : 'brush'));
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [selection, zoomBy, viewStartMs, viewEndMs, handleChangeView]);

  const updateCollectKey = async (patch: Partial<PulseCollectConfig>) => {
    qc.setQueryData<PulseCollectConfig>(['sr-pulse-config'], (prev) => ({
      ...(prev ?? collectConfig),
      ...patch,
    }));
    try {
      const saved = await screenRecord.pulseConfigSet(patch);
      qc.setQueryData(['sr-pulse-config'], saved);
    } catch (err) {
      notify.error(err);
      void qc.invalidateQueries({ queryKey: ['sr-pulse-config'] });
    }
  };

  const toggleTrackVisible = (id: PulseTrackId) => {
    setHiddenTracks((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      try {
        localStorage.setItem(HIDDEN_STORAGE_KEY, JSON.stringify(Array.from(next)));
      } catch {
        // ignore
      }
      return next;
    });
  };

  const handleQuickAssignCategory = async (exeKey: string, categoryId: string) => {
    const trimmed = categoryId.trim() as ScreenStage;
    const targetStage: ScreenStage =
      trimmed === 'flow' || trimmed === 'create' || trimmed === 'browse' || trimmed === 'distract'
        ? trimmed
        : 'browse';
    const norm = exeKey.trim().toLowerCase();
    const matchedApp = (rangeQuery.data?.apps ?? []).find(
      (a) => a.exeKey.trim().toLowerCase() === norm,
    );
    try {
      if (matchedApp) {
        await screenRecord.updateApp({ appId: matchedApp.id, defaultStage: targetStage });
      } else {
        await screenRecord.createRule({
          matchKind: 'app',
          pattern: exeKey,
          targetStage,
          origin: 'manual',
        });
      }
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['sr-pulse-categories'] }),
        qc.invalidateQueries({ queryKey: ['sr-apps'] }),
        qc.invalidateQueries({ queryKey: ['sr-rules'] }),
      ]);
      notify.success(isZh ? '已更新统一分类规则' : 'Updated unified category');
    } catch (err) {
      notify.error(err);
    }
  };

  const activeRangeStart = selection ? selection.startMs : viewStartMs;
  const activeRangeEnd = selection ? selection.endMs : viewEndMs;

  const analysis = useMemo(
    () =>
      analyzePulseRange(
        rangeQuery.data,
        activeRangeStart,
        activeRangeEnd,
        categoriesDoc?.data ?? null,
        isZh,
      ),
    [rangeQuery.data, activeRangeStart, activeRangeEnd, categoriesDoc?.data, isZh],
  );

  const activeCollectorCount = [
    collectConfig.activity,
    collectConfig.idle,
    collectConfig.cpuMem,
    collectConfig.gpuVram,
    collectConfig.netDisk,
    collectConfig.audioOut,
    collectConfig.audioIn,
    collectConfig.media,
    collectConfig.batteryPower,
  ].filter(Boolean).length;

  return (
    <div className="pl-page">
      {/* ── 系统多轨次级控制栏（位于统一顶栏下方；浮层采用 Radix Popover + 单层 .cn-glass-thick） ── */}
      <div className="pl-topbar">
        <div className="pl-topbar__left" role="toolbar" aria-label={isZh ? '时间范围' : 'Time range'}>
          <Segmented
            className="pl-seg-compact"
            value={closestPreset}
            onChange={applySpanPreset}
            options={SPAN_PRESETS.map((p) => ({
              value: p.id,
              label: isZh ? p.zh : p.en,
            }))}
          />

          <button
            type="button"
            aria-pressed={liveFollow}
            className="pl-btn pl-live-btn"
            onClick={() => {
              const next = !liveFollow;
              setLiveFollow(next);
              if (next) {
                const now = Date.now();
                const curSpan = Math.min(6 * 3_600_000, Math.max(MIN_SPAN_MS, viewEndMs - viewStartMs));
                const nextStart = now - curSpan;
                setViewStartMs(nextStart);
                setViewEndMs(now);
                setDomainStartMs(Math.min(dayBoundsMs(todayDayKey()).start, nextStart));
                setDomainEndMs(Math.max(dayBoundsMs(todayDayKey()).end, now + 60_000));
              }
            }}
          >
            <span className="pl-live-dot" aria-hidden="true" />
            <span>{isZh ? '实时' : 'Live'}</span>
          </button>
        </div>

        <div className="pl-topbar__right" role="toolbar" aria-label={isZh ? '时间轴工具' : 'Timeline tools'}>
          <Segmented
            className="pl-seg-compact"
            value={tool}
            onChange={setTool}
            options={[
              {
                value: 'brush',
                label: (
                  <>
                    <MousePointerClick size={12.5} strokeWidth={1.5} aria-hidden="true" />
                    <span>{isZh ? '框选' : 'Select'}</span>
                  </>
                ),
              },
              {
                value: 'pan',
                label: (
                  <>
                    <Hand size={12.5} strokeWidth={1.5} aria-hidden="true" />
                    <span>{isZh ? '拖动' : 'Pan'}</span>
                  </>
                ),
              },
            ]}
          />

          <button
            type="button"
            className="pl-icon-btn"
            aria-label={isZh ? '放大' : 'Zoom in'}
            title={isZh ? '放大 (+)' : 'Zoom in (+)'}
            onClick={() => zoomBy(0.6)}
          >
            <ZoomIn size={14} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            className="pl-icon-btn"
            aria-label={isZh ? '缩小' : 'Zoom out'}
            title={isZh ? '缩小 (-)' : 'Zoom out (-)'}
            onClick={() => zoomBy(1.65)}
          >
            <ZoomOut size={14} strokeWidth={1.5} />
          </button>

          <span className="pl-sep-v" role="separator" aria-orientation="vertical" />

          {/* 记录项目 Popover（复用 Radix Popover + .cn-popover.cn-glass-thick + ClipFlow 原生绿色 Switch） */}
          <RadixPopover.Root>
            <RadixPopover.Trigger asChild>
              <button type="button" className="pl-btn">
                <SlidersHorizontal size={13} strokeWidth={1.5} />
                <span>{isZh ? '记录项目' : 'Sources'}</span>
                <span className="pl-btn-count cn-numeric">
                  {collectConfig.enabled ? `${activeCollectorCount}/9` : isZh ? '关' : 'Off'}
                </span>
              </button>
            </RadixPopover.Trigger>
            <RadixPopover.Portal>
              <RadixPopover.Content
                className="cn-popover cn-glass-thick pl-popover-panel"
                align="end"
                sideOffset={6}
                collisionPadding={10}
              >
                <div className="pl-popover__head">
                  <span>{isZh ? '记录项目' : 'Sources'}</span>
                  <Switch
                    checked={collectConfig.enabled}
                    label={isZh ? '总开关' : 'Recording'}
                    onChange={(v) => void updateCollectKey({ enabled: v })}
                  />
                </div>
                <p className="pl-popover__hint">
                  {isZh
                    ? '可按需开关各项记录；关闭或无读数时留空，不计入均值。'
                    : 'Turn each item on or off independently. Gaps stay blank and are excluded from averages.'}
                </p>
                <div className="pl-popover__list">
                  {(
                    [
                      { key: 'activity', zh: '应用与窗口', en: 'Apps & windows', sub: isZh ? '前台应用与窗口标题' : 'Foreground apps & titles' },
                      { key: 'idle', zh: '离开状态', en: 'Idle state', sub: isZh ? '无操作自动标记离开' : 'Mark away when idle' },
                      { key: 'cpuMem', zh: 'CPU 与内存', en: 'CPU & memory', sub: isZh ? '处理器与内存占用' : 'Processor & RAM usage' },
                      { key: 'gpuVram', zh: 'GPU 与显存', en: 'GPU & VRAM', sub: isZh ? '显卡负载与专用显存' : 'GPU load & video memory' },
                      { key: 'netDisk', zh: '网络与磁盘', en: 'Network & disk', sub: isZh ? '网速与读写速率' : 'Network & disk throughput' },
                      { key: 'audioOut', zh: '扬声器音量', en: 'Audio output', sub: isZh ? '系统播放输出电平' : 'System output level' },
                      { key: 'audioIn', zh: '麦克风音量', en: 'Microphone level', sub: isZh ? '仅记录音量，不录音' : 'Level only, never records audio' },
                      { key: 'media', zh: '正在播放', en: 'Now playing', sub: isZh ? '曲目、歌手与播放器' : 'Track, artist, and player' },
                      { key: 'batteryPower', zh: '电池与供电', en: 'Battery & power', sub: isZh ? '电量与电源状态' : 'Charge level & adapter' },
                    ] as { key: keyof PulseCollectConfig; zh: string; en: string; sub: string }[]
                  ).map((item) => (
                    <div
                      key={item.key}
                      className={`pl-switch-row${!collectConfig.enabled ? ' is-dim' : ''}`}
                    >
                      <div className="pl-switch-row__txt">
                        <strong>{isZh ? item.zh : item.en}</strong>
                        <span>{item.sub}</span>
                      </div>
                      <Switch
                        checked={Boolean(collectConfig[item.key])}
                        disabled={!collectConfig.enabled}
                        label={isZh ? item.zh : item.en}
                        onChange={(v) => void updateCollectKey({ [item.key]: v })}
                      />
                    </div>
                  ))}
                </div>
              </RadixPopover.Content>
            </RadixPopover.Portal>
          </RadixPopover.Root>

          {/* 轨道显示 Popover（单层 .cn-popover.cn-glass-thick） */}
          <RadixPopover.Root>
            <RadixPopover.Trigger asChild>
              <button
                type="button"
                className="pl-icon-btn"
                aria-label={isZh ? '显示轨道' : 'Visible tracks'}
                title={isZh ? '显示轨道' : 'Visible tracks'}
              >
                <Eye size={14} strokeWidth={1.5} />
              </button>
            </RadixPopover.Trigger>
            <RadixPopover.Portal>
              <RadixPopover.Content
                className="cn-popover cn-glass-thick pl-popover-panel is-compact"
                align="end"
                sideOffset={6}
                collisionPadding={10}
              >
                <div className="pl-popover__head">
                  <span>{isZh ? '显示轨道' : 'Tracks'}</span>
                  {hiddenTracks.size > 0 && (
                    <button
                      type="button"
                      className="pl-chip-clear"
                      onClick={() => {
                        setHiddenTracks(new Set());
                        try {
                          localStorage.removeItem(HIDDEN_STORAGE_KEY);
                        } catch {
                          // ignore
                        }
                      }}
                    >
                      {isZh ? '全部显示' : 'Show All'}
                    </button>
                  )}
                </div>
                <div className="pl-popover__list">
                  {(
                    [
                      { id: 'foreground', zh: '前台应用', en: 'Application' },
                      { id: 'context', zh: '窗口内容', en: 'Window' },
                      { id: 'afk', zh: '离开', en: 'Idle' },
                      { id: 'cpu', zh: 'CPU', en: 'CPU' },
                      { id: 'ram', zh: '内存', en: 'Memory' },
                      { id: 'gpu', zh: 'GPU', en: 'GPU' },
                      { id: 'vram', zh: '显存', en: 'VRAM' },
                      { id: 'network', zh: '网络', en: 'Network' },
                      { id: 'disk', zh: '磁盘', en: 'Disk' },
                      { id: 'battery', zh: '电池', en: 'Battery' },
                      { id: 'power', zh: '供电', en: 'Power' },
                      { id: 'audioIn', zh: '麦克风', en: 'Microphone' },
                      { id: 'audioOut', zh: '扬声器', en: 'Output' },
                      { id: 'media', zh: '正在播放', en: 'Now Playing' },
                    ] as { id: PulseTrackId; zh: string; en: string }[]
                  ).map((tr) => (
                    <div key={tr.id} className="pl-switch-row is-dense">
                      <span>{isZh ? tr.zh : tr.en}</span>
                      <Switch
                        checked={!hiddenTracks.has(tr.id)}
                        label={isZh ? tr.zh : tr.en}
                        onChange={() => toggleTrackVisible(tr.id)}
                      />
                    </div>
                  ))}
                </div>
              </RadixPopover.Content>
            </RadixPopover.Portal>
          </RadixPopover.Root>

          <button type="button" className="pl-btn" onClick={() => st.setTab('rules')}>
            <Tag size={13} strokeWidth={1.5} />
            <span>{isZh ? '分类规则' : 'Rules'}</span>
          </button>

          {/* 快捷键提示 Popover（替代界面上的长说明文案） */}
          <RadixPopover.Root>
            <RadixPopover.Trigger asChild>
              <button
                type="button"
                className="pl-icon-btn"
                aria-label={isZh ? '快捷键与手势' : 'Shortcuts'}
                title={isZh ? '快捷键与手势' : 'Shortcuts'}
              >
                <HelpCircle size={14} strokeWidth={1.5} />
              </button>
            </RadixPopover.Trigger>
            <RadixPopover.Portal>
              <RadixPopover.Content
                className="cn-popover cn-glass-thick pl-popover-panel is-compact"
                align="end"
                sideOffset={6}
                collisionPadding={10}
              >
                <div className="pl-popover__head">
                  <span>{isZh ? '手势与快捷键' : 'Shortcuts'}</span>
                </div>
                <div className="pl-kbd-list">
                  <div className="pl-kbd-row">
                    <span>{isZh ? '缩放时间轴' : 'Zoom'}</span>
                    <kbd className="cn-kbd">{isZh ? 'Ctrl + 滚轮 / + -' : 'Ctrl + Wheel / + -'}</kbd>
                  </div>
                  <div className="pl-kbd-row">
                    <span>{isZh ? '左右平移 / 跨日' : 'Pan'}</span>
                    <kbd className="cn-kbd">{isZh ? 'Shift + 滚轮 / ← →' : 'Shift + Wheel / ← →'}</kbd>
                  </div>
                  <div className="pl-kbd-row">
                    <span>{isZh ? '选中整段应用' : 'Select block'}</span>
                    <kbd className="cn-kbd">{isZh ? '双击片段' : 'Double-click'}</kbd>
                  </div>
                  <div className="pl-kbd-row">
                    <span>{isZh ? '切换框选 / 拖动' : 'Toggle tool'}</span>
                    <kbd className="cn-kbd">B</kbd>
                  </div>
                  <div className="pl-kbd-row">
                    <span>{isZh ? '取消选区' : 'Clear selection'}</span>
                    <kbd className="cn-kbd">Esc</kbd>
                  </div>
                </div>
              </RadixPopover.Content>
            </RadixPopover.Portal>
          </RadixPopover.Root>

          <button
            type="button"
            className="pl-icon-btn"
            aria-label={inspectorOpen ? (isZh ? '收起边栏' : 'Hide sidebar') : isZh ? '展开边栏' : 'Show sidebar'}
            aria-pressed={inspectorOpen}
            onClick={() => setInspectorOpen((v) => !v)}
          >
            {inspectorOpen ? <PanelRightClose size={15} strokeWidth={1.5} /> : <PanelRightOpen size={15} strokeWidth={1.5} />}
          </button>
        </div>
      </div>

      {/* ── 顶部全览导航条 ── */}
      <PulseOverviewBar
        domainStartMs={domainStartMs}
        domainEndMs={domainEndMs}
        viewStartMs={viewStartMs}
        viewEndMs={viewEndMs}
        selection={selection}
        bins={rangeQuery.data?.overview ?? []}
        minSpanMs={MIN_SPAN_MS}
        onChangeView={handleChangeView}
      />

      {/* ── 简洁范围摘要条 ── */}
      <div className="pl-subbar cn-numeric">
        <span>{fmtRangeHeader(viewStartMs, viewEndMs, isZh)}</span>
        <span className="pl-subbar__sep">·</span>
        <span>{fmtPulseDuration(viewEndMs - viewStartMs, isZh)}</span>
        {selection && (
          <>
            <span className="pl-subbar__sep">·</span>
            <span className="pl-subbar__sel">
              {isZh ? '已选' : 'Selected'} {fmtPulseDuration(selection.endMs - selection.startMs, isZh)}
            </span>
          </>
        )}
      </div>

      {/* ── 中部主工作区 ── */}
      <div className="pl-main">
        <div className="pl-canvas-col">
          <PulseTracksCanvas
            snapshot={rangeQuery.data ?? null}
            categories={categoriesDoc?.data ?? null}
            collectConfig={collectConfig}
            viewStartMs={viewStartMs}
            viewEndMs={viewEndMs}
            minSpanMs={MIN_SPAN_MS}
            maxSpanMs={MAX_SPAN_MS}
            selection={selection}
            tool={tool}
            hiddenTracks={hiddenTracks}
            onChangeView={handleChangeView}
            onChangeSelection={setSelection}
          />

          {/* ── 底部 4 指标卡片（实底） ── */}
          <div className="pl-kpi-strip">
            <div className="pl-kpi-card">
              <span className="pl-kpi-card__ico" style={{ color: '#32ade6', background: 'rgba(50,173,230,0.14)' }}>
                <Cpu size={15} strokeWidth={1.5} />
              </span>
              <div className="pl-kpi-card__body">
                <span>{isZh ? 'CPU 均值' : 'CPU Avg'}</span>
                <strong className="cn-numeric">
                  <AnimatedValue value={fmtPct(analysis.metrics.cpu.average)} />
                </strong>
              </div>
              <span className="pl-kpi-card__sub cn-numeric">
                {isZh ? '峰值' : 'Peak'} {fmtPct(analysis.metrics.cpu.peak, 0)}
              </span>
            </div>

            <div className="pl-kpi-card">
              <span className="pl-kpi-card__ico" style={{ color: '#0a84ff', background: 'rgba(10,132,255,0.14)' }}>
                <MemoryStick size={15} strokeWidth={1.5} />
              </span>
              <div className="pl-kpi-card__body">
                <span>{isZh ? '内存均值' : 'Memory Avg'}</span>
                <strong className="cn-numeric">
                  <AnimatedValue value={fmtGiBFromMiB(analysis.metrics.mem.average)} />
                </strong>
              </div>
              <span className="pl-kpi-card__sub cn-numeric">
                {fmtGiBFromMiB(rangeQuery.data?.memTotalMb ?? null)}
              </span>
            </div>

            <div className="pl-kpi-card">
              <span className="pl-kpi-card__ico" style={{ color: '#ff375f', background: 'rgba(255,55,95,0.14)' }}>
                <Download size={15} strokeWidth={1.5} />
              </span>
              <div className="pl-kpi-card__body">
                <span>{isZh ? '网络下载' : 'Downloaded'}</span>
                <strong className="cn-numeric">
                  <AnimatedValue value={fmtGiBFromMiB(analysis.metrics.netRx.totalMiB)} />
                </strong>
              </div>
              <span className="pl-kpi-card__sub cn-numeric">
                {isZh ? '上传' : 'Up'} {fmtGiBFromMiB(analysis.metrics.netTx.totalMiB)}
              </span>
            </div>

            <div className="pl-kpi-card">
              <span className="pl-kpi-card__ico" style={{ color: '#30d158', background: 'rgba(48,209,88,0.14)' }}>
                <HardDrive size={15} strokeWidth={1.5} />
              </span>
              <div className="pl-kpi-card__body">
                <span>{isZh ? '磁盘写入' : 'Disk Write'}</span>
                <strong className="cn-numeric">
                  <AnimatedValue value={fmtGiBFromMiB(analysis.metrics.diskWrite.totalMiB)} />
                </strong>
              </div>
              <span className="pl-kpi-card__sub cn-numeric">
                {isZh ? '读取' : 'Read'} {fmtGiBFromMiB(analysis.metrics.diskRead.totalMiB)}
              </span>
            </div>
          </div>

          <footer className="pl-status-bar cn-numeric">
            <span>
              <i className={`pl-status-dot${collectConfig.enabled ? ' is-on' : ''}`} />
              {isZh ? '数据仅保存在本机' : 'Stored locally'}
            </span>
            <span>
              {isZh
                ? `${rangeQuery.data?.totalRawSamples.toLocaleString() ?? 0} 条记录 · ${
                    rangeQuery.data?.activities.length ?? 0
                  } 个片段`
                : `${rangeQuery.data?.totalRawSamples ?? 0} samples · ${
                    rangeQuery.data?.activities.length ?? 0
                  } spans`}
            </span>
          </footer>
        </div>

        {inspectorOpen && (
          <PulseInspectorPanel
            analysis={analysis}
            isSelection={selection !== null}
            memTotalMb={rangeQuery.data?.memTotalMb ?? null}
            vramTotalMb={rangeQuery.data?.vramTotalMb ?? null}
            gpuName={rangeQuery.data?.gpuName ?? null}
            categories={categoriesDoc?.data ?? null}
            onClearSelection={() => setSelection(null)}
            onAssignAppCategory={(exe, catId) => void handleQuickAssignCategory(exe, catId)}
            onOpenCategoriesModal={() => st.setTab('rules')}
            onClose={() => setInspectorOpen(false)}
          />
        )}
      </div>
    </div>
  );
}
