// 博朗工业设计 × Apple Precision Dial 灵动岛番茄钟面板：
// - 准备态 1:1 还原核心参考图：顶行「专注 / 休息」模式切换胶囊 + 中央带渐隐遮罩的精密机械刻度标尺（左亮暖橙、中白指针、右暗淡）+ 底行主操作胶囊 / 声音 / 秒表圆钮与大号等宽表盘数字；
// - 进行态无缝原地变形：同一把标尺化作实时平滑走动的精密时间轴，支持拖拽/滚轮随时微调剩余时长与 +5m 延展；
// - 完成态自然衔接到休息 / 下一轮专注，并记录今日累计完成的番茄数；
// - 拖拽与滚轮跨越刻度时附带极轻柔的纯 WebAudio 机械表冠阻尼滴答声（可随时静音）。

import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { Check, Pause, Play, Plus, RotateCcw, Square, Timer, Volume2, VolumeX } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { playDialDetentTick } from '@/views/notes/noteSound';

import {
  formatPomodoroClock,
  type FocusState,
  type FocusTimerMode,
} from './islandData';

const TICK_GAP = 10; // 每格 10px，5 格大刻度 = 50px，396px 视口完整呈现 10..40 七组刻度（与参考图 1:1 对齐）
const VISIBLE_RADIUS = 23;

const DIAL_LIMITS: Record<Exclude<FocusTimerMode, 'stopwatch'>, { min: number; max: number }> = {
  focus: { min: 1, max: 90 },
  break: { min: 1, max: 30 },
};

const PREFS_KEY = 'clipflow-island-pomo-prefs';

export interface PomodoroPrefs {
  focusMin: number;
  breakMin: number;
  soundOn: boolean;
}

export function loadPomodoroPrefs(): PomodoroPrefs {
  try {
    const raw = window.localStorage.getItem(PREFS_KEY);
    if (raw) {
      const p = JSON.parse(raw) as Partial<PomodoroPrefs>;
      return {
        focusMin: typeof p.focusMin === 'number' && p.focusMin >= 1 && p.focusMin <= 90 ? Math.round(p.focusMin) : 25,
        breakMin: typeof p.breakMin === 'number' && p.breakMin >= 1 && p.breakMin <= 30 ? Math.round(p.breakMin) : 5,
        soundOn: typeof p.soundOn === 'boolean' ? p.soundOn : true,
      };
    }
  } catch {
    // ignore storage errors
  }
  return { focusMin: 25, breakMin: 5, soundOn: true };
}

export function savePomodoroPrefs(prefs: PomodoroPrefs) {
  try {
    window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage errors
  }
}

