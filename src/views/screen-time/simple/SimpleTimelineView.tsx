// 1:1 复刻 Screencap ParallelTimeline.swift + TimelinePage.swift（timeline.png）：
// 多列并行泳道（Zoom: Day/Hours/Minutes · Columns: 4/6/8 · Join gaps under: Off/2m/5m/15m）+ Away 折叠横带 + 悬停预览卡。

import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { SimpleDayPayload, SimpleFrameRef, SimpleMoment } from '@/lib/types';

import { todayDayKey } from '../format';

import {
  displayPreviewTitle,
  formatClockHM,
  formatSimpleDuration,
  markColor,
  pickNearestFrame,
  preloadThumbFrames,
  SimpleShot,
  ThreadMark,
} from './simpleTheme';

type ZoomMode = 'day' | 'hours' | 'minutes';

interface MergedBlock {
  blockKey: string;
  threadKey: string;
  colorIndex: number;
  startMs: number;
  endMs: number;
  main: SimpleMoment;
  moments: SimpleMoment[];
  isRest: boolean;
}

interface FoldedBreak {
  startMs: number;
  endMs: number;
  y: number;
  minutes: number;
}

const FOLDED_BREAK_PX = 34;
const BREAK_GAP_MS = 25 * 60_000;
const RUN_GAP_MS = 40 * 60_000;

function collectBlockFrames(
  block: MergedBlock,
  momentFrames: Record<string, SimpleFrameRef[]> | undefined,
): SimpleFrameRef[] {
  const out: SimpleFrameRef[] = [];
  const seen = new Set<number>();
  for (const m of block.moments) {
    const list = momentFrames?.[String(m.id)];
    if (list && list.length > 0) {
      for (const f of list) {
        if (!seen.has(f.id)) {
          seen.add(f.id);
          out.push(f);
        }
      }
    } else if (m.cover && !seen.has(m.cover.id)) {
      seen.add(m.cover.id);
      out.push(m.cover);
    }
  }
  out.sort((a, b) => a.tsMs - b.tsMs);
  return out;
}

function pickMomentAt(block: MergedBlock, atMs: number): SimpleMoment {
  const exact = block.moments.find((m) => atMs >= m.startMs && atMs <= m.endMs);
  if (exact) return exact;
  let best = block.main;
  let bestDist = Infinity;
  for (const m of block.moments) {
    const mid = (m.startMs + m.endMs) / 2;
    const d = Math.abs(mid - atMs);
    if (d < bestDist) {
      bestDist = d;
      best = m;
    }
  }
  return best;
}

