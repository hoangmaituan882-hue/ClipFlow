// 鼠标物理手腕距离 + 标尺 DPI 滑块（参考图 2 右卡）、
// 按压节奏 Tap/Hold CSS 轻量点阵直方图（390 节点压缩至 30 节点，13 倍降负，参考图 4 右卡）、
// 以及 18 周长期积累热力日历矩阵。全部组件 React.memo 隔离重绘。

import { CalendarDays, Gauge, Mouse, Trophy } from 'lucide-react';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { InputReport } from '@/lib/types';
import { ZhHeading } from '@/lib/typography';

import { DigitPopNumber } from './DigitPopNumber';
import { SlidingTabs } from './SlidingTabs';
import { SoftSwapText } from './SoftSwapText';
import {
  calcDeltaPercent,
  formatCompactCount,
  formatWristDistance,
  heatLevel,
} from './tklLayout';

// ───────────────────────── 1. 鼠标物理手腕里程 + 标尺 DPI 滑块（图 2 右卡） ─────────────────────────

interface MouseDistanceCardProps {
  report: InputReport;
  mouseDpi: number;
  onCommitDpi: (dpi: number) => void;
}

type MouseChartMode = 'distance' | 'clicks';

const DPI_MIN = 400;
const DPI_MAX = 3200;
const DPI_PRESETS = [400, 800, 1600, 3200];

