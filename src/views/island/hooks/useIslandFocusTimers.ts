// 灵动岛多计时器 / 番茄钟领域状态机：持久化、准点到期、提示音、延后与增删改控。

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { notes } from '@/lib/ipc/workspace';
import type { NoteTrigger } from '@/lib/types';

import {
  loadCompletedToday,
  loadQuickTimers,
  saveCompletedToday,
  saveQuickTimers,
  type DeferredBanner,
} from '../islandBannerState';
import {
  activeFocusList,
  loadPomodoroPrefs,
  MAX_CONCURRENT_TIMERS,
  pickNextTimerColor,
  savePomodoroPrefs,
  type FocusState,
  type FocusTimerMode,
  type IslandPanelId,
  type PomodoroPrefs,
  type QuickFocusTimer,
  type StartQuickTimerOptions,
} from '../islandData';
import type { IslandBanner } from '../IslandLive';

export interface UseIslandFocusTimersOptions {
  triggers: NoteTrigger[];
  now: number;
  setNow: React.Dispatch<React.SetStateAction<number>>;
  modeRef: React.MutableRefObject<'collapsed' | 'peek' | 'expanded'>;
  active: IslandPanelId;
  dndActiveRef: React.MutableRefObject<boolean>;
  dndDeferTimers: boolean;
  reminderSoundEnabled: boolean;
  deferBanner: (item: DeferredBanner) => void;
  showBanner: (next: IslandBanner) => void;
  loadTriggers: () => void;
  triggerChime: () => void;
  onTimerStarted: (timerId: string) => void;
}

