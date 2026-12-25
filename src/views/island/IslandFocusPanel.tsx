// 博朗工业设计 × Apple Precision Dial × 多计时器并发面板：
// - 闲置态完整保留博朗精密机械刻度标尺（顶行「专注 / 休息」+ 可选命名 + 标尺 + 启动/声音/秒表 + 大号等宽表盘）；
// - 存在运行/暂停计时器时（≥ 1 条）自动升级为双列并发计时器工作台（对齐 live-timer.webm Frame 001）：
//   左列随时新建第 2~6 条独立主题色倒计时或秒表；右列卡片展示每条计时器专属色彩边框、结束时刻、暂停/+1m/停止与快捷并开预设。

import './styles/panel-focus.css';
import './island-multitimer.css';

import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import {
  BookOpen,
  Check,
  Coffee,
  Dumbbell,
  Flame,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Square,
  StickyNote,
  Timer,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { playDialDetentTick } from '@/views/notes/noteSound';

import {
  focusAccentColor,
  formatClock,
  formatFocusClock,
  formatPomodoroClock,
  loadPomodoroPrefs,
  MAX_CONCURRENT_TIMERS,
  savePomodoroPrefs,
  TIMER_PALETTE,
  type FocusState,
  type FocusTimerIcon,
  type FocusTimerMode,
  type PomodoroPrefs,
  type StartQuickTimerOptions,
} from './islandData';

export {
  loadPomodoroPrefs,
  savePomodoroPrefs,
  type PomodoroPrefs,
  type StartQuickTimerOptions,
};

const TICK_GAP = 10;
const VISIBLE_RADIUS = 23;

const DIAL_LIMITS: Record<Exclude<FocusTimerMode, 'stopwatch'>, { min: number; max: number }> = {
  focus: { min: 1, max: 90 },
  break: { min: 1, max: 30 },
};

const QUICK_MINUTE_PRESETS = [1, 5, 10, 25, 45] as const;

function hexAlpha(hex: string, alpha: number): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return `rgba(255, 255, 255, ${alpha})`;
  const n = parseInt(m[1]!, 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

function TimerCardIcon({ icon, mode }: { icon?: FocusTimerIcon; mode: FocusTimerMode }) {
  if (icon === 'flame') return <Flame size={12.5} strokeWidth={2.2} />;
  if (icon === 'book') return <BookOpen size={12.5} strokeWidth={2.2} />;
  if (icon === 'dumbbell') return <Dumbbell size={12.5} strokeWidth={2.2} />;
  if (icon === 'coffee' || mode === 'break') return <Coffee size={12.5} strokeWidth={2.2} />;
  if (icon === 'note') return <StickyNote size={12.5} strokeWidth={2.2} />;
  return <Timer size={12.5} strokeWidth={2.2} />;
}

export function IslandFocusPanel({
  focus,
  focusList,
  now,
  prefs,
  completedMode,
  completedToday,
  onUpdatePrefs,
  onStart,
  onToggle,
  onExtend,
  onAdjustMs,
  onStop,
  onDismissCompleted,
  onInteractingChange,
  onTypingChange,
}: {
  focus: FocusState | null;
  focusList: FocusState[];
  now: number;
  prefs: PomodoroPrefs;
  completedMode: 'focus' | 'break' | null;
  completedToday: number;
  onUpdatePrefs: (patch: Partial<PomodoroPrefs>) => void;
  onStart: (minutes: number, mode: FocusTimerMode, opts?: StartQuickTimerOptions) => void;
  onToggle: (f: FocusState) => void;
  onExtend: (f: FocusState, extraMs?: number) => void;
  onAdjustMs: (f: FocusState, nextRemainingMs: number) => void;
  onStop: (f: FocusState) => void;
  onDismissCompleted: () => void;
  onInteractingChange: (active: boolean) => void;
  onTypingChange?: (typing: boolean) => void;
}) {
  const { t } = useTranslation();
  const reduce = useReducedMotion() ?? false;

  const [idleMode, setIdleMode] = useState<FocusTimerMode>('focus');
  const [customLabel, setCustomLabel] = useState('');
  const [pickedColor, setPickedColor] = useState<string>(TIMER_PALETTE[0]);
  const [newMinutes, setNewMinutes] = useState<number>(() => prefs.focusMin);
  const [dragFloat, setDragFloat] = useState<number | null>(null);
  const dragRef = useRef<{
    startX: number;
    startVal: number;
    lastTick: number;
    moved: boolean;
    min: number;
    max: number;
    forRunning: boolean;
  } | null>(null);

  const hasTimers = focusList.length > 0;
  const activeMode: FocusTimerMode = focus ? focus.mode : idleMode;
  const isStopwatch = activeMode === 'stopwatch';
  const isBreak = activeMode === 'break';

  // 每次新增或删除计时器后，自动为下一个待建计时器挑选未占用的语义色，保证每条计时器色彩清晰区分
  useEffect(() => {
    const used = new Set(focusList.map((f) => focusAccentColor(f)));
    if (used.has(pickedColor)) {
      const free = TIMER_PALETTE.find((c) => !used.has(c));
      if (free) setPickedColor(free);
    }
  }, [focusList, pickedColor]);

  useEffect(() => () => onTypingChange?.(false), [onTypingChange]);

  const baseDialVal = useMemo(() => {
    if (focus) {
      if (focus.mode === 'stopwatch') {
        return focus.remainingMs / 1000;
      }
      return Math.max(0, focus.remainingMs / 60_000);
    }
    if (idleMode === 'stopwatch') return 0;
    return idleMode === 'break' ? prefs.breakMin : prefs.focusMin;
  }, [focus, idleMode, prefs.breakMin, prefs.focusMin]);

  const displayVal = dragFloat ?? baseDialVal;
  const activeTickIdx = Math.round(displayVal);

  useEffect(() => {
    if (dragRef.current && !focus && dragRef.current.forRunning) {
      dragRef.current = null;
      setDragFloat(null);
      onInteractingChange(false);
    }
  }, [focus, onInteractingChange]);

  const tickSound = useCallback(
    (val: number) => {
      if (!prefs.soundOn) return;
      playDialDetentTick(val % 5 === 0);
    },
    [prefs.soundOn],
  );

  const applyIdleMinutes = useCallback(
    (mins: number) => {
      if (idleMode === 'break') {
        const clamped = Math.max(DIAL_LIMITS.break.min, Math.min(DIAL_LIMITS.break.max, Math.round(mins)));
        if (clamped !== prefs.breakMin) {
          onUpdatePrefs({ breakMin: clamped });
          tickSound(clamped);
        }
      } else if (idleMode === 'focus') {
        const clamped = Math.max(DIAL_LIMITS.focus.min, Math.min(DIAL_LIMITS.focus.max, Math.round(mins)));
        if (clamped !== prefs.focusMin) {
          onUpdatePrefs({ focusMin: clamped });
          tickSound(clamped);
        }
      }
    },
    [idleMode, onUpdatePrefs, prefs.breakMin, prefs.focusMin, tickSound],
  );

  const canScrub = !isStopwatch && (!focus || focus.source === 'quick');

  const handleRulerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!canScrub) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    const lim = isBreak ? DIAL_LIMITS.break : DIAL_LIMITS.focus;
    dragRef.current = {
      startX: e.clientX,
      startVal: baseDialVal,
      lastTick: Math.round(baseDialVal),
      moved: false,
      min: lim.min,
      max: lim.max,
      forRunning: Boolean(focus),
    };
    setDragFloat(baseDialVal);
    onInteractingChange(true);
  };

  const handleRulerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d) return;
    const dx = e.clientX - d.startX;
    if (Math.abs(dx) > 3) d.moved = true;
    const next = Math.max(d.min, Math.min(d.max, d.startVal - dx / TICK_GAP));
    setDragFloat(next);
    const rounded = Math.round(next);
    if (rounded !== d.lastTick) {
      d.lastTick = rounded;
      tickSound(rounded);
      if (!d.forRunning) {
        if (idleMode === 'break') onUpdatePrefs({ breakMin: rounded });
        else if (idleMode === 'focus') onUpdatePrefs({ focusMin: rounded });
      }
    }
  };

  const handleRulerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d) return;
    e.stopPropagation();
    dragRef.current = null;
    const finalFloat = dragFloat ?? d.startVal;
    const snapped = Math.max(d.min, Math.min(d.max, Math.round(finalFloat)));
    setDragFloat(null);
    onInteractingChange(false);

    if (!d.moved) return;
    if (d.forRunning && focus) {
      onAdjustMs(focus, snapped * 60_000);
    } else {
      applyIdleMinutes(snapped);
    }
  };

  const handleRulerWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (!canScrub) return;
    const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (Math.abs(delta) < 3) return;
    const step = delta > 0 ? 1 : -1;
    if (focus) {
      const lim = isBreak ? DIAL_LIMITS.break : DIAL_LIMITS.focus;
      const nextMin = Math.max(lim.min, Math.min(lim.max, Math.round(focus.remainingMs / 60_000) + step));
      tickSound(nextMin);
      onAdjustMs(focus, nextMin * 60_000);
    } else {
      const cur = idleMode === 'break' ? prefs.breakMin : prefs.focusMin;
      applyIdleMinutes(cur + step);
    }
  };

  const launchNewTimer = (mins: number, mode: FocusTimerMode, opts?: StartQuickTimerOptions) => {
    const label = opts?.label?.trim() || customLabel.trim() || undefined;
    onStart(mins, mode, {
      label,
      color: opts?.color ?? (mode === 'stopwatch' ? '#4dc28a' : mode === 'break' ? '#88e3c2' : pickedColor),
      icon: opts?.icon ?? (mode === 'stopwatch' ? 'stopwatch' : mode === 'break' ? 'coffee' : 'timer'),
    });
    if (!opts?.label) setCustomLabel('');
  };

  // ── 形态 1：存在 ≥ 1 条运行/暂停计时器 → 双列并发多计时器工作台（1:1 对标 live-timer.webm Frame 001） ──
  if (hasTimers) {
    const runningCount = focusList.filter((f) => !f.paused).length;
    const canAddMore = focusList.length < MAX_CONCURRENT_TIMERS;
    const hasStopwatch = focusList.some((f) => f.mode === 'stopwatch');
    const quickPresets: Array<{
      id: string;
      label: string;
      sub: string;
      minutes: number;
      mode: FocusTimerMode;
      color: string;
      icon: FocusTimerIcon;
    }> = (
      [
        ...(!hasStopwatch
          ? [
              {
                id: 'preset-stopwatch',
                label: t('island.stopwatchMode'),
                sub: t('island.timerPresetStopwatchSub'),
                minutes: 1,
                mode: 'stopwatch' as FocusTimerMode,
                color: '#4dc28a',
                icon: 'stopwatch' as FocusTimerIcon,
              },
            ]
          : []),
        {
          id: 'preset-reading',
          label: t('island.timerPresetReading'),
          sub: t('island.timerPresetGoalMin', { minutes: 45 }),
          minutes: 45,
          mode: 'focus' as FocusTimerMode,
          color: '#f5b041',
          icon: 'book' as FocusTimerIcon,
        },
        {
          id: 'preset-break',
          label: t('island.breakMode'),
          sub: t('island.timerPresetGoalMin', { minutes: prefs.breakMin }),
          minutes: prefs.breakMin,
          mode: 'break' as FocusTimerMode,
          color: '#88e3c2',
          icon: 'coffee' as FocusTimerIcon,
        },
      ] as Array<{
        id: string;
        label: string;
        sub: string;
        minutes: number;
        mode: FocusTimerMode;
        color: string;
        icon: FocusTimerIcon;
      }>
    ).filter((p) => !focusList.some((f) => f.label === p.label));

    return (
      <div className="isl-mt" onClick={(e) => e.stopPropagation()}>
        {/* 左列：随时新增并发计时器或秒表 */}
        <div className="isl-mt__left">
          <div className="isl-mt__name-row">
            <span className="isl-mt__name-dot" style={{ background: pickedColor }} aria-hidden="true" />
            <input
              type="text"
              className="isl-mt__name-in"
              maxLength={24}
              value={customLabel}
              placeholder={t('island.timerNamePlaceholder')}
              onChange={(e) => setCustomLabel(e.target.value)}
              onFocus={() => onTypingChange?.(true)}
              onBlur={() => onTypingChange?.(false)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && canAddMore) {
                  e.preventDefault();
                  launchNewTimer(newMinutes, 'focus');
                }
              }}
            />
          </div>

          <div className="isl-mt__swatches" role="radiogroup" aria-label={t('island.timerColorLabel')}>
            {TIMER_PALETTE.map((c) => (
              <button
                key={c}
                type="button"
                role="radio"
                aria-checked={pickedColor === c}
                className={`isl-mt__swatch${pickedColor === c ? ' is-on' : ''}`}
                style={{ background: c, color: c }}
                onClick={() => setPickedColor(c)}
              />
            ))}
          </div>

          <div
            className="isl-mt__dial-box isl-pomo__ruler"
            onWheel={(e) => {
              e.stopPropagation();
              const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
              if (Math.abs(delta) < 3) return;
              const next = Math.max(1, Math.min(90, newMinutes + (delta > 0 ? 1 : -1)));
              if (next !== newMinutes) {
                setNewMinutes(next);
                tickSound(next);
              }
            }}
          >
            <div className="isl-mt__min-readout">
              <span>{newMinutes}</span>
              <span className="isl-mt__min-unit">{t('island.timerUnitMin')}</span>
            </div>
          </div>

          <div className="isl-mt__presets">
            {QUICK_MINUTE_PRESETS.map((m) => (
              <button
                key={m}
                type="button"
                className={`isl-mt__preset${newMinutes === m ? ' is-on' : ''}`}
                onClick={() => {
                  setNewMinutes(m);
                  tickSound(m);
                }}
              >
                {m}m
              </button>
            ))}
          </div>

          <div className="isl-mt__actions">
            <button
              type="button"
              className="isl-mt__add-btn"
              style={{ background: pickedColor }}
              disabled={!canAddMore}
              onClick={() => launchNewTimer(newMinutes, 'focus')}
            >
              <Plus size={12} strokeWidth={2.8} />
              <span>{t('island.timerAddStart')}</span>
            </button>
            <button
              type="button"
              className="isl-mt__sw-btn"
              title={t('island.startStopwatch')}
              aria-label={t('island.startStopwatch')}
              disabled={!canAddMore}
              onClick={() => launchNewTimer(1, 'stopwatch', { label: t('island.stopwatchMode'), color: '#4dc28a', icon: 'stopwatch' })}
            >
              <Timer size={13} strokeWidth={2.3} />
            </button>
          </div>
        </div>

        {/* 右列：并发运行中的多彩计时器卡片 + 一键预设行 */}
        <div className="isl-mt__right">
          <div className="isl-mt__rhead">
            <span className="isl-mt__running-tag">
              <i className="isl-mt__running-dot" aria-hidden="true" />
              <span>{t('island.timerRunningCount', { count: runningCount || focusList.length })}</span>
            </span>
            <button
              type="button"
              className={`isl-mt__sound-btn${prefs.soundOn ? ' is-on' : ''}`}
              aria-label={prefs.soundOn ? t('island.pomoSoundOn') : t('island.pomoSoundOff')}
              onClick={() => {
                const next = !prefs.soundOn;
                onUpdatePrefs({ soundOn: next });
                if (next) playDialDetentTick(true);
              }}
            >
              {prefs.soundOn ? <Volume2 size={11.5} strokeWidth={2.2} /> : <VolumeX size={11.5} strokeWidth={2.2} />}
            </button>
          </div>

          <div className="isl-mt__list">
            {focusList.map((item) => {
              const color = focusAccentColor(item);
              const isSw = item.mode === 'stopwatch';
              const isOvertime = Boolean(item.overtime);
              const endClock = !isSw && !isOvertime && !item.paused ? formatClock(now + item.remainingMs) : null;
              const subText = item.paused
                ? t('island.paused')
                : isOvertime
                  ? t('focus.statusOvertime')
                  : isSw
                    ? t('island.stopwatchTag')
                    : t('island.timerEndsAt', { time: endClock ?? '' });
              const titleText =
                item.label.trim() ||
                (item.mode === 'break'
                  ? t('island.breakMode')
                  : isSw
                    ? t('island.stopwatchMode')
                    : t('island.focusMode'));
              return (
                <div
                  key={item.id}
                  className={`isl-mt__card${item.paused ? ' is-paused' : ''}`}
                  style={
                    {
                      '--mt-color': color,
                      '--mt-border': hexAlpha(color, item.paused ? 0.28 : 0.56),
                      '--mt-bg': hexAlpha(color, item.paused ? 0.06 : 0.12),
                    } as React.CSSProperties
                  }
                >
                  <div className="isl-mt__card-top">
                    <div className="isl-mt__card-id">
                      <span
                        className="isl-mt__card-ico"
                        style={{ background: hexAlpha(color, 0.22), color }}
                        aria-hidden="true"
                      >
                        <TimerCardIcon icon={item.icon} mode={item.mode} />
                      </span>
                      <div className="isl-mt__card-meta">
                        <span className="isl-mt__card-name">{titleText}</span>
                        <span className="isl-mt__card-sub">{subText}</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="isl-mt__stop-btn"
                      style={{ background: color }}
                      aria-label={t('island.stopFocus')}
                      onClick={() => onStop(item)}
                    >
                      <Square size={8.5} fill="currentColor" strokeWidth={0} />
                    </button>
                  </div>

                  <div className="isl-mt__card-bot">
                    <button
                      type="button"
                      className="isl-mt__pill-btn"
                      onClick={() => onToggle(item)}
                    >
                      {item.paused ? <Play size={9.5} fill="currentColor" strokeWidth={0} /> : <Pause size={9.5} fill="currentColor" strokeWidth={0} />}
                      <span>{item.paused ? t('island.resume') : t('island.pause')}</span>
                    </button>

                    <strong className="isl-mt__time">
                      {formatFocusClock(item)}
                    </strong>

                    {!isSw ? (
                      <button
                        type="button"
                        className="isl-mt__pill-btn"
                        onClick={() => {
                          tickSound(5);
                          onExtend(item, 60_000);
                        }}
                      >
                        +1m
                      </button>
                    ) : (
                      <span style={{ width: 34 }} aria-hidden="true" />
                    )}
                  </div>

                  <div className="isl-mt__card-bar" aria-hidden="true">
                    <i
                      style={{
                        transform: `scaleX(${Math.max(0.04, Math.min(1, item.progress)).toFixed(4)})`,
                        background: color,
                      }}
                    />
                  </div>
                </div>
              );
            })}

            {canAddMore &&
              quickPresets.slice(0, 2).map((p) => (
                <div key={p.id} className="isl-mt__quick">
                  <div className="isl-mt__card-id">
                    <span
                      className="isl-mt__card-ico"
                      style={{ background: hexAlpha(p.color, 0.2), color: p.color }}
                      aria-hidden="true"
                    >
                      <TimerCardIcon icon={p.icon} mode={p.mode} />
                    </span>
                    <div className="isl-mt__card-meta">
                      <span className="isl-mt__card-name" style={{ color: p.color }}>
                        {p.label}
                      </span>
                      <span className="isl-mt__card-sub">{p.sub}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="isl-mt__play-btn"
                    style={{ background: p.color }}
                    aria-label={p.label}
                    onClick={() => launchNewTimer(p.minutes, p.mode, { label: p.label, color: p.color, icon: p.icon })}
                  >
                    <Play size={10} fill="currentColor" strokeWidth={0} style={{ marginLeft: 1 }} />
                  </button>
                </div>
              ))}
          </div>
        </div>
      </div>
    );
  }

  // ── 形态 2：完成庆祝态 ──
  if (!focus && completedMode) {
    const wasFocus = completedMode === 'focus';
    return (
      <div className={`isl-pomo is-done ${wasFocus ? 'is-mode-focus' : 'is-mode-break'}`}>
        <div className="isl-pomo__top">
          <span className="isl-pomo__pill is-active is-done-pill">
            <motion.span
              layoutId={reduce ? undefined : 'isl-pomo-pill-bg'}
              className="isl-pomo__pill-bg"
              transition={{ type: 'spring', stiffness: 460, damping: 34 }}
            />
            <Check size={11} strokeWidth={2.8} className="isl-pomo__pill-txt" />
            <span className="isl-pomo__pill-txt">{wasFocus ? t('island.focusDone') : t('island.breakDone')}</span>
          </span>
          {completedToday > 0 && (
            <div className="isl-pomo__pips" aria-label={t('island.pomoCompletedCount', { count: completedToday })}>
              {Array.from({ length: Math.min(6, Math.max(4, completedToday)) }, (_, i) => (
                <i key={i} className={i < completedToday ? 'is-filled' : ''} />
              ))}
              <span className="cn-numeric">×{completedToday}</span>
            </div>
          )}
        </div>

        <div className="isl-pomo__done-mid">
          <div className="isl-pomo__done-bar" aria-hidden="true">
            {Array.from({ length: 29 }, (_, i) => (
              <motion.i
                key={i}
                initial={{ scaleY: 0.3, opacity: 0.25 }}
                animate={{
                  scaleY: i % 5 === 0 ? 1 : 0.72,
                  opacity: 0.85,
                  transition: { duration: 0.36, delay: i * 0.012, ease: [0.22, 1, 0.36, 1] },
                }}
              />
            ))}
          </div>
          <span className="isl-pomo__done-sub">
            {wasFocus
              ? t('island.pomoCompletedHint', { count: completedToday })
              : t('island.breakDoneHint')}
          </span>
        </div>

        <div className="isl-pomo__bottom">
          <div className="isl-pomo__btns">
            <button
              type="button"
              className={`isl-pomo__cta ${wasFocus ? 'is-next-break' : 'is-next-focus'}`}
              onClick={(e) => {
                e.stopPropagation();
                onDismissCompleted();
                if (wasFocus) {
                  setIdleMode('break');
                  launchNewTimer(prefs.breakMin, 'break', { label: t('island.breakMode'), color: '#88e3c2', icon: 'coffee' });
                } else {
                  setIdleMode('focus');
                  launchNewTimer(prefs.focusMin, 'focus');
                }
              }}
            >
              {wasFocus
                ? t('island.startNextBreak', { minutes: prefs.breakMin })
                : t('island.startNextFocus', { minutes: prefs.focusMin })}
            </button>
            <button
              type="button"
              className="isl-pomo__cbtn"
              aria-label={t('island.pomoBackDial')}
              onClick={(e) => {
                e.stopPropagation();
                onDismissCompleted();
              }}
            >
              <RotateCcw size={14} strokeWidth={2.2} />
            </button>
          </div>
          <span className="isl-pomo__clock cn-numeric">00:00</span>
        </div>
      </div>
    );
  }

  // ── 形态 3：闲置态（完整保留博朗精密机械刻度标尺 + 可选内联命名） ──
  const minTick = 0;
  const maxTick = isStopwatch ? Math.max(60, Math.ceil(displayVal) + VISIBLE_RADIUS) : isBreak ? DIAL_LIMITS.break.max : DIAL_LIMITS.focus.max;
  const startTick = Math.max(minTick, Math.floor(displayVal) - VISIBLE_RADIUS);
  const endTick = Math.min(maxTick, Math.ceil(displayVal) + VISIBLE_RADIUS);
  const visibleTicks: number[] = [];
  for (let i = startTick; i <= endTick; i += 1) {
    visibleTicks.push(i);
  }

  const shownMs =
    idleMode === 'stopwatch'
      ? 0
      : (idleMode === 'break' ? prefs.breakMin : prefs.focusMin) * 60_000;
  const shownClock =
    dragFloat !== null && !isStopwatch
      ? formatPomodoroClock(Math.round(dragFloat) * 60_000, false)
      : formatPomodoroClock(shownMs, isStopwatch);

  const modeClass =
    activeMode === 'break'
      ? 'is-mode-break'
      : activeMode === 'stopwatch'
        ? 'is-mode-stopwatch'
        : 'is-mode-focus';

  return (
    <div className={`isl-pomo ${modeClass}`}>
      <div className="isl-pomo__top">
        <button
          type="button"
          className={`isl-pomo__pill${idleMode === 'focus' ? ' is-active' : ''}`}
          aria-pressed={idleMode === 'focus'}
          onClick={(e) => {
            e.stopPropagation();
            if (idleMode !== 'focus') {
              setIdleMode('focus');
              tickSound(5);
            }
          }}
        >
          {idleMode === 'focus' && (
            <motion.span
              layoutId={reduce ? undefined : 'isl-pomo-pill-bg'}
              className="isl-pomo__pill-bg"
              transition={{ type: 'spring', stiffness: 460, damping: 34 }}
            />
          )}
          <span className="isl-pomo__pill-txt">{t('island.focusMode')}</span>
        </button>

        <div className="isl-pomo__inline-meta" onClick={(e) => e.stopPropagation()}>
          <input
            type="text"
            className="isl-pomo__tag-in"
            maxLength={24}
            value={customLabel}
            placeholder={t('island.timerNamePlaceholder')}
            onChange={(e) => setCustomLabel(e.target.value)}
            onFocus={() => onTypingChange?.(true)}
            onBlur={() => onTypingChange?.(false)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                const mins = idleMode === 'break' ? prefs.breakMin : prefs.focusMin;
                launchNewTimer(mins, idleMode);
              }
            }}
          />
          {completedToday > 0 && (
            <div className="isl-pomo__pips" aria-label={t('island.pomoCompletedCount', { count: completedToday })}>
              {Array.from({ length: Math.min(4, completedToday) }, (_, i) => (
                <i key={i} className="is-filled" />
              ))}
              {completedToday > 4 && <span className="cn-numeric">+{completedToday - 4}</span>}
            </div>
          )}
        </div>

        <button
          type="button"
          className={`isl-pomo__pill is-break-pill${idleMode === 'break' ? ' is-active' : ''}`}
          aria-pressed={idleMode === 'break'}
          onClick={(e) => {
            e.stopPropagation();
            if (idleMode !== 'break') {
              setIdleMode('break');
              tickSound(5);
            }
          }}
        >
          {idleMode === 'break' && (
            <motion.span
              layoutId={reduce ? undefined : 'isl-pomo-pill-bg'}
              className="isl-pomo__pill-bg"
              transition={{ type: 'spring', stiffness: 460, damping: 34 }}
            />
          )}
          <span className="isl-pomo__pill-txt">{t('island.breakMode')}</span>
        </button>
      </div>

      <div
        className={`isl-pomo__ruler${canScrub ? ' is-scrubbable' : ''}${dragFloat !== null ? ' is-dragging' : ''}`}
        role="slider"
        aria-label={t('island.focus')}
        aria-valuemin={minTick}
        aria-valuemax={maxTick}
        aria-valuenow={activeTickIdx}
        onPointerDown={handleRulerDown}
        onPointerMove={handleRulerMove}
        onPointerUp={handleRulerUp}
        onPointerCancel={() => {
          dragRef.current = null;
          setDragFloat(null);
          onInteractingChange(false);
        }}
        onWheel={handleRulerWheel}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="isl-pomo__viewport">
          <motion.div
            className="isl-pomo__track"
            initial={false}
            animate={{ x: -displayVal * TICK_GAP }}
            transition={
              reduce || dragFloat !== null
                ? { duration: 0 }
                : { type: 'spring', stiffness: 460, damping: 36 }
            }
          >
            {visibleTicks.map((i) => {
              const isMajor = i % 5 === 0;
              const isCenter = i === activeTickIdx;
              const isLit = i < activeTickIdx;
              const tickCls = [
                'isl-pomo__tick',
                isMajor ? 'is-major' : '',
                isCenter ? 'is-center' : isLit ? 'is-lit' : 'is-dim',
              ]
                .filter(Boolean)
                .join(' ');
              return (
                <div
                  key={i}
                  className={tickCls}
                  style={{ left: i * TICK_GAP }}
                  onClick={() => {
                    if (!canScrub || dragRef.current?.moved || i < 1) return;
                    applyIdleMinutes(i);
                  }}
                >
                  {isMajor && <span className="isl-pomo__num cn-numeric">{i}</span>}
                  <i />
                </div>
              );
            })}
          </motion.div>
        </div>

        <svg className="isl-pomo__needle" width="10" height="6" viewBox="0 0 10 6" aria-hidden="true">
          <path d="M5 0L9.5 6H0.5L5 0Z" fill="currentColor" />
        </svg>
      </div>

      <div className="isl-pomo__bottom">
        <div className="isl-pomo__btns">
          <button
            type="button"
            className="isl-pomo__cta"
            onClick={(e) => {
              e.stopPropagation();
              const mins = idleMode === 'break' ? prefs.breakMin : prefs.focusMin;
              launchNewTimer(mins, idleMode);
            }}
          >
            <AnimatePresence mode="popLayout" initial={false}>
              <motion.span
                key={`start-${idleMode}`}
                className="isl-pomo__cta-inner"
                initial={{ opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -4 }}
                transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
              >
                {idleMode === 'break'
                  ? t('island.startBreak')
                  : idleMode === 'stopwatch'
                    ? t('island.startStopwatch')
                    : t('island.startFocus')}
              </motion.span>
            </AnimatePresence>
          </button>

          <button
            type="button"
            className={`isl-pomo__cbtn${prefs.soundOn ? ' is-lit' : ''}`}
            aria-label={prefs.soundOn ? t('island.pomoSoundOn') : t('island.pomoSoundOff')}
            aria-pressed={prefs.soundOn}
            onClick={(e) => {
              e.stopPropagation();
              const next = !prefs.soundOn;
              onUpdatePrefs({ soundOn: next });
              if (next) playDialDetentTick(true);
            }}
          >
            {prefs.soundOn ? <Volume2 size={15} strokeWidth={2.2} /> : <VolumeX size={15} strokeWidth={2.2} />}
          </button>

          <button
            type="button"
            className={`isl-pomo__cbtn is-stopwatch${idleMode === 'stopwatch' ? ' is-lit' : ''}`}
            aria-label={t('island.stopwatchMode')}
            aria-pressed={idleMode === 'stopwatch'}
            onClick={(e) => {
              e.stopPropagation();
              const next: FocusTimerMode = idleMode === 'stopwatch' ? 'focus' : 'stopwatch';
              setIdleMode(next);
              tickSound(5);
            }}
          >
            <Timer size={15} strokeWidth={2.2} />
          </button>
        </div>

        <strong className="isl-pomo__clock cn-numeric">{shownClock}</strong>
      </div>
    </div>
  );
}
