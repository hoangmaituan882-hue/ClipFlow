// 1:1 复刻 Screencap CanvasPage.swift（canvas.webp）：
// 按耗时比例铺排的 2D 空间地图 + 同应用/站点多次访问合为 1 张可横扫回放的卡片 + 按 T 展开 Time Machine 历史日叠层与右侧刻度尺。

import { History, Minus, Plus } from 'lucide-react';
import { type CSSProperties, useEffect, useRef, useState } from 'react';

import type { SimpleCanvasPlace, SimpleCanvasPayload } from '@/lib/types';

import { todayDayKey } from '../format';

import {
  formatClockHM,
  formatDayChip,
  formatSimpleDuration,
  preloadThumbFrames,
  SimpleShot,
  ThreadMark,
} from './simpleTheme';

function ScrubbablePlaceCard({
  place,
  colorIndex,
  isDark,
  dimmed,
  onOpenMoment,
}: {
  place: SimpleCanvasPlace;
  colorIndex: number;
  isDark: boolean;
  dimmed: boolean;
  onOpenMoment: (momentId: number, frameId?: number) => void;
}) {
  const [hoverFrac, setHoverFrac] = useState<number | null>(null);
  const frames = place.frames;
  const activeIdx =
    hoverFrac !== null && frames.length > 0
      ? Math.min(frames.length - 1, Math.floor(hoverFrac * frames.length))
      : frames.length > 0
        ? frames.length - 1
        : -1;
  const activeFrame = activeIdx >= 0 ? frames[activeIdx]! : null;

  return (
    <div
      className="sc-canvas-place"
      style={{ opacity: dimmed ? 0.2 : 1, transition: 'opacity 140ms ease' }}
    >
      <div
        className="sc-canvas-place__shot"
        style={{ position: 'relative' }}
        onMouseEnter={() => {
          if (frames.length > 1) preloadThumbFrames(frames);
        }}
        onMouseMove={(e) => {
          if (frames.length <= 1) return;
          const r = e.currentTarget.getBoundingClientRect();
          setHoverFrac(Math.max(0, Math.min(0.999, (e.clientX - r.left) / Math.max(1, r.width))));
        }}
        onMouseLeave={() => setHoverFrac(null)}
        onClick={() => onOpenMoment(activeFrame?.momentId ?? place.momentId, activeFrame?.id)}
      >
        <SimpleShot
          frame={activeFrame}
          thumbWidth={hoverFrac === null ? 760 : 420}
          scrubMode={hoverFrac !== null}
          keepVisibleOnSwitch
          useWindowCrop
          placeholderText={place.sublabel}
        />
        {hoverFrac !== null && frames.length > 1 && (
          <>
            <div className="sc-canvas-scrub-line" style={{ left: `${hoverFrac * 100}%` }} />
            {activeFrame && (
              <span className="sc-canvas-scrub-time sc-mono">
                {formatClockHM(activeFrame.tsMs)}
              </span>
            )}
          </>
        )}
      </div>
      <div className="sc-canvas-place__foot">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <ThreadMark
            iconRelPath={place.appIcon}
            colorIndex={colorIndex}
            name={place.sublabel || place.label}
            size={15}
            isDark={isDark}
          />
          <span
            style={{
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              color: 'var(--sc-ink2)',
              fontWeight: 500,
            }}
          >
            {place.label}
          </span>
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
          {place.visitCount > 1 && (
            <span className="sc-canvas-visit-badge sc-mono">{place.visitCount}×</span>
          )}
          <span className="sc-mono" style={{ color: 'var(--sc-ink5)', fontSize: 11 }}>
            {formatSimpleDuration(place.durationMs)}
          </span>
        </span>
      </div>
    </div>
  );
}

