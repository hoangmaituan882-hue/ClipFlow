// 灵动岛展开态轻量统计面板（年度进度 / 今日输入，按需懒加载）。

import './styles/panel-secondary.css';

import { motion } from 'framer-motion';
import { Keyboard } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { InputReport, InputStatsTick } from '@/lib/types';

import { heatColor, hourlyBars, type YearProgress } from './islandData';

/* ───────────────────────── 年度进度 ───────────────────────── */

export function YearPanel({ now, yp, lang }: { now: number; yp: YearProgress; lang: string }) {
  const { t } = useTranslation();
  const [showLeft, setShowLeft] = useState(false);
  const [hoverDay, setHoverDay] = useState<number | null>(null);
  const cell = 5.2;
  const step = 6.5;
  const jan1 = new Date(yp.year, 0, 1);
  const offset = (jan1.getDay() + 6) % 7; // 周一为第一行
  const todayIdx = yp.dayOfYear - 1;
  const monthFmt = new Intl.DateTimeFormat(lang, { month: lang.startsWith('en') ? 'short' : 'narrow' });
  const curMonth = new Date(now).getMonth();
  const months = Array.from({ length: 12 }, (_, m) => {
    const idx = Math.round((new Date(yp.year, m, 1).getTime() - jan1.getTime()) / 86_400_000);
    return { m, col: Math.floor((idx + offset) / 7), label: monthFmt.format(new Date(yp.year, m, 1)).toUpperCase() };
  });
  const cols = Math.ceil((yp.totalDays + offset) / 7);
  const rects = useMemo(() => {
    const out: { x: number; y: number; fill: string; today: boolean; dayIdx: number }[] = [];
    for (let i = 0; i < yp.totalDays; i += 1) {
      const pos = i + offset;
      out.push({
        x: Math.floor(pos / 7) * step,
        y: (pos % 7) * step,
        fill: i < todayIdx ? heatColor(i, yp.totalDays) : i === todayIdx ? '#fff' : 'rgba(255,255,255,0.1)',
        today: i === todayIdx,
        dayIdx: i,
      });
    }
    return out;
  }, [offset, todayIdx, yp.totalDays]);
  const w = cols * step;
  const shownDate =
    hoverDay !== null ? new Date(yp.year, 0, hoverDay + 1).getTime() : now;
  const dateLabel = new Intl.DateTimeFormat(lang, { month: 'short', day: 'numeric' }).format(shownDate);
  const daysLeft = Math.max(0, yp.totalDays - yp.dayOfYear);
  return (
    <div className="isl-year" onMouseLeave={() => setHoverDay(null)}>
      <div className="isl-year__stage">
        <div className="isl-year__months">
          {months.map((mo) => (
            <span key={mo.m} className={mo.m === curMonth ? 'is-current' : ''} style={{ left: `${(mo.col / cols) * 100}%` }}>
              {mo.label}
            </span>
          ))}
        </div>
        <svg className="isl-year__svg" viewBox={`0 0 ${w} ${7 * step}`} preserveAspectRatio="xMidYMid meet" aria-hidden="true">
          {rects.map((r) => (
            <rect
              key={r.dayIdx}
              x={r.x}
              y={r.y}
              width={cell}
              height={cell}
              rx="1.4"
              fill={r.fill}
              className={r.today ? 'isl-year__today' : undefined}
              onMouseEnter={() => setHoverDay(r.dayIdx)}
            />
          ))}
        </svg>
        <div className="isl-year__foot">
          <span className="isl-year__yr cn-numeric">
            {yp.year}
            <em>
              W{yp.isoWeek} · {t('island.dayOfYear', { day: hoverDay !== null ? hoverDay + 1 : yp.dayOfYear })}
            </em>
          </span>
          <button
            type="button"
            className="isl-year__pct"
            title={t('island.yearFlipHint')}
            onClick={(e) => {
              e.stopPropagation();
              setShowLeft((v) => !v);
            }}
          >
            <em>
              <b>+</b> {dateLabel}
            </em>
            <strong className="cn-numeric">
              {showLeft ? t('island.daysLeft', { count: daysLeft }) : `${yp.pct.toFixed(1)}%`}
            </strong>
          </button>
        </div>
      </div>
    </div>
  );
}

/* ───────────────────────── 今日输入 ───────────────────────── */

function formatActive(secs: number): string {
  const m = Math.round(secs / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function InputPanel({ tick, report, now }: { tick: InputStatsTick | null; report: InputReport | null; now: number }) {
  const { t } = useTranslation();
  const bars = useMemo(() => hourlyBars(report?.timeline ?? []), [report]);
  const curHour = new Date(now).getHours();
  if (tick && !tick.enabled) {
    return (
      <div className="isl-input is-empty">
        <Keyboard size={22} strokeWidth={1.8} />
        <span>{t('island.inputOff')}</span>
      </div>
    );
  }
  const keys = tick?.todayKeystrokes ?? report?.totalKeystrokes ?? 0;
  const meters = tick?.todayMouseMeters ?? report?.totalMouseMeters ?? 0;
  const dist = meters >= 1000 ? `${(meters / 1000).toFixed(2)} km` : `${Math.round(meters)} m`;
  return (
    <div className="isl-input">
      <div className="isl-input__head">
        <span>
          <strong className="cn-numeric">{keys.toLocaleString()}</strong>
          <em>{t('island.keys')}</em>
        </span>
        <span className="is-right">
          <strong className="cn-numeric">{dist}</strong>
          <em>{t('island.mouse')}</em>
        </span>
      </div>
      <div className="isl-input__bars">
        {bars.map((b) => {
          const future = b.hour > curHour;
          const current = b.hour === curHour;
          const pct = future ? 8 : Math.max(12, Math.round(b.ratio * 100));
          return (
            <motion.span
              key={b.hour}
              className={`isl-input__bar${future ? ' is-future' : ''}${current ? ' is-current' : ''}`}
              initial={{ height: '8%' }}
              animate={{ height: `${pct}%` }}
              transition={{ type: 'spring', stiffness: 420, damping: 30, delay: Math.min(b.hour, 23) * 0.012 }}
              style={{ opacity: future ? 1 : 0.42 + b.ratio * 0.58 }}
            />
          );
        })}
      </div>
      <div className="isl-input__foot">
        <span>{report?.peakHour != null ? t('island.peak', { time: `${String(report.peakHour).padStart(2, '0')}:00` }) : t('island.noPeak')}</span>
        <span>{t('island.active', { time: formatActive(report?.totalActiveSecs ?? 0) })}</span>
      </div>
    </div>
  );
}
