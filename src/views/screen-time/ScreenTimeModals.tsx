import * as RadixDialog from '@radix-ui/react-dialog';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Clock, Loader2, Plus, Sparkles, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { screenRecord } from '@/lib/ipc';
import { useRecedeBackdrop } from '@/lib/motion';
import type {
  ManualBackfillDraft,
  ManualSessionInput,
  ScreenStage,
  UpdateManualSessionInput,
} from '@/lib/types';
import { Button, Select } from '@/ui/controls';
import { notify } from '@/ui/overlays';

import {
  formatManualCategoryLabel,
  MANUAL_CATEGORY_PRESETS,
} from './aiOcrModel';
import { formatClock, formatDuration } from './format';
import { useScreenTime } from './useScreenTimeState';

const PRESET_COLORS = ['#007aff', '#5856d6', '#348aa7', '#1f8a4c', '#d65a3f', '#9333ea', '#e11d48'];

export function ScreenTimeModals() {
  const st = useScreenTime();
  const anyOpen = st.manualOpen || st.projectModalOpen;
  useRecedeBackdrop(anyOpen);

  return (
    <>
      <ManualEntryDialog open={st.manualOpen} onOpenChange={st.setManualOpen} />
      <NewProjectDialog open={st.projectModalOpen} onOpenChange={st.setProjectModalOpen} />
    </>
  );
}

const MAX_SINGLE_MANUAL_SPAN_MS = 26 * 3_600_000;