export function SimpleCanvasView({
  data,
  query,
  isDark,
  isZh,
  onSelectDay,
  onOpenMoment,
}: {
  data: SimpleCanvasPayload;
  query: string;
  isDark: boolean;
  isZh: boolean;
  onSelectDay: (dayKey: string) => void;
  onOpenMoment: (momentId: number, frameId?: number) => void;
}) {
  const [timeMachine, setTimeMachine] = useState(false);
  const [tmSettled, setTmSettled] = useState(false);
  const [zoom, setZoom] = useState(100);
  const [focusedCluster, setFocusedCluster] = useState<string | null>(null);
  const [panning, setPanning] = useState(false);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const dragPanRef = useRef<{ x: number; y: number; sl: number; st: number } | null>(null);
  const isCurrentToday = data.dayKey === todayDayKey();

  // 切换日期时自动解除上一天的聚焦簇，防止新一天所有卡片长期置灰
  useEffect(() => {
    setFocusedCluster(null);
  }, [data.dayKey]);

  // 时光机入场微交错完成后归零延迟，让 hover 移出即刻回弹不发黏
  useEffect(() => {
    if (!timeMachine) {
      setTmSettled(false);
      return;
    }
    const timer = window.setTimeout(() => setTmSettled(true), 340);
    return () => window.clearTimeout(timer);
  }, [timeMachine]);

  // 使用原生 non-passive wheel 监听阻止 WebView2 原生整页缩放
  useEffect(() => {
    const el = surfaceRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        setZoom((z) => Math.max(50, Math.min(150, z + (e.deltaY < 0 ? 10 : -10))));
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      const el = document.activeElement as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) {
        return;
      }
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key === '0') {
        e.preventDefault();
        setZoom(100);
      } else if (mod && (e.key === '=' || e.key === '+')) {
        e.preventDefault();
        setZoom((z) => Math.min(150, z + 15));
      } else if (mod && e.key === '-') {
        e.preventDefault();
        setZoom((z) => Math.max(50, z - 15));
      } else if (!mod && !e.altKey && (e.key === 't' || e.key === 'T')) {
        e.preventDefault();
        setTimeMachine((v) => !v);
      } else if (e.key === 'Escape' && timeMachine) {
        e.preventDefault();
        e.stopPropagation();
        setTimeMachine(false);
      } else if (e.key === 'Escape' && focusedCluster) {
        e.preventDefault();
        e.stopPropagation();
        setFocusedCluster(null);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [focusedCluster, timeMachine]);

  const lowerQ = query.trim().toLowerCase();
  const rulerDays = [...data.recentDays].reverse();
  // 递减间隔微交错（距今天越近越先展开，总跨度 ≤92ms，收起时全员 0ms 同步折回）
  const tmEnterDelays = [0, 22, 40, 56, 70, 82, 92];

  useEffect(() => {
    if (!timeMachine) return;
    const el = surfaceRef.current;
    if (!el || el.scrollTop <= 0) return;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    el.scrollTo({ top: 0, behavior: reduced ? 'auto' : 'smooth' });
  }, [timeMachine]);

  return (
    <div className="sc-canvas-wrap">
      <div
        className="sc-tm-ruler"
        data-open={timeMachine ? 'true' : 'false'}
        aria-hidden={!timeMachine}
      >
        {rulerDays.map((stub) => (
          <button
            key={stub.dayKey}
            type="button"
            className="sc-tm-tick"
            tabIndex={timeMachine ? 0 : -1}
            title={`${formatDayChip(stub.dayKey, isZh)} · ${formatSimpleDuration(stub.activeMs)}`}
            onClick={() => {
              onSelectDay(stub.dayKey);
              setTimeMachine(false);
            }}
          >
            <span className="sc-mono" style={{ fontSize: 10.5 }}>
              {stub.dayKey.slice(5)}
            </span>
            <span className="sc-tm-tick__line" style={{ width: 20 }} />
          </button>
        ))}
        <button
          type="button"
          className="sc-tm-tick"
          tabIndex={timeMachine ? 0 : -1}
          onClick={() => setTimeMachine(false)}
        >
          <span className="sc-mono" style={{ fontSize: 11, fontWeight: 600, color: 'var(--sc-ink)' }}>
            {isCurrentToday ? (isZh ? '今天' : 'Today') : data.dayKey.slice(5)}
          </span>
          <span className="sc-tm-tick__line" style={{ width: 34, background: 'var(--sc-ink)' }} />
        </button>
      </div>

      <div
        ref={surfaceRef}
        className="sc-canvas-surface"
        data-tm-open={timeMachine ? 'true' : 'false'}
        style={{
          cursor: panning ? 'grabbing' : undefined,
        }}
        onDoubleClick={(e) => {
          const target = e.target as HTMLElement | null;
          if (focusedCluster && !target?.closest('.sc-canvas-cluster, .sc-tm-row, button, a, input')) {
            setFocusedCluster(null);
          }
        }}
        onMouseDown={(e) => {
          const target = e.target as HTMLElement | null;
          const onBlank = !target?.closest('.sc-canvas-cluster, .sc-tm-row, button, a, input');
          // 中键或空白区按住拖拽平移画布（阻止中键触发浏览器自动滚屏圆圈）
          if (e.button === 1 || (e.button === 0 && onBlank)) {
            if (e.button === 1) e.preventDefault();
            const el = surfaceRef.current;
            if (!el) return;
            setPanning(true);
            dragPanRef.current = { x: e.clientX, y: e.clientY, sl: el.scrollLeft, st: el.scrollTop };
          }
        }}
        onMouseMove={(e) => {
          const pan = dragPanRef.current;
          const el = surfaceRef.current;
          if (!pan || !el) return;
          el.scrollLeft = pan.sl - (e.clientX - pan.x);
          el.scrollTop = pan.st - (e.clientY - pan.y);
        }}
        onMouseUp={() => {
          dragPanRef.current = null;
          setPanning(false);
        }}
        onMouseLeave={() => {
          dragPanRef.current = null;
          setPanning(false);
        }}
      >
        <div
          className="sc-tm-collapse"
          data-open={timeMachine ? 'true' : 'false'}
          data-settled={tmSettled ? 'true' : 'false'}
          aria-hidden={!timeMachine}
        >
          <div className="sc-tm-collapse__inner">
            <div className="sc-tm-stack">
              {rulerDays.length === 0 ? (
                <div className="sc-tm-empty">
                  {isZh ? '暂无更早的历史画布记录' : 'No earlier canvas days yet'}
                </div>
              ) : (
                rulerDays.map((d, idx, arr) => {
                  const widthPct = 88 + (idx / Math.max(1, arr.length)) * 10;
                  const opacity = 0.36 + ((idx + 1) / arr.length) * 0.48;
                  const rankFromRecent = arr.length - 1 - idx;
                  const enterDelay =
                    tmEnterDelays[Math.min(rankFromRecent, tmEnterDelays.length - 1)]!;
                  return (
                    <button
                      key={d.dayKey}
                      type="button"
                      className="sc-tm-row"
                      tabIndex={timeMachine ? 0 : -1}
                      style={
                        {
                          width: `${widthPct}%`,
                          '--tm-opacity': opacity,
                          '--tm-delay': `${enterDelay}ms`,
                        } as CSSProperties
                      }
                      onClick={() => {
                        onSelectDay(d.dayKey);
                        setTimeMachine(false);
                      }}
                    >
                      <span style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--sc-ink2)' }}>
                        {formatDayChip(d.dayKey, isZh)}
                      </span>
                      <span
                        style={{
                          fontSize: 12,
                          color: 'var(--sc-ink5)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {d.topThreads.join(' · ')}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </div>

        {data.clusters.length === 0 ? (
          <p style={{ color: 'var(--sc-ink5)', fontSize: 13.5 }}>
            {isZh ? '这一天暂无可铺排的空间画布记录。' : 'Nothing on the canvas for this day.'}
          </p>
        ) : (
          <div
            className="sc-canvas-grid"
            style={{ zoom: zoom / 100 }}
          >
            {data.clusters.map((cluster, idx) => {
              const isHero = idx === 0 && cluster.durationMs > 0;
              const colSpan = focusedCluster === cluster.threadKey ? 12 : isHero ? 6 : idx < 3 ? 3 : 4;
              const clusterNameMatches = !lowerQ || cluster.name.toLowerCase().includes(lowerQ);
              const placeMatches = (p: SimpleCanvasPlace) =>
                clusterNameMatches ||
                p.label.toLowerCase().includes(lowerQ) ||
                p.sublabel.toLowerCase().includes(lowerQ) ||
                p.frames.some((f) => f.ocrText.toLowerCase().includes(lowerQ));
              const clusterMatches =
                clusterNameMatches || cluster.places.some(placeMatches);
              const dimmedCluster =
                (focusedCluster !== null && focusedCluster !== cluster.threadKey) || !clusterMatches;

              return (
                <div
                  key={cluster.threadKey}
                  className="sc-canvas-cluster"
                  style={{
                    gridColumn: `span ${colSpan} / span ${colSpan}`,
                    opacity: dimmedCluster ? 0.22 : 1,
                    transition: 'opacity 160ms ease',
                  }}
                >
                  <div
                    className="sc-canvas-cluster__head"
                    onClick={() =>
                      setFocusedCluster((cur) =>
                        cur === cluster.threadKey ? null : cluster.threadKey,
                      )
                    }
                  >
                    <span
                      className="sc-canvas-cluster__name"
                      style={{ fontSize: isHero ? 20 : 15 }}
                    >
                      {cluster.name}
                    </span>
                    <span className="sc-canvas-cluster__dur sc-mono">
                      {formatSimpleDuration(cluster.durationMs)}
                    </span>
                  </div>

                  {cluster.places[0] && (
                    <ScrubbablePlaceCard
                      place={cluster.places[0]}
                      colorIndex={cluster.colorIndex}
                      isDark={isDark}
                      dimmed={Boolean(lowerQ) && !placeMatches(cluster.places[0])}
                      onOpenMoment={onOpenMoment}
                    />
                  )}

                  {cluster.places.length > 1 && (
                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                        gap: 10,
                      }}
                    >
                      {cluster.places.slice(1, 6).map((pl) => (
                        <ScrubbablePlaceCard
                          key={pl.placeKey}
                          place={pl}
                          colorIndex={cluster.colorIndex}
                          isDark={isDark}
                          dimmed={Boolean(lowerQ) && !placeMatches(pl)}
                          onOpenMoment={onOpenMoment}
                        />
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 右下角画布浮控（时光机 T + 缩放） */}
      <div className="sc-canvas-controls">
        <button
          type="button"
          className="sc-canvas-ctrl-btn sc-canvas-ctrl-btn--tm"
          data-active={timeMachine ? 'true' : 'false'}
          aria-pressed={timeMachine}
          title={isZh ? '时光机叠层 (T)' : 'Stack previous days (T)'}
          onClick={() => setTimeMachine((v) => !v)}
        >
          <History size={14} strokeWidth={1.7} />
        </button>
        <button
          type="button"
          className="sc-canvas-ctrl-btn"
          title={isZh ? '缩小' : 'Zoom out'}
          onClick={() => setZoom((z) => Math.max(50, z - 15))}
        >
          <Minus size={14} strokeWidth={1.7} />
        </button>
        <button
          type="button"
          className="sc-canvas-zoom-btn sc-mono"
          title={isZh ? '重置缩放 (Ctrl+0)' : 'Reset zoom (Ctrl+0)'}
          onClick={() => setZoom(100)}
        >
          {zoom}%
        </button>
        <button
          type="button"
          className="sc-canvas-ctrl-btn"
          title={isZh ? '放大' : 'Zoom in'}
          onClick={() => setZoom((z) => Math.min(150, z + 15))}
        >
          <Plus size={14} strokeWidth={1.7} />
        </button>
      </div>
    </div>
  );
}
