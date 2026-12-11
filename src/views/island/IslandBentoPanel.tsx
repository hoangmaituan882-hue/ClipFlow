// 双卡并排轻组件页（参考 Nusa 2-Slot Bento Widgets）：
// 一眼看清两张 176×102 精致圆角小卡（本周日程 · 专注统计 · 今日输入 · 系统监控 · 年度倒数），
// 每张卡可独立点击右上角轻箭头切换种类，带 Nusa 错峰弹性换卡动效，减少滚轮翻页次数。

import { AnimatePresence, motion } from 'framer-motion';
import { BatteryCharging, Cpu, Keyboard, Play, RefreshCw, Timer } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { InputReport, InputStatsTick, IslandSystemSnapshot, WeatherSnapshot, WeatherUnit } from '@/lib/types';

import { WeatherGlyph } from './WeatherGlyph';
import { findTodayIndex, formatTemp, formatTempRange, weatherConditionLabel, weatherHeroTheme } from './weatherUtils';

import {
  compactCount,
  eventsOnDay,
  focusAccentColor,
  formatClock,
  formatNetSpeed,
  formatPomodoroClock,
  formatUptime,
  ISLAND_COLORS,
  recentInputBars,
  startOfDay,
  type FocusState,
  type IslandEvent,
  type YearProgress,
} from './islandData';

export type BentoKind = 'week' | 'weather' | 'focus' | 'input' | 'sys' | 'year';
const BENTO_KINDS: BentoKind[] = ['week', 'weather', 'focus', 'input', 'sys', 'year'];
const STORAGE_KEY = 'clipflow-island-bento-slots';

function loadSlots(): [BentoKind, BentoKind] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (
        Array.isArray(parsed) &&
        parsed.length === 2 &&
        BENTO_KINDS.includes(parsed[0] as BentoKind) &&
        BENTO_KINDS.includes(parsed[1] as BentoKind)
      ) {
        return [parsed[0] as BentoKind, parsed[1] as BentoKind];
      }
    }
  } catch {
    // ignore storage errors
  }
  return ['week', 'input'];
}

function saveSlots(slots: [BentoKind, BentoKind]) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(slots));
  } catch {
    // ignore storage errors
  }
}

const cardSwap = {
  initial: { opacity: 0, y: 8, scale: 0.98 },
  animate: {
    opacity: 1,
    y: 0,
    scale: 1,
    transition: { duration: 0.42, ease: [0.22, 1.25, 0.36, 1] },
  },
  exit: {
    opacity: 0,
    y: -5,
    scale: 0.97,
    transition: { duration: 0.16, ease: [0.4, 0, 1, 1] },
  },
} as const;

function MiniRing({ pct, color, size = 34, stroke = 3.2 }: { pct: number; color: string; size?: number; stroke?: number }) {
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} style={{ transform: 'rotate(-90deg)' }} aria-hidden="true">
      <circle cx={size / 2} cy={size / 2} r={r} stroke="rgba(255,255,255,0.14)" strokeWidth={stroke} fill="none" />
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        stroke={color}
        strokeWidth={stroke}
        fill="none"
        strokeLinecap="round"
        strokeDasharray={c}
        strokeDashoffset={c * (1 - Math.max(0, Math.min(1, pct / 100)))}
        style={{ transition: 'stroke-dashoffset 600ms cubic-bezier(0.22, 1, 0.36, 1)' }}
      />
    </svg>
  );
}