export function formatTimeInput(ms: number): string {
  const dt = new Date(ms);
  return `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
}

export function localDayKeyOfMs(ms: number): string {
  const dt = new Date(ms);
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function timeInputToDayMs(dayKey: string, hhmm: string, dayOffset = 0): number {
  const [y, m, d] = dayKey.split('-').map(Number);
  const [hh, mm] = hhmm.split(':').map(Number);
  return new Date(y || 2026, (m || 1) - 1, (d || 1) + dayOffset, hh || 0, mm || 0, 0, 0).getTime();
}

export function doesRangeEndNextDay(startMs: number, endMs: number): boolean {
  return endMs > startMs && localDayKeyOfMs(endMs) > localDayKeyOfMs(startMs);
}

export interface ManualFormSubmitArgs {
  dayKey: string;
  startTime: string;
  endTime: string;
  endsNextDay: boolean;
  stage: ScreenStage;
  note: string;
  manualTag: string;
  projectId: string;
  fillGapsOnly: boolean;
  isZh: boolean;
  editing?: {
    id: number;
    startMs: number;
    endMs: number;
    projectId: string | null;
    manualTag?: string | null;
  } | null;
}

export type ManualFormSubmitResult =
  | { kind: 'update'; payload: UpdateManualSessionInput }
  | { kind: 'create'; payload: ManualSessionInput }
  | { kind: 'error'; message: string };

/**
 * 组装单条手动补录提交/PATCH 载荷（B6 / P1-07 / P1-08）：
 * - 编辑已有记录且未改起止时间时省略 `startMs`/`endMs`，完整保留原秒级时间戳且支持 `23:30–00:00`；
 * - 支持跨午夜次日结束（如 `23:30` 至次日 `00:30`）；
 * - 显式清空项目/标签时发送 `null`，未改动时省略对应字段。
 */
export function buildManualSubmitPayload(args: ManualFormSubmitArgs): ManualFormSubmitResult {
  const resolvedNote =
    args.note.trim() || formatManualCategoryLabel(args.manualTag, args.stage, args.isZh);
  const nextProj = args.projectId.trim() || null;
  const nextTag = args.manualTag.trim() || null;

  if (args.editing) {
    const startDayKey = localDayKeyOfMs(args.editing.startMs);
    const origStartTime = formatTimeInput(args.editing.startMs);
    const origEndTime = formatTimeInput(args.editing.endMs);
    const origEndsNextDay = doesRangeEndNextDay(args.editing.startMs, args.editing.endMs);
    const timeUnchanged =
      args.startTime === origStartTime &&
      args.endTime === origEndTime &&
      args.endsNextDay === origEndsNextDay;

    const payload: UpdateManualSessionInput = {
      sessionId: args.editing.id,
      stage: args.stage,
      note: resolvedNote,
    };

    if (!timeUnchanged) {
      const startMs = timeInputToDayMs(startDayKey, args.startTime, 0);
      const endMs = timeInputToDayMs(startDayKey, args.endTime, args.endsNextDay ? 1 : 0);
      if (endMs <= startMs) {
        return {
          kind: 'error',
          message: args.isZh
            ? '结束时间必须晚于开始时间（跨零点请勾选「次日」）'
            : 'End time must be after start time (enable "Next day" for cross-midnight)',
        };
      }
      if (endMs - startMs > MAX_SINGLE_MANUAL_SPAN_MS) {
        return {
          kind: 'error',
          message: args.isZh
            ? '单次手动补录时长不能超过 26 小时'
            : 'Single manual entry cannot exceed 26 hours',
        };
      }
      payload.startMs = startMs;
      payload.endMs = endMs;
      payload.conflictPolicy = args.fillGapsOnly ? 'fill_gaps_only' : 'keep_both';
    }

    const origProj = args.editing.projectId?.trim() || null;
    if (nextProj !== origProj) {
      payload.projectId = nextProj;
    }
    const origTag = args.editing.manualTag?.trim() || null;
    if (nextTag !== origTag) {
      payload.manualTag = nextTag;
    }

    return { kind: 'update', payload };
  }

  const startMs = timeInputToDayMs(args.dayKey, args.startTime, 0);
  const endMs = timeInputToDayMs(args.dayKey, args.endTime, args.endsNextDay ? 1 : 0);
  if (endMs <= startMs) {
    return {
      kind: 'error',
      message: args.isZh
        ? '结束时间必须晚于开始时间（跨零点请勾选「次日」）'
        : 'End time must be after start time (enable "Next day" for cross-midnight)',
    };
  }
  if (endMs - startMs > MAX_SINGLE_MANUAL_SPAN_MS) {
    return {
      kind: 'error',
      message: args.isZh
        ? '单次手动补录时长不能超过 26 小时'
        : 'Single manual entry cannot exceed 26 hours',
    };
  }

  return {
    kind: 'create',
    payload: {
      startMs,
      endMs,
      stage: args.stage,
      projectId: nextProj,
      note: resolvedNote,
      manualTag: nextTag,
      conflictPolicy: args.fillGapsOnly ? 'fill_gaps_only' : 'keep_both',
    },
  };
}

function ManualEntryDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const st = useScreenTime();
  const qc = useQueryClient();

  // 单条手动表单状态
  const [note, setNote] = useState('');
  const [startTime, setStartTime] = useState('14:00');
  const [endTime, setEndTime] = useState('14:45');
  const [endsNextDay, setEndsNextDay] = useState(false);
  const [stage, setStage] = useState<ScreenStage>('away');
  const [manualTag, setManualTag] = useState<string>('');
  const [projectId, setProjectId] = useState('');
  const [saving, setSaving] = useState(false);

  // 自然语言 AI 解析草稿状态
  const [nlPrompt, setNlPrompt] = useState('');
  const [parsing, setParsing] = useState(false);
  const [parseWarning, setParseWarning] = useState<string | null>(null);
  const [parserMode, setParserMode] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<ManualBackfillDraft[]>([]);
  const [fillGapsOnly, setFillGapsOnly] = useState(true);

  const editing = st.editingManualSession;

  const gapsQuery = useQuery({
    queryKey: ['sr-day-gaps', st.dayKey],
    queryFn: () => screenRecord.listDayGaps(st.dayKey, 5),
    enabled: open && !editing,
  });

  useEffect(() => {
    if (!open) return;
    if (editing) {
      setNote(editing.manualNote ?? editing.appName ?? '');
      setStartTime(formatTimeInput(editing.startMs));
      setEndTime(formatTimeInput(editing.endMs));
      setEndsNextDay(doesRangeEndNextDay(editing.startMs, editing.endMs));
      setStage(editing.stage);
      setManualTag(editing.manualTag ?? '');
      setProjectId(editing.projectId ?? '');
      setNlPrompt('');
      setDrafts([]);
      setParseWarning(null);
      setParserMode(null);
      setFillGapsOnly(true);
      return;
    }
    setNote('');
    setStartTime(st.manualDraftRange ? formatTimeInput(st.manualDraftRange.startMs) : '12:30');
    setEndTime(st.manualDraftRange ? formatTimeInput(st.manualDraftRange.endMs) : '14:00');
    setEndsNextDay(
      st.manualDraftRange
        ? doesRangeEndNextDay(st.manualDraftRange.startMs, st.manualDraftRange.endMs)
        : false,
    );
    setStage('away');
    setManualTag('');
    setProjectId(st.selectedProjectId ?? '');
    setNlPrompt('');
    setDrafts([]);
    setParseWarning(null);
    setParserMode(null);
    setFillGapsOnly(true);
  }, [editing, open, st.manualDraftRange, st.selectedProjectId]);

  const refreshDayViews = () => {
    void qc.invalidateQueries({ queryKey: ['sr-day'] });
    void qc.invalidateQueries({ queryKey: ['sr-sidebar', st.dayKey] });
    void qc.invalidateQueries({ queryKey: ['sr-day-gaps', st.dayKey] });
  };

  const handleParseNl = async () => {
    const q = nlPrompt.trim();
    if (!q || parsing) return;
    setParsing(true);
    setParseWarning(null);
    try {
      const hintStart = st.manualDraftRange?.startMs ?? timeInputToDayMs(st.dayKey, startTime, 0);
      const hintEnd =
        st.manualDraftRange?.endMs ?? timeInputToDayMs(st.dayKey, endTime, endsNextDay ? 1 : 0);
      const res = await screenRecord.parseManualBackfill({
        dayKey: st.dayKey,
        prompt: q,
        hintStartMs: hintEnd > hintStart ? hintStart : null,
        hintEndMs: hintEnd > hintStart ? hintEnd : null,
      });
      setDrafts(res.entries);
      setParserMode(res.parserMode);
      setParseWarning(res.warning);
    } catch (err) {
      notify.error(err);
    } finally {
      setParsing(false);
    }
  };

  const handleApplyDrafts = async () => {
    if (drafts.length === 0 || saving) return;
    for (const d of drafts) {
      if (d.endMs <= d.startMs) {
        notify.error(isZh ? '每条记录的结束时间都必须晚于开始时间' : 'End time must be after start time');
        return;
      }
      if (!d.note.trim()) {
        notify.error(isZh ? '请填写活动说明' : 'Please enter an activity description');
        return;
      }
    }
    setSaving(true);
    try {
      const res = await screenRecord.applyManualBackfill(
        drafts,
        fillGapsOnly ? 'fill_gaps_only' : 'keep_both',
      );
      refreshDayViews();
      notify.success(
        isZh
          ? `已补充 ${res.insertedCount} 条记录（来源备注：手动）`
          : `Added ${res.insertedCount} manual entr${res.insertedCount === 1 ? 'y' : 'ies'}`,
      );
      onOpenChange(false);
    } catch (err) {
      notify.error(err);
    } finally {
      setSaving(false);
    }
  };

  const handleSubmitSingle = async (e: React.FormEvent) => {
    e.preventDefault();
    const built = buildManualSubmitPayload({
      dayKey: st.dayKey,
      startTime,
      endTime,
      endsNextDay,
      stage,
      note,
      manualTag,
      projectId,
      fillGapsOnly,
      isZh,
      editing,
    });
    if (built.kind === 'error') {
      notify.error(built.message);
      return;
    }
    setSaving(true);
    try {
      if (built.kind === 'update') {
        await screenRecord.updateManualSession(built.payload);
        refreshDayViews();
        notify.success(isZh ? '已更新手动补充记录' : 'Manual entry updated');
      } else {
        await screenRecord.addManualSession(built.payload);
        refreshDayViews();
        notify.success(t('screenTime.manual.saved'));
      }
      onOpenChange(false);
    } catch (err) {
      notify.error(err);
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteEditing = async () => {
    if (!editing || saving) return;
    setSaving(true);
    try {
      await screenRecord.deleteManualSessions([editing.id]);
      refreshDayViews();
      notify.success(isZh ? '已删除该手动记录' : 'Manual entry deleted');
      onOpenChange(false);
    } catch (err) {
      notify.error(err);
    } finally {
      setSaving(false);
    }
  };

  const updateDraft = (idx: number, patch: Partial<ManualBackfillDraft>) => {
    setDrafts((prev) => prev.map((item, i) => (i === idx ? { ...item, ...patch } : item)));
  };

  const stageOptions: { value: ScreenStage; label: string }[] = [
    { value: 'away', label: isZh ? '休息离开（不计入活跃）' : 'Rest / Away' },
    { value: 'flow', label: t('screenTime.stages.flow') },
    { value: 'create', label: t('screenTime.stages.create') },
    { value: 'browse', label: t('screenTime.stages.browse') },
    { value: 'distract', label: t('screenTime.stages.distract') },
  ];

  const recentGaps = (gapsQuery.data ?? []).slice(-6).reverse();

  return (
    <RadixDialog.Root open={open} onOpenChange={onOpenChange}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="cn-dialog-overlay" />
        <RadixDialog.Content
          className="cn-dialog st-modal-dialog st-modal-dialog--wide"
          aria-describedby={undefined}
        >
          <div className="st-modal-dialog__form">
            <div className="st-bf-head">
              <div>
                <RadixDialog.Title className="st-card__title" style={{ fontSize: 16 }}>
                  {editing
                    ? isZh
                      ? '编辑手动记录'
                      : 'Edit Manual Entry'
                    : isZh
                      ? '补充空白时段'
                      : 'Fill Blank Time'}
                </RadixDialog.Title>
                <p className="st-bf-sub">
                  {isZh
                    ? '归类直接并入现有或新活动分类，记录来源备注为「手动」；自动避让已有采集记录。'
                    : 'Categorized directly alongside existing activities and marked as manual source.'}
                </p>
              </div>
              <span className="st-manual-src-pill">{isZh ? '来源：手动' : 'Manual'}</span>
            </div>

            {/* 今日空白/离开快捷芯片（仅新建模式展示） */}
            {!editing && recentGaps.length > 0 && (
              <div className="st-bf-gaps">
                <span className="st-bf-gaps__lbl">
                  <Clock size={11} />
                  <span>{isZh ? '当日空白' : 'Gaps'}</span>
                </span>
                <div className="st-bf-gaps__chips">
                  {recentGaps.map((g) => (
                    <button
                      key={`${g.startMs}-${g.endMs}`}
                      type="button"
                      className="st-bf-gap-chip cn-numeric"
                      onClick={() => {
                        setStartTime(formatTimeInput(g.startMs));
                        setEndTime(formatTimeInput(g.endMs));
                      }}
                    >
                      <span>
                        {formatClock(g.startMs)}–{formatClock(g.endMs)}
                      </span>
                      <em>{formatDuration(g.durationMs)}</em>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* AI 自然语言一句话解析区（仅新建模式展示） */}
            {!editing && (
              <div className="st-bf-nl-box">
                <div className="st-bf-nl-row">
                  <input
                    className="st-input"
                    value={nlPrompt}
                    onChange={(e) => setNlPrompt(e.target.value)}
                    placeholder={
                      isZh
                        ? '一句话补充，例如：12:30 到 14:00 午睡，14:00 到 14:30 玩手机…'
                        : 'Describe in plain words, e.g. 12:30-14:00 nap, 14:00-14:30 phone…'
                    }
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleParseNl();
                      }
                    }}
                  />
                  <Button
                    variant="primary"
                    size="sm"
                    type="button"
                    disabled={!nlPrompt.trim() || parsing}
                    onClick={() => void handleParseNl()}
                  >
                    {parsing ? <Loader2 size={13} className="st-dy-spin" /> : <Sparkles size={13} />}
                    <span>{isZh ? '解析' : 'Parse'}</span>
                  </Button>
                </div>
                {parseWarning && <div className="st-bf-hint">{parseWarning}</div>}
              </div>
            )}

            {/* AI 解析出的可编辑确认卡列表 */}
            {drafts.length > 0 ? (
              <div className="st-bf-drafts">
                <div className="st-bf-drafts__bar">
                  <strong>
                    {isZh ? `待确认记录（${drafts.length} 条）` : `Review Drafts (${drafts.length})`}
                  </strong>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span className="st-bf-mode-tag">
                      {parserMode === 'ai'
                        ? isZh
                          ? 'AI 解析'
                          : 'AI parsed'
                        : isZh
                          ? '本地规则解析'
                          : 'Local parsed'}
                    </span>
                    <button
                      type="button"
                      className="st-pill-btn"
                      style={{ height: 22, padding: '0 8px', fontSize: 11 }}
                      onClick={() => {
                        const last = drafts[drafts.length - 1];
                        const startMs = last ? last.endMs : timeInputToDayMs(st.dayKey, startTime);
                        setDrafts((prev) => [
                          ...prev,
                          {
                            startMs,
                            endMs: startMs + 30 * 60_000,
                            stage: 'away',
                            manualTag: null,
                            projectId: null,
                            note: isZh ? '休息' : 'Rest',
                            overlapAutoMs: 0,
                          },
                        ]);
                      }}
                    >
                      <Plus size={11} />
                      <span>{isZh ? '添加一段' : 'Add row'}</span>
                    </button>
                  </div>
                </div>

                {drafts.map((d, idx) => (
                  <div key={idx} className="st-bf-draft-card">
                    <div className="st-bf-draft-row">
                      <input
                        className="st-input cn-numeric"
                        type="time"
                        style={{ width: 96 }}
                        value={formatTimeInput(d.startMs)}
                        onChange={(e) =>
                          updateDraft(idx, { startMs: timeInputToDayMs(st.dayKey, e.target.value) })
                        }
                      />
                      <span style={{ opacity: 0.5 }}>–</span>
                      <input
                        className="st-input cn-numeric"
                        type="time"
                        style={{ width: 96 }}
                        value={formatTimeInput(d.endMs)}
                        onChange={(e) =>
                          updateDraft(idx, { endMs: timeInputToDayMs(st.dayKey, e.target.value) })
                        }
                      />
                      <input
                        className="st-input"
                        style={{ flex: 1 }}
                        value={d.note}
                        onChange={(e) => updateDraft(idx, { note: e.target.value })}
                        placeholder={isZh ? '活动说明' : 'Activity'}
                      />
                      <button
                        type="button"
                        className="st-icon-btn"
                        style={{ width: 26, height: 26 }}
                        aria-label={isZh ? '移除草稿' : 'Remove draft'}
                        onClick={() => setDrafts((prev) => prev.filter((_, i) => i !== idx))}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>

                    <div className="st-bf-draft-row">
                      <Select
                        size="sm"
                        style={{ flex: 1 }}
                        ariaLabel={isZh ? '所属分类' : 'Stage'}
                        value={d.stage}
                        onChange={(v) => updateDraft(idx, { stage: v as ScreenStage })}
                        options={stageOptions}
                      />
                      <input
                        className="st-input"
                        style={{ width: 136, height: 28, fontSize: 12 }}
                        value={d.manualTag ?? ''}
                        onChange={(e) => updateDraft(idx, { manualTag: e.target.value || null })}
                        placeholder={isZh ? '分类标签（如睡觉/玩手机）' : 'Category tag'}
                      />
                    </div>

                    {d.overlapAutoMs > 30_000 && (
                      <div className="st-bf-conflict">
                        <AlertTriangle size={12} />
                        <span>
                          {isZh
                            ? `与已有电脑自动记录重叠约 ${formatDuration(d.overlapAutoMs)}，将自动避让仅填充空白区间`
                            : `Overlaps ${formatDuration(d.overlapAutoMs)} of auto activity; only blank gaps will be filled`}
                        </span>
                      </div>
                    )}
                  </div>
                ))}

                <div className="st-bf-foot">
                  <label className="st-bf-check">
                    <input
                      type="checkbox"
                      checked={fillGapsOnly}
                      onChange={(e) => setFillGapsOnly(e.target.checked)}
                    />
                    <span>{isZh ? '自动避让电脑已有记录，仅填空白' : 'Fill blank gaps only'}</span>
                  </label>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <Button variant="secondary" type="button" onClick={() => setDrafts([])}>
                      {isZh ? '返回编辑' : 'Back'}
                    </Button>
                    <Button
                      variant="primary"
                      type="button"
                      loading={saving}
                      onClick={() => void handleApplyDrafts()}
                    >
                      {isZh ? `确认补充 ${drafts.length} 条` : `Confirm (${drafts.length})`}
                    </Button>
                  </div>
                </div>
              </div>
            ) : (
              /* 传统单条直接填写表单 */
              <form className="st-bf-single" onSubmit={(e) => void handleSubmitSingle(e)}>
                <div className="st-bf-presets">
                  {MANUAL_CATEGORY_PRESETS.map((p) => {
                    const on = manualTag === p.tag;
                    return (
                      <button
                        key={p.tag}
                        type="button"
                        className={`st-bf-preset-chip${on ? ' is-on' : ''}`}
                        onClick={() => {
                          setManualTag(p.tag);
                          setStage(p.defaultStage);
                          if (!note.trim()) setNote(isZh ? p.labelZh.split(' / ')[0] ?? p.labelZh : p.labelEn);
                        }}
                      >
                        {isZh ? p.labelZh : p.labelEn}
                      </button>
                    );
                  })}
                </div>

                <div className="st-field">
                  <label>{t('screenTime.manual.noteLabel')}</label>
                  <input
                    className="st-input"
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder={isZh ? '例如：午睡、玩手机、团队白板讨论…' : t('screenTime.manual.notePlaceholder')}
                    required
                  />
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                  <div className="st-field">
                    <label>{t('screenTime.manual.startLabel')}</label>
                    <input
                      className="st-input cn-numeric"
                      type="time"
                      value={startTime}
                      onChange={(e) => setStartTime(e.target.value)}
                      required
                    />
                  </div>
                  <div className="st-field">
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                      <label>{t('screenTime.manual.endLabel')}</label>
                      <label className="st-bf-check" style={{ fontSize: 11, gap: 4, margin: 0 }}>
                        <input
                          type="checkbox"
                          checked={endsNextDay}
                          onChange={(e) => setEndsNextDay(e.target.checked)}
                        />
                        <span>{isZh ? '次日' : 'Next day'}</span>
                      </label>
                    </div>
                    <input
                      className="st-input cn-numeric"
                      type="time"
                      value={endTime}
                      onChange={(e) => {
                        const next = e.target.value;
                        setEndTime(next);
                        if (next === '00:00' && startTime > '00:00') {
                          setEndsNextDay(true);
                        }
                      }}
                      required
                    />
                  </div>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                  <div className="st-field">
                    <label>{t('screenTime.manual.stageLabel')}</label>
                    <Select
                      size="lg"
                      ariaLabel={t('screenTime.manual.stageLabel')}
                      value={stage}
                      onChange={(v) => setStage(v as ScreenStage)}
                      options={stageOptions}
                    />
                  </div>
                  <div className="st-field">
                    <label>{isZh ? '新分类 / 标签（可选）' : 'Category tag (optional)'}</label>
                    <input
                      className="st-input"
                      value={manualTag}
                      onChange={(e) => setManualTag(e.target.value)}
                      placeholder={isZh ? '直接并入已有或新建分类，如做饭' : 'Optional new category'}
                    />
                  </div>
                </div>

                <div className="st-field">
                  <label>{t('screenTime.manual.projectLabel')}</label>
                  <Select
                    size="lg"
                    ariaLabel={t('screenTime.manual.projectLabel')}
                    value={projectId}
                    onChange={setProjectId}
                    options={[
                      { value: '', label: t('screenTime.manual.noneProject') },
                      ...(st.sidebarSummary?.projects ?? []).map((p) => ({ value: p.id, label: p.name })),
                    ]}
                  />
                </div>

                <div className="st-bf-foot">
                  {editing ? (
                    <button
                      type="button"
                      className="st-pill-btn"
                      style={{ color: 'var(--cn-danger, #ff3b30)' }}
                      disabled={saving}
                      onClick={() => void handleDeleteEditing()}
                    >
                      <Trash2 size={12} />
                      <span>{isZh ? '删除这条记录' : 'Delete entry'}</span>
                    </button>
                  ) : (
                    <label className="st-bf-check">
                      <input
                        type="checkbox"
                        checked={fillGapsOnly}
                        onChange={(e) => setFillGapsOnly(e.target.checked)}
                      />
                      <span>{isZh ? '仅填空白，不覆盖自动记录' : 'Fill blank gaps only'}</span>
                    </label>
                  )}
                  <div style={{ display: 'flex', gap: 8 }}>
                    <Button variant="secondary" type="button" onClick={() => onOpenChange(false)}>
                      {t('common.cancel')}
                    </Button>
                    <Button variant="primary" type="submit" loading={saving}>
                      {editing ? (isZh ? '保存修改' : 'Save changes') : t('screenTime.manual.submit')}
                    </Button>
                  </div>
                </div>
              </form>
            )}
          </div>
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}

function NewProjectDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState('');
  const [groupName, setGroupName] = useState('工作');
  const [patterns, setPatterns] = useState('');
  const [color, setColor] = useState(PRESET_COLORS[0]!);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName('');
    setGroupName('工作');
    setPatterns('');
    setColor(PRESET_COLORS[0]!);
  }, [open]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setSaving(true);
    try {
      await screenRecord.upsertProject({
        name: name.trim(),
        groupName: groupName.trim() || '工作',
        color,
        repoPatterns: patterns
          .split(/[,，]/)
          .map((s) => s.trim())
          .filter(Boolean),
      });
      notify.success(t('screenTime.projectModal.saved'));
      onOpenChange(false);
    } catch (err) {
      notify.error(err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <RadixDialog.Root open={open} onOpenChange={onOpenChange}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="cn-dialog-overlay" />
        <RadixDialog.Content className="cn-dialog st-modal-dialog" aria-describedby={undefined}>
          <form className="st-modal-dialog__form" onSubmit={(e) => void handleSubmit(e)}>
            <RadixDialog.Title className="st-card__title" style={{ fontSize: 16 }}>
              {t('screenTime.projectModal.title')}
            </RadixDialog.Title>

            <div className="st-field">
              <label>{t('screenTime.projectModal.nameLabel')}</label>
              <input
                className="st-input"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t('screenTime.projectModal.namePlaceholder')}
                autoFocus
                required
              />
            </div>

            <div className="st-field">
              <label>{t('screenTime.projectModal.groupLabel')}</label>
              <input
                className="st-input"
                value={groupName}
                onChange={(e) => setGroupName(e.target.value)}
                placeholder={t('screenTime.projectModal.groupPlaceholder')}
              />
            </div>

            <div className="st-field">
              <label>{t('screenTime.projectModal.patternsLabel')}</label>
              <input
                className="st-input"
                value={patterns}
                onChange={(e) => setPatterns(e.target.value)}
                placeholder={t('screenTime.projectModal.patternsPlaceholder')}
              />
            </div>

            <div className="st-field">
              <label>{t('screenTime.projectModal.colorLabel')}</label>
              <div style={{ display: 'flex', gap: 8 }}>
                {PRESET_COLORS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    aria-label={c}
                    onClick={() => setColor(c)}
                    style={{
                      width: 24,
                      height: 24,
                      borderRadius: '50%',
                      background: c,
                      boxShadow: color === c ? '0 0 0 2px var(--st-card), 0 0 0 4px var(--st-accent)' : 'none',
                    }}
                  />
                ))}
              </div>
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
              <Button variant="secondary" onClick={() => onOpenChange(false)}>
                {t('common.cancel')}
              </Button>
              <Button variant="primary" type="submit" loading={saving}>
                {t('screenTime.projectModal.submit')}
              </Button>
            </div>
          </form>
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}