export function useIslandFocusTimers({
  triggers,
  now,
  setNow,
  modeRef,
  active,
  dndActiveRef,
  dndDeferTimers,
  reminderSoundEnabled,
  deferBanner,
  showBanner,
  loadTriggers,
  triggerChime,
  onTimerStarted,
}: UseIslandFocusTimersOptions) {
  const { t } = useTranslation();
  const [quickTimers, setQuickTimers] = useState<QuickFocusTimer[]>(loadQuickTimers);
  const [pomoPrefs, setPomoPrefs] = useState<PomodoroPrefs>(loadPomodoroPrefs);
  const [completedMode, setCompletedMode] = useState<'focus' | 'break' | null>(null);
  const [completedToday, setCompletedToday] = useState<number>(loadCompletedToday);
  const [focusTyping, setFocusTyping] = useState(false);

  const focusList = useMemo(() => activeFocusList(triggers, now, quickTimers), [triggers, now, quickTimers]);
  const focus = focusList[0] ?? null;

  useEffect(() => {
    saveQuickTimers(quickTimers);
  }, [quickTimers]);

  // 确保即使在混排模式停留在静态槽位（未开 1Hz 刷新）时，后台倒计时仍准点到期
  useEffect(() => {
    let soonest = Infinity;
    for (const q of quickTimers) {
      if (q.paused || q.mode === 'stopwatch') continue;
      if (q.endAtMs < soonest) soonest = q.endAtMs;
    }
    if (!Number.isFinite(soonest)) return;
    const delay = Math.max(80, soonest - Date.now() + 40);
    const tid = window.setTimeout(() => setNow(Date.now()), delay);
    return () => window.clearTimeout(tid);
  }, [quickTimers, setNow]);

  // 岛内多计时器自然到期：播放提示音 + 累加今日番茄数；若还有其他计时器在缺口循环运行，以非侵入副条轻提示而不打断主条
  useEffect(() => {
    const expired = quickTimers.filter((q) => !q.paused && q.mode !== 'stopwatch' && now >= q.endAtMs);
    if (expired.length === 0) return;
    const remaining = quickTimers.filter((q) => !expired.includes(q));
    const last = expired[expired.length - 1]!;
    const finishedMode: 'focus' | 'break' = last.mode === 'break' ? 'break' : 'focus';
    const focusDoneCount = expired.filter((q) => q.mode !== 'break').length;
    setQuickTimers(remaining);
    if (remaining.length === 0) {
      setCompletedMode(finishedMode);
    }
    if (focusDoneCount > 0) {
      setCompletedToday((prev) => {
        const next = prev + focusDoneCount;
        saveCompletedToday(next);
        return next;
      });
    }
    const doneTitle = last.label.trim()
      ? `${last.label.trim()} · ${finishedMode === 'break' ? t('island.breakDone') : t('island.focusDone')}`
      : finishedMode === 'break'
        ? t('island.breakDone')
        : t('island.focusDone');
    if (dndActiveRef.current && dndDeferTimers) {
      deferBanner({
        banner: {
          kind: 'reminder',
          title: doneTitle,
          trigger: null,
          key: Date.now(),
        },
        queuedAt: Date.now(),
        chime: true,
      });
      return;
    }
    if (pomoPrefs.soundOn && reminderSoundEnabled) {
      triggerChime();
    }
    if (modeRef.current !== 'expanded' || active !== 'focus') {
      showBanner({
        kind: 'reminder',
        title: doneTitle,
        trigger: null,
        key: Date.now(),
      });
    }
  }, [
    quickTimers,
    now,
    pomoPrefs.soundOn,
    reminderSoundEnabled,
    showBanner,
    deferBanner,
    t,
    active,
    dndDeferTimers,
    dndActiveRef,
    modeRef,
    triggerChime,
  ]);

  const updatePomoPrefs = useCallback((patch: Partial<PomodoroPrefs>) => {
    setPomoPrefs((prev) => {
      const next = { ...prev, ...patch };
      savePomodoroPrefs(next);
      return next;
    });
  }, []);

  const startQuickFocus = useCallback(
    (minutes: number, focusMode: FocusTimerMode = 'focus', opts?: StartQuickTimerOptions) => {
      const t0 = Date.now();
      setCompletedMode(null);
      const id = `qt-${t0}-${Math.random().toString(36).slice(2, 6)}`;
      setQuickTimers((prev) => {
        if (prev.length >= MAX_CONCURRENT_TIMERS) return prev;
        const color = opts?.color ?? pickNextTimerColor(prev, focusMode);
        const next: QuickFocusTimer =
          focusMode === 'stopwatch'
            ? {
                id,
                mode: 'stopwatch',
                totalMs: 60_000,
                endAtMs: t0,
                startedAtMs: t0,
                elapsedMs: 0,
                paused: false,
                remainingMs: 0,
                label: opts?.label?.trim() || t('island.stopwatchMode'),
                color,
                icon: opts?.icon ?? 'stopwatch',
              }
            : {
                id,
                mode: focusMode,
                totalMs: Math.max(1, Math.round(minutes)) * 60_000,
                endAtMs: t0 + Math.max(1, Math.round(minutes)) * 60_000,
                paused: false,
                remainingMs: Math.max(1, Math.round(minutes)) * 60_000,
                label:
                  opts?.label?.trim() ||
                  (focusMode === 'break' ? t('island.breakMode') : t('island.focusQuickLabel', { minutes })),
                color,
                icon: opts?.icon ?? (focusMode === 'break' ? 'coffee' : 'timer'),
              };
        return [...prev, next];
      });
      onTimerStarted(id);
    },
    [t, onTimerStarted],
  );

  const toggleFocus = useCallback(
    (f: FocusState) => {
      if (f.source === 'quick') {
        setQuickTimers((prev) =>
          prev.map((item, idx) => {
            const itemId = item.id || `quick-${item.mode ?? 'focus'}-${idx}`;
            if (itemId !== f.id) return item;
            const t0 = Date.now();
            if (item.mode === 'stopwatch') {
              if (item.paused) {
                return { ...item, paused: false, startedAtMs: t0 };
              }
              const elapsed = (item.elapsedMs ?? 0) + Math.max(0, t0 - (item.startedAtMs ?? t0));
              return { ...item, paused: true, elapsedMs: elapsed };
            }
            if (item.paused) {
              return { ...item, paused: false, endAtMs: t0 + item.remainingMs };
            }
            return { ...item, paused: true, remainingMs: Math.max(0, item.endAtMs - t0) };
          }),
        );
        return;
      }
      if (!f.trigger) return;
      void notes
        .triggerAction(f.trigger.id, f.paused ? 'resume' : 'pause')
        .then(loadTriggers)
        .catch(() => undefined);
    },
    [loadTriggers],
  );

  const extendFocus = useCallback(
    (f: FocusState, extraMs = 5 * 60_000) => {
      const extra = Math.max(60_000, extraMs);
      if (f.source === 'quick') {
        setQuickTimers((prev) =>
          prev.map((item, idx) => {
            const itemId = item.id || `quick-${item.mode ?? 'focus'}-${idx}`;
            if (itemId !== f.id || item.mode === 'stopwatch') return item;
            return {
              ...item,
              totalMs: item.totalMs + extra,
              endAtMs: item.endAtMs + extra,
              remainingMs: item.remainingMs + extra,
            };
          }),
        );
        return;
      }
      if (!f.trigger) return;
      void notes
        .triggerAction(f.trigger.id, 'snooze', extra)
        .then(loadTriggers)
        .catch(() => undefined);
    },
    [loadTriggers],
  );

  const adjustFocusMs = useCallback((f: FocusState, nextRemainingMs: number) => {
    if (f.source !== 'quick') return;
    const clamped = Math.max(60_000, nextRemainingMs);
    const t0 = Date.now();
    setQuickTimers((prev) =>
      prev.map((item, idx) => {
        const itemId = item.id || `quick-${item.mode ?? 'focus'}-${idx}`;
        if (itemId !== f.id || item.mode === 'stopwatch') return item;
        return {
          ...item,
          totalMs: Math.max(item.totalMs, clamped),
          remainingMs: clamped,
          endAtMs: item.paused ? item.endAtMs : t0 + clamped,
        };
      }),
    );
  }, []);

  const stopFocus = useCallback(
    (f: FocusState) => {
      if (f.source === 'quick') {
        setQuickTimers((prev) =>
          prev.filter((item, idx) => {
            const itemId = item.id || `quick-${item.mode ?? 'focus'}-${idx}`;
            return itemId !== f.id;
          }),
        );
        setCompletedMode(null);
        return;
      }
      if (!f.trigger) return;
      void notes
        .triggerAction(f.trigger.id, 'complete')
        .then(loadTriggers)
        .catch(() => undefined);
    },
    [loadTriggers],
  );

  const toggleDemoTimers = useCallback(() => {
    const nowMs = Date.now();
    setQuickTimers((prev) => {
      if (prev.some((q) => q.id?.startsWith('dev-demo-'))) {
        return prev.filter((q) => !q.id?.startsWith('dev-demo-'));
      }
      const demo1: QuickFocusTimer = {
        id: 'dev-demo-1',
        mode: 'focus',
        totalMs: 25 * 60_000,
        endAtMs: nowMs + 18 * 60_000 + 42_000,
        paused: false,
        remainingMs: 18 * 60_000 + 42_000,
        label: 'Deep Work',
        color: '#7c84ff',
      };
      const demo2: QuickFocusTimer = {
        id: 'dev-demo-2',
        mode: 'stopwatch',
        totalMs: 60_000,
        endAtMs: nowMs,
        startedAtMs: nowMs - 4 * 60_000 - 15_000,
        elapsedMs: 0,
        paused: false,
        remainingMs: 0,
        label: 'Stopwatch',
        color: '#4dc28a',
      };
      return [...prev.slice(0, Math.max(0, MAX_CONCURRENT_TIMERS - 2)), demo1, demo2];
    });
  }, []);

  return {
    pomoPrefs,
    completedMode,
    setCompletedMode,
    completedToday,
    focusTyping,
    setFocusTyping,
    focusList,
    focus,
    updatePomoPrefs,
    startQuickFocus,
    toggleFocus,
    extendFocus,
    adjustFocusMs,
    stopFocus,
    toggleDemoTimers,
  };
}
