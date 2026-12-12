// ScreenMemo 顶部 24 小时分段活动分布条（EventStrip）
// 版权说明：视觉结构与交互逻辑适配自 ScreenMemoDesktop (AGPL-3.0-only, woijfwefw/ScreenMemoDesktop)。

import { memo, useMemo, useState } from 'react';

import type { DynamicsBatchStatus, DynamicsSegmentRow } from '@/lib/types';

import { fallbackColorForName } from '../format';
import {
  computeAppShares,
  durLabel,
  fmtHm,
  framesLabel,
  parseEventVM,
  segStateOf,
} from './dynamicsModel';

const DAY_MS = 24 * 3_600_000;
const HOURS = Array.from({ length: 24 }, (_, i) => i);

interface DynamicsEventStripProps {
  dayKey: string;
  segments: readonly DynamicsSegmentRow[];
  selectedId: number | null;
  activeHour: number | null;
  batch: DynamicsBatchStatus | null;
  isZh: boolean;
  onSelect: (seg: DynamicsSegmentRow) => void;
}

function dayStartLocalMs(dayKey: string): number {
  const [y, m, d] = dayKey.split('-').map(Number);
  return new Date(y || 2026, (m || 1) - 1, d || 1, 0, 0, 0, 0).getTime();
}

export const DynamicsEventStrip = memo(function DynamicsEventStrip({
  dayKey,
  segments,
  selectedId,
  activeHour,
  batch,
  isZh,
  onSelect,
}: DynamicsEventStripProps) {
  const [hovered, setHovered] = useState<{
    seg: DynamicsSegmentRow;
    leftPct: number;
  } | null>(null);

  const dayStart = useMemo(() => dayStartLocalMs(dayKey), [dayKey]);
  const dayEnd = dayStart + DAY_MS;

  const activeHours = useMemo(() => {
    const set = new Set<number>();
    for (const seg of segments) {
      const h0 = Math.max(0, Math.min(23, Math.floor((seg.startMs - dayStart) / 3_600_000)));
      const h1 = Math.max(0, Math.min(23, Math.floor((Math.max(seg.startMs, seg.endMs - 1) - dayStart) / 3_600_000)));
      for (let h = h0; h <= h1; h += 1) set.add(h);
    }
    return set;
  }, [dayStart, segments]);

  const nowPct = useMemo(() => {
    const now = Date.now();
    if (now < dayStart || now > dayEnd) return null;
    return ((now - dayStart) / DAY_MS) * 100;
  }, [dayEnd, dayStart]);

  const hoveredInfo = useMemo(() => {
    if (!hovered) return null;
    const { seg } = hovered;
    const state = segStateOf(seg, batch);
    const vm = state === 'done' || state === 'merging' ? parseEventVM(seg) : null;
    const shares = computeAppShares(seg);
    return {
      seg,
      state,
      title: vm?.title || (state === 'failed' ? (isZh ? '归纳失败' : 'Failed') : isZh ? '待归纳' : 'Pending'),
      shares,
    };
  }, [batch, hovered, isZh]);

  return (
    <div className="st-dy-strip" onMouseLeave={() => setHovered(null)}>
      <div className="st-dy-strip__track">
        {/* 24 小时竖格背景 */}
        <div className="st-dy-strip__grid" aria-hidden="true">
          {HOURS.map((h) => (
            <span
              key={h}
              className={`st-dy-strip__cell${activeHour === h ? ' is-active-hour' : ''}`}
            />
          ))}
        </div>

        {/* 每一段动态的堆叠色块 */}
        {segments.map((seg) => {
          const clampedStart = Math.max(dayStart, Math.min(dayEnd, seg.startMs));
          const clampedEnd = Math.max(clampedStart + 60_000, Math.min(dayEnd, seg.endMs));
          const leftPct = ((clampedStart - dayStart) / DAY_MS) * 100;
          const widthPct = Math.max(0.28, ((clampedEnd - clampedStart) / DAY_MS) * 100);
          const state = segStateOf(seg, batch);
          const shares = computeAppShares(seg);
          const isSelected = selectedId === seg.id;

          return (
            <button
              key={seg.id}
              type="button"
              className={`st-dy-strip__seg is-${state}${isSelected ? ' is-selected' : ''}`}
              style={{
                left: `${leftPct}%`,
                width: `${widthPct}%`,
              }}
              aria-label={`${fmtHm(seg.startMs)}–${fmtHm(seg.endMs)}`}
              onMouseEnter={() => setHovered({ seg, leftPct: Math.min(92, Math.max(8, leftPct + widthPct / 2)) })}
              onFocus={() => setHovered({ seg, leftPct: Math.min(92, Math.max(8, leftPct + widthPct / 2)) })}
              onClick={() => onSelect(seg)}
            >
              {shares.length > 0 ? (
                shares.slice(0, 4).map((sh, idx) => (
                  <span
                    key={`${sh.exeKey}-${idx}`}
                    className="st-dy-strip__slice"
                    style={{
                      flex: Math.max(1, sh.pct),
                      background: sh.dominantColor || fallbackColorForName(sh.displayName),
                    }}
                  />
                ))
              ) : (
                <span className="st-dy-strip__slice" style={{ flex: 1, background: 'var(--st-flow)' }} />
              )}
            </button>
          );
        })}

        {/* 当前时刻红线 */}
        {nowPct !== null && (
          <span
            className="st-dy-strip__now"
            style={{ left: `${nowPct}%` }}
            aria-hidden="true"
          />
        )}
      </div>

      {/* 00 .. 23 刻度轴 */}
      <div className="st-dy-strip__axis cn-numeric" aria-hidden="true">
        {HOURS.map((h) => (
          <span
            key={h}
            className={`st-dy-strip__tick${activeHours.has(h) ? ' is-lit' : ''}${activeHour === h ? ' is-cur' : ''}`}
          >
            {String(h).padStart(2, '0')}
          </span>
        ))}
      </div>

      {/* 悬停浮层提示 */}
      {hovered && hoveredInfo && (
        <div
          className="st-dy-strip__tip"
          style={{ left: `${hovered.leftPct}%` }}
          role="tooltip"
        >
          <div className="st-dy-strip__tip-head">
            <span className="cn-numeric">
              {fmtHm(hovered.seg.startMs)} – {fmtHm(hovered.seg.endMs)}
            </span>
            <span>·</span>
            <span>{durLabel(hovered.seg.startMs, hovered.seg.endMs, isZh)}</span>
            {hovered.seg.frameCount > 0 && (
              <>
                <span>·</span>
                <span className="cn-numeric">{framesLabel(hovered.seg.frameCount, isZh)}</span>
              </>
            )}
          </div>
          <div className="st-dy-strip__tip-title st-sensitive">{hoveredInfo.title}</div>
          {hoveredInfo.shares.length > 0 && (
            <div className="st-dy-strip__tip-apps st-sensitive">
              {hoveredInfo.shares
                .slice(0, 3)
                .map((s) => `${s.displayName} ${s.pct}%`)
                .join(' · ')}
            </div>
          )}
        </div>
      )}
    </div>
  );
});
