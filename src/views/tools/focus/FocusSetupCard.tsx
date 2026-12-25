// 专注计时准备态设置卡（倒计时/正计时表盘 + 预设胶囊 + 最近任务一键条 + 两级分类 + 可选任务名）。

import { Play } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { FocusCategory, FocusMode, FocusRecentPreset } from '@/lib/types/focus';
import { Button, Segmented } from '@/ui/controls';

import { FocusCategoryPicker } from './FocusCategoryPicker';
import { DURATION_PRESETS_MIN, formatMmSs, resolveCategoryPath, resolveFocusLabel } from './focusUtils';

const MIN_MINUTES = 1;
const MAX_MINUTES = 180;

function triggerDetentTick() {
  void import('@/views/notes/noteSound')
    .then((m) => m.playDialDetentTick())
    .catch(() => undefined);
}

export interface FocusStartPayload {
  mode: FocusMode;
  targetMs: number | null;
  categoryId: string | null;
  subcategoryId: string | null;
  taskTitle: string;
}

export function FocusSetupCard({
  categories,
  presets,
  busy,
  onStart,
  onCategoriesChanged,
}: {
  categories: FocusCategory[];
  presets: FocusRecentPreset[];
  busy: boolean;
  onStart: (payload: FocusStartPayload) => void;
  onCategoriesChanged: () => void;
}) {
  const { t } = useTranslation();
  const [mode, setMode] = useState<FocusMode>('countdown');
  const [minutes, setMinutes] = useState(25);
  const [editingMinutes, setEditingMinutes] = useState(false);
  const [minutesDraft, setMinutesDraft] = useState('25');
  const [selectedMajorId, setSelectedMajorId] = useState<string | null>(null);
  const [selectedSubId, setSelectedSubId] = useState<string | null>(null);
  const [taskTitle, setTaskTitle] = useState('');
  const minuteInputRef = useRef<HTMLInputElement>(null);
  const dialBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (editingMinutes) {
      minuteInputRef.current?.focus();
      minuteInputRef.current?.select();
    }
  }, [editingMinutes]);

  const activeCategories = useMemo(
    () => categories.filter((c) => !c.archived),
    [categories],
  );
  const selectedMajor = useMemo(
    () => activeCategories.find((c) => c.id === selectedMajorId && c.parentId === null) ?? null,
    [activeCategories, selectedMajorId],
  );
  const selectedSub = useMemo(
    () =>
      selectedMajor
        ? activeCategories.find((c) => c.id === selectedSubId && c.parentId === selectedMajor.id) ?? null
        : null,
    [activeCategories, selectedMajor, selectedSubId],
  );

  useEffect(() => {
    if (categories.length === 0) return;
    if (selectedMajorId) {
      const majorOk = activeCategories.some((c) => c.id === selectedMajorId && c.parentId === null);
      if (!majorOk) {
        setSelectedMajorId(null);
        setSelectedSubId(null);
        return;
      }
    }
    if (selectedSubId) {
      const subOk = activeCategories.some(
        (c) => c.id === selectedSubId && c.parentId === selectedMajorId,
      );
      if (!subOk) setSelectedSubId(null);
    }
  }, [categories.length, activeCategories, selectedMajorId, selectedSubId]);

  const taskPlaceholder = useMemo(() => {
    const path = resolveCategoryPath(selectedMajor?.name, selectedSub?.name);
    return path || t('focus.taskPlaceholder');
  }, [selectedMajor?.name, selectedSub?.name, t]);

  const commitMinuteDraft = () => {
    const parsed = Math.round(Number(minutesDraft));
    if (Number.isFinite(parsed) && parsed >= MIN_MINUTES) {
      setMinutes(Math.min(MAX_MINUTES, Math.max(MIN_MINUTES, parsed)));
    }
    setEditingMinutes(false);
  };

  const stepMinutes = useCallback((delta: number) => {
    setMinutes((cur) => {
      const next = Math.min(MAX_MINUTES, Math.max(MIN_MINUTES, cur + delta));
      if (next !== cur) triggerDetentTick();
      return next;
    });
  }, []);

  useEffect(() => {
    const el = dialBtnRef.current;
    if (!el || mode !== 'countdown' || editingMinutes) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const step = e.shiftKey ? 1 : 5;
      const dir = e.deltaY < 0 ? 1 : -1;
      stepMinutes(dir * step);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [mode, editingMinutes, stepMinutes]);

  const applyCategoryDefaults = (cat: FocusCategory | null) => {
    if (!cat) return;
    setMode(cat.defaultMode);
    if (cat.defaultDurationMs >= 60_000) {
      setMinutes(Math.min(MAX_MINUTES, Math.max(MIN_MINUTES, Math.round(cat.defaultDurationMs / 60_000))));
    }
  };

  const sanitizePresetCategories = (preset: FocusRecentPreset) => {
    if (categories.length === 0) {
      return { categoryId: preset.categoryId, subcategoryId: preset.subcategoryId };
    }
    const major = preset.categoryId
      ? activeCategories.find((c) => c.id === preset.categoryId && c.parentId === null) ?? null
      : null;
    const sub =
      major && preset.subcategoryId
        ? activeCategories.find((c) => c.id === preset.subcategoryId && c.parentId === major.id) ?? null
        : null;
    return { categoryId: major?.id ?? null, subcategoryId: sub?.id ?? null };
  };

  const loadPreset = (preset: FocusRecentPreset) => {
    const { categoryId, subcategoryId } = sanitizePresetCategories(preset);
    setSelectedMajorId(categoryId);
    setSelectedSubId(subcategoryId);
    const catPath = resolveCategoryPath(preset.categoryName, preset.subcategoryName);
    const rawTitle = preset.taskTitle?.trim() ?? '';
    setTaskTitle(rawTitle && rawTitle !== catPath ? rawTitle : '');
    setMode(preset.mode);
    if (preset.mode === 'countdown' && preset.targetMs && preset.targetMs >= 60_000) {
      setMinutes(Math.min(MAX_MINUTES, Math.max(MIN_MINUTES, Math.round(preset.targetMs / 60_000))));
    }
  };

  const submitCurrent = () =>
    onStart({
      mode,
      targetMs: mode === 'countdown' ? minutes * 60_000 : null,
      categoryId: selectedMajor?.id ?? null,
      subcategoryId: selectedSub?.id ?? null,
      taskTitle,
    });

  const isCustomMinutes = !DURATION_PRESETS_MIN.includes(minutes as (typeof DURATION_PRESETS_MIN)[number]);
  const dialText = formatMmSs(minutes * 60_000, true);

  return (
    <div className="set-card fc-setup">
      <div className="fc-setup__top">
        <Segmented
          aria-label={t('focus.modeLabel')}
          value={mode}
          onChange={setMode}
          options={[
            { value: 'countdown', label: t('focus.modeCountdown') },
            { value: 'stopwatch', label: t('focus.modeStopwatch') },
          ]}
        />
      </div>

      <div className="fc-setup__hero">
        <div className="fc-dial-wrap">
          {mode === 'countdown' ? (
            editingMinutes ? (
              <div className="fc-dial-edit">
                <input
                  ref={minuteInputRef}
                  type="number"
                  min={MIN_MINUTES}
                  max={MAX_MINUTES}
                  aria-label={t('focus.customDuration')}
                  className="fc-dial-edit__input cn-numeric"
                  value={minutesDraft}
                  onChange={(e) => setMinutesDraft(e.target.value)}
                  onBlur={commitMinuteDraft}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') commitMinuteDraft();
                    if (e.key === 'Escape') setEditingMinutes(false);
                  }}
                />
                <span className="fc-dial-edit__unit">{t('focus.minutesUnit')}</span>
              </div>
            ) : (
              <button
                ref={dialBtnRef}
                type="button"
                className="fc-clock fc-clock--dial cn-numeric"
                aria-label={t('focus.durationDialLabel', { duration: dialText })}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowUp' || e.key === 'ArrowRight') {
                    e.preventDefault();
                    stepMinutes(e.shiftKey ? 1 : 5);
                  } else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') {
                    e.preventDefault();
                    stepMinutes(-(e.shiftKey ? 1 : 5));
                  }
                }}
                onClick={() => {
                  setMinutesDraft(String(minutes));
                  setEditingMinutes(true);
                }}
              >
                {dialText}
              </button>
            )
          ) : (
            <div className="fc-clock fc-clock--stopwatch cn-numeric">00:00</div>
          )}
        </div>

        <Button
          size="lg"
          variant="primary"
          icon={Play}
          className="fc-start-btn"
          loading={busy}
          onClick={submitCurrent}
        >
          {t('focus.start')}
        </Button>
      </div>

      {mode === 'countdown' && (
        <div className="fc-presets">
          {DURATION_PRESETS_MIN.map((m) => (
            <button
              key={m}
              type="button"
              className="fc-preset-pill cn-numeric"
              aria-pressed={minutes === m}
              data-active={minutes === m || undefined}
              onClick={() => {
                setMinutes(m);
                setEditingMinutes(false);
              }}
            >
              {m}m
            </button>
          ))}
          <button
            type="button"
            className="fc-preset-pill"
            aria-pressed={isCustomMinutes || editingMinutes}
            data-active={isCustomMinutes || editingMinutes || undefined}
            onClick={() => {
              setMinutesDraft(String(minutes));
              setEditingMinutes(true);
            }}
          >
            {t('focus.customDuration')}
          </button>
        </div>
      )}

      {presets.length > 0 && (
        <div className="fc-recent-strip">
          <span className="fc-recent-strip__lbl">{t('focus.recentTasks')}</span>
          <div className="fc-recent-strip__chips">
            {presets.slice(0, 6).map((preset, idx) => {
              const label = resolveFocusLabel(preset, t('focus.quickFocus'));
              const durText =
                preset.mode === 'stopwatch'
                  ? '∞'
                  : preset.targetMs
                    ? `${Math.max(1, Math.round(preset.targetMs / 60_000))}m`
                    : '25m';
              const runPreset = () => {
                const { categoryId, subcategoryId } = sanitizePresetCategories(preset);
                const catPath = resolveCategoryPath(preset.categoryName, preset.subcategoryName);
                const rawTitle = preset.taskTitle?.trim() ?? '';
                onStart({
                  mode: preset.mode,
                  targetMs: preset.targetMs,
                  categoryId,
                  subcategoryId,
                  taskTitle: rawTitle && rawTitle !== catPath ? rawTitle : '',
                });
              };
              return (
                <div
                  key={`${preset.categoryId ?? 'none'}-${preset.subcategoryId ?? 'none'}-${preset.taskTitle}-${idx}`}
                  className="fc-recent-chip"
                >
                  <button
                    type="button"
                    className="fc-recent-chip__load"
                    onClick={() => loadPreset(preset)}
                    onDoubleClick={runPreset}
                  >
                    <span
                      className="fc-chip__dot"
                      style={{ background: preset.categoryColor || 'var(--cn-accent)' }}
                      aria-hidden="true"
                    />
                    <span className="fc-recent-chip__name">{label}</span>
                    <span className="fc-recent-chip__dur cn-numeric">{durText}</span>
                  </button>
                  <button
                    type="button"
                    className="fc-recent-chip__play"
                    aria-label={`${t('focus.start')}: ${label}`}
                    onClick={runPreset}
                  >
                    <Play size={10} fill="currentColor" strokeWidth={1.5} />
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <div className="fc-setup__divider" aria-hidden="true" />

      <FocusCategoryPicker
        categories={categories}
        selectedMajorId={selectedMajorId}
        selectedSubId={selectedSubId}
        onSelectMajor={(cat) => {
          setSelectedMajorId(cat?.id ?? null);
          setSelectedSubId(null);
          applyCategoryDefaults(cat);
        }}
        onSelectSub={(cat) => {
          setSelectedSubId(cat?.id ?? null);
          applyCategoryDefaults(cat);
        }}
        onCategoriesChanged={onCategoriesChanged}
      />

      <div className="fc-task-input-wrap">
        <input
          type="text"
          className="fc-task-input"
          value={taskTitle}
          maxLength={80}
          placeholder={taskPlaceholder}
          onChange={(e) => setTaskTitle(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              submitCurrent();
            }
          }}
        />
      </div>
    </div>
  );
}