export const MouseDistanceCard = memo(function MouseDistanceCard({
  report,
  mouseDpi,
  onCommitDpi,
}: MouseDistanceCardProps) {
  const { t } = useTranslation();
  const [liveDpi, setLiveDpi] = useState(mouseDpi);
  const [mode, setMode] = useState<MouseChartMode>('distance');
  const [barTip, setBarTip] = useState<{
    show: boolean;
    idx: number;
    x: number;
    snap: boolean;
  }>({ show: false, idx: 0, x: 0, snap: true });
  const chartRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setLiveDpi(mouseDpi);
  }, [mouseDpi]);

  const scaleFactor = report.mouseDpi / Math.max(200, liveDpi);
  const liveMeters = report.totalMouseMeters * scaleFactor;
  const prevMeters = report.prevMouseMeters * scaleFactor;
  const dist = formatWristDistance(liveMeters);
  const totalClicks =
    report.totalLeftClicks + report.totalRightClicks + report.totalMiddleClicks;
  const deltaPct = calcDeltaPercent(liveMeters, prevMeters);

  const bars = useMemo(() => {
    const src = report.timeline.map((b) => ({
      id: b.id,
      label: b.label,
      meters: b.mouseMeters * scaleFactor,
      clicks: b.clicks,
    }));
    if (report.range === 'day' && src.length === 24) {
      const grouped: { id: string; label: string; meters: number; clicks: number }[] = [];
      for (let i = 0; i < 24; i += 2) {
        const a = src[i];
        const b = src[i + 1];
        if (!a || !b) continue;
        grouped.push({
          id: a.id,
          label: `${String(i).padStart(2, '0')}:00–${String(i + 2).padStart(2, '0')}:00`,
          meters: a.meters + b.meters,
          clicks: a.clicks + b.clicks,
        });
      }
      return grouped;
    }
    return src.slice(-14);
  }, [report.timeline, report.range, scaleFactor]);

  const metricOf = (b: { meters: number; clicks: number }) =>
    mode === 'distance' ? b.meters : b.clicks;

  const maxBar = useMemo(
    () =>
      Math.max(
        mode === 'distance' ? 0.01 : 1,
        ...bars.map((b) => (mode === 'distance' ? b.meters : b.clicks)),
      ),
    [bars, mode],
  );
  const nonZeroBars = bars.filter((b) => metricOf(b) > 0);
  const avgBar =
    nonZeroBars.length > 0
      ? nonZeroBars.reduce((s, b) => s + metricOf(b), 0) / nonZeroBars.length
      : 0;
  const peakIdx = useMemo(() => {
    let best = -1;
    let bestVal = 0;
    bars.forEach((b, i) => {
      const v = mode === 'distance' ? b.meters : b.clicks;
      if (v > bestVal) {
        bestVal = v;
        best = i;
      }
    });
    return best;
  }, [bars, mode]);

  const avgLinePct = maxBar > 0 ? Math.min(92, Math.max(8, (avgBar / maxBar) * 100)) : 0;
  const sliderPct = Math.min(
    100,
    Math.max(
      0,
      ((Math.min(DPI_MAX, Math.max(DPI_MIN, liveDpi)) - DPI_MIN) / (DPI_MAX - DPI_MIN)) * 100,
    ),
  );

  const metaphor = useMemo(() => {
    if (liveMeters >= 50) {
      return t('inputStats.metaphorPool', { count: Number((liveMeters / 25).toFixed(1)) });
    }
    if (liveMeters >= 1) {
      return t('inputStats.metaphorDesk', { count: Math.round(liveMeters / 0.3) });
    }
    return t('inputStats.metaphorReady');
  }, [liveMeters, t]);

  const handleBarHover = (idx: number, e: React.MouseEvent<HTMLDivElement>) => {
    const wrap = chartRef.current?.getBoundingClientRect();
    const col = e.currentTarget.getBoundingClientRect();
    if (!wrap) return;
    const rawX = col.left - wrap.left + col.width / 2;
    const clampedX = Math.max(76, Math.min(rawX, wrap.width - 76));
    setBarTip((prev) => ({
      show: true,
      idx,
      x: clampedX,
      snap: !prev.show,
    }));
  };

  const hoveredBar = bars[barTip.idx];
  const avgLabel =
    mode === 'distance'
      ? `${formatWristDistance(avgBar).value}${formatWristDistance(avgBar).unit}`
      : `${Math.round(avgBar).toLocaleString()}`;

  return (
    <section
      className="is-card is-mouse-card is-stagger-card"
      style={{ '--is-card-i': 5 } as React.CSSProperties}
    >
      <header className="is-card__head is-card__head--between">
        <div className="is-card__head-left">
          <span className="is-card__icon" aria-hidden="true">
            <Mouse size={15} strokeWidth={1.7} />
          </span>
          <div className="is-card__titles">
            <ZhHeading as="h2" className="is-card__title">{t('inputStats.mouseTitle')}</ZhHeading>
            <p className="is-card__sub">{metaphor}</p>
          </div>
        </div>

        <div className="is-mode-pills">
          <button
            type="button"
            className="is-mode-pill"
            data-active={mode === 'distance'}
            onClick={() => setMode('distance')}
          >
            {t('inputStats.modeDistance')}
          </button>
          <button
            type="button"
            className="is-mode-pill"
            data-active={mode === 'clicks'}
            onClick={() => setMode('clicks')}
          >
            {t('inputStats.modeClicks')}
          </button>
        </div>
      </header>

      <div className="is-hero-row">
        <div className="is-hero-value cn-numeric">
          {mode === 'distance' ? (
            <>
              <DigitPopNumber value={dist.value} />
              <span className="is-hero-unit">{dist.unit}</span>
            </>
          ) : (
            <>
              <DigitPopNumber value={totalClicks.toLocaleString()} />
              <span className="is-hero-unit">{t('inputStats.clicksUnit')}</span>
            </>
          )}
        </div>
        <div className="is-hero-meta">
          {mode === 'distance' && deltaPct !== null ? (
            <span className="is-delta" data-neg={deltaPct < 0}>
              {deltaPct >= 0 ? `+${deltaPct}%` : `${deltaPct}%`}
            </span>
          ) : (
            <span className="is-delta is-delta--muted">
              {mode === 'distance' ? t('inputStats.wristDistance') : t('inputStats.totalClicksLabel')}
            </span>
          )}
          <span className="is-hero-compare cn-numeric">
            <SoftSwapText value={t('inputStats.avgPerBucket', { val: avgLabel })} />
          </span>
        </div>
      </div>

      <div
        ref={chartRef}
        className="is-mouse-chart"
        onMouseLeave={() => setBarTip((prev) => ({ ...prev, show: false }))}
      >
        <div
          className="is-float-tip is-float-tip--bar"
          data-show={barTip.show && !!hoveredBar}
          data-snap={barTip.snap}
          style={{ '--tip-x': `${barTip.x}px`, '--tip-y': '0px' } as React.CSSProperties}
          aria-hidden={!barTip.show}
        >
          {hoveredBar && (
            <>
              <span className="is-float-tip__label cn-numeric">{hoveredBar.label}</span>
              <strong className="cn-numeric">
                {mode === 'distance'
                  ? `${formatWristDistance(hoveredBar.meters).value} ${formatWristDistance(hoveredBar.meters).unit}`
                  : `${hoveredBar.clicks.toLocaleString()} ${t('inputStats.clicksUnit')}`}
              </strong>
            </>
          )}
        </div>

        {avgBar > 0 && (
          <div
            className="is-mouse-chart__avg"
            style={{ bottom: `${avgLinePct}%` }}
            aria-hidden="true"
          />
        )}
        <div className="is-mouse-chart__bars">
          {bars.map((b, idx) => {
            const val = metricOf(b);
            const hPct = val <= 0 ? 10 : Math.max(14, Math.round((val / maxBar) * 100));
            const isPeak = idx === peakIdx && val > 0;
            const isLastActive = !isPeak && idx === bars.length - 1 && val > 0;
            const isHovered = barTip.show && barTip.idx === idx;
            return (
              <div
                key={b.id}
                className="is-mouse-bar-col"
                onMouseEnter={(e) => handleBarHover(idx, e)}
              >
                <div
                  className="is-mouse-bar"
                  data-peak={isPeak}
                  data-accent={isLastActive}
                  data-hovered={isHovered}
                  data-empty={val <= 0}
                  style={{ height: `${hPct}%` }}
                />
              </div>
            );
          })}
        </div>
      </div>

      <div className="is-click-strip cn-numeric">
        <div className="is-click-stat">
          <span>{t('inputStats.leftClick')}</span>
          <strong>{formatCompactCount(report.totalLeftClicks)}</strong>
        </div>
        <div className="is-click-stat">
          <span>{t('inputStats.rightClick')}</span>
          <strong>{formatCompactCount(report.totalRightClicks)}</strong>
        </div>
        <div className="is-click-stat">
          <span>{t('inputStats.middleClick')}</span>
          <strong>{formatCompactCount(report.totalMiddleClicks)}</strong>
        </div>
        <div className="is-click-stat">
          <span>{t('inputStats.scrollTicks')}</span>
          <strong>{formatCompactCount(report.totalScrollTicks)}</strong>
        </div>
      </div>

      <div className="is-ruler-box">
        <div className="is-ruler-box__head">
          <span className="is-ruler-box__label">{t('inputStats.dpiCalibration')}</span>
          <span className="is-ruler-box__val cn-numeric">{`${liveDpi}\u00A0DPI`}</span>
        </div>
        <div className="is-ruler-slider">
          <div className="is-ruler-slider__track">
            <div className="is-ruler-slider__fill" style={{ width: `${sliderPct}%` }} />
          </div>
          <input
            type="range"
            min={DPI_MIN}
            max={DPI_MAX}
            step={100}
            value={Math.min(DPI_MAX, Math.max(DPI_MIN, liveDpi))}
            aria-label={t('inputStats.dpiCalibration')}
            onChange={(e) => setLiveDpi(Number(e.target.value))}
            onPointerUp={() => onCommitDpi(liveDpi)}
            onKeyUp={() => onCommitDpi(liveDpi)}
          />
        </div>
        <div className="is-ruler-ticks" aria-hidden="true">
          {Array.from({ length: 29 }, (_, idx) => (
            <span key={idx} className="is-ruler-tick" data-major={idx % 4 === 0} />
          ))}
        </div>
        <div className="is-ruler-ends cn-numeric">
          {DPI_PRESETS.map((v) => (
            <button
              key={v}
              type="button"
              className="is-ruler-preset"
              data-active={liveDpi === v}
              onClick={() => {
                setLiveDpi(v);
                onCommitDpi(v);
              }}
            >
              {v}
            </button>
          ))}
        </div>
      </div>
    </section>
  );
});