export function BentoPanel({
  events,
  focus,
  tick,
  report,
  sysSnap,
  weather,
  weatherUnit = 'c',
  yp,
  now,
  mondayFirst,
  lang,
  onStartQuickFocus,
  onJumpPanel,
}: {
  events: IslandEvent[];
  focus: FocusState | null;
  tick: InputStatsTick | null;
  report: InputReport | null;
  sysSnap: IslandSystemSnapshot | null;
  weather?: WeatherSnapshot | null;
  weatherUnit?: WeatherUnit;
  yp: YearProgress;
  now: number;
  mondayFirst: boolean;
  lang: string;
  onStartQuickFocus: (mins: number) => void;
  onJumpPanel: (panel: 'calendar' | 'weather' | 'focus' | 'input' | 'system' | 'year') => void;
}) {
  const { t } = useTranslation();
  const [slots, setSlots] = useState<[BentoKind, BentoKind]>(loadSlots);

  const cycleSlot = (idx: 0 | 1) => {
    setSlots((prev) => {
      const other = prev[idx === 0 ? 1 : 0];
      let nextIdx = (BENTO_KINDS.indexOf(prev[idx]) + 1) % BENTO_KINDS.length;
      if (BENTO_KINDS[nextIdx] === other) {
        nextIdx = (nextIdx + 1) % BENTO_KINDS.length;
      }
      const next: [BentoKind, BentoKind] = idx === 0 ? [BENTO_KINDS[nextIdx]!, prev[1]] : [prev[0], BENTO_KINDS[nextIdx]!];
      saveSlots(next);
      return next;
    });
  };

  const today = startOfDay(now);
  const weekDays = useMemo(() => {
    const d = new Date(today);
    const offset = (d.getDay() + (mondayFirst ? 6 : 0)) % 7;
    const start = new Date(d.getFullYear(), d.getMonth(), d.getDate() - offset);
    const narrow = new Intl.DateTimeFormat(lang, { weekday: 'narrow' });
    return Array.from({ length: 7 }, (_, i) => {
      const dayDate = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
      const ts = dayDate.getTime();
      const evs = eventsOnDay(events, ts);
      return {
        ts,
        head: narrow.format(dayDate),
        num: dayDate.getDate(),
        isToday: ts === today,
        dot: evs[0]?.color ?? null,
      };
    });
  }, [today, mondayFirst, lang, events]);

  const todayEvents = useMemo(() => eventsOnDay(events, today).filter((e) => !e.done), [events, today]);

  const renderCard = (kind: BentoKind) => {
    if (kind === 'week') {
      const next = todayEvents[0];
      return (
        <div className="isl-bcard isl-bcard--week" onClick={() => onJumpPanel('calendar')}>
          <span className="isl-bcard__kicker">{t('island.bentoWeek')}</span>
          <div className="isl-bcard__week-row">
            {weekDays.map((d) => (
              <span key={d.ts} className={`isl-bcard__wday${d.isToday ? ' is-today' : ''}`}>
                <em>{d.head}</em>
                <b className="cn-numeric">{d.num}</b>
                <i style={{ background: d.dot ?? 'transparent' }} />
              </span>
            ))}
          </div>
          <div className="isl-bcard__foot">
            <i className="isl-bcard__fdot" style={{ background: next ? next.color : ISLAND_COLORS.green }} />
            <span className="isl-bcard__ftext">
              {next ? `${next.title} · ${formatClock(next.startMs)}` : t('island.todayFree')}
            </span>
          </div>
        </div>
      );
    }

    if (kind === 'weather') {
      const todayIdx = weather ? findTodayIndex(weather.days, now, weather.utcOffsetSecs) : -1;
      const todayDay = todayIdx >= 0 && weather ? weather.days[todayIdx] : null;
      const range = todayDay ? formatTempRange(todayDay.lowC, todayDay.highC, weatherUnit) : '';
      const heroTheme = weather ? weatherHeroTheme(weather.weatherCode, weather.isDay) : weatherHeroTheme(2, true);
      return (
        <div
          className="isl-bcard isl-bcard--weather"
          style={
            {
              '--wb-bg': heroTheme.bg,
              '--wb-ink': heroTheme.ink,
              '--wb-muted': heroTheme.mutedInk,
            } as React.CSSProperties
          }
          onClick={() => onJumpPanel('weather')}
        >
          <div className="isl-bcard__top-meta">
            <span className="isl-bcard__kicker">{weather?.displayName || t('island.weather')}</span>
          </div>
          {weather && weather.temperature !== null ? (
            <>
              <div className="isl-bcard__wmid">
                <strong className="isl-bcard__wtemp cn-numeric">{formatTemp(weather.temperature, weatherUnit)}</strong>
                <WeatherGlyph code={weather.weatherCode} isDay={weather.isDay} size={26} variant="mono" dimmed={weather.stale} />
              </div>
              <div className="isl-bcard__foot">
                <span className="isl-bcard__ftext cn-numeric">
                  {weatherConditionLabel(weather.weatherCode, lang)}
                  {range ? ` · ${range}` : ''}
                </span>
              </div>
            </>
          ) : (
            <div className="isl-bcard__foot" style={{ marginTop: 'auto' }}>
              <span className="isl-bcard__ftext">{t('island.weatherLoading')}</span>
            </div>
          )}
        </div>
      );
    }

    if (kind === 'focus') {
      const accent = focusAccentColor(focus, 'focus');
      return (
        <div className="isl-bcard isl-bcard--focus" onClick={() => onJumpPanel('focus')}>
          <div className="isl-bcard__top-meta">
            <span className="isl-bcard__kicker">
              {focus?.mode === 'break'
                ? t('island.breakMode')
                : focus?.mode === 'stopwatch'
                  ? t('island.stopwatchMode')
                  : t('island.focusMode')}
            </span>
          </div>
          {focus ? (
            <div className="isl-bcard__mid">
              <div className="isl-bcard__ring-box">
                <MiniRing pct={focus.progress * 100} color={accent} />
                <Timer size={12} strokeWidth={2.3} style={{ color: accent }} />
              </div>
              <div className="isl-bcard__kv">
                <strong className="cn-numeric" style={{ color: focus.paused ? 'rgba(255,255,255,0.58)' : accent }}>
                  {formatPomodoroClock(focus.remainingMs, focus.mode === 'stopwatch')}
                </strong>
                <span>{focus.paused ? t('island.paused') : focus.label || t('island.focusTime')}</span>
              </div>
            </div>
          ) : (
            <>
              <div className="isl-bcard__pdial" aria-hidden="true">
                {Array.from({ length: 13 }, (_, i) => (
                  <i key={i} className={i === 6 ? 'is-mid' : i < 6 ? 'is-lit' : 'is-dim'} />
                ))}
              </div>
              <div className="isl-bcard__mid">
                <div className="isl-bcard__kv">
                  <strong className="cn-numeric" style={{ color: ISLAND_COLORS.orange }}>25:00</strong>
                  <span>{t('island.startFocus')}</span>
                </div>
                <button
                  type="button"
                  className="isl-bcard__go"
                  aria-label={t('island.startFocus')}
                  onClick={(e) => {
                    e.stopPropagation();
                    onStartQuickFocus(25);
                  }}
                >
                  <Play size={12} fill="currentColor" strokeWidth={0} style={{ marginLeft: 1 }} />
                </button>
              </div>
            </>
          )}
        </div>
      );
    }

    if (kind === 'input') {
      const keys = tick?.todayKeystrokes ?? 0;
      const meters = tick?.todayMouseMeters ?? 0;
      const dist = meters >= 1000 ? `${(meters / 1000).toFixed(1)} km` : `${Math.round(meters)} m`;
      const bars = recentInputBars(report?.timeline, now, 9);
      return (
        <div className="isl-bcard isl-bcard--input" onClick={() => onJumpPanel('input')}>
          <div className="isl-bcard__top-meta">
            <span className="isl-bcard__kicker">{t('island.input')}</span>
            <span className="isl-bcard__chip cn-numeric">
              <Keyboard size={9} strokeWidth={2.2} /> {dist}
            </span>
          </div>
          <div className="isl-bcard__hero-num">
            <strong className="cn-numeric">{compactCount(keys)}</strong>
            <span>{t('island.keys')}</span>
          </div>
          <div className="isl-bcard__mbars" aria-hidden="true">
            {bars.map((r, i) => (
              <motion.i
                key={i}
                initial={{ scaleY: 0 }}
                animate={{
                  scaleY: r,
                  transition: { duration: 0.48, delay: 0.08 + i * 0.03, ease: [0.34, 1.4, 0.5, 1] },
                }}
              />
            ))}
          </div>
        </div>
      );
    }

    if (kind === 'sys') {
      const cpu = Math.round(sysSnap?.cpuPct ?? 0);
      const mem = Math.round(sysSnap?.memPct ?? 0);
      const hasNet = (sysSnap?.netDownBps ?? 0) >= 1024;
      const bat = hasNet
        ? `↓ ${formatNetSpeed(sysSnap?.netDownBps ?? 0)}`
        : sysSnap?.hasBattery && sysSnap.batteryPct !== null
          ? `${sysSnap.batteryPct}%`
          : formatUptime(sysSnap?.uptimeSecs ?? 60);
      return (
        <div className="isl-bcard isl-bcard--sys" onClick={() => onJumpPanel('system')}>
          <span className="isl-bcard__kicker">{t('island.system')}</span>
          <div className="isl-bcard__sys-row">
            <div className="isl-bcard__ring-box">
              <MiniRing pct={cpu} color="#38bdf8" size={38} stroke={3.5} />
              <Cpu size={13} strokeWidth={2.2} style={{ color: '#38bdf8' }} />
            </div>
            <div className="isl-bcard__kv">
              <strong className="cn-numeric">CPU {cpu}%</strong>
              <span className="cn-numeric">
                {t('island.sysMem')} {mem}% · {sysSnap?.charging && <BatteryCharging size={10} style={{ display: 'inline', verticalAlign: '-1px' }} />} {bat}
              </span>
            </div>
          </div>
        </div>
      );
    }

    // year
    return (
      <div className="isl-bcard isl-bcard--year" onClick={() => onJumpPanel('year')}>
        <span className="isl-bcard__kicker">{t('island.year')}</span>
        <div className="isl-bcard__year-top">
          <span className="isl-bcard__flip cn-numeric">{yp.dayOfYear}</span>
          <div className="isl-bcard__kv">
            <strong className="cn-numeric">{yp.pct.toFixed(1)}%</strong>
            <span className="cn-numeric">
              {yp.year} · W{yp.isoWeek}
            </span>
          </div>
        </div>
        <div className="isl-bcard__ybar">
          <motion.i
            initial={{ scaleX: 0 }}
            animate={{ scaleX: yp.pct / 100, transition: { duration: 0.7, delay: 0.12, ease: [0.22, 1, 0.36, 1] } }}
          />
        </div>
      </div>
    );
  };

  return (
    <div className="isl-bento">
      {([0, 1] as const).map((idx) => (
        <div key={idx} className="isl-bento__slot">
          <button
            type="button"
            className="isl-bento__swap"
            title={t('island.bentoSwap')}
            aria-label={t('island.bentoSwap')}
            onClick={(e) => {
              e.stopPropagation();
              cycleSlot(idx);
            }}
          >
            <RefreshCw size={10} strokeWidth={2.4} />
          </button>
          <AnimatePresence mode="popLayout" initial={false}>
            <motion.div key={slots[idx]} className="isl-bento__wrap" {...cardSwap}>
              {renderCard(slots[idx])}
            </motion.div>
          </AnimatePresence>
        </div>
      ))}
    </div>
  );
}