export function IslandFocusPanel({
  focus,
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
}: {
  focus: FocusState | null;
  prefs: PomodoroPrefs;
  completedMode: 'focus' | 'break' | null;
  completedToday: number;
  onUpdatePrefs: (patch: Partial<PomodoroPrefs>) => void;
  onStart: (minutes: number, mode: FocusTimerMode) => void;
  onToggle: (f: FocusState) => void;
  onExtend: (f: FocusState) => void;
  onAdjustMs: (f: FocusState, nextRemainingMs: number) => void;
  onStop: (f: FocusState) => void;
  onDismissCompleted: () => void;
  onInteractingChange: (active: boolean) => void;
}) {
  const { t } = useTranslation();
  const reduce = useReducedMotion() ?? false;

  const [idleMode, setIdleMode] = useState<FocusTimerMode>('focus');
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

  const activeMode: FocusTimerMode = focus ? focus.mode : idleMode;
  const isStopwatch = activeMode === 'stopwatch';
  const isBreak = activeMode === 'break';

  // 当前标尺中心所指数值：
  // - 准备态（专注/休息）：分钟数（如 25）
  // - 进行态（专注/休息）：精确剩余分钟数（连续小数，随秒顺滑走动）
  // - 正计时（秒表）：已流逝秒数（随秒顺滑推进）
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

  // 清除残留拖拽态（例如切换模式或外部停止计时时）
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

  // 标尺指针拖拽交互（支持准备态拨盘与进行态实时微调）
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

  // 只渲染当前中心左右各 VISIBLE_RADIUS 格刻度；倒计时保留 0 作为左侧基准线，保证短时长（如 5 分钟休息）视觉完整平衡
  const minTick = 0;
  const maxTick = isStopwatch ? Math.max(60, Math.ceil(displayVal) + VISIBLE_RADIUS) : isBreak ? DIAL_LIMITS.break.max : DIAL_LIMITS.focus.max;
  const startTick = Math.max(minTick, Math.floor(displayVal) - VISIBLE_RADIUS);
  const endTick = Math.min(maxTick, Math.ceil(displayVal) + VISIBLE_RADIUS);
  const visibleTicks: number[] = [];
  for (let i = startTick; i <= endTick; i += 1) {
    visibleTicks.push(i);
  }

  // 完成庆祝态（专注结束一键进入休息，休息结束一键开启下一轮专注）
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
                  onStart(prefs.breakMin, 'break');
                } else {
                  setIdleMode('focus');
                  onStart(prefs.focusMin, 'focus');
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

  // 右下角大号表盘数字
  const shownMs = focus
    ? focus.remainingMs
    : idleMode === 'stopwatch'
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
    <div className={`isl-pomo ${modeClass}${focus ? ' is-running' : ''}${focus?.paused ? ' is-paused' : ''}`}>
      {/* 第 1 行：左「专注」胶囊 · 中完成点阵/任务标题 · 右「休息」或「+5m」胶囊 */}
      <div className="isl-pomo__top">
        {focus ? (
          <>
            <span className="isl-pomo__pill is-active is-live">
              <motion.span
                layoutId={reduce ? undefined : 'isl-pomo-pill-bg'}
                className="isl-pomo__pill-bg"
                transition={{ type: 'spring', stiffness: 460, damping: 34 }}
              />
              <i className="isl-pomo__live-dot" aria-hidden="true" />
              <span className="isl-pomo__pill-txt">
                {focus.mode === 'break'
                  ? t('island.breakMode')
                  : focus.mode === 'stopwatch'
                    ? t('island.stopwatchMode')
                    : focus.source === 'note' && focus.label
                      ? focus.label
                      : t('island.focusMode')}
              </span>
            </span>

            {focus.mode !== 'stopwatch' ? (
              <button
                type="button"
                className="isl-pomo__pill is-ext"
                aria-label={t('island.extend5m')}
                onClick={(e) => {
                  e.stopPropagation();
                  tickSound(5);
                  onExtend(focus);
                }}
              >
                <Plus size={11} strokeWidth={2.6} />
                <span className="cn-numeric">5m</span>
              </button>
            ) : (
              <span className="isl-pomo__pill is-muted">{t('island.stopwatchTag')}</span>
            )}
          </>
        ) : (
          <>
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

            {completedToday > 0 && (
              <div className="isl-pomo__pips" aria-label={t('island.pomoCompletedCount', { count: completedToday })}>
                {Array.from({ length: Math.min(5, completedToday) }, (_, i) => (
                  <i key={i} className="is-filled" />
                ))}
                {completedToday > 5 && <span className="cn-numeric">+{completedToday - 5}</span>}
              </div>
            )}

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
          </>
        )}
      </div>

      {/* 第 2 行：博朗精密机械刻度标尺（渐隐边缘 + 左亮右暗 + 中白激活刻度 + 底部三角指针） */}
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
                : focus && !focus.paused
                  ? { duration: 0.92, ease: 'linear' }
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
                    if (focus) {
                      tickSound(i);
                      onAdjustMs(focus, i * 60_000);
                    } else {
                      applyIdleMinutes(i);
                    }
                  }}
                >
                  {isMajor && <span className="isl-pomo__num cn-numeric">{i}</span>}
                  <i />
                </div>
              );
            })}
          </motion.div>
        </div>

        {/* 中央固定三角基准指针 ▲ */}
        <svg className="isl-pomo__needle" width="10" height="6" viewBox="0 0 10 6" aria-hidden="true">
          <path d="M5 0L9.5 6H0.5L5 0Z" fill="currentColor" />
        </svg>
      </div>

      {/* 第 3 行：左侧主按钮胶囊 + 声音圆钮 + 秒表/停止圆钮 + 右侧大号表盘数字 */}
      <div className="isl-pomo__bottom">
        <div className="isl-pomo__btns">
          <button
            type="button"
            className={`isl-pomo__cta${focus?.paused ? ' is-resume' : ''}`}
            onClick={(e) => {
              e.stopPropagation();
              if (focus) {
                onToggle(focus);
              } else {
                const mins = idleMode === 'break' ? prefs.breakMin : prefs.focusMin;
                onStart(mins, idleMode);
              }
            }}
          >
            <AnimatePresence mode="popLayout" initial={false}>
              <motion.span
                key={focus ? (focus.paused ? 'resume' : 'pause') : `start-${idleMode}`}
                className="isl-pomo__cta-inner"
                initial={{ opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -4 }}
                transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
              >
                {focus ? (
                  focus.paused ? (
                    <>
                      <Play size={12} fill="currentColor" strokeWidth={0} />
                      <span>{t('island.resume')}</span>
                    </>
                  ) : (
                    <>
                      <Pause size={12} fill="currentColor" strokeWidth={0} />
                      <span>{t('island.pause')}</span>
                    </>
                  )
                ) : idleMode === 'break' ? (
                  t('island.startBreak')
                ) : idleMode === 'stopwatch' ? (
                  t('island.startStopwatch')
                ) : (
                  t('island.startFocus')
                )}
              </motion.span>
            </AnimatePresence>
          </button>

          {/* 声音 / 刻度滴答与结束提示音开关 */}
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

          {/* 闲置态：秒表正计时切换圆钮（对照参考图）；运行态：停止重置圆钮 */}
          {focus ? (
            <button
              type="button"
              className="isl-pomo__cbtn is-stop"
              aria-label={t('island.stopFocus')}
              onClick={(e) => {
                e.stopPropagation();
                onStop(focus);
              }}
            >
              <Square size={12} fill="currentColor" strokeWidth={0} />
            </button>
          ) : (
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
          )}
        </div>

        <strong className="isl-pomo__clock cn-numeric">{shownClock}</strong>
      </div>
    </div>
  );
}
