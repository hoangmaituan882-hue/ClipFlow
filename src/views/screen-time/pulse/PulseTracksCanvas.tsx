// 多轨同步时间轴画布（实底画布 + 单层 .cn-glass 瞬态浮卡，杜绝玻璃叠玻璃）：
// 6 大轨道族对齐共享时间标尺，支持滚轮缩放到秒级、平移跨日、框选分析、双击块选中时段与左侧实时读数。

import { ChevronDown, Maximize2, Music2, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type {
  PulseAppInfo,
  PulseCategoriesFile,
  PulseCollectConfig,
  PulseMetricPoint,
  PulseRangeSnapshot,
} from '@/lib/types';
import { Collapsible } from '@/ui/controls';

import {
  buildContinuousSegments,
  computeAdaptiveMax,
  computeTimeTicks,
  fmtClockPrecise,
  fmtGiBFromMiB,
  fmtPct,
  fmtPulseDuration,
  fmtRateMiB,
  mergeContiguousAppSpans,
  type PulseTrackId,
  resolveSpanCategory,
  utcOffsetLabel,
} from './pulseModel';

export type PulsePointerTool = 'brush' | 'pan';

interface PulseTracksCanvasProps {
  snapshot: PulseRangeSnapshot | null;
  categories: PulseCategoriesFile | null;
  collectConfig: PulseCollectConfig;
  viewStartMs: number;
  viewEndMs: number;
  minSpanMs: number;
  maxSpanMs: number;
  selection: { startMs: number; endMs: number } | null;
  tool: PulsePointerTool;
  hiddenTracks: ReadonlySet<PulseTrackId>;
  onChangeView: (startMs: number, endMs: number) => void;
  onChangeSelection: (sel: { startMs: number; endMs: number } | null) => void;
}

type GroupKey = 'activity' | 'performance' | 'power' | 'audio';

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function sumNullable(a: number | null | undefined, b: number | null | undefined): number | null {
  const hasA = a !== null && a !== undefined && Number.isFinite(a);
  const hasB = b !== null && b !== undefined && Number.isFinite(b);
  if (!hasA && !hasB) return null;
  return (hasA ? a : 0) + (hasB ? b : 0);
}

function buildSvgPolylinePath(
  segs: { t: number; v: number }[][],
  viewStart: number,
  span: number,
  yMax: number,
  h: number,
  padTop = 6,
  padBottom = 4,
): { line: string; area: string } {
  const usable = Math.max(4, h - padTop - padBottom);
  const base = h - padBottom;
  const lineParts: string[] = [];
  const areaParts: string[] = [];

  for (const seg of segs) {
    if (seg.length === 0) continue;
    const coords = seg.map((p) => {
      const x = ((p.t - viewStart) / span) * 1000;
      const ratio = clamp(p.v / Math.max(1e-6, yMax), 0, 1);
      const y = base - ratio * usable;
      return { x, y };
    });
    if (coords.length === 1) {
      const c = coords[0]!;
      lineParts.push(`M ${(c.x - 1.5).toFixed(1)} ${c.y.toFixed(1)} L ${(c.x + 1.5).toFixed(1)} ${c.y.toFixed(1)}`);
      continue;
    }
    const move = coords
      .map((c, idx) => `${idx === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`)
      .join(' ');
    lineParts.push(move);
    const first = coords[0]!;
    const last = coords[coords.length - 1]!;
    areaParts.push(`${move} L ${last.x.toFixed(1)} ${base.toFixed(1)} L ${first.x.toFixed(1)} ${base.toFixed(1)} Z`);
  }

  return { line: lineParts.join(' '), area: areaParts.join(' ') };
}

export function PulseTracksCanvas({
  snapshot,
  categories,
  collectConfig,
  viewStartMs,
  viewEndMs,
  minSpanMs,
  maxSpanMs,
  selection,
  tool,
  hiddenTracks,
  onChangeView,
  onChangeSelection,
}: PulseTracksCanvasProps) {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');

  const gridRef = useRef<HTMLDivElement | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => () => {
    dragCleanupRef.current?.();
  }, []);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [stageWidth, setStageWidth] = useState(860);
  const [collapsed, setCollapsed] = useState<Record<GroupKey, boolean>>({
    activity: false,
    performance: false,
    power: false,
    audio: false,
  });
  const [hoverMs, setHoverMs] = useState<number | null>(null);
  const [hoverX, setHoverX] = useState<number>(0);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const update = () => setStageWidth(Math.max(240, el.clientWidth));
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const viewSpan = Math.max(1_000, viewEndMs - viewStartMs);
  const tzLabel = useMemo(() => utcOffsetLabel(), []);
  const ticks = useMemo(
    () => computeTimeTicks(viewStartMs, viewEndMs, stageWidth, isZh),
    [viewStartMs, viewEndMs, stageWidth, isZh],
  );

  const appById = useMemo(() => {
    const m = new Map<number, PulseAppInfo>();
    for (const a of snapshot?.apps ?? []) m.set(a.id, a);
    return m;
  }, [snapshot?.apps]);

  const padMs = Math.max(15_000, viewSpan * 0.06);
  const visibleActivities = useMemo(() => {
    if (!snapshot) return [];
    return snapshot.activities.filter(
      (a) => a.endMs > viewStartMs - padMs && a.startMs < viewEndMs + padMs,
    );
  }, [snapshot, viewStartMs, viewEndMs, padMs]);

  const mergedAppSpans = useMemo(
    () => mergeContiguousAppSpans(visibleActivities, Math.max(3_000, viewSpan / 220)),
    [visibleActivities, viewSpan],
  );

  const afkSpans = useMemo(
    () => visibleActivities.filter((a) => a.isAway),
    [visibleActivities],
  );

  const visibleMedia = useMemo(() => {
    if (!snapshot) return [];
    return snapshot.mediaSpans.filter(
      (m) => m.endMs > viewStartMs && m.startMs < viewEndMs,
    );
  }, [snapshot, viewStartMs, viewEndMs]);

  const visibleSamples = useMemo(() => {
    if (!snapshot) return [];
    return snapshot.samples.filter(
      (p) => p.endMs >= viewStartMs - padMs && p.tsMs <= viewEndMs + padMs,
    );
  }, [snapshot, viewStartMs, viewEndMs, padMs]);

  const maxGapMs = Math.max(8_000, (snapshot?.bucketMs ?? 2_000) * 3.5);
  const memTotalMb = snapshot?.memTotalMb ?? 16_384;
  const vramTotalMb = snapshot?.vramTotalMb ?? 8_192;

  const netMax = useMemo(
    () =>
      computeAdaptiveMax(
        visibleSamples.flatMap((p) => [p.netRxMbps, p.netTxMbps]),
        4,
      ),
    [visibleSamples],
  );
  const diskMax = useMemo(
    () =>
      computeAdaptiveMax(
        visibleSamples.flatMap((p) => [p.diskReadMbps, p.diskWriteMbps]),
        32,
      ),
    [visibleSamples],
  );

  const paths = useMemo(() => {
    const mk = (getter: (p: PulseMetricPoint) => number | null, yMax: number, h: number) =>
      buildSvgPolylinePath(
        buildContinuousSegments(visibleSamples, getter, maxGapMs),
        viewStartMs,
        viewSpan,
        yMax,
        h,
      );
    return {
      cpu: mk((p) => p.cpuPct, 100, 54),
      mem: mk((p) => p.memUsedMb, memTotalMb, 46),
      netRx: mk((p) => p.netRxMbps, netMax, 46),
      netTx: mk((p) => p.netTxMbps, netMax, 46),
      diskR: mk((p) => p.diskReadMbps, diskMax, 46),
      diskW: mk((p) => p.diskWriteMbps, diskMax, 46),
      gpu: mk((p) => p.gpuPct, 100, 46),
      vram: mk((p) => p.vramUsedMb, vramTotalMb, 46),
      battery: mk((p) => p.batteryPct, 100, 42),
      audioIn: mk((p) => p.audioInPct, 100, 42),
      audioOut: mk((p) => p.audioOutPct, 100, 46),
    };
  }, [visibleSamples, maxGapMs, viewStartMs, viewSpan, memTotalMb, vramTotalMb, netMax, diskMax]);

  const hasAnyBattery = useMemo(() => visibleSamples.some((p) => p.batteryPct !== null), [visibleSamples]);
  const hasAnyGpu = useMemo(() => visibleSamples.some((p) => p.gpuPct !== null || p.vramUsedMb !== null), [visibleSamples]);
  const hasAnyAudioIn = useMemo(() => visibleSamples.some((p) => p.audioInPct !== null), [visibleSamples]);

  const powerBands = useMemo(() => {
    const out: { startMs: number; endMs: number; state: string }[] = [];
    for (const pt of visibleSamples) {
      if (!pt.powerState) continue;
      const prev = out[out.length - 1];
      if (prev && prev.state === pt.powerState && pt.tsMs <= prev.endMs + maxGapMs) {
        prev.endMs = Math.max(prev.endMs, pt.endMs);
      } else {
        out.push({ startMs: pt.tsMs, endMs: pt.endMs, state: pt.powerState });
      }
    }
    return out;
  }, [visibleSamples, maxGapMs]);

  // 原生 { passive: false } 滚轮监听：Ctrl+滚轮以指针为锚点缩放，Shift+滚轮/横向触摸板平移
  const wheelStateRef = useRef({
    stageWidth,
    viewSpan,
    viewStartMs,
    viewEndMs,
    minSpanMs,
    maxSpanMs,
    onChangeView,
  });
  wheelStateRef.current = {
    stageWidth,
    viewSpan,
    viewStartMs,
    viewEndMs,
    minSpanMs,
    maxSpanMs,
    onChangeView,
  };

  useEffect(() => {
    const grid = gridRef.current;
    if (!grid) return;
    const onWheel = (e: WheelEvent) => {
      const s = wheelStateRef.current;
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY) && Math.abs(e.deltaX) > 2) {
        e.preventDefault();
        const shift = (e.deltaX / Math.max(1, s.stageWidth)) * s.viewSpan * 0.65;
        s.onChangeView(Math.round(s.viewStartMs + shift), Math.round(s.viewEndMs + shift));
        return;
      }
      if (e.shiftKey) {
        e.preventDefault();
        const shift = (e.deltaY / Math.max(1, s.stageWidth)) * s.viewSpan * 0.7;
        s.onChangeView(Math.round(s.viewStartMs + shift), Math.round(s.viewEndMs + shift));
        return;
      }
      const target = e.target instanceof Element ? e.target : null;
      if (e.ctrlKey || e.metaKey || target?.closest('.pl-ruler-track')) {
        e.preventDefault();
        const el = stageRef.current;
        if (!el) return;
        const rect = el.getBoundingClientRect();
        const ratio = clamp((e.clientX - rect.left) / Math.max(1, rect.width), 0, 1);
        const anchorMs = s.viewStartMs + ratio * s.viewSpan;
        const factor = e.deltaY < 0 ? 0.76 : 1.32;
        const nextSpan = clamp(s.viewSpan * factor, s.minSpanMs, s.maxSpanMs);
        const nextStart = Math.round(anchorMs - ratio * nextSpan);
        s.onChangeView(nextStart, Math.round(nextStart + nextSpan));
      }
    };
    grid.addEventListener('wheel', onWheel, { passive: false });
    return () => grid.removeEventListener('wheel', onWheel);
  }, []);

  const beginCanvasPointer = (
    e: React.PointerEvent<HTMLDivElement>,
    forceMode?: 'brush' | 'pan' | 'sel-left' | 'sel-right',
  ) => {
    if (e.button !== 0 && e.button !== 1) return;
    const el = stageRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 1) return;

    const mode: 'brush' | 'pan' | 'sel-left' | 'sel-right' =
      forceMode ?? (e.button === 1 ? 'pan' : e.shiftKey ? 'brush' : tool);

    e.preventDefault();
    const startX = e.clientX;
    const startRatio = clamp((startX - rect.left) / rect.width, 0, 1);
    const startAnchorMs = Math.round(viewStartMs + startRatio * viewSpan);
    const origViewStart = viewStartMs;
    const origViewEnd = viewEndMs;
    const origSel = selection;
    let moved = false;

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      if (Math.abs(dx) > 3) moved = true;
      const curRatio = clamp((ev.clientX - rect.left) / rect.width, 0, 1);
      const curMs = Math.round(origViewStart + curRatio * (origViewEnd - origViewStart));

      if (mode === 'pan') {
        const deltaMs = -(dx / rect.width) * (origViewEnd - origViewStart);
        onChangeView(Math.round(origViewStart + deltaMs), Math.round(origViewEnd + deltaMs));
      } else if (mode === 'brush') {
        if (!moved) return;
        const lo = Math.min(startAnchorMs, curMs);
        const hi = Math.max(startAnchorMs, curMs);
        if (hi - lo >= 1_000) {
          onChangeSelection({ startMs: lo, endMs: hi });
        }
      } else if (mode === 'sel-left' && origSel) {
        const lo = Math.min(curMs, origSel.endMs - 1_000);
        onChangeSelection({ startMs: lo, endMs: origSel.endMs });
      } else if (mode === 'sel-right' && origSel) {
        const hi = Math.max(curMs, origSel.startMs + 1_000);
        onChangeSelection({ startMs: origSel.startMs, endMs: hi });
      }
    };

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('blur', onCancel);
      if (dragCleanupRef.current === cleanup) {
        dragCleanupRef.current = null;
      }
    };
    const onCancel = () => {
      cleanup();
    };
    const onUp = () => {
      cleanup();
      if (!moved && mode === 'brush' && origSel) {
        onChangeSelection(null);
      }
    };
    dragCleanupRef.current?.();
    dragCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('blur', onCancel);
  };

  const handleStageMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    const el = stageRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const x = clamp(e.clientX - rect.left, 0, rect.width);
    setHoverX(x);
    setHoverMs(Math.round(viewStartMs + (x / Math.max(1, rect.width)) * viewSpan));
  };

  const hoverData = useMemo(() => {
    if (hoverMs === null || !snapshot) return null;
    const act = visibleActivities.find((a) => hoverMs >= a.startMs && hoverMs <= a.endMs) ?? null;
    const app = act?.appId != null ? appById.get(act.appId) : undefined;
    const med = visibleMedia.find((m) => hoverMs >= m.startMs && hoverMs <= m.endMs) ?? null;

    let pt: PulseMetricPoint | null = null;
    let bestDist = Infinity;
    for (const s of visibleSamples) {
      if (hoverMs >= s.tsMs && hoverMs <= s.endMs) {
        pt = s;
        break;
      }
      const mid = (s.tsMs + s.endMs) * 0.5;
      const d = Math.abs(mid - hoverMs);
      if (d < bestDist && d <= maxGapMs * 0.5) {
        bestDist = d;
        pt = s;
      }
    }
    return { act, app, med, pt };
  }, [hoverMs, snapshot, visibleActivities, visibleMedia, visibleSamples, appById, maxGapMs]);

  // 左侧轨道表头读数：悬停时跟随十字准星，未悬停时显示可见窗口内最新一点
  const railSample = hoverData?.pt ?? visibleSamples[visibleSamples.length - 1] ?? null;

  const toPct = (ms: number) => ((ms - viewStartMs) / viewSpan) * 100;
  const toggleGroup = (g: GroupKey) => setCollapsed((prev) => ({ ...prev, [g]: !prev[g] }));

  const show = (id: PulseTrackId) => !hiddenTracks.has(id);
  const showActivityGroup = show('foreground') || show('context') || show('afk');
  const showPerfGroup = show('cpu') || show('ram') || show('gpu') || show('vram') || show('network') || show('disk');
  const showPowerGroup = show('battery') || show('power');
  const showAudioGroup = show('audioIn') || show('audioOut') || show('media');

  const selLeftPct = selection ? clamp(toPct(selection.startMs), 0, 100) : null;
  const selRightPct = selection ? clamp(toPct(selection.endMs), 0, 100) : null;
  const hasVisibleSel = selLeftPct !== null && selRightPct !== null && selRightPct > selLeftPct;
  const selCenterPct = hasVisibleSel ? clamp((selLeftPct! + selRightPct!) * 0.5, 16, 84) : 50;

  const offText = isZh ? '未开启' : 'Off';
  const noDataText = isZh ? '暂无数据' : 'No data';

  return (
    <div ref={gridRef} className="pl-grid">
      {/* ── 表头：轨道标签 + 共享时间标尺 ── */}
      <div className="pl-row pl-row--ruler">
        <div className="pl-rail pl-rail--ruler">
          <span>{isZh ? '轨道' : 'Tracks'}</span>
          <span className="pl-tz cn-numeric">{tzLabel}</span>
        </div>
        <div
          ref={stageRef}
          className="pl-stage pl-ruler-track"
          onPointerDown={(e) => beginCanvasPointer(e, 'brush')}
          onMouseMove={handleStageMouseMove}
          onMouseLeave={() => setHoverMs(null)}
          onDoubleClick={() => onChangeSelection(null)}
        >
          {ticks.map((tk) => {
            const p = toPct(tk.ms);
            if (p < 0 || p > 100) return null;
            return (
              <span
                key={tk.ms}
                className={`pl-ruler-tick cn-numeric${tk.isDayBoundary ? ' is-day' : ''}`}
                style={{ left: `${p}%` }}
              >
                {tk.label}
              </span>
            );
          })}
        </div>
      </div>

      {/* ── 选区液态玻璃快捷胶囊（单层 .cn-glass 悬于实底轨道之上，支持一键放大选区） ── */}
      {hasVisibleSel && selection && (
        <div
          className="pl-sel-float cn-glass"
          style={{ left: `calc(var(--pl-rail-w) + (100% - var(--pl-rail-w)) * ${(selCenterPct / 100).toFixed(4)})` }}
        >
          <span className="pl-sel-float__dur cn-numeric">
            {fmtPulseDuration(selection.endMs - selection.startMs, isZh)}
          </span>
          <button
            type="button"
            className="pl-sel-float__btn"
            onClick={() => {
              const pad = Math.round((selection.endMs - selection.startMs) * 0.08);
              onChangeView(selection.startMs - pad, selection.endMs + pad);
            }}
          >
            <Maximize2 size={11} strokeWidth={1.6} aria-hidden="true" />
            <span>{isZh ? '放大' : 'Zoom'}</span>
          </button>
          <button
            type="button"
            className="pl-sel-float__x"
            aria-label={isZh ? '取消选区' : 'Clear selection'}
            onClick={() => onChangeSelection(null)}
          >
            <X size={12} strokeWidth={1.6} />
          </button>
        </div>
      )}

      {/* ── 可滚动多轨主体 ── */}
      <div className="pl-tracks-scroll">
        <div className="pl-tracks-body">
          {/* 网格 + 选区带 + 十字准星 */}
          <div className="pl-overlay-layer" aria-hidden="true">
            <div className="pl-overlay-rail-spacer" />
            <div className="pl-overlay-stage">
              {ticks.map((tk) => {
                const p = toPct(tk.ms);
                if (p <= 0 || p >= 100) return null;
                return (
                  <span
                    key={tk.ms}
                    className={`pl-grid-line${tk.isDayBoundary ? ' is-day' : ''}`}
                    style={{ left: `${p}%` }}
                  />
                );
              })}

              {hasVisibleSel && (
                <div
                  className="pl-sel-band"
                  style={{ left: `${selLeftPct}%`, width: `${selRightPct! - selLeftPct!}%` }}
                >
                  <span
                    className="pl-sel-edge is-left"
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      beginCanvasPointer(e as unknown as React.PointerEvent<HTMLDivElement>, 'sel-left');
                    }}
                  />
                  <span
                    className="pl-sel-edge is-right"
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      beginCanvasPointer(e as unknown as React.PointerEvent<HTMLDivElement>, 'sel-right');
                    }}
                  />
                </div>
              )}

              {hoverMs !== null && <span className="pl-crosshair" style={{ left: `${hoverX}px` }} />}
            </div>
          </div>

          {/* 1. 活动 */}
          {showActivityGroup && (
            <>
              <div className="pl-row pl-row--group">
                <button
                  type="button"
                  className="pl-rail pl-group-btn"
                  aria-expanded={!collapsed.activity}
                  onClick={() => toggleGroup('activity')}
                >
                  <span className="cn-chevron" data-open={!collapsed.activity}>
                    <ChevronDown size={13} strokeWidth={1.5} />
                  </span>
                  <span>{isZh ? '活动' : 'Activity'}</span>
                </button>
                <div className="pl-stage pl-stage--group" />
              </div>

              <Collapsible open={!collapsed.activity}>
                <>
                  {show('foreground') && (
                    <div className="pl-row pl-row--track">
                      <div className="pl-rail">
                        <span className="pl-track-dot" style={{ background: '#5b8def' }} />
                        <div className="pl-track-meta">
                          <span className="pl-track-name">{isZh ? '前台应用' : 'Application'}</span>
                          <span className="pl-track-sub">
                            {!collectConfig.activity ? offText : isZh ? '当前窗口' : 'Active window'}
                          </span>
                        </div>
                      </div>
                      <div
                        className={`pl-stage pl-stage--lane${tool === 'pan' ? ' is-pan' : ' is-brush'}`}
                        style={{ height: 34 }}
                        onPointerDown={(e) => beginCanvasPointer(e)}
                        onMouseMove={handleStageMouseMove}
                        onMouseLeave={() => setHoverMs(null)}
                      >
                        {mergedAppSpans.map((sp) => {
                          const l = clamp(toPct(sp.startMs), 0, 100);
                          const r = clamp(toPct(sp.endMs), 0, 100);
                          const w = r - l;
                          if (w <= 0.08) return null;
                          const app = sp.appId != null ? appById.get(sp.appId) : undefined;
                          const cat = resolveSpanCategory(app, sp.title, sp.domain, categories, isZh);
                          const pxW = (w / 100) * stageWidth;
                          const dur = sp.endMs - sp.startMs;
                          const label =
                            pxW > 120
                              ? `${app?.displayName || app?.exeKey || ''} · ${fmtPulseDuration(dur, isZh)}`
                              : pxW > 46
                                ? app?.displayName || app?.exeKey || ''
                                : '';
                          return (
                            <div
                              key={`${sp.id}-${sp.startMs}`}
                              className="pl-block st-sensitive"
                              onDoubleClick={(e) => {
                                e.stopPropagation();
                                onChangeSelection({ startMs: sp.startMs, endMs: sp.endMs });
                              }}
                              style={{
                                left: `${l}%`,
                                width: `${Math.max(0.22, w)}%`,
                                '--pl-seg-color': cat.color,
                              } as React.CSSProperties}
                            >
                              {label && <span className="pl-block__txt">{label}</span>}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {show('context') && (
                    <div className="pl-row pl-row--track">
                      <div className="pl-rail">
                        <span className="pl-track-dot" style={{ background: '#7c83e8' }} />
                        <div className="pl-track-meta">
                          <span className="pl-track-name">{isZh ? '窗口内容' : 'Window'}</span>
                          <span className="pl-track-sub">{isZh ? '标题与网页' : 'Titles & pages'}</span>
                        </div>
                      </div>
                      <div
                        className={`pl-stage pl-stage--lane${tool === 'pan' ? ' is-pan' : ' is-brush'}`}
                        style={{ height: 28 }}
                        onPointerDown={(e) => beginCanvasPointer(e)}
                        onMouseMove={handleStageMouseMove}
                        onMouseLeave={() => setHoverMs(null)}
                      >
                        {visibleActivities.map((sp) => {
                          if (sp.isAway || sp.appId === null) return null;
                          const l = clamp(toPct(sp.startMs), 0, 100);
                          const r = clamp(toPct(sp.endMs), 0, 100);
                          const w = r - l;
                          if (w <= 0.1) return null;
                          const app = appById.get(sp.appId);
                          const cat = resolveSpanCategory(app, sp.title, sp.domain, categories, isZh);
                          const pxW = (w / 100) * stageWidth;
                          const txt = sp.domain || sp.title;
                          return (
                            <div
                              key={`ctx-${sp.id}`}
                              className="pl-block is-ctx st-sensitive"
                              onDoubleClick={(e) => {
                                e.stopPropagation();
                                onChangeSelection({ startMs: sp.startMs, endMs: sp.endMs });
                              }}
                              style={{
                                left: `${l}%`,
                                width: `${Math.max(0.2, w)}%`,
                                '--pl-seg-color': cat.color,
                              } as React.CSSProperties}
                            >
                              {pxW > 56 && txt && <span className="pl-block__txt">{txt}</span>}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {show('afk') && (
                    <div className="pl-row pl-row--track">
                      <div className="pl-rail">
                        <span className="pl-track-dot" style={{ background: 'var(--cn-orange)' }} />
                        <div className="pl-track-meta">
                          <span className="pl-track-name">{isZh ? '离开' : 'Idle'}</span>
                          {!collectConfig.idle && <span className="pl-track-sub">{offText}</span>}
                        </div>
                      </div>
                      <div
                        className={`pl-stage pl-stage--lane${tool === 'pan' ? ' is-pan' : ' is-brush'}`}
                        style={{ height: 24 }}
                        onPointerDown={(e) => beginCanvasPointer(e)}
                        onMouseMove={handleStageMouseMove}
                        onMouseLeave={() => setHoverMs(null)}
                      >
                        {afkSpans.map((sp) => {
                          const l = clamp(toPct(sp.startMs), 0, 100);
                          const r = clamp(toPct(sp.endMs), 0, 100);
                          const w = r - l;
                          if (w <= 0.1) return null;
                          const pxW = (w / 100) * stageWidth;
                          return (
                            <div
                              key={`afk-${sp.id}`}
                              className="pl-block is-afk"
                              style={{ left: `${l}%`, width: `${Math.max(0.25, w)}%` }}
                            >
                              {pxW > 36 && <span className="pl-block__txt">{isZh ? '离开' : 'Idle'}</span>}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </>
              </Collapsible>
            </>
          )}

          {/* 2. 系统性能 */}
          {showPerfGroup && (
            <>
              <div className="pl-row pl-row--group">
                <button
                  type="button"
                  className="pl-rail pl-group-btn"
                  aria-expanded={!collapsed.performance}
                  onClick={() => toggleGroup('performance')}
                >
                  <span className="cn-chevron" data-open={!collapsed.performance}>
                    <ChevronDown size={13} strokeWidth={1.5} />
                  </span>
                  <span>{isZh ? '性能' : 'Performance'}</span>
                </button>
                <div className="pl-stage pl-stage--group" />
              </div>

              <Collapsible open={!collapsed.performance}>
                <>
                  {show('cpu') && (
                    <MetricTrackRow
                      dot="#32ade6"
                      name="CPU"
                      sub={!collectConfig.enabled || !collectConfig.cpuMem ? offText : '0–100%'}
                      liveVal={fmtPct(railSample?.cpuPct ?? null)}
                      maxLabel="100%"
                      height={54}
                      tool={tool}
                      primary={paths.cpu}
                      primaryColor="#32ade6"
                      onPointerDown={(e) => beginCanvasPointer(e)}
                      onMouseMove={handleStageMouseMove}
                      onMouseLeave={() => setHoverMs(null)}
                    />
                  )}

                  {show('ram') && (
                    <MetricTrackRow
                      dot="#0a84ff"
                      name={isZh ? '内存' : 'Memory'}
                      sub={
                        !collectConfig.enabled || !collectConfig.cpuMem
                          ? offText
                          : `${isZh ? '共' : 'Total'} ${fmtGiBFromMiB(memTotalMb)}`
                      }
                      liveVal={fmtGiBFromMiB(railSample?.memUsedMb ?? null)}
                      maxLabel={fmtGiBFromMiB(memTotalMb)}
                      height={46}
                      tool={tool}
                      primary={paths.mem}
                      primaryColor="#0a84ff"
                      onPointerDown={(e) => beginCanvasPointer(e)}
                      onMouseMove={handleStageMouseMove}
                      onMouseLeave={() => setHoverMs(null)}
                    />
                  )}

                  {show('gpu') && (
                    <MetricTrackRow
                      dot="#ff9f0a"
                      name="GPU"
                      sub={
                        !collectConfig.enabled || !collectConfig.gpuVram
                          ? offText
                          : snapshot?.gpuName || (isZh ? '显卡负载' : 'Utilization')
                      }
                      liveVal={fmtPct(railSample?.gpuPct ?? null)}
                      maxLabel="100%"
                      emptyHint={!hasAnyGpu ? noDataText : undefined}
                      height={46}
                      tool={tool}
                      primary={paths.gpu}
                      primaryColor="#ff9f0a"
                      onPointerDown={(e) => beginCanvasPointer(e)}
                      onMouseMove={handleStageMouseMove}
                      onMouseLeave={() => setHoverMs(null)}
                    />
                  )}

                  {show('vram') && (
                    <MetricTrackRow
                      dot="#5e5ce6"
                      name={isZh ? '显存' : 'VRAM'}
                      sub={
                        !collectConfig.enabled || !collectConfig.gpuVram
                          ? offText
                          : snapshot?.vramTotalMb
                            ? `${isZh ? '共' : 'Total'} ${fmtGiBFromMiB(snapshot.vramTotalMb)}`
                            : isZh
                              ? '专用显存'
                              : 'Dedicated'
                      }
                      liveVal={fmtGiBFromMiB(railSample?.vramUsedMb ?? null)}
                      maxLabel={snapshot?.vramTotalMb ? fmtGiBFromMiB(snapshot.vramTotalMb) : '—'}
                      height={46}
                      tool={tool}
                      primary={paths.vram}
                      primaryColor="#5e5ce6"
                      dashedGuide
                      onPointerDown={(e) => beginCanvasPointer(e)}
                      onMouseMove={handleStageMouseMove}
                      onMouseLeave={() => setHoverMs(null)}
                    />
                  )}

                  {show('network') && (
                    <MetricTrackRow
                      dot="#ff375f"
                      name={isZh ? '网络' : 'Network'}
                      sub={
                        !collectConfig.enabled || !collectConfig.netDisk
                          ? offText
                          : isZh
                            ? '下载 —  上传 ···'
                            : 'Down —  Up ···'
                      }
                      liveVal={fmtRateMiB(sumNullable(railSample?.netRxMbps, railSample?.netTxMbps))}
                      maxLabel={`${netMax} MiB/s`}
                      height={46}
                      tool={tool}
                      primary={paths.netRx}
                      primaryColor="#ff375f"
                      secondary={paths.netTx}
                      secondaryColor="#64d2ff"
                      onPointerDown={(e) => beginCanvasPointer(e)}
                      onMouseMove={handleStageMouseMove}
                      onMouseLeave={() => setHoverMs(null)}
                    />
                  )}

                  {show('disk') && (
                    <MetricTrackRow
                      dot="#30d158"
                      name={isZh ? '磁盘' : 'Disk'}
                      sub={
                        !collectConfig.enabled || !collectConfig.netDisk
                          ? offText
                          : isZh
                            ? '读取 —  写入 ···'
                            : 'Read —  Write ···'
                      }
                      liveVal={fmtRateMiB(sumNullable(railSample?.diskReadMbps, railSample?.diskWriteMbps))}
                      maxLabel={`${diskMax} MiB/s`}
                      height={46}
                      tool={tool}
                      primary={paths.diskR}
                      primaryColor="#30d158"
                      secondary={paths.diskW}
                      secondaryColor="#ffd60a"
                      onPointerDown={(e) => beginCanvasPointer(e)}
                      onMouseMove={handleStageMouseMove}
                      onMouseLeave={() => setHoverMs(null)}
                    />
                  )}
                </>
              </Collapsible>
            </>
          )}

          {/* 3. 电池与供电 */}
          {showPowerGroup && (
            <>
              <div className="pl-row pl-row--group">
                <button
                  type="button"
                  className="pl-rail pl-group-btn"
                  aria-expanded={!collapsed.power}
                  onClick={() => toggleGroup('power')}
                >
                  <span className="cn-chevron" data-open={!collapsed.power}>
                    <ChevronDown size={13} strokeWidth={1.5} />
                  </span>
                  <span>{isZh ? '电池与供电' : 'Battery & Power'}</span>
                </button>
                <div className="pl-stage pl-stage--group" />
              </div>

              <Collapsible open={!collapsed.power}>
                <>
                  {show('battery') && (
                    <MetricTrackRow
                      dot="#34c759"
                      name={isZh ? '电池' : 'Battery'}
                      sub={!collectConfig.enabled || !collectConfig.batteryPower ? offText : '0–100%'}
                      liveVal={fmtPct(railSample?.batteryPct ?? null, 0)}
                      maxLabel="100%"
                      emptyHint={!hasAnyBattery ? (isZh ? '未接入电池' : 'No battery') : undefined}
                      height={42}
                      tool={tool}
                      primary={paths.battery}
                      primaryColor="#34c759"
                      onPointerDown={(e) => beginCanvasPointer(e)}
                      onMouseMove={handleStageMouseMove}
                      onMouseLeave={() => setHoverMs(null)}
                    />
                  )}

                  {show('power') && (
                    <div className="pl-row pl-row--track">
                      <div className="pl-rail">
                        <span className="pl-track-dot" style={{ background: '#ff9500' }} />
                        <div className="pl-track-meta">
                          <span className="pl-track-name">{isZh ? '供电' : 'Power'}</span>
                          <span className="pl-track-sub">
                            {!collectConfig.enabled || !collectConfig.batteryPower
                              ? offText
                              : isZh
                                ? '电源状态'
                                : 'Source'}
                          </span>
                        </div>
                      </div>
                      <div
                        className={`pl-stage pl-stage--lane${tool === 'pan' ? ' is-pan' : ' is-brush'}`}
                        style={{ height: 28 }}
                        onPointerDown={(e) => beginCanvasPointer(e)}
                        onMouseMove={handleStageMouseMove}
                        onMouseLeave={() => setHoverMs(null)}
                      >
                        {powerBands.map((b, i) => {
                          const l = clamp(toPct(b.startMs), 0, 100);
                          const r = clamp(toPct(b.endMs), 0, 100);
                          const w = r - l;
                          if (w <= 0.1) return null;
                          const pxW = (w / 100) * stageWidth;
                          const label =
                            b.state === 'charging'
                              ? isZh
                                ? '充电中'
                                : 'Charging'
                              : b.state === 'ac'
                                ? isZh
                                  ? '已接电源'
                                  : 'Power Adapter'
                                : isZh
                                  ? '使用电池'
                                  : 'Battery';
                          const color =
                            b.state === 'charging' ? '#34c759' : b.state === 'ac' ? '#ff9500' : '#ff453a';
                          return (
                            <div
                              key={i}
                              className="pl-block is-power"
                              style={{
                                left: `${l}%`,
                                width: `${Math.max(0.25, w)}%`,
                                '--pl-seg-color': color,
                              } as React.CSSProperties}
                            >
                              {pxW > 56 && <span className="pl-block__txt">{label}</span>}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </>
              </Collapsible>
            </>
          )}

          {/* 4. 音频与媒体 */}
          {showAudioGroup && (
            <>
              <div className="pl-row pl-row--group">
                <button
                  type="button"
                  className="pl-rail pl-group-btn"
                  aria-expanded={!collapsed.audio}
                  onClick={() => toggleGroup('audio')}
                >
                  <span className="cn-chevron" data-open={!collapsed.audio}>
                    <ChevronDown size={13} strokeWidth={1.5} />
                  </span>
                  <span>{isZh ? '音频与媒体' : 'Audio & Media'}</span>
                </button>
                <div className="pl-stage pl-stage--group" />
              </div>

              <Collapsible open={!collapsed.audio}>
                <>
                  {show('audioIn') && (
                    <MetricTrackRow
                      dot="#00c7be"
                      name={isZh ? '麦克风' : 'Microphone'}
                      sub={!collectConfig.enabled || !collectConfig.audioIn ? offText : isZh ? '输入音量 · %' : 'Input · %'}
                      liveVal={fmtPct(railSample?.audioInPct ?? null, 0)}
                      maxLabel="100%"
                      emptyHint={!hasAnyAudioIn ? (!collectConfig.audioIn ? offText : noDataText) : undefined}
                      height={42}
                      tool={tool}
                      primary={paths.audioIn}
                      primaryColor="#00c7be"
                      onPointerDown={(e) => beginCanvasPointer(e)}
                      onMouseMove={handleStageMouseMove}
                      onMouseLeave={() => setHoverMs(null)}
                    />
                  )}

                  {show('audioOut') && (
                    <MetricTrackRow
                      dot="#af52de"
                      name={isZh ? '扬声器' : 'Output'}
                      sub={!collectConfig.enabled || !collectConfig.audioOut ? offText : isZh ? '输出音量 · %' : 'Output · %'}
                      liveVal={fmtPct(railSample?.audioOutPct ?? null, 0)}
                      maxLabel="100%"
                      height={46}
                      tool={tool}
                      primary={paths.audioOut}
                      primaryColor="#af52de"
                      onPointerDown={(e) => beginCanvasPointer(e)}
                      onMouseMove={handleStageMouseMove}
                      onMouseLeave={() => setHoverMs(null)}
                    />
                  )}

                  {show('media') && (
                    <div className="pl-row pl-row--track">
                      <div className="pl-rail">
                        <span className="pl-track-dot" style={{ background: '#34c759' }} />
                        <div className="pl-track-meta">
                          <span className="pl-track-name">{isZh ? '正在播放' : 'Now Playing'}</span>
                          <span className="pl-track-sub">
                            {!collectConfig.enabled || !collectConfig.media
                              ? offText
                              : isZh
                                ? '音频与视频'
                                : 'Media'}
                          </span>
                        </div>
                      </div>
                      <div
                        className={`pl-stage pl-stage--lane${tool === 'pan' ? ' is-pan' : ' is-brush'}`}
                        style={{ height: 30 }}
                        onPointerDown={(e) => beginCanvasPointer(e)}
                        onMouseMove={handleStageMouseMove}
                        onMouseLeave={() => setHoverMs(null)}
                      >
                        {visibleMedia.map((m) => {
                          const l = clamp(toPct(m.startMs), 0, 100);
                          const r = clamp(toPct(m.endMs), 0, 100);
                          const w = r - l;
                          if (w <= 0.1) return null;
                          const pxW = (w / 100) * stageWidth;
                          const txt = m.artist ? `${m.title} — ${m.artist}` : m.title;
                          return (
                            <div
                              key={m.id}
                              className="pl-block is-media st-sensitive"
                              onDoubleClick={(e) => {
                                e.stopPropagation();
                                onChangeSelection({ startMs: m.startMs, endMs: m.endMs });
                              }}
                              style={{ left: `${l}%`, width: `${Math.max(0.28, w)}%` }}
                            >
                              {pxW > 42 && (
                                <span className="pl-block__txt">
                                  <Music2 size={10} strokeWidth={1.6} style={{ flex: 'none', marginRight: 4 }} aria-hidden="true" />
                                  {txt}
                                </span>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </>
              </Collapsible>
            </>
          )}
        </div>
      </div>

      {/* 液态玻璃浮层 #2：十字准星读数浮卡（复用 .cn-glass，悬于实底画布之上，绝无玻璃叠玻璃） */}
      {hoverMs !== null && hoverData && (
        <div
          className="pl-hover-hud cn-glass"
          style={{
            left: `calc(var(--pl-rail-w) + ${
              hoverX > stageWidth - 260 ? Math.max(8, hoverX - 250) : hoverX + 14
            }px)`,
          }}
          aria-hidden="true"
        >
          <div className="pl-hover-hud__time cn-numeric">{fmtClockPrecise(hoverMs, true)}</div>
          {hoverData.act && (
            <div className="pl-hover-hud__act st-sensitive">
              {hoverData.act.isAway
                ? isZh
                  ? '离开'
                  : 'Idle'
                : `${hoverData.app?.displayName || hoverData.app?.exeKey || ''}${
                    hoverData.act.title ? ` · ${hoverData.act.title}` : ''
                  }`}
            </div>
          )}
          <div className="pl-hover-hud__grid cn-numeric">
            <span>CPU {fmtPct(hoverData.pt?.cpuPct ?? null)}</span>
            <span>{isZh ? '内存' : 'RAM'} {fmtGiBFromMiB(hoverData.pt?.memUsedMb ?? null)}</span>
            <span>GPU {fmtPct(hoverData.pt?.gpuPct ?? null)}</span>
            <span>{isZh ? '显存' : 'VRAM'} {fmtGiBFromMiB(hoverData.pt?.vramUsedMb ?? null)}</span>
            <span>↓ {fmtRateMiB(hoverData.pt?.netRxMbps ?? null)}</span>
            <span>↑ {fmtRateMiB(hoverData.pt?.netTxMbps ?? null)}</span>
            <span>{isZh ? '读' : 'R'} {fmtRateMiB(hoverData.pt?.diskReadMbps ?? null)}</span>
            <span>{isZh ? '写' : 'W'} {fmtRateMiB(hoverData.pt?.diskWriteMbps ?? null)}</span>
            <span>{isZh ? '输出' : 'Out'} {fmtPct(hoverData.pt?.audioOutPct ?? null, 0)}</span>
            <span>{isZh ? '电池' : 'Bat'} {fmtPct(hoverData.pt?.batteryPct ?? null, 0)}</span>
          </div>
          {hoverData.med && (
            <div className="pl-hover-hud__media st-sensitive">
              ♪ {hoverData.med.title}
              {hoverData.med.artist ? ` — ${hoverData.med.artist}` : ''}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

interface MetricTrackRowProps {
  dot: string;
  name: string;
  sub: string;
  liveVal: string;
  maxLabel: string;
  emptyHint?: string;
  height: number;
  tool: PulsePointerTool;
  primary: { line: string; area: string };
  primaryColor: string;
  secondary?: { line: string; area: string };
  secondaryColor?: string;
  dashedGuide?: boolean;
  onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => void;
  onMouseMove: (e: React.MouseEvent<HTMLDivElement>) => void;
  onMouseLeave: () => void;
}

function MetricTrackRow({
  dot,
  name,
  sub,
  liveVal,
  maxLabel,
  emptyHint,
  height,
  tool,
  primary,
  primaryColor,
  secondary,
  secondaryColor,
  dashedGuide = false,
  onPointerDown,
  onMouseMove,
  onMouseLeave,
}: MetricTrackRowProps) {
  return (
    <div className="pl-row pl-row--track">
      <div className="pl-rail">
        <span className="pl-track-dot" style={{ background: dot }} />
        <div className="pl-track-meta">
          <div className="pl-track-top">
            <span className="pl-track-name cn-truncate">{name}</span>
            <span className="pl-track-val cn-numeric">{liveVal}</span>
          </div>
          <span className="pl-track-sub cn-truncate">{sub}</span>
        </div>
      </div>
      <div
        className={`pl-stage pl-stage--metric${tool === 'pan' ? ' is-pan' : ' is-brush'}`}
        style={{ height }}
        onPointerDown={onPointerDown}
        onMouseMove={onMouseMove}
        onMouseLeave={onMouseLeave}
      >
        <span className="pl-metric-max cn-numeric">{maxLabel}</span>
        {emptyHint && !primary.line && <span className="pl-metric-empty">{emptyHint}</span>}
        <svg className="pl-metric-svg" viewBox={`0 0 1000 ${height}`} preserveAspectRatio="none" aria-hidden="true">
          {dashedGuide && (
            <line
              x1="0"
              y1={Math.round(height * 0.5)}
              x2="1000"
              y2={Math.round(height * 0.5)}
              stroke={primaryColor}
              strokeOpacity="0.25"
              strokeDasharray="5 5"
              vectorEffect="non-scaling-stroke"
            />
          )}
          {primary.area && <path d={primary.area} fill={primaryColor} fillOpacity="0.13" />}
          {primary.line && (
            <path
              d={primary.line}
              fill="none"
              stroke={primaryColor}
              strokeWidth="1.4"
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          )}
          {secondary?.line && secondaryColor && (
            <path
              d={secondary.line}
              fill="none"
              stroke={secondaryColor}
              strokeWidth="1.25"
              strokeDasharray="4 3"
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          )}
        </svg>
      </div>
    </div>
  );
}
