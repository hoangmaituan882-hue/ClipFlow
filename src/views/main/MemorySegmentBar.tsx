// 顶部 macOS Storage 风格分段内存条与图例（克制冷静，仅展示 >= 1 MB 的活跃分段）

import { useMemo } from 'react';

import type { MemoryModuleId, ModuleMemoryBreakdown } from '@/lib/types';

const ONE_MB = 1024 * 1024;

const BAR_PALETTE = [
  'var(--cn-blue, var(--cn-accent))',
  'var(--cn-purple)',
  'var(--cn-orange)',
  'var(--cn-green)',
  'var(--cn-teal)',
] as const;

const NEUTRAL_BAR_COLOR = 'var(--cn-fill-secondary)';

/** 苹果式冷静内存格式：null → —，< 1 MB → < 1 MB，1–99.9 MB → 1 位小数，≥ 100 MB → 整数。 */
export function formatCalmMemory(bytes: number | null | undefined, unknown = '—'): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return unknown;
  if (bytes < ONE_MB) return '< 1 MB';
  const mb = bytes / ONE_MB;
  if (mb >= 99.95) return `${Math.round(mb)} MB`;
  return `${mb.toFixed(1)} MB`;
}

interface BarSegment {
  key: string;
  moduleId: MemoryModuleId | null;
  label: string;
  bytes: number;
  color: string;
}

export interface MemorySegmentBarProps {
  modules: ModuleMemoryBreakdown[];
  totalBytes: number | null;
  hoveredModuleId: MemoryModuleId | null;
  onHoverModule: (id: MemoryModuleId | null) => void;
  onSelectModule?: (id: MemoryModuleId) => void;
  moduleName: (id: MemoryModuleId) => string;
  otherLabel: string;
}

export function MemorySegmentBar({
  modules,
  totalBytes,
  hoveredModuleId,
  onHoverModule,
  onSelectModule,
  moduleName,
  otherLabel,
}: MemorySegmentBarProps) {
  const { segments, denom } = useMemo(() => {
    const activeNonCore = modules
      .filter((m) => m.id !== 'core' && (m.memoryBytes ?? 0) >= ONE_MB)
      .sort((a, b) => (b.memoryBytes ?? 0) - (a.memoryBytes ?? 0));

    const coreMod = modules.find((m) => m.id === 'core');
    const coreBytes = coreMod?.memoryBytes ?? 0;

    const list: BarSegment[] = [];
    const top = activeNonCore.slice(0, BAR_PALETTE.length);
    for (let i = 0; i < top.length; i++) {
      const m = top[i];
      const color = BAR_PALETTE[i];
      if (!m || !color) continue;
      list.push({
        key: m.id,
        moduleId: m.id,
        label: moduleName(m.id),
        bytes: m.memoryBytes ?? 0,
        color,
      });
    }

    const overflowBytes = activeNonCore
      .slice(BAR_PALETTE.length)
      .reduce((acc, m) => acc + (m.memoryBytes ?? 0), 0);

    if (coreBytes >= ONE_MB) {
      list.push({
        key: 'core',
        moduleId: 'core',
        label: moduleName('core'),
        bytes: coreBytes,
        color: NEUTRAL_BAR_COLOR,
      });
    }

    if (overflowBytes >= ONE_MB) {
      list.push({
        key: 'other',
        moduleId: null,
        label: otherLabel,
        bytes: overflowBytes,
        color: NEUTRAL_BAR_COLOR,
      });
    }

    const sum = list.reduce((acc, s) => acc + s.bytes, 0);
    const total = Math.max(totalBytes ?? 0, sum, 1);
    return { segments: list, denom: total };
  }, [modules, totalBytes, moduleName, otherLabel]);

  const hoveredInBar =
    hoveredModuleId !== null && segments.some((s) => s.moduleId === hoveredModuleId);

  return (
    <div className="mem-bar-wrap">
      <div
        className="mem-bar"
        role={segments.length > 0 ? 'img' : undefined}
        aria-label={
          segments.length > 0
            ? segments.map((s) => `${s.label} ${formatCalmMemory(s.bytes)}`).join(', ')
            : undefined
        }
      >
        {segments.map((seg) => {
          const pct = (seg.bytes / denom) * 100;
          const dimmed = hoveredInBar && seg.moduleId !== hoveredModuleId;
          const highlighted = hoveredInBar && seg.moduleId === hoveredModuleId;
          const tip = `${seg.label} · ${formatCalmMemory(seg.bytes)}`;
          if (seg.moduleId === null) {
            return (
              <div
                key={seg.key}
                className="mem-bar__seg is-other"
                style={{ width: `${pct}%`, background: seg.color }}
                data-dim={dimmed || undefined}
                data-tip={tip}
                data-tip-side="top"
                onMouseEnter={() => onHoverModule(null)}
                onMouseLeave={() => onHoverModule(null)}
              />
            );
          }
          const modId = seg.moduleId;
          return (
            <button
              key={seg.key}
              type="button"
              className="mem-bar__seg"
              style={{ width: `${pct}%`, background: seg.color }}
              data-dim={dimmed || undefined}
              data-active={highlighted || undefined}
              data-tip={tip}
              data-tip-side="top"
              aria-label={tip}
              onMouseEnter={() => onHoverModule(modId)}
              onMouseLeave={() => onHoverModule(null)}
              onFocus={() => onHoverModule(modId)}
              onBlur={() => onHoverModule(null)}
              onClick={() => {
                if (onSelectModule) onSelectModule(modId);
              }}
            />
          );
        })}
      </div>

      {segments.length > 0 && (
        <div className="mem-legend">
          {segments.map((seg) => {
            const dimmed = hoveredInBar && seg.moduleId !== hoveredModuleId;
            return (
              <span
                key={seg.key}
                className="mem-legend__item"
                data-dim={dimmed || undefined}
                onMouseEnter={() => onHoverModule(seg.moduleId)}
                onMouseLeave={() => onHoverModule(null)}
              >
                <span className="mem-legend__swatch" style={{ background: seg.color }} aria-hidden />
                <span className="mem-legend__name">{seg.label}</span>
                <span className="mem-legend__val cn-numeric">{formatCalmMemory(seg.bytes)}</span>
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}
