// 24 小时径向点阵节律时钟 + 键位分类拆解 + 本周每日目标进度条（精准复刻参考图 1 左卡）。
// 性能与可回退动效优化：
// - 静态点云按 24 个小时扇区 `<g>` 预计算并 useMemo 缓存，悬停仅在 24 个 `<g>` 上切换 GPU opacity 过渡（零 SVG r 重排、零 432 节点重渲染）；
// - 所有交互过渡均基于纯 CSS transition，悬停移入/移出随时打断并平滑原路回退。

import { Clock, Minus, Plus } from 'lucide-react';
import { memo, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { InputReport } from '@/lib/types';
import { ZhHeading } from '@/lib/typography';

import { DigitPopNumber } from './DigitPopNumber';
import { SoftSwapText } from './SoftSwapText';
import {
  calcDeltaPercent,
  formatActiveDuration,
  formatCompactCount,
  keyCategoryOf,
} from './tklLayout';

interface RadialClock24hProps {
  report: InputReport;
  dailyKeyGoal: number;
  isViewingToday: boolean;
  onStepGoal: (delta: number) => void;
  onSelectHour?: (hour: number) => void;
  onJumpToDay?: (day: string) => void;
}

const WEEKDAY_LABELS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
const RAYS_PER_HOUR = 2; // 48 条射线 × 9 圈，视觉绵密且 DOM 轻量
const TOTAL_RAYS = 24 * RAYS_PER_HOUR;
const RINGS = 9;

export const RadialClock24h = memo(function RadialClock24h({
  report,
  dailyKeyGoal,
  isViewingToday,
  onStepGoal,
  onSelectHour,
  onJumpToDay,
}: RadialClock24hProps) {
  const { t } = useTranslation();
  const [hoveredHour, setHoveredHour] = useState<number | null>(null);
  const [hoveredGoalIdx, setHoveredGoalIdx] = useState<number | null>(null);

  const nowHour = isViewingToday ? new Date().getHours() : -1;

  // 按 24 小时分组预计算点云几何，悬停时完全复用，不重算任何点坐标
  const sectors = useMemo(() => {
    const hours = report.hourlyClock;
    const maxKeys = Math.max(1, ...hours.map((h) => h.keystrokes));

    return Array.from({ length: 24 }, (_, hour) => {
      const a0 = ((hour / 24) * 360 - 97.5) * (Math.PI / 180);
      const a1 = (((hour + 1) / 24) * 360 - 97.5) * (Math.PI / 180);
      const rIn = 41;
      const rOut = 97;
      const hitPath = `M ${124 + Math.cos(a0) * rIn} ${124 + Math.sin(a0) * rIn} L ${124 + Math.cos(a0) * rOut} ${124 + Math.sin(a0) * rOut} A ${rOut} ${rOut} 0 0 1 ${124 + Math.cos(a1) * rOut} ${124 + Math.sin(a1) * rOut} L ${124 + Math.cos(a1) * rIn} ${124 + Math.sin(a1) * rIn} A ${rIn} ${rIn} 0 0 0 ${124 + Math.cos(a0) * rIn} ${124 + Math.sin(a0) * rIn} Z`;

      const dots: { cx: number; cy: number; r: number; cls: string; baseOpacity: number }[] = [];
      for (let sub = 0; sub < RAYS_PER_HOUR; sub += 1) {
        const rayIdx = hour * RAYS_PER_HOUR + sub;
        const h1 = (hour + 1) % 24;
        const v0 = hours[hour]?.keystrokes ?? 0;
        const v1 = hours[h1]?.keystrokes ?? 0;
        const val = sub === 0 ? v0 : v0 * 0.62 + v1 * 0.38;
        const hasEnergy = v0 > 0 || (sub === 1 && v1 > 0);
        const ratio = hasEnergy ? Math.min(1, val / maxKeys) : 0;
        const litRings = ratio <= 0.01 ? 0 : Math.max(1, Math.round(ratio * RINGS));

        const angleRad = ((rayIdx / TOTAL_RAYS) * 360 - 90) * (Math.PI / 180);
        const cos = Math.cos(angleRad);
        const sin = Math.sin(angleRad);

        for (let rIdx = 0; rIdx < RINGS; rIdx += 1) {
          const radius = 47.5 + rIdx * 5.25;
          const lit = rIdx < litRings;
          const isTip = lit && rIdx >= litRings - 1 && litRings >= 5;
          const isHigh = lit && rIdx >= 3 && !isTip;
          const cls = lit
            ? isTip
              ? 'is-dial-dot is-dial-dot--tip'
              : isHigh
                ? 'is-dial-dot is-dial-dot--mid'
                : 'is-dial-dot is-dial-dot--base'
            : 'is-dial-dot is-dial-dot--off';
          dots.push({
            cx: Number((124 + cos * radius).toFixed(2)),
            cy: Number((124 + sin * radius).toFixed(2)),
            r: lit ? (isTip ? 1.95 : 1.65) : 1.05,
            cls,
            baseOpacity: lit ? 1 : Number((0.88 - rIdx * 0.07).toFixed(2)),
          });
        }
      }

      return { hour, hitPath, dots, hasKeys: (hours[hour]?.keystrokes ?? 0) > 0 };
    });
  }, [report.hourlyClock]);

  const breakdown = useMemo(() => {
    let alpha = 0;
    let control = 0;
    let modifier = 0;
    let navFunc = 0;
    for (const k of report.keys) {
      const cat = keyCategoryOf(k.keyCode);
      if (cat === 'alpha') alpha += k.count;
      else if (cat === 'control') control += k.count;
      else if (cat === 'modifier') modifier += k.count;
      else navFunc += k.count;
    }
    return [
      { id: 'alpha', label: t('inputStats.catAlpha'), value: alpha, accent: true },
      { id: 'control', label: t('inputStats.catControl'), value: control, accent: false },
      { id: 'modifier', label: t('inputStats.catModifier'), value: modifier, accent: false },
      { id: 'nav', label: t('inputStats.catNav'), value: navFunc, accent: false },
    ];
  }, [report.keys, t]);

  const activeDuration = formatActiveDuration(report.totalActiveSecs);
  const deltaPct = calcDeltaPercent(report.totalKeystrokes, report.prevKeystrokes);

  const hoveredCell = hoveredHour !== null ? report.hourlyClock[hoveredHour] : null;
  const centerPrimary = hoveredCell
    ? `${String(hoveredCell.hour).padStart(2, '0')}:00`
    : report.peakHour !== null
      ? `${String(report.peakHour).padStart(2, '0')}:00`
      : '--:--';
  const centerSecondary = hoveredCell
    ? `${hoveredCell.keystrokes.toLocaleString()} ${t('inputStats.unitKeysShort')}`
    : report.peakHour !== null
      ? `${t('inputStats.peakSlot')} · ${formatCompactCount(report.peakHourKeys)}`
      : t('inputStats.waitingInput');

  const hitGoalDays = report.weeklyStack.filter((d) => d.totalKeys >= dailyKeyGoal).length;
  const weeklyTotal = report.weeklyStack.reduce((s, d) => s + d.totalKeys, 0);
  const weeklyTarget = dailyKeyGoal * 7;
  const hoveredGoalCell = hoveredGoalIdx !== null ? report.weeklyStack[hoveredGoalIdx] : null;

  const nowAngleRad = nowHour >= 0 ? (((nowHour + 0.5) / 24) * 360 - 90) * (Math.PI / 180) : 0;

  return (
    <section className="is-card is-clock-card is-stagger-card" style={{ '--is-card-i': 0 } as React.CSSProperties}>
      <header className="is-card__head">
        <span className="is-card__icon" aria-hidden="true">
          <Clock size={15} strokeWidth={1.7} />
        </span>
        <div className="is-card__titles">
          <ZhHeading as="h2" className="is-card__title">{t('inputStats.rhythmTitle')}</ZhHeading>
          <p className="is-card__sub">{t('inputStats.rhythmSub')}</p>
        </div>
      </header>

      <div className="is-hero-row">
        <div className="is-hero-value cn-numeric">
          <DigitPopNumber value={activeDuration.value} />
          <span className="is-hero-unit">{activeDuration.unit}</span>
        </div>
        <div className="is-hero-meta">
          {deltaPct !== null ? (
            <span className="is-delta" data-neg={deltaPct < 0}>
              {deltaPct >= 0 ? `+${deltaPct}%` : `${deltaPct}%`}
            </span>
          ) : (
            <span className="is-delta is-delta--muted">{t('inputStats.activeTime')}</span>
          )}
          <span className="is-hero-compare">
            {report.range === 'day'
              ? t('inputStats.vsYesterday')
              : report.range === 'week'
                ? t('inputStats.vsLastWeek')
                : report.range === 'month'
                  ? t('inputStats.vsLastMonth')
                  : t('inputStats.allTimeSpan')}
          </span>
        </div>
      </div>

      {/* 24 小时径向点阵钟表：24 扇区 GPU 合成态切换，零布局重排 */}
      <div className="is-dial-wrap" onMouseLeave={() => setHoveredHour(null)}>
        <svg
          className="is-dial-svg"
          viewBox="0 0 248 248"
          role="img"
          aria-label={t('inputStats.rhythmTitle')}
        >
          <defs>
            <radialGradient id="is-dial-halo" cx="50%" cy="50%" r="50%">
              <stop offset="52%" stopColor="currentColor" stopOpacity="0.06" />
              <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
            </radialGradient>
          </defs>

          <circle cx="124" cy="124" r="96" fill="url(#is-dial-halo)" className="is-dial-halo" />

          <text x="124" y="15" textAnchor="middle" className="is-dial-label">00</text>
          <text x="234" y="128" textAnchor="middle" className="is-dial-label">06</text>
          <text x="124" y="242" textAnchor="middle" className="is-dial-label">12</text>
          <text x="14" y="128" textAnchor="middle" className="is-dial-label">18</text>

          <line x1="124" y1="21" x2="124" y2="26" className="is-dial-tick" />
          <line x1="222" y1="124" x2="227" y2="124" className="is-dial-tick" />
          <line x1="124" y1="222" x2="124" y2="227" className="is-dial-tick" />
          <line x1="21" y1="124" x2="26" y2="124" className="is-dial-tick" />

          <circle cx="124" cy="124" r="41" className="is-dial-core" />
          <circle cx="124" cy="124" r="37.5" className="is-dial-core-ring" />

          {sectors.map((sec) => {
            const isDim = hoveredHour !== null && hoveredHour !== sec.hour;
            const isActive = hoveredHour === sec.hour;
            return (
              <g
                key={sec.hour}
                className="is-dial-sector"
                data-dim={isDim}
                data-active={isActive}
              >
                {sec.dots.map((d, i) => (
                  <circle
                    key={i}
                    cx={d.cx}
                    cy={d.cy}
                    r={d.r}
                    className={d.cls}
                    opacity={d.baseOpacity}
                  />
                ))}
                <path
                  d={sec.hitPath}
                  className="is-dial-hit"
                  onMouseEnter={() => setHoveredHour(sec.hour)}
                  onClick={() => onSelectHour?.(sec.hour)}
                />
              </g>
            );
          })}

          {nowHour >= 0 && (
            <circle
              cx={124 + Math.cos(nowAngleRad) * 96.5}
              cy={124 + Math.sin(nowAngleRad) * 96.5}
              r="2.4"
              className="is-dial-now"
            />
          )}
        </svg>

        <div className="is-dial-center" aria-live="polite">
          <div className="is-dial-center__main cn-numeric">
            <SoftSwapText value={centerPrimary} />
          </div>
          <div className="is-dial-center__sub cn-numeric">
            <SoftSwapText value={centerSecondary} />
          </div>
          {hoveredCell?.topAppName && (
            <div className="is-dial-center__app">{hoveredCell.topAppName}</div>
          )}
        </div>
      </div>

      <div className="is-breakdown">
        {breakdown.map((item) => (
          <div key={item.id} className="is-breakdown__item">
            <span className="is-breakdown__dot" data-accent={item.accent} />
            <span className="is-breakdown__label">{item.label}</span>
            <span className="is-breakdown__val cn-numeric">{formatCompactCount(item.value)}</span>
          </div>
        ))}
      </div>

      <div className="is-goal-box">
        <div className="is-goal-box__top">
          <div>
            <div className="is-goal-box__title">{t('inputStats.weeklyGoal')}</div>
            <div className="is-goal-box__sub cn-numeric">
              <SoftSwapText
                value={
                  hoveredGoalCell
                    ? `${hoveredGoalCell.day.slice(5)} · ${hoveredGoalCell.totalKeys.toLocaleString()} / ${dailyKeyGoal.toLocaleString()}`
                    : t('inputStats.weeklyGoalMeta', {
                        done: formatCompactCount(weeklyTotal),
                        target: formatCompactCount(weeklyTarget),
                        days: hitGoalDays,
                      })
                }
              />
            </div>
          </div>
          <div className="is-stepper" aria-label={t('inputStats.dailyGoalLabel')}>
            <button
              type="button"
              className="is-stepper__btn"
              onClick={() => onStepGoal(-1000)}
              aria-label={t('inputStats.decreaseGoal')}
            >
              <Minus size={11} strokeWidth={2} />
            </button>
            <span className="is-stepper__val cn-numeric">
              <DigitPopNumber value={formatCompactCount(dailyKeyGoal)} />
            </span>
            <button
              type="button"
              className="is-stepper__btn"
              onClick={() => onStepGoal(1000)}
              aria-label={t('inputStats.increaseGoal')}
            >
              <Plus size={11} strokeWidth={2} />
            </button>
          </div>
        </div>

        <div className="is-goal-bars" onMouseLeave={() => setHoveredGoalIdx(null)}>
          {WEEKDAY_LABELS.map((lbl, idx) => {
            const cell = report.weeklyStack[idx];
            const keys = cell?.totalKeys ?? 0;
            const fillPct = Math.min(100, Math.round((keys / Math.max(1, dailyKeyGoal)) * 100));
            const met = keys >= dailyKeyGoal;
            return (
              <button
                key={idx}
                type="button"
                className="is-goal-bar"
                data-hovered={hoveredGoalIdx === idx}
                onMouseEnter={() => setHoveredGoalIdx(idx)}
                onClick={() => cell && onJumpToDay?.(cell.day)}
              >
                <div className="is-goal-bar__track">
                  <div
                    className="is-goal-bar__fill"
                    data-met={met}
                    style={{ width: `${fillPct}%` }}
                  />
                </div>
                <span className="is-goal-bar__day" data-active={keys > 0}>
                  {lbl}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </section>
  );
});
