// 顶部总览导航条（Overview Minimap）：展示整个加载跨度内的活动覆盖与 CPU 脉搏，
// 支持拖拽视口框平移、拖拽左右边缘手柄缩放，以及点击空白处快速定位。

import { useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import type { PulseOverviewBin } from '@/lib/types';

import { computeTimeTicks, fmtClockPrecise, fmtPulseDuration } from './pulseModel';

interface PulseOverviewBarProps {
  domainStartMs: number;
  domainEndMs: number;
  viewStartMs: number;
  viewEndMs: number;
  selection: { startMs: number; endMs: number } | null;
  bins: readonly PulseOverviewBin[];
  minSpanMs: number;
  onChangeView: (startMs: number, endMs: number) => void;
}

export function PulseOverviewBar({
  domainStartMs,
  domainEndMs,
  viewStartMs,
  viewEndMs,
  selection,
  bins,
  minSpanMs,
  onChangeView,
}: PulseOverviewBarProps) {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const railRef = useRef<HTMLDivElement | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => () => {
    dragCleanupRef.current?.();
  }, []);

  const domainSpan = Math.max(1, domainEndMs - domainStartMs);
  const leftPct = Math.max(0, Math.min(100, ((viewStartMs - domainStartMs) / domainSpan) * 100));
  const rightPct = Math.max(leftPct, Math.min(100, ((viewEndMs - domainStartMs) / domainSpan) * 100));
  const widthPct = Math.max(1.2, rightPct - leftPct);

  const selLeftPct = selection
    ? Math.max(0, Math.min(100, ((selection.startMs - domainStartMs) / domainSpan) * 100))
    : null;
  const selWidthPct = selection
    ? Math.max(0.4, ((selection.endMs - selection.startMs) / domainSpan) * 100)
    : null;

  const ticks = useMemo(
    () => computeTimeTicks(domainStartMs, domainEndMs, 860, isZh).slice(0, 8),
    [domainStartMs, domainEndMs, isZh],
  );

  // 构建不坠零的 CPU 概览折线（遇到 null 主动断段）
  const cpuPolylines = useMemo(() => {
    const segs: string[] = [];
    let pts: string[] = [];
    const n = bins.length;
    if (n === 0) return segs;
    for (let i = 0; i < n; i += 1) {
      const b = bins[i]!;
      if (b.cpuPct === null || !Number.isFinite(b.cpuPct)) {
        if (pts.length > 0) {
          segs.push(pts.join(' '));
          pts = [];
        }
        continue;
      }
      const x = (((b.startMs + b.endMs) * 0.5 - domainStartMs) / domainSpan) * 1000;
      const y = 32 - (Math.max(0, Math.min(100, b.cpuPct)) / 100) * 26;
      pts.push(`${x.toFixed(1)},${y.toFixed(1)}`);
    }
    if (pts.length > 0) segs.push(pts.join(' '));
    return segs;
  }, [bins, domainSpan, domainStartMs]);

  const startDrag = (mode: 'move' | 'left' | 'right', e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const el = railRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 1) return;

    const originX = e.clientX;
    const origStart = viewStartMs;
    const origEnd = viewEndMs;
    const origSpan = origEnd - origStart;

    const onMove = (ev: PointerEvent) => {
      const dxMs = ((ev.clientX - originX) / rect.width) * domainSpan;
      if (mode === 'move') {
        let s = origStart + dxMs;
        let en = origEnd + dxMs;
        if (s < domainStartMs) {
          s = domainStartMs;
          en = Math.min(domainEndMs, s + origSpan);
        } else if (en > domainEndMs) {
          en = domainEndMs;
          s = Math.max(domainStartMs, en - origSpan);
        }
        onChangeView(Math.round(s), Math.round(en));
      } else if (mode === 'left') {
        const s = Math.max(domainStartMs, Math.min(origEnd - minSpanMs, origStart + dxMs));
        onChangeView(Math.round(s), origEnd);
      } else {
        const en = Math.min(domainEndMs, Math.max(origStart + minSpanMs, origEnd + dxMs));
        onChangeView(origStart, Math.round(en));
      }
    };

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('blur', onUp);
      if (dragCleanupRef.current === cleanup) {
        dragCleanupRef.current = null;
      }
    };
    const onUp = () => {
      cleanup();
    };
    dragCleanupRef.current?.();
    dragCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('blur', onUp);
  };

  const handleRailClick = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget && !(e.target as HTMLElement).closest('.pl-ov__svg')) return;
    const el = railRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const center = domainStartMs + ratio * domainSpan;
    const half = (viewEndMs - viewStartMs) * 0.5;
    let s = center - half;
    let en = center + half;
    if (s < domainStartMs) {
      s = domainStartMs;
      en = Math.min(domainEndMs, s + half * 2);
    } else if (en > domainEndMs) {
      en = domainEndMs;
      s = Math.max(domainStartMs, en - half * 2);
    }
    onChangeView(Math.round(s), Math.round(en));
  };

  const domainStartDate = new Date(domainStartMs);
  const domainEndDate = new Date(domainEndMs);
  const headerRange = `${String(domainStartDate.getMonth() + 1).padStart(2, '0')}.${String(
    domainStartDate.getDate(),
  ).padStart(2, '0')} ${fmtClockPrecise(domainStartMs, false)} — ${
    domainEndDate.getDate() !== domainStartDate.getDate()
      ? `${String(domainEndDate.getMonth() + 1).padStart(2, '0')}.${String(domainEndDate.getDate()).padStart(2, '0')} `
      : ''
  }${fmtClockPrecise(domainEndMs, false)}`;

  return (
    <section className="pl-overview" aria-label={isZh ? '全天概览' : 'Day overview'}>
      <div className="pl-overview__head">
        <span className="pl-overview__title">{isZh ? '全览' : 'Overview'}</span>
        <span className="pl-overview__meta cn-numeric">
          {headerRange} · {fmtPulseDuration(domainSpan, isZh)}
        </span>
      </div>

      <div ref={railRef} className="pl-overview__rail" onPointerDown={handleRailClick}>
        <svg className="pl-ov__svg" viewBox="0 0 1000 36" preserveAspectRatio="none" aria-hidden="true">
          {/* 活动覆盖底纹 */}
          {bins.map((b, i) => {
            if (!b.hasActivity) return null;
            const x = ((b.startMs - domainStartMs) / domainSpan) * 1000;
            const w = Math.max(2, ((b.endMs - b.startMs) / domainSpan) * 1000);
            return <rect key={i} x={x} y={24} width={w} height={10} rx={1} className="pl-ov__act-bar" />;
          })}
          {/* CPU 脉搏轮廓（缺失处断开，绝不坠零） */}
          {cpuPolylines.map((pts, idx) => (
            <polyline key={idx} points={pts} fill="none" className="pl-ov__cpu-line" vectorEffect="non-scaling-stroke" />
          ))}
        </svg>

        {/* 拖选分析区投影 */}
        {selLeftPct !== null && selWidthPct !== null && (
          <div
            className="pl-overview__sel"
            style={{ left: `${selLeftPct}%`, width: `${selWidthPct}%` }}
            aria-hidden="true"
          />
        )}

        {/* 可拖动/可缩放当前视口框 */}
        <div
          className="pl-overview__viewport"
          style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
          onPointerDown={(e) => startDrag('move', e)}
        >
          <span
            className="pl-overview__handle is-left"
            onPointerDown={(e) => startDrag('left', e)}
            aria-hidden="true"
          />
          <span
            className="pl-overview__handle is-right"
            onPointerDown={(e) => startDrag('right', e)}
            aria-hidden="true"
          />
        </div>
      </div>

      <div className="pl-overview__ticks cn-numeric" aria-hidden="true">
        {ticks.map((tk) => {
          const pct = ((tk.ms - domainStartMs) / domainSpan) * 100;
          if (pct < 2 || pct > 98) return null;
          return (
            <span key={tk.ms} className={`pl-overview__tick${tk.isDayBoundary ? ' is-day' : ''}`} style={{ left: `${pct}%` }}>
              {tk.label}
            </span>
          );
        })}
      </div>
    </section>
  );
}