export function SimpleTimelineView({
  data,
  isDark,
  isZh,
  selectedMomentId,
  onSelectMoment,
  onOpenThread,
}: {
  data: SimpleDayPayload;
  isDark: boolean;
  isZh: boolean;
  selectedMomentId: number | null;
  onSelectMoment: (m: SimpleMoment, frameId?: number | null) => void;
  onOpenThread: (threadKey: string) => void;
}) {
  const [zoom, setZoom] = useState<ZoomMode>('hours');
  const [maxCols, setMaxCols] = useState<4 | 6 | 8>(6);
  const [mergeMins, setMergeMins] = useState<0 | 2 | 5 | 15>(5);
  const [hoveredBlock, setHoveredBlock] = useState<{
    block: MergedBlock;
    activeMoment: SimpleMoment;
    frame: SimpleFrameRef | null;
    frameIdx: number;
    frameTotal: number;
    frac: number;
    x: number;
    y: number;
    canvasW: number;
    flipAbove: boolean;
    atMs: number;
  } | null>(null);
  const [containerWidth, setContainerWidth] = useState(960);
  const [viewportCanvasH, setViewportCanvasH] = useState(520);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const scrollHost = el.parentElement ?? el;
    const update = () => {
      setContainerWidth(el.clientWidth || 960);
      // 扣除顶部控制栏 + 吸顶列头 + 上下内边距，确保轻度活动日纵轴与网格自然铺满整个窗口高度、无截断空白
      const hostH = scrollHost.clientHeight || 680;
      setViewportCanvasH(Math.max(380, hostH - 156));
    };
    update();
    const obs = new ResizeObserver(update);
    obs.observe(el);
    if (scrollHost !== el) obs.observe(scrollHost);
    return () => obs.disconnect();
  }, []);

  // 切换日期/缩放/参数或窗口失焦/滚动时自动取消悬停预览，绝不残留浮卡
  useEffect(() => {
    setHoveredBlock(null);
  }, [data.dayKey, zoom, maxCols, mergeMins]);

  useEffect(() => {
    const clear = () => setHoveredBlock(null);
    const scrollHost = rootRef.current?.parentElement;
    window.addEventListener('blur', clear);
    scrollHost?.addEventListener('scroll', clear, { passive: true });
    return () => {
      window.removeEventListener('blur', clear);
      scrollHost?.removeEventListener('scroll', clear);
    };
  }, []);

  const isToday = data.dayKey === todayDayKey();
  useEffect(() => {
    if (!isToday) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, [isToday]);

  // 全天模式按完整 24 小时（00:00–24:00）铺排；小时/分钟模式保留离开折叠并放大细节
  const pxPerMin =
    zoom === 'day'
      ? Math.max(0.5, (viewportCanvasH - 32) / 1440)
      : zoom === 'hours'
        ? 2.6
        : 5.6;

  const layout = useMemo(() => {
    // 1:1 对齐 ParallelTimeline.swift:minColumnWidth (120px)，详情栏展开或窄窗时自动收拢列数防文字被挤切
    const fitCols = Math.max(2, Math.floor((containerWidth - 76) / 120));
    const effectiveMaxCols = Math.min(maxCols, fitCols);
    const hasRest = data.threads.length > effectiveMaxCols;
    const topThreads = data.threads.slice(0, hasRest ? Math.max(1, effectiveMaxCols - 1) : effectiveMaxCols);
    const topSet = new Set(topThreads.map((t) => t.key));

    const columns = [
      ...topThreads.map((t) => ({
        key: t.key,
        name: t.name,
        durationMs: t.durationMs,
        colorIndex: t.colorIndex,
        iconRelPath: t.iconRelPath,
        isRest: false,
      })),
      ...(hasRest
        ? [
            {
              key: '__rest__',
              name: isZh ? '其他' : 'Everything else',
              durationMs: data.threads
                .slice(topThreads.length)
                .reduce((acc, t) => acc + t.durationMs, 0),
              colorIndex: -1,
              iconRelPath: null,
              isRest: true,
            },
          ]
        : []),
    ];

    const sorted = [...data.allMoments].sort((a, b) => a.startMs - b.startMs);
    if (sorted.length === 0) {
      return {
        columns,
        height: viewportCanvasH,
        folds: [] as FoldedBreak[],
        hours: [] as { t: number; label: string; y: number }[],
        nowY: null as number | null,
        futureEndY: null as number | null,
        colBlocks: [] as MergedBlock[][],
        colRuns: [] as { startY: number; endY: number; colorIndex: number; threadKey: string }[][],
      };
    }

    const [yr, mo, dy] = data.dayKey.split('-').map(Number);
    const dayStartMs =
      yr && mo && dy ? new Date(yr, mo - 1, dy, 0, 0, 0, 0).getTime() : sorted[0]!.startMs;
    const dayEndMs =
      yr && mo && dy
        ? new Date(yr, mo - 1, dy + 1, 0, 0, 0, 0).getTime()
        : dayStartMs + 24 * 3600_000;

    const fullDayMode = zoom === 'day';
    const spanStart = fullDayMode ? dayStartMs : sorted[0]!.startMs;
    const spanEnd = fullDayMode
      ? dayEndMs
      : Math.max(spanStart + 60_000, sorted[sorted.length - 1]!.endMs);

    // 全天模式完整呈现 00:00–24:00（包含过去空白与未到来空白，不折叠）；小时/分钟模式折叠超过 25 分钟的离开空白
    const foldsRaw: { startMs: number; endMs: number }[] = [];
    if (!fullDayMode) {
      let curMaxEnd = sorted[0]!.endMs;
      for (let i = 1; i < sorted.length; i++) {
        const m = sorted[i]!;
        if (m.startMs - curMaxEnd >= BREAK_GAP_MS) {
          foldsRaw.push({ startMs: curMaxEnd, endMs: m.startMs });
        }
        if (m.endMs > curMaxEnd) curMaxEnd = m.endMs;
      }
    }

    const yOf = (t: number): number => {
      let y = 16;
      let cursor = spanStart;
      for (const f of foldsRaw) {
        if (t <= f.startMs) {
          return y + ((t - cursor) / 60_000) * pxPerMin;
        }
        y += ((f.startMs - cursor) / 60_000) * pxPerMin;
        if (t < f.endMs) {
          const ratio = (t - f.startMs) / Math.max(1, f.endMs - f.startMs);
          return y + ratio * FOLDED_BREAK_PX;
        }
        y += FOLDED_BREAK_PX;
        cursor = f.endMs;
      }
      return y + ((t - cursor) / 60_000) * pxPerMin;
    };

    const naturalHeight = fullDayMode
      ? Math.ceil(yOf(dayEndMs) + 18)
      : Math.ceil(yOf(spanEnd) + 40);
    const height = Math.max(viewportCanvasH, naturalHeight);

    const folds: FoldedBreak[] = foldsRaw.map((f) => ({
      startMs: f.startMs,
      endMs: f.endMs,
      y: yOf(f.startMs),
      minutes: Math.round((f.endMs - f.startMs) / 60_000),
    }));

    // 全天模式按本地整点 00:00..24:00（兼容 23h/25h 夏令时）；小时/分钟模式按本地整点延续铺满视口底端
    const hours: { t: number; label: string; y: number }[] = [];
    if (fullDayMode) {
      const baseYr = yr || new Date(dayStartMs).getFullYear();
      const baseMo = (mo || new Date(dayStartMs).getMonth() + 1) - 1;
      const baseDy = dy || new Date(dayStartMs).getDate();
      for (let hr = 0; hr <= 24; hr += 1) {
        const t = new Date(baseYr, baseMo, baseDy, hr, 0, 0, 0).getTime();
        if (t > dayEndMs) break;
        hours.push({
          t,
          label: hr === 24 || t === dayEndMs ? '24:00' : `${String(hr).padStart(2, '0')}:00`,
          y: yOf(t),
        });
      }
    } else {
      const cursor = new Date(spanStart);
      cursor.setMinutes(0, 0, 0);
      if (cursor.getTime() < spanStart) {
        cursor.setHours(cursor.getHours() + 1);
      }
      let guard = 0;
      while (cursor.getTime() <= dayEndMs && guard < 36) {
        const h = cursor.getTime();
        const inFold = foldsRaw.some((f) => h > f.startMs && h < f.endMs);
        if (!inFold) {
          const hy = yOf(h);
          if (hy > height - 14) break;
          hours.push({
            t: h,
            label: h === dayEndMs ? '24:00' : formatClockHM(h),
            y: hy,
          });
        }
        cursor.setHours(cursor.getHours() + 1);
        guard += 1;
      }
    }

    let nowY: number | null = null;
    let futureEndY: number | null = null;
    if (isToday && nowMs >= spanStart && nowMs <= dayEndMs) {
      const inFold = foldsRaw.some((f) => nowMs > f.startMs && nowMs < f.endMs);
      if (!inFold) {
        const ny = yOf(nowMs);
        if (ny >= 16 && ny <= height - 12) {
          nowY = ny;
          futureEndY = Math.min(height, yOf(dayEndMs));
        }
      }
    }

    const mergeGapMs = mergeMins * 60_000;
    const colBlocks: MergedBlock[][] = columns.map((col) => {
      const colMoments = sorted.filter((m) =>
        col.isRest ? !topSet.has(m.threadKey) : m.threadKey === col.key,
      );
      const merged: MergedBlock[] = [];
      for (const m of colMoments) {
        const last = merged[merged.length - 1];
        if (
          last &&
          !col.isRest &&
          mergeGapMs > 0 &&
          m.startMs - last.endMs <= mergeGapMs
        ) {
          last.endMs = Math.max(last.endMs, m.endMs);
          last.moments.push(m);
          if (m.durationMs > last.main.durationMs) last.main = m;
        } else {
          merged.push({
            blockKey: `${col.key}-${m.id}-${merged.length}`,
            threadKey: m.threadKey,
            colorIndex: m.colorIndex,
            startMs: m.startMs,
            endMs: m.endMs,
            main: m,
            moments: [m],
            isRest: col.isRest,
          });
        }
      }
      return merged;
    });

    const colRuns = columns.map((col, idx) => {
      if (col.isRest) return [];
      const blocks = colBlocks[idx] ?? [];
      const runs: { startY: number; endY: number; colorIndex: number; threadKey: string }[] = [];
      for (let i = 1; i < blocks.length; i++) {
        const prev = blocks[i - 1]!;
        const cur = blocks[i]!;
        if (cur.startMs - prev.endMs <= RUN_GAP_MS) {
          runs.push({
            startY: yOf(prev.endMs),
            endY: yOf(cur.startMs),
            colorIndex: cur.colorIndex,
            threadKey: cur.threadKey,
          });
        }
      }
      return runs;
    });

    return { columns, height, folds, hours, nowY, futureEndY, colBlocks, colRuns, yOf };
  }, [containerWidth, data.allMoments, data.dayKey, data.threads, isToday, isZh, maxCols, mergeMins, nowMs, pxPerMin, viewportCanvasH, zoom]);

  // 预计算每个时间块对应的有序帧列表，消除 mousemove 热路径上的 Set 分配与排序开销
  const blockFramesByKey = useMemo(() => {
    const map = new Map<string, SimpleFrameRef[]>();
    for (const blocks of layout.colBlocks) {
      for (const b of blocks) {
        map.set(b.blockKey, collectBlockFrames(b, data.momentFrames));
      }
    }
    return map;
  }, [data.momentFrames, layout.colBlocks]);

  const handleBlockHover = useCallback(
    (b: MergedBlock, e: React.MouseEvent<HTMLButtonElement>, preload = false) => {
      const parent = canvasRef.current?.getBoundingClientRect();
      if (!parent) return;
      const blockRect = e.currentTarget.getBoundingClientRect();
      const frac = Math.max(0, Math.min(1, (e.clientY - blockRect.top) / Math.max(1, blockRect.height)));
      const atMs = Math.round(b.startMs + frac * (b.endMs - b.startMs));
      const frames = blockFramesByKey.get(b.blockKey) ?? [];
      if (preload && frames.length > 0) {
        preloadThumbFrames(frames);
      }
      const picked = pickNearestFrame(frames, atMs);
      const activeMoment = pickMomentAt(b, atMs);
      const relX = e.clientX - parent.left;
      const relY = e.clientY - parent.top;
      const flipAbove = window.innerHeight - e.clientY < 260;
      setHoveredBlock({
        block: b,
        activeMoment,
        frame: picked?.frame ?? activeMoment.cover,
        frameIdx: picked?.index ?? 0,
        frameTotal: frames.length,
        frac,
        x: relX,
        y: relY,
        canvasW: parent.width,
        flipAbove,
        atMs,
      });
    },
    [blockFramesByKey],
  );

  const litThreadKey = hoveredBlock?.block.threadKey ?? null;
  const colTemplate = `repeat(${Math.max(1, layout.columns.length)}, minmax(0, 1fr))`;

  return (
    <div ref={rootRef} className="sc-tl">
      <div className="sc-tl__bar">
        <span className="sc-day__total sc-mono">{formatSimpleDuration(data.activeMs)}</span>
        <div className="sc-tl__controls">
          <div className="sc-tl__ctrl-group">
            <span>{isZh ? '缩放' : 'Zoom'}</span>
            <div className="sc-tl__seg">
              {(['day', 'hours', 'minutes'] as const).map((z) => (
                <button
                  key={z}
                  type="button"
                  className="sc-tl__seg-btn"
                  data-active={zoom === z ? 'true' : 'false'}
                  onClick={() => setZoom(z)}
                >
                  {z === 'day'
                    ? isZh
                      ? '全天'
                      : 'Day'
                    : z === 'hours'
                      ? isZh
                        ? '小时'
                        : 'Hours'
                      : isZh
                        ? '分钟'
                        : 'Minutes'}
                </button>
              ))}
            </div>
          </div>

          <div className="sc-tl__ctrl-group">
            <span>{isZh ? '列数' : 'Columns'}</span>
            <div className="sc-tl__seg">
              {([4, 6, 8] as const).map((c) => (
                <button
                  key={c}
                  type="button"
                  className="sc-tl__seg-btn sc-mono"
                  data-active={maxCols === c ? 'true' : 'false'}
                  onClick={() => setMaxCols(c)}
                >
                  {c}
                </button>
              ))}
            </div>
          </div>

          <div className="sc-tl__ctrl-group">
            <span>{isZh ? '合并间隔' : 'Join gaps under'}</span>
            <div className="sc-tl__seg">
              {([0, 2, 5, 15] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  className="sc-tl__seg-btn sc-mono"
                  data-active={mergeMins === m ? 'true' : 'false'}
                  onClick={() => setMergeMins(m)}
                >
                  {m === 0 ? (isZh ? '关' : 'Off') : `${m}m`}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>

      {layout.columns.length === 0 ? (
        <p style={{ color: 'var(--sc-ink5)', fontSize: 13.5, marginTop: 28 }}>
          {isZh ? '这一天暂无时间轴记录。' : 'No timeline activity for this day.'}
        </p>
      ) : (
        <>
          <div className="sc-tl__header-sticky" style={{ gridTemplateColumns: colTemplate }}>
            {layout.columns.map((col) => (
              <div
                key={col.key}
                className="sc-tl__col-head"
                onClick={() => {
                  if (!col.isRest) onOpenThread(col.key);
                }}
              >
                <ThreadMark
                  iconRelPath={col.iconRelPath}
                  colorIndex={col.isRest ? 0 : col.colorIndex}
                  name={col.name}
                  size={18}
                  isDark={isDark}
                />
                <span className="sc-tl__col-name">{col.name}</span>
                <span className="sc-tl__col-dur sc-mono">{formatSimpleDuration(col.durationMs)}</span>
              </div>
            ))}
          </div>

          <div
            ref={canvasRef}
            className="sc-tl__canvas"
            style={{ height: layout.height }}
            onMouseLeave={() => setHoveredBlock(null)}
          >
            {layout.hours.map((h) => (
              <div key={h.t}>
                <span className="sc-tl__hour-label sc-mono" style={{ top: h.y }}>
                  {h.label}
                </span>
                <div className="sc-tl__hour-line" style={{ top: h.y }} />
              </div>
            ))}

            {layout.folds.map((f, idx) => (
              <div key={idx}>
                <span
                  className="sc-tl__fold-label"
                  style={{ top: f.y + FOLDED_BREAK_PX / 2 }}
                >
                  {isZh ? `离开 ${formatSimpleDuration(f.minutes * 60_000)}` : `Away ${formatSimpleDuration(f.minutes * 60_000)}`}
                </span>
                <div className="sc-tl__fold" style={{ top: f.y + 7 }} />
              </div>
            ))}

            {layout.nowY !== null && layout.futureEndY !== null && layout.futureEndY > layout.nowY && (
              <div
                className="sc-tl__future-veil"
                style={{ top: layout.nowY, height: layout.futureEndY - layout.nowY }}
              />
            )}

            {layout.nowY !== null && (
              <div className="sc-tl__now" style={{ top: layout.nowY }}>
                <span className="sc-tl__now-dot" />
                <span className="sc-tl__now-line" />
              </div>
            )}

            <div className="sc-tl__cols" style={{ gridTemplateColumns: colTemplate, height: layout.height }}>
              {layout.columns.map((col, colIdx) => (
                <div key={col.key} className="sc-tl__col" style={{ height: layout.height }}>
                  {(layout.colRuns[colIdx] ?? []).map((run, rIdx) => (
                    <div
                      key={rIdx}
                      className="sc-tl__run-line"
                      style={{
                        top: run.startY,
                        height: Math.max(0, run.endY - run.startY),
                        background: markColor(run.colorIndex, isDark),
                        opacity: litThreadKey && litThreadKey !== run.threadKey ? 0.08 : 0.3,
                      }}
                    />
                  ))}
                  {(layout.colBlocks[colIdx] ?? []).map((b) => {
                    const top = layout.yOf ? layout.yOf(b.startMs) : 0;
                    const bottom = layout.yOf ? layout.yOf(b.endMs) : 20;
                    const h = Math.max(6, bottom - top);
                    const bg = b.isRest
                      ? isDark
                        ? 'rgba(130, 130, 125, 0.44)'
                        : 'rgba(120, 119, 113, 0.42)'
                      : markColor(b.colorIndex, isDark);
                    const dimmed = litThreadKey !== null && litThreadKey !== b.threadKey;
                    const selected = b.moments.some((m) => m.id === selectedMomentId);
                    const isThisHovered = hoveredBlock?.block.blockKey === b.blockKey;
                    return (
                      <button
                        key={b.blockKey}
                        type="button"
                        className="sc-tl__block"
                        style={{
                          top,
                          height: h,
                          borderRadius: Math.min(7, h / 2),
                          background: bg,
                          color: 'rgba(255,255,255,0.95)',
                          opacity: dimmed ? 0.24 : 1,
                          outline: selected ? '1.5px solid var(--sc-ink)' : 'none',
                        }}
                        onMouseEnter={(e) => handleBlockHover(b, e, true)}
                        onMouseMove={(e) => handleBlockHover(b, e, false)}
                        onMouseLeave={() => setHoveredBlock(null)}
                        onClick={() => {
                          if (isThisHovered && hoveredBlock) {
                            onSelectMoment(hoveredBlock.activeMoment, hoveredBlock.frame?.id ?? null);
                          } else {
                            onSelectMoment(b.main);
                          }
                        }}
                      >
                        {h >= 18 && (
                          <span
                            className="sc-tl__block-text"
                            style={
                              {
                                '--sc-tl-lines': Math.max(1, Math.min(5, Math.floor((h - 6) / 15))),
                              } as CSSProperties
                            }
                          >
                            {b.isRest ? `${b.main.threadName} · ` : ''}
                            {b.main.title}
                          </span>
                        )}
                        {isThisHovered && hoveredBlock && h >= 10 && (
                          <span
                            aria-hidden="true"
                            className="sc-tl__scrub-line"
                            style={{ top: `${hoveredBlock.frac * 100}%` }}
                          />
                        )}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>

            {hoveredBlock && (() => {
              const hasShot = Boolean(hoveredBlock.frame);
              const cardW = hasShot ? 280 : 244;
              const cardH = hasShot ? 230 : 76;
              const flipOffset = hasShot ? 238 : 82;
              const rawTop = hoveredBlock.flipAbove ? hoveredBlock.y - flipOffset : hoveredBlock.y + 18;
              const maxTop = Math.max(8, layout.height - cardH - 8);
              const clampedTop = Math.max(8, Math.min(maxTop, rawTop));
              return (
                <div
                  className={`sc-strip-preview${hasShot ? '' : ' sc-strip-preview--compact'}`}
                  style={{
                    width: cardW,
                    left: Math.max(78, Math.min(Math.max(78, hoveredBlock.canvasW - cardW - 4), hoveredBlock.x - cardW / 2)),
                    top: clampedTop,
                  }}
                >
                  {hasShot && (
                    <SimpleShot
                      frame={hoveredBlock.frame}
                      useWindowCrop
                      scrubMode
                      placeholderText={hoveredBlock.activeMoment.appName}
                    />
                  )}
                  <div
                    className="sc-strip-preview__row"
                    style={hasShot ? undefined : { marginTop: 0 }}
                  >
                    <ThreadMark
                      iconRelPath={hoveredBlock.activeMoment.appIcon}
                      colorIndex={hoveredBlock.block.colorIndex}
                      name={hoveredBlock.activeMoment.threadName}
                      size={16}
                      isDark={isDark}
                    />
                    <span className="sc-strip-preview__thread">
                      {hoveredBlock.activeMoment.threadName}
                    </span>
                    {hasShot && hoveredBlock.frameTotal > 1 ? (
                      <span className="sc-mono" style={{ fontSize: 10.5, color: 'var(--sc-ink6)', flexShrink: 0 }}>
                        {hoveredBlock.frameIdx + 1}/{hoveredBlock.frameTotal}
                      </span>
                    ) : !hasShot ? (
                      <span style={{ fontSize: 10.5, color: 'var(--sc-ink6)', flexShrink: 0 }}>
                        {isZh ? '未截屏' : 'No capture'}
                      </span>
                    ) : null}
                    <span className="sc-strip-preview__time sc-mono">
                      {formatClockHM(hoveredBlock.frame?.tsMs ?? hoveredBlock.atMs)}
                    </span>
                  </div>
                  <div className="sc-strip-preview__title">
                    {displayPreviewTitle(
                      hoveredBlock.frame?.subwindowName,
                      hoveredBlock.activeMoment.appName,
                      hoveredBlock.activeMoment.title,
                    )}
                  </div>
                </div>
              );
            })()}
          </div>
        </>
      )}
    </div>
  );
}