// ───────────────────────── 2. 按压节奏 Tap / Hold 轻量 CSS 点阵直方图（图 4 右卡） ─────────────────────────

type DwellThreshold = '160' | '220';
const DOT_PITCH_PX = 6;
const MAX_DOT_ROWS = 13;

export const PressTimingCard = memo(function PressTimingCard({ report }: { report: InputReport }) {
  const { t } = useTranslation();
  const [thresholdKey, setThresholdKey] = useState<DwellThreshold>('220');
  const [hoveredBucket, setHoveredBucket] = useState<number | null>(null);

  const thresholdMs = Number(thresholdKey);

  const { tapCount, total } = useMemo(() => {
    let tap = 0;
    let hold = 0;
    for (const b of report.dwellBuckets) {
      if (b.bucketMs < thresholdMs) tap += b.count;
      else hold += b.count;
    }
    return { tapCount: tap, total: tap + hold };
  }, [report.dwellBuckets, thresholdMs]);

  const tapPct = total > 0 ? Math.round((tapCount / total) * 100) : 0;
  const holdPct = total > 0 ? 100 - tapPct : 0;

  const maxBucket = useMemo(
    () => Math.max(1, ...report.dwellBuckets.map((b) => b.count)),
    [report.dwellBuckets],
  );

  const hoveredEntry =
    hoveredBucket !== null
      ? report.dwellBuckets.find((b) => b.bucketMs === hoveredBucket) ?? null
      : null;

  const markerMs = hoveredEntry ? hoveredEntry.bucketMs + 10 : report.medianDwellMs || thresholdMs;
  const markerPct = Math.min(90, Math.max(10, (markerMs / 600) * 100));
  const pillText = hoveredEntry
    ? `${hoveredEntry.bucketMs}–${hoveredEntry.bucketMs + 20} ms · ${hoveredEntry.count.toLocaleString()}`
    : `∷ ${report.medianDwellMs} ms`;

  return (
    <section
      className="is-card is-dwell-card is-stagger-card"
      style={{ '--is-card-i': 6 } as React.CSSProperties}
    >
      <header className="is-card__head">
        <span className="is-card__icon" aria-hidden="true">
          <Gauge size={15} strokeWidth={1.7} />
        </span>
        <div className="is-card__titles">
          <ZhHeading as="h2" className="is-card__title">{t('inputStats.cadenceTitle')}</ZhHeading>
          <p className="is-card__sub">{t('inputStats.cadenceSub')}</p>
        </div>
      </header>

      <div className="is-dwell-pills cn-numeric">
        <span className="is-dwell-pill is-dwell-pill--tap">
          <i />
          {t('inputStats.tapLabel')} <SoftSwapText value={`${tapPct}%`} />
        </span>
        <span className="is-dwell-pill is-dwell-pill--hold">
          <i />
          {t('inputStats.holdLabel')} <SoftSwapText value={`${holdPct}%`} />
        </span>
      </div>

      {/* 仅 30 个列节点 + CSS radial-gradient 点阵（较 390 个 span 降低 13 倍 DOM 负担，且高度/色彩过渡完全可回退） */}
      <div className="is-dot-hist" onMouseLeave={() => setHoveredBucket(null)}>
        {total > 0 && (
          <div className="is-dot-hist__median" style={{ left: `${markerPct}%` }}>
            <span className="is-dot-hist__pill cn-numeric">
              <SoftSwapText value={pillText} />
            </span>
            <span className="is-dot-hist__line" />
          </div>
        )}

        <div
          className="is-dot-hist__cols"
          style={{ height: `${MAX_DOT_ROWS * DOT_PITCH_PX}px` }}
          aria-label={t('inputStats.cadenceTitle')}
        >
          {report.dwellBuckets.map((b) => {
            const dots =
              b.count <= 0 ? 0 : Math.max(1, Math.round((b.count / maxBucket) * MAX_DOT_ROWS));
            const isTap = b.bucketMs < thresholdMs;
            const isHovered = hoveredBucket === b.bucketMs;
            return (
              <div
                key={b.bucketMs}
                className="is-dot-col"
                data-hovered={isHovered}
                data-dim={hoveredBucket !== null && !isHovered}
                onMouseEnter={() => setHoveredBucket(b.bucketMs)}
              >
                <span
                  className="is-dot-stack"
                  data-tap={isTap}
                  style={{ height: `${dots * DOT_PITCH_PX}px` }}
                />
              </div>
            );
          })}
        </div>

        <div className="is-dot-hist__axis cn-numeric">
          <span>0</span>
          <span>200</span>
          <span>400</span>
          <span>600 ms</span>
        </div>
      </div>

      <div className="is-dwell-footer-row">
        <div className="is-dwell-footer-copy">
          <span className="is-dwell-footer-copy__title">{t('inputStats.tapThresholdTitle')}</span>
          <span className="is-dwell-footer-copy__sub cn-numeric">
            {total > 0
              ? t('inputStats.cadenceFoot', {
                  samples: total.toLocaleString(),
                  median: report.medianDwellMs,
                })
              : t('inputStats.cadenceEmpty')}
          </span>
        </div>
        <SlidingTabs<DwellThreshold>
          size="sm"
          value={thresholdKey}
          onChange={setThresholdKey}
          ariaLabel={t('inputStats.tapThresholdTitle')}
          options={[
            { id: '160', label: '160ms' },
            { id: '220', label: '220ms' },
          ]}
        />
      </div>
    </section>
  );
});

