// Apple Screen Time 风格「分时分布」双模可视化（支持嵌入活动分期主卡或独立渲染，跟随小时显示范围与状态筛选）。

import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { DayOverview, ScreenStage } from '@/lib/types';

import { formatDuration } from '../format';
import { ScreenTimeSegmented } from '../ScreenTimeSegmented';

type RhythmMode = 'stacked' | 'switches';

export function HourlyRhythmCard({
  data,
  embedded = false,
  startHour = 0,
  endHour = 24,
  stageFilter = null,
}: {
  data: DayOverview;
  embedded?: boolean;
  startHour?: number;
  endHour?: number;
  stageFilter?: Exclude<ScreenStage, 'away'> | null;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const [mode, setMode] = useState<RhythmMode>('stacked');
  const [hoverHour, setHoverHour] = useState<number | null>(null);

  const modeOptions = useMemo<{ value: RhythmMode; label: string }[]>(
    () => [
      { value: 'stacked', label: isZh ? '按状态' : 'By Stage' },
      { value: 'switches', label: isZh ? '按切换' : 'Switches' },
    ],
    [isZh],
  );

  const clampedStart = Math.max(0, Math.min(23, Math.floor(startHour)));
  const clampedEnd = Math.max(clampedStart + 1, Math.min(24, Math.ceil(endHour)));

  const visibleHourly = useMemo(
    () => data.hourly.filter((h) => h.hour >= clampedStart && h.hour < clampedEnd),
    [data.hourly, clampedStart, clampedEnd],
  );

  const { maxActiveMs, avgActiveMs, maxSwitches, totalSwitches } = useMemo(() => {
    let maxA = 1;
    let sumA = 0;
    let activeHours = 0;
    let maxSw = 1;
    let sumSw = 0;
    for (const h of visibleHourly) {
      const a = h.flowMs + h.createMs + h.browseMs + h.distractMs;
      if (a > maxA) maxA = a;
      if (a > 0) {
        sumA += a;
        activeHours += 1;
      }
      if (h.switches > maxSw) maxSw = h.switches;
      sumSw += h.switches;
    }
    return {
      maxActiveMs: Math.max(maxA, 30 * 60_000),
      avgActiveMs: activeHours > 0 ? sumA / activeHours : 0,
      maxSwitches: maxSw,
      totalSwitches: sumSw,
    };
  }, [visibleHourly]);

  const axisHours = useMemo(() => {
    const span = clampedEnd - clampedStart;
    const step = span <= 6 ? 1 : span <= 12 ? 2 : span <= 18 ? 3 : 6;
    const out: number[] = [];
    for (let h = clampedStart; h < clampedEnd; h += step) out.push(h);
    const last = clampedEnd - 1;
    if (out[out.length - 1] !== last && last - (out[out.length - 1] ?? 0) >= Math.max(1, Math.floor(step / 2))) {
      out.push(last);
    }
    return out;
  }, [clampedStart, clampedEnd]);

  const hovered = hoverHour !== null ? visibleHourly.find((h) => h.hour === hoverHour) ?? null : null;
  const avgPct = mode === 'stacked' ? Math.min(96, Math.round((avgActiveMs / maxActiveMs) * 100)) : 0;

  const content = (
    <>
      <div className="st-rhythm-bar">
        {/* 固定高度悬停明细栏 */}
        <div className="st-rhythm-readout cn-numeric">
          {hovered ? (
            <>
              <strong>
                {String(hovered.hour).padStart(2, '0')}:00–{String((hovered.hour + 1) % 24).padStart(2, '0')}:00
              </strong>
              <span style={{ color: 'var(--st-flow)' }}>
                {t('screenTime.stagesShort.flow')} {formatDuration(hovered.flowMs)}
              </span>
              <span style={{ color: 'var(--st-create)' }}>
                {t('screenTime.stagesShort.create')} {formatDuration(hovered.createMs)}
              </span>
              <span style={{ color: 'var(--st-browse)' }}>
                {t('screenTime.stagesShort.browse')} {formatDuration(hovered.browseMs)}
              </span>
              <span style={{ color: 'var(--st-distract)' }}>
                {t('screenTime.stagesShort.distract')} {formatDuration(hovered.distractMs)}
              </span>
              <span style={{ color: 'var(--st-ink-3)' }}>{hovered.switches}×</span>
            </>
          ) : (
            <>
              <span style={{ color: 'var(--st-ink-3)' }}>
                {isZh ? '峰值' : 'Peak'}{' '}
                <strong style={{ color: 'var(--st-ink)' }}>
                  {data.peakHour !== null ? `${String(data.peakHour).padStart(2, '0')}:00` : '—'}
                </strong>
              </span>
              <span style={{ color: 'var(--st-ink-3)' }}>
                {isZh ? '均时' : 'Avg'}{' '}
                <strong style={{ color: 'var(--st-ink)' }}>{formatDuration(avgActiveMs)}</strong>
              </span>
              <span style={{ color: 'var(--st-ink-3)' }}>
                {isZh ? `切换 ${totalSwitches} 次` : `${totalSwitches} switches`}
              </span>
            </>
          )}
        </div>

        <ScreenTimeSegmented options={modeOptions} value={mode} onChange={setMode} />
      </div>

      {/* 柱状图舞台 */}
      <div
        className={`st-rhythm-stage${embedded ? ' is-embedded' : ''}`}
        onMouseLeave={() => setHoverHour(null)}
        role="img"
        aria-label={t('screenTime.overview.hourlyDist')}
      >
        {mode === 'stacked' && avgActiveMs > 0 && (
          <div className="st-rhythm-avg" style={{ bottom: `${avgPct}%` }}>
            <span>{isZh ? '均' : 'avg'}</span>
          </div>
        )}

        <div className="st-rhythm-bars">
          {visibleHourly.map((h) => {
            const totalA = h.flowMs + h.createMs + h.browseMs + h.distractMs;
            const isHover = hoverHour === h.hour;
            if (mode === 'switches') {
              const pct = h.switches > 0 ? Math.max(6, Math.round((h.switches / maxSwitches) * 100)) : 3;
              const high = h.switches >= Math.max(8, maxSwitches * 0.72);
              return (
                <div
                  key={h.hour}
                  className={`st-rhythm-col${isHover ? ' is-hover' : ''}`}
                  onMouseEnter={() => setHoverHour(h.hour)}
                >
                  <div
                    className="st-rhythm-swbar"
                    style={{
                      height: `${pct}%`,
                      background: high ? 'var(--st-distract)' : 'var(--st-accent)',
                      opacity: h.switches > 0 ? (isHover ? 1 : 0.78) : 0.16,
                    }}
                  />
                </div>
              );
            }

            const flowPct = (h.flowMs / maxActiveMs) * 100;
            const createPct = (h.createMs / maxActiveMs) * 100;
            const browsePct = (h.browseMs / maxActiveMs) * 100;
            const distractPct = (h.distractMs / maxActiveMs) * 100;
            const op = (sg: Exclude<ScreenStage, 'away'>) =>
              !stageFilter || stageFilter === sg ? 1 : 0.18;

            return (
              <div
                key={h.hour}
                className={`st-rhythm-col${isHover ? ' is-hover' : ''}`}
                onMouseEnter={() => setHoverHour(h.hour)}
              >
                {totalA === 0 ? (
                  <div className="st-rhythm-empty-tick" />
                ) : (
                  <div className="st-rhythm-stack">
                    {distractPct > 0 && (
                      <span
                        className="st-rhythm-seg"
                        style={{
                          height: `${Math.max(2, distractPct)}%`,
                          background: 'var(--st-distract)',
                          opacity: op('distract'),
                        }}
                      />
                    )}
                    {browsePct > 0 && (
                      <span
                        className="st-rhythm-seg"
                        style={{
                          height: `${Math.max(2, browsePct)}%`,
                          background: 'var(--st-browse)',
                          opacity: op('browse'),
                        }}
                      />
                    )}
                    {createPct > 0 && (
                      <span
                        className="st-rhythm-seg"
                        style={{
                          height: `${Math.max(2, createPct)}%`,
                          background: 'var(--st-create)',
                          opacity: op('create'),
                        }}
                      />
                    )}
                    {flowPct > 0 && (
                      <span
                        className="st-rhythm-seg"
                        style={{
                          height: `${Math.max(2, flowPct)}%`,
                          background: 'var(--st-flow)',
                          opacity: op('flow'),
                        }}
                      />
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      <div className="st-gantt-hours cn-numeric">
        {axisHours.map((h) => (
          <span key={h}>{String(h).padStart(2, '0')}:00</span>
        ))}
      </div>
    </>
  );

  if (embedded) {
    return <div className="st-rhythm-embedded">{content}</div>;
  }

  return (
    <article className="st-card">
      <div className="st-card__head">
        <h3 className="st-card__title">{t('screenTime.overview.hourlyDist')}</h3>
      </div>
      {content}
    </article>
  );
}
