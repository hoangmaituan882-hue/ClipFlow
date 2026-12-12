import * as RadixDialog from '@radix-ui/react-dialog';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { screenRecord } from '@/lib/ipc';
import { useRecedeBackdrop } from '@/lib/motion';
import type { ScreenStage } from '@/lib/types';
import { Button, Select } from '@/ui/controls';
import { notify } from '@/ui/overlays';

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

function formatTimeInput(ms: number): string {
  const dt = new Date(ms);
  return `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
}

function ManualEntryDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const st = useScreenTime();
  const [note, setNote] = useState('');
  const [startTime, setStartTime] = useState('14:00');
  const [endTime, setEndTime] = useState('14:45');
  const [stage, setStage] = useState<ScreenStage>('create');
  const [projectId, setProjectId] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setNote('');
    setStartTime(st.manualDraftRange ? formatTimeInput(st.manualDraftRange.startMs) : '14:00');
    setEndTime(st.manualDraftRange ? formatTimeInput(st.manualDraftRange.endMs) : '14:45');
    setStage('create');
    setProjectId(st.selectedProjectId ?? '');
  }, [open, st.manualDraftRange, st.selectedProjectId]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const [y, m, d] = st.dayKey.split('-').map(Number);
    const [sh, sm] = startTime.split(':').map(Number);
    const [eh, em] = endTime.split(':').map(Number);
    const startMs = new Date(y || 2026, (m || 1) - 1, d || 1, sh || 0, sm || 0).getTime();
    const endMs = new Date(y || 2026, (m || 1) - 1, d || 1, eh || 0, em || 0).getTime();
    if (endMs <= startMs) {
      notify.error(t('screenTime.manual.endLabel'));
      return;
    }
    setSaving(true);
    try {
      await screenRecord.addManualSession({
        startMs,
        endMs,
        stage,
        projectId: projectId || null,
        note: note.trim() || t('screenTime.manual.title'),
      });
      notify.success(t('screenTime.manual.saved'));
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
              {t('screenTime.manual.title')}
            </RadixDialog.Title>

            <div className="st-field">
              <label>{t('screenTime.manual.noteLabel')}</label>
              <input
                className="st-input"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder={t('screenTime.manual.notePlaceholder')}
                autoFocus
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
                <label>{t('screenTime.manual.endLabel')}</label>
                <input
                  className="st-input cn-numeric"
                  type="time"
                  value={endTime}
                  onChange={(e) => setEndTime(e.target.value)}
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
                  options={[
                    { value: 'flow', label: t('screenTime.stages.flow') },
                    { value: 'create', label: t('screenTime.stages.create') },
                    { value: 'browse', label: t('screenTime.stages.browse') },
                    { value: 'distract', label: t('screenTime.stages.distract') },
                  ]}
                />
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
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
              <Button variant="secondary" onClick={() => onOpenChange(false)}>
                {t('common.cancel')}
              </Button>
              <Button variant="primary" type="submit" loading={saving}>
                {t('screenTime.manual.submit')}
              </Button>
            </div>
          </form>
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