// ───────────────────────── 3. 长期积累与 18 周热力日历矩阵 ─────────────────────────

interface LongTermCalendarCardProps {
  report: InputReport;
  activeDay: string;
  onJumpToDay: (day: string) => void;
}

export const LongTermCalendarCard = memo(function LongTermCalendarCard({
  report,
  activeDay,
  onJumpToDay,
}: LongTermCalendarCardProps) {
  const { t } = useTranslation();
  const [hoveredCell, setHoveredCell] = useState<{
    day: string;
    keystrokes: number;
    mouseMeters: number;
  } | null>(null);

  const weeks = useMemo(() => {
    const cells = report.calendarDays;
    const firstCell = cells[0];
    if (!firstCell) return [];
    const cols: (typeof cells[number] | null)[][] = [];
    const firstDate = new Date(`${firstCell.day}T00:00:00`);
    const leadEmpty = (firstDate.getDay() + 6) % 7;
    let cur: (typeof cells[number] | null)[] = Array(leadEmpty).fill(null);
    for (const c of cells) {
      cur.push(c);
      if (cur.length === 7) {
        cols.push(cur);
        cur = [];
      }
    }
    if (cur.length > 0) {
      while (cur.length < 7) cur.push(null);
      cols.push(cur);
    }
    return cols;
  }, [report.calendarDays]);

  const maxDayKeys = useMemo(
    () => Math.max(1, ...report.calendarDays.map((c) => c.keystrokes)),
    [report.calendarDays],
  );
  const allTimeDist = formatWristDistance(report.allTimeMouseMeters);

  return (
    <section
      className="is-card is-calendar-card is-stagger-card"
      style={{ '--is-card-i': 7 } as React.CSSProperties}
    >
      <header className="is-card__head is-card__head--between">
        <div className="is-card__head-left">
          <span className="is-card__icon" aria-hidden="true">
            <CalendarDays size={15} strokeWidth={1.7} />
          </span>
          <div className="is-card__titles">
            <ZhHeading as="h2" className="is-card__title">{t('inputStats.archiveTitle')}</ZhHeading>
            <p className="is-card__sub cn-numeric">
              <SoftSwapText
                value={
                  hoveredCell
                    ? `${hoveredCell.day} · ${hoveredCell.keystrokes.toLocaleString()}\u00A0${t('inputStats.unitKeysShort')} · ${formatWristDistance(hoveredCell.mouseMeters).value}\u00A0${formatWristDistance(hoveredCell.mouseMeters).unit}`
                    : t('inputStats.archiveSub')
                }
              />
            </p>
          </div>
        </div>

        <div className="is-archive-stats cn-numeric">
          <div className="is-archive-stat">
            <span>{t('inputStats.allTimeKeys')}</span>
            <strong>{report.allTimeKeystrokes.toLocaleString()}</strong>
          </div>
          <div className="is-archive-stat">
            <span>{t('inputStats.allTimeMouse')}</span>
            <strong>
              {allTimeDist.value} {allTimeDist.unit}
            </strong>
          </div>
          {report.bestDay && (
            <button
              type="button"
              className="is-archive-best"
              onClick={() => onJumpToDay(report.bestDay![0])}
              title={t('inputStats.jumpBestDay')}
            >
              <Trophy size={12} strokeWidth={1.9} />
              <span>
                {report.bestDay[0].slice(5)} · {formatCompactCount(report.bestDay[1])}
              </span>
            </button>
          )}
        </div>
      </header>

      <div className="is-cal-grid-wrap" onMouseLeave={() => setHoveredCell(null)}>
        <div className="is-cal-weekdays">
          <span>M</span>
          <span>W</span>
          <span>F</span>
          <span>S</span>
        </div>
        <div className="is-cal-grid" role="grid" aria-label={t('inputStats.archiveTitle')}>
          {weeks.map((col, ci) => (
            <div key={ci} className="is-cal-col">
              {col.map((cell, ri) => {
                if (!cell) {
                  return <span key={`e-${ci}-${ri}`} className="is-cal-cell is-cal-cell--pad" />;
                }
                const lv = heatLevel(cell.keystrokes, maxDayKeys, 'log');
                const isSelected = cell.day === activeDay;
                return (
                  <button
                    key={cell.day}
                    type="button"
                    className="is-cal-cell"
                    data-heat={lv}
                    data-active={isSelected}
                    onMouseEnter={() => setHoveredCell(cell)}
                    onClick={() => onJumpToDay(cell.day)}
                    aria-label={`${cell.day}: ${cell.keystrokes}`}
                  />
                );
              })}
            </div>
          ))}
        </div>
      </div>

      <div className="is-cal-legend">
        <span>{t('inputStats.fewer')}</span>
        <span className="is-legend-swatches" aria-hidden="true">
          {[0, 1, 2, 3, 4].map((lv) => (
            <i key={lv} className="is-legend-swatch" data-heat={lv} />
          ))}
        </span>
        <span>{t('inputStats.more')}</span>
      </div>
    </section>
  );
});
